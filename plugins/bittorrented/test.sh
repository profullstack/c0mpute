#!/usr/bin/env bash
# Tests for the `bittorrented` manager (plugins/bittorrented/install.sh) and for
# the "already installed" guard in plugins/torlink/install.sh.
#
#   bash plugins/bittorrented/test.sh
#
# Nothing here can reach a real daemon. The code under test runs with a scratch
# $HOME and a PATH that holds only two things: fakes of systemctl, journalctl,
# ss, ps, curl and crontab that keep their state in a scratch directory, and
# links to the coreutils it needs. The real systemctl, crontab, sudo, pkill and
# the network are not on that PATH at all. The only processes ever signalled
# are `sleep` children this script starts itself to play a stray torlink.
#
# BT_TEST_VERBOSE=1 prints what every manager call wrote, and the watchdog, unit
# and drop-in files it generates.
#
# shellcheck disable=SC2016,SC2086 # the bash -c bodies are single-quoted on purpose; EXTRA_ENV is a word list
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
ROOT=$(mktemp -d "${TMPDIR:-/tmp}/bt-plugin-test.XXXXXX")
BIN="$ROOT/bin"
FAKE="$ROOT/fake"
# "torlink" in the home path on purpose: the installer must be started in a way
# that keeps directory names out of its command line (see run_upstream_installer).
HOME_DIR="$ROOT/home-of-torlink-user"
MGR_DIR="$ROOT/under-test"
MGR="$MGR_DIR/bittorrented"
PASS=0
FAIL=0
DUMMIES=()
REAL_SLEEP=$(command -v sleep)
REAL_PYTHON=$(command -v python3 || true)

cleanup() {
  local p
  for p in "${DUMMIES[@]+"${DUMMIES[@]}"}"; do kill "$p" 2>/dev/null || true; done
  rm -rf "$ROOT"
}
trap cleanup EXIT

ok() {
  PASS=$((PASS + 1))
  printf '  ok    %s\n' "$1"
}
bad() {
  FAIL=$((FAIL + 1))
  printf '  FAIL  %s\n' "$1"
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" | sed 's/^/        | /' | head -n 25; fi
}
check() { # <description> <command...>
  local d=$1
  shift
  if "$@"; then ok "$d"; else bad "$d" "${OUT:-}"; fi
}
has() { case "$OUT" in *"$1"*) return 0 ;; esac; return 1; }
hasnt() { ! has "$1"; }
rc_is() { [ "$RC" = "$1" ]; }
file_has() { grep -qF -- "$2" "$1" 2>/dev/null; }
file_hasnt() { ! file_has "$1" "$2"; }

# ---- the sealed PATH ---------------------------------------------------------

mkdir -p "$BIN" "$FAKE" "$MGR_DIR" "$ROOT/tmp" "$ROOT/run"
for tool in bash sh cat cp mv rm ln mkdir rmdir chmod date du df stat sort comm tr cut head tail \
  base64 basename dirname realpath readlink mktemp id uname touch env grep sed hostname wc ls; do
  real=$(command -v "$tool" || true)
  if [ -n "$real" ]; then ln -s "$real" "$BIN/$tool"; fi
done
# Fakes and wrappers replace the links of the same name.
rm -f "$BIN/cp" "$BIN/df" "$BIN/stat"

cat >"$FAKE/lib.sh" <<'LIB'
# State shared by the fakes. A unit is "running" when its state file says
# active; it then listens on the --port of its unit file and accepts the token
# that file held when it was last started, like a real restart picking up
# Environment=.
UNITS="$HOME/.config/systemd/user"
unit_state() {
  if [ -f "$UNITS/$1" ]; then cat "$BT_FAKE/unit/$1/state" 2>/dev/null || echo inactive; else echo inactive; fi
}
unit_port() {
  sed -n 's/^ExecStart=.*--port[ =]*"\{0,1\}\([0-9][0-9]*\).*/\1/p' "$UNITS/$1" 2>/dev/null | head -n 1
}
unit_file_token() { # <unit> <API|FILES>
  sed -n "s/^Environment=\"TORLINK_$2_TOKEN=\\([^\"]*\\)\"/\\1/p" "$UNITS/$1" 2>/dev/null | head -n 1
}
alive_squatter() { # <port> -> pid when a stray process holds it
  local pid
  [ -f "$BT_FAKE/squatter/$1" ] || return 1
  pid=$(cat "$BT_FAKE/squatter/$1")
  kill -0 "$pid" 2>/dev/null || return 1
  echo "$pid"
}
# <port> -> "<pid> <kind> <role> <accepted token>", kind squatter|foreign|unit
listener_of() {
  local pid u role
  if pid=$(alive_squatter "$1"); then
    echo "$pid squatter $(cat "$BT_FAKE/squatter/$1.role") $(cat "$BT_FAKE/squatter/$1.token")"
    return 0
  fi
  if [ -f "$BT_FAKE/foreign/$1" ]; then
    echo "$(cat "$BT_FAKE/foreign/$1") foreign none none"
    return 0
  fi
  for u in torlink-serve.service torlink-files.service; do
    if [ "$(unit_state "$u")" = active ] && [ "$(unit_port "$u")" = "$1" ]; then
      role=serve
      [ "$u" = torlink-serve.service ] || role=files
      echo "$(cat "$BT_FAKE/unit/$u/mainpid") unit $role $(cat "$BT_FAKE/unit/$u/live_token")"
      return 0
    fi
  done
  return 1
}
start_unit() {
  local port n kind=API
  [ -f "$UNITS/$1" ] || { echo "Failed to start $1: Unit $1 not found." >&2; return 5; }
  mkdir -p "$BT_FAKE/unit/$1"
  port=$(unit_port "$1")
  if alive_squatter "$port" >/dev/null || [ -f "$BT_FAKE/foreign/$port" ]; then
    # EADDRINUSE: the unit crash-loops and never gets the port.
    echo activating >"$BT_FAKE/unit/$1/state"
    echo 0 >"$BT_FAKE/unit/$1/mainpid"
    return 0
  fi
  n=$(($(cat "$BT_FAKE/next_pid" 2>/dev/null || echo 5000000) + 1))
  echo "$n" >"$BT_FAKE/next_pid"
  [ "$1" = torlink-serve.service ] || kind=FILES
  echo active >"$BT_FAKE/unit/$1/state"
  echo "$n" >"$BT_FAKE/unit/$1/mainpid"
  unit_file_token "$1" "$kind" >"$BT_FAKE/unit/$1/live_token"
}
stop_unit() {
  mkdir -p "$BT_FAKE/unit/$1"
  echo inactive >"$BT_FAKE/unit/$1/state"
  echo 0 >"$BT_FAKE/unit/$1/mainpid"
}
LIB

cat >"$BIN/systemctl" <<'F'
#!/usr/bin/env bash
. "$BT_FAKE/lib.sh"
echo "$*" >>"$BT_FAKE/systemctl.log"
if [ "${1:-}" = list-units ]; then
  # Read-only, and the one call allowed outside --user: the system's units.
  cat "$BT_FAKE/list_units_system" 2>/dev/null
  exit 0
fi
if [ "${1:-}" != --user ]; then
  echo "fake systemctl: the manager must only ever use --user, got: $*" >&2
  echo "NOT-USER $*" >>"$BT_FAKE/violations"
  exit 97
fi
shift
verb=${1:-}
shift || true
case "$verb" in
  show)
    # show -p <prop> --value <unit>
    prop=$2
    unit=$4
    case "$prop" in
      MainPID)
        if [ "$(unit_state "$unit")" = active ]; then cat "$BT_FAKE/unit/$unit/mainpid"; else echo 0; fi
        ;;
      MemoryMax)
        v=$(sed -n 's/^MemoryMax=//p' "$UNITS/$unit.d/"*.conf 2>/dev/null | tail -n 1)
        echo "${v:-infinity}"
        ;;
    esac
    ;;
  is-active)
    st=$(unit_state "$1")
    echo "$st"
    [ "$st" = active ]
    ;;
  stop) for u in "$@"; do stop_unit "$u"; done ;;
  start | restart)
    rc=0
    for u in "$@"; do start_unit "$u" || rc=$?; done
    exit "$rc"
    ;;
  enable | disable)
    now=0
    units=()
    for a in "$@"; do
      if [ "$a" = --now ]; then now=1; else units+=("$a"); fi
    done
    if [ "$now" = 1 ]; then
      for u in "${units[@]}"; do
        if [ "$verb" = enable ]; then start_unit "$u"; else stop_unit "$u"; fi
      done
    fi
    ;;
  daemon-reload | reset-failed) ;;
  list-units) cat "$BT_FAKE/list_units_user" 2>/dev/null ;;
  *)
    echo "fake systemctl: unsupported: $verb $*" >&2
    exit 98
    ;;
esac
F

cat >"$BIN/journalctl" <<'F'
#!/usr/bin/env bash
echo "$*" >>"$BT_FAKE/journalctl.log"
echo "fake journal line"
F

cat >"$BIN/ss" <<'F'
#!/usr/bin/env bash
. "$BT_FAKE/lib.sh"
flags=${2:-}
last=${!#}
port=${last##*:}
l=$(listener_of "$port") || exit 0
set -- $l
line="LISTEN 0 511 0.0.0.0:$port 0.0.0.0:*"
case "$flags" in
  *p*) [ "$1" = nopid ] || line="$line users:((\"node\",pid=$1,fd=21))" ;;
esac
echo "$line"
F

cat >"$BIN/ps" <<'F'
#!/usr/bin/env bash
# ps -o args= -p <pid>, ps -o ppid= -p <pid>, ps -eo pid=,ppid=,args=
case "$*" in
  "-eo pid=,ppid=,args=")
    cat "$BT_FAKE/ps_all" 2>/dev/null
    exit 0
    ;;
  "-o ppid= -p "*) exit 1 ;;
esac
pid=${!#}
[ -f "$BT_FAKE/args/$pid" ] || exit 1
cat "$BT_FAKE/args/$pid"
F

cat >"$BIN/crontab" <<'F'
#!/usr/bin/env bash
echo "$*" >>"$BT_FAKE/crontab.log"
case "${1:-}" in
  -l)
    [ -f "$BT_FAKE/crontab" ] || { echo "no crontab for user" >&2; exit 1; }
    cat "$BT_FAKE/crontab"
    ;;
  -) cat >"$BT_FAKE/crontab" ;;
  *)
    echo "fake crontab: unsupported: $*" >&2
    exit 98
    ;;
esac
F

cat >"$BIN/curl" <<'F'
#!/usr/bin/env bash
. "$BT_FAKE/lib.sh"
cfg=0 out="" wfmt="" url="" method=GET auth="" data=""
while [ $# -gt 0 ]; do
  case "$1" in
    -K) [ "$2" = - ] && cfg=1; shift ;;
    -o) out=$2; shift ;;
    -w) wfmt=$2; shift ;;
    -m | --proto | --proto-redir) shift ;;
    -*) ;;
    *) url=$1 ;;
  esac
  shift
done
unq() { # the value of a curl config line: strip the quotes, undo \" and \\
  local v=${1#*= \"}
  v=${v%\"}
  v=${v//\\\"/\"}
  v=${v//\\\\/\\}
  printf '%s' "$v"
}
if [ "$cfg" = 1 ]; then
  while IFS= read -r line; do
    case "$line" in
      "url = "*) url=$(unq "$line") ;;
      "request = "*) method=$(unq "$line") ;;
      'header = "Authorization: Bearer '*) auth=$(unq "$line"); auth=${auth#Authorization: Bearer } ;;
      "data = "*) data=$(unq "$line") ;;
    esac
  done
fi
echo "$method $url${out:+ -> file}" >>"$BT_FAKE/curl.log"
reply() { # <code> <body>
  printf '%s' "$2"
  case "$wfmt" in *http_code*) printf '\n%s' "$1" ;; esac
  exit 0
}
refused() {
  case "$wfmt" in *http_code*) printf '\n000' ;; esac
  exit 7
}
case "$url" in
  http://127.0.0.1:*)
    rest=${url#http://127.0.0.1:}
    port=${rest%%/*}
    path=/${rest#*/}
    l=$(listener_of "$port") || refused
    set -- $l
    kind=$2 role=$3 token=$4
    [ "$kind" != foreign ] || reply 404 'not torlink'
    if [ "$role" = files ]; then
      [ "$auth" = "$token" ] || reply 401 '{"error":"unauthorized"}'
      reply 200 '[]'
    fi
    [ "$path" != /health ] || reply 200 '{"ok":true,"version":"1.5.1"}'
    [ "$auth" = "$token" ] || reply 401 '{"error":"unauthorized"}'
    case "$method $path" in
      "GET /status") reply 200 "$(cat "$BT_FAKE/status.json")" ;;
      "POST /add")
        echo "$data" >>"$BT_FAKE/add.log"
        reply 200 '{"ok":true,"outcome":"added"}'
        ;;
      "POST /control")
        echo "$data" >>"$BT_FAKE/control.log"
        id=$(printf '%s' "$data" | sed -n 's/.*"id":"\([0-9a-f]*\)".*/\1/p')
        if grep -q "\"id\":\"$id\"" "$BT_FAKE/status.json"; then
          reply 200 "{\"ok\":true,\"id\":\"$id\",\"action\":\"remove\"}"
        fi
        reply 404 '{"error":"no such torrent"}'
        ;;
    esac
    reply 404 '{"error":"not found"}'
    ;;
  https://my.ip.pit.world/*) reply 200 '{"ipv4":"203.0.113.7","ipv6":null}' ;;
  https://*)
    [ -n "$out" ] || { echo "fake curl: no route for $url" >&2; exit 22; }
    # A stand-in for BitTorrented's installer. It records how it was started,
    # including the command line of a stage of its own pipeline: the real one
    # kills every process matching torli?nk except its ancestors, and that
    # sibling stage is what it used to kill.
    cat >"$out" <<'INSTALLER'
#!/usr/bin/env bash
printf '%s\n' "$0" >"$BT_FAKE/installer.argv0"
pwd >"$BT_FAKE/installer.cwd"
echo ran >>"$BT_FAKE/installer.runs"
echo x | { read -r _; tr '\0' ' ' <"/proc/$BASHPID/cmdline" >"$BT_FAKE/installer.stage"; }
echo "fake installer finished"
INSTALLER
    exit 0
    ;;
esac
echo "fake curl: no route for $url" >&2
exit 22
F

REAL_CP=$(command -v cp)
REAL_DF=$(command -v df)
REAL_STAT=$(command -v stat)
cat >"$BIN/cp" <<F
#!/usr/bin/env bash
# The real cp, except that a file named in \$BT_FAKE/cp_truncate arrives empty:
# a copy that does not match its source.
"$REAL_CP" "\$@"
rc=\$?
if [ -f "\$BT_FAKE/cp_truncate" ]; then
  victim=\$(cat "\$BT_FAKE/cp_truncate")
  dst=\${!#}
  if [ -f "\$dst/\$victim" ]; then
    : >"\$dst/\$victim"
  elif [ -f "\$dst" ] && [ "\${dst##*/}" = "\${victim##*/}" ]; then
    : >"\$dst"
  fi
fi
exit \$rc
F
cat >"$BIN/df" <<F
#!/usr/bin/env bash
# The real df, unless the test pins the free space.
case " \$* " in
  *" --output=avail "*)
    if [ -f "\$BT_FAKE/df_avail_kb" ]; then
      echo Avail
      cat "\$BT_FAKE/df_avail_kb"
      exit 0
    fi
    ;;
esac
exec "$REAL_DF" "\$@"
F
cat >"$BIN/stat" <<F
#!/usr/bin/env bash
# The real stat, unless the test declares a mount point for "stat -c %m -- <path>".
if [ "\${1:-}" = -c ] && [ "\${2:-}" = %m ] && [ -f "\$BT_FAKE/mounts" ]; then
  p=\${!#}
  while IFS= read -r mp; do
    case "\$p" in "\$mp" | "\$mp"/*) echo "\$mp"; exit 0 ;; esac
  done <"\$BT_FAKE/mounts"
fi
exec "$REAL_STAT" "\$@"
F
cat >"$BIN/sleep" <<F
#!/usr/bin/env bash
exec "$REAL_SLEEP" 0.03
F
chmod +x "$BIN/systemctl" "$BIN/journalctl" "$BIN/ss" "$BIN/ps" "$BIN/crontab" "$BIN/curl" \
  "$BIN/cp" "$BIN/df" "$BIN/stat" "$BIN/sleep"

# ---- running the code under test ---------------------------------------------

run_in_box() { # <command...>: sets OUT (stdout and stderr) and RC
  OUT=$(env -i HOME="$HOME_DIR" PATH="$BIN" BT_FAKE="$FAKE" TMPDIR="$ROOT/tmp" \
    XDG_RUNTIME_DIR="$ROOT/run" TERM=dumb ${EXTRA_ENV:-} "$@" 2>&1)
  RC=$?
}
bt() {
  run_in_box "$BIN/bash" "$MGR" "$@"
  if [ "${BT_TEST_VERBOSE:-0}" = 1 ]; then
    printf '    $ bittorrented %s  (exit %s)\n' "$*" "$RC"
    printf '%s\n' "$OUT" | sed 's/^/      /'
  fi
}
bt_out() { # stdout only, for the commands whose stdout is data
  env -i HOME="$HOME_DIR" PATH="$BIN" BT_FAKE="$FAKE" TMPDIR="$ROOT/tmp" \
    XDG_RUNTIME_DIR="$ROOT/run" TERM=dumb "$BIN/bash" "$MGR" "$@" 2>/dev/null
}

show_file() {
  [ "${BT_TEST_VERBOSE:-0}" = 1 ] || return 0
  printf '    --- %s\n' "${1#"$ROOT"/}"
  sed 's/^/      /' "$1"
}

TOK=AbCdEfGhIjKlMnOpQrStUvWxYz012345
TOK2=zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz
UNITS="$HOME_DIR/.config/systemd/user"
WD="$HOME_DIR/.torlnk-watchdog.sh"
DATA="$HOME_DIR/Downloads/done"
TORLNK="$HOME_DIR/.local/share/mise/installs/node/24/bin/torlnk"
HASH1=1111111111111111111111111111111111111111
HASH2=2222222222222222222222222222222222222222

write_unit() { # <serve|files> <port> <token>
  local cmd
  if [ "$1" = serve ]; then
    cmd="$TORLNK serve --host 0.0.0.0 --port $2 --to \"$DATA\" --seed-time 2h "
  else
    cmd="$TORLNK files --host 0.0.0.0 --port $2 --dir \"$DATA\""
  fi
  # The unit as BitTorrented's installer writes it (provision.ts), comments included.
  cat >"$UNITS/torlink-$1.service" <<UNIT
[Unit]
Description=torlink $1 (media-streamer)
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
Environment="PATH=$HOME_DIR/.local/share/mise/installs/node/24/bin:/usr/local/bin:/usr/bin:/bin"
Environment="TORLINK_API_TOKEN=$3"
Environment="TORLINK_FILES_TOKEN=$3"
Environment="TORLINK_MAX_DOWNLOADS=2"
# The token comes from the environment above, NOT argv. torlink reads
# U.token ?? process.env.TORLINK_API_TOKEN, and refuses to bind without one.
ExecStart=$cmd
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
UNIT
}

write_watchdog() { # <serve port> <files port> <token>
  cat >"$WD" <<WDEOF
#!/usr/bin/env bash
# Installed by media-streamer. Restarts torlink when its add-API stops answering.
export PATH="$HOME_DIR/.local/share/mise/installs/node/24/bin:/usr/local/bin:/usr/bin:/bin"
export XDG_RUNTIME_DIR="/run/user/\$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/\$(id -u)/bus"
curl -fsS -m 5 "http://127.0.0.1:$1/health" >/dev/null 2>&1 && exit 0
echo "\$(date -Is) /health did not answer on $1" >> "$HOME_DIR/.torlnk-watchdog.log"
systemctl --user reset-failed torlink-serve.service torlink-files.service >/dev/null 2>&1 || true
systemctl --user restart torlink-serve.service torlink-files.service >/dev/null 2>&1
for _ in 1 2 3 4 5 6; do
  curl -fsS -m 3 "http://127.0.0.1:$1/health" >/dev/null 2>&1 && exit 0
  sleep 2
done
export TORLINK_API_TOKEN="$3"
export TORLINK_FILES_TOKEN="$3"
export TORLINK_MAX_DOWNLOADS=2
"$TORLNK" serve --host 0.0.0.0 --port "$1" --to "$DATA" --seed-time 2h --daemon >/dev/null 2>&1 || true
"$TORLNK" files --host 0.0.0.0 --port "$2" --dir "$DATA" --daemon >/dev/null 2>&1 || true
WDEOF
  chmod +x "$WD"
}

empty_box() { # a machine with no torlink on it
  rm -rf "$HOME_DIR" "$FAKE/unit" "$FAKE/squatter" "$FAKE/foreign" "$FAKE/args" "$FAKE"/*.log \
    "$FAKE"/installer.* "$FAKE/crontab" "$FAKE/cp_truncate" "$FAKE/df_avail_kb" "$FAKE/mounts" \
    "$FAKE/violations" "$FAKE/status.json" "$FAKE/ps_all" "$FAKE/list_units_user" "$FAKE/list_units_system"
  mkdir -p "$HOME_DIR" "$FAKE/unit" "$FAKE/squatter" "$FAKE/foreign" "$FAKE/args"
  printf '%s\n' '0 3 * * * /usr/local/bin/backup-photos' >"$FAKE/crontab"
}

# torlink as the installer leaves it, on the given ports, both units running.
new_box() { # [serve port] [files port]
  local sp=${1:-9361} fp=${2:-9360}
  empty_box
  mkdir -p "$UNITS" "$DATA/Some Show/Season 1" "$(dirname "$TORLNK")" "$HOME_DIR/.config/torlink"
  printf '#!/bin/sh\n' >"$TORLNK"
  chmod +x "$TORLNK"
  write_unit serve "$sp" "$TOK"
  write_unit files "$fp" "$TOK"
  write_watchdog "$sp" "$fp" "$TOK"
  {
    echo "17 * * * * PATH=\"/usr/bin\" \"$TORLNK\" update >> \"$HOME_DIR/.torlnk-update.log\" 2>&1 # torlink-autoupdate-media-streamer"
    echo "*/5 * * * * \"$WD\" >/dev/null 2>&1 # torlink-watchdog-media-streamer"
  } >>"$FAKE/crontab"
  printf 'episode one\n' >"$DATA/Some Show/Season 1/e01.mkv"
  printf 'a larger file than the others\n' >"$DATA/ubuntu.iso"
  printf 'hidden\n' >"$DATA/.partial"
  cat >"$FAKE/status.json" <<JSON
{"downloads":[{"id":"$HASH1","name":"A \"quoted\" {name}, with [brackets]","status":"downloading","progress":0.42,"peers":7,"speed":1024}],"seeds":[{"id":"$HASH2","name":"ubuntu.iso","status":"seeding","peers":3,"uploaded":99},{"id":"3333333333333333333333333333333333333333","name":"third","status":"seeding","peers":0,"uploaded":0}]}
JSON
  env -i HOME="$HOME_DIR" PATH="$BIN" BT_FAKE="$FAKE" "$BIN/bash" -c \
    '. "$BT_FAKE/lib.sh"; start_unit torlink-serve.service; start_unit torlink-files.service'
}

# A stray process holding a port. It is a `sleep` started here and handed to
# init, so that once the manager kills it the PID is really gone.
add_squatter() { # <port> <role> <token> <args>
  local pid
  ("$REAL_SLEEP" 31337 >/dev/null 2>&1 &
    echo $! >"$FAKE/squatter.pid")
  pid=$(cat "$FAKE/squatter.pid")
  DUMMIES+=("$pid")
  echo "$pid" >"$FAKE/squatter/$1"
  echo "$2" >"$FAKE/squatter/$1.role"
  echo "$3" >"$FAKE/squatter/$1.token"
  echo "$4" >"$FAKE/args/$pid"
  SQUATTER=$pid
}
remove_units() { # the unit files are gone and nothing of theirs is running
  rm -f "$UNITS/torlink-serve.service" "$UNITS/torlink-files.service"
  rm -rf "$FAKE/unit/torlink-serve.service" "$FAKE/unit/torlink-files.service"
}
unit_blocked() { # the unit that lost the port is crash-looping
  echo activating >"$FAKE/unit/$1/state"
  echo 0 >"$FAKE/unit/$1/mainpid"
}
decode() { # a connect code -> its JSON
  local b=${1#btsb1_}
  b=$(printf '%s' "$b" | tr '_-' '/+')
  case $((${#b} % 4)) in 2) b+='==' ;; 3) b+='=' ;; esac
  printf '%s' "$b" | base64 -d
}

# ---- the plugin installer ----------------------------------------------------

echo "plugin installer (plugins/bittorrented/install.sh)"
empty_box
EXTRA_ENV="BITTORRENTED_BIN_DIR=$MGR_DIR" run_in_box "$BIN/sh" "$HERE/install.sh"
check "installs the command" test -x "$MGR"
check "the command parses" bash -n "$MGR"
check "says when the directory is not on PATH" has "is not on PATH"
check "touched no daemon" test ! -e "$FAKE/systemctl.log"
if command -v shellcheck >/dev/null 2>&1; then
  # Warnings and errors only: notes differ from one shellcheck release to the next.
  OUT=$(shellcheck -S warning -s bash "$MGR" 2>&1)
  check "shellcheck has no warnings for the embedded command" test -z "$OUT"
  OUT=$(shellcheck -S warning -s sh "$HERE/install.sh" "$REPO/plugins/torlink/install.sh" 2>&1)
  check "shellcheck has no warnings for either installer" test -z "$OUT"
else
  echo "  skip  shellcheck is not installed"
fi
run_in_box "$BIN/sh" "$HERE/install.sh"
check "default location is ~/.local/bin" test -x "$HOME_DIR/.local/bin/bittorrented"
printf '#!/bin/sh\necho someone elses program\n' >"$HOME_DIR/.local/bin/bittorrented"
run_in_box "$BIN/sh" "$HERE/install.sh"
check "a different program of the same name is kept as a copy" \
  bash -c "grep -q 'someone elses' '$HOME_DIR'/.local/bin/bittorrented.bak-*"
bt help
check "help lists every command" bash -c 'for c in status install code restart logs ls add rm rotate-token data-dir limit doctor uninstall; do case "$0" in *"  $c"*) ;; *) exit 1 ;; esac; done' "$OUT"
check "help says the code holds the token" has "holds the access token"

# ---- status ------------------------------------------------------------------

echo "status"
empty_box
bt status
check "not installed: exit 3" rc_is 3
check "not installed: says how to install" has "bittorrented install"

new_box 9361 9360
bt status
check "healthy box: exit 0" rc_is 0
check "ports come from the unit files" has ":9361 PID"
check "reports the version from /health" has "torlink 1.5.1"
check "counts torrents" has "1 downloading or queued, 2 seeding"
check "tokens agree" has "serve unit, files unit and watchdog agree"
check "never prints the token" hasnt "$TOK"
bt status --json
check "json: ok" has '"ok":true'
check "json: the discovered port" has '"serve":{"port":9361'
check "json: never prints the token" hasnt "$TOK"
if [ -n "$REAL_PYTHON" ]; then
  check "json: parses" bash -c 'printf "%s" "$0" | "$1" -c "import json,sys; json.load(sys.stdin)"' "$OUT" "$REAL_PYTHON"
fi

new_box 9361 9360
add_squatter 9361 serve "$TOK" "node $TORLNK serve --host 0.0.0.0 --port 9361 --to $DATA --daemon"
unit_blocked torlink-serve.service
bt status
check "squatter: exit 1" rc_is 1
check "squatter: names the PID that holds the port" has "PID $SQUATTER holds :9361 and is not torlink-serve.service"
bt status --json
check "squatter: json owner" has "\"listener_pid\":$SQUATTER,\"owner\":\"squatter\""
echo "node $TORLNK serve --port 9361 --token $TOK2 --daemon" >"$FAKE/args/$SQUATTER"
bt status
check "squatter started with --token on its command line: the value is masked" bash -c 'case "$0" in *"$1"*) exit 1 ;; esac; case "$0" in *"--token *** --daemon"*) ;; *) exit 1 ;; esac' "$OUT" "$TOK2"
bt doctor
check "the same in doctor" hasnt "$TOK2"
kill "$SQUATTER" 2>/dev/null

new_box 9361 9360
write_watchdog 9361 9360 "$TOK2"
bt status
check "token mismatch: exit 1" rc_is 1
check "token mismatch: says so" has "do not all match"
check "token mismatch: prints neither token" bash -c 'case "$0" in *"$1"* | *"$2"*) exit 1 ;; esac' "$OUT" "$TOK" "$TOK2"
bt status --json
check "token mismatch: json" has '"token":{"agree":false,"watchdog":"differs"}'

new_box 9361 9360
printf 'Creating config file /etc/foo with new version\nif then fi (\n' >>"$WD"
bt status
check "broken watchdog: exit 1 and says bash -n fails" bash -c '[ "$1" = 1 ] && case "$0" in *"fails bash -n"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"

new_box 9361 9360
remove_units
add_squatter 9361 serve "$TOK" "node $TORLNK serve --port 9361 --daemon"
bt status
check "units gone, watchdog and a bare daemon left: exit 1, ports read from the watchdog" bash -c '[ "$1" = 1 ] && case "$0" in *"units are missing"*) ;; *) exit 1 ;; esac && case "$0" in *":9361 PID $2, running outside systemd"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$SQUATTER"
bt status --json
check "units gone: json says unmanaged and where the ports came from" bash -c 'case "$0" in *"\"source\":\"watchdog\""*"\"owner\":\"unmanaged\""*) ;; *) exit 1 ;; esac' "$OUT"
kill "$SQUATTER" 2>/dev/null

new_box 9361 9360
echo failed >"$FAKE/unit/torlink-files.service/state"
bt status
check "file server unit failed: exit 1 and names it" bash -c '[ "$1" = 1 ] && case "$0" in *"torlink-files.service is failed"*"nothing answers on the file server port :9360"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"

new_box 9361 9360
rm -rf "$DATA"
ln -s "$ROOT/not-mounted/seedbox" "$DATA"
bt status
check "download directory is a dangling symlink: exit 1 and says so" bash -c '[ "$1" = 1 ] && case "$0" in *"does not exist"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"

new_box 9361 9360
write_unit files 9360 "$TOK2"
bt status
check "the two units hold different tokens: exit 1" bash -c '[ "$1" = 1 ] && case "$0" in *"do not all match"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"

bt
check "no arguments: help, exit 0" bash -c '[ "$1" = 0 ] && case "$0" in *"usage: bittorrented"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"
bt frobnicate
check "unknown command: exit 2" rc_is 2

# ---- install -----------------------------------------------------------------

echo "install"
new_box 9361 9360
before=$(cat "$UNITS/torlink-serve.service")
bt install
check "units exist: exit 0, says already installed" bash -c '[ "$1" = 0 ] && case "$0" in *"already installed"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"
check "units exist: points at status, code and rotate-token" bash -c 'case "$0" in *"bittorrented status"*"bittorrented code"*"bittorrented rotate-token"*) ;; *) exit 1 ;; esac' "$OUT"
check "units exist: the installer was not downloaded" test ! -e "$FAKE/installer.runs"
check "units exist: nothing was downloaded at all" file_hasnt "$FAKE/curl.log" "https://"
check "units exist: the unit is untouched" test "$before" = "$(cat "$UNITS/torlink-serve.service")"

empty_box
add_squatter 9161 serve "$TOK" "node $TORLNK serve --port 9161 --daemon"
bt install
check "no units but torlink answers on the port: not run" bash -c '[ "$1" = 0 ] && [ ! -e "$2" ] && case "$0" in *"already installed"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$FAKE/installer.runs"
kill "$SQUATTER" 2>/dev/null

empty_box
bt install
check "clean machine: the installer runs" bash -c '[ "$1" = 0 ] && [ -s "$2" ]' "$OUT" "$RC" "$FAKE/installer.runs"
check "the installer is started by a bare neutral name" bash -c 'case "$(cat "$0")" in ./.seedbox-setup.*) ;; *) exit 1 ;; esac' "$FAKE/installer.argv0"
check "its pipeline stages carry no torlink or torlnk in their command line" bash -c '! grep -qE "torli?nk" "$0"' "$FAKE/installer.stage"
check "it runs from the home directory" test "$(cat "$FAKE/installer.cwd" 2>/dev/null)" = "$HOME_DIR"
check "the download is removed afterwards" bash -c '! ls -A "$0" | grep -q seedbox-setup' "$HOME_DIR"
check "downloaded over https from bittorrented.com" file_has "$FAKE/curl.log" "GET https://bittorrented.com/torlink/install.sh -> file"

empty_box
echo 4242 >"$FAKE/foreign/9161"
echo "python3 -m http.server 9161" >"$FAKE/args/4242"
bt install
check "something else on 9161: refuses, because the installer would kill it" bash -c '[ "$1" != 0 ] && [ ! -e "$2" ] && case "$0" in *"not torlink"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$FAKE/installer.runs"

empty_box
printf '%s\n' 'tutorlinkup-web.service loaded active running a site that is not torlink' 'torlink-watch.service loaded inactive dead an old torlink unit' >"$FAKE/list_units_user"
bt install
check "a unit that merely has torl in its name: refuses, names it" bash -c '[ "$1" != 0 ] && [ ! -e "$2" ] && case "$0" in *"tutorlinkup-web.service would be disabled"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$FAKE/installer.runs"
check "torlink's own old unit is not counted" hasnt "torlink-watch.service"
empty_box
printf '%s\n' 'webapp.service loaded active running Storlet gateway' 'cron.service loaded active running Regular background jobs' >"$FAKE/list_units_system"
bt install
check "the same for a system unit matched by its description, in any case" bash -c '[ "$1" != 0 ] && [ ! -e "$2" ] && case "$0" in *"webapp.service would be disabled"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$FAKE/installer.runs"
check "units without torl anywhere are not counted" hasnt "cron.service"

empty_box
{
  echo "  4301     1 node /srv/tutorlinkup-web/server.js"
  echo "  4302     1 node $TORLNK serve --host 0.0.0.0 --port 9161 --daemon"
  echo "  4303     1 /usr/sbin/sshd -D"
} >"$FAKE/ps_all"
bt install
check "a process that merely has torlink in its command line: refuses, names it" bash -c '[ "$1" != 0 ] && [ ! -e "$2" ] && case "$0" in *"PID 4301 would be killed: node /srv/tutorlinkup-web/server.js"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$FAKE/installer.runs"
check "torlink's own processes and unrelated ones are not counted" bash -c 'case "$0" in *"PID 4302"* | *"PID 4303"*) exit 1 ;; esac' "$OUT"
bt install --allow-collateral
check "--allow-collateral: says what will be hit, then runs the installer" bash -c '[ "$1" = 0 ] && [ -s "$2" ] && case "$0" in *"PID 4301 would be killed"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$FAKE/installer.runs"

new_box 9361 9360
bt install --reinstall
check "--reinstall: warns that the token changes" has "NEW access token"
check "--reinstall: warns that the ports change on a box off the defaults" has "the ports change as well"
check "--reinstall: runs the installer" test -s "$FAKE/installer.runs"

# ---- code --------------------------------------------------------------------

echo "code"
new_box 9361 9360
code=$(bt_out code)
json=$(decode "$code")
name=$( (hostname 2>/dev/null || uname -n) | tr -cd 'A-Za-z0-9._-' | cut -c1-40)
# Exactly the JSON and encoding of media-streamer src/lib/seedbox/local-install.ts.
want_json="{\"v\":1,\"h\":\"203.0.113.7\",\"sp\":9361,\"fp\":9360,\"t\":\"$TOK\",\"n\":\"$name\"}"
want_code="btsb1_$(printf '%s' "$want_json" | base64 | tr '+/' '-_' | tr -d '=\n')"
OUT="$json"
check "round-trips to v, h, sp, fp, t, n" test "$json" = "$want_json"
OUT="$code"
check "is byte for byte what the installer would print" test "$code" = "$want_code"
check "has no padding or line breaks" bash -c 'case "$0" in *=* | *" "*) exit 1 ;; esac' "$code"
json=$(decode "$(bt_out code --host seedbox.example.com)")
OUT="$json"
check "--host sets the address" has '"h":"seedbox.example.com"'
printf '%s\n' "btsb1_$(printf '%s' '{"v":1,"h":"198.51.100.9","sp":9161,"fp":9160,"t":"old","n":"x"}' | base64 | tr '+/' '-_' | tr -d '=\n')" >"$HOME_DIR/.config/torlink/bittorrented-connect-code"
json=$(decode "$(bt_out code)")
OUT="$json"
check "keeps the address of the code saved at install, with the unit's ports and token" \
  test "$json" = "{\"v\":1,\"h\":\"198.51.100.9\",\"sp\":9361,\"fp\":9360,\"t\":\"$TOK\",\"n\":\"$name\"}"

# ---- torrents, restart, logs -------------------------------------------------

echo "ls, add, rm, restart, logs"
new_box 9361 9360
bt ls
check "ls: a name with quotes, braces and commas stays in one field" has 'A "quoted" {name}, with [brackets]'
check "ls: progress as a percentage" has "42%"
check "ls: seeds are listed" has "$HASH2 ubuntu.iso"
bt add "magnet:?xt=urn:btih:$HASH1&dn=a%20\"b\""
check "add: ok" rc_is 0
check "add: the magnet reaches torlink intact, as JSON" file_has "$FAKE/add.log" "{\"magnet\":\"magnet:?xt=urn:btih:$HASH1&dn=a%20\\\"b\\\"\"}"
bt add "not a magnet"
check "add: refuses what is not a magnet" rc_is 1
bt rm "$HASH2"
check "rm: says the files stay on disk" bash -c '[ "$1" = 0 ] && case "$0" in *"files were not deleted"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"
check "rm: sent remove, never delete" file_has "$FAKE/control.log" "{\"id\":\"$HASH2\",\"action\":\"remove\"}"
bt rm 9999999999999999999999999999999999999999
check "rm: unknown torrent is an error" rc_is 1
bt restart
check "restart: ok" rc_is 0
bt logs -n 20
check "logs: journalctl --user for both units" file_has "$FAKE/journalctl.log" "--user -u torlink-serve.service -u torlink-files.service -n 20 --no-pager"

# ---- rotate-token ------------------------------------------------------------

echo "rotate-token"
new_box 9361 9360
code=$(bt_out rotate-token)
RC=$?
OUT="$code"
check "exit 0" rc_is 0
new=$(sed -n 's/^Environment="TORLINK_API_TOKEN=\(.*\)"/\1/p' "$UNITS/torlink-serve.service")
check "a new token of the installer's shape" bash -c '[ "$0" != "$1" ] && printf "%s" "$0" | grep -qE "^[A-Za-z0-9_-]{32}$"' "$new" "$TOK"
for f in "$UNITS/torlink-serve.service" "$UNITS/torlink-files.service" "$WD"; do
  check "old token gone from ${f##*/}" file_hasnt "$f" "$TOK"
  check "new token in ${f##*/}" file_has "$f" "$new"
  check "a copy of the old ${f##*/} was kept, mode 600" bash -c 'b=$(ls "$0".bak-* | head -n 1) && grep -qF "$1" "$b" && [ "$(stat -c %a "$b")" = 600 ]' "$f" "$TOK"
done
check "the watchdog still parses and is executable" bash -c 'bash -n "$0" && [ -x "$0" ]' "$WD"
check "the unit comment that only mentions the variable is untouched" file_has "$UNITS/torlink-serve.service" "process.env.TORLINK_API_TOKEN, and refuses"
check "the running daemon was restarted onto the new token" test "$(cat "$FAKE/unit/torlink-serve.service/live_token")" = "$new"
OUT=$(decode "$code")
check "prints the new connect code" has "\"t\":\"$new\""
check "saves the new connect code, mode 600" bash -c '[ "$(cat "$0")" = "$1" ] && [ "$(stat -c %a "$0")" = 600 ]' "$HOME_DIR/.config/torlink/bittorrented-connect-code" "$code"
bt status
check "status is clean afterwards" rc_is 0

new_box 9361 9360
write_watchdog 9361 9360 "$TOK2"
bt rotate-token
new=$(sed -n 's/^Environment="TORLINK_API_TOKEN=\(.*\)"/\1/p' "$UNITS/torlink-serve.service")
check "mismatched tokens: every old one is replaced, all three agree" bash -c '[ "$3" = 0 ] && ! grep -qF "$1" "$0" && ! grep -qF "$2" "$0" && grep -qF "$4" "$0"' "$WD" "$TOK" "$TOK2" "$RC" "$new"

new_box 9361 9360
add_squatter 9361 serve "$TOK" "node $TORLNK serve --port 9361 --daemon"
unit_blocked torlink-serve.service
bt rotate-token
check "a stray daemon on the port: refuses before changing anything" bash -c '[ "$1" != 0 ] && case "$0" in *"Nothing was changed"*"bittorrented doctor --fix"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"
check "a stray daemon on the port: all three files still hold the old token, no copies made" bash -c 'grep -qF "$3" "$0/torlink-serve.service" && grep -qF "$3" "$0/torlink-files.service" && grep -qF "$3" "$1" && ! ls "$1".bak-* >/dev/null 2>&1' "$UNITS" "$WD" "$FAKE" "$TOK"
kill "$SQUATTER" 2>/dev/null

# ---- data-dir ----------------------------------------------------------------

echo "data-dir"
new_box 9361 9360
echo "ubuntu.iso" >"$FAKE/cp_truncate"
bt data-dir "$ROOT/disk2/seedbox"
check "copy does not match: refuses" bash -c '[ "$1" != 0 ] && case "$0" in *"does not match the original"*"ubuntu.iso"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"
check "copy does not match: the download directory is still the real one" bash -c '[ -d "$0" ] && [ ! -L "$0" ] && [ -s "$0/ubuntu.iso" ]' "$DATA"
check "copy does not match: torlink was started again" test "$(cat "$FAKE/unit/torlink-serve.service/state")" = active
check "copy does not match: the watchdog is executable again" test -x "$WD"
check "copy does not match: no mount condition was written" test ! -e "$UNITS/torlink-serve.service.d/10-bittorrented-datadir.conf"
rm -f "$FAKE/cp_truncate"
bt data-dir "$ROOT/disk2/seedbox"
check "running it again carries on and succeeds" rc_is 0
check "the old path is now a symlink to the new directory" test "$(readlink "$DATA")" = "$ROOT/disk2/seedbox"
check "every file arrived, hidden and nested ones too" bash -c '[ -s "$0/ubuntu.iso" ] && [ -s "$0/.partial" ] && [ -s "$0/Some Show/Season 1/e01.mkv" ]' "$ROOT/disk2/seedbox"
check "the original is kept as a dated directory" bash -c 'd=$(ls -d "$0".old-* | head -n 1) && [ -d "$d" ] && [ ! -L "$d" ] && [ -s "$d/ubuntu.iso" ]' "$DATA"
check "torlink stopped for the final sync and started after it" bash -c 'grep -n -E "^--user (stop|start) " "$0" | tr "\n" " " | grep -q "stop torlink-serve.*start torlink-serve"' "$FAKE/systemctl.log"
check "same filesystem as home: no mount condition" test ! -e "$UNITS/torlink-serve.service.d/10-bittorrented-datadir.conf"
bt status
check "status is clean and shows where the symlink leads" bash -c '[ "$1" = 0 ] && case "$0" in *"-> $2"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$ROOT/disk2/seedbox"

new_box 9361 9360
echo 1 >"$FAKE/df_avail_kb"
bt data-dir "$ROOT/disk3/seedbox"
check "less free space than the data: refuses before copying anything" bash -c '[ "$1" != 0 ] && [ ! -e "$2/ubuntu.iso" ] && case "$0" in *"not enough room"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$ROOT/disk3/seedbox"
rm -f "$FAKE/df_avail_kb"

new_box 9361 9360
mkdir -p "$ROOT/disk4/full"
echo "somebody's file" >"$ROOT/disk4/full/keep.txt"
bt data-dir "$ROOT/disk4/full"
check "a target that already holds files: refuses" bash -c '[ "$1" != 0 ] && case "$0" in *"is not empty"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"
bt data-dir relative/path
check "a relative path: refuses" rc_is 1

new_box 9361 9360
mkdir -p "$ROOT/mnt/big"
echo "$ROOT/mnt/big" >"$FAKE/mounts"
bt data-dir "$ROOT/mnt/big/seedbox"
check "another filesystem: ok" rc_is 0
for u in torlink-serve torlink-files; do
  check "another filesystem: $u only starts while the disk is mounted" file_has "$UNITS/$u.service.d/10-bittorrented-datadir.conf" "ConditionPathIsMountPoint=$ROOT/mnt/big"
done
check "another filesystem: the watchdog got a mount guard and still parses" bash -c 'grep -q "bittorrented-mount-guard" "$0" && bash -n "$0" && [ -x "$0" ] && [ "$(sed -n 2p "$0" | grep -c "$1")" = 1 ]' "$WD" "$ROOT/mnt/big"
check "another filesystem: a copy of the watchdog was kept" bash -c 'ls "$0".bak-* >/dev/null' "$WD"
show_file "$UNITS/torlink-serve.service.d/10-bittorrented-datadir.conf"
show_file "$WD"
rm -f "$FAKE/mounts"
bt data-dir "$ROOT/disk5/back"
check "moving back onto the home filesystem lifts the condition and the guard" bash -c '[ "$2" = 0 ] && [ ! -e "$0/torlink-serve.service.d/10-bittorrented-datadir.conf" ] && ! grep -q bittorrented-mount-guard "$1"' "$UNITS" "$WD" "$RC"

# ---- limit -------------------------------------------------------------------

echo "limit"
new_box 9361 9360
bt limit --memory 450M
check "ok" rc_is 0
check "add-API capped at 450M" file_has "$UNITS/torlink-serve.service.d/20-bittorrented-memory.conf" "MemoryMax=450M"
show_file "$UNITS/torlink-serve.service.d/20-bittorrented-memory.conf"
check "file server gets the smaller cap" file_has "$UNITS/torlink-files.service.d/20-bittorrented-memory.conf" "MemoryMax=150M"
check "reloads and restarts" bash -c 'grep -q "^--user daemon-reload" "$0" && grep -q "^--user restart torlink-serve.service torlink-files.service" "$0"' "$FAKE/systemctl.log"
bt limit
check "with no arguments shows the caps" has "add-API: 450M; file server: 150M"
bt limit --memory 2G --files-memory 300M
check "sizes in G, and an explicit file server cap" bash -c 'grep -q "MemoryMax=2048M" "$0/torlink-serve.service.d/20-bittorrented-memory.conf" && grep -q "MemoryMax=300M" "$0/torlink-files.service.d/20-bittorrented-memory.conf"' "$UNITS"
bt limit --memory 100M
check "refuses a cap torlink cannot run in" rc_is 1
bt limit --clear
check "--clear removes both caps" bash -c '[ "$1" = 0 ] && [ ! -e "$0/torlink-serve.service.d/20-bittorrented-memory.conf" ] && [ ! -e "$0/torlink-files.service.d/20-bittorrented-memory.conf" ]' "$UNITS" "$RC"

# ---- doctor ------------------------------------------------------------------

echo "doctor"
new_box 9361 9360
bt doctor
check "healthy box: nothing to fix" bash -c '[ "$1" = 0 ] && case "$0" in *"nothing to fix"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"

new_box 9361 9360
add_squatter 9361 serve "$TOK" "node $TORLNK serve --host 0.0.0.0 --port 9361 --to $DATA --daemon"
unit_blocked torlink-serve.service
bt doctor
check "squatter, dry run: exit 1 and names it" bash -c '[ "$1" = 1 ] && case "$0" in *"PID $2 holds :9361"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$SQUATTER"
check "squatter, dry run: nothing was killed" kill -0 "$SQUATTER"
check "squatter, dry run: nothing was restarted" bash -c '! grep -qE "^--user (restart|start|stop)" "$0"' "$FAKE/systemctl.log"
bt doctor --fix
check "squatter, --fix: the stray torlnk is gone" bash -c '! kill -0 "$0" 2>/dev/null' "$SQUATTER"
check "squatter, --fix: the unit holds the port again and status is clean" bash -c '[ "$1" = 0 ] && case "$0" in *"repaired"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"

new_box 9361 9360
add_squatter 9361 serve "$TOK" "python3 -m http.server 9361"
unit_blocked torlink-serve.service
bt doctor --fix
check "a port holder whose command line has no torlnk is never killed" bash -c '[ "$1" != 0 ] && kill -0 "$2" && case "$0" in *"does not contain torlnk"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$SQUATTER"
kill "$SQUATTER" 2>/dev/null

new_box 9361 9360
printf 'Setting up libfoo (1.2) ...\nif then fi (\n' >>"$WD"
bt doctor
check "broken watchdog, dry run: says so and offers --fix" bash -c '[ "$1" = 1 ] && case "$0" in *"fails bash -n"*"--fix regenerates"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"
check "broken watchdog, dry run: left as it was" bash -c '! bash -n "$0" 2>/dev/null' "$WD"
bt doctor --fix
check "broken watchdog, --fix: regenerated, parses, executable" bash -c '[ "$1" = 0 ] && bash -n "$0" && [ -x "$0" ]' "$WD" "$RC"
check "the new watchdog probes the unit's port and restarts the units" bash -c 'grep -q "127.0.0.1:9361/health" "$0" && grep -q "systemctl --user restart torlink-serve.service torlink-files.service" "$0"' "$WD"
check "the new watchdog starts no bare daemon and holds no token" bash -c '! grep -q -- "--daemon" "$0" && ! grep -q "TORLINK_API_TOKEN" "$0"' "$WD"
check "the broken one was kept" bash -c 'grep -q "Setting up libfoo" "$0".bak-*' "$WD"
show_file "$WD"

new_box 9361 9360
remove_units
add_squatter 9361 serve "$TOK" "node $TORLNK serve --host 0.0.0.0 --port 9361 --to $DATA --seed-time 2h --daemon"
bt doctor
check "units missing, cron lines present, dry run: exit 1" bash -c '[ "$1" = 1 ] && case "$0" in *"units are missing"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"
check "units missing, dry run: nothing written" test ! -e "$UNITS/torlink-serve.service"
bt doctor --fix
check "units missing, --fix: rebuilt with the same token and port" bash -c 'grep -qF "TORLINK_API_TOKEN=$1" "$0/torlink-serve.service" && grep -q -- "--port \"9361\"" "$0/torlink-serve.service" && grep -q -- "--port \"9360\"" "$0/torlink-files.service" && ! grep -q -- "--daemon" "$0/torlink-serve.service"' "$UNITS" "$TOK"
check "units missing, --fix: enabled, running, status clean" bash -c '[ "$1" = 0 ] && grep -q "^--user enable --now torlink-serve.service torlink-files.service" "$2"' "$OUT" "$RC" "$FAKE/systemctl.log"
check "units missing, --fix: the bare daemon the watchdog left is stopped, so the unit can bind" bash -c '! kill -0 "$0" 2>/dev/null && [ "$(cat "$1")" = active ]' "$SQUATTER" "$FAKE/unit/torlink-serve.service/state"
check "units missing, --fix: ExecStart is the bare program path and its arguments" file_has "$UNITS/torlink-files.service" "ExecStart=$TORLNK files --host 0.0.0.0 --port \"9360\" --dir \"$DATA\""
check "units missing, --fix: the rebuilt units are mode 600" test "$(stat -c %a "$UNITS/torlink-serve.service")" = 600
show_file "$UNITS/torlink-serve.service"

new_box 9361 9360
rm -f "$WD"
grep -v "torlink-watchdog-media-streamer" "$FAKE/crontab" >"$FAKE/crontab.new" && mv "$FAKE/crontab.new" "$FAKE/crontab"
bt doctor
check "no watchdog and no cron line, dry run: both reported, nothing written" bash -c '[ "$1" = 1 ] && [ ! -e "$2" ] && case "$0" in *"is missing"*"no crontab line"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$WD"
bt doctor --fix
check "no watchdog and no cron line, --fix: both restored" bash -c '[ "$1" = 0 ] && bash -n "$2" && [ -x "$2" ] && grep -qF "\"$2\" >/dev/null 2>&1 # torlink-watchdog-media-streamer" "$3" && grep -q backup-photos "$3" && grep -q autoupdate "$3"' "$OUT" "$RC" "$WD" "$FAKE/crontab"
check "the crontab was copied aside first" bash -c 'ls "$0"/crontab.bak-* >/dev/null' "$HOME_DIR/.config/torlink"

new_box 9361 9360
chmod -x "$WD"
bt doctor --fix
check "watchdog not executable, --fix: made executable" bash -c '[ "$1" = 0 ] && [ -x "$2" ]' "$OUT" "$RC" "$WD"

new_box 9361 9360
write_watchdog 9361 9360 "$TOK2"
bt doctor --fix
check "token mismatch is reported, not rotated behind the operator's back" bash -c '[ "$1" = 1 ] && grep -qF "$3" "$2" && case "$0" in *"bittorrented rotate-token"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$WD" "$TOK2"

new_box 9361 9360
echo failed >"$FAKE/unit/torlink-serve.service/state"
bt doctor --fix
check "a stopped unit with nothing on its port, --fix: restarted" bash -c '[ "$1" = 0 ] && [ "$(cat "$2")" = active ]' "$OUT" "$RC" "$FAKE/unit/torlink-serve.service/state"

# ---- uninstall ---------------------------------------------------------------

echo "uninstall"
new_box 9361 9360
bt uninstall
check "exit 0" rc_is 0
check "units removed, copies kept" bash -c '[ ! -e "$0/torlink-serve.service" ] && [ ! -e "$0/torlink-files.service" ] && ls "$0"/torlink-serve.service.bak-* >/dev/null' "$UNITS"
check "disabled and stopped" file_has "$FAKE/systemctl.log" "--user disable --now torlink-serve.service torlink-files.service"
check "both cron lines removed by their markers" bash -c '! grep -q "media-streamer" "$0"' "$FAKE/crontab"
check "other cron lines kept" file_has "$FAKE/crontab" "backup-photos"
check "watchdog removed" test ! -e "$WD"
check "downloads left alone, and it says where they are" bash -c '[ -s "$1/ubuntu.iso" ] && case "$0" in *"left alone: $1"*) ;; *) exit 1 ;; esac' "$OUT" "$DATA"
bt status
check "status afterwards: not installed" rc_is 3

new_box 9361 9360
add_squatter 9361 serve "$TOK" "node $TORLNK serve --port 9361 --daemon"
unit_blocked torlink-serve.service
bt uninstall
check "a bare torlnk left on the port is stopped too" bash -c '[ "$1" = 0 ] && ! kill -0 "$2" 2>/dev/null' "$OUT" "$RC" "$SQUATTER"

# ---- plugins/torlink/install.sh ----------------------------------------------

echo "torlink plugin installer (plugins/torlink/install.sh)"
TORLINK_SH="$REPO/plugins/torlink/install.sh"
new_box 9361 9360
before=$(cat "$UNITS/torlink-serve.service")
run_in_box "$BIN/sh" "$TORLINK_SH"
check "units exist: exit 0 and says it is already installed" bash -c '[ "$1" = 0 ] && case "$0" in *"already installed"*) ;; *) exit 1 ;; esac' "$OUT" "$RC"
check "units exist: says the token would be replaced, and how to manage it" bash -c 'case "$0" in *"new access token"*"c0mpute plugin install bittorrented"*"bittorrented status"*) ;; *) exit 1 ;; esac' "$OUT"
check "units exist: the upstream installer was neither downloaded nor run" bash -c '[ ! -e "$0" ] && ! grep -q "https://" "$1" 2>/dev/null' "$FAKE/installer.runs" "$FAKE/curl.log"
check "units exist: the unit is untouched" test "$before" = "$(cat "$UNITS/torlink-serve.service")"

empty_box
add_squatter 9161 serve "$TOK" "node $TORLNK serve --port 9161 --daemon"
run_in_box "$BIN/sh" "$TORLINK_SH"
check "no units but torlink answers /health: not run" bash -c '[ "$1" = 0 ] && [ ! -e "$2" ] && case "$0" in *"already installed"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$FAKE/installer.runs"
kill "$SQUATTER" 2>/dev/null

empty_box
echo 4242 >"$FAKE/foreign/9160"
echo "python3 -m http.server 9160" >"$FAKE/args/4242"
run_in_box "$BIN/sh" "$TORLINK_SH"
check "clean machine with another service on 9160: refuses, because the installer would kill it" bash -c '[ "$1" != 0 ] && [ ! -e "$2" ] && case "$0" in *"port 9160 is held by something that is not torlink"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$FAKE/installer.runs"

new_box 9361 9360
EXTRA_ENV="TORLINK_REINSTALL=1" run_in_box "$BIN/sh" "$TORLINK_SH"
check "TORLINK_REINSTALL=1: runs the upstream installer, after a warning" bash -c '[ "$1" = 0 ] && [ -s "$2" ] && case "$0" in *"access token changes"*) ;; *) exit 1 ;; esac' "$OUT" "$RC" "$FAKE/installer.runs"

empty_box
run_in_box "$BIN/sh" "$TORLINK_SH"
check "clean machine: runs the upstream installer" bash -c '[ "$1" = 0 ] && [ -s "$2" ]' "$OUT" "$RC" "$FAKE/installer.runs"
check "clean machine: under a bare neutral name, from the home directory" bash -c 'case "$(cat "$0")" in ./.seedbox-setup.*) ;; *) exit 1 ;; esac && [ "$(cat "$1")" = "$2" ]' "$FAKE/installer.argv0" "$FAKE/installer.cwd" "$HOME_DIR"
check "clean machine: no torlink or torlnk in its pipeline's command line" bash -c '! grep -qE "torli?nk" "$0"' "$FAKE/installer.stage"
check "clean machine: points at the manager afterwards" has "c0mpute plugin install bittorrented"

# ---- the fakes were the only things reached ----------------------------------

check "the manager only ever called systemctl with --user" test ! -e "$FAKE/violations"

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
