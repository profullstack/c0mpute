#!/usr/bin/env bash
# c0mpute node operator setup. Served at https://c0mpute.com/operator.sh.
#
# One command turns a Linux machine into a c0mpute node that stores, hosts and
# rents out desktops. It asks for your sudo password once, at the start, and
# then runs to the end without another question:
#
#   curl -fsSL https://c0mpute.com/operator.sh | bash -s -- --enroll c0e_...
#
# Get the enrollment token on a machine where you are signed in:
#   c0mpute fleet token create --name <machine> --expires 30m --max-uses 1
#
# What it does, in order (every step is safe to run again):
#   1. sudo once; Docker if it is missing; your user into the docker group
#   2. c0mpute itself (https://c0mpute.com/install.sh), linked to your account
#   3. roles storage + hosting + rent in the node's config.toml
#   4. the root egress guard, which keeps rented boxes off your LAN, off this
#      machine and off cloud metadata addresses, plus a unit that keeps the
#      guard's binary in step with c0mpute upgrades
#   5. the worker as a service that survives reboots, restarted so it rents
#   6. optional: Tailscale, the W3BS fleet agent, an SSH key to authorize
#   7. checks that the node is linked, guarded and hosting, and says so
#
# Flags:
#   --enroll <c0e_...>        link this node to your account (needed unless it is linked)
#   --name <name>             the node's public name, e.g. work.losgatos.example.com
#   --kinds <a,b>             what to rent out: desktop (default), shell, browser, w3bs.
#                             shell needs a public address and open ports 28000-28199
#   --rate <usd>              your price for a desktop per hour (default: the site's rate)
#   --max-rentals <n>         rentals at once (default: by RAM, 1 to 4)
#   --hosting-gib <n>         disk offered for site hosting (default: a quarter of the
#                             free space, at most 100)
#   --no-rent                 storage and hosting only: no rentals, no guard
#   --no-guard-sync           do not keep the guard's binary in step automatically; you
#                             then re-run this script after every c0mpute upgrade
#   --tailscale-authkey <k>   join your tailnet (installs Tailscale if missing)
#   --w3bs-token <fj_...>     join your fleet on w3bs.org/fleet under --name
#   --authorize-key "<key>"   add this public SSH key to your authorized_keys
#
# A rented desktop is a container on this machine. The guard blocks it from
# your LAN and from this host, but its internet traffic leaves from this
# machine's connection. Only run this where that is acceptable.
set -euo pipefail

ENROLL="${C0MPUTE_ENROLL:-}"; NAME="${C0MPUTE_NAME:-}"; KINDS="desktop"; RATE=""; MAXR=""; HOSTING_GIB=""
RENT=1; GUARD_SYNC=1; TS_KEY=""; W3BS_TOKEN=""; AUTH_KEY=""
SITE="${C0MPUTE_URL:-https://c0mpute.com}"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }
need() { [ $# -ge 2 ] || die "$1 needs a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --enroll) need "$@"; ENROLL="$2"; shift 2 ;;
    --name) need "$@"; NAME="$2"; shift 2 ;;
    --kinds) need "$@"; KINDS="$2"; shift 2 ;;
    --rate) need "$@"; RATE="$2"; shift 2 ;;
    --max-rentals) need "$@"; MAXR="$2"; shift 2 ;;
    --hosting-gib) need "$@"; HOSTING_GIB="$2"; shift 2 ;;
    --no-rent) RENT=0; shift ;;
    --no-guard-sync) GUARD_SYNC=0; shift ;;
    --tailscale-authkey) need "$@"; TS_KEY="$2"; shift 2 ;;
    --w3bs-token) need "$@"; W3BS_TOKEN="$2"; shift 2 ;;
    --authorize-key) need "$@"; AUTH_KEY="$2"; shift 2 ;;
    --yes|-y) shift ;;
    -h|--help) sed -n '2,44p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

[ "$(uname -s)" = Linux ] || die "this script sets up Linux nodes; on a Mac see ${SITE}/rent/mac#host"
[ "$(id -u)" != 0 ] || die "run this as the user the node should run as, not as root (it uses sudo where it must)"
command -v curl >/dev/null || die "curl is needed"
command -v python3 >/dev/null || die "python3 is needed (sudo apt-get install -y python3)"
command -v systemctl >/dev/null || die "systemd is needed"
case "$KINDS" in *[!a-z0-9,]*|"") die "--kinds: a comma list of desktop, shell, browser, w3bs" ;; esac
for v in "$RATE" "$MAXR" "$HOSTING_GIB"; do case "$v" in *[!0-9.]*) die "numbers only for --rate, --max-rentals and --hosting-gib" ;; esac; done

ME="$(id -un)"; HOME_DIR="$HOME"
BIN="$HOME_DIR/.c0mpute/bin/c0mpute"
CFG="${C0MPUTE_CONFIG:-${XDG_CONFIG_HOME:-$HOME_DIR/.config}/c0mpute/config.toml}"
GUARD_DIR=/usr/local/libexec/c0mpute-guard
export PATH="$HOME_DIR/.c0mpute/bin:$HOME_DIR/.local/bin:$PATH"

RAM_GB=$(awk '/MemTotal/ {printf "%d", $2/1048576}' /proc/meminfo)
FREE_GIB=$(df -BG --output=avail "$HOME_DIR" | tail -1 | tr -dc '0-9')
[ -n "$MAXR" ] || { MAXR=$(( (RAM_GB - 8) / 8 )); [ "$MAXR" -ge 1 ] || MAXR=1; [ "$MAXR" -le 4 ] || MAXR=4; }
[ -n "$HOSTING_GIB" ] || { HOSTING_GIB=$(( FREE_GIB / 4 )); [ "$HOSTING_GIB" -le 100 ] || HOSTING_GIB=100; }

cat <<EOF
c0mpute node operator setup on $(hostname) as $ME
  RAM ${RAM_GB} GB, ${FREE_GIB} GiB free in $HOME_DIR
  roles     storage, hosting (${HOSTING_GIB} GiB)$([ "$RENT" = 1 ] && echo ", rent ($KINDS, up to $MAXR at once${RATE:+, \$$RATE/hour for a desktop})")
  account   $([ -n "$ENROLL" ] && echo "link with the enrollment token" || echo "keep the existing link")
  name      ${NAME:-unchanged}
  extras    $([ -n "$TS_KEY" ] && printf 'tailscale ')$([ -n "$W3BS_TOKEN" ] && printf 'w3bs-fleet ')$([ -n "$AUTH_KEY" ] && printf 'ssh-key ')
EOF
[ "$RENT" = 0 ] || echo "  note      renters' internet traffic will leave from this machine's connection"

# ---------------------------------------------------------------- 1. sudo, once
say "sudo (asked once)"
sudo -v </dev/tty 2>/dev/null || sudo -v || die "sudo is needed"
( while kill -0 $$ 2>/dev/null; do sudo -n true 2>/dev/null || exit; sleep 50; done ) &
KEEP=$!; trap 'kill $KEEP 2>/dev/null || true' EXIT

if [ "$RENT" = 1 ]; then
  if ! command -v docker >/dev/null; then
    say "installing Docker"
    if command -v apt-get >/dev/null; then sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io
    elif command -v dnf >/dev/null; then sudo dnf install -y -q docker
    else die "install Docker first (https://docs.docker.com/engine/install/)"; fi
  fi
  sudo systemctl enable --now docker >/dev/null 2>&1 || true
  id -nG "$ME" | tr ' ' '\n' | grep -qx docker || { sudo usermod -aG docker "$ME"; echo "added $ME to the docker group"; }
fi

# ---------------------------------------------------------------- 2. c0mpute, linked
say "c0mpute"
inst=(--no-tui --no-devvm)
[ -z "$ENROLL" ] || inst+=(--enroll "$ENROLL")
[ -z "$NAME" ] || inst+=(--name "$NAME")
# Downloaded first, then run with no stdin, so the installer cannot stop to ask a question.
INSTALLER="$(mktemp)"; curl -fsSL "$SITE/install.sh" -o "$INSTALLER"
sh "$INSTALLER" "${inst[@]}" </dev/null; rm -f "$INSTALLER"
[ -x "$BIN" ] || die "c0mpute did not install to $BIN"
"$BIN" --version | tail -1
linked() { "$BIN" node status 2>/dev/null | grep -q '^linked to account'; }
if ! linked && [ -n "$ENROLL" ]; then C0MPUTE_ENROLL="$ENROLL" "$BIN" node link ${NAME:+--label "$NAME"} 2>&1 | tail -2 || true; fi
linked || die "this node is not linked to an account: pass --enroll <c0e_...> (c0mpute fleet token create ...)"
PEER="$("$BIN" node status 2>/dev/null | awk '/^node /{print $2; exit}')"

# ---------------------------------------------------------------- 3. roles and config
say "roles"
mkdir -p "$(dirname "$CFG")"; touch "$CFG"; cp -p "$CFG" "$CFG.bak-operator-$(date -u +%Y%m%dT%H%M%SZ)"
CFG="$CFG" RENT="$RENT" KINDS="$KINDS" RATE="$RATE" MAXR="$MAXR" HOSTING_GIB="$HOSTING_GIB" HOME_DIR="$HOME_DIR" SITE="$SITE" python3 - <<'PY'
import os, re
p = os.environ["CFG"]; s = open(p).read()
rent = os.environ["RENT"] == "1"
want = ["storage", "hosting"] + (["rent"] if rent else [])
m = re.search(r"^roles\s*=\s*\[(.*?)\]", s, re.S | re.M)
if m:
    have = re.findall(r'"([^"]+)"', m.group(1))
    roles = have + [r for r in want if r not in have]
    s = s[:m.start()] + "roles = [" + ", ".join('"%s"' % r for r in roles) + "]" + s[m.end():]
else:
    s = "roles = [" + ", ".join('"%s"' % r for r in want) + "]\n" + s
def has(table): return re.search(r"^\[%s\]\s*$" % re.escape(table), s, re.M) is not None
def set_in(table, key, value):
    """Set key = value inside [table] (the table exists)."""
    global s
    t = re.search(r"^\[%s\]\s*$" % re.escape(table), s, re.M)
    end = re.search(r"^\[", s[t.end():], re.M)
    stop = t.end() + end.start() if end else len(s)
    body = s[t.end():stop]
    line = "%s = %s" % (key, value)
    if re.search(r"^%s\s*=.*$" % re.escape(key), body, re.M):
        body = re.sub(r"^%s\s*=.*$" % re.escape(key), line, body, count=1, flags=re.M)
    else:
        body = "\n" + line + body
    s = s[:t.end()] + body + s[stop:]
if not s.endswith("\n"): s += "\n"
if "update_auto" not in s:
    s = re.sub(r"^(roles = \[.*\])$", r'\1\nupdate_channel = "stable"\nupdate_auto = true\nupdate_interval_secs = 60', s, count=1, flags=re.M)
if not has("storage"):
    s += '\n[storage]\nenabled = true\nroot = "%s/.local/share/c0mpute"\nprice_usd_per_gib_month = 0.004\n' % os.environ["HOME_DIR"]
if not has("hosting"):
    s += '\n[hosting]\nenabled = true\nmax_bytes = %d\nprice_usd_per_gib_month = 0.004\n' % (int(float(os.environ["HOSTING_GIB"])) * 1024 ** 3)
if rent:
    kinds = "[" + ", ".join('"%s"' % k for k in os.environ["KINDS"].split(",") if k) + "]"
    if not has("rent"):
        s += "\n[rent]\n"
    set_in("rent", "max_rentals", str(int(float(os.environ["MAXR"]))))
    set_in("rent", "kinds", kinds)
    if os.environ["RATE"]:
        set_in("rent", "desktop_usd_per_hour", os.environ["RATE"])
if not s.endswith("\n"): s += "\n"
open(p, "w").write(s)
try:
    import tomllib
    d = tomllib.load(open(p, "rb"))
    print("config ok: roles", d.get("roles"), "| rent", d.get("rent", {}))
except ModuleNotFoundError:
    print("config written (this Python cannot check TOML; `c0mpute rent host status` will)")
PY

# ---------------------------------------------------------------- 4. the egress guard
if [ "$RENT" = 1 ]; then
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

# ---------------------------------------------------------------- 5. the worker service
say "worker"
sudo loginctl enable-linger "$ME" >/dev/null 2>&1 || true
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if systemctl cat c0mpute-worker.service >/dev/null 2>&1; then
  # A system unit: it gets the docker group at start.
  sudo systemctl restart c0mpute-worker.service; UNIT_SCOPE=system
else
  systemctl --user cat c0mpute-worker.service >/dev/null 2>&1 || "$BIN" worker install --no-start 2>&1 | tail -1
  # A user unit keeps the groups its user manager started with, so a docker group that is
  # new in this run is not in it yet: run the worker through `sg docker` until the next login.
  if [ "$RENT" = 1 ] && ! systemctl --user show-environment >/dev/null 2>&1; then die "no user systemd session (log in once as $ME, then run this again)"; fi
  if [ "$RENT" = 1 ] && ! id -nG | tr ' ' '\n' | grep -qx docker; then
    mkdir -p "$HOME_DIR/.config/systemd/user/c0mpute-worker.service.d"
    printf '[Service]\nExecStart=\nExecStart=/usr/bin/sg docker -c "%s worker start"\n' "$BIN" > "$HOME_DIR/.config/systemd/user/c0mpute-worker.service.d/docker-group.conf"
    systemctl --user daemon-reload
  fi
  systemctl --user enable c0mpute-worker.service >/dev/null 2>&1 || true
  systemctl --user restart c0mpute-worker.service; UNIT_SCOPE=user
fi

# ---------------------------------------------------------------- 6. extras
if [ -n "$TS_KEY" ]; then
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

# ---------------------------------------------------------------- 7. checks
say "checks"
ok=1
logs() { if [ "$UNIT_SCOPE" = system ]; then sudo journalctl -u c0mpute-worker --since "$1" --no-pager 2>/dev/null; else journalctl --user -u c0mpute-worker --since "$1" --no-pager 2>/dev/null; fi; }
echo "node      $PEER"
"$BIN" node status 2>/dev/null | grep '^linked to account' || { echo "NOT linked"; ok=0; }
if [ "$RENT" = 1 ]; then
  "$BIN" apps guard status 2>&1 | grep -q '^ok' && echo "guard     trusted by the worker" || { echo "guard     NOT trusted (sudo journalctl -u c0mpute-apps-guard)"; ok=0; }
  hosting=0
  for _ in $(seq 1 24); do
    if logs "-3min" | grep -q "rent: hosting"; then hosting=1; break; fi
    if logs "-3min" | grep -q "rent: not hosting yet"; then break; fi
    sleep 5
  done
  if [ "$hosting" = 1 ]; then echo "rentals   hosting ($KINDS, up to $MAXR at once)"
  else echo "rentals   NOT hosting yet: $(logs "-3min" | grep -o 'rent: not hosting yet.*' | tail -1 | cut -c1-200)"; ok=0; fi
  echo "          the site takes a newly linked node of one of its own accounts within about 5 minutes"
fi
echo "config    $CFG"
if [ "$ok" = 1 ]; then echo; echo "done: this node is set up${NAME:+ as $NAME}. Watch it on $SITE/dashboard/nodes"
else echo; echo "set up with warnings: see the lines marked NOT above"; exit 2; fi
