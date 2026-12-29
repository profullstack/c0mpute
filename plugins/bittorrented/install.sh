#!/usr/bin/env sh
# bittorrented plugin installer for c0mpute nodes.
#
#   c0mpute plugin install bittorrented
#
# Installs one command, `bittorrented`, into ~/.local/bin (override with
# $BITTORRENTED_BIN_DIR). It manages the torlink seedbox on this node, the one
# `c0mpute plugin install torlink` or BitTorrented's own installer set up:
#
#   bittorrented status        units, who holds each port, health, torrents,
#                              download directory, watchdog, token agreement
#   bittorrented install       set torlink up when the node has none; never
#                              replaces one that is already here
#   bittorrented code          the connect code for https://bittorrented.com/seedboxes
#   bittorrented restart | logs | ls | add | rm
#   bittorrented rotate-token  a new access token without reinstalling
#   bittorrented data-dir      move downloads to another disk
#   bittorrented limit         cap memory
#   bittorrented doctor        repair the known faults
#   bittorrented uninstall     remove the units, cron lines and watchdog
#
# Installing this plugin changes nothing about torlink: it writes the command
# and stops. It does not start, stop, install or reconfigure any daemon.
#
# The command is embedded below instead of shipped as a second file, because a
# release's signed c0mpute-plugins.tar.gz carries only install.sh and
# module.toml for each plugin (scripts/pack-release-extras.sh), and
# c0mpute.com/plugins/<id>/install.sh serves this one file. To work on it, edit
# it here between the BITTORRENTED_MANAGER_EOF lines and run
# `bash plugins/bittorrented/test.sh`, which extracts it into a scratch $HOME
# and exercises it against fake systemctl, ss, ps, curl, crontab and journalctl.
# Source: https://github.com/profullstack/c0mpute/tree/master/plugins/bittorrented
set -eu

say() { printf '\033[1;36m→\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }

if [ "$(uname -s)" != "Linux" ]; then
  warn "bittorrented manages systemd --user units, so it supports Linux only."
  exit 1
fi
command -v bash >/dev/null 2>&1 || { warn "needs bash"; exit 1; }
# shellcheck disable=SC2016 # the test runs in bash, not in this shell
if ! bash -c '[ "${BASH_VERSINFO[0]}" -gt 4 ] || { [ "${BASH_VERSINFO[0]}" -eq 4 ] && [ "${BASH_VERSINFO[1]}" -ge 3 ]; }'; then
  warn "needs bash 4.3 or newer (this one is $(bash -c 'printf %s "$BASH_VERSION"'))"
  exit 1
fi
if [ "$(id -u)" -eq 0 ]; then
  warn "running as root: bittorrented will be installed for root and will manage root's torlink units. Run this as the user that owns the seedbox instead."
fi

BIN_DIR="${BITTORRENTED_BIN_DIR:-$HOME/.local/bin}"
DEST="$BIN_DIR/bittorrented"
mkdir -p "$BIN_DIR"
NEW="$DEST.new.$$"
trap 'rm -f "$NEW"' EXIT

cat >"$NEW" <<'BITTORRENTED_MANAGER_EOF'
#!/usr/bin/env bash
# bittorrented-manager
# bittorrented: manage the torlink seedbox on this machine.
#
# torlink (npm @profullstack/torlink, CLI `torlnk`) is the BitTorrent client that
# BitTorrented's installer sets up as two systemd --user units, torlink-serve
# (the add-API) and torlink-files (the file server), with a cron watchdog and an
# hourly self-update. This command looks after that install: what is running,
# who holds the ports, the access token, where downloads live, memory caps.
#
# Installed by `c0mpute plugin install bittorrented`. Source:
#   https://github.com/profullstack/c0mpute/tree/master/plugins/bittorrented
#
# Needs bash 4.3+, curl, systemctl, journalctl, ss, ps, crontab and coreutils.
# Nothing else: unit files and JSON are read with bash itself.
#
# Rules this file keeps:
#   - Ports come from the unit files (`--port N` in ExecStart), never from a
#     constant: not every box runs on 9161/9160.
#   - The access token is compared, sent to curl on stdin and written to 0600
#     files. It is never printed, except inside the connect code by `code` and
#     `rotate-token`, and never placed on a command line.
#   - Every file that is changed gets a timestamped copy next to it first.
#   - A process is only ever killed when it holds one of torlink's ports, its
#     command line contains `torlnk`, and it is not the unit's own process.
set -eu

SERVE_UNIT=torlink-serve.service
FILES_UNIT=torlink-files.service
UNIT_DIR="$HOME/.config/systemd/user"
SERVE_FILE="$UNIT_DIR/$SERVE_UNIT"
FILES_FILE="$UNIT_DIR/$FILES_UNIT"
WATCHDOG="$HOME/.torlnk-watchdog.sh"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/torlink"
CODE_FILE="$CONF_DIR/bittorrented-connect-code"
MOVE_STATE="$CONF_DIR/data-dir-move"
# The markers BitTorrented's installer puts on its two crontab lines.
WD_MARK='# torlink-watchdog-media-streamer'
UPD_MARK='# torlink-autoupdate-media-streamer'
# Only used when no unit file and no watchdog says otherwise.
DEFAULT_SERVE_PORT=9161
DEFAULT_FILES_PORT=9160
INSTALL_URL="${TORLINK_INSTALL_URL:-https://bittorrented.com/torlink/install.sh}"
DATADIR_DROPIN=10-bittorrented-datadir.conf
MEMORY_DROPIN=20-bittorrented-memory.conf
GUARD_MARK='# bittorrented-mount-guard'

# cron and `su` sessions have no user bus in the environment, and without one
# `systemctl --user` fails with "Failed to connect to user scope bus".
if [ -z "${XDG_RUNTIME_DIR:-}" ]; then
  XDG_RUNTIME_DIR="/run/user/$(id -u)"
  export XDG_RUNTIME_DIR
fi
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then
  DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
  export DBUS_SESSION_BUS_ADDRESS
fi

say() { printf '%s\n' "$*"; }
note() { printf '%s\n' "$*" >&2; }
warn() { printf '! %s\n' "$*" >&2; }
die() {
  printf 'bittorrented: %s\n' "$*" >&2
  exit 1
}
now() { date +%Y%m%d-%H%M%S; }
sc() { systemctl --user "$@"; }
need() {
  local b
  for b in "$@"; do
    command -v "$b" >/dev/null 2>&1 || die "needs $b, which is not on PATH"
  done
}

# Copy a file aside before it is changed. These files hold the access token, so
# the copy is never group or world readable. Prints the copy's path.
fresh_name() { # <path>: the path itself, or the path with -2, -3, ... when taken
  local b=$1 n=1
  while [ -e "$b" ] || [ -L "$b" ]; do
    n=$((n + 1))
    b="$1-$n"
  done
  printf '%s' "$b"
}
backup() {
  local b
  b=$(fresh_name "$1.bak-$(now)")
  cp -p -- "$1" "$b"
  chmod 600 "$b"
  printf '%s' "$b"
}

# Replace a file's content in one step, keeping its mode; a new file is 0600.
# The mode is set with chmod, not left to umask: a directory with default ACLs
# ignores umask, and these files hold the token.
write_file() { # <path> <content>
  local tmp="$1.tmp.$$"
  : >"$tmp"
  chmod 600 "$tmp"
  printf '%s\n' "$2" >"$tmp"
  if [ -e "$1" ]; then chmod --reference="$1" "$tmp"; fi
  mv -f -- "$tmp" "$1"
}

# ---- reading the install -----------------------------------------------------

RE_PORT='--port[[:space:]=]+"?([0-9]+)'
RE_TOKEN='TORLINK_(API|FILES)_TOKEN="?([^"[:space:]]+)'
RE_HEALTH_PORT='127\.0\.0\.1:([0-9]+)/health'
RE_ENV_PATH='^Environment="?PATH=([^"]*)'
RE_OK='"ok"[[:space:]]*:[[:space:]]*true'
RE_VERSION='"version"[[:space:]]*:[[:space:]]*"([^"]+)"'

# First value of `<key>=` in a unit file.
unit_value() { # <file> <key>
  local line
  [ -f "$1" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$2="*)
        printf '%s' "${line#*=}"
        return 0
        ;;
    esac
  done <"$1"
}

exec_port() { # <command line>
  if [[ "$1" =~ $RE_PORT ]]; then printf '%s' "${BASH_REMATCH[1]}"; fi
}

# Value of a flag in a command line, quoted or bare.
exec_arg() { # <command line> <flag>
  local re_q="$2"'[[:space:]=]+"([^"]+)"' re_b="$2"'[[:space:]=]+([^"[:space:]]+)' v=""
  if [[ "$1" =~ $re_q ]]; then
    v="${BASH_REMATCH[1]}"
  elif [[ "$1" =~ $re_b ]]; then
    v="${BASH_REMATCH[1]}"
  fi
  v="${v/#%h/$HOME}"
  while [ "${#v}" -gt 1 ] && [ "${v%/}" != "$v" ]; do v="${v%/}"; done
  printf '%s' "$v"
}

# Every distinct literal token a file sets, one per line. Comment lines and
# shell variable references are not tokens.
file_tokens() { # <file> [API|FILES]
  local line t seen=$'\n' want="${2:-}"
  [ -f "$1" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in \#*) continue ;; esac
    if [[ "$line" =~ $RE_TOKEN ]]; then
      t="${BASH_REMATCH[2]}"
      if [ -n "$want" ] && [ "${BASH_REMATCH[1]}" != "$want" ]; then continue; fi
      case "$t" in \$*) continue ;; esac
      case "$seen" in
        *$'\n'"$t"$'\n'*) ;;
        *)
          seen+="$t"$'\n'
          printf '%s\n' "$t"
          ;;
      esac
    fi
  done <"$1"
}

# The token a unit gives its daemon.
unit_token() { # <file> <API|FILES>
  local t
  t=$(file_tokens "$1" "$2")
  printf '%s' "${t%%$'\n'*}"
}

# Fills HAVE_*, *_EXEC, SERVE_PORT, FILES_PORT, DATA_DIR, FILES_DIR, PORTS_FROM.
discover() {
  local line
  HAVE_SERVE=0
  HAVE_FILES=0
  [ ! -f "$SERVE_FILE" ] || HAVE_SERVE=1
  [ ! -f "$FILES_FILE" ] || HAVE_FILES=1
  SERVE_EXEC=$(unit_value "$SERVE_FILE" ExecStart)
  FILES_EXEC=$(unit_value "$FILES_FILE" ExecStart)
  SERVE_PORT=$(exec_port "$SERVE_EXEC")
  FILES_PORT=$(exec_port "$FILES_EXEC")
  DATA_DIR=$(exec_arg "$SERVE_EXEC" --to)
  FILES_DIR=$(exec_arg "$FILES_EXEC" --dir)
  PORTS_FROM=units
  # No unit to read: the watchdog names the same ports and directory.
  if [ -f "$WATCHDOG" ] && { [ -z "$SERVE_PORT" ] || [ -z "$FILES_PORT" ]; }; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in \#*) continue ;; esac
      if [ -z "$SERVE_PORT" ] && [[ "$line" =~ $RE_HEALTH_PORT ]]; then
        SERVE_PORT="${BASH_REMATCH[1]}"
        PORTS_FROM=watchdog
      fi
      case "$line" in
        *" files "*--daemon*)
          [ -n "$FILES_PORT" ] || FILES_PORT=$(exec_port "$line")
          ;;
        *" serve "*--daemon*)
          [ -n "$DATA_DIR" ] || DATA_DIR=$(exec_arg "$line" --to)
          ;;
      esac
    done <"$WATCHDOG"
  fi
  if [ -z "$SERVE_PORT" ]; then
    SERVE_PORT=$DEFAULT_SERVE_PORT
    PORTS_FROM=defaults
  fi
  [ -n "$FILES_PORT" ] || FILES_PORT=$DEFAULT_FILES_PORT
}

need_units() {
  discover
  if [ "$HAVE_SERVE" = 0 ] || [ "$HAVE_FILES" = 0 ]; then
    die "torlink's systemd units are not in $UNIT_DIR. Set torlink up with: bittorrented install. If it used to work here: bittorrented doctor"
  fi
}

# ---- processes and ports -----------------------------------------------------

listener_pid() { # <port>
  local out
  out=$(ss -H -tlnp "sport = :$1" 2>/dev/null || true)
  if [[ "$out" =~ pid=([0-9]+) ]]; then printf '%s' "${BASH_REMATCH[1]}"; fi
}
port_bound() { # <port>
  [ -n "$(ss -H -tln "sport = :$1" 2>/dev/null || true)" ]
}
# A process's command line, for showing to the operator. An old torlink started
# by hand may carry `--token <secret>` there, so that value is masked.
pid_args() { # <pid>
  local a re='(--token[= ])([^[:space:]*][^[:space:]]*)'
  a=$(ps -o args= -p "$1" 2>/dev/null || true)
  while [[ "$a" =~ $re ]]; do
    a=${a/"${BASH_REMATCH[0]}"/"${BASH_REMATCH[1]}***"}
  done
  printf '%s' "$a"
}
unit_active() { sc is-active "$1" 2>/dev/null || true; }
unit_main_pid() { # <unit>
  local p
  p=$(sc show -p MainPID --value "$1" 2>/dev/null || true)
  case "$p" in '' | 0 | *[!0-9]*) ;; *) printf '%s' "$p" ;; esac
}

# The unit's own process: its MainPID, or anything in the unit's cgroup (an
# ExecStart that is a wrapper has the listener as a child).
pid_in_unit() { # <pid> <unit>
  local main cg
  main=$(unit_main_pid "$2")
  if [ -n "$main" ] && [ "$1" = "$main" ]; then return 0; fi
  if [ -r "/proc/$1/cgroup" ]; then
    cg=$(cat "/proc/$1/cgroup" 2>/dev/null || true)
    case "$cg" in *"/$2"*) return 0 ;; esac
  fi
  return 1
}

# Who holds a port. Sets PO_STATE to none, unit, squatter, unmanaged (a torlink
# with no unit file to belong to) or foreign (bound, but ss shows no PID
# because the process belongs to another user), and PO_PID.
port_owner() { # <port> <unit> <unit file exists: 0|1>
  PO_PID=$(listener_pid "$1")
  PO_STATE=none
  if [ -n "$PO_PID" ]; then
    if [ "$3" = 0 ]; then
      PO_STATE=unmanaged
    elif pid_in_unit "$PO_PID" "$2"; then
      PO_STATE=unit
    else
      PO_STATE=squatter
    fi
  elif port_bound "$1"; then
    PO_STATE=foreign
  fi
}

# ---- HTTP --------------------------------------------------------------------

cfg_q() { # escape for a double-quoted value in a curl config file
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '%s' "$s"
}
json_q() { # escape for a JSON string
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/\\r}
  s=${s//$'\t'/\\t}
  printf '%s' "$s"
}

# One request. The token and body reach curl on stdin as a config file, so
# neither shows up in `ps`. Sets HTTP_CODE (000 when nothing answered) and
# HTTP_BODY; never fails.
http() { # <method> <url> [token] [json body]
  local cfg out
  cfg="url = \"$(cfg_q "$2")\""$'\n'"request = \"$1\""
  if [ -n "${3:-}" ]; then
    cfg+=$'\n'"header = \"Authorization: Bearer $(cfg_q "$3")\""
  fi
  if [ -n "${4:-}" ]; then
    cfg+=$'\n''header = "Content-Type: application/json"'$'\n'"data = \"$(cfg_q "$4")\""
  fi
  out=$(curl -sS -m 10 -w '\n%{http_code}' -K - <<<"$cfg" 2>/dev/null) || true
  HTTP_CODE=${out##*$'\n'}
  HTTP_BODY=${out%$'\n'*}
  case "$HTTP_CODE" in
    [0-9][0-9][0-9]) ;;
    *)
      HTTP_CODE=000
      HTTP_BODY=""
      ;;
  esac
}

# Sets HEALTH_OK (0|1) and HEALTH_VERSION from GET /health, which needs no token.
health() { # <port>
  HEALTH_OK=0
  HEALTH_VERSION=""
  http GET "http://127.0.0.1:$1/health"
  if [ "$HTTP_CODE" = 200 ] && [[ "$HTTP_BODY" =~ $RE_OK ]]; then
    HEALTH_OK=1
    if [[ "$HTTP_BODY" =~ $RE_VERSION ]]; then HEALTH_VERSION="${BASH_REMATCH[1]}"; fi
  fi
}

wait_health() { # <port> <seconds>
  local i=0
  while [ "$i" -lt "$2" ]; do
    health "$1"
    if [ "$HEALTH_OK" = 1 ]; then return 0; fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

# torlink's GET /status is {"downloads":[{id,name,status,progress,peers,speed}],
# "seeds":[{id,name,status,peers,uploaded}]}. Prints one line per torrent, its
# fields section, id, status, progress, peers, name joined by $SEP. Not a tab:
# `read` treats tabs as blank space and would fold an empty field away, and a
# seed has no progress.
# A small JSON walk rather than a pattern, so a name holding quotes, braces or
# commas cannot shift the fields. Escapes other than \" \\ \/ stay as written,
# which keeps every torrent on one line.
SEP=$'\037'
parse_torrents() { # <json>
  local LC_ALL=C
  local s=$1 n=${#1} i=0 c stack="" top="" depth=0 instr=0 esc=0 str="" bare="" want=key
  local rootkey="" section="" key="" id="" name="" st="" prog="" peers=""
  while [ "$i" -lt "$n" ]; do
    c=${s:i:1}
    i=$((i + 1))
    # shellcheck disable=SC1003 # a single-quoted backslash is meant below
    if [ "$instr" = 1 ]; then
      if [ "$esc" = 1 ]; then
        case "$c" in '"' | '\' | /) str+="$c" ;; *) str+="\\$c" ;; esac
        esc=0
      elif [ "$c" = '\' ]; then
        esc=1
      elif [ "$c" = '"' ]; then
        instr=0
        if [ "$top" = o ] && [ "$want" = key ]; then
          key=$str
          [ "$depth" != 1 ] || rootkey=$str
        elif [ "$top" = o ] && [ "$depth" = 3 ]; then
          case "$key" in id) id=$str ;; name) name=$str ;; status) st=$str ;; esac
        fi
      else
        str+="$c"
      fi
      continue
    fi
    case "$c" in
      '"')
        instr=1
        str=""
        ;;
      '{' | '[')
        if [ "$c" = '{' ]; then stack+=o; else stack+=a; fi
        depth=${#stack}
        top=${stack: -1}
        if [ "$c" = '[' ] && [ "$depth" = 2 ]; then section=$rootkey; fi
        if [ "$c" = '{' ]; then
          want=key
          if [ "$depth" = 3 ]; then
            id=""
            name=""
            st=""
            prog=""
            peers=""
          fi
        fi
        bare=""
        ;;
      '}' | ']' | ,)
        if [ -n "$bare" ] && [ "$top" = o ] && [ "$depth" = 3 ]; then
          case "$key" in progress) prog=$bare ;; peers) peers=$bare ;; esac
        fi
        bare=""
        if [ "$c" = , ]; then
          if [ "$top" = o ]; then want=key; fi
        else
          if [ "$c" = '}' ] && [ "$depth" = 3 ] && [ "${stack:0:2}" = oa ]; then
            printf '%s\n' "$section$SEP$id$SEP$st$SEP$prog$SEP$peers$SEP$name"
          fi
          stack=${stack%?}
          depth=${#stack}
          top=""
          [ -z "$stack" ] || top=${stack: -1}
        fi
        ;;
      :) want=value ;;
      ' ' | $'\t' | $'\n' | $'\r') ;;
      *) bare+="$c" ;;
    esac
  done
}

count_lines() { # <text> <prefix>
  local line n=0
  while IFS= read -r line; do
    case "$line" in "$2"*) n=$((n + 1)) ;; esac
  done <<<"$1"
  printf '%s' "$n"
}

# ---- the connect code --------------------------------------------------------

# The connect code is BitTorrented's format, reproduced from media-streamer
# src/lib/seedbox/local-install.ts (CONNECT_CODE_PREFIX, the JSON the installer
# prints, and parseConnectCode): the prefix btsb1_ followed by base64url without
# padding of {"v":1,"h":<host>,"sp":<add-API port>,"fp":<file server port>,
# "t":<token>,"n":<name>}, where the name is the hostname cut to 40 characters
# of A-Za-z0-9._-.
CONNECT_CODE_PREFIX='btsb1_'

build_code() { # <host> <token>
  local name json
  name=$( (hostname 2>/dev/null || uname -n) | tr -cd 'A-Za-z0-9._-' | cut -c1-40)
  json="{\"v\":1,\"h\":\"$1\",\"sp\":$SERVE_PORT,\"fp\":$FILES_PORT,\"t\":\"$2\",\"n\":\"$name\"}"
  printf '%s%s' "$CONNECT_CODE_PREFIX" "$(printf '%s' "$json" | base64 | tr '+/' '-_' | tr -d '=\n')"
}

decode_code() { # <code> -> its JSON
  local b=${1#"$CONNECT_CODE_PREFIX"}
  b=$(printf '%s' "$b" | tr '_-' '/+')
  case $((${#b} % 4)) in 2) b+='==' ;; 3) b+='=' ;; esac
  printf '%s' "$b" | base64 -d 2>/dev/null || true
}

# The address BitTorrented will call: --host, then $BT_HOST, then the address in
# the code the installer saved, then the same two lookups the installer makes.
resolve_host() { # [explicit]
  local h=${1:-${BT_HOST:-}} json="" from="given" re_h='"h":"([^"]+)"' re_ip='"ipv4":"([0-9.]+)"'
  if [ -z "$h" ] && [ -r "$CODE_FILE" ]; then
    json=$(decode_code "$(tr -d '[:space:]' <"$CODE_FILE")")
    if [[ "$json" =~ $re_h ]]; then
      h="${BASH_REMATCH[1]}"
      from="the connect code saved at install"
    fi
  fi
  if [ -z "$h" ]; then
    json=$(curl -fsSL -m 10 'https://my.ip.pit.world/?format=json' 2>/dev/null || true)
    if [[ "$json" =~ $re_ip ]]; then
      h="${BASH_REMATCH[1]}"
      from="a public address lookup"
    fi
  fi
  if [ -z "$h" ]; then
    h=$(curl -fsS -m 10 https://api.ipify.org 2>/dev/null || true)
    from="a public address lookup"
  fi
  h=${h#[}
  h=${h%]}
  case "$h" in '' | *[!A-Za-z0-9._:-]*) return 1 ;; esac
  case "$h" in
    10.* | 127.* | 192.168.* | 169.254.* | localhost)
      warn "$h is a private address; BitTorrented refuses those. Pass --host <public address>."
      ;;
  esac
  note "address in the code: $h (from $from; change it with --host)"
  RESOLVED_HOST=$h
}

save_code() { # <code>
  mkdir -p "$CONF_DIR"
  chmod 700 "$CONF_DIR" 2>/dev/null || true
  if [ -f "$CODE_FILE" ]; then
    backup "$CODE_FILE" >/dev/null
    chmod 600 "$CODE_FILE"
  fi
  write_file "$CODE_FILE" "$1"
}

# ---- inspection, shared by status and doctor ---------------------------------

hum_kb() { # <KiB>
  local kb=$1
  if [ "$kb" -ge 1048576 ]; then
    printf '%s.%s GiB' "$((kb / 1048576))" "$(((kb % 1048576) * 10 / 1048576))"
  elif [ "$kb" -ge 1024 ]; then
    printf '%s MiB' "$((kb / 1024))"
  else
    printf '%s KiB' "$kb"
  fi
}

dropin_value() { # <unit> <drop-in file> <key>
  unit_value "$UNIT_DIR/$1.d/$2" "$3"
}

problem() { PROBLEMS+=("$1"); }

inspect() {
  local all t
  discover
  PROBLEMS=()
  CRON_TEXT=$(crontab -l 2>/dev/null || true)
  CRON_WD=0
  CRON_UPD=0
  case "$CRON_TEXT" in *"$WD_MARK"*) CRON_WD=1 ;; esac
  case "$CRON_TEXT" in *"$UPD_MARK"*) CRON_UPD=1 ;; esac
  WD_EXISTS=0
  WD_PARSES=0
  WD_EXEC=0
  if [ -f "$WATCHDOG" ]; then
    WD_EXISTS=1
    if bash -n "$WATCHDOG" 2>/dev/null; then WD_PARSES=1; fi
    [ ! -x "$WATCHDOG" ] || WD_EXEC=1
  fi
  health "$SERVE_PORT"

  INSTALLED=1
  if [ "$HAVE_SERVE" = 0 ] && [ "$HAVE_FILES" = 0 ] && [ "$WD_EXISTS" = 0 ] \
    && [ "$CRON_WD" = 0 ] && [ "$CRON_UPD" = 0 ] \
    && { [ "$HEALTH_OK" = 0 ] || [ -z "$HEALTH_VERSION" ]; }; then
    INSTALLED=0
    return 0
  fi

  NO_UNITS=0
  if [ "$HAVE_SERVE" = 0 ] || [ "$HAVE_FILES" = 0 ]; then
    NO_UNITS=1
    problem "the systemd units are missing from $UNIT_DIR while the watchdog, its cron lines or a running torlink are still here. Fix: bittorrented doctor --fix"
  fi

  S_ACTIVE=missing
  F_ACTIVE=missing
  S_MAIN=""
  F_MAIN=""
  if [ "$HAVE_SERVE" = 1 ]; then
    S_ACTIVE=$(unit_active "$SERVE_UNIT")
    S_MAIN=$(unit_main_pid "$SERVE_UNIT")
  fi
  if [ "$HAVE_FILES" = 1 ]; then
    F_ACTIVE=$(unit_active "$FILES_UNIT")
    F_MAIN=$(unit_main_pid "$FILES_UNIT")
  fi
  port_owner "$SERVE_PORT" "$SERVE_UNIT" "$HAVE_SERVE"
  S_OWNER=$PO_STATE
  S_PID=$PO_PID
  port_owner "$FILES_PORT" "$FILES_UNIT" "$HAVE_FILES"
  F_OWNER=$PO_STATE
  F_PID=$PO_PID

  if [ "$S_OWNER" = squatter ]; then
    problem "PID $S_PID holds :$SERVE_PORT and is not $SERVE_UNIT (MainPID ${S_MAIN:-none}, unit $S_ACTIVE), so the unit cannot bind. Fix: bittorrented doctor --fix"
  elif [ "$S_OWNER" = foreign ]; then
    problem ":$SERVE_PORT is held by another user's process, so $SERVE_UNIT cannot bind. Stop it as that user or as root."
  elif [ "$HAVE_SERVE" = 1 ] && [ "$S_ACTIVE" != active ]; then
    problem "$SERVE_UNIT is ${S_ACTIVE:-unknown}. Fix: bittorrented restart, then bittorrented logs"
  fi
  if [ "$F_OWNER" = squatter ]; then
    problem "PID $F_PID holds :$FILES_PORT and is not $FILES_UNIT (MainPID ${F_MAIN:-none}, unit $F_ACTIVE), so the unit cannot bind. Fix: bittorrented doctor --fix"
  elif [ "$F_OWNER" = foreign ]; then
    problem ":$FILES_PORT is held by another user's process, so $FILES_UNIT cannot bind. Stop it as that user or as root."
  elif [ "$HAVE_FILES" = 1 ] && [ "$F_ACTIVE" != active ]; then
    problem "$FILES_UNIT is ${F_ACTIVE:-unknown}. Fix: bittorrented restart, then bittorrented logs"
  fi
  if [ "$HEALTH_OK" = 0 ]; then
    problem "nothing answers /health on :$SERVE_PORT"
  fi

  # Tokens: what each unit gives its daemon, and whether all three files agree.
  T_SERVE=$(unit_token "$SERVE_FILE" API)
  T_FILES=$(unit_token "$FILES_FILE" FILES)
  all=$({
    file_tokens "$SERVE_FILE"
    file_tokens "$FILES_FILE"
    file_tokens "$WATCHDOG"
  } | LC_ALL=C sort -u)
  TOKEN_DISTINCT=0
  while IFS= read -r t; do
    [ -z "$t" ] || TOKEN_DISTINCT=$((TOKEN_DISTINCT + 1))
  done <<<"$all"
  WD_TOKEN=none
  t=$(file_tokens "$WATCHDOG")
  if [ -n "$t" ]; then
    if [ "$t" = "$T_SERVE" ]; then WD_TOKEN=match; else WD_TOKEN=differs; fi
  fi
  TOKENS_AGREE=1
  if [ "$NO_UNITS" = 0 ]; then
    if [ -z "$T_SERVE" ] || [ -z "$T_FILES" ]; then
      TOKENS_AGREE=0
      problem "a unit file sets no access token (TORLINK_API_TOKEN in $SERVE_UNIT, TORLINK_FILES_TOKEN in $FILES_UNIT). Fix: bittorrented rotate-token cannot add one; reinstall with: bittorrented install --reinstall"
    elif [ "$TOKEN_DISTINCT" -gt 1 ]; then
      TOKENS_AGREE=0
      problem "the access tokens in $SERVE_UNIT, $FILES_UNIT and the watchdog do not all match, so a restart by one of them changes which token works. Fix: bittorrented rotate-token (connected sites then need the new code)"
    fi
  fi

  # Does the running daemon accept the token the unit holds?
  AUTH=unknown
  N_DOWN=""
  N_SEED=""
  if [ "$HEALTH_OK" = 1 ] && [ -n "$T_SERVE" ]; then
    http GET "http://127.0.0.1:$SERVE_PORT/status" "$T_SERVE"
    case "$HTTP_CODE" in
      200)
        AUTH=ok
        t=$(parse_torrents "$HTTP_BODY")
        N_DOWN=$(count_lines "$t" "downloads$SEP")
        N_SEED=$(count_lines "$t" "seeds$SEP")
        ;;
      401 | 403)
        AUTH=rejected
        problem "the torlink answering on :$SERVE_PORT rejects the token in $SERVE_UNIT (HTTP $HTTP_CODE): a different process is answering, or the unit was edited and not restarted. Fix: bittorrented doctor, then bittorrented restart"
        ;;
      *) AUTH="http-$HTTP_CODE" ;;
    esac
  fi
  FILES_AUTH=unknown
  if [ -n "$T_FILES" ]; then
    http GET "http://127.0.0.1:$FILES_PORT/" "$T_FILES"
    case "$HTTP_CODE" in
      000)
        FILES_AUTH=down
        problem "nothing answers on the file server port :$FILES_PORT"
        ;;
      401 | 403)
        FILES_AUTH=rejected
        problem "the file server on :$FILES_PORT rejects the token in $FILES_UNIT (HTTP $HTTP_CODE). Fix: bittorrented doctor, then bittorrented restart"
        ;;
      *) FILES_AUTH=ok ;;
    esac
  fi

  # Downloads.
  DATA_RESOLVED=""
  DATA_FREE_KB=""
  DATA_EXISTS=0
  if [ -n "$DATA_DIR" ]; then
    if [ -d "$DATA_DIR" ]; then
      DATA_EXISTS=1
      DATA_RESOLVED=$(realpath -e -- "$DATA_DIR" 2>/dev/null || true)
      DATA_FREE_KB=$(df -k --output=avail -- "$DATA_DIR" 2>/dev/null | tail -n 1 | tr -d ' ' || true)
    else
      problem "the download directory $DATA_DIR does not exist (a symlink to a disk that is not mounted?)"
    fi
  elif [ "$HAVE_SERVE" = 1 ]; then
    problem "could not read the download directory (--to) from $SERVE_UNIT"
  fi
  if [ -n "$FILES_DIR" ] && [ -n "$DATA_DIR" ] && [ "$FILES_DIR" != "$DATA_DIR" ]; then
    problem "$SERVE_UNIT saves to $DATA_DIR but $FILES_UNIT serves $FILES_DIR"
  fi
  MOUNT_COND=$(dropin_value "$SERVE_UNIT" "$DATADIR_DROPIN" ConditionPathIsMountPoint)
  MEM_SERVE=$(dropin_value "$SERVE_UNIT" "$MEMORY_DROPIN" MemoryMax)
  MEM_FILES=$(dropin_value "$FILES_UNIT" "$MEMORY_DROPIN" MemoryMax)

  # Watchdog.
  if [ "$WD_EXISTS" = 0 ]; then
    problem "the watchdog $WATCHDOG is missing, so nothing restarts a torlink that stops answering. Fix: bittorrented doctor --fix"
  else
    if [ "$WD_PARSES" = 0 ]; then
      problem "the watchdog $WATCHDOG fails bash -n, so cron runs a broken script every five minutes. Fix: bittorrented doctor --fix (regenerates it, keeping a copy)"
    fi
    if [ "$WD_EXEC" = 0 ]; then
      problem "the watchdog $WATCHDOG is not executable, so its cron line does nothing. Fix: bittorrented doctor --fix"
    fi
  fi
  if [ "$CRON_WD" = 0 ]; then
    problem "the watchdog has no crontab line. Fix: bittorrented doctor --fix"
  fi
}

# ---- status ------------------------------------------------------------------

row() { printf '  %-12s %s\n' "$1" "$2"; }

owner_text() { # <state> <pid> <unit> <main pid>
  case "$1" in
    unit) printf 'PID %s, the unit' "$2" ;;
    squatter) printf 'PID %s, NOT the unit (MainPID %s): %s' "$2" "${4:-none}" "$(pid_args "$2")" ;;
    unmanaged) printf 'PID %s, running outside systemd: %s' "$2" "$(pid_args "$2")" ;;
    foreign) printf "another user's process" ;;
    *) printf 'nothing listening' ;;
  esac
}

jbool() { if [ "$1" = 1 ]; then printf true; else printf false; fi; }
jnum() { case "$1" in '' | *[!0-9]*) printf null ;; *) printf '%s' "$1" ;; esac; }
jstr() { if [ -n "$1" ]; then printf '"%s"' "$(json_q "$1")"; else printf null; fi; }

status_json() {
  local ok=1 first=1 p
  [ "${#PROBLEMS[@]}" -eq 0 ] || ok=0
  printf '{"installed":true,"ok":%s' "$(jbool "$ok")"
  printf ',"units":{"serve":{"name":"%s","exists":%s,"active":"%s","main_pid":%s}' \
    "$SERVE_UNIT" "$(jbool "$HAVE_SERVE")" "$S_ACTIVE" "$(jnum "$S_MAIN")"
  printf ',"files":{"name":"%s","exists":%s,"active":"%s","main_pid":%s}}' \
    "$FILES_UNIT" "$(jbool "$HAVE_FILES")" "$F_ACTIVE" "$(jnum "$F_MAIN")"
  printf ',"ports":{"source":"%s","serve":{"port":%s,"listener_pid":%s,"owner":"%s"}' \
    "$PORTS_FROM" "$SERVE_PORT" "$(jnum "$S_PID")" "$S_OWNER"
  printf ',"files":{"port":%s,"listener_pid":%s,"owner":"%s"}}' "$FILES_PORT" "$(jnum "$F_PID")" "$F_OWNER"
  printf ',"health":{"ok":%s,"version":%s}' "$(jbool "$HEALTH_OK")" "$(jstr "$HEALTH_VERSION")"
  printf ',"torrents":{"auth":"%s","downloads":%s,"seeds":%s}' "$AUTH" "$(jnum "$N_DOWN")" "$(jnum "$N_SEED")"
  printf ',"file_server":{"auth":"%s"}' "$FILES_AUTH"
  printf ',"data_dir":{"path":%s,"exists":%s,"resolves_to":%s,"free_kib":%s,"mount_condition":%s}' \
    "$(jstr "$DATA_DIR")" "$(jbool "$DATA_EXISTS")" "$(jstr "$DATA_RESOLVED")" "$(jnum "$DATA_FREE_KB")" "$(jstr "$MOUNT_COND")"
  printf ',"watchdog":{"path":%s,"exists":%s,"parses":%s,"executable":%s,"cron":%s}' \
    "$(jstr "$WATCHDOG")" "$(jbool "$WD_EXISTS")" "$(jbool "$WD_PARSES")" "$(jbool "$WD_EXEC")" "$(jbool "$CRON_WD")"
  printf ',"autoupdate":{"cron":%s}' "$(jbool "$CRON_UPD")"
  printf ',"token":{"agree":%s,"watchdog":"%s"}' "$(jbool "$TOKENS_AGREE")" "$WD_TOKEN"
  printf ',"memory":{"serve":%s,"files":%s}' "$(jstr "$MEM_SERVE")" "$(jstr "$MEM_FILES")"
  printf ',"problems":['
  for p in "${PROBLEMS[@]+"${PROBLEMS[@]}"}"; do
    [ "$first" = 1 ] || printf ','
    first=0
    printf '"%s"' "$(json_q "$p")"
  done
  printf ']}\n'
}

status_text() {
  local p
  say "torlink seedbox on $(hostname 2>/dev/null || uname -n)"
  row units "$SERVE_UNIT $S_ACTIVE, $FILES_UNIT $F_ACTIVE"
  row add-API ":$SERVE_PORT $(owner_text "$S_OWNER" "$S_PID" "$SERVE_UNIT" "$S_MAIN")"
  row "file server" ":$FILES_PORT $(owner_text "$F_OWNER" "$F_PID" "$FILES_UNIT" "$F_MAIN")"
  if [ "$PORTS_FROM" != units ]; then
    row "" "(ports read from the $PORTS_FROM, not from a unit file)"
  fi
  if [ "$HEALTH_OK" = 1 ]; then
    row health "ok, torlink ${HEALTH_VERSION:-of unknown version}"
  else
    row health "no answer"
  fi
  case "$AUTH" in
    ok) row torrents "$N_DOWN downloading or queued, $N_SEED seeding" ;;
    rejected) row torrents "the daemon rejects the unit's token" ;;
    *) row torrents "not read ($AUTH)" ;;
  esac
  if [ -n "$DATA_DIR" ]; then
    p=$DATA_DIR
    if [ -n "$DATA_RESOLVED" ] && [ "$DATA_RESOLVED" != "$DATA_DIR" ]; then p+=" -> $DATA_RESOLVED"; fi
    case "$DATA_FREE_KB" in '' | *[!0-9]*) ;; *) p+=" ($(hum_kb "$DATA_FREE_KB") free)" ;; esac
    [ "$DATA_EXISTS" = 1 ] || p+=" (MISSING)"
    row downloads "$p"
    if [ -n "$MOUNT_COND" ]; then row "" "starts only while $MOUNT_COND is mounted"; fi
  fi
  if [ "$WD_EXISTS" = 1 ]; then
    p="$WATCHDOG"
    if [ "$WD_PARSES" = 1 ]; then p+=" parses"; else p+=" FAILS bash -n"; fi
    [ "$WD_EXEC" = 1 ] || p+=", not executable"
    if [ "$CRON_WD" = 1 ]; then p+=", cron line present"; else p+=", NO cron line"; fi
    row watchdog "$p"
  else
    row watchdog "missing"
  fi
  if [ "$CRON_UPD" = 1 ]; then
    row auto-update "hourly cron line present"
  else
    row auto-update "no cron line (update by hand: torlnk update)"
  fi
  if [ "$NO_UNITS" = 1 ]; then
    row token "no unit files to compare"
  elif [ "$TOKENS_AGREE" = 1 ]; then
    case "$WD_TOKEN" in
      match) row token "serve unit, files unit and watchdog agree" ;;
      *) row token "serve unit and files unit agree (the watchdog holds none)" ;;
    esac
  else
    row token "MISMATCH between the units and the watchdog"
  fi
  if [ -n "$MEM_SERVE$MEM_FILES" ]; then
    row "memory cap" "${MEM_SERVE:-none} add-API, ${MEM_FILES:-none} file server"
  fi
  if [ "${#PROBLEMS[@]}" -eq 0 ]; then
    say "nothing wrong."
  else
    say ""
    say "${#PROBLEMS[@]} problem(s):"
    for p in "${PROBLEMS[@]}"; do say "  - $p"; done
  fi
}

cmd_status() {
  local json=0
  while [ $# -gt 0 ]; do
    case "$1" in --json) json=1 ;; *) die "status takes only --json" ;; esac
    shift
  done
  need curl ss ps systemctl
  inspect
  if [ "$INSTALLED" = 0 ]; then
    if [ "$json" = 1 ]; then
      say '{"installed":false,"ok":false,"problems":["torlink is not installed on this machine"]}'
    else
      say "torlink is not installed on this machine (no units, no watchdog, nothing answering on :$SERVE_PORT)."
      say "Set it up with: bittorrented install"
    fi
    return 3
  fi
  if [ "$json" = 1 ]; then status_json; else status_text; fi
  [ "${#PROBLEMS[@]}" -eq 0 ]
}

# ---- install -----------------------------------------------------------------

SETUP_FILE=""
cleanup_setup() { [ -z "$SETUP_FILE" ] || rm -f -- "$SETUP_FILE"; }

# BitTorrented's installer stops old daemons by killing every process whose
# command line matches `torli?nk`, sparing only its own ancestors. The stage of
# its own pipeline that reads its output is a sibling, not an ancestor, and that
# stage carries the installer's file name in its command line: saved as
# something-torlink.sh, the installer killed its own reader and died half way,
# after the old units were already removed. So the download gets a neutral name
# in $HOME and is run by that bare name from $HOME, which keeps every directory
# name out of the command line too.
run_upstream_installer() {
  local name="" i=0 rc=0
  need curl bash
  case "$INSTALL_URL" in https://*) ;; *) die "the installer URL must be https: $INSTALL_URL" ;; esac
  trap cleanup_setup EXIT
  while [ "$i" -lt 5 ]; do
    SETUP_FILE=$(mktemp "$HOME/.seedbox-setup.XXXXXXXX")
    name=${SETUP_FILE##*/}
    case "$name" in
      *torlink* | *torlnk*)
        rm -f -- "$SETUP_FILE"
        SETUP_FILE=""
        ;;
      *) break ;;
    esac
    i=$((i + 1))
  done
  [ -n "$SETUP_FILE" ] || die "could not make a scratch file in $HOME"
  say "downloading the installer from $INSTALL_URL"
  # To a file, never into a shell: a cut-off transfer must not run half a script.
  curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 -o "$SETUP_FILE" "$INSTALL_URL" \
    || die "could not download $INSTALL_URL"
  [ -s "$SETUP_FILE" ] || die "the installer came back empty"
  case "$(head -c 2 "$SETUP_FILE")" in '#!') ;; *) die "what $INSTALL_URL returned is not a script" ;; esac
  bash -n "$SETUP_FILE" 2>/dev/null || die "the downloaded installer does not parse; not running it"
  (
    cd "$HOME" || exit 1
    # The installer's own scratch files land in $TMPDIR and one of them is an
    # argument of its pipeline, so the same word must not be in that path.
    case "${TMPDIR:-}" in
      *torlink* | *torlnk*)
        TMPDIR=/tmp
        export TMPDIR
        ;;
    esac
    bash "./$name" </dev/null
  ) || rc=$?
  cleanup_setup
  SETUP_FILE=""
  trap - EXIT
  return "$rc"
}

# The installer's "stop old daemons" step reaches further than torlink. It
# disables every service unit whose `systemctl list-units` line, name or
# description, contains "torl" in any case, system and user, and deletes its
# unit file; and it kills every process whose command line matches torli?nk,
# apart from its own ancestors. A site called
# tutorlinkup, or a `journalctl -u torlink-serve -f` in another terminal, is hit
# the same as an old torlink. Prints what it would hit that is not torlink.
collateral() {
  local line unit lc pid ppid args anc=" $$ " up=$$ re='torli?nk'
  while IFS= read -r line; do
    unit=${line%%[[:space:]]*}
    lc=${line,,}
    case "$lc" in *torl*) ;; *) continue ;; esac
    case "$lc" in torlink* | torlnk*) continue ;; esac
    printf '  the unit %s would be disabled and its unit file deleted\n' "$unit"
  done < <(
    sc list-units --all --type=service --no-legend --plain 2>/dev/null || true
    systemctl list-units --all --type=service --no-legend --plain 2>/dev/null || true
  )
  while [ -n "$up" ] && [ "$up" -gt 1 ] 2>/dev/null; do
    up=$(ps -o ppid= -p "$up" 2>/dev/null | tr -d ' ' || true)
    [ -z "$up" ] || anc+="$up "
  done
  while read -r pid ppid args; do
    [[ "$args" =~ $re ]] || continue
    case "$args" in *torlnk* | *@profullstack/torlink* | */torlink/dist/*) continue ;; esac
    # Not this command's own chain, which the installer spares, nor the
    # short-lived children it has while this list is being made.
    case "$anc" in *" $pid "*) continue ;; esac
    if [ "$pid" = "$BASHPID" ] || [ "$ppid" = "$$" ] || [ "$ppid" = "$BASHPID" ]; then continue; fi
    printf '  PID %s would be killed: %s\n' "$pid" "$args"
  done < <(ps -eo pid=,ppid=,args= 2>/dev/null || true)
}

cmd_install() {
  local reinstall=0 allow=0 present="" p pid args hit
  while [ $# -gt 0 ]; do
    case "$1" in
      --reinstall) reinstall=1 ;;
      --allow-collateral) allow=1 ;;
      *) die "install takes --reinstall and --allow-collateral" ;;
    esac
    shift
  done
  need curl ss ps
  [ "$(uname -s)" = Linux ] || die "torlink's installer supports Linux only"
  inspect
  if [ "$HAVE_SERVE" = 1 ] || [ "$HAVE_FILES" = 1 ]; then
    present="its systemd units are in $UNIT_DIR"
  elif [ "$HEALTH_OK" = 1 ] && [ -n "$HEALTH_VERSION" ]; then
    present="torlink $HEALTH_VERSION answers on :$SERVE_PORT"
  elif [ "$INSTALLED" = 1 ]; then
    present="its watchdog or cron lines are here, though the units are missing"
  fi
  if [ -n "$present" ] && [ "$reinstall" = 0 ]; then
    say "torlink is already installed here: $present."
    say "The installer was not run. It removes the existing units and makes a new"
    say "access token, so every site connected to this seedbox would get 401 until"
    say "it was given the new connect code."
    say ""
    say "  bittorrented status         what is running and whether anything is wrong"
    say "  bittorrented code           this box's connect code, with the current token"
    say "  bittorrented rotate-token   a new token on purpose, without reinstalling"
    if [ "$HAVE_SERVE" = 0 ] || [ "$HAVE_FILES" = 0 ]; then
      say "  bittorrented doctor --fix   rebuild the missing units, keeping the token"
    fi
    say ""
    say "To run the installer anyway: bittorrented install --reinstall"
    return 0
  fi
  # The installer always uses 9161 and 9160, and frees them by killing whatever
  # listens there, torlink or not.
  for p in "$DEFAULT_SERVE_PORT" "$DEFAULT_FILES_PORT"; do
    port_bound "$p" || continue
    pid=$(listener_pid "$p")
    args="a process of another user"
    [ -z "$pid" ] || args=$(pid_args "$pid")
    case "$args" in
      *torlnk* | *torlink*) ;;
      *)
        die "port $p is held by something that is not torlink (PID ${pid:-unknown}: ${args:-unknown}). The installer always sets torlink up on $DEFAULT_SERVE_PORT and $DEFAULT_FILES_PORT and frees them by killing whatever listens there, so it was not run. Move or stop that service first."
        ;;
    esac
  done
  hit=$(collateral)
  if [ -n "$hit" ]; then
    warn "The installer stops everything it takes for an old torlink: units whose name"
    warn "or description contains torl, and processes whose command line contains"
    warn "torlink or torlnk."
    warn "On this machine that is more than torlink:"
    printf '%s\n' "$hit" >&2
    if [ "$allow" = 0 ]; then
      die "the installer was not run. Stop or rename those first, or accept losing them with: bittorrented install --allow-collateral"
    fi
    warn "--allow-collateral: going ahead anyway."
  fi
  if [ -n "$present" ]; then
    warn "Reinstalling removes the torlink units and makes a NEW access token."
    warn "Every site connected to this seedbox gets 401 until you give it the new"
    warn "connect code the installer prints. To keep the token, stop now (Ctrl-C)"
    warn "and use: bittorrented doctor --fix, or bittorrented restart."
    if [ "$SERVE_PORT" != "$DEFAULT_SERVE_PORT" ] || [ "$FILES_PORT" != "$DEFAULT_FILES_PORT" ]; then
      warn "This box runs torlink on :$SERVE_PORT and :$FILES_PORT. The installer always uses"
      warn ":$DEFAULT_SERVE_PORT and :$DEFAULT_FILES_PORT, so the ports change as well."
    fi
    warn "It also stops every process whose command line contains torlink or torlnk."
  fi
  if run_upstream_installer; then
    say ""
    say "Manage this seedbox with: bittorrented status | code | ls | logs | doctor"
  else
    die "the installer did not finish (see above). Check what is left with: bittorrented status"
  fi
}

# ---- code, restart, logs -----------------------------------------------------

cmd_code() {
  local host="" tok
  while [ $# -gt 0 ]; do
    case "$1" in
      --host)
        [ $# -ge 2 ] || die "--host needs an address"
        host=$2
        shift
        ;;
      --host=*) host=${1#--host=} ;;
      *) die "code takes only --host <address>" ;;
    esac
    shift
  done
  need curl base64
  need_units
  tok=$(unit_token "$SERVE_FILE" API)
  [ -n "$tok" ] || die "no access token in $SERVE_FILE"
  if [ "$tok" != "$(unit_token "$FILES_FILE" FILES)" ]; then
    warn "the two units hold different tokens; this code only works for the add-API. See: bittorrented status"
  fi
  resolve_host "$host" || die "could not work out this machine's public address. Pass --host <address> or set BT_HOST."
  note "This code holds the access token of this seedbox: treat it like a password."
  note "Paste it at https://bittorrented.com/seedboxes (Quick start, Connect with a code)."
  say "$(build_code "$RESOLVED_HOST" "$tok")"
}

restart_units() {
  sc reset-failed "$SERVE_UNIT" "$FILES_UNIT" >/dev/null 2>&1 || true
  sc restart "$SERVE_UNIT" "$FILES_UNIT"
  wait_health "$SERVE_PORT" 30
}

cmd_restart() {
  need curl systemctl
  need_units
  if restart_units; then
    say "restarted; the add-API answers on :$SERVE_PORT (torlink ${HEALTH_VERSION:-unknown})."
  else
    die "restarted the units but nothing answers /health on :$SERVE_PORT after 30s. See: bittorrented status, bittorrented logs"
  fi
}

cmd_logs() {
  local follow=0 n=100
  while [ $# -gt 0 ]; do
    case "$1" in
      -f | --follow) follow=1 ;;
      -n)
        [ $# -ge 2 ] || die "-n needs a number"
        n=$2
        shift
        ;;
      -n*) n=${1#-n} ;;
      *) die "logs takes -f and -n <lines>" ;;
    esac
    shift
  done
  case "$n" in '' | *[!0-9]*) die "-n needs a number" ;; esac
  need journalctl
  if [ "$follow" = 1 ]; then
    exec journalctl --user -u "$SERVE_UNIT" -u "$FILES_UNIT" -n "$n" -f
  fi
  exec journalctl --user -u "$SERVE_UNIT" -u "$FILES_UNIT" -n "$n" --no-pager
}

# ---- torrents ----------------------------------------------------------------

api_token() {
  need curl
  need_units
  API_TOKEN=$(unit_token "$SERVE_FILE" API)
  [ -n "$API_TOKEN" ] || die "no access token in $SERVE_FILE"
}

api_fail() { # <what>
  case "$HTTP_CODE" in
    000) die "$1: nothing answers on :$SERVE_PORT. See: bittorrented status" ;;
    401 | 403) die "$1: the daemon on :$SERVE_PORT rejects the token in $SERVE_UNIT. See: bittorrented status" ;;
    *) die "$1: torlink answered HTTP $HTTP_CODE: $HTTP_BODY" ;;
  esac
}

percent() { # torlink reports progress as a fraction of 1
  local re='^0?\.([0-9]{1,2})'
  if [ "$1" = 1 ] || [ "$1" = 1.0 ]; then
    printf '100%%'
  elif [[ "$1" =~ $re ]]; then
    printf '%s%%' "$((10#$(printf '%-2s' "${BASH_REMATCH[1]}" | tr ' ' 0)))"
  elif [ -z "$1" ]; then
    printf -- '-'
  else
    printf '%s' "$1"
  fi
}

cmd_ls() {
  local json=0 rows section id st prog peers name
  while [ $# -gt 0 ]; do
    case "$1" in --json) json=1 ;; *) die "ls takes only --json" ;; esac
    shift
  done
  api_token
  http GET "http://127.0.0.1:$SERVE_PORT/status" "$API_TOKEN"
  [ "$HTTP_CODE" = 200 ] || api_fail "could not list torrents"
  if [ "$json" = 1 ]; then
    say "$HTTP_BODY"
    return 0
  fi
  rows=$(parse_torrents "$HTTP_BODY")
  if [ -z "$rows" ]; then
    say "no torrents."
    return 0
  fi
  printf '%-12s %-5s %-5s %-40s %s\n' STATE DONE PEERS INFOHASH NAME
  while IFS=$SEP read -r section id st prog peers name; do
    [ -n "$section" ] || continue
    if [ "$section" = seeds ]; then prog=1; fi
    printf '%-12s %-5s %-5s %-40s %s\n' "${st:--}" "$(percent "$prog")" "${peers:--}" "${id:--}" "$name"
  done <<<"$rows"
}

cmd_add() {
  local m=${1:-} re_hash='^[0-9A-Fa-f]{40}$' re_out='"outcome"[[:space:]]*:[[:space:]]*"([^"]+)"'
  [ $# -eq 1 ] || die "usage: bittorrented add <magnet link or 40-character info hash>"
  case "$m" in
    magnet:\?*) ;;
    *) [[ "$m" =~ $re_hash ]] || die "that is neither a magnet link nor a 40-character info hash" ;;
  esac
  case "$m" in *[[:cntrl:]]*) die "the magnet link holds control characters" ;; esac
  api_token
  http POST "http://127.0.0.1:$SERVE_PORT/add" "$API_TOKEN" "{\"magnet\":\"$(json_q "$m")\"}"
  [ "$HTTP_CODE" = 200 ] || api_fail "could not add it"
  if [[ "$HTTP_BODY" =~ $re_out ]] && [ "${BASH_REMATCH[1]}" = duplicate ]; then
    say "already on this seedbox; torlink is tracking it."
  else
    say "added. It downloads into $DATA_DIR. Follow it with: bittorrented ls"
  fi
}

cmd_rm() {
  local id=${1:-} re_hash='^[0-9a-f]{40}$'
  [ $# -eq 1 ] || die "usage: bittorrented rm <info hash> (the INFOHASH column of bittorrented ls)"
  id=$(printf '%s' "$id" | tr 'A-F' 'a-f')
  [[ "$id" =~ $re_hash ]] || die "an info hash is 40 hex characters (the INFOHASH column of bittorrented ls)"
  api_token
  http POST "http://127.0.0.1:$SERVE_PORT/control" "$API_TOKEN" "{\"id\":\"$id\",\"action\":\"remove\"}"
  case "$HTTP_CODE" in
    200) say "removed from torlink. Its files were not deleted; they are still in $DATA_DIR." ;;
    404) die "torlink has no torrent $id (see: bittorrented ls)" ;;
    *) api_fail "could not remove it" ;;
  esac
}

# ---- rotate-token ------------------------------------------------------------

# Literal replace, no pattern matching: the token is data, not a regex.
replace_in_file() { # <file> <old> <new>
  local content
  content=$(cat -- "$1")
  content=${content//"$2"/"$3"}
  write_file "$1" "$content"
}

file_has() { # <file> <text>
  local content
  content=$(cat -- "$1")
  case "$content" in *"$2"*) return 0 ;; esac
  return 1
}

cmd_rotate_token() {
  local new old olds f files=() backups=() i still=0 re_tok='^[A-Za-z0-9_-]{8,256}$'
  [ $# -eq 0 ] || die "rotate-token takes no arguments"
  need curl systemctl base64 ss
  need_units
  olds=$({
    file_tokens "$SERVE_FILE"
    file_tokens "$FILES_FILE"
    file_tokens "$WATCHDOG"
  } | LC_ALL=C sort -u)
  [ -n "$(unit_token "$SERVE_FILE" API)" ] || die "no access token in $SERVE_FILE to replace; reinstall with: bittorrented install --reinstall"
  [ -n "$(unit_token "$FILES_FILE" FILES)" ] || die "no access token in $FILES_FILE to replace; reinstall with: bittorrented install --reinstall"
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    [[ "$old" =~ $re_tok ]] || die "a token in the unit files or the watchdog is not a plain token (letters, digits, - and _, 8 or more), so it cannot be replaced safely. Edit the three files by hand."
  done <<<"$olds"

  # A stray process on a port would go on answering with the old token after
  # the units restart. Find that out before any file is touched.
  port_owner "$SERVE_PORT" "$SERVE_UNIT" 1
  case "$PO_STATE" in
    squatter | foreign) die "something that is not $SERVE_UNIT holds :$SERVE_PORT (PID ${PO_PID:-unknown}), and it would keep answering with the old token. Nothing was changed. Fix that first: bittorrented doctor --fix" ;;
  esac
  port_owner "$FILES_PORT" "$FILES_UNIT" 1
  case "$PO_STATE" in
    squatter | foreign) die "something that is not $FILES_UNIT holds :$FILES_PORT (PID ${PO_PID:-unknown}), and it would keep answering with the old token. Nothing was changed. Fix that first: bittorrented doctor --fix" ;;
  esac

  warn "Rotating the access token. Every site connected to this seedbox gets 401"
  warn "until it is given the new connect code printed at the end."
  # Same shape as the installer's: 24 random bytes as base64url, no padding.
  new=$(head -c 24 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')
  [[ "$new" =~ $re_tok ]] || die "could not make a new token"

  files=("$SERVE_FILE" "$FILES_FILE")
  [ ! -f "$WATCHDOG" ] || files+=("$WATCHDOG")
  for f in "${files[@]}"; do backups+=("$(backup "$f")"); done
  for f in "${files[@]}"; do
    while IFS= read -r old; do
      [ -n "$old" ] || continue
      replace_in_file "$f" "$old" "$new"
    done <<<"$olds"
  done
  # Nothing has been restarted yet: if an old token survived anywhere, put the
  # files back rather than leave the three disagreeing.
  for f in "${files[@]}"; do
    while IFS= read -r old; do
      [ -n "$old" ] || continue
      if file_has "$f" "$old"; then still=1; fi
    done <<<"$olds"
  done
  # And each file must now hold exactly the new token, whole: one old token
  # that was the start of another would otherwise leave a mangled value behind.
  [ "$(file_tokens "$SERVE_FILE")" = "$new" ] || still=1
  [ "$(file_tokens "$FILES_FILE")" = "$new" ] || still=1
  if [ -f "$WATCHDOG" ] && [ -n "$(file_tokens "$WATCHDOG")" ] && [ "$(file_tokens "$WATCHDOG")" != "$new" ]; then still=1; fi
  if [ -f "$WATCHDOG" ] && ! bash -n "$WATCHDOG" 2>/dev/null; then
    warn "the watchdog did not parse before this either; fix it with: bittorrented doctor --fix"
  fi
  if [ "$still" = 1 ]; then
    i=0
    for f in "${files[@]}"; do
      cp -p -- "${backups[$i]}" "$f"
      i=$((i + 1))
    done
    die "the old token could not be replaced everywhere; the three files were put back as they were"
  fi
  note "new token written to $SERVE_UNIT, $FILES_UNIT$([ ! -f "$WATCHDOG" ] || printf ' and the watchdog') (copies of the old files end in .bak-<time>)."

  sc daemon-reload
  restart_units || die "the units were restarted with the new token but nothing answers /health on :$SERVE_PORT. See: bittorrented status, bittorrented logs"
  http GET "http://127.0.0.1:$SERVE_PORT/status" "$new"
  [ "$HTTP_CODE" = 200 ] || die "the daemon on :$SERVE_PORT does not accept the new token (HTTP $HTTP_CODE): a different process is answering there. See: bittorrented doctor"
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    http GET "http://127.0.0.1:$SERVE_PORT/status" "$old"
    case "$HTTP_CODE" in
      401 | 403) ;;
      *) die "the daemon on :$SERVE_PORT still accepts an old token (HTTP $HTTP_CODE): a process that was not restarted is answering there. See: bittorrented doctor" ;;
    esac
  done <<<"$olds"
  http GET "http://127.0.0.1:$FILES_PORT/" "$new"
  case "$HTTP_CODE" in
    000 | 401 | 403) die "the file server on :$FILES_PORT does not accept the new token (HTTP $HTTP_CODE). See: bittorrented status" ;;
  esac
  note "verified: the old token gets 401 and the new one 200."
  if ! resolve_host ""; then
    warn "the token is rotated, but this machine's public address could not be worked out, so no connect code was printed. Get it with: bittorrented code --host <address>"
    return 0
  fi
  new=$(build_code "$RESOLVED_HOST" "$new")
  save_code "$new"
  note "The new connect code (it holds the token: treat it like a password)."
  note "Give it to every site that uses this seedbox, at https://bittorrented.com/seedboxes:"
  say "$new"
}

# ---- drop-ins and the watchdog -----------------------------------------------

write_dropin() { # <unit> <drop-in file> <content>
  local d="$UNIT_DIR/$1.d"
  mkdir -p "$d"
  if [ -f "$d/$2" ]; then backup "$d/$2" >/dev/null; fi
  write_file "$d/$2" "$3"
  chmod 644 "$d/$2"
}

remove_dropin() { # <unit> <drop-in file>
  local f="$UNIT_DIR/$1.d/$2"
  if [ -f "$f" ]; then
    # systemd reads only *.conf from a drop-in directory, so the copy is inert.
    mv -f -- "$f" "$(fresh_name "$f.bak-$(now)")"
  fi
}

guard_line() { # <mount point>
  printf '%s' "bt_m=0; while read -r _ _ _ _ bt_p _; do [ \"\$bt_p\" = \"$1\" ] && bt_m=1; done </proc/self/mountinfo; [ \"\$bt_m\" = 1 ] || exit 0 $GUARD_MARK: leave torlink stopped while the downloads disk is not mounted"
}

# Put the mount guard on the watchdog's second line, or take it off. Without it
# the installer's watchdog falls back to a bare `torlnk --daemon` when the unit
# will not start, which is exactly a torlink running against an unmounted disk.
set_watchdog_guard() { # <mount point, or empty to remove>
  local line new="" first=1 b
  [ -f "$WATCHDOG" ] || return 0
  if ! bash -n "$WATCHDOG" 2>/dev/null; then
    warn "the watchdog does not parse, so its mount guard was left alone. Fix: bittorrented doctor --fix"
    return 0
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in *"$GUARD_MARK"*) continue ;; esac
    new+="$line"$'\n'
    if [ "$first" = 1 ]; then
      first=0
      [ -z "$1" ] || new+="$(guard_line "$1")"$'\n'
    fi
  done <"$WATCHDOG"
  if [ "${new%$'\n'}" = "$(cat -- "$WATCHDOG")" ]; then return 0; fi
  b=$(backup "$WATCHDOG")
  write_file "$WATCHDOG" "${new%$'\n'}"
  if ! bash -n "$WATCHDOG" 2>/dev/null; then
    cp -p -- "$b" "$WATCHDOG"
    warn "adding the mount guard broke the watchdog, so it was put back as it was"
  fi
}

# Make torlink start only while <mount point> is mounted, or lift that.
apply_mount_condition() { # <mount point, or empty>
  local text
  if [ -n "$1" ]; then
    text="# Written by \`bittorrented data-dir\`. Downloads live on this disk; without it
# mounted torlink would fill the directory underneath, on the system disk.
[Unit]
ConditionPathIsMountPoint=$1"
    write_dropin "$SERVE_UNIT" "$DATADIR_DROPIN" "$text"
    write_dropin "$FILES_UNIT" "$DATADIR_DROPIN" "$text"
  else
    remove_dropin "$SERVE_UNIT" "$DATADIR_DROPIN"
    remove_dropin "$FILES_UNIT" "$DATADIR_DROPIN"
  fi
  set_watchdog_guard "$1"
}

unit_path_env() {
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" =~ $RE_ENV_PATH ]]; then
      printf '%s' "${BASH_REMATCH[1]}"
      return 0
    fi
  done <"$SERVE_FILE"
  printf '%s' "$HOME/.local/bin:$HOME/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin"
}

# A fresh watchdog. Unlike the installer's it never starts torlink itself: when
# the units will not come up it leaves them down. The installer's fallback, a
# bare `torlnk --daemon`, is what ends up holding the port against the unit.
write_watchdog() {
  local mp text
  mp=$(dropin_value "$SERVE_UNIT" "$DATADIR_DROPIN" ConditionPathIsMountPoint)
  text="#!/usr/bin/env bash"
  [ -z "$mp" ] || text+=$'\n'"$(guard_line "$mp")"
  text+="
# Written by \`bittorrented doctor --fix\` (c0mpute plugin). Restarts the torlink
# units when the add-API stops answering. It holds no token and starts no
# process of its own: systemd owns torlink.
export PATH=\"$(unit_path_env)\"
# cron has no login session, so point systemctl at the lingering user manager.
export XDG_RUNTIME_DIR=\"/run/user/\$(id -u)\"
export DBUS_SESSION_BUS_ADDRESS=\"unix:path=/run/user/\$(id -u)/bus\"
curl -fsS -m 5 \"http://127.0.0.1:$SERVE_PORT/health\" >/dev/null 2>&1 && exit 0
echo \"\$(date -Is) /health did not answer on $SERVE_PORT, restarting torlink\" >> \"\$HOME/.torlnk-watchdog.log\"
systemctl --user reset-failed $SERVE_UNIT $FILES_UNIT >/dev/null 2>&1 || true
systemctl --user restart $SERVE_UNIT $FILES_UNIT >/dev/null 2>&1 || true"
  if [ -f "$WATCHDOG" ]; then
    say "  kept the old watchdog as $(backup "$WATCHDOG")"
  fi
  write_file "$WATCHDOG" "$text"
  chmod 755 "$WATCHDOG"
  bash -n "$WATCHDOG" || die "the regenerated watchdog does not parse; this is a bug in bittorrented"
}

crontab_backup() {
  local b
  mkdir -p "$CONF_DIR"
  b=$(fresh_name "$CONF_DIR/crontab.bak-$(now)")
  write_file "$b" "$CRON_TEXT"
  printf '%s' "$b"
}

drop_lines() { # <marker>... ; stdin to stdout without the lines holding a marker
  local line m keep
  while IFS= read -r line || [ -n "$line" ]; do
    keep=1
    for m in "$@"; do
      case "$line" in *"$m"*) keep=0 ;; esac
    done
    [ "$keep" = 0 ] || printf '%s\n' "$line"
  done
}

# ---- data-dir ----------------------------------------------------------------

mount_of() { stat -c %m -- "$1"; }

dir_empty() {
  local e
  for e in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    if [ -e "$e" ] || [ -L "$e" ]; then return 1; fi
  done
  return 0
}

# Every regular file under a directory as "<bytes><TAB><relative path>", sorted.
list_tree() { # <dir>
  (
    cd -- "$1" || exit 1
    shopt -s globstar dotglob nullglob
    batch=()
    flush() {
      [ "${#batch[@]}" -eq 0 ] || stat -c '%s	%n' -- "${batch[@]}"
      batch=()
    }
    for f in **; do
      if [ -f "$f" ] && [ ! -L "$f" ]; then
        batch+=("$f")
        [ "${#batch[@]}" -lt 500 ] || flush
      fi
    done
    flush
  ) | LC_ALL=C sort
}

# Files of <src> that are absent from <dst> or a different size there.
tree_missing() { # <src> <dst>
  LC_ALL=C comm -23 <(list_tree "$1") <(list_tree "$2")
}

DD_STOPPED=0
DD_WD_PAUSED=0
dd_cleanup() {
  if [ "$DD_WD_PAUSED" = 1 ]; then
    chmod +x "$WATCHDOG" 2>/dev/null || true
    DD_WD_PAUSED=0
  fi
  if [ "$DD_STOPPED" = 1 ]; then
    DD_STOPPED=0
    warn "starting torlink again"
    sc start "$SERVE_UNIT" "$FILES_UNIT" >/dev/null 2>&1 || warn "could not start the units; run: bittorrented restart"
  fi
}

cmd_data_dir() {
  local target=${1:-} src dst need_kb have_kb done_kb missing line rel i old prev_mp home_mp dst_mp new_mp="" was_link=0
  [ $# -eq 1 ] || die "usage: bittorrented data-dir <absolute path of the new, empty download directory>"
  need curl systemctl ss
  need_units
  case "$target" in /*) ;; *) die "give an absolute path" ;; esac
  [ -n "$DATA_DIR" ] || die "could not read the download directory (--to) from $SERVE_FILE"
  [ -d "$DATA_DIR" ] || die "the current download directory $DATA_DIR does not exist"
  [ ! -L "$DATA_DIR" ] || was_link=1
  src=$(realpath -e -- "$DATA_DIR")
  mkdir -p -- "$target" || die "could not create $target"
  dst=$(realpath -e -- "$target")
  if [ "$src" = "$dst" ]; then
    say "downloads already live in $dst."
    return 0
  fi
  case "$dst/" in "$src"/*) die "$dst is inside the current download directory" ;; esac
  case "$src/" in "$dst"/*) die "the current download directory is inside $dst" ;; esac
  [ -w "$dst" ] || die "$dst is not writable by $(id -un)"
  if ! dir_empty "$dst"; then
    if [ -f "$MOVE_STATE" ] && [ "$(cat -- "$MOVE_STATE")" = "$dst" ]; then
      say "carrying on with the move into $dst that was started earlier."
    else
      die "$dst is not empty. Give a new or empty directory, so nothing already there is mixed in with the downloads."
    fi
  fi
  need_kb=$(du -sk -- "$src" | cut -f1)
  have_kb=$(df -k --output=avail -- "$dst" | tail -n 1 | tr -d ' ')
  done_kb=$(du -sk -- "$dst" | cut -f1)
  if [ $((have_kb + done_kb)) -lt "$need_kb" ]; then
    die "not enough room: the downloads take $(hum_kb "$need_kb") and $dst has $(hum_kb "$have_kb") free. Nothing was changed."
  fi
  mkdir -p "$CONF_DIR"
  printf '%s\n' "$dst" >"$MOVE_STATE"

  say "1/6 copying $(hum_kb "$need_kb") from $src to $dst while torlink keeps running"
  # torlink is still writing, so a file may change or vanish under cp here.
  # That is not fatal: the sync after the stop is the one that has to succeed.
  cp -au -- "$src/." "$dst/" || warn "some files could not be copied while torlink was running; the final sync will try them again"

  say "2/6 stopping torlink for the final sync"
  trap dd_cleanup EXIT
  # The watchdog's cron line would restart torlink in the middle of the sync.
  if [ -x "$WATCHDOG" ]; then
    chmod -x "$WATCHDOG"
    DD_WD_PAUSED=1
  fi
  DD_STOPPED=1
  sc stop "$SERVE_UNIT" "$FILES_UNIT"
  i=0
  while port_bound "$SERVE_PORT" && [ "$i" -lt 20 ]; do
    sleep 1
    i=$((i + 1))
  done
  if port_bound "$SERVE_PORT"; then
    die "something still holds :$SERVE_PORT after the units stopped, so the downloads may still be changing. Nothing was switched. See: bittorrented doctor"
  fi

  say "3/6 final sync"
  cp -au -- "$src/." "$dst/" || die "the final sync failed. Nothing was switched."

  say "4/6 comparing every file's name and size"
  missing=$(tree_missing "$src" "$dst")
  if [ -n "$missing" ]; then
    # A file cut short by an interrupted earlier run is newer than its source,
    # so the sync skips it. Copy those again outright, once.
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      rel=${line#*$'\t'}
      mkdir -p -- "$(dirname -- "$dst/$rel")"
      cp -a --remove-destination -- "$src/$rel" "$dst/$rel" || true
    done <<<"$missing"
    missing=$(tree_missing "$src" "$dst")
  fi
  if [ -n "$missing" ]; then
    line=${missing%%$'\n'*}
    die "the copy does not match the original: $(count_lines "$missing" "") file(s) are missing from $dst or a different size there (first: ${line#*$'\t'}). Nothing was switched; the downloads are still in $src."
  fi

  say "5/6 switching $DATA_DIR over"
  prev_mp=$(dropin_value "$SERVE_UNIT" "$DATADIR_DROPIN" ConditionPathIsMountPoint)
  old=$(fresh_name "$DATA_DIR.old-$(now)")
  mv -T -- "$DATA_DIR" "$old" || die "could not rename $DATA_DIR. Nothing was switched."
  if ! ln -s -- "$dst" "$DATA_DIR"; then
    mv -T -- "$old" "$DATA_DIR"
    die "could not create the symlink $DATA_DIR. Nothing was switched."
  fi
  home_mp=$(mount_of "$HOME")
  dst_mp=$(mount_of "$dst")
  if [ "$dst_mp" != "$home_mp" ] && [ "$dst_mp" != / ]; then
    case "$dst_mp" in
      *[!A-Za-z0-9/._+@:-]*)
        warn "the mount point $dst_mp has unusual characters, so no mount condition was written. Add ConditionPathIsMountPoint to both units by hand."
        ;;
      *) new_mp=$dst_mp ;;
    esac
  fi
  apply_mount_condition "$new_mp"
  sc daemon-reload

  say "6/6 starting torlink"
  if [ "$DD_WD_PAUSED" = 1 ]; then
    chmod +x "$WATCHDOG"
    DD_WD_PAUSED=0
  fi
  DD_STOPPED=0
  sc reset-failed "$SERVE_UNIT" "$FILES_UNIT" >/dev/null 2>&1 || true
  sc start "$SERVE_UNIT" "$FILES_UNIT" || true
  if ! wait_health "$SERVE_PORT" 30; then
    warn "torlink did not come up on the new directory; putting everything back"
    sc stop "$SERVE_UNIT" "$FILES_UNIT" >/dev/null 2>&1 || true
    rm -f -- "$DATA_DIR"
    mv -T -- "$old" "$DATA_DIR"
    apply_mount_condition "$prev_mp"
    sc daemon-reload
    sc start "$SERVE_UNIT" "$FILES_UNIT" || true
    trap - EXIT
    die "the move was undone: $DATA_DIR is the original again and the copy is still in $dst. See: bittorrented status, bittorrented logs"
  fi
  trap - EXIT
  rm -f -- "$MOVE_STATE"
  say ""
  say "Downloads now live in $dst; $DATA_DIR is a symlink to it."
  if [ -n "$new_mp" ]; then
    say "torlink only starts while $new_mp is mounted (ConditionPathIsMountPoint in both units, and a guard in the watchdog)."
  fi
  if [ "$was_link" = 1 ]; then
    say "The previous directory $src was left as it is, and the previous symlink is kept as $old."
    say "Once you have checked the new copy:  rm -rf \"$src\" && rm \"$old\""
  else
    say "The original is kept as $old."
    say "Once you have checked the new copy:  rm -rf \"$old\""
  fi
}

# ---- limit -------------------------------------------------------------------

size_mib() { # 450M, 2G, 524288K or plain bytes -> MiB
  local re='^([0-9]+)([KMGT]?)$' n
  [[ "$1" =~ $re ]] || return 1
  n=${BASH_REMATCH[1]}
  case "${BASH_REMATCH[2]}" in
    K) printf '%s' "$((n / 1024))" ;;
    M) printf '%s' "$n" ;;
    G) printf '%s' "$((n * 1024))" ;;
    T) printf '%s' "$((n * 1024 * 1024))" ;;
    *) printf '%s' "$((n / 1048576))" ;;
  esac
}

cmd_limit() {
  local mem="" fmem="" clear=0 m fm text got
  while [ $# -gt 0 ]; do
    case "$1" in
      --memory)
        [ $# -ge 2 ] || die "--memory needs a size such as 450M"
        mem=$2
        shift
        ;;
      --memory=*) mem=${1#--memory=} ;;
      --files-memory)
        [ $# -ge 2 ] || die "--files-memory needs a size such as 150M"
        fmem=$2
        shift
        ;;
      --files-memory=*) fmem=${1#--files-memory=} ;;
      --clear) clear=1 ;;
      *) die "usage: bittorrented limit --memory 450M [--files-memory 150M] | bittorrented limit --clear" ;;
    esac
    shift
  done
  need curl systemctl
  need_units
  if [ "$clear" = 1 ]; then
    remove_dropin "$SERVE_UNIT" "$MEMORY_DROPIN"
    remove_dropin "$FILES_UNIT" "$MEMORY_DROPIN"
    sc daemon-reload
    restart_units || die "the caps were removed but nothing answers /health on :$SERVE_PORT. See: bittorrented status"
    say "memory caps removed; both units restarted."
    return 0
  fi
  if [ -z "$mem" ]; then
    m=$(dropin_value "$SERVE_UNIT" "$MEMORY_DROPIN" MemoryMax)
    fm=$(dropin_value "$FILES_UNIT" "$MEMORY_DROPIN" MemoryMax)
    say "add-API: ${m:-no cap}; file server: ${fm:-no cap}. Set one with: bittorrented limit --memory 450M"
    return 0
  fi
  m=$(size_mib "$mem") || die "sizes look like 450M or 2G"
  [ "$m" -ge 128 ] || die "under 128M torlink, a Node process, does not stay up"
  if [ -n "$fmem" ]; then
    fm=$(size_mib "$fmem") || die "sizes look like 150M or 1G"
    [ "$fm" -ge 64 ] || die "under 64M the file server does not stay up"
  else
    # The file server only streams finished files: a third of the add-API's
    # cap, and never under 96M, which a Node process needs to start.
    fm=$((m / 3))
    [ "$fm" -ge 96 ] || fm=96
    [ "$fm" -le "$m" ] || fm=$m
  fi
  text="# Written by \`bittorrented limit\`. Past this the kernel kills the unit and
# systemd restarts it, instead of the whole box running out of memory.
[Service]
MemoryMax=${m}M"
  write_dropin "$SERVE_UNIT" "$MEMORY_DROPIN" "$text"
  write_dropin "$FILES_UNIT" "$MEMORY_DROPIN" "${text%MemoryMax=*}MemoryMax=${fm}M"
  sc daemon-reload
  restart_units || die "the caps were written but nothing answers /health on :$SERVE_PORT after the restart. If the cap is too small: bittorrented limit --clear"
  got=$(sc show -p MemoryMax --value "$SERVE_UNIT" 2>/dev/null || true)
  if [ "$got" = infinity ] || [ -z "$got" ]; then
    warn "systemd did not apply the cap (MemoryMax reads ${got:-nothing}): the memory controller is not delegated to user units on this box."
  fi
  say "memory capped: add-API ${m}M, file server ${fm}M; both units restarted. Remove with: bittorrented limit --clear"
}

# ---- doctor ------------------------------------------------------------------

# Stop a process that holds one of torlink's ports. Only ever one whose command
# line contains `torlnk` and that is not the unit's own process.
kill_squatter() { # <pid> <unit>
  local args main i=0
  args=$(pid_args "$1")
  main=$(unit_main_pid "$2")
  case "$args" in
    *torlnk*) ;;
    *)
      warn "PID $1 holds the port, but its command line does not contain torlnk, so it was not touched: ${args:-unknown}"
      return 1
      ;;
  esac
  if [ -n "$main" ] && [ "$1" = "$main" ]; then
    warn "PID $1 is $2's own process; not touched"
    return 1
  fi
  kill "$1" 2>/dev/null || true
  while kill -0 "$1" 2>/dev/null && [ "$i" -lt 10 ]; do
    sleep 1
    i=$((i + 1))
  done
  if kill -0 "$1" 2>/dev/null; then
    kill -KILL "$1" 2>/dev/null || true
    sleep 1
  fi
  ! kill -0 "$1" 2>/dev/null
}

# Recreate both units from what the installer's watchdog holds: the token, the
# PATH and the two command lines. The token stays the same, so connected sites
# keep working.
rebuild_units() {
  local line tok="" path="" serve_cmd="" files_cmd="" bin re_bin='^"?(/[^"[:space:]]+)"?[[:space:]]+(serve|files)[[:space:]]' re_tok='^[A-Za-z0-9_-]{8,256}$' re_path='^export PATH="([^"]*)"' unit
  [ -f "$WATCHDOG" ] || {
    warn "there is no watchdog to rebuild the units from. Reinstall with: bittorrented install --reinstall (new token)"
    return 1
  }
  tok=$(file_tokens "$WATCHDOG")
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in \#*) continue ;; esac
    if [[ "$line" =~ $re_path ]]; then path="${BASH_REMATCH[1]}"; fi
    case "$line" in
      *" serve "*--daemon*) serve_cmd=${line%%--daemon*} ;;
      *" files "*--daemon*) files_cmd=${line%%--daemon*} ;;
    esac
  done <"$WATCHDOG"
  serve_cmd=${serve_cmd%"${serve_cmd##*[![:space:]]}"}
  files_cmd=${files_cmd%"${files_cmd##*[![:space:]]}"}
  if ! [[ "$tok" =~ $re_tok ]] || [ -z "$serve_cmd" ] || [ -z "$files_cmd" ] || [ -z "$path" ]; then
    warn "the watchdog does not hold a token and both command lines, so the units cannot be rebuilt from it. Reinstall with: bittorrented install --reinstall (new token)"
    return 1
  fi
  case "$serve_cmd$files_cmd" in
    *[\$\`\;\|\&\<\>%]*)
      warn "the command lines in the watchdog hold shell characters, so they were not copied into unit files. Reinstall with: bittorrented install --reinstall (new token)"
      return 1
      ;;
  esac
  [[ "$serve_cmd" =~ $re_bin ]] && [[ "$files_cmd" =~ $re_bin ]] || {
    warn "could not read the torlnk path from the watchdog"
    return 1
  }
  bin="${BASH_REMATCH[1]}"
  [ -e "$bin" ] || {
    warn "the watchdog starts $bin, which does not exist. Reinstall with: bittorrented install --reinstall (new token)"
    return 1
  }
  [ -n "$(exec_port "$serve_cmd")" ] && [ -n "$(exec_port "$files_cmd")" ] || {
    warn "could not read the ports from the watchdog"
    return 1
  }
  mkdir -p "$UNIT_DIR"
  for unit in serve files; do
    if [ "$unit" = serve ]; then line=$serve_cmd; else line=$files_cmd; fi
    # The watchdog quotes the program path for the shell; a unit file wants it bare.
    line="$bin ${line#*[[:space:]]}"
    if [ -f "$UNIT_DIR/torlink-$unit.service" ]; then backup "$UNIT_DIR/torlink-$unit.service" >/dev/null; fi
    write_file "$UNIT_DIR/torlink-$unit.service" "[Unit]
Description=torlink $unit (rebuilt by bittorrented from the watchdog)
After=network-online.target
# Never stop retrying: the default rate limit would leave a crash-looping
# torlink in 'failed' for good.
StartLimitIntervalSec=0

[Service]
Type=simple
Environment=\"PATH=$path\"
Environment=\"TORLINK_API_TOKEN=$tok\"
Environment=\"TORLINK_FILES_TOKEN=$tok\"
Environment=\"TORLINK_MAX_DOWNLOADS=2\"
# The token comes from the environment, not the command line, which every user
# on the box can read in ps.
ExecStart=$line
Restart=always
RestartSec=5

[Install]
WantedBy=default.target"
    chmod 600 "$UNIT_DIR/torlink-$unit.service"
  done
  say "  wrote $SERVE_UNIT and $FILES_UNIT with the token the watchdog holds"
}

cmd_doctor() {
  local fix=0 found=0 killed=0 changed=0 pid unit port
  while [ $# -gt 0 ]; do
    case "$1" in --fix) fix=1 ;; *) die "doctor takes only --fix" ;; esac
    shift
  done
  need curl ss ps systemctl
  inspect
  if [ "$INSTALLED" = 0 ]; then
    say "torlink is not installed on this machine. Set it up with: bittorrented install"
    return 3
  fi

  if [ "$NO_UNITS" = 1 ]; then
    found=$((found + 1))
    say "- the systemd units are missing while the watchdog or its cron lines are still here."
    if [ "$fix" = 1 ]; then
      if rebuild_units; then
        # The watchdog's fallback may have left bare daemons on the ports.
        discover
        for port in "$SERVE_PORT" "$FILES_PORT"; do
          pid=$(listener_pid "$port")
          [ -z "$pid" ] || kill_squatter "$pid" "$SERVE_UNIT" || true
        done
        sc daemon-reload
        sc enable --now "$SERVE_UNIT" "$FILES_UNIT" || true
        changed=1
      fi
    else
      say "  --fix rebuilds both units from the watchdog, keeping the current token."
    fi
  fi

  for unit in "$SERVE_UNIT" "$FILES_UNIT"; do
    if [ "$unit" = "$SERVE_UNIT" ]; then
      port=$SERVE_PORT
      pid=$S_PID
      [ "$S_OWNER" = squatter ] || continue
    else
      port=$FILES_PORT
      pid=$F_PID
      [ "$F_OWNER" = squatter ] || continue
    fi
    found=$((found + 1))
    say "- PID $pid holds :$port and is not $unit: $(pid_args "$pid")"
    if [ "$fix" = 1 ]; then
      if kill_squatter "$pid" "$unit"; then
        say "  stopped PID $pid"
        killed=1
      fi
    else
      case "$(pid_args "$pid")" in
        *torlnk*) say "  --fix stops it and restarts $unit." ;;
        *) say "  its command line does not contain torlnk, so --fix will not touch it. Stop it yourself." ;;
      esac
    fi
  done

  if [ "$NO_UNITS" = 0 ] || [ "$changed" = 1 ]; then
    if [ "$WD_EXISTS" = 0 ]; then
      found=$((found + 1))
      say "- the watchdog $WATCHDOG is missing."
      if [ "$fix" = 1 ]; then
        write_watchdog
        say "  wrote a new watchdog"
      else
        say "  --fix writes a new one."
      fi
    elif [ "$WD_PARSES" = 0 ]; then
      found=$((found + 1))
      say "- the watchdog $WATCHDOG fails bash -n: $(bash -n "$WATCHDOG" 2>&1 | head -n 1 || true)"
      if [ "$fix" = 1 ]; then
        write_watchdog
        say "  wrote a new watchdog"
      else
        say "  --fix regenerates it and keeps the broken one as a .bak-<time> copy."
      fi
    elif [ "$WD_EXEC" = 0 ]; then
      found=$((found + 1))
      say "- the watchdog $WATCHDOG is not executable."
      if [ "$fix" = 1 ]; then
        chmod +x "$WATCHDOG"
        say "  made it executable"
      else
        say "  --fix makes it executable."
      fi
    fi
    if [ "$CRON_WD" = 0 ]; then
      found=$((found + 1))
      say "- the watchdog has no crontab line."
      if [ "$fix" = 1 ]; then
        need crontab
        say "  kept the old crontab as $(crontab_backup)"
        {
          [ -z "$CRON_TEXT" ] || printf '%s\n' "$CRON_TEXT"
          printf '%s\n' "*/5 * * * * \"$WATCHDOG\" >/dev/null 2>&1 $WD_MARK"
        } | crontab -
        say "  added the crontab line"
      else
        say "  --fix adds it (every five minutes)."
      fi
    fi
  fi

  if [ "$NO_UNITS" = 0 ]; then
    if { [ "$S_ACTIVE" != active ] && [ "$S_OWNER" = none ]; } || { [ "$F_ACTIVE" != active ] && [ "$F_OWNER" = none ]; }; then
      found=$((found + 1))
      say "- $SERVE_UNIT is $S_ACTIVE and $FILES_UNIT is $F_ACTIVE, with nothing else on their ports."
      [ "$fix" = 1 ] || say "  --fix restarts them."
      killed=1
    fi
    if [ "$TOKENS_AGREE" = 0 ]; then
      found=$((found + 1))
      say "- the access tokens in the units and the watchdog do not all match."
      say "  Not fixed automatically, because it changes the token connected sites use: bittorrented rotate-token"
    fi
  fi
  if [ "$S_OWNER" = foreign ] || [ "$F_OWNER" = foreign ]; then
    found=$((found + 1))
    say "- a torlink port is held by another user's process. Stop it as that user or as root."
  fi

  if [ "$found" = 0 ]; then
    if [ "${#PROBLEMS[@]}" -eq 0 ]; then
      say "nothing to fix."
      return 0
    fi
    say "none of the faults doctor repairs, but status reports:"
    for unit in "${PROBLEMS[@]}"; do say "  - $unit"; done
    return 1
  fi
  if [ "$fix" = 0 ]; then
    say ""
    say "$found fault(s). Nothing was changed. Repair with: bittorrented doctor --fix"
    return 1
  fi
  if [ "$killed" = 1 ] && [ "$HAVE_SERVE" = 1 ] && [ "$HAVE_FILES" = 1 ]; then
    say "restarting both units"
    restart_units || warn "restarted the units but nothing answers /health on :$SERVE_PORT yet"
  elif [ "$changed" = 1 ]; then
    wait_health "$SERVE_PORT" 30 || warn "the rebuilt units are enabled but nothing answers /health on :$SERVE_PORT yet"
  fi
  say ""
  inspect
  if [ "${#PROBLEMS[@]}" -eq 0 ]; then
    say "repaired. bittorrented status now reports nothing wrong."
    return 0
  fi
  say "still wrong after the repair:"
  for unit in "${PROBLEMS[@]}"; do say "  - $unit"; done
  return 1
}

# ---- uninstall ---------------------------------------------------------------

cmd_uninstall() {
  local f d port pid new
  [ $# -eq 0 ] || die "uninstall takes no arguments"
  need systemctl ss ps
  inspect
  if [ "$INSTALLED" = 0 ]; then
    say "torlink is not installed on this machine; nothing to remove."
    return 0
  fi
  warn "Removing torlink's units, cron lines and watchdog. Sites connected to this"
  warn "seedbox stop working. Downloaded files are not touched."
  sc disable --now "$SERVE_UNIT" "$FILES_UNIT" >/dev/null 2>&1 || true
  # A bare daemon left by the watchdog's fallback is not stopped by the units.
  for port in "$SERVE_PORT" "$FILES_PORT"; do
    pid=$(listener_pid "$port")
    if [ -n "$pid" ]; then
      if kill_squatter "$pid" "$SERVE_UNIT"; then say "stopped the torlink still holding :$port (PID $pid)"; fi
    fi
  done
  for f in "$SERVE_FILE" "$FILES_FILE"; do
    if [ -f "$f" ]; then
      chmod 600 "$f"
      mv -f -- "$f" "$(fresh_name "$f.bak-$(now)")"
    fi
    d="$f.d"
    if [ -d "$d" ]; then mv -f -- "$d" "$(fresh_name "$d.bak-$(now)")"; fi
  done
  sc daemon-reload >/dev/null 2>&1 || true
  say "removed the units (kept as .bak-<time> copies in $UNIT_DIR, which hold the old token)."
  if [ "$CRON_WD" = 1 ] || [ "$CRON_UPD" = 1 ]; then
    need crontab
    say "kept the old crontab as $(crontab_backup)"
    new=$(printf '%s\n' "$CRON_TEXT" | drop_lines "$WD_MARK" "$UPD_MARK")
    printf '%s\n' "$new" | crontab -
    say "removed the watchdog and auto-update lines from the crontab."
  fi
  if [ -f "$WATCHDOG" ]; then
    chmod 600 "$WATCHDOG"
    mv -f -- "$WATCHDOG" "$(fresh_name "$WATCHDOG.bak-$(now)")"
    say "removed the watchdog (kept as a .bak-<time> copy next to it)."
  fi
  say ""
  say "Downloaded files were left alone: ${DATA_DIR:-$HOME/Downloads/done}"
  say "The torlnk program itself is still installed; remove it with: npm rm -g @profullstack/torlink"
  say "Then disconnect this seedbox at https://bittorrented.com/seedboxes."
}

# ---- entry -------------------------------------------------------------------

usage() {
  cat <<'USAGE'
bittorrented: manage the torlink seedbox on this machine (a c0mpute plugin).

usage: bittorrented <command> [options]

  status [--json]        units, who holds each port, health, torrent counts,
                         download directory, watchdog, and whether the token in
                         the two units and the watchdog agree. Exit 0 when
                         nothing is wrong, 1 when something is, 3 when torlink
                         is not installed.
  install [--reinstall]  set torlink up with BitTorrented's installer. Does
                         nothing when torlink is already here: reinstalling
                         makes a new token and disconnects every site. Refuses
                         when the installer would stop something that is not
                         torlink (--allow-collateral overrides that).
  code [--host H]        print the BitTorrented connect code for this box. It
                         holds the access token: treat it like a password.
  restart                restart both units and wait for the add-API.
  logs [-f] [-n N]       the journal of both units.
  ls [--json]            torrents.
  add <magnet>           queue a magnet link or a 40-character info hash.
  rm <infohash>          forget a torrent. Its files stay on disk.
  rotate-token           put a new access token in both units and the watchdog,
                         restart, verify, and print the new connect code.
  data-dir <path>        move the downloads to another disk and leave a symlink
                         where they were. The original is kept.
  limit --memory 450M    cap memory with MemoryMax drop-ins (a smaller cap for
                         the file server; --files-memory sets it). --clear
                         removes the caps.
  doctor [--fix]         find the known faults: a stray torlink holding a port,
                         a watchdog that does not parse, units missing while the
                         cron lines remain. Changes nothing without --fix.
  uninstall              remove the units, the cron lines and the watchdog.
                         Downloaded files stay.

Ports are read from the unit files. Files that are changed are first copied to
<file>.bak-<time>. Paste the connect code at https://bittorrented.com/seedboxes.
USAGE
}

main() {
  local cmd=${1:-help}
  [ $# -eq 0 ] || shift
  # Leave through `exit` on a signal too, so the EXIT traps of install and
  # data-dir (remove the download, restart torlink, re-arm the watchdog) run.
  trap 'exit 130' INT TERM HUP
  if [ "$(id -u)" -eq 0 ] && [ "$cmd" != help ]; then
    warn "running as root: this manages root's own torlink units. Run it as the user that owns the seedbox."
  fi
  case "$cmd" in
    status) cmd_status "$@" ;;
    install) cmd_install "$@" ;;
    code) cmd_code "$@" ;;
    restart) cmd_restart "$@" ;;
    logs) cmd_logs "$@" ;;
    ls | list) cmd_ls "$@" ;;
    add) cmd_add "$@" ;;
    rm | remove) cmd_rm "$@" ;;
    rotate-token) cmd_rotate_token "$@" ;;
    data-dir) cmd_data_dir "$@" ;;
    limit) cmd_limit "$@" ;;
    doctor) cmd_doctor "$@" ;;
    uninstall) cmd_uninstall "$@" ;;
    help | -h | --help) usage ;;
    *)
      printf 'bittorrented: no such command: %s\n\n' "$cmd" >&2
      usage >&2
      exit 2
      ;;
  esac
}

main "$@"
BITTORRENTED_MANAGER_EOF

if ! bash -n "$NEW"; then
  warn "the bittorrented command did not come out whole; nothing was installed"
  exit 1
fi
chmod 755 "$NEW"
# Something else called bittorrented is already there: keep it.
if [ -e "$DEST" ] && ! grep -q '^# bittorrented-manager$' "$DEST" 2>/dev/null; then
  KEPT="$DEST.bak-$(date +%Y%m%d-%H%M%S)"
  mv "$DEST" "$KEPT"
  warn "$DEST was a different program; it was kept as $KEPT"
fi
mv -f "$NEW" "$DEST"
say "installed $DEST"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    warn "$BIN_DIR is not on PATH in this shell. Add it (export PATH=\"$BIN_DIR:\$PATH\") or run $DEST by its full path."
    ;;
esac

cat <<'EOF'

bittorrented manages the torlink seedbox on this node. Nothing was started,
stopped or changed.

  bittorrented status    what is running, who holds the ports, whether the tokens agree
  bittorrented install   set torlink up if this node has none (it never replaces one)
  bittorrented code      the connect code to paste at https://bittorrented.com/seedboxes
  bittorrented help      the rest: logs, ls, add, rm, rotate-token, data-dir, limit, doctor, uninstall
EOF
