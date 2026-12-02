#!/usr/bin/env sh
# lume plugin installer: the macOS VM tool a rent-a-mac host runs (DIP 0044).
#
# Runs Lume's own installer (github.com/trycua/cua, libs/lume), which puts
# `lume` in ~/.local/bin and its app bundle in ~/.local/share/lume, no sudo.
# We pass --no-background-service: the node drives the `lume` CLI directly
# (it does not need `lume serve`), and that service listens on port 7777, the
# port a c0mpute gateway uses. Lume no longer installs a scheduled updater;
# upgrade with `c0mpute install lume` (or `lume update --apply`).
#
# Apple silicon Macs only (Virtualization.framework macOS guests need it);
# everywhere else this exits 0 and does nothing.
#
# Env:
#   LUME_INSTALL_URL  installer to run (default: Lume's on the main branch)
#   LUME_VERSION      pin a Lume release, e.g. 0.9.0 (passed to its installer)
#
# Served at https://c0mpute.com/plugins/lume/install.sh.
set -eu

say()  { printf '\033[1;36m→\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }
ok()   { printf '\033[1;32m✓\033[0m %s\n' "$*"; }

LUME_INSTALL_URL="${LUME_INSTALL_URL:-https://raw.githubusercontent.com/trycua/cua/main/libs/lume/scripts/install.sh}"

if [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
  say "lume: skipped (macOS VMs need an Apple silicon Mac)"
  exit 0
fi
if [ "$(id -u)" = 0 ]; then
  warn "lume: run this as your own user, not root (Lume installs into ~/.local and refuses root)"
  exit 1
fi
# Homebrew users keep Homebrew's copy.
if command -v brew >/dev/null 2>&1 && brew list --formula lume >/dev/null 2>&1; then
  ok "lume present (Homebrew at $(command -v lume 2>/dev/null || echo "$(brew --prefix)/bin/lume"); upgrade with: brew upgrade lume)"
  exit 0
fi

command -v bash >/dev/null 2>&1 || { warn "lume needs bash to install"; exit 1; }
command -v curl >/dev/null 2>&1 || { warn "lume needs curl to install"; exit 1; }

# Download to a private directory (not the shared /tmp), then run it.
scratch_root="${HOME:?HOME not set}/.c0mpute"
mkdir -p "$scratch_root"
scratch=$(mktemp -d "$scratch_root/lume-install.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
script="$scratch/install.sh"
if ! curl --proto '=https' --tlsv1.2 -fsSL -o "$script" "$LUME_INSTALL_URL"; then
  warn "lume: could not download its installer from $LUME_INSTALL_URL"
  exit 1
fi

if command -v lume >/dev/null 2>&1 || [ -x "$HOME/.local/bin/lume" ]; then
  say "upgrading lume"
else
  say "installing lume (macOS VMs for rent-a-mac: https://cua.ai/docs/lume)"
fi
# LUME_VERSION, when set, is read by Lume's installer from the environment.
if ! bash "$script" --no-background-service; then
  warn "lume install failed (retry: c0mpute install lume)"
  exit 1
fi

lume_bin=$(command -v lume 2>/dev/null || echo "$HOME/.local/bin/lume")
if [ -x "$lume_bin" ]; then
  ok "lume $("$lume_bin" --version 2>/dev/null | head -1 | awk '{print $NF}') at $lume_bin"
else
  warn "lume: its installer finished but no lume binary is at $lume_bin"
  exit 1
fi
