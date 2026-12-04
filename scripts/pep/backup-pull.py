#!/usr/bin/env python3
"""Fetch the newest wPEP backup from the VPS, verify it, keep it on the PC and hand it to the tresor.

  <jarvis venv python> scripts/pep/backup-pull.py [--tresor auto|immer|nie]

1. scp the newest /var/backups/wpep/pepbackup-*.age (see deploy/pep/pep-backup.sh) to _privat\\wpep\\backups\\ (14 kept).
2. Decrypt it in memory with the tresor intake key (DPAPI, tools/tresor.py) and check: tar checksum, wpep/wallet.dat
   present and matching wallet_sha256, wallet reported as encrypted. Nothing is written in plaintext.
3. Tresor: the file is already a tresor intake entry («wPEP Backup (neuester)»). With --tresor auto it is copied into
   tresor/eingang/ (older pepbackup files there are removed, the newest replaces them) and pushed, when the wallet
   changed since the last hand-over or the last one is older than 7 days. It is merged into tresor.age on the next
   unlock (tresor.py eingang-einmischen / unlock).
Needs the Jarvis venv (pyrage). Exit 0 ok, 1 verification failed.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import shutil
import subprocess
import sys
import tarfile
import time
from pathlib import Path

PROJEKTE = Path(r"C:\Users\Marlon\projekte")
sys.path.insert(0, str(PROJEKTE / "jarvis" / "tools"))
import pyrage  # noqa: E402
import tresor  # noqa: E402  (intake identity + repo paths)

VPS = "root@217.160.46.61"
REMOTE_DIR = "/var/backups/wpep"
LOCAL = PROJEKTE / "_privat" / "wpep" / "backups"
STATE = LOCAL / "tresor-state.json"
KEEP = 14
TRESOR_MAX_AGE = 7 * 86400


def ssh(cmd: str) -> str:
    return subprocess.run(["ssh", VPS, cmd], capture_output=True, text=True, timeout=120, check=True).stdout


def verify(blob: bytes, last: dict) -> dict:
    entry = json.loads(pyrage.decrypt(blob, [tresor._eingang_identity()]).decode("utf-8"))
    f = entry["fields"]
    raw = base64.b64decode(f["tar_gz_b64"])
    if hashlib.sha256(raw).hexdigest() != f["tar_sha256"]:
        raise SystemExit("tar checksum mismatch")
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as t:
        names = t.getnames()
        wallet = t.extractfile("wpep/wallet.dat").read()
    if hashlib.sha256(wallet).hexdigest() != f["wallet_sha256"] or f["wallet_sha256"] != last["wallet_sha256"]:
        raise SystemExit("wallet.dat checksum mismatch")
    if f.get("wallet_verschluesselt") != "ja":
        raise SystemExit("wallet in backup is NOT encrypted")
    return {"title": entry["title"], "files": names, "wallet_bytes": len(wallet), "wallet_sha256": f["wallet_sha256"],
            "hdmasterkeyid": f.get("hdmasterkeyid"), "db": f.get("db")}


def to_tresor(path: Path) -> str:
    repo = tresor.REPO
    git = lambda *a: subprocess.run(["git", "-C", str(repo), *a], capture_output=True, text=True, timeout=120)  # noqa: E731
    git("pull", "-q", "--ff-only")
    eingang = repo / "eingang"
    eingang.mkdir(exist_ok=True)
    for old in eingang.glob("pepbackup-*.age"):
        git("rm", "-q", "--", f"eingang/{old.name}")
        old.unlink(missing_ok=True)
    shutil.copy2(path, eingang / path.name)
    git("add", "--", f"eingang/{path.name}")
    c = git("commit", "-q", "-m", "eingang: wPEP Backup")
    if c.returncode != 0:
        raise SystemExit(f"tresor commit failed: {c.stderr.strip()[:300]}")
    p = git("push", "-q", "origin", "HEAD")
    if p.returncode != 0:
        raise SystemExit(f"tresor push failed: {p.stderr.strip()[:300]}")
    return f"eingang/{path.name}"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tresor", choices=["auto", "immer", "nie"], default="auto")
    a = ap.parse_args()

    last = json.loads(ssh(f"cat {REMOTE_DIR}/last.json"))
    LOCAL.mkdir(parents=True, exist_ok=True)
    dest = LOCAL / last["file"]
    if not dest.exists():
        subprocess.run(["scp", "-q", f"{VPS}:{REMOTE_DIR}/{last['file']}", str(dest)], check=True, timeout=300)
    blob = dest.read_bytes()
    if hashlib.sha256(blob).hexdigest() != last["sha256"]:
        dest.unlink()
        raise SystemExit("download checksum mismatch")
    info = verify(blob, last)
    for old in sorted(LOCAL.glob("pepbackup-*.age"))[:-KEEP]:
        old.unlink()

    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    due = (a.tresor == "immer" or (a.tresor == "auto" and (
        state.get("wallet_sha256") != info["wallet_sha256"] or time.time() - state.get("pushed_epoch", 0) > TRESOR_MAX_AGE)))
    tresor_note = "nicht noetig"
    if due:
        tresor_note = to_tresor(dest)
        STATE.write_text(json.dumps({"wallet_sha256": info["wallet_sha256"], "pushed_epoch": int(time.time()),
                                     "file": dest.name}))
    print(json.dumps({"ok": True, "local": str(dest), "backup_ts": last["ts"], **info, "tresor": tresor_note}, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
