#!/usr/bin/env sh
# threatcrush plugin installer for c0mpute nodes.
#
#   c0mpute install threatcrush
#
# 1. Installs the ThreatCrush CLI/daemon if it is not on PATH
#    (https://threatcrush.com/install.sh; override $THREATCRUSH_INSTALL_URL).
# 2. Turns on the gateway access log: `[threatcrush] enabled = true` in the
#    c0mpute config of THIS user (run it as the user the worker runs as).
# 3. Registers that log with ThreatCrush: threatcrushd.conf.d/c0mpute.conf,
#    system-wide (/etc/threatcrush, needs root or sudo) when it exists or we
#    are root, otherwise the per-user daemon's ~/.threatcrush.
#
# Env: C0MPUTE_CONFIG (config.toml path), C0MPUTE_ACCESS_LOG (log path).
# Source: https://github.com/profullstack/c0mpute/tree/master/plugins/threatcrush
set -eu

say() { printf '\033[1;36m→\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi

# --- 1. the daemon ---------------------------------------------------------
if command -v threatcrush >/dev/null 2>&1; then
  say "threatcrush already installed ($(threatcrush --version 2>/dev/null | head -1 || echo unknown))"
else
  UPSTREAM="${THREATCRUSH_INSTALL_URL:-https://threatcrush.com/install.sh}"
  say "installing threatcrush via $UPSTREAM"
  # Download to a file, then run it: never pipe the network into a shell, so a
  # truncated or failed transfer cannot execute half a script.
  TMP_INSTALL="$(mktemp)"
  trap 'rm -f "$TMP_INSTALL"' EXIT
  curl -fsSL --proto '=https' --tlsv1.2 -o "$TMP_INSTALL" "$UPSTREAM"
  sh "$TMP_INSTALL"
  rm -f "$TMP_INSTALL"
  if ! command -v threatcrush >/dev/null 2>&1; then
    warn "threatcrush is not on PATH yet; open a new shell, then re-run this installer"
    exit 1
  fi
fi

# The daemon runs as root (it bans with the firewall). ThreatCrush's own
# installer only puts the CLI on PATH, so set up the systemd unit here when
# there is none. sudo resets PATH, so pass the binary by its full path.
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  if systemctl is-enabled threatcrushd >/dev/null 2>&1; then
    say "threatcrushd service already installed"
  elif $SUDO "$(command -v threatcrush)" install-service; then
    say "threatcrushd service installed (runs as root so it can ban)"
  else
    warn "could not install the threatcrushd service (needs sudo). Later: sudo \"$(command -v threatcrush)\" install-service"
  fi
fi

# --- 2. c0mpute config + log path (directories crate layout) ----------------
case "$(uname -s)" in
  Darwin)
    CFG_DIR="$HOME/Library/Application Support/com.c0mpute.c0mpute"
    DATA_DIR="$CFG_DIR"
    ;;
  *)
    CFG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/c0mpute"
    DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/c0mpute"
    ;;
esac
CONFIG="${C0MPUTE_CONFIG:-$CFG_DIR/config.toml}"
LOG="${C0MPUTE_ACCESS_LOG:-$DATA_DIR/gateway/access.log}"

mkdir -p "$(dirname "$CONFIG")" "$(dirname "$LOG")"
touch "$LOG"
if [ -f "$CONFIG" ] && grep -q '^\[threatcrush\]' "$CONFIG"; then
  if grep -A3 '^\[threatcrush\]' "$CONFIG" | grep -q '^enabled *= *true'; then
    say "c0mpute: [threatcrush] already enabled in $CONFIG"
  else
    warn "c0mpute: $CONFIG has a [threatcrush] section; set enabled = true in it yourself"
  fi
else
  cp "$CONFIG" "$CONFIG.bak-threatcrush" 2>/dev/null || true
  {
    printf '\n# Gateway access log for ThreatCrush (c0mpute install threatcrush)\n'
    printf '[threatcrush]\nenabled = true\n'
    if [ -n "${C0MPUTE_ACCESS_LOG:-}" ]; then printf 'access_log = "%s"\n' "$LOG"; fi
  } >> "$CONFIG"
  say "c0mpute: enabled the gateway access log in $CONFIG"
fi

# --- 3. register the log with the daemon ------------------------------------
DROPIN="[log-watcher]
# Written by c0mpute install threatcrush: the c0mpute gateway (:7777)
# access log, nginx vhost format.
paths = [\"$LOG\"]
"
if [ -d /etc/threatcrush ] || [ "$(id -u)" -eq 0 ]; then
  CONFD=/etc/threatcrush/threatcrushd.conf.d
  if $SUDO mkdir -p "$CONFD" 2>/dev/null && printf '%s' "$DROPIN" | $SUDO tee "$CONFD/c0mpute.conf" >/dev/null 2>&1; then
    say "threatcrush: registered $LOG in $CONFD/c0mpute.conf"
  else
    warn "threatcrush: could not write $CONFD/c0mpute.conf (needs root). Contents:"
    printf '%s' "$DROPIN" >&2
  fi
else
  CONFD="$HOME/.threatcrush/threatcrushd.conf.d"
  mkdir -p "$CONFD"
  printf '%s' "$DROPIN" > "$CONFD/c0mpute.conf"
  say "threatcrush: registered $LOG in $CONFD/c0mpute.conf (user daemon; bans need root: sudo threatcrush install-service)"
fi

# Pick up the new log path now when the system daemon is running.
if command -v systemctl >/dev/null 2>&1 && systemctl is-active threatcrushd >/dev/null 2>&1; then
  $SUDO systemctl restart threatcrushd 2>/dev/null && say "threatcrushd restarted" || true
fi

cat <<EOF

Done. Restart both so they pick it up:
  c0mpute worker:  systemctl --user restart c0mpute-worker   (or however you run it)
  threatcrush:     sudo systemctl restart threatcrushd       (or: threatcrush restart)

Needs threatcrush >= 0.13.77 for [log-watcher] paths. Check: threatcrush status
EOF
