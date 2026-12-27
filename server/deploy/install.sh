#!/usr/bin/env bash
# Install or update the server on a Debian 12 VM.
# Usage: sudo ./install.sh <domain>
# Safe to run again: it keeps the database and /etc/hexfield/*.env.
set -euo pipefail
cd "$(dirname "$0")"

domain=${1:-}
if [[ ! $domain =~ ^[A-Za-z0-9.-]+\.[A-Za-z0-9-]+$ ]]; then
  echo "usage: sudo $0 <domain>, for example: sudo $0 rendezvous.example.com" >&2
  exit 2
fi
[[ $EUID -eq 0 ]] || { echo "run this with sudo" >&2; exit 2; }

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl gpg openssl python3 libsqlite3-0 unattended-upgrades

# Caddy's own repository (Debian 12 has an old version).
keyring=/usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o "$keyring"
curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt -o /etc/apt/sources.list.d/caddy-stable.list
chmod 644 "$keyring" /etc/apt/sources.list.d/caddy-stable.list
apt-get update
apt-get install -y caddy

# Automatic updates, Caddy included.
cat >/etc/apt/apt.conf.d/52hexfield <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Origins-Pattern:: "site=dl.cloudsmith.io";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "09:00";
APT

install -d -m 700 /etc/hexfield
if [[ ! -e /etc/hexfield/server.env ]]; then
  secret=$(openssl rand -base64 48)
  (umask 077 && sed "s|^HEXFIELD_SESSION_SECRET=.*|HEXFIELD_SESSION_SECRET=$secret|" \
    server.env.example >/etc/hexfield/server.env)
fi
[[ -e /etc/hexfield/usage.env ]] || install -m 600 usage.env.example /etc/hexfield/usage.env

# `install` replaces the file, so this also works while the server runs.
install -m 755 hexfield-server /usr/local/bin/hexfield-server
install -D -m 644 usage.py /usr/local/lib/hexfield/usage.py
install -m 644 hexfield-server.service hexfield-usage.service hexfield-usage.timer /etc/systemd/system/
sed "s/^HEXFIELD_DOMAIN /$domain /" Caddyfile >/etc/caddy/Caddyfile.new
caddy validate --config /etc/caddy/Caddyfile.new --adapter caddyfile
mv /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile

systemctl daemon-reload
systemctl enable hexfield-server hexfield-usage.timer caddy
systemctl restart hexfield-server hexfield-usage.timer
systemctl reload-or-restart caddy

for _ in {1..20}; do
  if curl -fsS http://127.0.0.1:7700/health >/dev/null 2>&1; then
    echo "Server is running. Next: add the Cloudflare keys to /etc/hexfield/server.env (see README.md)."
    exit 0
  fi
  sleep 0.5
done
echo "The server did not start: journalctl -u hexfield-server -n 50" >&2
exit 1
