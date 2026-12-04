#!/usr/bin/env python3
"""wPEP cold reserve: 2-of-3 P2SH multisig, watched by the node, moved only with two signatures.

Runs on the VPS next to pepecoind (stdlib + peprpc.py). Public data (address, redeemScript, pubkeys) lives in
COLD_FILE (default /etc/wpep-cold.json); private keys never touch this script except for one explicit signing step.

  cold-reserve.py setup --pubkeys HEX1,HEX2,HEX3            createmultisig 2 + importaddress (watch-only, label
                                                             "reserve-cold", no rescan) -> COLD_FILE
  cold-reserve.py balance                                   hot (spendable) / cold (watch-only UTXOs) in PEP
  cold-reserve.py sweep --amount PEP                        hot -> cold (unlocks the hot wallet for 10 s)
  cold-reserve.py refill-create --amount PEP --out F.json   cold -> new hot address (label "reserve-refill-…",
                                                             so the relayer never sees it as a user deposit);
                                                             change back to cold; unsigned tx + prevtxs to F.json
  cold-reserve.py refill-sign --in F.json --wif-file K.wif  adds ONE signature (run twice, with two different keys,
                                                             ideally by two people/places); key read from file, sent
                                                             only inside the RPC body, never stored
  cold-reserve.py refill-send --in F.json                   broadcast once complete (2 of 3 signatures)

Env: PEP_CONF (node conf), PEP_ENV (file with PEP_WALLET_PASSPHRASE, default /etc/wpep-relayer.env), COLD_FILE,
PEP_FEE (absolute fee for refill txs in PEP, default 0.1).
Offline alternative for refill-sign: pepecoin-tx on an offline machine (sign=ALL with load=prevtxs/privatekeys).
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from decimal import ROUND_DOWN, Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from peprpc import PepRpc  # noqa: E402

CONF = os.environ.get("PEP_CONF", "/opt/pepecoin/data/pepecoin.conf")
ENV = os.environ.get("PEP_ENV", "/etc/wpep-relayer.env")
COLD_FILE = Path(os.environ.get("COLD_FILE", "/etc/wpep-cold.json"))
FEE = Decimal(os.environ.get("PEP_FEE", "0.1"))
Q = Decimal("0.00000001")


def rpc() -> PepRpc:
    return PepRpc(CONF, exact=True)


def passphrase() -> str:
    for line in open(ENV):
        if line.startswith("PEP_WALLET_PASSPHRASE="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise SystemExit(f"PEP_WALLET_PASSPHRASE missing in {ENV}")


def cold() -> dict:
    return json.loads(COLD_FILE.read_text())


def d(x) -> Decimal:
    return Decimal(str(x)).quantize(Q)


def cold_utxos(r: PepRpc, c: dict, minconf: int = 1) -> list[dict]:
    return r.call("listunspent", minconf, 9999999, [c["address"]])


def cmd_setup(a):
    if COLD_FILE.exists():
        raise SystemExit(f"{COLD_FILE} exists; a cold reserve is already set up")
    keys = [k.strip() for k in a.pubkeys.split(",") if k.strip()]
    if len(keys) != 3 or any(len(k) != 66 for k in keys):
        raise SystemExit("need exactly 3 compressed pubkeys (66 hex chars)")
    r = rpc()
    ms = r.call("createmultisig", 2, keys)
    r.call("importaddress", ms["address"], "reserve-cold", False)
    info = r.call("validateaddress", ms["address"])
    out = {"address": ms["address"], "redeemScript": ms["redeemScript"], "pubkeys": keys, "required": 2,
           "watchonly": bool(info.get("iswatchonly")), "label": "reserve-cold"}
    COLD_FILE.write_text(json.dumps(out, indent=2))
    os.chmod(COLD_FILE, 0o644)
    print(json.dumps(out, indent=2))


def cmd_balance(a):
    r, c = rpc(), cold()
    hot = d(r.call("getbalance", "*", 1, False))
    cold_sum = sum((d(u["amount"]) for u in cold_utxos(r, c)), Decimal(0))
    print(json.dumps({"hot": str(hot), "cold": str(cold_sum), "reserve": str(hot + cold_sum), "cold_address": c["address"]}))


def cmd_sweep(a):
    r, c = rpc(), cold()
    amount = d(a.amount)
    r.call("walletpassphrase", passphrase(), 10)
    try:
        txid = r.call("sendtoaddress", c["address"], str(d(amount)), "wpep-sweep-hot-to-cold")
    finally:
        r.call("walletlock")
    print(json.dumps({"sweep_txid": txid, "amount": str(amount), "to": c["address"]}))


def cmd_refill_create(a):
    r, c = rpc(), cold()
    amount = d(a.amount)
    utxos = sorted(cold_utxos(r, c), key=lambda u: -d(u["amount"]))
    picked, total = [], Decimal(0)
    for u in utxos:
        picked.append(u)
        total += d(u["amount"])
        if total >= amount + FEE:
            break
    if total < amount + FEE:
        raise SystemExit(f"cold reserve has only {total} PEP (need {amount + FEE})")
    hot_addr = r.call("getnewaddress", f"reserve-refill-{a.tag}")
    outs = {hot_addr: str(d(amount))}
    change = (total - amount - FEE).quantize(Q, rounding=ROUND_DOWN)
    if change > 0:
        outs[c["address"]] = str(d(change))
    hexstr = r.call("createrawtransaction", [{"txid": u["txid"], "vout": u["vout"]} for u in picked], outs)
    prevtxs = [{"txid": u["txid"], "vout": u["vout"], "scriptPubKey": u["scriptPubKey"],
                "redeemScript": c["redeemScript"], "amount": str(d(u["amount"]))} for u in picked]
    doc = {"hex": hexstr, "prevtxs": prevtxs, "to": hot_addr, "amount": str(amount), "fee": str(FEE),
           "change": str(change), "signatures": 0, "complete": False}
    Path(a.out).write_text(json.dumps(doc, indent=2))
    print(json.dumps({k: v for k, v in doc.items() if k != "hex"}, indent=2))


def sig_count(r: PepRpc, hexstr: str) -> int:
    """Signatures present in the multisig scriptSig (fewest over all inputs)."""
    vin = r.call("decoderawtransaction", hexstr)["vin"]
    return min(sum(tok.endswith("[ALL]") for tok in v["scriptSig"]["asm"].split()) for v in vin)


def cmd_refill_sign(a):
    doc = json.loads(Path(a.input).read_text())
    wif = Path(a.wif_file).read_text().strip()
    r = rpc()
    before = sig_count(r, doc["hex"])
    res = r.call("signrawtransaction", doc["hex"], doc["prevtxs"], [wif])
    after = sig_count(r, res["hex"])
    if after <= before:
        raise SystemExit("this key added no signature (wrong key or already signed with it)")
    doc["hex"], doc["complete"] = res["hex"], res["complete"]
    doc["signatures"] = after
    Path(a.input).write_text(json.dumps(doc, indent=2))
    print(json.dumps({"signatures": doc["signatures"], "complete": doc["complete"]}))


def cmd_refill_send(a):
    doc = json.loads(Path(a.input).read_text())
    if not doc.get("complete"):
        raise SystemExit(f"not complete ({doc.get('signatures', 0)} of 2 signatures)")
    txid = rpc().call("sendrawtransaction", doc["hex"])
    doc["txid"] = txid
    Path(a.input).write_text(json.dumps(doc, indent=2))
    print(json.dumps({"refill_txid": txid, "to": doc["to"], "amount": doc["amount"]}))


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("setup"); p.add_argument("--pubkeys", required=True)
    sub.add_parser("balance")
    p = sub.add_parser("sweep"); p.add_argument("--amount", required=True)
    p = sub.add_parser("refill-create"); p.add_argument("--amount", required=True); p.add_argument("--out", required=True)
    p.add_argument("--tag", default="manual")
    p = sub.add_parser("refill-sign"); p.add_argument("--in", dest="input", required=True); p.add_argument("--wif-file", required=True)
    p = sub.add_parser("refill-send"); p.add_argument("--in", dest="input", required=True)
    a = ap.parse_args()
    {"setup": cmd_setup, "balance": cmd_balance, "sweep": cmd_sweep, "refill-create": cmd_refill_create,
     "refill-sign": cmd_refill_sign, "refill-send": cmd_refill_send}[a.cmd](a)
    return 0


if __name__ == "__main__":
    sys.exit(main())
