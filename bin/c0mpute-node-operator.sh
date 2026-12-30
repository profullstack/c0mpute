#!/usr/bin/env bash
# c0mpute node operator setup. Served at https://c0mpute.com/operator.sh.
#
# One command turns a Linux machine or a Mac into a c0mpute node. On Linux the
# node stores, hosts sites and rents out desktops; it asks for your sudo
# password once, at the start, and then runs to the end without another
# question. On a Mac the node stores and hosts sites (or, with --kinds mac,
# becomes a dedicated rent-a-mac host); nothing there needs root, so it asks
# for no password at all.
#
#   curl -fsSL https://c0mpute.com/operator.sh | bash -s -- --enroll c0e_...
#
# Get the enrollment token on a machine where you are signed in:
#   c0mpute fleet token create --name <machine> --expires 30m --max-uses 1
#
# By default it turns on everything the machine can do: the network's standard
# jobs (chat inference, speech, images, music, embeddings, crawl and the rest,
# each of which only runs where the hardware fits), storage, site hosting,
# desktop rentals, VM desktops when the machine has KVM, and apps and exec in
# containers. Run in a terminal it asks first, and "n" lets you pick; --yes
# skips the question and --services names them yourself. It also stops the
# machine going to sleep, because a sleeping laptop is an offline node.
#
# What it does, in order (every step is safe to run again):
#   1. sudo once; Docker if it is missing; your user into the docker group
#   2. c0mpute itself (https://c0mpute.com/install.sh), linked to your account
#   3. roles storage + hosting + rent in the node's config.toml
#      (a large attached volume such as /mnt/vdb is found and used for storage and hosting)
#   4. the root egress guard, which keeps rented boxes off your LAN, off this
#      machine and off cloud metadata addresses, plus a unit that keeps the
#      guard's binary in step with c0mpute upgrades
#      and, where AppArmor restricts user namespaces (Ubuntu 24.04 and newer), a profile that
#      lets the worker's Playwright Chromium start its sandbox, so it can take page screenshots
#   5. the worker as a service that survives reboots, restarted so it rents
#   6. optional: Tailscale, the W3BS fleet agent, an SSH key to authorize
#   7. checks that the node is linked, guarded and hosting, and says so
#
# Flags:
#   --enroll <c0e_...>        link this node to your account (needed unless it is linked)
#   --name <name>             the node's public name, e.g. work.losgatos.example.com
#   --kinds <a,b>             what to rent out: desktop (default), shell, browser, w3bs.
#                             shell and w3bs work behind a home router (SSH is carried over
#                             the c0mpute network); a public address adds direct ssh -p.
#                             On a Mac the only kind is mac (off unless you pass it): the
#                             Mac then runs nothing else, as Apple's license requires
#   --desktops <a,b>          also rent out VM desktops: any of xfce, kde, gnome. The renter
#                             gets a VM of their own with that desktop and sudo in it. Needs
#                             /dev/kvm (a real machine, not most VPSes) and 1 to 3 GiB of
#                             disk for each image
#   --rate <usd>              your price for a desktop per hour (default: the site's rate)
#   --max-rentals <n>         rentals at once (default: by RAM, 1 to 4)
#   --disk-gib <n>            the most disk the network may use on this machine, everything together
#                             (storage, hosted sites, seeding). Default: all of it but 20 GiB, which the
#                             node always keeps free. Change it later with `c0mpute disk share <size>`
#                             or from c0mpute.com/dashboard/nodes
#   --hosting-gib <n>         cap site hosting, and storage, at this each (default: no cap of their own)
#   --services <a,b>          exactly these, in place of everything supported:
#                               ai       the network's standard jobs (inference, speech, images, ...)
#                               storage  keep other people's encrypted data
#                               hosting  keep and serve copies of sites
#                               rent     rent out desktops (containers; Docker and the guard)
#                               vm       rent out VM desktops too (needs /dev/kvm)
#                               apps     run app backends in containers
#                               exec     run sandboxed commands in containers
#                               radio    a nixamp server, to broadcast music from this node; it
#                                        starts only after you sign in: nixamp login --device
#   --yes, -y                 do not ask: turn on everything supported (or --services)
#   --allow-sleep             leave suspend alone (default: sleep is masked, so closing the lid
#                             or idling does not take the node offline; undo with
#                             sudo systemctl unmask sleep.target suspend.target hibernate.target hybrid-sleep.target)
#   --no-rent                 nothing in containers: no rentals, apps or exec, no Docker, no guard
#   --no-guard-sync           do not keep the guard's binary in step automatically; you
#                             then re-run this script after every c0mpute upgrade
#   --tailscale-authkey <k>   join your tailnet (installs Tailscale if missing)
#   --w3bs-token <fj_...>     join your fleet on w3bs.org/fleet under --name
#   --authorize-key "<key>"   add this public SSH key to your authorized_keys, and turn the
#                             SSH server on so the key can be used (on a Mac: Remote Login)
#   --ssh                     turn the SSH server on without adding a key
#   --no-ssh                  never touch the SSH server, even with --authorize-key
#
# A rented desktop is a container on this machine. The guard blocks it from
# your LAN and from this host, but its internet traffic leaves from this
# machine's connection. Only run this where that is acceptable.
# (end of help)
set -euo pipefail

OS="$(uname -s)"
ENROLL="${C0MPUTE_ENROLL:-}"; NAME="${C0MPUTE_NAME:-}"; KINDS=""; RATE=""; MAXR=""; HOSTING_GIB=""; DISK_GIB=""
RENT=1; GUARD_SYNC=1; TS_KEY=""; W3BS_TOKEN=""; AUTH_KEY=""; DESKTOPS=""; SERVICES=""; ASSUME_YES=0; ALLOW_SLEEP=0; SSH=auto
SITE="${C0MPUTE_URL:-https://c0mpute.com}"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
# The help is this file's own header. Piped into bash there is no file to read, so say where it is.
usage() {
  if [ -f "$0" ] && grep -q '^# (end of help)' "$0" 2>/dev/null; then sed -n '2,/^# (end of help)/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
  else echo "c0mpute node operator setup: flags and what it does are at ${SITE}/operator.sh (the comment at the top) and in docs/node-operator.md"; fi
}
say() { printf '\n== %s\n' "$*"; }
need() { [ $# -ge 2 ] || die "$1 needs a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --enroll) need "$@"; ENROLL="$2"; shift 2 ;;
    --name) need "$@"; NAME="$2"; shift 2 ;;
    --kinds) need "$@"; KINDS="$2"; shift 2 ;;
    --desktops) need "$@"; DESKTOPS="$2"; shift 2 ;;
    --rate) need "$@"; RATE="$2"; shift 2 ;;
    --max-rentals) need "$@"; MAXR="$2"; shift 2 ;;
    --hosting-gib) need "$@"; HOSTING_GIB="$2"; shift 2 ;;
    --disk-gib) need "$@"; DISK_GIB="$2"; shift 2 ;;
    --no-rent) RENT=0; shift ;;
    --no-guard-sync) GUARD_SYNC=0; shift ;;
    --tailscale-authkey) need "$@"; TS_KEY="$2"; shift 2 ;;
    --w3bs-token) need "$@"; W3BS_TOKEN="$2"; shift 2 ;;
    --authorize-key) need "$@"; AUTH_KEY="$2"; shift 2 ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --services) need "$@"; SERVICES="$2"; shift 2 ;;
    --allow-sleep) ALLOW_SLEEP=1; shift ;;
    --ssh) SSH=1; shift ;;
    --no-ssh) SSH=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

case "$OS" in Linux|Darwin) ;; *) die "this script sets up Linux machines and Macs, not $OS" ;; esac
[ "$(id -u)" != 0 ] || die "run this as the user the node should run as, not as root (it uses sudo where it must)"
command -v curl >/dev/null || die "curl is needed"
MAC_HOST=0
if [ "$OS" = Darwin ]; then
  # /usr/bin/python3 on a Mac without the command line tools is a stub that opens an install dialog.
  { xcode-select -p >/dev/null 2>&1 || [ -x /opt/homebrew/bin/python3 ] || [ -x /usr/local/bin/python3 ]; } && command -v python3 >/dev/null \
    || die "python3 is needed: run  xcode-select --install  (Apple's command line tools), then this again"
  case "$KINDS" in
    "") RENT=0 ;;
    mac) MAC_HOST=1; RENT=0 ;;
    *) die "--kinds on a Mac: only mac (rent-a-mac). Linux desktops, shells and browsers need a Linux host" ;;
  esac
  [ "$MAC_HOST" = 0 ] || [ "$(uname -m)" = arm64 ] || die "--kinds mac needs an Apple silicon Mac"
else
  command -v python3 >/dev/null || die "python3 is needed (sudo apt-get install -y python3)"
  command -v systemctl >/dev/null || die "systemd is needed"
  [ -n "$KINDS" ] || KINDS="desktop"
  case "$KINDS" in *[!a-z0-9,]*) die "--kinds: a comma list of desktop, shell, browser, w3bs" ;; esac
  case ",$KINDS," in *,mac,*) die "--kinds mac needs a Mac" ;; esac
fi
if [ -n "$DESKTOPS" ]; then
  [ "$OS" = Linux ] || die "--desktops: VM desktops need a Linux host with KVM"
  for f in $(printf '%s' "$DESKTOPS" | tr ',' ' '); do case "$f" in xfce|kde|gnome) ;; *) die "--desktops: a comma list of xfce, kde, gnome" ;; esac; done
  [ "$RENT" = 1 ] || die "--desktops needs renting on (drop --no-rent)"
  case ",${SERVICES:-rent}," in *,rent,*|*,vm,*) ;; *) die "--desktops needs renting on (add rent to --services)" ;; esac
  case ",$KINDS," in *,desktop,*) ;; *) die "--desktops needs desktop in --kinds" ;; esac
  [ -e /dev/kvm ] || die "--desktops: this machine has no /dev/kvm (turn virtualization on in the firmware; most VPSes cannot do this)"
fi
for v in "$RATE" "$MAXR" "$HOSTING_GIB" "$DISK_GIB"; do case "$v" in *[!0-9.]*) die "numbers only for --rate, --max-rentals, --hosting-gib and --disk-gib" ;; esac; done
[ -z "$DISK_GIB" ] || [ "${DISK_GIB%%.*}" -ge 1 ] 2>/dev/null || die "--disk-gib: at least 1"

ME="$(id -un)"; HOME_DIR="$HOME"
BIN="$HOME_DIR/.c0mpute/bin/c0mpute"
GUARD_DIR=/usr/local/libexec/c0mpute-guard
export PATH="$HOME_DIR/.c0mpute/bin:$HOME_DIR/.local/bin:$PATH"

if [ "$OS" = Darwin ]; then
  # Where c0mpute keeps its config and data on macOS.
  DATA_DIR="$HOME_DIR/Library/Application Support/com.c0mpute.c0mpute"
  CFG="${C0MPUTE_CONFIG:-$DATA_DIR/config.toml}"
  RAM_GB=$(( $(sysctl -n hw.memsize) / 1073741824 ))
  FREE_GIB=$(df -g "$HOME_DIR" | awk 'NR==2 {print $4}' | tr -dc '0-9')
  AGENT=com.c0mpute.worker
  PLIST="$HOME_DIR/Library/LaunchAgents/$AGENT.plist"
  WORKER_LOG="$HOME_DIR/Library/Logs/c0mpute-worker.log"
else
  DATA_DIR="$HOME_DIR/.local/share/c0mpute"
  CFG="${C0MPUTE_CONFIG:-${XDG_CONFIG_HOME:-$HOME_DIR/.config}/c0mpute/config.toml}"
  RAM_GB=$(awk '/MemTotal/ {printf "%d", $2/1048576}' /proc/meminfo)
  FREE_GIB=$(df -BG --output=avail "$HOME_DIR" | tail -1 | tr -dc '0-9')
fi
[ -n "$MAXR" ] || { MAXR=$(( (RAM_GB - 8) / 8 )); [ "$MAXR" -ge 1 ] || MAXR=1; [ "$MAXR" -le 4 ] || MAXR=4; }
# What the network may use here, in words: --disk-gib, --hosting-gib, or everything but 20 GiB.
if [ -n "$DISK_GIB" ]; then SHARE_TXT="up to ${DISK_GIB} GiB in all"
elif [ -n "$HOSTING_GIB" ]; then SHARE_TXT="up to ${HOSTING_GIB} GiB"
else SHARE_TXT="all the disk but 20 GiB, which stays free"; fi

# ---------------------------------------------------------------- what this machine can offer
HAS_KVM=0; { [ "$OS" = Linux ] && [ -e /dev/kvm ]; } && HAS_KVM=1
GPU=""; if command -v nvidia-smi >/dev/null 2>&1; then GPU="$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -1 || true)"; fi
SUPPORTED="ai storage hosting"
if [ "$OS" = Linux ] && [ "$RENT" = 1 ]; then
  SUPPORTED="$SUPPORTED rent"
  # A VM desktop image is 1 to 3 GiB, and each running VM takes 6 GiB of memory.
  { [ "$HAS_KVM" = 1 ] && [ "$FREE_GIB" -ge 40 ] && [ "$RAM_GB" -ge 12 ]; } && SUPPORTED="$SUPPORTED vm"
  SUPPORTED="$SUPPORTED apps exec"
fi
SUPPORTED="$SUPPORTED radio"
about() {
  case "$1" in
    ai)      echo "the network's standard jobs: chat inference, speech, images, music, embeddings, crawl (each runs only where the hardware fits${GPU:+; GPU: $GPU})" ;;
    storage) echo "keep other people's encrypted data ($SHARE_TXT)" ;;
    hosting) echo "keep and serve copies of sites ($SHARE_TXT)" ;;
    rent)    echo "rent out desktops, up to $MAXR at once (a container each; their traffic leaves from this connection)" ;;
    vm)      echo "rent out VM desktops too: GNOME, KDE or Xfce, the renter has root in their own VM" ;;
    apps)    echo "run app backends for the network in containers" ;;
    exec)    echo "run sandboxed commands for the network in containers" ;;
    radio)   echo "a nixamp server to broadcast your music from, listed on nixamp.com (starts only once you sign in with nixamp login)" ;;
  esac
}
has() { case " $2 " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
if [ "$MAC_HOST" = 1 ]; then
  SERVICES=""
elif [ -n "$SERVICES" ]; then
  SERVICES="$(printf '%s' "$SERVICES" | tr ',' ' ')"
  for v in $SERVICES; do
    case "$v" in ai|storage|hosting|rent|vm|apps|exec|radio) ;; *) die "--services: a comma list of ai, storage, hosting, rent, vm, apps, exec, radio" ;; esac
    has "$v" "$SUPPORTED" || die "--services: this machine cannot do $v$([ "$v" = vm ] && echo " (it needs /dev/kvm, 40 GiB free and 12 GB of RAM)")$([ "$RENT" = 0 ] && echo " with --no-rent")$([ "$OS" = Darwin ] && echo " (a Mac stores, hosts, runs the standard jobs and can have nixamp)")"
  done
  if has vm "$SERVICES" && ! has rent "$SERVICES"; then SERVICES="$SERVICES rent"; fi
elif [ "$ASSUME_YES" = 0 ] && [ -t 1 ] && [ -r /dev/tty ] && [ -z "${C0MPUTE_NO_ASK:-}" ]; then
  echo "This machine can offer:"
  for v in $SUPPORTED; do printf '  %-8s %s\n' "$v" "$(about "$v")"; done
  printf 'Turn on all of these? [Y/n] '
  ans=""; read -r ans </dev/tty || ans=""
  case "$ans" in
    n|N|no|NO)
      SERVICES=""
      for v in $SUPPORTED; do
        if [ "$v" = vm ] && ! has rent "$SERVICES"; then continue; fi
        printf '  %s: %s? [Y/n] ' "$v" "$(about "$v")"
        one=""; read -r one </dev/tty || one=""
        case "$one" in n|N|no|NO) ;; *) SERVICES="$SERVICES $v" ;; esac
      done
      SERVICES="${SERVICES# }" ;;
    *) SERVICES="$SUPPORTED" ;;
  esac
else
  SERVICES="$SUPPORTED"
fi
# What the rest of the script keys on.
if [ "$MAC_HOST" = 0 ]; then
  RENT=0; has rent "$SERVICES" && RENT=1
  if has vm "$SERVICES" && [ -z "$DESKTOPS" ]; then DESKTOPS="xfce,kde,gnome"; fi
  [ "$RENT" = 1 ] || { [ -z "$DESKTOPS" ] || die "--desktops needs renting on"; }
fi
CONTAINERS=0; { has rent "$SERVICES" || has apps "$SERVICES" || has exec "$SERVICES"; } && CONTAINERS=1

cat <<EOF
c0mpute node operator setup on $(hostname) as $ME
  RAM ${RAM_GB} GB, ${FREE_GIB} GiB free in $HOME_DIR$([ "$HAS_KVM" = 1 ] && echo ", KVM")${GPU:+, GPU $GPU}
  services  $(if [ "$MAC_HOST" = 1 ]; then echo "rent only: a dedicated rent-a-mac host (this Mac then runs nothing else)"; else echo "${SERVICES:-none}$([ "$RENT" = 1 ] && echo " (rent: $KINDS${DESKTOPS:+, VM desktops $DESKTOPS}, up to $MAXR at once${RATE:+, \$$RATE/hour for a desktop})")"; fi)
  account   $([ -n "$ENROLL" ] && echo "link with the enrollment token" || echo "keep the existing link")
  name      ${NAME:-unchanged}
  extras    $([ -n "$TS_KEY" ] && printf 'tailscale ')$([ -n "$W3BS_TOKEN" ] && printf 'w3bs-fleet ')$([ -n "$AUTH_KEY" ] && printf 'ssh-key ')
EOF
[ "$RENT" = 0 ] || echo "  note      renters' internet traffic will leave from this machine's connection"

# ---------------------------------------------------------------- 1. sudo, once
# A key nobody can connect with is no use: an authorized key turns the SSH server on too.
if [ "$SSH" = auto ]; then SSH=0; [ -z "$AUTH_KEY" ] || SSH=1; fi
if [ "$OS" = Darwin ] && [ "$SSH" = 1 ]; then
  say "sudo (asked once, to turn Remote Login on; nothing else on a Mac runs as root)"
  sudo -v </dev/tty 2>/dev/null || sudo -v || die "sudo is needed to turn the SSH server on (or pass --no-ssh)"
elif [ "$OS" = Darwin ]; then
  say "sudo: not needed on a Mac (nothing here runs as root)"
else
  say "sudo (asked once)"
  sudo -v </dev/tty 2>/dev/null || sudo -v || die "sudo is needed"
  # Keeps sudo's timestamp fresh while this runs. Its output goes nowhere, so the sleep it
  # leaves behind for a few seconds cannot hold a pipe open after the script has finished.
  ( while kill -0 $$ 2>/dev/null; do sudo -n true 2>/dev/null || exit; sleep 50; done ) >/dev/null 2>&1 </dev/null &
  KEEP=$!; trap 'kill $KEEP 2>/dev/null || true' EXIT
  if [ "$ALLOW_SLEEP" = 0 ]; then
    # A sleeping machine is an offline node (and it ends every rental on it). Masking the sleep
    # targets stops suspend from the lid, the power button and idling, and changes nothing else.
    sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null 2>&1 \
      && echo "sleep is off for this machine (undo: sudo systemctl unmask sleep.target suspend.target hibernate.target hybrid-sleep.target)" \
      || echo "warning: could not turn sleep off; this node goes offline whenever the machine suspends"
  fi
fi

if [ "$CONTAINERS" = 1 ]; then
  if ! command -v docker >/dev/null; then
    say "installing Docker"
    if command -v apt-get >/dev/null; then sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io
    elif command -v dnf >/dev/null; then sudo dnf install -y -q docker
    else die "install Docker first (https://docs.docker.com/engine/install/)"; fi
  fi
  sudo systemctl enable --now docker >/dev/null 2>&1 || true
  id -nG "$ME" | tr ' ' '\n' | grep -cx docker >/dev/null || { sudo usermod -aG docker "$ME"; echo "added $ME to the docker group"; }
fi

# ---------------------------------------------------------------- 2. c0mpute, linked
say "c0mpute"
inst=(--no-tui --no-devvm)
[ -z "$ENROLL" ] || inst+=(--enroll "$ENROLL")
[ -z "$NAME" ] || inst+=(--name "$NAME")
# Downloaded first, then run with no stdin, so the installer cannot stop to ask a question.
INSTALLER="$(mktemp)"; curl -fsSL "$SITE/install.sh" -o "$INSTALLER"
# This script writes the storage and hosting sizes itself (--hosting-gib), so the installer
# must not write its own first: a cap that is already set is left alone below.
C0MPUTE_INSTALL_NO_CAP=1 sh "$INSTALLER" "${inst[@]}" </dev/null; rm -f "$INSTALLER"
[ -x "$BIN" ] || die "c0mpute did not install to $BIN"
"$BIN" --version | tail -1
linked() { "$BIN" node status 2>/dev/null | grep -c '^linked to account' >/dev/null; }
if ! linked && [ -n "$ENROLL" ]; then C0MPUTE_ENROLL="$ENROLL" "$BIN" node link ${NAME:+--label "$NAME"} 2>&1 | tail -2 || true; fi
linked || die "this node is not linked to an account: pass --enroll <c0e_...> (c0mpute fleet token create ...)"
PEER="$("$BIN" node status 2>/dev/null | awk '/^node /{print $2; exit}')"

# ---------------------------------------------------------------- 3. roles and config
say "roles"
mkdir -p "$(dirname "$CFG")"; touch "$CFG"; cp -p "$CFG" "$CFG.bak-operator-$(date -u +%Y%m%dT%H%M%SZ)"
if [ "$MAC_HOST" = 1 ]; then
  # A rent-a-mac host is the rent role alone (Apple's license: the lessee has sole use of the Mac).
  # The CLI writes that config itself and installs the VM tool; it says what is still missing.
  "$BIN" rent host enable mac 2>&1 | tail -6 || true
else
# The roles the node runs when its config names none: asked of the binary, so this script
# never carries a stale copy (and never narrows a fresh node down to the few it adds).
BASE_ROLES="$("$BIN" status --json 2>/dev/null | python3 -c 'import sys, json
try:
    t = sys.stdin.read(); print(",".join(json.loads(t[t.index("{"):]).get("roles") or []))
except Exception:
    print("")' 2>/dev/null || true)"
CFG="$CFG" RENT="$RENT" KINDS="$KINDS" RATE="$RATE" MAXR="$MAXR" HOSTING_GIB="$HOSTING_GIB" DISK_GIB="$DISK_GIB" DATA_DIR="$DATA_DIR" SITE="$SITE" DESKTOPS="$DESKTOPS" SERVICES="$SERVICES" BASE_ROLES="$BASE_ROLES" python3 - <<'PY'
import os, re
p = os.environ["CFG"]; s = open(p).read()
rent = os.environ["RENT"] == "1"
services = os.environ["SERVICES"].split()
# The standard jobs "ai" stands for. Deselecting it takes these out; selecting it makes sure they are in.
AI = ["inference", "tts", "stt", "diffusion", "music", "embed", "ocr", "captcha", "render", "video", "transcode"]
DEFAULTS = ["storage", "gateway", "verifier", "tts", "stt", "workflow-step", "diffusion", "music", "video", "crawl", "hosting", "ocr", "embed", "captcha", "live-stream", "render", "inference", "mailbox", "dbml"]
m = re.search(r"^roles\s*=\s*\[(.*?)\]", s, re.S | re.M)
if m:
    roles = re.findall(r'"([^"]+)"', m.group(1))
else:
    roles = [r for r in os.environ["BASE_ROLES"].split(",") if r] or list(DEFAULTS)
if "ai" in services:
    # "ai" means the standard jobs are on. A config that names its roles (a node set up by hand
    # with storage, hosting and rent, say) has them off, so add the ones it lacks: the node's own
    # defaults when it reported them, else the list above.
    base = [r for r in os.environ["BASE_ROLES"].split(",") if r] if not m else []
    for r in (base or DEFAULTS):
        if r not in roles and r not in ("storage", "hosting"):
            roles.append(r)
else:
    roles = [r for r in roles if r not in AI]
for name in ("storage", "hosting"):
    if name in services and name not in roles: roles.append(name)
    if name not in services and name in roles: roles.remove(name)
# Container services are added when chosen and never taken away here: a role you set by hand stays.
for name in ("rent", "apps", "exec"):
    if name in services and name not in roles: roles.append(name)
line = "roles = [" + ", ".join('"%s"' % r for r in roles) + "]"
if m:
    s = s[:m.start()] + line + s[m.end():]
else:
    s = line + "\n" + s
def has(table): return re.search(r"^\[%s\]\s*$" % re.escape(table), s, re.M) is not None
def set_in(table, key, value):
    """Set key = value inside [table] (the table exists)."""
    global s
    t = re.search(r"^\[%s\]\s*$" % re.escape(table), s, re.M)
    end = re.search(r"^\[", s[t.end():], re.M)
    stop = t.end() + end.start() if end else len(s)
    body = s[t.end():stop]
    line = "%s = %s" % (key, value)
    # A value may be a list over several lines (`kinds = [` ... `]`, how the worker writes it):
    # replacing only its first line left the rest behind and broke the file (farley, 2026-12-25).
    old = re.compile(r"^%s[ \t]*=[ \t]*(?:\[[^\]]*\][^\n]*|[^\n]*)$" % re.escape(key), re.M)
    if old.search(body):
        body = old.sub(lambda _: line, body, count=1)
    else:
        body = "\n" + line + body
    s = s[:t.end()] + body + s[stop:]
if not s.endswith("\n"): s += "\n"
if "update_auto" not in s:
    s = re.sub(r"^(roles = \[.*\])$", r'\1\nupdate_channel = "stable"\nupdate_auto = true\nupdate_interval_secs = 60', s, count=1, flags=re.M)
# By default no size is written: the node shares everything but 20 GiB, which it always keeps
# free. --hosting-gib caps storage and hosting at that each; a cap already set is left alone.
cap = int(float(os.environ["HOSTING_GIB"])) * 1024 ** 3 if os.environ.get("HOSTING_GIB") else None
if "storage" in services and not has("storage"):
    s += '\n[storage]\nenabled = true\n%sroot = "%s"\nprice_usd_per_gib_month = 0.004\n' % ("cap_bytes = %d\n" % cap if cap else "", os.environ["DATA_DIR"])
elif "storage" in services and cap:
    t = re.search(r"^\[storage\]\s*$", s, re.M)
    nxt = re.search(r"^\[", s[t.end():], re.M)
    if not re.search(r"^cap_bytes\s*=", s[t.end():(t.end() + nxt.start()) if nxt else len(s)], re.M):
        set_in("storage", "cap_bytes", str(cap))
if "hosting" in services and not has("hosting"):
    s += '\n[hosting]\nenabled = true\n%sprice_usd_per_gib_month = 0.004\n' % ("max_bytes = %d\n" % cap if cap else "")
# --disk-gib: one allotment for everything the network keeps here. The worker fits storage,
# hosting and seeding inside it; passing it again replaces it.
if os.environ.get("DISK_GIB"):
    share = int(float(os.environ["DISK_GIB"]) * 1024 ** 3)
    if not has("disk"):
        s += "\n[disk]\n"
    set_in("disk", "share_bytes", str(share))
if rent:
    kinds = "[" + ", ".join('"%s"' % k for k in os.environ["KINDS"].split(",") if k) + "]"
    if not has("rent"):
        s += "\n[rent]\n"
    set_in("rent", "max_rentals", str(int(float(os.environ["MAXR"]))))
    set_in("rent", "kinds", kinds)
    if os.environ["RATE"]:
        set_in("rent", "desktop_usd_per_hour", os.environ["RATE"])
    if os.environ["DESKTOPS"]:
        set_in("rent", "desktops", "[" + ", ".join('"%s"' % k for k in os.environ["DESKTOPS"].split(",") if k) + "]")
if not s.endswith("\n"): s += "\n"
open(p, "w").write(s)
try:
    import tomllib
    d = tomllib.load(open(p, "rb"))
    print("config ok: roles", d.get("roles"), "| rent", d.get("rent", {}))
except ModuleNotFoundError:
    print("config written (this Python cannot check TOML; `c0mpute rent host status` will)")
PY
fi

# ---------------------------------------------------------------- 4. the egress guard
if [ "$CONTAINERS" = 1 ]; then
  say "egress guard"
  sudo install -d -m 0755 -o root -g root "$GUARD_DIR"
  sudo install -m 0755 -o root -g root "$BIN" "$GUARD_DIR/c0mpute"
  sudo tee /etc/systemd/system/c0mpute-apps-guard.service >/dev/null <<EOF
[Unit]
Description=c0mpute apps egress guard (iptables + attestation for a non-root worker)
Documentation=https://github.com/profullstack/c0mpute/blob/master/docs/apps.md
After=docker.service network-online.target
Requires=docker.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$GUARD_DIR/c0mpute apps guard install
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
TimeoutStartSec=60

[Install]
WantedBy=multi-user.target docker.service
EOF
  sudo tee /etc/systemd/system/c0mpute-apps-guard.timer >/dev/null <<EOF
[Unit]
Description=Re-apply the c0mpute apps egress guard every minute

[Timer]
OnBootSec=30s
OnUnitActiveSec=1min
AccuracySec=5s
Unit=c0mpute-apps-guard.service

[Install]
WantedBy=timers.target
EOF
  if [ "$GUARD_SYNC" = 1 ]; then
    # The worker only trusts a guard of its own version, and c0mpute upgrades itself in
    # $BIN. This copies the new binary into the root-owned guard directory when it changes.
    # $ME is already root-equivalent here (docker group, sudo), so this adds no new power.
    sudo tee /etc/systemd/system/c0mpute-guard-sync.service >/dev/null <<EOF
[Unit]
Description=Keep the c0mpute guard binary at the worker's version

[Service]
Type=oneshot
ExecStart=/usr/bin/install -m 0755 -o root -g root $BIN $GUARD_DIR/c0mpute
ExecStartPost=/bin/systemctl start --no-block c0mpute-apps-guard.service
EOF
    sudo tee /etc/systemd/system/c0mpute-guard-sync.path >/dev/null <<EOF
[Unit]
Description=Watch the c0mpute binary for upgrades (guard sync)

[Path]
PathChanged=$BIN
Unit=c0mpute-guard-sync.service

[Install]
WantedBy=multi-user.target
EOF
  fi
  sudo systemctl daemon-reload
  sudo systemctl enable --now c0mpute-apps-guard.timer >/dev/null 2>&1
  sudo systemctl enable c0mpute-apps-guard.service >/dev/null 2>&1
  [ "$GUARD_SYNC" = 0 ] || sudo systemctl enable --now c0mpute-guard-sync.path >/dev/null 2>&1
  sudo systemctl start c0mpute-apps-guard.service || true
  [ -s /run/c0mpute/apps-guard.json ] && echo "guard attested" || echo "warning: no guard attestation yet (sudo journalctl -u c0mpute-apps-guard)"
fi

# ---------------------------------------------------------------- 4b. a large attached volume
# A node with a big extra disk mounted (/mnt/vdb, /data) stores there by itself when its worker
# first starts, if it can write <mount>/c0mpute. Mount points usually belong to root, so that
# one directory is made here, owned by you. Nothing is moved: a node that already holds data
# stays where it is (`c0mpute disk volume` says how to move it).
if [ "$OS" != Darwin ] && { has storage "$SERVICES" || has hosting "$SERVICES"; }; then
  VOL_DIR="$("$BIN" disk volume show --json 2>/dev/null | python3 -c 'import sys, json
try:
    t = sys.stdin.read(); d = json.loads(t[t.index("{"):])
    b = d.get("best") or {}
    if d.get("automatic") and not d.get("choice") and not d.get("data_dir_holds_data") and b.get("mount") and str(d.get("next_worker_start", "")).startswith("the next worker start moves"):
        print(b["mount"].rstrip("/") + "/c0mpute")
except Exception:
    pass' 2>/dev/null || true)"
  case "$VOL_DIR" in
    /*/c0mpute)
      say "attached volume"
      if [ -d "$VOL_DIR" ] && [ -w "$VOL_DIR" ]; then
        echo "storage goes to $VOL_DIR when the worker starts"
      elif sudo install -d -o "$ME" -g "$(id -gn)" -m 0750 "$VOL_DIR"; then
        echo "storage goes to $VOL_DIR when the worker starts (c0mpute disk volume use off: stay on $DATA_DIR)"
      else
        echo "warning: could not make $VOL_DIR; the node stores on $DATA_DIR"
      fi ;;
  esac
fi

# ---------------------------------------------------------------- 4c. Chromium's sandbox under AppArmor
# Ubuntu 24.04 and newer let a program make a user namespace only if an AppArmor profile grants
# it. Chromium builds its sandbox from one, so a browser with no profile (a Playwright download
# in your home directory has none) aborts at start with "No usable sandbox!", and the node
# serves no page screenshots. This profile confines nothing and grants that one thing to the
# Playwright browsers of the user the worker runs as: the same shape as the profile Ubuntu
# ships for /opt/google/chrome/chrome.
AA_PROFILE=/etc/apparmor.d/c0mpute-chromium
if [ "$OS" = Linux ] && [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || true)" = 1 ]; then
  say "browser sandbox"
  case "$HOME_DIR" in
    *[!A-Za-z0-9._/-]*) echo "skipped: $HOME_DIR cannot be written in an AppArmor path (docs/node-safety.md has the profile to adapt)" ;;
    *)
      sudo tee "$AA_PROFILE" >/dev/null <<EOF
# Written by the c0mpute node operator script (https://c0mpute.com/operator.sh).
# Lets the worker's Playwright Chromium start its own sandbox where AppArmor
# restricts user namespaces (kernel.apparmor_restrict_unprivileged_userns=1).
# It confines nothing and grants only userns.
abi <abi/4.0>,
include <tunables/global>

profile c0mpute-chromium $HOME_DIR/.cache/ms-playwright/chromium{,_headless_shell}-[0-9]*/chrome-*/{chrome,chrome-headless-shell,headless_shell} flags=(unconfined) {
  userns,
  @{exec_path} mr,

  include if exists <local/c0mpute-chromium>
}
EOF
      if sudo apparmor_parser -r -W "$AA_PROFILE" >/dev/null 2>&1; then
        echo "AppArmor lets the worker's Chromium start its sandbox (undo: sudo apparmor_parser -R $AA_PROFILE && sudo rm $AA_PROFILE)"
      else
        echo "warning: could not load $AA_PROFILE; page screenshots stay off while Chromium cannot start its sandbox"
      fi ;;
  esac
fi

# ---------------------------------------------------------------- 5. the worker service
say "worker"
if [ "$OS" = Darwin ]; then
  # A launchd agent in your login session: starts when you log in, restarts if it exits, and
  # runs under caffeinate so the Mac does not go to sleep while it is serving (on power).
  mkdir -p "$(dirname "$PLIST")" "$(dirname "$WORKER_LOG")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$AGENT</string>
  <key>ProgramArguments</key>
  <array><string>/usr/bin/caffeinate</string><string>-s</string><string>$BIN</string><string>worker</string><string>start</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>$HOME_DIR</string>
    <key>PATH</key><string>$HOME_DIR/.c0mpute/bin:$HOME_DIR/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$WORKER_LOG</string>
  <key>StandardErrorPath</key><string>$WORKER_LOG</string>
</dict>
</plist>
EOF
  "$BIN" worker stop >/dev/null 2>&1 || true
  launchctl bootout "gui/$(id -u)/$AGENT" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST" || die "launchd would not load $PLIST (are you logged in at the Mac's screen, not only over SSH?)"
  launchctl kickstart "gui/$(id -u)/$AGENT" >/dev/null 2>&1 || true
  UNIT_SCOPE=launchd
  echo "worker runs as the launchd agent $AGENT (log: $WORKER_LOG)"
  echo "it starts when $ME logs in: turn on automatic login if this Mac should serve after a restart with nobody there"
else
sudo loginctl enable-linger "$ME" >/dev/null 2>&1 || true
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if systemctl cat c0mpute-worker.service >/dev/null 2>&1; then
  # A system unit: it gets the docker group at start.
  sudo systemctl restart c0mpute-worker.service; UNIT_SCOPE=system
else
  systemctl --user cat c0mpute-worker.service >/dev/null 2>&1 || "$BIN" worker install --no-start 2>&1 | tail -1
  # A user unit keeps the groups its user manager started with, so a docker group that is
  # new in this run is not in it yet: run the worker through `sg docker` until the next login.
  if [ "$CONTAINERS" = 1 ] && ! systemctl --user show-environment >/dev/null 2>&1; then die "no user systemd session (log in once as $ME, then run this again)"; fi
  if [ "$CONTAINERS" = 1 ] && ! id -nG | tr ' ' '\n' | grep -cx docker >/dev/null; then
    mkdir -p "$HOME_DIR/.config/systemd/user/c0mpute-worker.service.d"
    printf '[Service]\nExecStart=\nExecStart=/usr/bin/sg docker -c "%s worker start"\n' "$BIN" > "$HOME_DIR/.config/systemd/user/c0mpute-worker.service.d/docker-group.conf"
    systemctl --user daemon-reload
  fi
  systemctl --user enable c0mpute-worker.service >/dev/null 2>&1 || true
  systemctl --user restart c0mpute-worker.service; UNIT_SCOPE=user
fi
fi

# ---------------------------------------------------------------- 5b. nixamp
# Installed, and set to start when you sign in. Never a reason for the node's setup to fail.
RADIO=""
if [ "$MAC_HOST" = 0 ] && has radio "$SERVICES"; then
  say "nixamp"
  if [ "$OS" = Linux ] && ! command -v ffprobe >/dev/null; then
    if command -v apt-get >/dev/null; then sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null; then sudo dnf install -y -q ffmpeg-free >/dev/null 2>&1 || true; fi
  fi
  if NIXAMP_NODE_NAME="$(printf '%s' "${NAME:-$(hostname)}" | cut -d. -f1)" "$BIN" plugin install nixamp </dev/null; then RADIO=ok
  else RADIO=failed; echo "warning: nixamp was not installed; the node itself is fine. Try again with: c0mpute plugin install nixamp"; fi
fi

# ---------------------------------------------------------------- 6. extras
if [ -n "$TS_KEY" ] && [ "$OS" = Darwin ]; then
  say "tailscale"
  if command -v tailscale >/dev/null; then tailscale up --authkey "$TS_KEY" ${NAME:+--hostname "$(printf '%s' "$NAME" | cut -d. -f1)"} && tailscale ip -4 | head -1
  else echo "skipped: install Tailscale from the App Store or tailscale.com/download, then run this again"; fi
elif [ -n "$TS_KEY" ]; then
  say "tailscale"
  if ! command -v tailscale >/dev/null; then
    # Tailscale's own installer, saved to a file first so a cut-off download cannot run half a script as root.
    TS_SH="$(mktemp)"; curl -fsSL https://tailscale.com/install.sh -o "$TS_SH"
    sudo sh "$TS_SH" >/dev/null; rm -f "$TS_SH"
  fi
  sudo tailscale up --authkey "$TS_KEY" ${NAME:+--hostname "$(printf '%s' "$NAME" | cut -d. -f1)"} && tailscale ip -4 | head -1
fi
if [ -n "$W3BS_TOKEN" ]; then
  say "w3bs fleet"
  W3_SH="$(mktemp)"; curl -fsSL https://w3bs.org/install.sh -o "$W3_SH"
  W3BS_YES=1 sh "$W3_SH" >/dev/null 2>&1; rm -f "$W3_SH"
  [ -f "$HOME_DIR/.config/w3bs/fleet.json" ] && echo "already in a fleet" || "$HOME_DIR/.local/bin/w3bs" fleet join "$W3BS_TOKEN" ${NAME:+--name "$(printf '%s' "$NAME" | cut -d. -f1-2)"} 2>&1 | tail -1
fi
if [ -n "$AUTH_KEY" ]; then
  say "ssh key"
  case "$AUTH_KEY" in ssh-ed25519\ *|ssh-rsa\ *|ecdsa-sha2-*\ *|sk-*\ *) ;; *) die "--authorize-key: not a public SSH key" ;; esac
  mkdir -p "$HOME_DIR/.ssh"; chmod 700 "$HOME_DIR/.ssh"; touch "$HOME_DIR/.ssh/authorized_keys"; chmod 600 "$HOME_DIR/.ssh/authorized_keys"
  grep -qF "$(printf '%s' "$AUTH_KEY" | cut -d' ' -f2)" "$HOME_DIR/.ssh/authorized_keys" && echo "already authorized" || { printf '%s\n' "$AUTH_KEY" >> "$HOME_DIR/.ssh/authorized_keys"; echo "authorized"; }
fi
if [ "$SSH" = 1 ]; then
  say "ssh server"
  if [ "$OS" = Darwin ]; then
    # Remote Login. launchctl works without the Full Disk Access that `systemsetup` needs on current macOS.
    if sudo launchctl print system/com.openssh.sshd >/dev/null 2>&1; then echo "Remote Login is already on"
    elif sudo launchctl load -w /System/Library/LaunchDaemons/ssh.plist 2>/dev/null || sudo systemsetup -setremotelogin on >/dev/null 2>&1; then echo "Remote Login is on"
    else echo "warning: could not turn Remote Login on (System Settings > General > Sharing > Remote Login)"; fi
    echo "reach it with: ssh $ME@$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || hostname)"
  else
    unit=""; for u in ssh sshd; do systemctl cat "$u.service" >/dev/null 2>&1 && { unit="$u"; break; }; done
    if [ -z "$unit" ]; then
      if command -v apt-get >/dev/null; then sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-server && unit=ssh
      elif command -v dnf >/dev/null; then sudo dnf install -y -q openssh-server && unit=sshd; fi
    fi
    if [ -n "$unit" ] && sudo systemctl enable --now "$unit.service" >/dev/null 2>&1; then echo "the SSH server is on ($unit)"
    else echo "warning: could not turn the SSH server on (install openssh-server)"; fi
  fi
fi

# ---------------------------------------------------------------- 7. checks
say "checks"
ok=1
logs() {
  case "$UNIT_SCOPE" in
    system) sudo journalctl -u c0mpute-worker --since "$1" --no-pager 2>/dev/null ;;
    launchd) tail -n 400 "$WORKER_LOG" 2>/dev/null ;;
    *) journalctl --user -u c0mpute-worker --since "$1" --no-pager 2>/dev/null ;;
  esac
}
echo "node      $PEER"
"$BIN" node status 2>/dev/null | grep '^linked to account' || { echo "NOT linked"; ok=0; }
[ "$MAC_HOST" = 1 ] || echo "services  ${SERVICES:-none}"
[ "$MAC_HOST" = 1 ] || [ -z "$DISK_GIB" ] || echo "disk      sharing at most ${DISK_GIB} GiB with the network (change it: c0mpute disk share <size>)"
if [ "$RADIO" = ok ]; then
  if [ -f "${XDG_STATE_HOME:-$HOME_DIR/.local/state}/nixamp/session.json" ]; then echo "nixamp    installed and signed in"
  else echo "nixamp    installed; sign in once to start it: nixamp login --device"; fi
fi
if [ "$CONTAINERS" = 1 ]; then
  "$BIN" apps guard status 2>&1 | grep -c '^ok' >/dev/null && echo "guard     trusted by the worker" || { echo "guard     NOT trusted (sudo journalctl -u c0mpute-apps-guard)"; ok=0; }
fi
if [ "$RENT" = 1 ]; then
  hosting=0
  for _ in $(seq 1 24); do
    if logs "-3min" | grep -c "rent: hosting" >/dev/null; then hosting=1; break; fi
    if logs "-3min" | grep -c "rent: not hosting yet" >/dev/null; then break; fi
    sleep 5
  done
  if [ "$hosting" = 1 ]; then echo "rentals   hosting ($KINDS, up to $MAXR at once)${DESKTOPS:+; VM desktops ($DESKTOPS) are offered once their images are pulled, which can take a while}"
  else echo "rentals   NOT hosting yet: $(logs "-3min" | grep -o 'rent: not hosting yet.*' | tail -1 | cut -c1-200)"; ok=0; fi
  # The site decides who may rent: its own nodes, and nodes linked to one of its own accounts.
  # A refusal shows in the worker log within a poll or two; say it plainly instead of "hosting".
  # The worker polls as soon as it is up, so a few seconds is enough (C0MPUTE_OPERATOR_SETTLE overrides).
  sleep "${C0MPUTE_OPERATOR_SETTLE:-8}"
  if [ "$OS" = Linux ] && logs "-1min" | grep -c "not a rental host" >/dev/null; then
    echo "rentals   set up here, but $SITE does not take rentals from this account's nodes yet:"
    echo "          desktops are sold on the site's own machines. Storage and hosting are on and earning."
    echo "          Nothing to undo: this node starts renting by itself if the site opens it up."
  fi
fi
if [ "$OS" = Darwin ]; then
  running=0
  for _ in $(seq 1 12); do
    if launchctl print "gui/$(id -u)/$AGENT" 2>/dev/null | grep -c 'state = running' >/dev/null; then running=1; break; fi
    sleep 5
  done
  if [ "$running" = 1 ]; then echo "worker    running under launchd"; else echo "worker    NOT running (tail -50 \"$WORKER_LOG\")"; ok=0; fi
  if [ "$MAC_HOST" = 1 ]; then
    st="$("$BIN" rent host status 2>&1 | tail -3)"; echo "rent-a-mac  $st"
    case "$st" in *"ready to lease"*) ;; *) echo "          a Mac is leased only once that says ready, and once ${SITE} has opened rent-a-mac"; ok=0 ;; esac
  else
    echo "storage   $(has storage "$SERVICES" && echo on || echo off), hosting $(has hosting "$SERVICES" && echo "on ($SHARE_TXT)" || echo off)"
  fi
fi
echo "config    $CFG"
if [ "$ok" = 1 ]; then echo; echo "done: this node is set up${NAME:+ as $NAME}. Watch it on $SITE/dashboard/nodes"
else echo; echo "set up with warnings: see the lines marked NOT above"; exit 2; fi
