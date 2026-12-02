from __future__ import annotations

from dataclasses import dataclass
from typing import NamedTuple, Optional, Tuple

from . import crypto_utils as C
from .errors import ProtocolError

_ROOT_INFO = b"pqchat/v1/root-ratchet"


class SymmetricRatchet:
    def __init__(self, chain_key: bytes) -> None:
        self._chain_key = chain_key
        self._index = 0

    def step(self) -> Tuple[int, bytes]:
        message_key, self._chain_key = C.kdf_chain(self._chain_key)
        self._index += 1
        return self._index, message_key

    @property
    def index(self) -> int:
        return self._index


class RootStep(NamedTuple):
    rk: bytes
    ck_sender: bytes
    ck_responder: bytes


@dataclass
class KEMRatchet:
    root_key: bytes
    round: int = 0
    own_keypair: Optional[Tuple[bytes, bytes]] = None
    peer_public_key: Optional[bytes] = None


    def step_send(self) -> Tuple[bytes, RootStep]:
        if self.peer_public_key is None:
            raise ProtocolError("no peer KEM public key to encapsulate against")
        kem_ct, shared_secret = C.kem_encapsulate(self.peer_public_key)
        rk_new, ck_send, ck_recv = C.kdf_root(
            self.root_key, shared_secret, info=_ROOT_INFO
        )
        self.round += 1
        self.root_key = rk_new
        self.own_keypair = C.kem_keypair()
        return kem_ct, RootStep(rk=rk_new, ck_sender=ck_send, ck_responder=ck_recv)


    def step_receive(self, kem_ct: bytes) -> RootStep:
        if self.own_keypair is None:
            raise ProtocolError("no own KEM keypair to decapsulate against")
        shared_secret = C.kem_decapsulate(kem_ct, self.own_keypair[1])
        self.own_keypair = None
        rk_new, ck_send, ck_recv = C.kdf_root(
            self.root_key, shared_secret, info=_ROOT_INFO
        )
        self.round += 1
        self.root_key = rk_new
        return RootStep(rk=rk_new, ck_sender=ck_send, ck_responder=ck_recv)

    @property
    def own_public_key(self) -> Optional[bytes]:
        return self.own_keypair[0] if self.own_keypair else None
