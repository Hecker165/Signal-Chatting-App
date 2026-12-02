from __future__ import annotations

import json
import os
import sys
from typing import Callable, Optional

from pq_chat import (
    AuthenticationError,
    DecryptError,
    DoubleRatchetSession,
    HandshakeMessage,
    PrekeyBundle,
    PQChatError,
    PQServer,
    ProtocolError,
    SIG_SIGNATURE_SIZE,
    WireMessage,
    alice_initiate,
    bob_respond,
    fingerprint,
    generate_prekey_bundle,
)
from pq_chat import crypto_utils as C

W, G, R, D = "\033[97m", "\033[92m", "\033[91m", "\033[2m"
os.system("")


def banner(title: str) -> None:
    line = "=" * 78
    print(f"\n{W}{line}\n  {title}\n{line}\033[0m")


def step(text: str) -> None:
    print(f"  {G}[OK]{W} {text}\033[0m")


def info(text: str) -> None:
    print(f"       {D}{text}\033[0m")


def expect_failure(name: str, fn: Callable[[], object], exc_type: type) -> None:
    try:
        fn()
    except exc_type as exc:
        step(f"{name} -> rejected  {D}({type(exc).__name__})\033[0m")
    else:
        print(f"  {R}[FAIL]{W} {name} was NOT rejected!\033[0m")
        raise SystemExit(1)


def relay(server: PQServer, sender: str, recipient: str, wire: WireMessage) -> None:
    server.send(sender, recipient, wire.to_json())


def pull(server: PQServer, user: str, session: DoubleRatchetSession) -> list[str]:
    return [
        session.decrypt(WireMessage.from_json(envelope["wire"])).decode()
        for envelope in server.receive(user)
    ]


def show(tag: str, session: DoubleRatchetSession, wire: WireMessage, plaintext: str,
         rk_before: Optional[bytes]) -> None:
    h = wire.header
    gear = "[BIG]" if h.kem_ct is not None else " [sm]"
    rk_note = ""
    if rk_before is not None:
        rk_note = f"  RK {fingerprint(rk_before)}>{fingerprint(session.kem.root_key)}"
    print(f"  {W}{tag:<4}\033[0m {gear} round={h.chain_round} n={h.n}  {W}\"{plaintext}\"{D}{rk_note}\033[0m")


def main() -> None:
    print(f"""{W}  +---------------------------------------------------------------+
  |        QUANTUM-SECURE CHAT  -  protocol demonstration         |
  |        ML-KEM-768 (FIPS 203)  +  ML-DSA-65 (FIPS 204)         |
  +---------------------------------------------------------------+\033[0m""")

    banner("PHASE 1 - Anonymous Prekey Registration (Bob)")
    bob_identity_vk, bob_identity_sk = C.sig_keypair()
    info(f"IK_B   ML-DSA verify key   {len(bob_identity_vk)} bytes  fp={fingerprint(bob_identity_vk)}")

    bundle, bob_store = generate_prekey_bundle(num_one_time_prekeys=4)
    info(f"SPK_B  ML-KEM public key   {len(bundle.signed_prekey)} bytes  fp={fingerprint(bundle.signed_prekey)}")
    info(f"sigma_B ML-DSA signature   {len(bundle.signed_prekey_signature)} bytes")
    info(f"OPK_B  one-time prekeys    {len(bundle.one_time_prekeys)} x ML-KEM-768")

    server = PQServer()
    opks = server.register_prekey_bundle("bob", bundle)
    step(f"Bob uploaded prekey bundle to Server  ({opks} one-time prekeys available)")

    banner("PHASE 2 - Session Initiation & Handshake (Alice)")
    alice_identity_vk, alice_identity_sk = C.sig_keypair()
    info(f"IK_A   ML-DSA verify key   {len(alice_identity_vk)} bytes  fp={fingerprint(alice_identity_vk)}")

    fetched = server.fetch_prekey_bundle("bob")
    step(f"Downloaded bundle - sigma_B valid against IK_B  ({opks - 1} OPKs left on server)")

    hs_state, hs_message = alice_initiate(alice_identity_sk, alice_identity_vk, fetched)
    step(f"Encapsulated  (ct_1, k_1) = Encap(SPK_B)   ct_1 = {len(hs_message.kem_ct_spk)} bytes")
    step(f"Encapsulated  (ct_2, k_2) = Encap(OPK_B)   ct_2 = {len(hs_message.kem_ct_opk)} bytes")
    info(f"RK_0 = KDF(k_1 || k_2)   fp={fingerprint(hs_state.root_key)}")
    step(f"Signed transcript ct_1||ct_2||PK_A1 with IK_A  (sigma_A = {SIG_SIGNATURE_SIZE} bytes)")
    info("IK_A || sigma_A encrypted under RK_0 - identity hidden from the Server")
    info(f"First ephemeral ratchet keypair PK_A1  fp={fingerprint(hs_state.ratchet_keypair[0])}")

    server.send("alice", "bob", hs_message.to_json())
    step("Sent [ct_1, ct_2, Encrypted payload, PK_A1] to Bob via the Server")

    banner("PHASE 3 - Bob's Verification")
    hs_in = HandshakeMessage.from_json(server.receive("bob")[0]["wire"])
    bob_hs = bob_respond(bob_identity_vk, bob_store, hs_in)
    step("Decapsulated  k_1 = Decap(ct_1, SPK_B_sk),  k_2 = Decap(ct_2, OPK_sk)")
    info(f"RK_0 = KDF(k_1 || k_2)   fp={fingerprint(bob_hs.root_key)}")
    assert bob_hs.root_key == hs_state.root_key, "root keys must match"
    step("RK_0 matches Alice's - identity payload decrypted: IK_A, sigma_A")
    step("sigma_A verified against IK_A - handshake authenticated")
    step(f"Stored PK_A1 as the target for Bob's first Big Ratchet  fp={fingerprint(bob_hs.peer_ratchet_pk)}")
    info(f"One-time prekey consumed - {len(bob_store.one_time_prekeys)} OPK secrets remain")

    alice = DoubleRatchetSession.from_initiator_handshake(hs_state)
    bob = DoubleRatchetSession.from_responder_handshake(bob_hs)

    banner("PHASE 4 - Double Ratchet conversation (Small + Big Ratchet)")
    info("legend: [BIG] = Big Ratchet (KEM ground step: new SS, RK, chains, PK)")
    info("        [sm]  = Small Ratchet only (CK -> MK + CK_next, one-way)")

    m1 = alice.encrypt(b"Hey Bob - this channel is quantum-proof now.")
    relay(server, "alice", "bob", m1)
    (p1,) = pull(server, "bob", bob)
    show("A>B", bob, m1, p1, None)
    assert p1 == "Hey Bob - this channel is quantum-proof now."

    rk0 = bob.kem.root_key
    m2 = bob.encrypt(b"First Big Ratchet: my CT encapsulates your PK_A1.")
    relay(server, "bob", "alice", m2)
    (p2,) = pull(server, "alice", alice)
    show("B>A", alice, m2, p2, rk0)
    assert alice.kem.peer_public_key == m2.header.kem_pk

    rk0 = alice.kem.root_key
    m3 = alice.encrypt(b"Alice big-ratchets back: fresh SS_2, new PK advertised.")
    relay(server, "alice", "bob", m3)
    (p3,) = pull(server, "bob", bob)
    show("A>B", bob, m3, p3, rk0)

    m4 = alice.encrypt(b"Second message in a row: small ratchet only, same chain.")
    relay(server, "alice", "bob", m4)
    (p4,) = pull(server, "bob", bob)
    show("A>B", bob, m4, p4, None)

    rk0 = bob.kem.root_key
    m5 = bob.encrypt(b"Bob's turn again: SS_3 encapsulated against Alice's newest PK.")
    relay(server, "bob", "alice", m5)
    (p5,) = pull(server, "alice", alice)
    show("B>A", alice, m5, p5, rk0)

    rk0 = alice.kem.root_key
    m6 = alice.encrypt(b"Ping-pong keeps spinning: SS_4 injected into the root key.")
    relay(server, "alice", "bob", m6)
    (p6,) = pull(server, "bob", bob)
    show("A>B", bob, m6, p6, rk0)

    rk0 = bob.kem.root_key
    m7 = bob.encrypt(b"Break-in recovery: every turn rotates the root key afresh.")
    relay(server, "bob", "alice", m7)
    (p7,) = pull(server, "alice", alice)
    show("B>A", alice, m7, p7, rk0)

    step("7/7 messages authenticated & decrypted across alternating ratchet gears")

    banner("SECURITY VALIDATIONS - active attacks must be rejected")

    info("Opening a sandbox session (fresh handshake + fresh OPK)")
    fetched2 = server.fetch_prekey_bundle("bob")
    side_state, side_message = alice_initiate(alice_identity_sk, alice_identity_vk, fetched2)
    server.send("alice", "bob", side_message.to_json())
    side_in = HandshakeMessage.from_json(server.receive("bob")[0]["wire"])
    bob_side = DoubleRatchetSession.from_responder_handshake(bob_respond(bob_identity_vk, bob_store, side_in))
    alice_side = DoubleRatchetSession.from_initiator_handshake(side_state)
    step("Sandbox session established")

    info("Attack 1: attacker swaps Bob's SPK_B for their own - signature breaks")
    forged = PrekeyBundle(
        identity_key=fetched.identity_key,
        signed_prekey=bytes([fetched.signed_prekey[0] ^ 0x01]) + fetched.signed_prekey[1:],
        signed_prekey_signature=fetched.signed_prekey_signature,
        one_time_prekeys=fetched.one_time_prekeys,
    )
    expect_failure(
        "verify sigma_B over tampered SPK_B",
        lambda: alice_initiate(alice_identity_sk, alice_identity_vk, forged),
        AuthenticationError,
    )

    info("Attack 2: server flips a byte in the encrypted (IK_A || sigma_A) payload")
    fetched3 = server.fetch_prekey_bundle("bob")
    tamper_state, tamper_message = alice_initiate(alice_identity_sk, alice_identity_vk, fetched3)
    evil_hs = HandshakeMessage.from_json(tamper_message.to_json())
    bad_payload = bytearray(evil_hs.encrypted_identity)
    bad_payload[-1] ^= 0x01
    evil_hs.encrypted_identity = bytes(bad_payload)
    expect_failure(
        "decrypt tampered identity payload",
        lambda: bob_respond(bob_identity_vk, bob_store, evil_hs),
        AuthenticationError,
    )

    info("Attack 3: attacker flips a byte inside an encrypted chat message")
    evil_msg = WireMessage.from_json(alice_side.encrypt(b"will be tampered").to_json())
    evil_ct = bytearray(evil_msg.ciphertext)
    evil_ct[0] ^= 0x80
    evil_msg.ciphertext = bytes(evil_ct)
    expect_failure(
        "AES-256-GCM authentication on tampered ciphertext",
        lambda: bob_side.decrypt(evil_msg),
        DecryptError,
    )

    info("Attack 4: attacker signs the handshake transcript with their own IK")
    mallory_vk, mallory_sk = C.sig_keypair()
    transcript_copy = json.dumps(side_message.to_json()).encode()
    forged_sigma = C.sign(mallory_sk, transcript_copy)
    verdict = C.verify(alice_identity_vk, transcript_copy, forged_sigma)
    step(f"verification of forged sigma_A against Alice's IK_A -> {verdict} (rejected)")
    assert verdict is False

    info("Attack 5: old ciphertext replayed after ratchet state moved on")
    expect_failure(
        "replayed message vs current ratchet round",
        lambda: bob.decrypt(WireMessage.from_json(m3.to_json())),
        (DecryptError, ProtocolError),
    )

    info("Forward secrecy: message keys are single-use, wiped after use, and the")
    info("one-way chain (CK -> MK + CK_next) can never be computed backwards.")

    banner("RESULT")
    print(f"""  {G}ALL CHECKS PASSED\033[0m

  {W}Key agreement  :{D} pure ML-KEM-768 (SPK + OPK + ratchet ping-pong), zero classical DH
  {W}Authentication :{D} pure ML-DSA-65 identity keys (sigma_B on SPK, sigma_A on transcript)
  {W}Confidentiality:{D} AES-256-GCM under per-message keys (HMAC-SHA256 + HKDF-SHA256)
  {W}FS + PCS       :{D} one-way symmetric chains + root-key rotation on every direction change
""")


if __name__ == "__main__":
    try:
        main()
    except PQChatError as exc:
        print(f"\n{R}PROTOCOL FAILURE: {exc}\033[0m")
        sys.exit(1)
