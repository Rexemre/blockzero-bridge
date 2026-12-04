#!/usr/bin/env python3
"""wPEP operator keys on the VPS (pauser = Not-Aus, claim signer): create/store/copy, never print a key.

  python scripts/pep/ops-keys.py pauser-neu       # new pauser key: PC DPAPI + VPS env PEP_PAUSER_KEY + tresor eingang
  python scripts/pep/ops-keys.py pauser-adresse   # address of the stored pauser key
  python scripts/pep/ops-keys.py signer-zum-vps   # claim signer (DPAPI _privat\\bloz_nft\\pep-claim-signer.dpapi) -> PEP_CLAIM_SIGNER_KEY
  python scripts/pep/ops-keys.py pruefen          # compare PC copies vs VPS env by SHA-256 only

Run with the Jarvis venv (uses tools/bloz_nft_setup.py for DPAPI + address derivation). Keys travel to the VPS over
ssh stdin, never as an argument; only the one env line is replaced (chmod 600).
"""
from __future__ import annotations

import hashlib
import json
import secrets
import subprocess
import sys
from pathlib import Path

PROJEKTE = Path(r"C:\Users\Marlon\projekte")
JARVIS = PROJEKTE / "jarvis"
sys.path.insert(0, str(JARVIS))
sys.path.insert(0, str(JARVIS / "tools"))
import bloz_nft_setup as nft  # noqa: E402  (DPAPI entropy jarvis-bloz-nft-v1, address())
from bloz_bot import walletproof as wp  # noqa: E402

PAUSER = PROJEKTE / "_privat" / "wpep" / "pep-pauser.dpapi"
SIGNER = PROJEKTE / "_privat" / "bloz_nft" / "pep-claim-signer.dpapi"
SIGNER_ADDRESS = "0x13d644126fc05aee0c16a16c5534fb950dd4cb12"
VPS = "root@217.160.46.61"
ENV_FILE = "/etc/wpep-relayer.env"
TRESOR = JARVIS / "tools" / "tresor.py"
JARVIS_PY = JARVIS / ".venv" / "Scripts" / "python.exe"

# Runs on the VPS (python3, root): replace/add exactly one line, keep the rest, chmod 600.
_REMOTE = r'''
import os, sys
path, name = sys.argv[1], sys.argv[2]
val = sys.stdin.read().strip()
assert val.startswith("0x") and len(val) == 66
lines = []
if os.path.exists(path):
    lines = [l for l in open(path).read().splitlines() if not l.startswith(name + "=")]
lines.append(name + "=" + val)
fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    f.write("\n".join(lines) + "\n")
os.replace(path + ".tmp", path)
os.chmod(path, 0o600)
print("ok", oct(os.stat(path).st_mode & 0o777))
'''


def _load(path: Path) -> str:
    k = int(nft._dpapi(path.read_bytes(), False).decode(), 16)
    return "0x" + format(k, "064x")


def _address(hexkey: str) -> str:
    return nft.address(int(hexkey, 16)).lower()


def to_vps(name: str, hexkey: str) -> None:
    script = _REMOTE.replace("'", "'\"'\"'")
    r = subprocess.run(["ssh", VPS, f"python3 -c '{script}' {ENV_FILE} {name}"], input=hexkey, text=True,
                       capture_output=True, timeout=60)
    if r.returncode != 0 or not r.stdout.startswith("ok"):
        raise SystemExit(f"VPS-Schreiben fehlgeschlagen: {r.stderr.strip()[:200]}")
    print("VPS:", ENV_FILE, name, r.stdout.strip())


def vps_hash(name: str) -> str:
    r = subprocess.run(["ssh", VPS, f"grep '^{name}=' {ENV_FILE} | cut -d= -f2- | tr -d '\\n' | sha256sum"],
                       capture_output=True, text=True, timeout=60)
    return r.stdout.split()[0] if r.stdout else ""


def to_tresor(hexkey: str, addr: str) -> None:
    payload = {"fields": {"private_key": hexkey, "adresse": addr, "ort_pc": str(PAUSER),
                          "ort_vps": f"{VPS}:{ENV_FILE} (PEP_PAUSER_KEY)"},
               "secret": ["private_key"],
               "note": "wPEP-Bruecke Not-Aus: PAUSER_ROLE auf PepWrapClaim, PepBridge und WPEP (BSC 56). Kann nur "
                       "pausieren, nie entpausieren; Relayer pausiert damit automatisch bei Unterdeckung/Abweichung."}
    r = subprocess.run([str(JARVIS_PY), str(TRESOR), "eingang", "wPEP Not-Aus (Pauser-Schluessel)", "--stdin"],
                       input=json.dumps(payload), text=True, capture_output=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"Tresor-Eingang fehlgeschlagen: {r.stderr.strip()[:300]}")
    print("Tresor:", r.stdout.strip()[:200])


def main(cmd: str) -> int:
    if cmd == "pauser-neu":
        if PAUSER.exists():
            raise SystemExit(f"{PAUSER} existiert schon - nicht ueberschreiben")
        k = secrets.randbelow(wp._N - 1) + 1
        PAUSER.parent.mkdir(parents=True, exist_ok=True)
        PAUSER.write_bytes(nft._dpapi(hex(k).encode(), True))
        hexkey = _load(PAUSER)
        assert int(hexkey, 16) == k
        addr = _address(hexkey)
        print("PC:", PAUSER, "Adresse", addr)
        to_vps("PEP_PAUSER_KEY", hexkey)
        to_tresor(hexkey, addr)
    elif cmd == "pauser-adresse":
        print(_address(_load(PAUSER)))
    elif cmd == "signer-zum-vps":
        hexkey = _load(SIGNER)
        if _address(hexkey) != SIGNER_ADDRESS:
            raise SystemExit("Signer-Adresse passt nicht zum Vertrag")
        to_vps("PEP_CLAIM_SIGNER_KEY", hexkey)
    elif cmd == "pruefen":
        rc = 0
        for name, path in (("PEP_PAUSER_KEY", PAUSER), ("PEP_CLAIM_SIGNER_KEY", SIGNER)):
            if not path.exists():
                print(name, "fehlt am PC")
                rc = 1
                continue
            local = hashlib.sha256(_load(path).encode()).hexdigest()
            remote = vps_hash(name)
            same = local == remote
            print(name, "gleich" if same else "VERSCHIEDEN/fehlt", local[:12], remote[:12])
            rc |= 0 if same else 1
        return rc
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else ""))
