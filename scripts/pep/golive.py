#!/usr/bin/env python3
"""wPEP go-live in one run (only after Marlon's explicit Ja). Without --confirm: checks + plan only, changes nothing.

  <jarvis-venv>\\python.exe scripts\\pep\\golive.py              # dry run: prerequisites and plan
  <jarvis-venv>\\python.exe scripts\\pep\\golive.py --confirm    # live: no limits, deposits + payouts on, page at /pep

Steps (each one skipped when already done, so a rerun after a hiccup is safe):
  1. claim signer key -> /etc/wpep-relayer.env (ops-keys.py signer-zum-vps, over ssh stdin)
  2. PepWrapClaim.setLimits(2^128-1, 2^128-1) with the admin key on the VPS (admin-ops.mjs ACTION=limits)
  3. web/pep -> /opt/blockzero-bridge/web/pep, Caddy: /pep-preview(/...) 301 -> /pep/..., caddy validate + reload
  4. env PEP_MODE=live, PEP_DEPOSITS_ENABLED=true, PEP_PAYOUTS_ENABLED=true, restart wpep-relayer
     (the relayer refuses live without signer, pauser role + BNB, deployment binding -> journal shows why)
  5. checks: /api/pep/status live + not halted + invariant ok, /pep/ 200, /pep-preview/ 301, pep-health ok
Rollback: PEP_MODE=preview in /etc/wpep-relayer.env + restart; Caddy backup *.bak-wpep-live-<ts>.
"""
from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VPS = "root@217.160.46.61"
PY = Path(r"C:\Users\Marlon\projekte\jarvis\.venv\Scripts\python.exe")
CADDY = "/etc/caddy/sites/blockzero-bridge.caddy"
REDIRECT = """	# wPEP live (Marlon 04.12.2026): old preview address -> /pep
	redir /pep /pep/ 301
	# {uri} in redir is the original URI (strip_prefix does not change it) -> regexp capture
	@pepPreview path_regexp pepPreview ^/pep-preview(/.*)?$
	redir @pepPreview /pep{re.pepPreview.1} 301

"""


def ssh(cmd: str, timeout: int = 300, check: bool = True) -> str:
    r = subprocess.run(["ssh", VPS, cmd], capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise SystemExit(f"VPS-Befehl fehlgeschlagen ({r.returncode}): {cmd[:80]}\n{r.stderr.strip()[:400]}")
    return r.stdout


def status() -> dict:
    return json.loads(ssh("curl -s 127.0.0.1:3020/api/pep/status"))


def http(url: str) -> str:
    r = subprocess.run(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code} %{redirect_url}", url],
                       capture_output=True, text=True, timeout=30)
    return r.stdout.strip()


def main(confirm: bool) -> int:
    st = status()
    print("Relayer:", st["mode"], "halted", st["halted"]["active"], "invariant", st.get("invariant", {}).get("ok"),
          "limits", st["limits"]["maxClaimUnits"], st["limits"]["dailyMintCapUnits"])
    keys = subprocess.run([str(PY), str(ROOT / "scripts/pep/ops-keys.py"), "pruefen"], capture_output=True, text=True, timeout=120)
    print(keys.stdout.strip())
    if st["halted"]["active"] or not st.get("invariant", {}).get("ok"):
        raise SystemExit("Relayer gehalten oder Invariante nicht ok: zuerst klären, kein Livegang")
    if not confirm:
        print("TROCKENLAUF: nichts geändert. Mit --confirm ausführen (nur nach Marlons Ja).")
        print(ssh("cd /opt/wpep-relayer && cp /opt/wpep-ops/admin-ops.mjs ./admin-ops.tmp.mjs && ACTION=limits node admin-ops.tmp.mjs; rm -f admin-ops.tmp.mjs"))
        return 0

    ts = time.strftime("%Y%m%d-%H%M%S")
    # 1 signer
    if "PEP_CLAIM_SIGNER_KEY gleich" not in keys.stdout:
        subprocess.run([str(PY), str(ROOT / "scripts/pep/ops-keys.py"), "signer-zum-vps"], check=True, timeout=120)
    # 2 limits
    print(ssh("cd /opt/wpep-relayer && cp /opt/wpep-ops/admin-ops.mjs ./admin-ops.tmp.mjs && ACTION=limits CONFIRM=1 "
              "node admin-ops.tmp.mjs 2>&1 | tee -a /root/wpep-admin-ops.log; rm -f admin-ops.tmp.mjs", timeout=400))
    # 3 web + caddy
    ssh(f"mkdir -p /opt/blockzero-bridge/web/pep && cp -a /opt/blockzero-bridge/web/pep /opt/blockzero-bridge/web/pep.bak-{ts}")
    subprocess.run(["scp", "-q", "-r"] + [str(p) for p in (ROOT / "web/pep").iterdir() if p.name != "test"]
                   + [f"{VPS}:/opt/blockzero-bridge/web/pep/"], check=True, timeout=300)
    caddy = ssh(f"cat {CADDY}")
    if "@pepPreview" not in caddy:
        anchor = "\t# wPEP relayer"
        if anchor not in caddy:
            raise SystemExit("Caddy-Anker nicht gefunden")
        new = caddy.replace(anchor, REDIRECT + anchor, 1)
        ssh(f"cp {CADDY} {CADDY}.bak-wpep-live-{ts}")
        r = subprocess.run(["ssh", VPS, f"cat > {CADDY} && caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 "
                            f"&& systemctl reload caddy && echo reloaded || (cp {CADDY}.bak-wpep-live-{ts} {CADDY}; systemctl reload caddy; exit 9)"],
                           input=new, text=True, capture_output=True, timeout=120)
        print("Caddy:", r.stdout.strip()[-200:], r.returncode)
        if r.returncode != 0:
            raise SystemExit("Caddy-Prüfung fehlgeschlagen, alter Stand wiederhergestellt")
    # 4 env + restart
    ssh(f"cp /etc/wpep-relayer.env /root/wpep-relayer.env.bak-live-{ts}; f=/etc/wpep-relayer.env; "
        "sed -i -E 's/^PEP_MODE=.*/PEP_MODE=live/; s/^PEP_DEPOSITS_ENABLED=.*/PEP_DEPOSITS_ENABLED=true/; "
        "s/^PEP_PAYOUTS_ENABLED=.*/PEP_PAYOUTS_ENABLED=true/' $f; systemctl restart wpep-relayer")
    time.sleep(60)
    # 5 checks
    st = status()
    print(json.dumps({"mode": st["mode"], "deposits": st["depositsEnabled"], "payouts": st["payoutsEnabled"],
                      "halted": st["halted"], "invariant": st.get("invariant", {}).get("ok"), "pauser": st.get("pauser"),
                      "limits": st["limits"]}, indent=1))
    print(ssh("journalctl -u wpep-relayer -n 6 --no-pager | cut -c1-220", check=False))
    for u in ("https://bridge.bloz.org/pep/", "https://bridge.bloz.org/pep-preview/", "https://bridge.bloz.org/pep-preview/pep.js",
              "https://bridge.bloz.org/pep/wpep-logo-200.png", "https://bridge.bloz.org/"):
        print(u, http(u))
    print(ssh("python3 /opt/wpep-ops/pep-health.py --dry-run | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d[\"overall\"],d[\"checks\"])'", check=False))
    ok = st["mode"] == "live" and st["depositsEnabled"] and st["payoutsEnabled"] and not st["halted"]["active"]
    print("LIVE" if ok else "NICHT LIVE - Journal prüfen")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main("--confirm" in sys.argv[1:]))
