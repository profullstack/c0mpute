#!/usr/bin/env sh
# devagents plugin installer for c0mpute (build, code, secure, agents share it).
#
#   c0mpute install devagents-build      (or devagents-code, devagents-secure, devagents-agents)
#
# Installs the dev.agents CLI (npm @profullstack/devagents, zero dependencies) and
# prints how to sign in. The agents themselves run on the c0mpute network through
# https://dev.agents.pit.world, billed to your c0mpute balance; nothing runs as root
# and nothing in your c0mpute config changes.
# Source: https://github.com/moshcoder/dev.agents (MIT)
set -eu

say() { printf '\033[1;36m→\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }

if ! command -v npm >/dev/null 2>&1; then
  warn "npm is not on PATH: install Node.js 20 or newer (https://nodejs.org), then run this again"
  exit 1
fi

if command -v devagents >/dev/null 2>&1; then
  say "devagents already installed ($(devagents version 2>/dev/null || echo unknown)); updating"
fi
# Never sudo: install into the user's npm prefix. If the global prefix is not
# writable, fall back to ~/.local.
if npm install -g @profullstack/devagents@latest >/dev/null 2>&1; then
  say "installed @profullstack/devagents globally"
else
  npm install -g --prefix "$HOME/.local" @profullstack/devagents@latest >/dev/null
  say "installed @profullstack/devagents into ~/.local (add ~/.local/bin to PATH)"
fi

cat <<'EOF'

dev.agents is ready. Sign in once:
  1. open https://dev.agents.pit.world/signin and continue with your c0mpute.com account
  2. create a token at https://dev.agents.pit.world/account
  3. devagents login --token dak_...

Then:
  devagents build "a habit tracker with streaks" --wait
  devagents code owner/repo "add input validation to signup" --github-token $GITHUB_TOKEN --wait
  devagents secure owner/repo --github-token $GITHUB_TOKEN --wait
  devagents agents search "security audit"
  devagents mcp      # MCP server for Claude Code, Cursor, moshcode

Node operators can also publish Build results to c0mpute hosting:
  DEVAGENTS_PUBLISHER_TOKEN=... devagents publisher
EOF
