#!/usr/bin/env python3
"""Offline test for pep-health.py: one mock server plays the Pepecoin RPC and the relayer API.

  python deploy/pep/test-pep-health.py      (exit 0 = all scenarios as expected)
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
NOW = int(time.time())
PEP = 10**8

S: dict = {}


def base() -> dict:
    return {
        "rpc": {
            "getblockchaininfo": {"blocks": 100, "headers": 100, "bestblockhash": "ab" * 32},
            "getconnectioncount": 8,
            "getblock": {"time": NOW - 60},
            "getwalletinfo": {"balance": 0, "keypoolsize": 100, "unlocked_until": 0},
        },
        "status": {"mode": "preview", "depositsEnabled": False, "payoutsEnabled": False,
                   "halted": {"active": False, "reason": None, "since": None},
                   "pep": {"blocks": 100, "headers": 100, "peers": 8, "synced": True},
                   "bsc": {"cursor": "1000", "tip": "1010"},
                   "counts": {"deposits": {"seen": 1, "claimed": 3}, "unwraps": {"paid": 2}}},
        "reserve": {"hotUnits": str(50 * PEP), "coldUnits": "0", "reserveUnits": str(50 * PEP),
                    "totalSupplyUnits": str(50 * PEP), "backed": True, "surplusUnits": "0"},
    }


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        key = {"/api/pep/status": "status", "/api/pep/reserve": "reserve"}.get(self.path)
        if not key or S.get(key) is None:
            return self._send(404, {"error": "nf"})
        self._send(200, S[key])

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["content-length"])))
        self._send(200, {"result": S["rpc"][req["method"]], "error": None, "id": req["id"]})


EXTRA_ENV: dict = {}


def run(tmp: Path, conf: Path, port: int, services: dict, backup_epoch: int | None) -> dict:
    last = tmp / "last.json"
    if backup_epoch is None:
        last.unlink(missing_ok=True)
    else:
        last.write_text(json.dumps({"epoch": backup_epoch}))
    env = {**os.environ, "PEP_HEALTH_ENV": str(tmp / "none.env"), "STATE_DIR": str(tmp / "state"),
           "PEP_CONF": str(conf), "PEP_API": f"http://127.0.0.1:{port}", "BACKUP_LAST": str(last),
           "PEP_HEALTH_FAKE_SERVICES": json.dumps(services), "DISK_WARN_PCT": "100", "DISK_CRIT_PCT": "100", **EXTRA_ENV}
    p = subprocess.run([sys.executable, str(HERE / "pep-health.py")], env=env, capture_output=True, text=True, timeout=60)
    assert p.returncode == 0, p.stderr
    return json.loads((tmp / "state" / "status.json").read_text())


def main() -> int:
    srv = HTTPServer(("127.0.0.1", 0), H)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    ok_svc = {"pepecoind": "active", "wpep-relayer": "active"}
    fails = 0
    with tempfile.TemporaryDirectory() as t:
        tmp = Path(t)
        conf = tmp / "pepecoin.conf"
        conf.write_text(f"rpcuser=u\nrpcpassword=p\nrpcport={port}\n")

        def case(name, mutate, services, expect: dict, backup=NOW - 3600, overall=None):
            nonlocal fails
            S.clear()
            S.update(base())
            mutate(S)
            st = run(tmp, conf, port, services, backup)
            got = {k: v["severity"] for k, v in st["checks"].items()}
            bad = [f"{k}: want {v} got {got.get(k, 'ok')}" for k, v in expect.items() if got.get(k, "ok") != v]
            if overall and st["overall"] != overall:
                bad.append(f"overall want {overall} got {st['overall']}")
            print(("ok   " if not bad else "FAIL ") + name + ("" if not bad else "  " + "; ".join(bad)))
            if bad:
                print("     checks:", json.dumps(st["checks"], ensure_ascii=False))
            fails += bool(bad)
            return st

        case("all green", lambda s: None, ok_svc, {}, overall="ok")

        def no_relayer(s):
            s["status"] = None
            s["reserve"] = None
        st = case("relayer missing", no_relayer, {"pepecoind": "active"}, {"service:relayer": "warn"}, overall="warn")
        assert "missing" in st["checks"]["service:relayer"]["msg"]
        case("relayer installed but API dead", no_relayer, ok_svc, {"relayer:api": "crit"})
        case("halted", lambda s: s["status"]["halted"].update(active=True, reason="reorg_after_voucher x:0", since="t"),
             ok_svc, {"relayer:halted": "crit"}, overall="crit")
        not_backed = lambda s: s["reserve"].update(backed=False, totalSupplyUnits=str(60 * PEP))
        case("not backed, 1st run (sweep in flight)", not_backed, ok_svc, {"reserve:backed": "warn"})
        case("not backed, 2nd run in a row", not_backed, ok_svc, {"reserve:backed": "crit"})
        case("deficit gone resets the counter", lambda s: None, ok_svc, {"reserve:backed": "ok"}, overall="ok")
        case("liabilities above reserve (open unwraps), backed flag missing", lambda s: (s["reserve"].pop("backed"),
             s["reserve"].update(liabilitiesUnits=str(55 * PEP))), ok_svc, {"reserve:backed": "warn"})
        case("deficit gone again", lambda s: None, ok_svc, {"reserve:backed": "ok"})
        case("alerts: needs_review + gap", lambda s: s["status"].update(alerts={"needsReview": 1, "unwrapGap": "4", "held": 0}),
             ok_svc, {"payout:needs_review": "crit", "bsc:unwrap_gap": "crit"})
        case("alerts: held + funds", lambda s: s["status"].update(alerts={"held": 2, "payoutWaitingFunds": "unwrap 3 needs 5"}),
             ok_svc, {"payout:held": "warn", "payout:funds": "warn"})
        case("alerts: queued > 1h with payouts on", lambda s: s["status"].update(payoutsEnabled=True, alerts={"queuedOver1h": 1}),
             ok_svc, {"payout:queued_over_1h": "crit"})
        case("alerts: queued > 1h in preview", lambda s: s["status"].update(alerts={"queuedOver1h": 1}),
             ok_svc, {"payout:queued_over_1h": "ok"})
        case("alerts: paid but unconfirmed", lambda s: s["status"].update(alerts={"paidUnconfirmed": "5,7"}),
             ok_svc, {"payout:unconfirmed": "crit"})
        EXTRA_ENV["MIN_SURPLUS_PEP"] = "20"
        case("buffer: surplus below MIN_SURPLUS_PEP", lambda s: s["reserve"].update(liabilitiesUnits=str(40 * PEP)),
             ok_svc, {"reserve:buffer": "warn"})
        case("buffer: surplus fine", lambda s: s["reserve"].update(liabilitiesUnits=str(20 * PEP)),
             ok_svc, {"reserve:buffer": "ok"})
        EXTRA_ENV.clear()
        case("hot share high", lambda s: s["reserve"].update(hotUnits=str(300_000 * PEP), coldUnits=str(700_000 * PEP),
             reserveUnits=str(1_000_000 * PEP), totalSupplyUnits=str(900_000 * PEP)), ok_svc, {"reserve:hot": "warn"})
        case("hot share fine", lambda s: s["reserve"].update(hotUnits=str(100_000 * PEP), coldUnits=str(900_000 * PEP),
             reserveUnits=str(1_000_000 * PEP), totalSupplyUnits=str(900_000 * PEP)), ok_svc, {"reserve:hot": "ok"})

        def unenc(s):
            del s["rpc"]["getwalletinfo"]["unlocked_until"]
        case("wallet unencrypted preview", unenc, ok_svc, {"wallet:encryption": "warn"})

        def unenc_live(s):
            unenc(s)
            s["status"]["mode"] = "live"
        case("wallet unencrypted live", unenc_live, ok_svc, {"wallet:encryption": "crit"})
        case("wallet left unlocked", lambda s: s["rpc"]["getwalletinfo"].update(unlocked_until=NOW + 3600), ok_svc,
             {"wallet:unlocked": "warn"})
        case("cursor lag", lambda s: s["status"]["bsc"].update(cursor="1000", tip="6000"), ok_svc,
             {"relayer:cursor": "crit"})
        case("cursor ahead", lambda s: s["status"]["bsc"].update(cursor="7000", tip="6000"), ok_svc,
             {"relayer:cursor": "crit"})
        case("review counts", lambda s: s["status"]["counts"]["deposits"].update(orphan=1, reorg_after_voucher=1), ok_svc,
             {"relayer:review": "warn"})
        case("node down", lambda s: None, {"pepecoind": "failed", "wpep-relayer": "active"}, {"service:node": "crit"})
        case("no peers + old tip", lambda s: (s["rpc"].update(getconnectioncount=0),
             s["rpc"]["getblock"].update(time=NOW - 7200)), ok_svc, {"node:peers": "crit", "node:tip": "crit"})
        case("backup old", lambda s: None, ok_svc, {"backup": "warn"}, backup=NOW - 30 * 3600)
        case("backup missing", lambda s: None, ok_svc, {"backup": "warn"}, backup=None)
        ev = (tmp / "state" / "events.jsonl").read_text().splitlines()
        print(f"events.jsonl: {len(ev)} lines, last: {ev[-1][:100]}")
    srv.shutdown()
    print("ALL OK" if not fails else f"{fails} FAILED")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
