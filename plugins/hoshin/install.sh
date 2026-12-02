#!/usr/bin/env sh
# hoshin plugin installer for c0mpute nodes.
#
#   c0mpute plugin install hoshin
#
# Installs the `hoshin` CLI (Hoshin Kanri boards from the terminal: CLI, TUI
# and a stdio MCP bridge) from https://hoshin.lean.pit.world/install.sh
# (override $HOSHIN_INSTALL_URL). Needs Node 20+. It starts nothing and does
# not touch the c0mpute config. Run it as your own user, not root.
set -eu

say() { printf '\033[1;36m→\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }

if [ "$(id -u)" -eq 0 ]; then
  warn "running as root: hoshin will be installed for root. Run this as your own user instead."
fi

if command -v hoshin >/dev/null 2>&1; then
  say "hoshin already installed ($(hoshin --version 2>/dev/null | head -1 || echo unknown))"
else
  if ! command -v node >/dev/null 2>&1; then
    warn "Node.js 20 or newer is required (https://nodejs.org); install it, then re-run this installer"
    exit 1
  fi
  UPSTREAM="${HOSHIN_INSTALL_URL:-https://hoshin.lean.pit.world/install.sh}"
  say "installing hoshin via $UPSTREAM"
  # Download to a file, then run it: never pipe the network into a shell, so a
  # truncated or failed transfer cannot execute half a script.
  TMP_INSTALL="$(mktemp)"
  trap 'rm -f "$TMP_INSTALL"' EXIT
  curl -fsSL --proto '=https' --tlsv1.2 -o "$TMP_INSTALL" "$UPSTREAM"
  sh "$TMP_INSTALL"
  rm -f "$TMP_INSTALL"
  command -v hoshin >/dev/null 2>&1 || warn "hoshin is not on PATH in this shell yet; open a new shell"
fi

cat <<'EOF'

Next:
  hoshin login          # sign in (CoinPay in the browser, or paste a workspace key)
  hoshin boards         # your plans
  hoshin tui            # the kanban board in your terminal
  hoshin mcp            # stdio MCP server for your agents

Web, phone and desktop: https://hoshin.lean.pit.world/app
EOF
