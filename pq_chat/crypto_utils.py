from __future__ import annotations

import base64
import hashlib
import hmac
import os
from typing import Tuple

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

import oqs


KEM_ALG = "ML-KEM-768"
SIG_ALG = "ML-DSA-65"

KEM_PUBLIC_KEY_SIZE = 1184
KEM_SECRET_KEY_SIZE = 2400
KEM_CIPHERTEXT_SIZE = 1088
KEM_SHARED_SECRET_SIZE = 32
SIG_PUBLIC_KEY_SIZE = 1952
SIG_SIGNATURE_SIZE = 3309


if hasattr(oqs.KeyEncapsulation, "encap_secret"):
    def _kem_encap(kem, public_key: bytes) -> Tuple[bytes, bytes]:
        return kem.encap_secret(public_key)

    def _kem_decap(kem, ciphertext: bytes) -> bytes:
        return kem.decap_secret(ciphertext)
else:
    def _kem_encap(kem, public_key: bytes) -> Tuple[bytes, bytes]:
        return kem.encapsulate(public_key)

    def _kem_decap(kem, ciphertext: bytes) -> bytes:
        return kem.decapsulate(ciphertext)



def kem_keypair() -> Tuple[bytes, bytes]:
    with oqs.KeyEncapsulation(KEM_ALG) as kem:
        public_key = kem.generate_keypair()
        secret_key = kem.export_secret_key()
    return public_key, secret_key


def kem_encapsulate(peer_public_key: bytes) -> Tuple[bytes, bytes]:
    with oqs.KeyEncapsulation(KEM_ALG) as kem:
        return _kem_encap(kem, peer_public_key)


def kem_decapsulate(ciphertext: bytes, secret_key: bytes) -> bytes:
    with oqs.KeyEncapsulation(KEM_ALG, secret_key=secret_key) as kem:
        return _kem_decap(kem, ciphertext)



def sig_keypair() -> Tuple[bytes, bytes]:
    with oqs.Signature(SIG_ALG) as sig:
        verify_key = sig.generate_keypair()
        signing_key = sig.export_secret_key()
    return verify_key, signing_key


def sign(secret_key: bytes, message: bytes) -> bytes:
    with oqs.Signature(SIG_ALG, secret_key=secret_key) as sig:
        return sig.sign(message)


def verify(verify_key: bytes, message: bytes, signature: bytes) -> bool:
    with oqs.Signature(SIG_ALG) as sig:
        return sig.verify(message, signature, verify_key)



def hkdf(ikm: bytes, salt: bytes, info: bytes, length: int = 32) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(ikm)


def kdf_root(root_key: bytes, shared_secret: bytes, info: bytes) -> Tuple[bytes, bytes, bytes]:
    out = hkdf(ikm=shared_secret, salt=root_key, info=info, length=96)
    return out[:32], out[32:64], out[64:96]


def kdf_chain(chain_key: bytes) -> Tuple[bytes, bytes]:
    message_key = hmac.new(chain_key, b"\x01", hashlib.sha256).digest()
    next_chain_key = hmac.new(chain_key, b"\x02", hashlib.sha256).digest()
    return message_key, next_chain_key


def message_keys(message_key: bytes, index: int) -> Tuple[bytes, bytes]:
    out = hkdf(ikm=message_key, salt=b"", info=b"pqchat/v1/message/%d" % index, length=44)
    return out[:32], out[32:44]



def aead_encrypt(key: bytes, nonce: bytes, plaintext: bytes, aad: bytes = b"") -> bytes:
    return AESGCM(key).encrypt(nonce, plaintext, aad or None)


def aead_decrypt(key: bytes, nonce: bytes, ciphertext: bytes, aad: bytes = b"") -> bytes:
    return AESGCM(key).decrypt(nonce, ciphertext, aad or None)



def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def fingerprint(data: bytes) -> str:
    return sha256(data).hex()[:12]


def random_bytes(n: int) -> bytes:
    return os.urandom(n)


def wipe(*buffers) -> None:
    for buf in buffers:
        if isinstance(buf, bytearray):
            for i in range(len(buf)):
                buf[i] = 0



def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def unb64(text: str) -> bytes:
    return base64.b64decode(text.encode("ascii"))
