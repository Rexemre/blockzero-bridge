#!/usr/bin/env bash
# Daily encrypted backup of the wPEP hot wallet + relayer DB (pep-backup.timer, root).
#
# Output: $OUT/pepbackup-<UTC stamp>.age  (14 kept) + $OUT/last.json (read by pep-health)
# The .age file is a tresor intake entry: JSON {title, fields{tar_gz_b64, sha256, ...}, secret, note, updated},
# encrypted to the tresor intake key (age X25519 recipient in /etc/wpep-backup.recipient). It can be dropped into
# tresor/eingang/ unchanged (scripts/pep/backup-pull.py does that) and is merged into tresor.age on the next unlock.
# No plaintext copy stays on disk: the work dir is in /dev/shm (RAM) and removed on exit. wallet.dat itself is
# encrypted with the wallet passphrase (encryptwallet) as a second layer.
set -euo pipefail
umask 077

HERE="$(cd "$(dirname "$0")" && pwd)"
CONF="${PEP_CONF:-/opt/pepecoin/data/pepecoin.conf}"
DB="${PEP_BRIDGE_DB_PATH:-/opt/wpep-relayer/data/wpep-bridge.db}"
OUT="${PEP_BACKUP_DIR:-/var/backups/wpep}"
RECIPIENT_FILE="${PEP_BACKUP_RECIPIENT_FILE:-/etc/wpep-backup.recipient}"
KEEP="${PEP_BACKUP_KEEP:-14}"

[ -s "$RECIPIENT_FILE" ] || { echo "recipient file $RECIPIENT_FILE missing" >&2; exit 1; }
grep -q '^age1' "$RECIPIENT_FILE" || { echo "no age1 recipient in $RECIPIENT_FILE" >&2; exit 1; }
mkdir -p "$OUT"
chmod 700 "$OUT"

stamp=$(date -u +%Y%m%d-%H%M%S)
work=$(mktemp -d /dev/shm/wpep-backup.XXXXXX)
trap 'rm -rf "$work"' EXIT

# 1) wallet: Pepecoin v1.1.0 writes backupwallet only into its own backup dir, so take it from there and move it
name="wallet-daily-$stamp.dat"
python3 "$HERE/peprpc.py" --conf "$CONF" backupwallet "$name" >/dev/null
src=$(find "$(dirname "$CONF")" -name "$name" -path "*backups*" | head -1)
[ -s "$src" ] || { echo "backupwallet produced no file" >&2; exit 1; }
mkdir -p "$work/wpep"
mv "$src" "$work/wpep/wallet.dat"
wallet_sha=$(sha256sum "$work/wpep/wallet.dat" | cut -d' ' -f1)
python3 "$HERE/peprpc.py" --conf "$CONF" getwalletinfo > "$work/wpep/walletinfo.json"

# 2) relayer DB (consistent online copy), if the relayer is installed
db_note="none"
if [ -f "$DB" ]; then
  sqlite3 "$DB" ".backup '$work/wpep/wpep-bridge.db'"
  db_note="$(sqlite3 "$work/wpep/wpep-bridge.db" 'PRAGMA integrity_check;' | head -1)"
fi

# 3) tar -> tresor intake JSON -> age
tar -C "$work" -czf "$work/b.tgz" wpep
WORK="$work" STAMP="$stamp" WSHA="$wallet_sha" DBNOTE="$db_note" python3 - <<'PY' > "$work/entry.json"
import base64, hashlib, json, os
w = os.environ["WORK"]
raw = open(f"{w}/b.tgz", "rb").read()
info = json.load(open(f"{w}/wpep/walletinfo.json"))
ts = os.environ["STAMP"]
print(json.dumps({
    "title": "wPEP Backup (neuester)",
    "fields": {
        "erstellt_utc": ts,
        "tar_gz_b64": base64.b64encode(raw).decode(),
        "tar_sha256": hashlib.sha256(raw).hexdigest(),
        "wallet_sha256": os.environ["WSHA"],
        "wallet_verschluesselt": "ja" if "unlocked_until" in info else "NEIN",
        "hdmasterkeyid": info.get("hdmasterkeyid", ""),
        "db": os.environ["DBNOTE"],
        "wiederherstellen": "base64 -d > b.tgz; tar xzf b.tgz; wpep/wallet.dat nach /opt/pepecoin/data (Knoten gestoppt), "
                            "Passphrase siehe Eintrag «wPEP Hot-Wallet Passphrase»; DB nach /opt/wpep-relayer/data",
    },
    "secret": ["tar_gz_b64"],
    "note": "wPEP-Bruecke: taegliches Backup Hot-Wallet + Relayer-DB (deploy/pep/pep-backup.sh). Neuester Stand ersetzt den alten.",
    "updated": ts,
}))
PY
age -R "$RECIPIENT_FILE" -o "$OUT/pepbackup-$stamp.age.tmp" "$work/entry.json"
mv "$OUT/pepbackup-$stamp.age.tmp" "$OUT/pepbackup-$stamp.age"
size=$(stat -c %s "$OUT/pepbackup-$stamp.age")
age_sha=$(sha256sum "$OUT/pepbackup-$stamp.age" | cut -d' ' -f1)

# 4) rotation + status for pep-health
ls -1t "$OUT"/pepbackup-*.age | tail -n +"$((KEEP + 1))" | xargs -r rm -f
printf '{"ts":"%s","epoch":%s,"file":"pepbackup-%s.age","size":%s,"sha256":"%s","wallet_sha256":"%s","db":"%s"}\n' \
  "$stamp" "$(date -u +%s)" "$stamp" "$size" "$age_sha" "$wallet_sha" "$db_note" > "$OUT/last.json"
echo "backup ok: $OUT/pepbackup-$stamp.age ($size bytes, db: $db_note)"
