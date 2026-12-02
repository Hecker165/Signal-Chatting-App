# Lattice — Quantum-Secure Chat

A purely **post-quantum** Signal-style messaging protocol: a lattice-based
Authenticated Key Exchange (PQ-X3DH) followed by a post-quantum adaptation of
the **Double Ratchet**, with every classical Diffie-Hellman operation replaced
by NIST-standardized lattice primitives — defending against
*"harvest now, decrypt later"* attacks.

| Role | Primitive | Standard |
|---|---|---|
| Key encapsulation (prekeys + ratchet) | **ML-KEM-768** (Kyber-768) | FIPS 203 |
| Digital signatures (identity) | **ML-DSA-65** (Dilithium3) | FIPS 204 |
| Key derivation | HKDF-SHA256 / HMAC-SHA256 | RFC 5869 / 2104 |
| Message encryption | AES-256-GCM | SP 800-38D |

Zero classical DH anywhere in the stack.

## Run the web app

Use Python 3.11 or later and Node.js 22.12 or later. From the project root:

```sh
python3.11 -m venv .venv
.venv/bin/python -m pip install -r requirements-web.txt
npm --prefix frontend ci
npm --prefix frontend run build
```

The default command is `.venv/bin/python chat_server.py`. It serves the app
over HTTPS on port 8000 on all IPv4 interfaces. Set up the LAN certificate below
once before running it. For a loopback session, run
`.venv/bin/python chat_server.py --host 127.0.0.1` and open **http://localhost:8000**.

### Connect from other devices

Set up a certificate with [mkcert](https://github.com/FiloSottile/mkcert) or use
a certificate from a CA your devices already trust. The certificate must cover
the address your devices will open. For example, if the host's LAN IP is
`192.168.1.20`:

```sh
mkdir -p certs
CAROOT="$PWD/certs/ca" mkcert -cert-file certs/lan.pem -key-file certs/lan-key.pem 192.168.1.20 localhost 127.0.0.1
.venv/bin/python chat_server.py
```

Install and trust the CA's **public** root certificate (`certs/ca/rootCA.pem`)
on each client device. Keep
`rootCA-key.pem` and `lan-key.pem` on the host. On iOS, enable full trust for the
installed root in **Settings → General → About → Certificate Trust Settings**.
Allow TCP port 8000 through the host's firewall if needed, then visit
**https://192.168.1.20:8000** on the same network. Each person registers on their
own device. Use the same URL every time because browser storage is scoped to
the address, scheme, and port.

After opening the app, create an account and choose **New chat**. Select a
username for a direct chat or choose **Group**, name it, and select 2 to 5 other
people. Each member sees the chat in their list. Membership is fixed when the
group is created. For multiple accounts on one machine, use separate browser
profiles so each has its own sign-in cookie. If you registered over
localhost HTTP, use the loopback command and original address to access those
keys.

### Messages, attachments, and receipts

- Use the paperclip to send an image or file up to 5 MB, with an optional
  caption. Common image formats preview in chat, and attachments can be
  downloaded. File names and contents are encrypted with the message.
- Use the forward button on a message and choose a direct or group chat.
  Forwarded text, attachments, and GIF links are encrypted for the destination.
- Use **GIF** in the composer to browse or search GIPHY, select a GIF, and
  send it with an optional caption. The browser uses GIPHY's official SDK.
  Configure the relay with `GIPHY_API_KEY` or put the key on one line in
  `data/giphy-api-key`. The relay provides this client API key to signed-in
  browsers. GIF searches and playback need internet access. The GIF link is
  encrypted in chat, and GIPHY serves the media directly to viewers.
- Select your profile in the sidebar to add, replace, or remove your photo.
  Group members can change their group's photo from the member dialog.
  The relay stores these avatars for display in the app.
- On desktop, use the smile icon beside the composer to insert an emoji.
  Use the reaction button on a message on desktop or mobile. Selecting
  your current reaction again removes it.
- One tick means the relay stored the message. Two ticks mean the recipient's
  browser downloaded and decrypted it. Blue ticks mean the message was
  visible in the recipient's active chat. The relay stores receipt positions
  as routing metadata. In groups, double ticks and blue ticks apply once all
  other members reach each stage.
- The notification bell lists unread direct and group messages. New messages
  in other chats also show a notice while the app is visible. Notifications
  appear inside Lattice and require no device permissions.
- After an update, restart the relay and refresh on both devices. If the
  browser asks you to close older Lattice tabs, close them and reload so it
  can upgrade its local storage.

### Demo mode

Open your profile and turn on **Demo mode**. Select the lock on a message to
inspect its ciphertext preview, authentication tag, public ratchet header, and
key-derivation steps. Open **Ratchets** in a conversation to see when the
initial key exchange, root rotations, and message chain steps took place.
An outgoing group message shows a separate encrypted copy for each recipient.
The setting is off by default and saved per account in this browser.
Private keys and message keys stay in the browser.

### How the web app stores data

- The React app uses [Embossed UI](https://ui.ikramhasan.com/), with components
  and theme tokens from its official registry.
- The browser generates ML-DSA-65 identity keys and ML-KEM-768 prekeys at
  registration. It runs the handshake and both ratchets with Noble and uses Web
  Crypto for AES-GCM. Private keys and readable history stay in IndexedDB in
  the browser profile that created the account. Keep that profile and site data
  to retain access. There is no key recovery or device transfer.
- The Python relay stores accounts, public keys, ciphertext, and routing
  metadata in `data/chat.sqlite3`. For each group send, the browser encrypts
  a copy for each other member through their pair ratchet, and the relay
  commits the copies together. The relay knows who is chatting and when, plus
  group names and membership. Use a
  current browser, trust the host that serves the app, and compare the chat's
  safety number with your contact to verify their identity independently.
- This is a research prototype. The Python demo below runs independently of the
  web app and still uses liboqs.

## Run the Python protocol demo

```bash
pip install -r requirements.txt
python demo_chat.py
```

> **liboqs native library.** `liboqs-python` needs the native `liboqs` C
> library. If it isn't found, liboqs-python ≥ 0.16 auto-builds it (needs
> CMake ≥ 3.15 + a compiler). A minimal build of just the two algorithms we
> use installs to `~/_oqs`:
>
> ```bash
> git clone --depth 1 --branch 0.16.0 https://github.com/open-quantum-safe/liboqs
> cmake -S liboqs -B build -DBUILD_SHARED_LIBS=ON -DOQS_BUILD_ONLY_LIB=ON \
>       -DOQS_MINIMAL_BUILD="KEM_ml_kem_768;SIG_ml_dsa_65" \
>       -DCMAKE_INSTALL_PREFIX="$HOME/_oqs" -DCMAKE_WINDOWS_EXPORT_ALL_SYMBOLS=TRUE
> cmake --build build --config Release --parallel && cmake --build build --config Release --target install
> ```

## Protocol overview

### Part 1 — Initial Key Exchange (Post-Quantum AKE)

```
Bob (registration)                    Server (untrusted)              Alice (initiation)
-----------------                     ------------------              ------------------
IK_B    = ML-DSA keypair
SPK_B   = ML-KEM keypair
sigma_B = Sign(IK_B_sk, SPK_B)
OPK_B   = N x ML-KEM keypairs
        ---- upload bundle -------->   stores; burns one OPK per fetch
                                       <---- fetch bundle ------------ verifies sigma_B (IK_B)
                                                                       (ct_1, k_1) = Encap(SPK_B)
                                                                       (ct_2, k_2) = Encap(OPK_B)
                                                                       RK_0 = KDF(k_1 || k_2)
                                                                       sigma_A = Sign(IK_A_sk, ct_1||ct_2||PK_A1)
                                                                       payload = AES-GCM(RK_0, IK_A || sigma_A)
                                                                       (PK_A1, SK_A1) = first ratchet keypair
                                       <--- [ct_1, ct_2, payload, PK_A1]
k_1 = Decap(ct_1, SPK_B_sk)            (server sees opaque bytes)
k_2 = Decap(ct_2, OPK_sk)  [OPK burned]
RK_0 = KDF(k_1 || k_2)                 == Alice's RK_0
decrypt payload -> IK_A, sigma_A
verify sigma_A (IK_A)                  ABORT on failure
store PK_A1                            target of Bob's first Big Ratchet
```

* **Identity hiding:** Alice's `(IK_A || sigma_A)` travels encrypted under
  RK_0-derived keys, so the server cannot tell who is talking to whom.
* **Transcript authentication:** `sigma_A` covers `ct_1 || ct_2 || PK_A1`
  (the full transcript), so no ratchet material can be swapped by an attacker.

### Part 2 — The Post-Quantum Double Ratchet

**The Small Ratchet — symmetric "baby step"** (`pq_chat.ratchets.SymmetricRatchet`)
For every message in a single direction the sending chaining key is ratcheted
forward by a one-way KDF:

```
MK, CK_next = KDF(CK_current)
ciphertext  = AES-256-GCM(MK -> key+nonce, plaintext, AAD=header)
```

One-wayness gives **forward secrecy per message**: a compromised CK cannot
rewind past message keys. Message keys are single-use and wiped after use;
the AES key and 96-bit nonce are expanded from MK via HKDF, so nonces never
repeat and nothing random rides on the wire.

**The Big Ratchet — KEM "ground step"** (`pq_chat.ratchets.KEMRatchet`)
On every direction change the new sender injects fresh entropy with a KEM
ping-pong that completely replaces the classical DH ratchet:

```
Alice's turn:  (CT, SS) = Encap(PK_B_latest)
               RK_new, CK_send, CK_recv = KDF(RK_old || SS)
               (PK_A_new, SK_A_new) = fresh ML-KEM keypair
               header: [CT, PK_A_new, round, n]
Bob's turn:    SS = Decap(CT, SK_B) -> same RK_new, mirrored chains
               (his SK_B keypair is retired after one use)
Bob replies:   (CT', SS') = Encap(PK_A_new) ... and the ping-pong continues
```

The root key is rotated with brand-new lattice entropy on **every turn**,
which delivers **break-in recovery (post-compromise security)**: after a key
compromise ends, one completed ping-pong turn restores a clean channel.

```
     direction change? ──> BIG ratchet:  Encap(peer PK) -> RK_new + CK_send/CK_recv + new PK
     same direction    ──> SMALL ratchet: CK -> MK + CK_next -> AES-256-GCM
```

## Project layout

```
pq_chat/
  crypto_utils.py   ML-KEM-768 / ML-DSA-65 / HKDF / HMAC chain / AES-256-GCM
  prekeys.py        Phase 1: Bob's prekey bundle (IK_B, SPK_B, sigma_B, OPKs)
  server.py         Untrusted store-and-forward server (bundle dir + inbox)
  ake.py            Phases 2-3: alice_initiate() / bob_respond()  (PQ-X3DH)
  ratchets.py       SymmetricRatchet (small) + KEMRatchet (big)
  session.py        DoubleRatchetSession: full state machine + wire format
demo_chat.py        Executable end-to-end demo + attack validations
```

## Demo output (abridged)

```
PHASE 1 - Anonymous Prekey Registration (Bob)
  [OK] Bob uploaded prekey bundle to Server  (4 one-time prekeys available)
PHASE 2 - Session Initiation & Handshake (Alice)
  [OK] Encapsulated  (ct_1, k_1) = Encap(SPK_B)   ct_1 = 1088 bytes
  [OK] Encapsulated  (ct_2, k_2) = Encap(OPK_B)   ct_2 = 1088 bytes
       RK_0 = KDF(k_1 || k_2)   fp=e68d7b551db5
PHASE 3 - Bob's Verification
  [OK] sigma_A verified against IK_A - handshake authenticated
  [OK] Stored PK_A1 as the target for Bob's first Big Ratchet
PHASE 4 - Double Ratchet conversation
  A>B   [sm] round=0 n=1  "Hey Bob - this channel is quantum-proof now."
  B>A  [BIG] round=1 n=1  "First Big Ratchet: my CT encapsulates your PK_A1."  RK 6274..>c9a1..
  A>B  [BIG] round=2 n=1  "Alice big-ratchets back: fresh SS_2 ..."            RK c9a1..>39f1..
  A>B   [sm] round=2 n=2  "Second message in a row: small ratchet only ..."
SECURITY VALIDATIONS
  [OK] forged prekey bundle / tampered identity payload / tampered ciphertext /
       forged identity signature / replayed message  -> all rejected
RESULT: ALL CHECKS PASSED
```

The demo also runs a 3-trial randomized stress test pattern internally
(`demo_chat.py` conversation section); a separate scripted stress run of
180 random-direction messages across 3 fresh sessions confirmed the ratchet
rounds of both parties stay in lockstep.

## Security properties

| Property | Mechanism |
|---|---|
| Quantum-safe confidentiality | ML-KEM-768 encapsulations at handshake **and** every ratchet turn |
| Mutual authentication | ML-DSA-65 signatures over the full handshake transcript (`sigma_B`, `sigma_A`) |
| Server-side metadata minimization | Identity payload encrypted under RK_0; one-time prekeys burned per session |
| Forward secrecy | One-way symmetric chains; single-use, wiped message keys; retired KEM keypairs |
| Break-in recovery (PCS) | Root key rotated with fresh KEM entropy on every direction change |
| Replay / reordering protection | Monotonic `(chain_round, n)` in authenticated header AAD |
| Tamper detection | AES-256-GCM tags; headers bound as AAD |

## Limitations of the Python protocol demo

* **Strictly in-order delivery.** A message that fails authentication or
  arrives out of order consumes its chain slot; production Signal caches
  *skipped message keys* to tolerate reordering. `n` mismatches raise
  `ProtocolError` by design here.
* **Identity verification is out-of-band.** Bob learns IK_A from the
  handshake; a real deployment pins identity keys via a PKI / safety-number
  comparison to prevent a MITM with a forged server bundle.
* **Key persistence, multi-device, OPK replenishment** are not implemented.
* Python's garbage collector means `wipe()` is best-effort; secrets are not
  guaranteed zeroized at the memory level.

## References

* Signal Double Ratchet spec — Marliere, Perrin, *The Double Ratchet*
* NIST FIPS 203 (ML-KEM), FIPS 204 (ML-DSA)
* liboqs / liboqs-python — Open Quantum Safe project
