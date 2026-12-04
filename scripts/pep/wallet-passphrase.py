#!/usr/bin/env python3
"""wPEP hot-wallet passphrase: create once, store in three places, never print it.

  python scripts/pep/wallet-passphrase.py neu      # create (refuses if a copy already exists), store everywhere
  python scripts/pep/wallet-passphrase.py zum-vps  # (re)write PEP_WALLET_PASSPHRASE into /etc/wpep-relayer.env
  python scripts/pep/wallet-passphrase.py pruefen  # compare local copy vs VPS by SHA-256 only

Places: (1) PC  _privat\\wpep\\wallet-passphrase.dpapi (DPAPI, Marlon's Windows account),
        (2) VPS /etc/wpep-relayer.env (chmod 600, root; only this one line is touched),
        (3) tresor eingang (age to the tresor intake key, merged into tresor.age on the next unlock).
Windows only (DPAPI). The value travels to the VPS over ssh stdin, never as an argument.
"""
from __future__ import annotations

import ctypes
import hashlib
import json
import secrets
import subprocess
import sys
from ctypes import wintypes
from pathlib import Path

PROJEKTE = Path(r"C:\Users\Marlon\projekte")
STORE = PROJEKTE / "_privat" / "wpep" / "wallet-passphrase.dpapi"
ENTROPY = b"wpep-wallet-passphrase-v1"
VPS = "root@217.160.46.61"
ENV_FILE = "/etc/wpep-relayer.env"
JARVIS_PY = PROJEKTE / "jarvis" / ".venv" / "Scripts" / "python.exe"
TRESOR = PROJEKTE / "jarvis" / "tools" / "tresor.py"


class _Blob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]


def _dpapi(data: bytes, protect: bool) -> bytes:
    crypt32, kernel32 = ctypes.windll.crypt32, ctypes.windll.kernel32
    buf = ctypes.create_string_buffer(data, len(data))
    ebuf = ctypes.create_string_buffer(ENTROPY, len(ENTROPY))
    src, ent, dst = (_Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))),
                     _Blob(len(ENTROPY), ctypes.cast(ebuf, ctypes.POINTER(ctypes.c_char))), _Blob())
    fn = crypt32.CryptProtectData if protect else crypt32.CryptUnprotectData
    if not fn(ctypes.byref(src), None, ctypes.byref(ent), None, None, 0, ctypes.byref(dst)):
        raise OSError("DPAPI fehlgeschlagen")
    try:
        return ctypes.string_at(dst.pbData, dst.cbData)
    finally:
        kernel32.LocalFree(dst.pbData)


def load() -> str:
    return _dpapi(STORE.read_bytes(), False).decode()


# Runs on the VPS (python3, root): replace/add exactly one line, keep the rest, chmod 600.
_REMOTE = r'''
import os, sys
path = sys.argv[1]
pw = sys.stdin.read().strip()
assert len(pw) >= 20
lines = []
if os.path.exists(path):
    lines = [l for l in open(path).read().splitlines() if not l.startswith("PEP_WALLET_PASSPHRASE=")]
lines.append("PEP_WALLET_PASSPHRASE=" + pw)
fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    f.write("\n".join(lines) + "\n")
os.replace(path + ".tmp", path)
os.chmod(path, 0o600)
print("ok", oct(os.stat(path).st_mode & 0o777))
'''


def to_vps(pw: str) -> None:
    script = _REMOTE.replace("'", "'\"'\"'")
    r = subprocess.run(["ssh", VPS, f"python3 -c '{script}' {ENV_FILE}"], input=pw, text=True,
                       capture_output=True, timeout=60)
    if r.returncode != 0 or not r.stdout.startswith("ok"):
        raise SystemExit(f"VPS-Schreiben fehlgeschlagen: {r.stderr.strip()[:200]}")
    print("VPS:", ENV_FILE, r.stdout.strip())


def vps_hash() -> str:
    r = subprocess.run(["ssh", VPS, f"grep '^PEP_WALLET_PASSPHRASE=' {ENV_FILE} | cut -d= -f2- | tr -d '\\n' | sha256sum"],
                       capture_output=True, text=True, timeout=60)
    return r.stdout.split()[0] if r.stdout else ""


def to_tresor(pw: str) -> None:
    payload = {"fields": {"passphrase": pw, "ort_vps": f"{VPS}:{ENV_FILE} (PEP_WALLET_PASSPHRASE)",
                          "ort_pc": str(STORE), "knoten": "pepecoind mailcow-VPS /opt/pepecoin/data/wallet.dat"},
               "secret": ["passphrase"],
               "note": "wPEP-Bruecke: Passphrase der verschluesselten Hot-Wallet (encryptwallet). Ohne sie sind "
                       "wallet.dat-Backups wertlos."}
    r = subprocess.run([str(JARVIS_PY), str(TRESOR), "eingang", "wPEP Hot-Wallet Passphrase", "--stdin"],
                       input=json.dumps(payload), text=True, capture_output=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"Tresor-Eingang fehlgeschlagen: {r.stderr.strip()[:300]}")
    print("Tresor:", r.stdout.strip()[:200])


def main(cmd: str) -> int:
    if cmd == "neu":
        if STORE.exists():
            raise SystemExit(f"{STORE} existiert schon - nicht ueberschreiben (zum-vps/pruefen benutzen)")
        pw = "-".join(secrets.token_urlsafe(9) for _ in range(4))  # ~288 bit, no shell-special chars
        STORE.parent.mkdir(parents=True, exist_ok=True)
        STORE.write_bytes(_dpapi(pw.encode(), True))
        assert load() == pw
        print("PC:", STORE)
        to_vps(pw)
        to_tresor(pw)
    elif cmd == "zum-vps":
        to_vps(load())
    elif cmd == "pruefen":
        local = hashlib.sha256(load().encode()).hexdigest()
        remote = vps_hash()
        print("gleich" if local == remote else "VERSCHIEDEN", local[:12], remote[:12])
        return 0 if local == remote else 1
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else ""))
