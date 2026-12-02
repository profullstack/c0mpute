#!/usr/bin/env sh
# torlink plugin installer for c0mpute nodes.
#
#   c0mpute plugin install torlink
#
# Turns this node into a seedbox you manage from BitTorrented, and whose downloads
# you can share on nixamp:
# 1. Downloads BitTorrented's torlink installer to a file and runs it as the
#    current user (https://bittorrented.com/torlink/install.sh; override
#    $TORLINK_INSTALL_URL). It installs Node via mise if needed and the torlink
#    CLI, runs its add-API (:9161) and file server (:9160) under systemd --user
#    with a watchdog, and opens those ports when passwordless sudo allows.
# 2. It prints a connect code. Paste it at https://bittorrented.com/seedboxes
#    (Quick start, "Connect with a code") and the node is a seedbox on your
#    account. The access token is made here; nothing is sent anywhere else.
# 3. It prints the nixamp command that shares the same folder as a station.
#
# Re-running is safe and makes a new token (connect again with the new code).
# Run it as the user that should own the downloads, not root.
# Source: https://github.com/profullstack/c0mpute/tree/master/plugins/torlink
set -eu

say() { printf '\033[1;36m→\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }

if [ "$(uname -s)" != "Linux" ]; then
  warn "torlink's installer supports Linux only."
  exit 1
fi
command -v bash >/dev/null 2>&1 || { warn "needs bash"; exit 1; }
command -v curl >/dev/null 2>&1 || { warn "needs curl"; exit 1; }

UPSTREAM="${TORLINK_INSTALL_URL:-https://bittorrented.com/torlink/install.sh}"
say "downloading the torlink installer from $UPSTREAM"
# Download to a file, then run it: never pipe the network into a shell, so a
# truncated or failed transfer cannot execute half a script.
TMP_INSTALL="$(mktemp)"
trap 'rm -f "$TMP_INSTALL"' EXIT
curl -fsSL --proto '=https' --tlsv1.2 -o "$TMP_INSTALL" "$UPSTREAM"
bash "$TMP_INSTALL"

cat <<'EOF'

The node's torlink is yours to manage from BitTorrented. A c0mpute node that only
wants to be paid for compute, storage or relaying needs nothing from here.
To remove it: systemctl --user disable --now torlink-serve torlink-files,
then delete the two torlink lines from `crontab -l`.
EOF
