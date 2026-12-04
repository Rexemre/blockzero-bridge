#!/usr/bin/env python3
"""wPEP bridge health check — runs every 5 min via pep-health.timer (stdlib only, analog bridge-health.py).

Checks (severity crit > warn > ok):
  service   pepecoind + wpep-relayer active (a relayer that is not installed yet is reported as "missing", warn)
  node      blocks == headers, peers > 0, age of the best block (Pepecoin: 1-minute blocks)
  wallet    hot wallet encrypted (crit in live mode), not left unlocked for long
  relayer   /api/pep/status answers; halted -> crit; BSC cursor lag, cursor ahead of tip, cursor stuck
  review    deposits/unwraps that need a human (orphan, over_cap, reorged, reorg_after_voucher, needs_review, held,
            failed) -> warn
  reserve   /api/pep/reserve: reserve below liabilities (totalSupply + open unwraps + unminted deposits) -> warn on
            the first run, crit from the second run in a row (a sweep hot->cold or a fresh claim is in flight for
            one block); hot share above HOT_SHARE_WARN_PCT -> warn ("Sweep nach kalt")
  alerts    /api/pep/status alerts: needs_review / unwrap gap / pause needed / queued > 1 h (payouts on) -> crit;
            held / invalid / waiting for funds -> warn
  stall     (audit A9) last relayer cycle or PEP deposit poll older than STALL_CRIT_S, a relayer step failing for
            longer than STEP_FAIL_CRIT_MIN, reserve unreadable for 10 min -> crit; invariant not ok -> warn (the relayer
            halts by itself on a real breach); wPEP pause requested -> crit
  pauser    (audit A6) live: pauser key missing, without PAUSER_ROLE on PepWrapClaim or below PAUSER_MIN_BNB -> crit
  journal   relayer "cycle issues" lines in the last 10 min above JOURNAL_ISSUES_WARN -> warn (flapping)
  backup    /var/backups/wpep/last.json younger than BACKUP_MAX_AGE_H
  system    disk usage

Auto-restart (like bridge-health): relayer API dead while the unit is active, or the cycle stalled -> one
`systemctl restart wpep-relayer`, at most once per RESTART_COOLDOWN_MIN (AUTO_RESTART=0 switches it off). A restart
never sends funds; the relayer's own checks (lease, deployment, invariants) run again at start.

It never sends funds, never pauses contracts and never writes into the relayer DB (the relayer pauses by itself). No
Telegram pushes (rule TELEGRAM_NUR_ANTWORTEN): Jarvis reads status.json over SSH (tools/bridgecheck.py, alarm route).

Outputs (STATE_DIR, default /var/lib/pep-health):
  status.json   latest full result
  events.jsonl  alarm opened / escalated / resolved (append-only)
  state.json    memory between runs (cursor, open alarms)

  python3 pep-health.py            # normal run (timer)
  python3 pep-health.py --dry-run  # no state/event write; prints status
Config: /etc/pep-health.env (KEY=VALUE), environment overrides it.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from peprpc import PepRpc  # noqa: E402


def load_env(path: str) -> dict:
    out = {}
    try:
        for line in Path(path).read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    except FileNotFoundError:
        pass
    return out


CFG = {**load_env(os.environ.get("PEP_HEALTH_ENV", "/etc/pep-health.env")), **os.environ}


def cfg(name: str, default):
    v = CFG.get(name)
    if v is None or v == "":
        return default
    return type(default)(v) if not isinstance(default, str) else v


STATE_DIR = Path(cfg("STATE_DIR", "/var/lib/pep-health"))
PEP_CONF = cfg("PEP_CONF", "/opt/pepecoin/data/pepecoin.conf")
API = cfg("PEP_API", "http://127.0.0.1:3020").rstrip("/")
BACKUP_LAST = Path(cfg("BACKUP_LAST", "/var/backups/wpep/last.json"))
NODE_SERVICE = cfg("NODE_SERVICE", "pepecoind")
RELAYER_SERVICE = cfg("RELAYER_SERVICE", "wpep-relayer")
# Test hook: JSON {"pepecoind": "active", "wpep-relayer": "missing"} instead of systemctl.
FAKE_SERVICES = json.loads(cfg("PEP_HEALTH_FAKE_SERVICES", "") or "null")

TIP_AGE_WARN_MIN = cfg("TIP_AGE_WARN_MIN", 20)
TIP_AGE_CRIT_MIN = cfg("TIP_AGE_CRIT_MIN", 60)
HEADER_LAG_WARN = cfg("HEADER_LAG_WARN", 5)
LAG_WARN = cfg("LAG_WARN_BLOCKS", 800)       # BSC ~0.75 s blocks: ~10 min
LAG_CRIT = cfg("LAG_CRIT_BLOCKS", 4000)      # ~50 min
STUCK_MIN = cfg("CURSOR_STUCK_MIN", 15)
HOT_SHARE_WARN_PCT = cfg("HOT_SHARE_WARN_PCT", 20.0)
HOT_SWEEP_MIN_UNITS = cfg("HOT_SWEEP_MIN_UNITS", 100_000 * 10**8)  # below this reserve the share is not meaningful
# operator buffer: warn when reserve - liabilities falls below this (0 = off; set e.g. 20 PEP at go-live)
MIN_SURPLUS_UNITS = int(float(cfg("MIN_SURPLUS_PEP", 0.0)) * 10**8)
UNLOCK_WARN_S = cfg("UNLOCK_WARN_SECONDS", 120)
STALL_CRIT_S = cfg("STALL_CRIT_S", 300)
STEP_FAIL_CRIT_MIN = cfg("STEP_FAIL_CRIT_MIN", 15)
PAUSER_MIN_WEI = int(float(cfg("PAUSER_MIN_BNB", 0.001)) * 10**18)
JOURNAL_ISSUES_WARN = cfg("JOURNAL_ISSUES_WARN", 10)
AUTO_RESTART = cfg("AUTO_RESTART", "1") == "1"
RESTART_COOLDOWN_MIN = cfg("RESTART_COOLDOWN_MIN", 30)
# Test hooks: number of "cycle issues" journal lines; file that records restarts instead of systemctl
FAKE_JOURNAL = cfg("PEP_HEALTH_FAKE_JOURNAL", "")
FAKE_RESTART_LOG = cfg("PEP_HEALTH_FAKE_RESTART_LOG", "")
BACKUP_MAX_AGE_H = cfg("BACKUP_MAX_AGE_H", 26.0)
DISK_WARN, DISK_CRIT = cfg("DISK_WARN_PCT", 88), cfg("DISK_CRIT_PCT", 95)
REVIEW_WORDS = ("orphan", "over_cap", "reorg", "review", "held", "failed", "invalid")

DRY = "--dry-run" in sys.argv
NOW = time.time()
RANK = {"ok": 0, "warn": 1, "crit": 2}


def iso(ts: float | None = None) -> str:
    return datetime.fromtimestamp(ts or NOW, timezone.utc).isoformat(timespec="seconds")


class Result:
    def __init__(self):
        self.checks: dict[str, dict] = {}
        self.metrics: dict = {}

    def add(self, key: str, severity: str, msg: str):
        cur = self.checks.get(key)
        if cur is None or RANK[severity] > RANK[cur["severity"]]:
            self.checks[key] = {"severity": severity, "msg": msg}


def service_state(name: str) -> str:
    if FAKE_SERVICES is not None:
        return FAKE_SERVICES.get(name, "missing")
    try:
        p = subprocess.run(["systemctl", "show", name, "-p", "LoadState", "-p", "ActiveState"],
                           capture_output=True, text=True, timeout=20)
    except Exception:  # noqa: BLE001
        return "unknown"
    kv = dict(l.split("=", 1) for l in p.stdout.splitlines() if "=" in l)
    if kv.get("LoadState") == "not-found":
        return "missing"
    return kv.get("ActiveState", "unknown")


def age_s(iso_ts) -> float | None:
    if not iso_ts:
        return None
    try:
        return NOW - datetime.fromisoformat(str(iso_ts).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def get_json(path: str):
    with urllib.request.urlopen(f"{API}{path}", timeout=15) as r:
        return json.loads(r.read())


def units(v) -> int:
    try:
        return int(str(v))
    except (TypeError, ValueError):
        return 0


def pep(u: int) -> str:
    return f"{u / 10**8:,.2f} PEP".replace(",", "'")


# ---------------------------------------------------------------- checks

def check_services(r: Result) -> tuple[bool, bool]:
    node = service_state(NODE_SERVICE)
    rel = service_state(RELAYER_SERVICE)
    r.metrics["node_service"], r.metrics["relayer_service"] = node, rel
    if node != "active":
        r.add("service:node", "crit", f"Dienst {NODE_SERVICE} ist {node}")
    if rel == "missing":
        r.add("service:relayer", "warn", f"relayer: missing (Dienst {RELAYER_SERVICE} nicht installiert)")
    elif rel != "active":
        r.add("service:relayer", "crit", f"Dienst {RELAYER_SERVICE} ist {rel}")
    return node == "active", rel != "missing"


def check_node(r: Result, live: bool):
    try:
        rpc = PepRpc(PEP_CONF, timeout=20)
        info = rpc.call("getblockchaininfo")
        peers = rpc.call("getconnectioncount")
        best = rpc.call("getblock", info["bestblockhash"])
        wallet = rpc.call("getwalletinfo")
    except Exception as e:  # noqa: BLE001
        r.add("node", "crit", f"Pepecoin-Knoten antwortet nicht ({str(e)[:100]})")
        return
    age_min = (NOW - best["time"]) / 60
    r.metrics.update({"pep_blocks": info["blocks"], "pep_headers": info["headers"], "pep_peers": peers,
                      "pep_tip_age_min": round(age_min, 1)})
    if info["headers"] - info["blocks"] > HEADER_LAG_WARN:
        r.add("node:sync", "warn", f"Knoten nicht synchron ({info['blocks']}/{info['headers']})")
    if peers == 0:
        r.add("node:peers", "crit", "Pepecoin-Knoten hat 0 Peers")
    if age_min > TIP_AGE_CRIT_MIN:
        r.add("node:tip", "crit", f"letzter PEP-Block {age_min:.0f} min alt")
    elif age_min > TIP_AGE_WARN_MIN:
        r.add("node:tip", "warn", f"letzter PEP-Block {age_min:.0f} min alt")

    encrypted = "unlocked_until" in wallet
    r.metrics["wallet_encrypted"] = encrypted
    r.metrics["wallet_balance"] = wallet.get("balance")
    r.metrics["wallet_keypool"] = wallet.get("keypoolsize")
    if not encrypted:
        r.add("wallet:encryption", "crit" if live else "warn", "Hot-Wallet ist NICHT verschluesselt")
    elif wallet["unlocked_until"] and wallet["unlocked_until"] - NOW > UNLOCK_WARN_S:
        r.add("wallet:unlocked", "warn", f"Hot-Wallet noch {int(wallet['unlocked_until'] - NOW)} s entsperrt")
    if (wallet.get("keypoolsize") or 0) < 10:
        r.add("wallet:keypool", "warn", f"Keypool fast leer ({wallet.get('keypoolsize')})")


def flatten(d, prefix=""):
    if isinstance(d, dict):
        for k, v in d.items():
            yield from flatten(v, f"{prefix}{k}.")
    elif isinstance(d, (int, float)) and not isinstance(d, bool):
        yield prefix[:-1], d


def check_relayer(r: Result, prev: dict, installed: bool) -> bool:
    """Returns live-mode flag."""
    try:
        st = get_json("/api/pep/status")
    except Exception as e:  # noqa: BLE001
        if installed:
            r.add("relayer:api", "crit", f"Relayer-API antwortet nicht ({str(e)[:80]})")
        else:
            r.metrics["relayer_api"] = "missing"
        return False
    live = st.get("mode") == "live"
    r.metrics.update({"mode": st.get("mode"), "deposits_enabled": st.get("depositsEnabled"),
                      "payouts_enabled": st.get("payoutsEnabled")})
    halted = st.get("halted") or {}
    if halted.get("active"):
        r.add("relayer:halted", "crit", f"Relayer angehalten seit {halted.get('since')}: {halted.get('reason')}")

    bsc = st.get("bsc") or {}
    cur, tip = units(bsc.get("cursor")), units(bsc.get("tip"))
    if cur and tip:
        lag = tip - cur
        r.metrics.update({"bsc_cursor": cur, "bsc_tip": tip, "bsc_lag": lag})
        if lag < -10:
            r.add("relayer:cursor", "crit", f"BSC-Cursor {cur} liegt vor dem Kopf {tip}")
        elif lag > LAG_CRIT:
            r.add("relayer:cursor", "crit", f"BSC-Cursor {lag} Bloecke hinter dem Kopf")
        elif lag > LAG_WARN:
            r.add("relayer:cursor", "warn", f"BSC-Cursor {lag} Bloecke hinter dem Kopf")
        pc = prev.get("cursor") or {}
        if pc.get("value") == cur and tip > cur + 50 and NOW - pc.get("since", NOW) > STUCK_MIN * 60:
            r.add("relayer:cursor_stuck", "warn", f"BSC-Cursor steht seit {int((NOW - pc['since']) / 60)} min")
        r.metrics["_cursor"] = {"value": cur, "since": pc.get("since", NOW) if pc.get("value") == cur else NOW}

    pending = []
    for key, n in flatten(st.get("counts") or {}):
        if n and any(w in key.lower() for w in REVIEW_WORDS):
            pending.append(f"{key}={n}")
    if pending:
        r.add("relayer:review", "warn", "zu pruefen: " + ", ".join(pending))

    al = st.get("alerts") or {}
    if al.get("needsReview"):
        r.add("payout:needs_review", "crit", f"{al['needsReview']} Auszahlung(en) unklar (needs_review): Wallet pruefen, nie doppelt zahlen")
    if al.get("unwrapGap"):
        r.add("bsc:unwrap_gap", "crit", f"Unwrap-IDs on-chain, aber nicht in der DB: {al['unwrapGap']}")
    if al.get("pauseNeeded"):
        r.add("relayer:pause_needed", "crit", "Angehalten, PepWrapClaim muss von Hand pausiert werden (kein Pauser-Schluessel)")
    if al.get("queuedOver1h") and st.get("payoutsEnabled"):
        r.add("payout:queued_over_1h", "crit", f"{al['queuedOver1h']} Unwrap(s) warten laenger als 1 h")
    if al.get("paidUnconfirmed"):
        r.add("payout:unconfirmed", "crit", f"Auszahlung(en) {al['paidUnconfirmed']} 30 min nach dem Senden unbestaetigt/konfliktiert: Tx pruefen, nie blind neu senden")
    if al.get("held"):
        r.add("payout:held", "warn", f"{al['held']} Unwrap(s) zurueckgehalten (Grenze/Fehlversuche): pruefen, dann release")
    if al.get("invalid"):
        r.add("payout:invalid", "warn", f"{al['invalid']} Unwrap(s) mit ungueltiger/eigener Zieladresse")
    if al.get("payoutWaitingFunds"):
        r.add("payout:funds", "warn", f"Hot-Wallet reicht nicht: {al['payoutWaitingFunds']} -> aus der Kaltreserve nachfuellen")
    if al.get("payoutBlocked"):
        r.add("payout:blocked", "warn", f"Auszahlungen gestoppt durch Vorpruefung: {al['payoutBlocked']}")
    if al.get("payoutFeeHigh"):
        r.add("payout:fee_high", "warn", f"Netzgebuehr ungewoehnlich hoch: {al['payoutFeeHigh']}")
    if al.get("wpepPauseRequested"):
        r.add("relayer:wpep_pause", "crit", "Hinweis auf ungedeckte Praegung: wPEP-Pause angefordert, sofort pruefen")
    ru = age_s(al.get("reserveUnreadableSince"))
    if ru is not None and ru > 600:
        r.add("relayer:reserve_unreadable", "crit", f"Relayer kann die Reserve seit {int(ru / 60)} min nicht lesen: keine Auszahlungen")
    check_stall(r, st)
    check_pauser(r, st, live)
    return live


def check_stall(r: Result, st: dict):
    """A9: a relayer that answers its API but no longer works (same process) is caught here."""
    cyc, poll = age_s(st.get("lastCycle")), age_s(st.get("pepLastPoll"))
    r.metrics["last_cycle_age_s"] = None if cyc is None else int(cyc)
    r.metrics["pep_poll_age_s"] = None if poll is None else int(poll)
    if "lastCycle" in st and (cyc is None or cyc > STALL_CRIT_S):
        r.add("relayer:stalled", "crit", f"letzte Relayer-Runde {'nie' if cyc is None else f'vor {int(cyc)} s'}")
    if "pepLastPoll" in st and (poll is None or poll > STALL_CRIT_S):
        r.add("relayer:pep_poll", "crit", f"PEP-Einzahlungen seit {'nie' if poll is None else f'{int(poll)} s'} nicht mehr abgefragt")
    for name, s in (st.get("steps") or {}).items():
        since = age_s(s.get("since"))
        if not s.get("ok") and since is not None and since > STEP_FAIL_CRIT_MIN * 60:
            r.add(f"relayer:step:{name}", "crit", f"Schritt {name} schlaegt seit {int(since / 60)} min fehl: {str(s.get('error'))[:120]}")
    inv = st.get("invariant") or {}
    if inv and not inv.get("ok"):
        r.add("relayer:invariant", "warn", f"Pruefung Umlauf/Reserve nicht ok: {inv.get('reason')}")


def check_pauser(r: Result, st: dict, live: bool):
    ps = st.get("pauser")
    if not live:
        return
    if not ps:
        r.add("pauser", "crit", "Live ohne Pauser-Angaben: automatische Pause nicht gesichert")
        return
    wei = units(ps.get("bnbWei"))
    r.metrics["pauser_bnb"] = round(wei / 10**18, 6)
    if not ps.get("claimRole"):
        r.add("pauser", "crit", f"Pauser {ps.get('address')} hat keine PAUSER_ROLE auf PepWrapClaim")
    elif wei < PAUSER_MIN_WEI:
        r.add("pauser", "crit", f"Pauser {ps.get('address')} hat nur {wei / 10**18:.6f} BNB Gas (Not-Aus braucht Gas)")
    elif wei < 3 * PAUSER_MIN_WEI:
        r.add("pauser", "warn", f"Pauser-Gas wird knapp: {wei / 10**18:.6f} BNB")


def check_journal(r: Result, installed: bool):
    if not installed:
        return
    if FAKE_JOURNAL != "":
        n = int(FAKE_JOURNAL)
    else:
        try:
            p = subprocess.run(["journalctl", "-u", RELAYER_SERVICE, "--since", "-10min", "-o", "cat", "--no-pager"],
                               capture_output=True, text=True, timeout=20)
            n = sum(1 for l in p.stdout.splitlines() if "cycle issues" in l)
        except Exception:  # noqa: BLE001
            return
    r.metrics["journal_issues_10min"] = n
    if n > JOURNAL_ISSUES_WARN:
        r.add("relayer:journal", "warn", f"{n} wechselnde Fehlerzeilen in 10 min (Relayer flattert)")


def maybe_restart(r: Result, prev: dict) -> float | None:
    """Restart the relayer when its API is dead while the unit runs, or its cycle stalled. Returns the restart time."""
    dead = "relayer:api" in r.checks and r.metrics.get("relayer_service") == "active"
    stalled = "relayer:stalled" in r.checks
    last = float(prev.get("last_restart") or 0)
    if not (dead or stalled) or not AUTO_RESTART or DRY:
        return None
    if NOW - last < RESTART_COOLDOWN_MIN * 60:
        r.add("relayer:restart", "crit", f"Relayer haengt, letzter Auto-Neustart vor {int((NOW - last) / 60)} min: Mensch noetig")
        return None
    why = "API tot" if dead else "Runde steht"
    if FAKE_RESTART_LOG:
        with open(FAKE_RESTART_LOG, "a") as f:
            f.write(f"restart {RELAYER_SERVICE} {why}\n")
    else:
        try:
            subprocess.run(["systemctl", "restart", RELAYER_SERVICE], capture_output=True, timeout=60)
        except Exception as e:  # noqa: BLE001
            r.add("relayer:restart", "crit", f"Auto-Neustart fehlgeschlagen ({str(e)[:60]})")
            return None
    event({"event": "restart", "key": "relayer", "reason": why})
    r.metrics["auto_restart"] = why
    return NOW


def check_reserve(r: Result, installed: bool, prev: dict):
    try:
        rs = get_json("/api/pep/reserve")
    except Exception as e:  # noqa: BLE001
        if installed:
            r.add("reserve", "warn", f"Reserve nicht abrufbar ({str(e)[:80]})")
        return
    hot, cold = units(rs.get("hotUnits")), units(rs.get("coldUnits"))
    reserve, supply = units(rs.get("reserveUnits")) or hot + cold, units(rs.get("totalSupplyUnits"))
    # older relayers had no liabilities field: fall back to the supply alone
    liab = units(rs.get("liabilitiesUnits")) if rs.get("liabilitiesUnits") is not None else supply
    r.metrics.update({"reserve_units": reserve, "supply_units": supply, "liabilities_units": liab, "hot_units": hot, "cold_units": cold})
    if rs.get("backed") is False or reserve < liab:
        runs = int(prev.get("deficit_runs") or 0) + 1
        r.metrics["_deficit_runs"] = runs
        sev = "crit" if runs >= 2 else "warn"
        r.add("reserve:backed", sev, f"Reserve {pep(reserve)} unter Verbindlichkeiten {pep(liab)} (wPEP {pep(supply)}), "
              f"{runs}. Lauf in Folge" + ("" if runs >= 2 else " (Sweep/Claim unterwegs? naechster Lauf entscheidet)"))
    else:
        r.metrics["_deficit_runs"] = 0
        surplus = reserve - liab
        r.metrics["surplus_units"] = surplus
        if MIN_SURPLUS_UNITS > 0 and surplus < MIN_SURPLUS_UNITS:
            r.add("reserve:buffer", "warn", f"Ueberschuss {pep(surplus)} unter {pep(MIN_SURPLUS_UNITS)}: Betreiber-Puffer "
                  "(Label reserve-buffer) nachfuellen, er traegt die Netzgebuehren von Sweep/Nachfuellen")
    if reserve >= HOT_SWEEP_MIN_UNITS and reserve > 0:
        share = 100.0 * hot / reserve
        r.metrics["hot_share_pct"] = round(share, 1)
        if share > HOT_SHARE_WARN_PCT:
            r.add("reserve:hot", "warn", f"Hot-Anteil {share:.0f} % (> {HOT_SHARE_WARN_PCT:.0f} %): Sweep nach kalt")


def check_backup(r: Result):
    try:
        last = json.loads(BACKUP_LAST.read_text())
    except FileNotFoundError:
        r.add("backup", "warn", "noch kein Backup (pep-backup.timer)")
        return
    except Exception as e:  # noqa: BLE001
        r.add("backup", "warn", f"Backup-Status unlesbar ({str(e)[:60]})")
        return
    age_h = (NOW - float(last.get("epoch", 0))) / 3600
    r.metrics["backup_age_h"] = round(age_h, 1)
    if age_h > BACKUP_MAX_AGE_H:
        r.add("backup", "warn", f"letztes Backup {age_h:.0f} h alt")


def check_system(r: Result):
    du = shutil.disk_usage("/")
    pct = 100 * du.used / du.total
    r.metrics["disk_pct"] = round(pct, 1)
    if pct > DISK_CRIT:
        r.add("disk", "crit", f"Disk {pct:.0f} % voll")
    elif pct > DISK_WARN:
        r.add("disk", "warn", f"Disk {pct:.0f} % voll")


# ---------------------------------------------------------------- state / events

def load_state() -> dict:
    try:
        return json.loads((STATE_DIR / "state.json").read_text())
    except Exception:  # noqa: BLE001
        return {}


def event(ev: dict):
    if DRY:
        return
    with open(STATE_DIR / "events.jsonl", "a") as f:
        f.write(json.dumps({"ts": iso(), **ev}) + "\n")


def process_alarms(r: Result, prev: dict) -> dict:
    open_prev = prev.get("alarms") or {}
    now_alarms = {k: v for k, v in r.checks.items() if v["severity"] != "ok"}
    for k, v in now_alarms.items():
        p = open_prev.get(k)
        if p is None:
            event({"event": "alarm", "key": k, **v})
        elif RANK[v["severity"]] > RANK[p["severity"]]:
            event({"event": "escalated", "key": k, **v})
    for k in open_prev:
        if k not in now_alarms:
            event({"event": "resolved", "key": k})
    return {k: {"severity": v["severity"], "since": (open_prev.get(k) or {}).get("since", iso())}
            for k, v in now_alarms.items()}


def main() -> int:
    if not DRY:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
    prev = load_state()
    r = Result()
    node_ok, installed = check_services(r)
    live = check_relayer(r, prev, installed)
    if node_ok:
        check_node(r, live)
    check_reserve(r, installed, prev)
    check_journal(r, installed)
    check_backup(r)
    check_system(r)
    restarted = maybe_restart(r, prev)

    cursor_state = r.metrics.pop("_cursor", None)
    deficit_runs = r.metrics.pop("_deficit_runs", 0)
    overall = max((c["severity"] for c in r.checks.values()), key=RANK.get, default="ok")
    alarms = process_alarms(r, prev)
    status = {"ts": iso(), "overall": overall, "checks": r.checks, "metrics": r.metrics}
    if DRY:
        print(json.dumps(status, indent=2, ensure_ascii=False))
        return 0
    (STATE_DIR / "status.json").write_text(json.dumps(status, indent=2, ensure_ascii=False))
    (STATE_DIR / "state.json").write_text(json.dumps({"alarms": alarms, "cursor": cursor_state or prev.get("cursor"),
                                                        "deficit_runs": deficit_runs,
                                                        "last_restart": restarted or prev.get("last_restart")}))
    print(f"{overall}: " + "; ".join(f"{k}={v['severity']}" for k, v in r.checks.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
