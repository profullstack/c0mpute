#!/bin/sh
# Pull-deploy: runs on a timer on the coordinator box. Restarts only when queue/ changed.
set -eu
ROOT="${C0Q_ROOT:-/mnt/vdb/c0q}"
cd "$ROOT/app"
git fetch -q origin master
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/master)" ] && exit 0
CHANGED="$(git diff --name-only HEAD origin/master -- queue | head -1)"
git checkout -q --detach origin/master
[ -z "$CHANGED" ] && exit 0
cd queue
bun install --frozen-lockfile --production
bun build src/cli.ts --target=bun --outfile dist/c0q.js
systemctl --user restart c0mpute-queue.service
# Workers drain on SIGTERM, so this never cuts a transcode short.
systemctl --user restart --no-block 'c0mpute-queue-worker@*' --all || true
echo "deployed $(git rev-parse --short HEAD)"
