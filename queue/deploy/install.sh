#!/bin/sh
# Install or update the c0mpute queue coordinator on one box. Idempotent.
# Needs: bun, git, a local PostgreSQL the caller can administer with `sudo -u postgres`,
# nginx + certbot, and a DNS A record for C0Q_DOMAIN that already points here.
set -eu

ROOT="${C0Q_ROOT:-/mnt/vdb/c0q}"
DOMAIN="${C0Q_DOMAIN:-queue.vienna.profullstack.com}"
REMOTE="${C0Q_REMOTE:-https://github.com/profullstack/c0mpute.git}"
PORT="${C0Q_PORT:-8790}"
# Real binaries, not version-manager shims: systemd units run without a login shell.
real() {
  p="$(find "$HOME/.local/share/mise/installs/$1" -maxdepth 4 -type f -name "$1" -perm -u+x 2>/dev/null | sort -V | tail -1)"
  [ -n "$p" ] || p="$(readlink -f "$(command -v "$1")")"
  echo "$p"
}
BUN="${C0Q_BUN:-$(real bun)}"
UNITS="$HOME/.config/systemd/user"

mkdir -p "$ROOT/blobs" "$ROOT/work" "$UNITS"

# A sparse, blobless checkout of just queue/.
if [ ! -d "$ROOT/app/.git" ]; then
  git clone -q --filter=blob:none --no-checkout --single-branch -b master "$REMOTE" "$ROOT/app"
  git -C "$ROOT/app" sparse-checkout set queue
  git -C "$ROOT/app" checkout -q --detach origin/master
fi

if [ ! -f "$ROOT/app.env" ]; then
  DBPASS="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  sudo -n -u postgres psql -q <<SQL
do \$\$ begin
  if not exists (select 1 from pg_roles where rolname = 'c0mpute_queue') then create role c0mpute_queue login; end if;
end \$\$;
alter role c0mpute_queue password '$DBPASS';
SQL
  sudo -n -u postgres psql -tAc "select 1 from pg_database where datname = 'c0mpute_queue'" | grep -q 1 ||
    sudo -n -u postgres psql -qc "create database c0mpute_queue owner c0mpute_queue"
  umask 077
  cat > "$ROOT/app.env" <<ENV
PORT=$PORT
PUBLIC_URL=https://$DOMAIN
DATABASE_URL=postgres://c0mpute_queue:$DBPASS@127.0.0.1:5432/c0mpute_queue
QUEUE_ADMIN_KEY=c0q_admin_$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
BLOB_SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
STORAGE_DIR=$ROOT/blobs
# Media goes to R2 as soon as these four are set (then STORAGE_DIR is unused):
# R2_ACCOUNT_ID=
# R2_BUCKET=
# R2_ACCESS_KEY_ID=
# R2_SECRET_ACCESS_KEY=
ENV
  umask 022
fi

TOOLS="$(dirname "$BUN"):$(dirname "$(real ffmpeg)"):/usr/local/bin:/usr/bin:/bin"

cat > "$UNITS/c0mpute-queue.service" <<UNIT
[Unit]
Description=c0mpute distributed job queue coordinator
After=network-online.target postgresql.service

[Service]
WorkingDirectory=$ROOT/app/queue
EnvironmentFile=$ROOT/app.env
Environment=PATH=$TOOLS
ExecStart=$BUN src/server.ts
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
UNIT

# One unit instance per worker identity: $ROOT/worker-<name>.env holds C0Q_URL,
# C0Q_WORKER_TOKEN, C0Q_SLOTS, C0Q_THREADS. SIGTERM drains: active jobs finish first.
cat > "$UNITS/c0mpute-queue-worker@.service" <<UNIT
[Unit]
Description=c0mpute queue worker %i
After=network-online.target

[Service]
WorkingDirectory=$ROOT/app/queue
EnvironmentFile=$ROOT/worker-%i.env
Environment=PATH=$TOOLS
Environment=C0Q_TMP=$ROOT/work
ExecStart=$BUN src/cli.ts worker run
KillSignal=SIGTERM
TimeoutStopSec=3700
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
UNIT

cat > "$UNITS/c0mpute-queue-pull.service" <<UNIT
[Unit]
Description=Deploy c0mpute queue from origin/master when queue/ changed

[Service]
Type=oneshot
Environment=PATH=$TOOLS
Environment=C0Q_ROOT=$ROOT
ExecStart=/bin/sh $ROOT/app/queue/deploy/pull.sh
UNIT

cat > "$UNITS/c0mpute-queue-pull.timer" <<UNIT
[Unit]
Description=Poll for c0mpute queue deploys

[Timer]
OnBootSec=1min
OnUnitActiveSec=2min

[Install]
WantedBy=timers.target
UNIT

(cd "$ROOT/app/queue" && "$BUN" install --frozen-lockfile --production >/dev/null && "$BUN" build src/cli.ts --target=bun --outfile dist/c0q.js >/dev/null)
systemctl --user daemon-reload
systemctl --user enable -q c0mpute-queue.service c0mpute-queue-pull.timer
systemctl --user restart c0mpute-queue.service
systemctl --user start c0mpute-queue-pull.timer

if [ ! -f "/etc/nginx/sites-available/$DOMAIN" ]; then
  sed -e "s/__DOMAIN__/$DOMAIN/g" -e "s/__PORT__/$PORT/g" "$ROOT/app/queue/deploy/nginx.conf" | sudo -n tee "/etc/nginx/sites-available/$DOMAIN" >/dev/null
  sudo -n ln -sf "/etc/nginx/sites-available/$DOMAIN" "/etc/nginx/sites-enabled/$DOMAIN"
  sudo -n nginx -t && sudo -n systemctl reload nginx
  sudo -n certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --redirect
fi

echo "coordinator: https://$DOMAIN  (env: $ROOT/app.env)"
