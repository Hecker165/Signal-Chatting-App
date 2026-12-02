import argparse
import base64
from collections import defaultdict, deque
from contextlib import contextmanager
import hashlib
import hmac
import json
from io import BytesIO
import os
from pathlib import Path
import re
import secrets
import sqlite3
from threading import Lock
import time
from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps, UnidentifiedImageError
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints
import uvicorn

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "frontend" / "dist"
CERT_DIR = ROOT / "certs"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
COOKIE = "lattice_session"
SESSION_SECONDS = 7 * 86400
MAX_MESSAGE_BYTES = 5 * 1024**2 + 64 * 1024
MAX_SEND_BODY = ((MAX_MESSAGE_BYTES + 18) // 3) * 4 + 8192
MAX_PAGE_BYTES = 8 * 1024**2
MAX_GROUP_MEMBERS = 6
MAX_AVATAR_BYTES = 512 * 1024
PROTOCOL_PAGE_SIZE = 24

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY,
    salt BLOB NOT NULL,
    password_hash BLOB NOT NULL,
    identity_key TEXT NOT NULL,
    signed_prekey TEXT NOT NULL,
    signed_prekey_signature TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash BLOB PRIMARY KEY,
    username TEXT NOT NULL REFERENCES users,
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS prekeys (
    username TEXT NOT NULL REFERENCES users,
    public_key TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (username, public_key)
);
CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY,
    user_low TEXT NOT NULL REFERENCES users,
    user_high TEXT NOT NULL REFERENCES users,
    initiator TEXT NOT NULL REFERENCES users,
    start_id TEXT NOT NULL,
    handshake TEXT NOT NULL,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    last_seq INTEGER NOT NULL DEFAULT 0,
    UNIQUE (user_low, user_high)
);
CREATE TABLE IF NOT EXISTS messages (
    chat_id INTEGER NOT NULL REFERENCES chats,
    seq INTEGER NOT NULL,
    sender TEXT NOT NULL REFERENCES users,
    message_id TEXT NOT NULL,
    wire TEXT NOT NULL,
    sent INTEGER NOT NULL,
    PRIMARY KEY (chat_id, seq),
    UNIQUE (chat_id, sender, message_id)
);
CREATE TABLE IF NOT EXISTS receipts (
    chat_id INTEGER NOT NULL REFERENCES chats,
    username TEXT NOT NULL REFERENCES users,
    delivered INTEGER NOT NULL,
    read INTEGER NOT NULL,
    PRIMARY KEY (chat_id, username)
);
CREATE TABLE IF NOT EXISTS group_chats (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    last_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL REFERENCES group_chats,
    username TEXT NOT NULL REFERENCES users,
    delivered INTEGER NOT NULL DEFAULT 0,
    read INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (group_id, username)
);
CREATE INDEX IF NOT EXISTS group_members_user ON group_members(username);
CREATE TABLE IF NOT EXISTS group_events (
    group_id TEXT NOT NULL REFERENCES group_chats,
    seq INTEGER NOT NULL,
    sender TEXT NOT NULL REFERENCES users,
    message_id TEXT NOT NULL,
    sent INTEGER NOT NULL,
    notify INTEGER NOT NULL,
    PRIMARY KEY (group_id, seq),
    UNIQUE (group_id, message_id)
);
CREATE TABLE IF NOT EXISTS group_copies (
    chat_id INTEGER NOT NULL,
    pair_seq INTEGER NOT NULL,
    group_id TEXT NOT NULL,
    group_seq INTEGER NOT NULL,
    PRIMARY KEY (chat_id, pair_seq),
    FOREIGN KEY (chat_id, pair_seq) REFERENCES messages(chat_id, seq),
    FOREIGN KEY (group_id, group_seq) REFERENCES group_events(group_id, seq)
);
CREATE INDEX IF NOT EXISTS group_copies_event ON group_copies(group_id, group_seq);
CREATE TABLE IF NOT EXISTS avatars (
    kind TEXT NOT NULL,
    owner TEXT NOT NULL,
    version TEXT NOT NULL,
    image BLOB NOT NULL,
    PRIMARY KEY (kind, owner)
);
"""


def encoded_size(low: int, high: int | None = None):
    high = low if high is None else high

    def validate(value: str) -> str:
        try:
            raw = base64.b64decode(value, validate=True)
        except ValueError as exc:
            raise ValueError("Invalid base64") from exc
        if not low <= len(raw) <= high or base64.b64encode(raw).decode() != value:
            raise ValueError("Invalid field length or encoding")
        return value

    return Annotated[
        str, StringConstraints(max_length=((high + 2) // 3) * 4), AfterValidator(validate)
    ]


Username = Annotated[str, StringConstraints(pattern=r"^[a-z0-9_]{3,24}$")]
Password = Annotated[str, StringConstraints(min_length=12, max_length=128)]
ClientId = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{32}$")]
KemKey = encoded_size(1184)
KemCiphertext = encoded_size(1088)
IdentityKey = encoded_size(1952)
Signature = encoded_size(3309)
IdentityPayload = encoded_size(12 + 2 + 1952 + 3309 + 16)
MessageCiphertext = encoded_size(17, MAX_MESSAGE_BYTES + 16)


class Payload(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Credentials(Payload):
    username: Username
    password: Password


class Prekeys(Payload):
    one_time_prekeys: list[KemKey] = Field(min_length=1, max_length=16)


class Registration(Credentials, Prekeys):
    identity_key: IdentityKey
    signed_prekey: KemKey
    signed_prekey_signature: Signature


class Handshake(Payload):
    ct_spk: KemCiphertext
    ct_opk: KemCiphertext
    opk_public: KemKey
    kem_ephemeral_pk: KemKey
    encrypted_identity: IdentityPayload


class StartChat(Payload):
    start_id: ClientId
    peer_identity: IdentityKey
    handshake: Handshake
    listed: bool = True


class Header(Payload):
    kem_ct: KemCiphertext | None
    kem_pk: KemKey
    chain_round: int = Field(ge=0, le=2**32 - 1)
    n: int = Field(ge=1, le=2**32 - 1)


class Wire(Payload):
    header: Header
    ciphertext: MessageCiphertext


class SendMessage(Payload):
    message_id: ClientId
    after: int = Field(ge=0, le=2**53 - 1)
    wire: Wire
    notify: bool = True


class StartGroup(Payload):
    id: ClientId
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]
    members: list[Username] = Field(min_length=2, max_length=MAX_GROUP_MEMBERS - 1)


class GroupCopy(Payload):
    peer: Username
    after: int = Field(ge=0, le=2**53 - 1)
    wire: Wire


class SendGroupMessage(Payload):
    message_id: ClientId
    notify: bool
    copies: list[GroupCopy] = Field(min_length=2, max_length=MAX_GROUP_MEMBERS - 1)


class Receipt(Payload):
    delivered: int = Field(ge=0, le=2**53 - 1)
    read: int = Field(default=0, ge=0, le=2**53 - 1)


class ProtocolQuery(BaseModel):
    through: int = Field(ge=0, le=2**53 - 1)
    before: int | None = Field(default=None, ge=1, le=2**53 - 1)
    seq: int | None = Field(default=None, ge=1, le=2**53 - 1)


AvatarImage = encoded_size(1, MAX_AVATAR_BYTES)


class AvatarUpdate(Payload):
    image: AvatarImage | None


@contextmanager
def database(path, *, write=False):
    db = sqlite3.connect(path, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    try:
        with db:
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db
    finally:
        db.close()


def password_hash(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=1, maxmem=64 * 1024**2)


def token_hash(token):
    return hashlib.sha256(token.encode()).digest()


def now_ms():
    return time.time_ns() // 1_000_000


def avatar_version(db, kind, owner):
    row = db.execute("SELECT version FROM avatars WHERE kind = ? AND owner = ?", (kind, owner)).fetchone()
    return row["version"] if row else None


def normalize_avatar(encoded):
    try:
        with Image.open(BytesIO(base64.b64decode(encoded)), formats=("JPEG", "PNG", "WEBP")) as source:
            if source.width * source.height > 16_000_000:
                raise ValueError("Image dimensions exceed the upload limit.")
            avatar = ImageOps.fit(ImageOps.exif_transpose(source).convert("RGBA"), (256, 256))
            background = Image.new("RGB", avatar.size, "white")
            background.paste(avatar, mask=avatar.getchannel("A"))
            image = BytesIO()
            background.save(image, "JPEG", quality=88)
            return image.getvalue()
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError, SyntaxError) as exc:
        raise HTTPException(422, "Choose a valid JPEG, PNG, or WebP image.") from exc


def conversation(db, username, peer):
    return db.execute(
        """SELECT c.*, u.identity_key AS peer_identity FROM chats c JOIN users u ON u.username = ?
           WHERE c.user_low = ? AND c.user_high = ?""",
        (peer, *sorted((username, peer))),
    ).fetchone()


def chat_json(db, row, username):
    peer = row["user_high"] if row["user_low"] == username else row["user_low"]
    receipts = {
        item["username"]: (item["delivered"], item["read"])
        for item in db.execute("SELECT * FROM receipts WHERE chat_id = ?", (row["id"],))
    }
    my_delivered, my_read = receipts.get(username, (0, 0))
    peer_delivered, peer_read = receipts.get(peer, (0, 0))
    return {
        "peer": peer,
        "avatar_version": avatar_version(db, "user", peer),
        "peer_identity": row["peer_identity"],
        "initiator": row["initiator"],
        "start_id": row["start_id"],
        "handshake": json.loads(row["handshake"]),
        "created": row["created"],
        "updated": row["updated"],
        "last_seq": row["last_seq"],
        "direct_seq": row["direct_seq"],
        "listed": bool(row["listed"]),
        "unread": db.execute(
            """SELECT count(*) FROM messages WHERE chat_id = ? AND seq > ? AND seq <= ?
               AND sender = ? AND notify = 1""",
            (row["id"], my_read, row["direct_seq"], peer),
        ).fetchone()[0],
        "my_delivered": my_delivered,
        "my_read": my_read,
        "peer_delivered": peer_delivered,
        "peer_read": peer_read,
    }


def group_for(db, group_id, username):
    row = db.execute(
        """SELECT g.* FROM group_chats g JOIN group_members m ON m.group_id = g.id
           WHERE g.id = ? AND m.username = ?""", (group_id, username),
    ).fetchone()
    if not row:
        raise HTTPException(404, "Group not found.")
    return row


def group_json(db, row, username):
    members = db.execute(
        "SELECT * FROM group_members WHERE group_id = ? ORDER BY username", (row["id"],),
    ).fetchall()
    mine = next(member for member in members if member["username"] == username)
    others = [member for member in members if member["username"] != username]
    unread = db.execute(
        """SELECT count(*) FROM group_events WHERE group_id = ? AND seq > ?
           AND sender != ? AND notify = 1""", (row["id"], mine["read"], username),
    ).fetchone()[0]
    return {
        "id": row["id"], "peer": "group:" + row["id"], "name": row["name"],
        "avatar_version": avatar_version(db, "group", row["id"]),
        "members": [member["username"] for member in members],
        "member_avatars": {
            member["username"]: avatar_version(db, "user", member["username"]) for member in members
        },
        "updated": row["updated"], "last_seq": row["last_seq"], "unread": unread,
        "my_delivered": mine["delivered"], "my_read": mine["read"],
        "peer_delivered": min(member["delivered"] for member in others),
        "peer_read": min(member["read"] for member in others),
    }


def group_event_json(row):
    return {"seq": row["seq"], "sent": row["sent"], "message_id": row["message_id"]}


def protocol_envelope(row, inspect):
    envelope = {
        "peer": row["peer"], "pair_seq": row["pair_seq"], "round": row["round"],
        "index": row["chain_index"], "root_ratchet": bool(row["root_ratchet"]),
    }
    if inspect:
        tail = row["ciphertext_tail"]
        tag = base64.b64decode(tail)[-16:]
        padding = len(tail) - len(tail.rstrip("="))
        ciphertext_bytes = row["encoded_length"] // 4 * 3 - padding - len(tag)
        envelope.update(
            kem_public_key=row["kem_public_key"],
            kem_ciphertext=row["kem_ciphertext"],
            ciphertext_bytes=ciphertext_bytes,
            ciphertext_preview=base64.b64decode(row["ciphertext_prefix"])[:ciphertext_bytes].hex(),
            authentication_tag=tag.hex(),
        )
    return envelope


def protocol_page(db, username, conversation_row, query, *, group=False):
    first = query.seq or 1
    last = min(query.through, query.before - 1 if query.before is not None else query.through)
    inspect = query.seq is not None
    if inspect:
        last = min(last, query.seq)
    limit = 1 if inspect else PROTOCOL_PAGE_SIZE + 1
    fields = """json_extract(m.wire, '$.header.chain_round') AS round,
                json_extract(m.wire, '$.header.n') AS chain_index,
                json_extract(m.wire, '$.header.kem_ct') IS NOT NULL AS root_ratchet"""
    if inspect:
        fields += """, json_extract(m.wire, '$.header.kem_pk') AS kem_public_key,
                       json_extract(m.wire, '$.header.kem_ct') AS kem_ciphertext,
                       length(json_extract(m.wire, '$.ciphertext')) AS encoded_length,
                       substr(json_extract(m.wire, '$.ciphertext'), 1, 64) AS ciphertext_prefix,
                       substr(json_extract(m.wire, '$.ciphertext'), -24) AS ciphertext_tail"""

    if group:
        rows = db.execute(
            f"""WITH page AS (
                   SELECT seq, sender, sent, message_id, notify FROM group_events
                   WHERE group_id = ? AND seq BETWEEN ? AND ? ORDER BY seq DESC LIMIT ?
               )
               SELECT page.*, m.seq AS pair_seq, 1 AS group_copy,
                      CASE WHEN c.user_low = ? THEN c.user_high ELSE c.user_low END AS peer, {fields}
               FROM page
               JOIN group_copies copy ON copy.group_id = ? AND copy.group_seq = page.seq
               JOIN chats c ON c.id = copy.chat_id
               JOIN messages m ON m.chat_id = copy.chat_id AND m.seq = copy.pair_seq
               WHERE c.user_low = ? OR c.user_high = ?
               ORDER BY page.seq DESC, peer""",
            (conversation_row["id"], first, last, limit, username, conversation_row["id"], username, username),
        )
    else:
        peer = conversation_row["user_high"] if conversation_row["user_low"] == username else conversation_row["user_low"]
        rows = db.execute(
            f"""SELECT m.seq, m.seq AS pair_seq, m.sender, m.sent, m.message_id, ? AS peer,
                       coalesce(g.notify, m.notify) AS notify, copy.group_id IS NOT NULL AS group_copy, {fields}
                FROM messages m LEFT JOIN group_copies copy ON copy.chat_id = m.chat_id AND copy.pair_seq = m.seq
                LEFT JOIN group_events g ON g.group_id = copy.group_id AND g.seq = copy.group_seq
                WHERE m.chat_id = ? AND m.seq BETWEEN ? AND ? ORDER BY m.seq DESC LIMIT ?""",
            (peer, conversation_row["id"], first, last, limit),
        )

    events = {}
    for row in rows:
        seq = row["seq"]
        if seq not in events:
            events[seq] = {
                "seq": seq, "sender": row["sender"], "sent": row["sent"], "message_id": row["message_id"],
                "reaction": not row["notify"], "group_copy": bool(row["group_copy"]), "envelopes": [],
            }
        events[seq]["envelopes"].append(protocol_envelope(row, inspect))

    page = list(events.values())[:PROTOCOL_PAGE_SIZE]
    if inspect and not page:
        raise HTTPException(404, "Encryption details are unavailable for this message.")
    return {
        "events": page,
        "before": page[-1]["seq"] if len(events) > len(page) else None,
        "start": {
            "sent": conversation_row["created"],
            "initiator": None if group else conversation_row["initiator"],
        },
    }


def write_pair_event(db, chat, username, message_id, wire, sent, *, direct, notify):
    seq = chat["last_seq"] + 1
    db.execute(
        """INSERT INTO messages(chat_id, seq, sender, message_id, wire, sent, notify)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        (chat["id"], seq, username, message_id, wire, sent, notify),
    )
    db.execute("UPDATE chats SET last_seq = ? WHERE id = ?", (seq, chat["id"]))
    if direct:
        db.execute("UPDATE chats SET direct_seq = ?, updated = ? WHERE id = ?", (seq, sent, chat["id"]))
    return seq


def create_app(db_path: Path):
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    db_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(db_path, os.O_CREAT | os.O_RDWR, 0o600)
    os.close(fd)
    with sqlite3.connect(db_path) as db:
        db.execute("PRAGMA journal_mode = WAL")
        db.executescript(SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        chat_columns = {row[1] for row in db.execute("PRAGMA table_info(chats)")}
        if "listed" not in chat_columns:
            db.execute("ALTER TABLE chats ADD COLUMN listed INTEGER NOT NULL DEFAULT 1")
        if "direct_seq" not in chat_columns:
            db.execute("ALTER TABLE chats ADD COLUMN direct_seq INTEGER NOT NULL DEFAULT 0")
            db.execute("UPDATE chats SET direct_seq = last_seq")
        if "notify" not in {row[1] for row in db.execute("PRAGMA table_info(messages)")}:
            db.execute("ALTER TABLE messages ADD COLUMN notify INTEGER NOT NULL DEFAULT 1")
    db.close()

    attempts = defaultdict(deque)
    attempts_lock = Lock()

    def limit_auth(request):
        ip = request.client.host if request.client else "unknown"
        now = time.monotonic()
        with attempts_lock:
            for source, times in list(attempts.items()):
                while times and now - times[0] >= 60:
                    times.popleft()
                if not times:
                    del attempts[source]
            if len(attempts) >= 256 and ip not in attempts:
                raise HTTPException(429, "Too many sign-in attempts. Try again in a minute.")
            times = attempts[ip]
            if len(times) >= 12:
                raise HTTPException(429, "Too many sign-in attempts. Try again in a minute.")
            times.append(now)

    @app.middleware("http")
    async def transport(request: Request, call_next):
        origin = f"{request.url.scheme}://{request.url.netloc}"
        if request.url.scheme != "https" and (
            request.url.hostname not in LOCAL_HOSTS
            or not request.client
            or request.client.host not in LOCAL_HOSTS
        ):
            return JSONResponse({"detail": "Use HTTPS to connect over the network."}, 403)
        api = request.url.path.startswith("/api/")
        if api and request.method == "POST":
            if request.headers.get("origin") != origin:
                return JSONResponse({"detail": "Invalid request origin."}, 403)
            length = request.headers.get("content-length", "0")
            max_body = 65536
            if re.fullmatch(r"/api/chats/[a-z0-9_]{3,24}/messages", request.url.path):
                max_body = MAX_SEND_BODY
            if re.fullmatch(r"/api/groups/[0-9a-f]{32}/messages", request.url.path):
                max_body = (MAX_GROUP_MEMBERS - 1) * MAX_SEND_BODY
            if request.url.path == "/api/me/avatar" or re.fullmatch(r"/api/groups/[0-9a-f]{32}/avatar", request.url.path):
                max_body = ((MAX_AVATAR_BYTES + 2) // 3) * 4 + 1024
            if (
                not length.isascii() or not length.isdecimal()
                or len(length) > 8 or int(length) > max_body
                or request.headers.get("transfer-encoding")
            ):
                return JSONResponse({"detail": "Request is too large."}, 413)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data: blob: https://*.giphy.com; connect-src 'self' https://api.giphy.com; "
            "form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
        )
        if api:
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request, _error):
        return JSONResponse({"detail": "Invalid request. Check the fields and try again."}, 422)

    def set_session(db, username, request, response):
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        db.execute("DELETE FROM sessions WHERE expires <= ?", (now,))
        old_token = request.cookies.get(COOKIE)
        if old_token:
            db.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(old_token),))
        db.execute("INSERT INTO sessions VALUES (?, ?, ?)", (token_hash(token), username, now + SESSION_SECONDS))
        response.set_cookie(
            COOKIE, token, max_age=SESSION_SECONDS, httponly=True,
            secure=request.url.scheme == "https", samesite="strict",
        )

    def authenticated(request: Request):
        token = request.cookies.get(COOKIE)
        if token:
            with database(db_path) as db:
                row = db.execute(
                    """SELECT u.* FROM sessions s JOIN users u ON u.username = s.username
                       WHERE s.token_hash = ? AND s.expires > ?""",
                    (token_hash(token), int(time.time())),
                ).fetchone()
            if row:
                expected = request.headers.get("x-chat-user")
                if expected is not None and row["username"] != expected:
                    raise HTTPException(401, "Your account changed in another tab. Reopen Lattice.")
                return row
        raise HTTPException(401, "Sign in to continue.")

    User = Annotated[sqlite3.Row, Depends(authenticated)]

    def profile(row):
        with database(db_path) as db:
            version = avatar_version(db, "user", row["username"])
        return {"username": row["username"], "identity_key": row["identity_key"], "avatar_version": version}

    def publish_prekeys(db, username, keys):
        db.executemany("INSERT OR IGNORE INTO prekeys(username, public_key) VALUES (?, ?)",
                       ((username, key) for key in keys))

    @app.post("/api/register", status_code=201)
    def register(data: Registration, request: Request, response: Response):
        limit_auth(request)
        salt = secrets.token_bytes(16)
        digest = password_hash(data.password, salt)
        with database(db_path, write=True) as db:
            if db.execute("SELECT 1 FROM users WHERE username = ?", (data.username,)).fetchone():
                raise HTTPException(409, "That username is already taken.")
            db.execute(
                "INSERT INTO users VALUES (?, ?, ?, ?, ?, ?)",
                (data.username, salt, digest, data.identity_key, data.signed_prekey, data.signed_prekey_signature),
            )
            publish_prekeys(db, data.username, data.one_time_prekeys)
            set_session(db, data.username, request, response)
        return {"username": data.username, "identity_key": data.identity_key, "avatar_version": None}

    @app.post("/api/login")
    def login(data: Credentials, request: Request, response: Response):
        limit_auth(request)
        with database(db_path) as db:
            row = db.execute("SELECT * FROM users WHERE username = ?", (data.username,)).fetchone()
        digest = password_hash(data.password, row["salt"] if row else bytes(16))
        if not hmac.compare_digest(digest, row["password_hash"] if row else bytes(64)) or not row:
            raise HTTPException(401, "Incorrect username or password.")
        with database(db_path, write=True) as db:
            set_session(db, data.username, request, response)
        return profile(row)

    @app.post("/api/logout", status_code=204)
    def logout(request: Request, response: Response):
        token = request.cookies.get(COOKIE)
        if token:
            authenticated(request)
            with database(db_path, write=True) as db:
                db.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(token),))
        response.delete_cookie(COOKIE, secure=request.url.scheme == "https", httponly=True, samesite="strict")

    @app.get("/api/me")
    def me(user: User):
        return profile(user)

    @app.get("/api/giphy/config")
    def giphy_config(user: User):
        key = os.environ.get("GIPHY_API_KEY", "").strip()
        if not key:
            path = ROOT / "data" / "giphy-api-key"
            try:
                key = path.read_text().strip()
            except FileNotFoundError:
                pass
        if not key:
            raise HTTPException(503, "GIPHY is unavailable on this relay.")
        return {"api_key": key}

    def avatar_response(db, kind, owner):
        row = db.execute("SELECT image FROM avatars WHERE kind = ? AND owner = ?", (kind, owner)).fetchone()
        if not row:
            raise HTTPException(404, "No avatar set.")
        return Response(row["image"], media_type="image/jpeg")

    def update_avatar(kind, owner, encoded, username):
        if kind == "group":
            with database(db_path) as db:
                group_for(db, owner, username)
        image = normalize_avatar(encoded) if encoded is not None else None
        with database(db_path, write=True) as db:
            if image is None:
                db.execute("DELETE FROM avatars WHERE kind = ? AND owner = ?", (kind, owner))
                return {"avatar_version": None}
            version = secrets.token_hex(8)
            db.execute(
                """INSERT INTO avatars(kind, owner, version, image) VALUES (?, ?, ?, ?)
                   ON CONFLICT(kind, owner) DO UPDATE SET version = excluded.version, image = excluded.image""",
                (kind, owner, version, image),
            )
            return {"avatar_version": version}

    @app.get("/api/users/{peer}/avatar")
    def user_avatar(peer: Username, user: User):
        with database(db_path) as db:
            return avatar_response(db, "user", peer)

    @app.post("/api/me/avatar")
    def edit_profile_avatar(data: AvatarUpdate, user: User):
        return update_avatar("user", user["username"], data.image, user["username"])

    @app.get("/api/groups/{group_id}/avatar")
    def group_avatar(group_id: ClientId, user: User):
        with database(db_path) as db:
            group_for(db, group_id, user["username"])
            return avatar_response(db, "group", group_id)

    @app.post("/api/groups/{group_id}/avatar")
    def edit_group_avatar(group_id: ClientId, data: AvatarUpdate, user: User):
        return update_avatar("group", group_id, data.image, user["username"])

    @app.post("/api/prekeys", status_code=204)
    def replenish(data: Prekeys, user: User):
        with database(db_path, write=True) as db:
            publish_prekeys(db, user["username"], data.one_time_prekeys)

    @app.get("/api/users")
    def users(user: User, q: Annotated[str, Query(max_length=24)] = "", avatars: bool = False):
        with database(db_path) as db:
            rows = db.execute(
                """SELECT username FROM users WHERE username != ?
                   AND instr(username, ?) > 0 ORDER BY username LIMIT 30""",
                (user["username"], q.lower().strip()),
            ).fetchall()
            if avatars:
                return [
                    {"username": row["username"], "avatar_version": avatar_version(db, "user", row["username"])}
                    for row in rows
                ]
        return [row["username"] for row in rows]

    @app.get("/api/users/{peer}/bundle")
    def bundle(peer: Username, user: User):
        if peer == user["username"]:
            raise HTTPException(400, "Choose another user.")
        with database(db_path) as db:
            row = db.execute("SELECT * FROM users WHERE username = ?", (peer,)).fetchone()
            if row is None:
                raise HTTPException(404, "No user found.")
            key = db.execute(
                "SELECT public_key FROM prekeys WHERE username = ? AND used = 0 ORDER BY rowid LIMIT 1",
                (peer,),
            ).fetchone()
            if key is None:
                raise HTTPException(409, "Ask this person to open Lattice so their keys can refresh.")
            return {
                "identity_key": row["identity_key"], "signed_prekey": row["signed_prekey"],
                "signed_prekey_signature": row["signed_prekey_signature"], "opk_public": key["public_key"],
            }

    @app.get("/api/chats")
    def chats(user: User):
        username = user["username"]
        with database(db_path) as db:
            rows = db.execute(
                """SELECT c.*, u.identity_key AS peer_identity FROM chats c JOIN users u ON u.username =
                   CASE WHEN c.user_low = ? THEN c.user_high ELSE c.user_low END
                   WHERE c.user_low = ? OR c.user_high = ? ORDER BY c.updated DESC, c.id DESC""",
                (username, username, username),
            ).fetchall()
            remaining = db.execute(
                "SELECT count(*) FROM prekeys WHERE username = ? AND used = 0", (username,),
            ).fetchone()[0]
            groups = db.execute(
                """SELECT g.* FROM group_chats g JOIN group_members m ON m.group_id = g.id
                   WHERE m.username = ? ORDER BY g.updated DESC""", (username,),
            ).fetchall()
            return {
                "chats": [chat_json(db, row, username) for row in rows],
                "groups": [group_json(db, row, username) for row in groups], "prekeys": remaining,
                "avatar_version": avatar_version(db, "user", username),
            }

    @app.post("/api/chats/{peer}")
    def start(peer: Username, data: StartChat, user: User):
        username = user["username"]
        if peer == username:
            raise HTTPException(400, "Choose another user.")
        with database(db_path, write=True) as db:
            existing = conversation(db, username, peer)
            if existing:
                if data.listed and not existing["listed"]:
                    db.execute("UPDATE chats SET listed = 1 WHERE id = ?", (existing["id"],))
                    existing = conversation(db, username, peer)
                return chat_json(db, existing, username)
            peer_user = db.execute("SELECT identity_key FROM users WHERE username = ?", (peer,)).fetchone()
            if not peer_user:
                raise HTTPException(404, "No user found.")
            if peer_user["identity_key"] != data.peer_identity:
                raise HTTPException(409, "The recipient's identity changed.")
            result = db.execute(
                "UPDATE prekeys SET used = 1 WHERE username = ? AND public_key = ? AND used = 0",
                (peer, data.handshake.opk_public),
            )
            if not result.rowcount:
                raise HTTPException(409, "The recipient's one-time key changed. Try again.")
            now = now_ms()
            db.execute(
                """INSERT INTO chats(user_low, user_high, initiator, start_id, handshake, created, updated, listed)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (*sorted((username, peer)), username, data.start_id, data.handshake.model_dump_json(), now, now, data.listed),
            )
            return chat_json(db, conversation(db, username, peer), username)

    @app.post("/api/chats/{peer}/receipt", status_code=204)
    def receipt(peer: Username, data: Receipt, user: User):
        username = user["username"]
        with database(db_path, write=True) as db:
            chat = conversation(db, username, peer)
            if not chat:
                raise HTTPException(404, "Conversation not found.")
            if data.read > data.delivered or data.delivered > chat["last_seq"]:
                raise HTTPException(422, "Invalid receipt position.")
            db.execute(
                """INSERT INTO receipts VALUES (?, ?, ?, ?)
                   ON CONFLICT(chat_id, username) DO UPDATE SET
                   delivered = max(receipts.delivered, excluded.delivered),
                   read = max(receipts.read, excluded.read)""",
                (chat["id"], username, data.delivered, data.read),
            )

    @app.get("/api/chats/{peer}/messages")
    def messages(peer: Username, user: User, request: Request, after: Annotated[int, Query(ge=0, le=2**53-1)] = 0):
        with database(db_path) as db:
            chat = conversation(db, user["username"], peer)
            if not chat:
                raise HTTPException(404, "Conversation not found.")
            rows = []
            total_bytes = 0
            for row in db.execute(
                """SELECT m.*, c.group_id, c.group_seq FROM messages m
                   LEFT JOIN group_copies c ON c.chat_id = m.chat_id AND c.pair_seq = m.seq
                   WHERE m.chat_id = ? AND m.seq > ? ORDER BY m.seq LIMIT 100""", (chat["id"], after),
            ):
                total_bytes += len(row["wire"])
                if rows and total_bytes > MAX_PAGE_BYTES:
                    break
                if row["group_id"] and request.headers.get("x-lattice-groups") != "1":
                    raise HTTPException(426, "Refresh Lattice to receive group messages.")
                rows.append(row)
        return {
            "last_seq": chat["last_seq"],
            "messages": [
                {"seq": row["seq"], "sender": row["sender"], "message_id": row["message_id"],
                 "wire": json.loads(row["wire"]), "sent": row["sent"],
                 "group_id": row["group_id"], "group_seq": row["group_seq"]} for row in rows
            ],
        }

    @app.get("/api/chats/{peer}/protocol")
    def chat_protocol(peer: Username, query: Annotated[ProtocolQuery, Query()], user: User):
        username = user["username"]
        with database(db_path) as db:
            chat = conversation(db, username, peer)
            if not chat:
                raise HTTPException(404, "Conversation not found.")
            return protocol_page(db, username, chat, query)

    @app.post("/api/chats/{peer}/messages")
    def send(peer: Username, data: SendMessage, user: User):
        username = user["username"]
        with database(db_path, write=True) as db:
            chat = conversation(db, username, peer)
            if not chat:
                raise HTTPException(404, "Conversation not found.")
            wire = data.wire.model_dump_json()
            existing = db.execute(
                "SELECT seq, wire FROM messages WHERE chat_id = ? AND sender = ? AND message_id = ?",
                (chat["id"], username, data.message_id),
            ).fetchone()
            if existing:
                if existing["wire"] != wire or existing["seq"] != data.after + 1:
                    raise HTTPException(409, "Conflicting message ID.")
                return {"seq": existing["seq"]}
            if data.after != chat["last_seq"]:
                raise HTTPException(409, "Conversation has new messages.")
            seq = write_pair_event(db, chat, username, data.message_id, wire, now_ms(),
                                   direct=True, notify=data.notify)
            return {"seq": seq}

    @app.post("/api/chats/{peer}/show")
    def show_chat(peer: Username, user: User):
        username = user["username"]
        with database(db_path, write=True) as db:
            chat = conversation(db, username, peer)
            if not chat:
                raise HTTPException(404, "Conversation not found.")
            db.execute("UPDATE chats SET listed = 1 WHERE id = ?", (chat["id"],))
            return chat_json(db, conversation(db, username, peer), username)

    @app.post("/api/groups", status_code=201)
    def start_group(data: StartGroup, user: User):
        username = user["username"]
        members = set(data.members)
        if username in members or len(members) != len(data.members):
            raise HTTPException(422, "Choose distinct group members.")
        with database(db_path, write=True) as db:
            existing = db.execute("SELECT id FROM group_chats WHERE id = ?", (data.id,)).fetchone()
            if existing:
                return group_json(db, group_for(db, data.id, username), username)
            for peer in members:
                if not db.execute("SELECT 1 FROM users WHERE username = ?", (peer,)).fetchone():
                    raise HTTPException(404, "A group member no longer exists.")
            timestamp = now_ms()
            db.execute("INSERT INTO group_chats(id, name, created, updated) VALUES (?, ?, ?, ?)",
                       (data.id, data.name, timestamp, timestamp))
            db.executemany("INSERT INTO group_members(group_id, username) VALUES (?, ?)",
                           ((data.id, member) for member in members | {username}))
            return group_json(db, group_for(db, data.id, username), username)

    @app.get("/api/groups/{group_id}/protocol")
    def group_protocol(group_id: ClientId, query: Annotated[ProtocolQuery, Query()], user: User):
        username = user["username"]
        with database(db_path) as db:
            return protocol_page(db, username, group_for(db, group_id, username), query, group=True)

    @app.get("/api/groups/{group_id}/sent/{message_id}")
    def find_sent(group_id: ClientId, message_id: ClientId, user: User):
        username = user["username"]
        with database(db_path) as db:
            group_for(db, group_id, username)
            event = db.execute(
                "SELECT * FROM group_events WHERE group_id = ? AND sender = ? AND message_id = ?",
                (group_id, username, message_id),
            ).fetchone()
            return {"event": group_event_json(event) if event else None}

    @app.post("/api/groups/{group_id}/messages")
    def send_group(group_id: ClientId, data: SendGroupMessage, user: User):
        username = user["username"]
        with database(db_path, write=True) as db:
            group = group_for(db, group_id, username)
            existing = db.execute(
                "SELECT * FROM group_events WHERE group_id = ? AND message_id = ?",
                (group_id, data.message_id),
            ).fetchone()
            if existing:
                if existing["sender"] != username:
                    raise HTTPException(422, "Message ID is already in use.")
                return group_event_json(existing)
            peers = {row["username"] for row in db.execute(
                "SELECT username FROM group_members WHERE group_id = ? AND username != ?",
                (group_id, username),
            )}
            if {copy.peer for copy in data.copies} != peers or len(data.copies) != len(peers):
                raise HTTPException(422, "Send exactly one copy for every other member.")
            destinations = []
            for copy in data.copies:
                chat = conversation(db, username, copy.peer)
                if not chat or copy.after != chat["last_seq"]:
                    raise HTTPException(409, "A member’s encrypted session has new messages.")
                destinations.append((chat, copy.wire.model_dump_json()))
            seq, sent = group["last_seq"] + 1, now_ms()
            db.execute("INSERT INTO group_events VALUES (?, ?, ?, ?, ?, ?)",
                       (group_id, seq, username, data.message_id, sent, data.notify))
            for chat, wire in destinations:
                pair_seq = write_pair_event(db, chat, username, data.message_id, wire, sent, direct=False, notify=False)
                db.execute("INSERT INTO group_copies VALUES (?, ?, ?, ?)", (chat["id"], pair_seq, group_id, seq))
            db.execute("UPDATE group_chats SET last_seq = ?, updated = ? WHERE id = ?", (seq, sent, group_id))
            return {"seq": seq, "sent": sent, "message_id": data.message_id}

    @app.post("/api/groups/{group_id}/receipt", status_code=204)
    def group_receipt(group_id: ClientId, data: Receipt, user: User):
        username = user["username"]
        with database(db_path, write=True) as db:
            group = group_for(db, group_id, username)
            if data.read > data.delivered or data.delivered > group["last_seq"]:
                raise HTTPException(422, "Invalid receipt position.")
            db.execute(
                """UPDATE group_members SET delivered = max(delivered, ?), read = max(read, ?)
                   WHERE group_id = ? AND username = ?""", (data.delivered, data.read, group_id, username),
            )

    @app.get("/api/{unknown:path}")
    def unknown_api(unknown: str):
        raise HTTPException(404)

    app.mount("/", StaticFiles(directory=DIST, html=True, check_dir=False))
    return app


def main():
    parser = argparse.ArgumentParser(description="Serve Lattice chat and its ciphertext relay.")
    parser.add_argument("--host", default="0.0.0.0", help="Listen address (default: all IPv4 interfaces).")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--db", type=Path, default=Path("data/chat.sqlite3"))
    parser.add_argument("--cert", type=Path)
    parser.add_argument("--key", type=Path)
    args = parser.parse_args()
    if bool(args.cert) != bool(args.key):
        parser.error("Provide both --cert and --key to use a custom HTTPS certificate.")
    if args.host not in LOCAL_HOSTS and not args.cert:
        args.cert = CERT_DIR / "lan.pem"
        args.key = CERT_DIR / "lan-key.pem"
    if args.cert and not (args.cert.is_file() and args.key.is_file()):
        parser.error("HTTPS certificate or key not found. See 'Connect from other devices' in README.md.")
    if not (DIST / "index.html").is_file():
        parser.error("Build the frontend first with npm --prefix frontend run build.")
    uvicorn.run(
        create_app(args.db), host=args.host, port=args.port, proxy_headers=False,
        ssl_certfile=str(args.cert) if args.cert else None,
        ssl_keyfile=str(args.key) if args.key else None,
    )


if __name__ == "__main__":
    main()
