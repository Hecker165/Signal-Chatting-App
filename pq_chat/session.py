from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import Optional

from . import crypto_utils as C
from .ake import InitiatorHandshake, ResponderHandshake
from .errors import DecryptError, ProtocolError
from .ratchets import KEMRatchet, SymmetricRatchet

_BOOTSTRAP_INFO = b"pqchat/v1/bootstrap"


@dataclass
class RatchetHeader:
    kem_ct: Optional[bytes]
    kem_pk: Optional[bytes]
    chain_round: int
    n: int

    def aad(self) -> bytes:
        return b"pqchat/v1/header" + (self.kem_ct or b"") + (self.kem_pk or b"") + struct.pack(
            ">II", self.chain_round, self.n
        )

    def to_json(self) -> dict:
        return {
            "kem_ct": C.b64(self.kem_ct) if self.kem_ct else None,
            "kem_pk": C.b64(self.kem_pk) if self.kem_pk else None,
            "chain_round": self.chain_round,
            "n": self.n,
        }

    @classmethod
    def from_json(cls, obj: dict) -> "RatchetHeader":
        return cls(
            kem_ct=C.unb64(obj["kem_ct"]) if obj["kem_ct"] else None,
            kem_pk=C.unb64(obj["kem_pk"]) if obj["kem_pk"] else None,
            chain_round=int(obj["chain_round"]),
            n=int(obj["n"]),
        )


@dataclass
class WireMessage:
    header: RatchetHeader
    ciphertext: bytes

    def to_json(self) -> dict:
        return {"header": self.header.to_json(), "ciphertext": C.b64(self.ciphertext)}

    @classmethod
    def from_json(cls, obj: dict) -> "WireMessage":
        return cls(header=RatchetHeader.from_json(obj["header"]), ciphertext=C.unb64(obj["ciphertext"]))


class DoubleRatchetSession:
    def __init__(
        self,
        *,
        root_key: bytes,
        transcript_hash: bytes,
        is_initiator: bool,
        own_ratchet_keypair: Optional[tuple] = None,
        peer_ratchet_pk: Optional[bytes] = None,
    ) -> None:
        rk_bootstrap, ck_first, ck_second = C.kdf_root(
            root_key, transcript_hash, info=_BOOTSTRAP_INFO
        )
        send_chain = ck_first if is_initiator else ck_second
        recv_chain = ck_second if is_initiator else ck_first

        self.kem = KEMRatchet(
            root_key=rk_bootstrap,
            own_keypair=own_ratchet_keypair,
            peer_public_key=peer_ratchet_pk,
        )
        self._cks = SymmetricRatchet(send_chain)
        self._ckr = SymmetricRatchet(recv_chain)
        self._last_direction: Optional[str] = None


    @classmethod
    def from_initiator_handshake(cls, hs: InitiatorHandshake) -> "DoubleRatchetSession":
        return cls(
            root_key=hs.root_key,
            transcript_hash=hs.transcript_hash,
            is_initiator=True,
            own_ratchet_keypair=hs.ratchet_keypair,
        )

    @classmethod
    def from_responder_handshake(cls, hs: ResponderHandshake) -> "DoubleRatchetSession":
        return cls(
            root_key=hs.root_key,
            transcript_hash=hs.transcript_hash,
            is_initiator=False,
            peer_ratchet_pk=hs.peer_ratchet_pk,
        )


    def encrypt(self, plaintext: bytes) -> WireMessage:
        kem_ct = None
        if self._last_direction != "send":
            if self.kem.peer_public_key is not None:
                kem_ct, root_step = self.kem.step_send()
                self._cks = SymmetricRatchet(root_step.ck_sender)
                self._ckr = SymmetricRatchet(root_step.ck_responder)
            kem_pk = self.kem.own_public_key
            if kem_pk is None:
                raise ProtocolError("no KEM public key to advertise")
        else:
            kem_pk = self.kem.own_public_key

        n, message_key = self._cks.step()
        mk_buf = bytearray(message_key)
        aes_key, nonce = C.message_keys(bytes(mk_buf), n)
        header = RatchetHeader(kem_ct=kem_ct, kem_pk=kem_pk, chain_round=self.kem.round, n=n)
        ciphertext = C.aead_encrypt(aes_key, nonce, plaintext, aad=header.aad())
        C.wipe(mk_buf, bytearray(aes_key), bytearray(nonce))

        self._last_direction = "send"
        return WireMessage(header=header, ciphertext=ciphertext)


    def decrypt(self, wire: WireMessage) -> bytes:
        if wire.header.kem_ct is not None:
            root_step = self.kem.step_receive(wire.header.kem_ct)
            self.kem.peer_public_key = wire.header.kem_pk
            self._ckr = SymmetricRatchet(root_step.ck_sender)
            self._cks = SymmetricRatchet(root_step.ck_responder)
        elif wire.header.kem_pk is not None and wire.header.kem_pk != self.kem.peer_public_key:
            self.kem.peer_public_key = wire.header.kem_pk

        if wire.header.chain_round != self.kem.round:
            raise ProtocolError(
                f"ratchet round mismatch: header={wire.header.chain_round}, local={self.kem.round}"
            )

        n, message_key = self._ckr.step()
        if n != wire.header.n:
            raise ProtocolError(
                f"out-of-order message: expected index {n}, header says {wire.header.n}"
            )
        mk_buf = bytearray(message_key)
        aes_key, nonce = C.message_keys(bytes(mk_buf), n)
        try:
            plaintext = C.aead_decrypt(aes_key, nonce, wire.ciphertext, aad=wire.header.aad())
        except Exception as exc:
            raise DecryptError(
                "message failed AES-256-GCM authentication (tampered or wrong key)"
            ) from exc
        C.wipe(mk_buf, bytearray(aes_key), bytearray(nonce))

        self._last_direction = "recv"
        return plaintext
