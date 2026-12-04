#!/usr/bin/env python3
"""Minimal Pepecoin Core JSON-RPC client (stdlib only) for the wPEP ops scripts.

Credentials come from the node's pepecoin.conf (rpcuser/rpcpassword/rpcport), so secrets such as the wallet
passphrase never appear in a process list (unlike `pepecoin-cli walletpassphrase <pass>`).

  python3 peprpc.py [--conf /opt/pepecoin/data/pepecoin.conf] METHOD [JSON-PARAM ...]
  e.g. python3 peprpc.py getwalletinfo
       python3 peprpc.py getblockhash 0
"""
from __future__ import annotations

import base64
from decimal import Decimal
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_CONF = os.environ.get("PEP_CONF", "/opt/pepecoin/data/pepecoin.conf")


def read_conf(path: str) -> dict:
    out: dict = {}
    section = ""
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1]
            continue
        if "=" in line:
            k, v = line.split("=", 1)
            # options of the [regtest]/[test] sections override the global ones for that network
            key = f"{section}.{k.strip()}" if section else k.strip()
            out[key] = v.strip()
    return out


class PepRpc:
    def __init__(self, conf: str = DEFAULT_CONF, port: int | None = None, timeout: float = 60, exact: bool = False):
        # exact=True: amounts come back as Decimal (no float rounding above ~90 M PEP, audit B5)
        self._parse_float = Decimal if exact else float
        c = read_conf(conf)
        net = "regtest" if c.get("regtest") == "1" else ("test" if c.get("testnet") == "1" else "")
        get = lambda k, d=None: c.get(f"{net}.{k}") or c.get(k) or d  # noqa: E731
        self.url = f"http://127.0.0.1:{port or get('rpcport', '33873')}/"
        self.auth = base64.b64encode(f"{get('rpcuser', '')}:{get('rpcpassword', '')}".encode()).decode()
        self.timeout = timeout
        self._id = 0

    def call(self, method: str, *params):
        self._id += 1
        body = json.dumps({"jsonrpc": "1.0", "id": self._id, "method": method, "params": list(params)}).encode()
        req = urllib.request.Request(self.url, data=body, headers={
            "content-type": "application/json", "authorization": f"Basic {self.auth}"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                res = json.loads(r.read(), parse_float=self._parse_float)
        except urllib.error.HTTPError as e:  # core answers RPC errors with HTTP 500 + JSON body
            try:
                res = json.loads(e.read(), parse_float=self._parse_float)
            except Exception:
                raise RuntimeError(f"{method}: HTTP {e.code}") from None
        if res.get("error"):
            raise RuntimeError(f"{method}: {res['error'].get('message')} (code {res['error'].get('code')})")
        return res["result"]


def main(argv: list[str]) -> int:
    conf = DEFAULT_CONF
    if len(argv) >= 2 and argv[0] == "--conf":
        conf, argv = argv[1], argv[2:]
    if not argv:
        print(__doc__)
        return 2
    params = []
    for p in argv[1:]:
        try:
            params.append(json.loads(p))
        except json.JSONDecodeError:
            params.append(p)
    print(json.dumps(PepRpc(conf).call(argv[0], *params), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
