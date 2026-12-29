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
# When torlink is already installed this does nothing and says so. The upstream
# installer removes the existing units and makes a NEW access token every time
# it runs, so running it again on a working seedbox gives every site connected
# to it 401 until each is handed the new connect code. To manage a seedbox that
# is already here, use the manager: `c0mpute plugin install bittorrented`, then
# `bittorrented status`. To run the upstream installer anyway (new token, ports
# back to 9161/9160): TORLINK_REINSTALL=1.
#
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

# --- already installed? -------------------------------------------------------
# Installed means: the systemd --user units exist, or a torlink answers /health
# on the add-API port. The port comes from the unit file when there is one (not
# every box runs on 9161), else it is the installer's default.
UNIT_DIR="$HOME/.config/systemd/user"
SERVE_UNIT="$UNIT_DIR/torlink-serve.service"
FILES_UNIT="$UNIT_DIR/torlink-files.service"
PORT=""
if [ -f "$SERVE_UNIT" ]; then
  PORT="$(sed -n 's/^ExecStart=.*--port[ =]*"\{0,1\}\([0-9][0-9]*\).*/\1/p' "$SERVE_UNIT" | head -n 1)"
fi
[ -n "$PORT" ] || PORT=9161
FOUND=""
if [ -f "$SERVE_UNIT" ] || [ -f "$FILES_UNIT" ]; then
  FOUND="its systemd units are in $UNIT_DIR"
else
  # torlink's /health answers {"ok":true,"version":"..."} without a token.
  HEALTH="$(curl -fsS -m 5 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)"
  case "$HEALTH" in
    *'"ok":true'*'"version"'*) FOUND="a torlink answers on :$PORT" ;;
  esac
fi
if [ -n "$FOUND" ] && [ "${TORLINK_REINSTALL:-0}" != "1" ]; then
  say "torlink is already installed on this node: $FOUND."
  cat <<'EOF'

Nothing was changed. Running the installer again would remove the existing units
and make a new access token, and every site connected to this seedbox would get
401 until it was given the new connect code.

To manage the seedbox that is already here:

  c0mpute plugin install bittorrented
  bittorrented status         what is running and whether anything is wrong
  bittorrented code           the connect code, with the current token
  bittorrented rotate-token   a new token on purpose, without reinstalling

To run the installer anyway (new token, ports back to 9161 and 9160):

  TORLINK_REINSTALL=1 c0mpute plugin install torlink
EOF
  exit 0
fi
if [ -n "$FOUND" ]; then
  warn "TORLINK_REINSTALL=1: reinstalling over a working torlink. The access token changes;"
  warn "give every site connected to this seedbox the new connect code printed below."
elif command -v ss >/dev/null 2>&1; then
  # The upstream installer always uses 9161 and 9160 and frees them by killing
  # whatever listens there, torlink or not. On a first install, do not let it
  # take down some other service that happens to sit on one of those ports.
  for P in 9161 9160; do
    HOLDER="$(ss -H -tlnp "sport = :$P" 2>/dev/null || true)"
    [ -n "$HOLDER" ] || continue
    PID="$(printf '%s\n' "$HOLDER" | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | head -n 1)"
    ARGS=""
    [ -z "$PID" ] || ARGS="$(ps -o args= -p "$PID" 2>/dev/null || true)"
    case "$ARGS" in
      *torlnk* | *torlink*) ;;
      *)
        warn "port $P is held by something that is not torlink (PID ${PID:-unknown}: ${ARGS:-a process of another user})."
        warn "The installer sets torlink up on 9161 and 9160 and frees them by killing whatever"
        warn "listens there, so it was not run. Move or stop that service first."
        exit 1
        ;;
    esac
  done
fi

UPSTREAM="${TORLINK_INSTALL_URL:-https://bittorrented.com/torlink/install.sh}"
say "downloading the torlink installer from $UPSTREAM"
# Download to a file, then run it: never pipe the network into a shell, so a
# truncated or failed transfer cannot execute half a script.
#
# The file's name and place matter. The upstream installer stops old daemons by
# killing every process whose command line matches `torli?nk`, sparing only its
# own ancestors. The stage of its own pipeline that reads its output is a
# sibling, not an ancestor, and carries the installer's path in its command
# line. Saved under a name or directory containing "torlink", the installer
# killed its own reader and died half way, after the old units were gone. So:
# a neutral name in $HOME, run by that bare name from $HOME, which keeps every
# directory name out of the command line as well.
TMP_INSTALL="$(mktemp "$HOME/.seedbox-setup.XXXXXXXX")"
trap 'rm -f "$TMP_INSTALL"' EXIT
SETUP_NAME="$(basename "$TMP_INSTALL")"
case "$SETUP_NAME" in
  *torlink* | *torlnk*)
    warn "the scratch file got an unlucky name; run this again"
    exit 1
    ;;
esac
curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 -o "$TMP_INSTALL" "$UPSTREAM"
# Its own scratch files land in $TMPDIR and one is an argument of that same
# pipeline, so the word must not be in that path either.
case "${TMPDIR:-}" in
  *torlink* | *torlnk*)
    TMPDIR=/tmp
    export TMPDIR
    ;;
esac
(cd "$HOME" && bash "./$SETUP_NAME")

cat <<'EOF'

The node's torlink is yours to manage from BitTorrented. A c0mpute node that only
wants to be paid for compute, storage or relaying needs nothing from here.

To look after it from this node (status, who holds the ports, the connect code,
token rotation, moving downloads to another disk, memory caps, repair, removal):

  c0mpute plugin install bittorrented
  bittorrented status
EOF
