#!/usr/bin/env bash
# Installs Pepecoin Core v1.1.0 as systemd service "pepecoind" (as done on the mailcow VPS on 2026-12-04).
# Idempotent; generates the RPC password on the server (never in git). Run as root.
set -euo pipefail
VER=1.1.0
SHA=9d7ef948e5726c9941cbc5307b4a0b725edc715bc10ed5515154485faecd710b
HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p /opt/pepecoin/dl /opt/pepecoin/bin /opt/pepecoin/data
cd /opt/pepecoin/dl
[ -f pepecoin-$VER-x86_64-linux-gnu.tar.gz ] || curl -fsSLO https://github.com/pepecoinppc/pepecoin/releases/download/v$VER/pepecoin-$VER-x86_64-linux-gnu.tar.gz
echo "$SHA  pepecoin-$VER-x86_64-linux-gnu.tar.gz" | sha256sum -c -
tar xzf pepecoin-$VER-x86_64-linux-gnu.tar.gz
install -m 755 pepecoin-$VER/bin/pepecoind pepecoin-$VER/bin/pepecoin-cli pepecoin-$VER/bin/pepecoin-tx /opt/pepecoin/bin/
id pepecoin >/dev/null 2>&1 || useradd --system --home-dir /opt/pepecoin/data --shell /usr/sbin/nologin pepecoin
if [ ! -f /opt/pepecoin/data/pepecoin.conf ]; then
  PW=$(head -c 32 /dev/urandom | base64 | tr -dc A-Za-z0-9 | head -c 40)
  sed "s/^rpcpassword=.*/rpcpassword=$PW/" "$HERE/pepecoin.conf.example" > /opt/pepecoin/data/pepecoin.conf
fi
chown -R pepecoin:pepecoin /opt/pepecoin/data && chmod 600 /opt/pepecoin/data/pepecoin.conf
install -m 644 "$HERE/pepecoind.service" /etc/systemd/system/pepecoind.service
systemctl daemon-reload && systemctl enable --now pepecoind
