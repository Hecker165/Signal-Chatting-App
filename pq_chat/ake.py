from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import Tuple

from . import crypto_utils as C
from .errors import AuthenticationError
from .prekeys import PrekeyBundle, PrekeyStore

_AKE_ROOT_INFO = b"pqchat/v1/ake-root-key"
_AKE_PAYLOAD_INFO = b"pqchat/v1/ake-identity-payload"
_SPK_BINDING_LABEL = b"pqchat/v1/spk-binding"
_TRANSCRIPT_LABEL = b"pqchat/v1/ake-transcript"


@dataclass
class HandshakeMessage:
    kem_ct_spk: bytes
    kem_ct_opk: bytes
    opk_public: bytes
    kem_ephemeral_pk: bytes
    encrypted_identity: bytes

    def to_json(self) -> dict:
        return {
            "ct_spk": C.b64(self.kem_ct_spk),
            "ct_opk": C.b64(self.kem_ct_opk),
            "opk_public": C.b64(self.opk_public),
            "kem_ephemeral_pk": C.b64(self.kem_ephemeral_pk),
            "encrypted_identity": C.b64(self.encrypted_identity),
        }

    @classmethod
    def from_json(cls, obj: dict) -> "HandshakeMessage":
        return cls(
            kem_ct_spk=C.unb64(obj["ct_spk"]),
            kem_ct_opk=C.unb64(obj["ct_opk"]),
            opk_public=C.unb64(obj["opk_public"]),
            kem_ephemeral_pk=C.unb64(obj["kem_ephemeral_pk"]),
            encrypted_identity=C.unb64(obj["encrypted_identity"]),
        )


@dataclass
class InitiatorHandshake:
    root_key: bytes
    transcript_hash: bytes
    ratchet_keypair: Tuple[bytes, bytes]
    peer_identity_key: bytes


@dataclass
class ResponderHandshake:
    root_key: bytes
    transcript_hash: bytes
    peer_ratchet_pk: bytes
    peer_identity_key: bytes


def _transcript(ct_spk: bytes, ct_opk: bytes, kem_ephemeral_pk: bytes) -> Tuple[bytes, bytes]:
    raw = _TRANSCRIPT_LABEL + ct_spk + ct_opk + kem_ephemeral_pk
    return raw, C.sha256(raw)



def alice_initiate(
    identity_signing_key: bytes,
    identity_verify_key: bytes,
    bundle: PrekeyBundle,
) -> Tuple[InitiatorHandshake, HandshakeMessage]:
    if not C.verify(
        bundle.identity_key,
        C.sha256(_SPK_BINDING_LABEL + bundle.signed_prekey),
        bundle.signed_prekey_signature,
    ):
        raise AuthenticationError(
            "Bob's signed prekey signature (sigma_B) failed verification — "
            "bundle may be forged; ABORT session"
        )

    kem_ct_spk, k1 = C.kem_encapsulate(bundle.signed_prekey)
    kem_ct_opk, k2 = C.kem_encapsulate(bundle.one_time_prekeys[0])

    root_key = C.hkdf(ikm=k1 + k2, salt=_SPK_BINDING_LABEL, info=_AKE_ROOT_INFO)

    ratchet_kp = C.kem_keypair()

    transcript, transcript_hash = _transcript(kem_ct_spk, kem_ct_opk, ratchet_kp[0])
    sigma_a = C.sign(identity_signing_key, transcript)

    payload = struct.pack(">H", len(identity_verify_key)) + identity_verify_key + sigma_a
    payload_key = C.hkdf(ikm=root_key, salt=_SPK_BINDING_LABEL, info=_AKE_PAYLOAD_INFO)
    nonce = C.random_bytes(12)
    encrypted_identity = nonce + C.aead_encrypt(payload_key, nonce, payload, aad=transcript)

    message = HandshakeMessage(
        kem_ct_spk=kem_ct_spk,
        kem_ct_opk=kem_ct_opk,
        opk_public=bundle.one_time_prekeys[0],
        kem_ephemeral_pk=ratchet_kp[0],
        encrypted_identity=encrypted_identity,
    )
    state = InitiatorHandshake(
        root_key=root_key,
        transcript_hash=transcript_hash,
        ratchet_keypair=ratchet_kp,
        peer_identity_key=bundle.identity_key,
    )
    return state, message



def bob_respond(identity_verify_key_of_bob: bytes, store: PrekeyStore, message: HandshakeMessage) -> ResponderHandshake:
    k1 = C.kem_decapsulate(message.kem_ct_spk, store.signed_prekey[1])
    k2 = C.kem_decapsulate(message.kem_ct_opk, store.opk_secret(message.opk_public))

    root_key = C.hkdf(ikm=k1 + k2, salt=_SPK_BINDING_LABEL, info=_AKE_ROOT_INFO)

    transcript, transcript_hash = _transcript(
        message.kem_ct_spk, message.kem_ct_opk, message.kem_ephemeral_pk
    )
    payload_key = C.hkdf(ikm=root_key, salt=_SPK_BINDING_LABEL, info=_AKE_PAYLOAD_INFO)
    nonce, ciphertext = message.encrypted_identity[:12], message.encrypted_identity[12:]
    try:
        payload = C.aead_decrypt(payload_key, nonce, ciphertext, aad=transcript)
    except Exception as exc:
        raise AuthenticationError("identity payload failed to decrypt — peer cannot derive RK_0") from exc

    vk_len = struct.unpack(">H", payload[:2])[0]
    alice_verify_key = payload[2 : 2 + vk_len]
    sigma_a = payload[2 + vk_len :]

    if not C.verify(alice_verify_key, transcript, sigma_a):
        raise AuthenticationError("Alice's handshake signature (sigma_A) failed verification — ABORT session")

    return ResponderHandshake(
        root_key=root_key,
        transcript_hash=transcript_hash,
        peer_ratchet_pk=message.kem_ephemeral_pk,
        peer_identity_key=alice_verify_key,
    )
