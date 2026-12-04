#!/usr/bin/env bash
# Encrypt the wPEP hot wallet (pepecoind node wallet) once, before go-live.
#
#   sudo bash encrypt-wallet.sh [--conf /opt/pepecoin/data/pepecoin.conf] [--service pepecoind]
#                               [--env /etc/wpep-relayer.env] [--start-cmd "…"]
#
# The passphrase is read from PEP_WALLET_PASSPHRASE in the env file (chmod 600, created by the operator; copy kept
# DPAPI-protected in _privat and in the tresor). It is passed to the node over JSON-RPC (peprpc.py), never on a command
# line. Steps: refuse if already encrypted -> backupwallet (pre) -> encryptwallet (Dogecoin-1.14 lineage: the node
# shuts down and a NEW HD master key is generated, so the pre-backup is obsolete afterwards) -> start node -> verify
# locked + keypool + unlock test -> backupwallet (post, this is the one that matters).
set -euo pipefail

CONF=/opt/pepecoin/data/pepecoin.conf
SERVICE=pepecoind
ENV_FILE=/etc/wpep-relayer.env
START_CMD=""
while [ $# -gt 0 ]; do
  case "$1" in
    --conf) CONF="$2"; shift 2 ;;
    --service) SERVICE="$2"; shift 2 ;;
    --env) ENV_FILE="$2"; shift 2 ;;
    --start-cmd) START_CMD="$2"; SERVICE=""; shift 2 ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "$0")" && pwd)"
DATADIR="$(dirname "$CONF")"
rpc() { python3 "$HERE/peprpc.py" --conf "$CONF" "$@"; }

[ -r "$ENV_FILE" ] || { echo "env file $ENV_FILE missing" >&2; exit 1; }
perm=$(stat -c %a "$ENV_FILE")
[ "$perm" = "600" ] || { echo "env file $ENV_FILE must be chmod 600 (is $perm)" >&2; exit 1; }
grep -q '^PEP_WALLET_PASSPHRASE=.\{20,\}' "$ENV_FILE" || { echo "PEP_WALLET_PASSPHRASE (>=20 chars) missing in $ENV_FILE" >&2; exit 1; }

if rpc getwalletinfo | grep -q '"unlocked_until"'; then
  echo "wallet already encrypted, nothing to do"
  exit 0
fi

stamp=$(date -u +%Y%m%d-%H%M%S)
# Pepecoin v1.1.0 writes backupwallet only into its own backup dir (<datadir>[/regtest]/backups), whatever path is
# given, so pass a bare file name and look it up afterwards.
backup() { rpc backupwallet "$1" >/dev/null; f=$(find "$DATADIR" -name "$1" -path "*backups*" | head -1); [ -s "$f" ] || { echo "backup $1 missing" >&2; exit 1; }; chmod 600 "$f"; echo "$f"; }
PRE=$(backup "wallet-pre-encrypt-$stamp.dat")
echo "pre-backup: $PRE (plaintext keys, removed again once the encrypted post-backup exists)"

ENV_FILE="$ENV_FILE" CONF="$CONF" python3 - "$HERE" <<'PY'
import os, sys
sys.path.insert(0, sys.argv[1])
from peprpc import PepRpc
pw = None
for line in open(os.environ["ENV_FILE"]):
    if line.startswith("PEP_WALLET_PASSPHRASE="):
        pw = line.split("=", 1)[1].strip().strip('"').strip("'")
if not pw:
    raise SystemExit("no passphrase")
try:
    print("encryptwallet:", str(PepRpc(os.environ["CONF"], timeout=300).call("encryptwallet", pw))[:80])
except Exception as e:  # the node may drop the connection while shutting down
    print("encryptwallet: connection closed during shutdown (expected):", type(e).__name__)
PY

# wait for the node to exit
for i in $(seq 1 120); do
  if ! rpc getblockcount >/dev/null 2>&1; then break; fi
  sleep 2
done
sleep 3
if [ -n "$SERVICE" ]; then
  systemctl start "$SERVICE"
else
  bash -c "$START_CMD"
fi
for i in $(seq 1 90); do
  if rpc getblockcount >/dev/null 2>&1; then break; fi
  sleep 2
done

info=$(rpc getwalletinfo)
echo "$info" | grep -q '"unlocked_until": 0' || { echo "wallet NOT reported as locked+encrypted:"; echo "$info"; exit 1; }
echo "$info" | grep -E '"keypoolsize"|"unlocked_until"|"hdmasterkeyid"'

# unlock test (2 s), keypool refill while unlocked, lock again
ENV_FILE="$ENV_FILE" CONF="$CONF" python3 - "$HERE" <<'PY'
import os, sys
sys.path.insert(0, sys.argv[1])
from peprpc import PepRpc
pw = next(l.split("=", 1)[1].strip().strip('"').strip("'") for l in open(os.environ["ENV_FILE"]) if l.startswith("PEP_WALLET_PASSPHRASE="))
r = PepRpc(os.environ["CONF"])
r.call("walletpassphrase", pw, 5)
r.call("keypoolrefill", 100)
r.call("walletlock")
print("unlock test ok, keypoolsize", r.call("getwalletinfo")["keypoolsize"])
PY

echo "post-backup: $(backup "wallet-post-encrypt-$stamp.dat") (encrypted wallet, keep in tresor)"
# the pre-backup holds the old keys in plaintext: never leave it lying around (review finding L3)
shred -u "$PRE" && echo "pre-backup shredded: $PRE"
