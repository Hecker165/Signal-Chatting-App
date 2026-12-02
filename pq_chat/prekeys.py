from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Tuple

from . import crypto_utils as C
from .errors import ProtocolError


@dataclass
class PrekeyBundle:
    identity_key: bytes
    signed_prekey: bytes
    signed_prekey_signature: bytes
    one_time_prekeys: Tuple[bytes, ...]

    def to_json(self) -> dict:
        return {
            "identity_key": C.b64(self.identity_key),
            "signed_prekey": C.b64(self.signed_prekey),
            "signed_prekey_signature": C.b64(self.signed_prekey_signature),
            "one_time_prekeys": [C.b64(k) for k in self.one_time_prekeys],
        }

    @classmethod
    def from_json(cls, obj: dict) -> "PrekeyBundle":
        return cls(
            identity_key=C.unb64(obj["identity_key"]),
            signed_prekey=C.unb64(obj["signed_prekey"]),
            signed_prekey_signature=C.unb64(obj["signed_prekey_signature"]),
            one_time_prekeys=tuple(C.unb64(k) for k in obj["one_time_prekeys"]),
        )


@dataclass
class PrekeyStore:
    identity_key: bytes
    signed_prekey: Tuple[bytes, bytes]
    one_time_prekeys: Dict[bytes, bytes] = field(default_factory=dict)

    def opk_secret(self, opk_public: bytes) -> bytes:
        secret = self.one_time_prekeys.pop(opk_public, None)
        if secret is None:
            raise ProtocolError("handshake references an unknown/consumed one-time prekey")
        return secret


def generate_prekey_bundle(num_one_time_prekeys: int = 5) -> Tuple[PrekeyBundle, PrekeyStore]:
    ik_public, ik_secret = C.sig_keypair()

    spk_public, spk_secret = C.kem_keypair()

    spk_signature = C.sign(ik_secret, C.sha256(b"pqchat/v1/spk-binding" + spk_public))

    opks: List[Tuple[bytes, bytes]] = [C.kem_keypair() for _ in range(num_one_time_prekeys)]

    bundle = PrekeyBundle(
        identity_key=ik_public,
        signed_prekey=spk_public,
        signed_prekey_signature=spk_signature,
        one_time_prekeys=tuple(pk for pk, _ in opks),
    )
    store = PrekeyStore(
        identity_key=ik_secret,
        signed_prekey=(spk_public, spk_secret),
        one_time_prekeys={pk: sk for pk, sk in opks},
    )
    return bundle, store
