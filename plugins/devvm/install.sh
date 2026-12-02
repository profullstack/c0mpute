#!/usr/bin/env sh
# devvm plugin installer: a VM per project (https://devvm.dev).
#
# Runs devvm's own installer (github.com/devvmhq/devvm, latest release). That
# installer checks its download against SHA256SUMS (and the release's minisign
# signature when minisign is installed), puts devvm in ~/.local/bin and Lima
# in ~/.local when missing, and offers the two fixes that need sudo: QEMU and
# the kvm group. It asks for those on the terminal; with no terminal it
# installs devvm without them unless we pass --yes, which we do only when sudo
# would not ask (root, or passwordless sudo).
#
# Skipped where the machine cannot run VMs: Linux without /dev/kvm (most
# VPSes without nested virtualization) and Intel Macs (untested upstream).
#
# Env:
#   DEVVM_INSTALL_URL   installer to run (default: the latest release's)
#   DEVVM_VERSION       pin a devvm version (passed through to its installer)
#   C0MPUTE_DEVVM_YES=1 answer yes to its sudo fixes even with a terminal
#
# Served at https://c0mpute.com/plugins/devvm/install.sh.
set -eu

say()  { printf '\033[1;36m→\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }
ok()   { printf '\033[1;32m✓\033[0m %s\n' "$*"; }

DEVVM_INSTALL_URL="${DEVVM_INSTALL_URL:-https://github.com/devvmhq/devvm/releases/latest/download/install.sh}"

os=$(uname -s)
arch=$(uname -m)
case "$os" in
  Linux)
    if [ ! -e /dev/kvm ]; then
      say "devvm: skipped (no /dev/kvm: this machine cannot run KVM virtual machines; enable virtualization or nested virtualization, then: c0mpute install devvm)"
      exit 0
    fi
    ;;
  Darwin)
    if [ "$arch" != arm64 ]; then
      say "devvm: skipped (Intel Macs are untested upstream; install by hand: brew install devvmhq/tap/devvm)"
      exit 0
    fi
    # Homebrew users keep Homebrew's copy: devvm's installer refuses to
    # install over it, and two copies would fight over ~/.local/bin/devvm.
    if command -v brew >/dev/null 2>&1 && brew list --formula devvm >/dev/null 2>&1; then
      ok "devvm present (Homebrew; upgrade with: brew upgrade devvm)"
      exit 0
    fi
    ;;
  *)
    say "devvm: skipped (not available for $os)"
    exit 0
    ;;
esac

command -v bash >/dev/null 2>&1 || { warn "devvm needs bash to install; skipped"; exit 1; }
command -v curl >/dev/null 2>&1 || { warn "devvm needs curl to install; skipped"; exit 1; }

set --
if [ "${C0MPUTE_DEVVM_YES:-}" = 1 ] || [ "$(id -u)" = 0 ] \
  || { command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; }; then
  # sudo will not ask, so let devvm install QEMU and join the kvm group.
  set -- --yes
fi
if [ -n "${DEVVM_VERSION:-}" ]; then
  set -- "$@" --version "$DEVVM_VERSION"
fi

# Download to a private directory (not the shared /tmp), then run it: devvm's
# installer is bash and asks on /dev/tty, not stdin.
scratch_root="${HOME:?HOME not set}/.c0mpute"
mkdir -p "$scratch_root"
scratch=$(mktemp -d "$scratch_root/devvm-install.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
script="$scratch/install.sh"
if ! curl --proto '=https' --tlsv1.2 -fsSL -o "$script" "$DEVVM_INSTALL_URL"; then
  warn "devvm: could not download its installer from $DEVVM_INSTALL_URL"
  exit 1
fi

if command -v devvm >/dev/null 2>&1 || [ -x "$HOME/.local/bin/devvm" ]; then
  say "upgrading devvm"
else
  say "installing devvm (a VM per project: https://devvm.dev)"
fi
if ! bash "$script" "$@"; then
  warn "devvm install failed (continuing without it; retry: c0mpute install devvm)"
  exit 1
fi

devvm_bin=$(command -v devvm 2>/dev/null || echo "$HOME/.local/bin/devvm")
if [ -x "$devvm_bin" ]; then
  ok "devvm $("$devvm_bin" --version 2>/dev/null | head -1 | awk '{print $NF}') at $devvm_bin"
  say "  run untrusted code in a VM: cd <project> && devvm   (docs: https://devvm.dev/docs/)"
fi
