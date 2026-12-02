from __future__ import annotations

from typing import Dict, List

from .prekeys import PrekeyBundle


class PQServer:
    def __init__(self) -> None:
        self._bundles: Dict[str, PrekeyBundle] = {}
        self._inboxes: Dict[str, List[dict]] = {}


    def register_prekey_bundle(self, user: str, bundle: PrekeyBundle) -> int:
        self._bundles[user] = bundle
        return len(bundle.one_time_prekeys)

    def fetch_prekey_bundle(self, user: str) -> PrekeyBundle:
        bundle = self._bundles.get(user)
        if bundle is None:
            raise KeyError(f"no prekey bundle registered for {user!r}")
        if not bundle.one_time_prekeys:
            raise KeyError(f"one-time prekey pool for {user!r} exhausted")
        return self._pop_opk(user)


    def send(self, sender: str, recipient: str, wire: dict) -> None:
        self._inboxes.setdefault(recipient, []).append({"from": sender, "wire": wire})

    def receive(self, user: str) -> List[dict]:
        messages = self._inboxes.get(user, [])
        self._inboxes[user] = []
        return messages


    def _pop_opk(self, user: str) -> PrekeyBundle:
        bundle = self._bundles[user]
        remaining = list(bundle.one_time_prekeys)
        handed_out = remaining.pop(0)
        self._bundles[user] = PrekeyBundle(
            identity_key=bundle.identity_key,
            signed_prekey=bundle.signed_prekey,
            signed_prekey_signature=bundle.signed_prekey_signature,
            one_time_prekeys=tuple(remaining),
        )
        return PrekeyBundle(
            identity_key=bundle.identity_key,
            signed_prekey=bundle.signed_prekey,
            signed_prekey_signature=bundle.signed_prekey_signature,
            one_time_prekeys=(handed_out,),
        )
