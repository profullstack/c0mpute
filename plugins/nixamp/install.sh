#!/usr/bin/env sh
# nixamp plugin installer for c0mpute nodes.
#
#   c0mpute plugin install nixamp
#
# The node operator script runs this on every node (service "radio").
#
# 1. Installs the nixamp CLI if it is not on PATH
#    (https://nixamp.com/install.sh; override $NIXAMP_INSTALL_URL).
# 2. Checks for ffmpeg and ffprobe, which nixamp needs to play and broadcast,
#    and for Node.js 22.6 or newer, which it runs on. On Linux a machine
#    without one gets its own copy from nodejs.org, checked against the
#    release's SHA-256, in ~/.local/share/nixamp-node. Nothing else uses it.
# 3. On Linux, sets up a systemd user service that starts by itself once you
#    have signed in with `nixamp login`, and comes back after a reboot. Before
#    that nothing runs and nothing listens. Signed in, the server is yours: it
#    gets a name and an https certificate from nixamp.com, takes what you send
#    it from bittorrented.com, and is listed on nixamp.com.
#
# A nixamp that already runs on this machine is left exactly as it is.
#
#   NIXAMP_NODE_SERVICE=0      the CLI only, no service
#   NIXAMP_NODE_PUBLISH=0      do not list the server on nixamp.com
#   NIXAMP_NODE_NAME=<name>    its name (default: this machine's hostname)
#   NIXAMP_NODE_LIBRARY=<dir>  the music folder (default: ~/Music)
#
# It does not touch the c0mpute config. Run it as the user that runs your
# node, never as root.
# Source: https://github.com/profullstack/c0mpute/tree/master/plugins/nixamp
set -eu

say() { printf '\033[1;36m→\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }

if [ "$(id -u)" -eq 0 ]; then
  warn "running as root: nixamp will be installed for root. Run this as the user that runs your node instead."
fi

# --- 1. the CLI ------------------------------------------------------------
if command -v nixamp >/dev/null 2>&1; then
  say "nixamp already installed ($(nixamp --version 2>/dev/null | head -1 || echo unknown))"
else
  UPSTREAM="${NIXAMP_INSTALL_URL:-https://nixamp.com/install.sh}"
  say "installing nixamp via $UPSTREAM"
  # Download to a file, then run it: never pipe the network into a shell, so a
  # truncated or failed transfer cannot execute half a script.
  TMP_INSTALL="$(mktemp)"
  trap 'rm -f "$TMP_INSTALL"' EXIT
  curl -fsSL --proto '=https' --tlsv1.2 -o "$TMP_INSTALL" "$UPSTREAM"
  sh "$TMP_INSTALL"
  rm -f "$TMP_INSTALL"
  if ! command -v nixamp >/dev/null 2>&1; then
    if [ -x "$HOME/.local/bin/nixamp" ]; then
      warn "nixamp is installed at $HOME/.local/bin/nixamp, which is not on PATH in this shell; open a new shell"
    else
      warn "nixamp is not on PATH yet; open a new shell, then re-run this installer"
      exit 1
    fi
  fi
fi

# --- 2. what it needs -------------------------------------------------------
MISSING=""
for bin in ffmpeg ffprobe; do
  command -v "$bin" >/dev/null 2>&1 || MISSING="$MISSING $bin"
done
if [ -n "$MISSING" ]; then
  warn "missing:$MISSING. nixamp cannot play or broadcast without them (Debian/Ubuntu: sudo apt install ffmpeg; macOS: brew install ffmpeg)"
fi

# nixamp runs on Node.js, and a c0mpute node need not have one.
NODE_VERSION="${NIXAMP_NODE_VERSION:-v24.12.0}"
NODE_HOME="${XDG_DATA_HOME:-$HOME/.local/share}/nixamp-node"
node_ok() { "$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 6) ? 0 : 1)' >/dev/null 2>&1; }
install_node() {
  case "$(uname -m)" in
    x86_64|amd64) n_arch=x64 ;;
    aarch64|arm64) n_arch=arm64 ;;
    *) warn "no Node.js build for $(uname -m)"; return 1 ;;
  esac
  n_name="node-$NODE_VERSION-linux-$n_arch"
  n_tmp="$(mktemp -d)"
  n_base="https://nodejs.org/dist/$NODE_VERSION"
  if curl -fsSL --proto '=https' --tlsv1.2 -o "$n_tmp/$n_name.tar.gz" "$n_base/$n_name.tar.gz" \
    && curl -fsSL --proto '=https' --tlsv1.2 -o "$n_tmp/sums" "$n_base/SHASUMS256.txt" \
    && grep " $n_name.tar.gz\$" "$n_tmp/sums" > "$n_tmp/sum" \
    && (cd "$n_tmp" && sha256sum -c sum >/dev/null 2>&1) \
    && tar -xzf "$n_tmp/$n_name.tar.gz" -C "$n_tmp" \
    && node_ok "$n_tmp/$n_name/bin/node"; then
    rm -rf "$NODE_HOME"
    mkdir -p "$(dirname "$NODE_HOME")"
    mv "$n_tmp/$n_name" "$NODE_HOME"
    rm -rf "$n_tmp"
    return 0
  fi
  rm -rf "$n_tmp"
  return 1
}
if command -v node >/dev/null 2>&1 && node_ok "$(command -v node)"; then
  :
elif [ -x "$NODE_HOME/bin/node" ] && node_ok "$NODE_HOME/bin/node"; then
  PATH="$NODE_HOME/bin:$PATH"
elif [ "$(uname -s)" = Linux ]; then
  say "nixamp needs Node.js 22.6 or newer: fetching $NODE_VERSION for it"
  install_node || { warn "could not get Node.js; install 22.6 or newer, then run this again"; exit 1; }
  PATH="$NODE_HOME/bin:$PATH"
else
  warn "nixamp needs Node.js 22.6 or newer (https://nodejs.org), then run this again"
fi
export PATH

# --- 3. the service ---------------------------------------------------------
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/nixamp"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
SERVICE=none
PATH="$HOME/.local/bin:$PATH"
XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export PATH XDG_RUNTIME_DIR

# Letters, digits, dot, dash: these go into a unit file.
clean() { printf '%s' "$1" | tr -c 'A-Za-z0-9.-' '-' | cut -c1-40; }

if [ "${NIXAMP_NODE_SERVICE:-1}" = 0 ]; then
  :
elif [ "$(uname -s)" != Linux ] || [ "$(id -u)" -eq 0 ] || ! systemctl --user show-environment >/dev/null 2>&1; then
  say "no systemd user session here, so no service was set up"
elif [ -f "$UNITS/nixamp.service" ] && ! grep -q 'c0mpute nixamp plugin' "$UNITS/nixamp.service"; then
  say "nixamp.service is already set up on this machine; left as it is"
  SERVICE=theirs
elif [ ! -f "$UNITS/nixamp.service" ] && nixamp daemon status 2>/dev/null | grep "daemon running" >/dev/null; then
  say "a nixamp daemon is already running on this machine; left as it is"
  SERVICE=theirs
else
  LIBRARY="${NIXAMP_NODE_LIBRARY:-$HOME/Music}"
  case "$LIBRARY" in
    /*) ;;
    *) warn "NIXAMP_NODE_LIBRARY must be a full path"; exit 1 ;;
  esac
  case "$LIBRARY$STATE$PATH" in
    *[!A-Za-z0-9._/@+:-]*) warn "the music folder, your home directory or PATH has a character that cannot go in a unit file; no service was set up"; exit 1 ;;
  esac
  LABEL="$(clean "${NIXAMP_NODE_NAME:-$(hostname | cut -d. -f1)}")"
  LISTED="--publish"
  [ "${NIXAMP_NODE_PUBLISH:-1}" = 0 ] && LISTED=""
  mkdir -p "$LIBRARY" "$UNITS" "$STATE"
  chmod 700 "$STATE"
  cat > "$UNITS/nixamp.service" <<UNIT
# Written by the c0mpute nixamp plugin; run the plugin again to change it.
[Unit]
Description=nixamp server on this c0mpute node
Documentation=https://nixamp.com
# Only once "nixamp login" has signed this machine in: before that nothing listens.
ConditionPathExists=$STATE/session.json
StartLimitIntervalSec=0

[Service]
Environment=PATH=$PATH
ExecStart=$(command -v nixamp) serve $LIBRARY --name $LABEL --host 0.0.0.0 --announce $LISTED
Restart=always
RestartSec=20
# Paid work on the node comes first.
Nice=10
MemoryMax=2G

[Install]
WantedBy=default.target
UNIT
  cat > "$UNITS/nixamp-signin.path" <<UNIT
# Written by the c0mpute nixamp plugin: start the server when "nixamp login" signs this machine in.
[Unit]
Description=Start nixamp when this machine signs in to nixamp.com

[Path]
PathChanged=$STATE/session.json
Unit=nixamp.service

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now nixamp-signin.path >/dev/null 2>&1 || warn "could not watch for the sign-in; after it, run: systemctl --user start nixamp"
  systemctl --user enable nixamp.service >/dev/null 2>&1 || true
  SERVICE=waiting
  if [ -f "$STATE/session.json" ]; then
    if systemctl --user restart nixamp.service; then SERVICE=running; fi
  fi
fi

# --- 4. next steps ----------------------------------------------------------
case "$SERVICE" in
  running)
    say "nixamp runs as a service on this node (systemctl --user status nixamp)" ;;
  waiting)
    cat <<'TXT'

nixamp is ready and not running yet. Sign in once and it starts by itself:

  nixamp login --device

It then has an address and a certificate of its own, shows on nixamp.com, and
is a server you can send music to from bittorrented.com (Broadcast with Nixamp).
Port 4321 must be reachable from the internet for that: on a home connection,
forward it on your router.
Turn it off:  systemctl --user disable --now nixamp nixamp-signin.path
TXT
    ;;
  none)
    cat <<'TXT'

Done. Nothing was started. To run a station from a folder of music:

  nixamp daemon start ~/Music --name "my station" --announce
TXT
    ;;
esac
cat <<'TXT'

To put a station on c0mpute Live, so c0mpute nodes relay it and anyone watches
at a c0mpute.com/live link, create a stream and copy its key (shown once) at
https://c0mpute.com/dashboard/live, then start nixamp with
--rtmp c0mpute=<stream key> (nixamp 0.81.0 or newer; `nixamp update`).
Relays are paid $0.01 per GB from the streamer's c0mpute balance; with no
balance the stream runs on the free tier.
TXT
