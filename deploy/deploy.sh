#!/usr/bin/env bash
# Deploy the relay: pack lib/ and package.json, upload in 1 MB parts, unpack to /opt/onetag.new,
# swap it in (previous version kept as /opt/onetag.prev), copy site/ to /var/www/onetag, install the systemd unit and the Caddy
# site file, restart onetag-relay, validate then reload Caddy.
# The server is shared with other services: this script writes only /etc/caddy/sites/onetag.caddy,
# never the main Caddyfile, never restarts Caddy (reload only), and touches no other service.
# Secrets live in /etc/onetag.env on the server (see deploy/onetag.env.example); they do not travel with the code.
# Run as HOST=user@server deploy/deploy.sh. Password login: export SSHPASS=... before running.
set -euo pipefail
HOST=${HOST:?set HOST=user@server}
HERE=$(cd "$(dirname "$0")/.." && pwd)
OPTS=(-o StrictHostKeyChecking=accept-new -o ServerAliveInterval=10 -o ServerAliveCountMax=6)
SSH=(ssh "${OPTS[@]}"); SCP=(scp "${OPTS[@]}")
if [ -n "${SSHPASS:-}" ]; then
  OPTS+=(-o PreferredAuthentications=password -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1)
  SSH=(sshpass -e ssh "${OPTS[@]}"); SCP=(sshpass -e scp "${OPTS[@]}")
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/onetag-deploy.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
TGZ="$WORK/onetag.tgz"; PARTS="$WORK/parts"; mkdir "$PARTS"
COPYFILE_DISABLE=1 tar czf "$TGZ" -C "$HERE" package.json LICENSE lib deploy/onetag-relay.service deploy/onetag.caddy site
split -b 1m "$TGZ" "$PARTS/p."
"${SSH[@]}" "$HOST" "rm -rf /root/onetag-parts && mkdir -p /root/onetag-parts" </dev/null
for f in "$PARTS"/p.*; do
  ok=
  for try in 1 2 3 4 5 6; do
    if "${SCP[@]}" -q "$f" "$HOST:/root/onetag-parts/" </dev/null; then ok=1; break; fi
    echo "$(basename "$f") upload failed (try $try), retrying"; sleep 3
  done
  [ -n "$ok" ] || { echo "upload failed: $(basename "$f")" >&2; exit 1; }
done
SUM=$(shasum -a 256 "$TGZ" | cut -d' ' -f1)
"${SSH[@]}" "$HOST" "cat /root/onetag-parts/p.* > /root/onetag.tgz && rm -rf /root/onetag-parts && echo '$SUM  /root/onetag.tgz' | sha256sum -c -" </dev/null

"${SSH[@]}" "$HOST" bash -s <<'REMOTE'
set -euo pipefail
[ -f /etc/onetag.env ] || { echo "missing /etc/onetag.env (see deploy/onetag.env.example)" >&2; exit 1; }
# Only ADMIN_TOKEN is always required. The Telegram and Discord pairs and the Slack trio are
# optional; the relay itself refuses a half-set Telegram pair or no platform, and disables a broken
# Discord or Slack setup (shown in /healthz below).
if grep -Eq "^[[:space:]]*ADMIN_TOKEN=[[:space:]\"']*\$" /etc/onetag.env; then
  echo "/etc/onetag.env has an empty ADMIN_TOKEN" >&2; exit 1
fi
NODE_MAJOR=$(/usr/bin/node -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 20 ] || { echo "node >= 20 required at /usr/bin/node, found $NODE_MAJOR" >&2; exit 1; }
# Discord needs a global WebSocket. The unit starts node with --experimental-websocket, which
# gives one on Node 20 and is ignored on Node 22+. Warn only: without it the relay runs without
# Discord and keeps Telegram.
if grep -Eq "^[[:space:]]*DISCORD_BOT_TOKEN=[[:space:]\"']*[^[:space:]\"']" /etc/onetag.env; then
  if ! /usr/bin/node --experimental-websocket -e 'process.exit(typeof WebSocket === "function" ? 0 : 1)' >/dev/null 2>&1; then
    echo "warning: /usr/bin/node has no WebSocket even with --experimental-websocket; Discord will stay disabled" >&2
  fi
fi
id onetag >/dev/null 2>&1 || useradd --system --home-dir /var/lib/onetag --shell /usr/sbin/nologin onetag
mkdir -p /var/lib/onetag
chown onetag:onetag /var/lib/onetag
chmod 700 /var/lib/onetag
rm -rf /opt/onetag.new
mkdir -p /opt/onetag.new
tar --no-same-owner -xzf /root/onetag.tgz -C /opt/onetag.new
rm -f /root/onetag.tgz
rm -rf /opt/onetag.prev
if [ -d /opt/onetag ]; then mv /opt/onetag /opt/onetag.prev; fi
mv /opt/onetag.new /opt/onetag
# Landing page: static files only, swapped in as a whole.
rm -rf /var/www/onetag.new
cp -r /opt/onetag/site /var/www/onetag.new
chmod -R a+rX /var/www/onetag.new
rm -rf /var/www/onetag.prev
if [ -d /var/www/onetag ]; then mv /var/www/onetag /var/www/onetag.prev; fi
mv /var/www/onetag.new /var/www/onetag
cp /opt/onetag/deploy/onetag-relay.service /etc/systemd/system/onetag-relay.service
systemctl daemon-reload
systemctl enable onetag-relay >/dev/null 2>&1
systemctl restart onetag-relay
healthy=
for i in $(seq 1 15); do
  if curl -fsS --max-time 2 http://127.0.0.1:8787/healthz; then healthy=1; break; fi
  sleep 1
done
[ -n "$healthy" ] || { echo "relay did not answer /healthz within 15 s" >&2; systemctl status onetag-relay --no-pager >&2 || true; exit 1; }
echo
systemctl is-active onetag-relay
# Discord connects after the relay listens, so give it up to 10 s to leave "connecting", then show
# each platform's state ("ready", "connecting", "resuming", "disabled: ...", "stopped: ...", "failed: ...").
health=
for i in $(seq 1 10); do
  health=$(curl -sS --max-time 2 http://127.0.0.1:8787/healthz || true)
  case "$health" in *'"connecting'*) sleep 1 ;; *) break ;; esac
done
echo "relay /healthz: $health"
# caddy validate (run here as root) opens log writers and would create the log file as root:root 0600;
# the caddy user could then not open it, the reload would fail, and the next Caddy restart would take
# down every site on this server. Create the file as the caddy user first.
for f in onetag.log onetag-site.log; do
  [ -e /var/log/caddy/$f ] || install -o caddy -g caddy -m 600 /dev/null /var/log/caddy/$f
  chown caddy:caddy /var/log/caddy/$f
done
cp /opt/onetag/deploy/onetag.caddy /etc/caddy/sites/onetag.caddy
if caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  chown caddy:caddy /var/log/caddy/onetag.log /var/log/caddy/onetag-site.log
  if systemctl reload caddy; then
    echo "caddy reloaded"
  else
    rm -f /etc/caddy/sites/onetag.caddy
    echo "caddy reload failed: site file removed" >&2
    exit 1
  fi
else
  rm -f /etc/caddy/sites/onetag.caddy
  echo "caddy validate failed: site file removed, caddy left untouched" >&2
  exit 1
fi
REMOTE
echo "deployed"
