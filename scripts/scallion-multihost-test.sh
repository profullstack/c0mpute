#!/usr/bin/env bash
# Scallion multi-host, leak and chaos test (issue #386, item 5).
#
# Runs throwaway Scallion relays on several hosts (the
# `scallion_testnet_relay` example: the worker's relay and exit code
# without the rest of the worker) on an isolated network
# (C0MPUTE_BOOTSTRAP_MODE=community, mDNS off), a SOCKS5 client
# (`c0mpute scallion start`) on the machine running this script, and checks
# what the client host sends with tcpdump, following the leak-check
# procedure in docs/protocol/scallion-link.md. Results:
# docs/protocol/scallion-multihost-results.md.
#
# EXPERIMENTAL. Scallion is unreviewed, not a VPN and makes no anonymity
# claim. A pass is evidence for these hosts and this build only.
#
# Usage:
#   scripts/scallion-multihost-test.sh all       # deploy, start, every test, stop, clean
#   scripts/scallion-multihost-test.sh up        # deploy and start the network only
#   scripts/scallion-multihost-test.sh down      # stop everything and remove what it made
#   scripts/scallion-multihost-test.sh plan      # print what it would do; starts nothing
#
# The client is `c0mpute scallion start`, which needs a signed-in account
# (it bills by bandwidth): export C0MPUTE_API_KEY before `all` or `up`.
#
# Configuration (environment; defaults are the hosts used for the first run):
#   SC_WORK            scratch dir on this machine (client, results). Required.
#   SC_RELAY_BIN       scallion_testnet_relay binary (Linux x86_64) on this machine. Required.
#   SC_CLIENT_BIN      c0mpute binary for the client on this machine. Required.
#   SC_RELAYS          space-separated name|ssh-host|listen-ip|port|remote-dir|exit
#                      ("local" as ssh-host runs it here). One exit or more
#                      (exit=1). With two or more, the exit kill test also
#                      checks that a new stream goes out through another exit
#                      behind the same guard.
#   SC_SOCKS_PORT      loopback SOCKS5 port for the client (default 29320)
#   SC_CAPTURE         command prefix that runs tcpdump as root here, read only
#                      (default: ssh root@localhost)
#   SC_DEST_IP / SC_DEST_IP6   a web server on port 80 nothing else here talks to
#   SC_NIP_SUFFIX      wildcard DNS suffix resolving to SC_DEST_IP (nip.io style)
#   SC_V6_NAME         a name with only an AAAA record, served on port 80
#   SC_BIG_URL         a large download, fetched rate-limited to hold a stream open
#   SC_KILL_URL        the download a relay is killed under. Read at full speed
#                      by scripts/scallion-kill-probe.py, so it must be big enough
#                      to still be running when the relay dies (default 200 MB;
#                      needs a Content-Length)
#   SC_KILL_AFTER_BYTES  kill the relay once the probe has this many bytes (default 1000000)
#   SC_HTTP_EXPECT     HTTP status the destination answers with (default 301)
#   SC_CLIENT_LOG      RUST_LOG for the client: circuit and connection events
#                      around a kill are copied to kill-<role>.client.log
#   SC_NETNS_HOST      host with passwordless sudo, tc and ip for the netem test
#                      ("" skips it); SC_NETNS_DIR its scratch dir
#   SC_SKIP            space-separated test names to skip
set -uo pipefail

: "${SC_WORK:?set SC_WORK to a scratch dir}"
: "${SC_RELAY_BIN:?set SC_RELAY_BIN}"
: "${SC_CLIENT_BIN:?set SC_CLIENT_BIN}"
SC_RELAYS=${SC_RELAYS:-"exit|inference.vienna.profullstack.com|100.116.140.122|47312|/mnt/vdb/scallion-test|1 r1|devchovy|100.115.66.111|47311|/mnt/vdb/scallion-test|0 r2|local|100.79.224.95|47313|$SC_WORK|0"}
# Below Linux's ephemeral range (32768-60999): a port inside it can be taken
# by any outbound connection's source port on a busy host (47320 was, on
# 2026-12-08, and the client exited with "Address in use").
SC_SOCKS_PORT=${SC_SOCKS_PORT:-29320}
SC_CAPTURE=${SC_CAPTURE:-"ssh -o BatchMode=yes root@localhost"}
SC_DEST_IP=${SC_DEST_IP:-152.53.47.37}
SC_DEST_IP6=${SC_DEST_IP6:-2a0a:4cc0:0:232b:649d:e8ff:fe3e:5a73}
SC_NIP_SUFFIX=${SC_NIP_SUFFIX:-152-53-47-37.nip.io}
SC_V6_NAME=${SC_V6_NAME:-ipv6.google.com}
SC_BIG_URL=${SC_BIG_URL:-"https://speed.cloudflare.com/__down?bytes=25000000"}
# (speed.cloudflare.com answered 403 to anything over 50 MB on 2026-12-22,
# and the kill tests then had nothing to kill a relay under.)
SC_KILL_URL=${SC_KILL_URL:-"http://ipv4.download.thinkbroadband.com/200MB.zip"}
# The server the client's account lives on. Since bandwidth billing the
# client talks to it directly (allowance, usage reports), so its addresses
# are expected among the client's sockets and are named in the result.
SC_ACCOUNT_HOST=${SC_ACCOUNT_HOST:-c0mpute.com}
SC_KILL_AFTER_BYTES=${SC_KILL_AFTER_BYTES:-1000000}
SC_HTTP_EXPECT=${SC_HTTP_EXPECT:-301}
SC_CLIENT_LOG=${SC_CLIENT_LOG:-"info,c0mpute_net::scallion_link=debug,c0mpute_net::scallion_socks=debug,libp2p_swarm=debug"}
PROBE=$(dirname "$0")/scallion-kill-probe.py
SC_NETNS_HOST=${SC_NETNS_HOST-devchovy}
SC_NETNS_DIR=${SC_NETNS_DIR:-/mnt/vdb/scallion-test}
SC_SKIP=${SC_SKIP:-}

RUN_ID=${SC_RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)}
TAG="sc386r$(date +%s)$RANDOM"   # unique label inside every test hostname
OUT=$SC_WORK/results/$RUN_ID
CLIENT_HOME=$SC_WORK/client
SOCKS=127.0.0.1:$SC_SOCKS_PORT
NS=sc386

declare -A HOST IP PORT DIR ISEXIT PEER
NAMES=()
EXIT_NAMES=()
for spec in $SC_RELAYS; do
  IFS='|' read -r n h ip port dir ex <<<"$spec"
  if [[ -z $n || -z $h || -z $ip || -z $port || -z $dir || ! $ex =~ ^[01]$ || ! $port =~ ^[0-9]+$ ]]; then
    echo "SC_RELAYS: bad entry '$spec' (want name|ssh-host|listen-ip|port|remote-dir|0 or 1)" >&2; exit 2
  fi
  [[ -z ${HOST[$n]:-} ]] || { echo "SC_RELAYS: relay name '$n' used twice" >&2; exit 2; }
  NAMES+=("$n"); HOST[$n]=$h; IP[$n]=$ip; PORT[$n]=$port; DIR[$n]=$dir; ISEXIT[$n]=$ex
  [[ $ex == 1 ]] && EXIT_NAMES+=("$n")
done
[[ ${#EXIT_NAMES[@]} -ge 1 ]] || { echo "SC_RELAYS needs at least one exit" >&2; exit 2; }
# A path is three relays, and the exit is one of them.
[[ ${#NAMES[@]} -ge 3 ]] || { echo "SC_RELAYS needs at least three relays" >&2; exit 2; }

# plan: say what would run and stop. Nothing is started, copied or created.
plan() {
  local n
  echo "run $RUN_ID (nothing is started by 'plan')"
  echo "relays: ${#NAMES[@]}, exits: ${#EXIT_NAMES[@]} (${EXIT_NAMES[*]})"
  for n in "${NAMES[@]}"; do
    echo "  $n: host ${HOST[$n]}, /ip4/${IP[$n]}/tcp/${PORT[$n]}, dir ${DIR[$n]}/relay-$n, exit=${ISEXIT[$n]}"
  done
  echo "client: $SC_CLIENT_BIN, SOCKS5 $SOCKS, scratch $CLIENT_HOME, RUST_LOG=$SC_CLIENT_LOG"
  echo "results: $OUT"
  echo "kill tests: probe $PROBE on $SC_KILL_URL, relay killed after $SC_KILL_AFTER_BYTES bytes"
  if [[ ${#EXIT_NAMES[@]} -ge 2 ]]; then
    echo "exit kill: also checks that another exit takes over behind the same guard"
  else
    echo "exit kill: one exit only, so no takeover check (list a second exit=1 relay for it)"
  fi
  echo "capture: $SC_CAPTURE (tcpdump as root, read only); netem host: ${SC_NETNS_HOST:-none}"
  echo "skipped tests: ${SC_SKIP:-none}"
  [[ -n ${C0MPUTE_API_KEY:-} ]] || echo "note: C0MPUTE_API_KEY is not set; the client will refuse to start without a signed-in account"
  [[ -x $PROBE ]] || echo "note: $PROBE is missing or not executable"
}
if [[ ${1:-all} == plan ]]; then plan; exit 0; fi
mkdir -p "$OUT"

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$OUT/run.log" >&2; }
result() { # result PASS|FAIL|INFO name evidence...
  local r=$1 n=$2; shift 2
  printf '%-4s %-34s %s\n' "$r" "$n" "$*" | tee -a "$OUT/results.txt"
}
skip() { [[ " $SC_SKIP " == *" $1 "* ]]; }

# on HOST SCRIPT: run a bash script on HOST ("local": here).
on() {
  local h=$1; shift
  if [[ $h == local ]]; then bash -s <<<"$*"; else ssh -o BatchMode=yes "$h" bash -s <<<"$*"; fi
}
copy() { # copy HOST SRC DST
  if [[ $1 == local ]]; then cp "$2" "$3"; else scp -q "$2" "$1:$3"; fi
}
jget() { python3 -c 'import json,sys
d=json.load(sys.stdin)
for k in sys.argv[1].split("."):
    d=d[int(k)] if isinstance(d,list) else d.get(k) if isinstance(d,dict) else None
print("" if d is None else d)' "$1"; }

relay_addr() { echo "/ip4/${IP[$1]}/tcp/${PORT[$1]}/p2p/${PEER[$1]}"; }
rdir() { echo "${DIR[$1]}/relay-$1"; }

# ---------------------------------------------------------------- deploy ---

deploy() {
  for n in "${NAMES[@]}"; do
    local h=${HOST[$n]} d; d=$(rdir "$n")
    if on "$h" "ss -lnt | grep -q ':${PORT[$n]} '"; then
      log "port ${PORT[$n]} already in use on $h"; exit 3
    fi
    on "$h" "mkdir -p $d/bin"
    copy "$h" "$SC_RELAY_BIN" "$d/bin/scallion_testnet_relay"
  done
  ss -tan | grep -q "127.0.0.1:$SC_SOCKS_PORT " && { log "SOCKS port $SC_SOCKS_PORT in use"; exit 3; }
  log "deployed relay binary to ${NAMES[*]}"
}

start_relay() { # start_relay NAME
  local n=$1 h=${HOST[$1]} d peers="" m
  d=$(rdir "$n")
  for m in "${NAMES[@]}"; do
    [[ $m != "$n" && -n ${PEER[$m]:-} ]] && peers+="$(relay_addr "$m"),"
  done
  local exitenv="C0MPUTE_SCALLION_EXIT=0"
  [[ ${ISEXIT[$n]} == 1 ]] && exitenv="C0MPUTE_SCALLION_EXIT=1 C0MPUTE_SCALLION_EXIT_PORTS=80,443"
  # Background only the relay itself, never a list (a backgrounded `a && b`
  # keeps the ssh session open through its subshell).
  on "$h" "cd $d || exit 1; rm -f relay-status.json
    env C0MPUTE_DISABLE_MDNS=1 C0MPUTE_DISABLE_RELAY=1 C0MPUTE_NO_AUTO_UPDATE=1 \
    C0MPUTE_BOOTSTRAP_MODE=community C0MPUTE_BOOTSTRAP_PEERS='${peers%,}' \
    C0MPUTE_SCALLION_CARRY=1 $exitenv C0MPUTE_SCALLION_OPERATOR='scallion-test-$n' \
    nohup nice -n 5 ./bin/scallion_testnet_relay --dir $d --listen /ip4/${IP[$n]}/tcp/${PORT[$n]} \
      --ad-interval-secs 10 >>relay.log 2>&1 </dev/null & echo \$! > pid"
  local i
  for i in $(seq 60); do
    PEER[$n]=$(on "$h" "cat $d/relay-status.json 2>/dev/null" | jget peer_id 2>/dev/null)
    [[ -n ${PEER[$n]} ]] && break
    sleep 1
  done
  [[ -n ${PEER[$n]} ]] || { log "relay $n did not start"; on "$h" "tail -20 $d/relay.log"; exit 4; }
  log "relay $n on $h: ${PEER[$n]} (exit=${ISEXIT[$n]})"
}

# kill_relay NAME [SIGNAL]: prints that host's clock (Unix seconds) taken
# right after the signal was sent, for timing what follows the kill.
kill_relay() {
  local d; d=$(rdir "$1")
  on "${HOST[$1]}" "kill -${2:-TERM} \$(cat $d/pid) 2>/dev/null; date +%s.%N; sleep 1; kill -0 \$(cat $d/pid) 2>/dev/null && kill -KILL \$(cat $d/pid); true"
}

client_env() {
  local peers="" n
  for n in "${NAMES[@]}"; do peers+="$(relay_addr "$n"),"; done
  echo "XDG_DATA_HOME=$CLIENT_HOME/data XDG_CONFIG_HOME=$CLIENT_HOME/config HOME=$CLIENT_HOME \
C0MPUTE_NO_AUTO_UPDATE=1 C0MPUTE_DISABLE_MDNS=1 C0MPUTE_BOOTSTRAP_MODE=community C0MPUTE_BOOTSTRAP_PEERS=${peers%,}"
}

client_status() { cat "$CLIENT_HOME/data/c0mpute/scallion-client/status.json" 2>/dev/null; }

start_client() {
  mkdir -p "$CLIENT_HOME"/{data,config}
  # shellcheck disable=SC2046 # client_env prints VAR=value words for env
  env $(client_env) RUST_LOG="$SC_CLIENT_LOG" nohup "$SC_CLIENT_BIN" scallion start --port "$SC_SOCKS_PORT" \
    >>"$OUT/client.log" 2>&1 </dev/null &
  echo $! >"$CLIENT_HOME/pid"
  local i s
  for i in $(seq 120); do
    s=$(client_status)
    if [[ -n $s ]] && [[ $(jget exits_known <<<"$s") -ge ${#EXIT_NAMES[@]} ]] && [[ $(jget relays_known <<<"$s") -ge ${#NAMES[@]} ]]; then
      log "client up after ${i}s: $(jget client_peer_id <<<"$s"), relays $(jget relays_known <<<"$s"), carrying $(jget relays_carrying <<<"$s"), exits $(jget exits_known <<<"$s")"
      return 0
    fi
    sleep 1
  done
  log "client did not hear the relays within 120 s"; tail -20 "$OUT/client.log"; return 1
}

stop_client() {
  [[ -f $CLIENT_HOME/pid ]] && kill "$(cat "$CLIENT_HOME/pid")" 2>/dev/null
  sleep 1
}

up() {
  deploy
  local n
  for n in "${EXIT_NAMES[@]}"; do start_relay "$n"; done
  for n in "${NAMES[@]}"; do [[ ${ISEXIT[$n]} == 1 ]] || start_relay "$n"; done
  sleep 5
  start_client
}

# ---------------------------------------------------------------- helpers ---

# fetch URL [curl args...]: prints "rc=<n> http=<code> bytes=<n> err=<first line>"
fetch() {
  local url=$1; shift
  local err; err=$(mktemp -p "$OUT")
  local w; w=$(curl --socks5-hostname "$SOCKS" -sS -m "${FETCH_TIMEOUT:-40}" -o /dev/null \
    -w '%{http_code} %{size_download}' "$@" "$url" 2>"$err")
  local rc=$?
  echo "rc=$rc http=${w% *} bytes=${w#* } err=$(head -c 160 "$err" | tr '\n' ' ')"
  rm -f "$err"
}

# capture NAME SECONDS FILTER: tcpdump on every interface here, as root, read only.
capture_start() {
  $SC_CAPTURE "timeout $2 tcpdump -U -ni any -w - '$3'" >"$OUT/$1.pcap" 2>"$OUT/$1.tcpdump.log" &
  echo $! >"$OUT/$1.cap.pid"
  local i
  for i in $(seq 40); do grep -q "listening on" "$OUT/$1.tcpdump.log" 2>/dev/null && break; sleep 0.25; done
  sleep 1
}
capture_wait() { wait "$(cat "$OUT/$1.cap.pid")" 2>/dev/null; true; }
# Read a capture through stdin: Ubuntu's AppArmor profile for tcpdump refuses
# to open pcap files outside a few paths, and `tcpdump -r FILE` then prints
# only "Permission denied" (which once made every count read as 0).
pread() { local f=$1; shift; tcpdump -r - -nn "$@" <"$OUT/$f.pcap" 2>/dev/null; }

# Leak watch: two captures on this host (DNS, and direct traffic to the test
# destination or over global IPv6), each with a positive control made
# directly from this host, so a broken capture cannot pass as "no leak".
CTL_PORTS=47390-47399   # source ports of the direct control connection
watch_start() { # watch_start NAME SECONDS
  capture_start "$1-dns" "$2" 'port 53 or port 853 or port 5353'
  capture_start "$1-direct" "$2" "(tcp port 80 and (host $SC_DEST_IP or host $SC_DEST_IP6)) or (ip6 and not icmp6 and not net fe80::/10 and not net ff00::/8 and not host ::1 and not host ::)"
  # Controls: a direct lookup of a name with its own label, and a direct
  # connection to the destination from a fixed source port.
  getent ahostsv4 "ctl-$1.ctl$TAG.$SC_NIP_SUFFIX" >/dev/null 2>&1
  curl -s -m 5 --local-port $CTL_PORTS -o /dev/null "http://$SC_DEST_IP/" 2>/dev/null
}
watch_check() { # watch_check NAME TESTNAME: PASS when the controls show and nothing else does
  capture_wait "$1-dns"; capture_wait "$1-direct"
  local dns_all dns_ctl dns_tag direct_ctl direct
  dns_all=$(pread "$1-dns" | wc -l)
  dns_ctl=$(pread "$1-dns" -vv | grep -ci "ctl$TAG")
  dns_tag=$(pread "$1-dns" -vv | grep -v "ctl$TAG" | grep -ci "$TAG")
  direct_ctl=$(pread "$1-direct" "portrange $CTL_PORTS" | wc -l)
  direct=$(pread "$1-direct" "not portrange $CTL_PORTS" | wc -l)
  local ev="dns: $dns_tag of $dns_all packets name $TAG (control seen $dns_ctl); direct: $direct packets (control seen $direct_ctl)"
  if [[ $dns_ctl -eq 0 || $direct_ctl -eq 0 ]]; then
    result FAIL "$2" "capture not working, controls missing: $ev"
  elif [[ $dns_tag -eq 0 && $direct -eq 0 ]]; then
    result PASS "$2" "$ev"
  else
    result FAIL "$2" "$ev; $(pread "$1-direct" "not portrange $CTL_PORTS" | head -2 | tr '\n' ';')"
  fi
}

circuit_paths() { # the client's open circuits: one "peer>peer>peer" line each
  client_status | python3 -c 'import json,sys
s=json.load(sys.stdin)
for c in s["socks"]["circuits"]:
    print(">".join(c.get("path") or c.get("hops") or []), "retired" if c.get("retired") else "")'
}
name_of() { local n; for n in "${NAMES[@]}"; do [[ ${PEER[$n]} == "$1" ]] && { echo "$n@${HOST[$n]}"; return; }; done; echo "?$1"; }
named_path() { local p out=""; for p in ${1//>/ }; do out+="$(name_of "$p") > "; done; echo "${out% > }"; }

is_exit_peer() { # is_exit_peer PEER_ID: one of the relays started as an exit
  local n
  for n in "${EXIT_NAMES[@]}"; do [[ ${PEER[$n]:-} == "$1" ]] && return 0; done
  return 1
}

# The path of the newest open circuit that is not retired ("" when none).
newest_path() {
  client_status | python3 -c 'import json,sys
s=json.load(sys.stdin)
c=[c for c in s["socks"]["circuits"] if not c.get("retired")] or s["socks"]["circuits"]
c.sort(key=lambda c: c["id"])
print(">".join(c[-1]["path"]) if c else "")' 2>/dev/null
}

# pfield FILE KEY: one field of a kill probe status file ("" when absent).
pfield() { python3 -c 'import json,sys
try:
    v=json.load(open(sys.argv[1])).get(sys.argv[2])
except Exception:
    v=None
print("" if v is None else v)' "$1" "$2"; }
# secs_between A B: B minus A in seconds, three decimals ("?" when either is missing).
secs_between() { python3 -c 'import sys
try:
    print("%.3f" % (float(sys.argv[2]) - float(sys.argv[1])))
except Exception:
    print("?")' "${1:-}" "${2:-}"; }

client_remotes() { # remote addresses of the client's TCP sockets
  local pid; pid=$(cat "$CLIENT_HOME/pid")
  ss -tnp 2>/dev/null | grep "pid=$pid," | awk '{print $5}' | sed 's/:[0-9]*$//' | sort -u | tr '\n' ' '
}

# ------------------------------------------------------------------ tests ---

t_circuit() {
  local r; r=$(fetch "http://warmup.$TAG.$SC_NIP_SUFFIX/")
  # Read the path while a stream is open: a circuit with no streams can be
  # closed (and drop out of the status) before it is read.
  curl --socks5-hostname "$SOCKS" -s -m 12 --limit-rate 100k -o /dev/null "$SC_BIG_URL" &
  local bg=$!
  sleep 5
  local paths; paths=$(circuit_paths)
  wait $bg
  local p; p=$(head -1 <<<"$paths" | awk '{print $1}')
  local hops; hops=$(awk -F'>' '{print NF}' <<<"$p")
  if [[ $hops == 3 ]]; then
    result PASS circuit.three_hops "$(named_path "$p")"
  else
    result FAIL circuit.three_hops "paths=[$paths] fetch=$r"
  fi
  local exit_hop; exit_hop=$(awk -F'>' '{print $3}' <<<"$p")
  if is_exit_peer "$exit_hop"; then
    result PASS circuit.exit_is_an_exit_host "$(name_of "$exit_hop") (${#EXIT_NAMES[@]} exits listed)"
  else
    result FAIL circuit.exit_is_an_exit_host "exit hop $exit_hop"
  fi
  local hosts; hosts=$(for x in ${p//>/ }; do name_of "$x"; done | sed 's/.*@//' | sort -u | wc -l)
  result INFO circuit.distinct_hosts "$hosts hosts on the path"
}

t_leak() {
  watch_start leak 75
  local r1 r2 r3 r4 ip
  r1=$(fetch "http://leak.$TAG.$SC_NIP_SUFFIX/")
  r2=$(fetch "http://[$SC_DEST_IP6]/")
  r3=$(fetch "http://$SC_V6_NAME/")
  r4=$(fetch "http://$SC_DEST_IP/")
  ip=$(curl --socks5-hostname "$SOCKS" -sS -m 30 https://api.ipify.org 2>&1)
  # A slow transfer so the client's sockets can be listed while it runs.
  curl --socks5-hostname "$SOCKS" -s -m 25 --limit-rate 200k -o /dev/null "$SC_BIG_URL" &
  local bg=$!
  sleep 8
  local remotes; remotes=$(client_remotes)
  local listen; listen=$(ss -ltnp 2>/dev/null | grep "pid=$(cat "$CLIENT_HOME/pid")," | awk '{print $4}' | tr '\n' ' ')
  wait $bg
  result INFO leak.fetch_by_name "$r1"
  if [[ $r1 == *"http=$SC_HTTP_EXPECT"* ]]; then
    result PASS leak.http_by_name_works "$r1"
  else
    result FAIL leak.http_by_name_works "$r1"
  fi
  if [[ $r2 == *"http=$SC_HTTP_EXPECT"* ]]; then
    result PASS leak.ipv6_literal_via_exit "$r2"
  else
    result FAIL leak.ipv6_literal_via_exit "$r2"
  fi
  if [[ $r3 == rc=0* ]]; then
    result PASS leak.aaaa_only_name_via_exit "$r3"
  else
    result FAIL leak.aaaa_only_name_via_exit "$r3"
  fi
  if [[ $r4 == *"http=$SC_HTTP_EXPECT"* ]]; then
    result PASS leak.ipv4_literal_via_exit "$r4"
  else
    result FAIL leak.ipv4_literal_via_exit "$r4"
  fi
  result INFO leak.egress_ip_seen_by_destination "$ip"
  watch_check leak leak.no_dns_no_direct_traffic
  local v6q; v6q=$(pread leak-dns -vv | grep -ci "$SC_V6_NAME")
  if [[ $v6q == 0 ]]; then
    result PASS leak.no_dns_for_aaaa_only_name "0 queries for $SC_V6_NAME on this host"
  else
    result FAIL leak.no_dns_for_aaaa_only_name "$v6q packets name $SC_V6_NAME (other software on this host may have asked; check)"
  fi
  local relayips="" n; for n in "${NAMES[@]}"; do relayips+="${IP[$n]} "; done
  # The account server is not a relay and not a destination: the client
  # reports its usage there directly, outside any circuit.
  local acctips; acctips=$(getent ahosts "$SC_ACCOUNT_HOST" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')
  local bad="" acct=""
  for a in $remotes; do
    if [[ " $relayips " == *" $a "* || $a == 127.0.0.1 ]]; then continue; fi
    if [[ " $acctips " == *" $a "* ]]; then acct+="$a "; else bad+="$a "; fi
  done
  if [[ -z $bad ]]; then
    result PASS leak.client_sockets_only_relays "remotes: $remotes${acct:+(of which the account server $SC_ACCOUNT_HOST, contacted directly for bandwidth accounting: $acct)}"
  else
    result FAIL leak.client_sockets_only_relays "non-relay remotes: $bad"
  fi
  if [[ $listen != *0.0.0.0* && $listen != *'[::]'* && $listen == *"127.0.0.1"* ]]; then
    result PASS leak.listen_loopback_only "$listen"
  else
    result FAIL leak.listen_loopback_only "$listen"
  fi
}

t_failclosed() {
  watch_start fc 60
  local a b c
  a=$(FETCH_TIMEOUT=20 fetch "http://port.$TAG.$SC_NIP_SUFFIX:8080/")
  b=$(FETCH_TIMEOUT=20 fetch "http://10.1.2.3/")
  c=$(FETCH_TIMEOUT=20 fetch "http://localhost/")
  # curl's SOCKS errors end with the reply code in brackets.
  if [[ $a == *"(3)"* ]]; then
    result PASS failclosed.no_exit_for_port_reply3 "$a"
  else
    result FAIL failclosed.no_exit_for_port_reply3 "$a"
  fi
  if [[ $b == *"(2)"* ]]; then
    result PASS failclosed.exit_policy_private_reply2 "$b"
  else
    result FAIL failclosed.exit_policy_private_reply2 "$b"
  fi
  if [[ $c == *"(2)"* ]]; then
    result PASS failclosed.exit_policy_localhost_reply2 "$c"
  else
    result FAIL failclosed.exit_policy_localhost_reply2 "$c"
  fi
  watch_check fc failclosed.refusals_leak_nothing
}

# The path of the circuit that carries a new stream: opens a slow download,
# reads the client's status while it runs. "" when no stream could open.
path_under_stream() {
  curl --socks5-hostname "$SOCKS" -s -m 8 --limit-rate 100k -o /dev/null "$SC_BIG_URL" &
  local bg=$!
  sleep 3
  client_status | python3 -c 'import json,sys
s=json.load(sys.stdin)
c=[c for c in s["socks"]["circuits"] if c["streams"]>0 and not c["retired"]]
c.sort(key=lambda c: c["id"])
print(">".join(c[-1]["path"]) if c else "")' 2>/dev/null
  wait "$bg" 2>/dev/null
}

# Kill a relay in the middle of a transfer, check the stream fails closed
# and nothing goes direct, then restart it and time the recovery.
#
# Timing. The transfer is read by scallion-kill-probe.py at full speed, so
# no data waits in a buffer on this host, and two times are recorded
# separately: when the last byte arrived, and when the application saw the
# connection end. (Until 2026-12 this timed a rate-limited curl, which kept
# reading buffered data long after the hop was dead.) The kill time is the
# killed relay's host clock, the other two this host's: clock skew between
# the hosts is in the difference and is not measured here.
t_kill() { # t_kill ROLE(guard|middle|exit)
  local role=$1
  watch_start "kill-$role" 100
  local st=$OUT/kill-$role.probe.json
  rm -f "$st"
  "$PROBE" --socks "$SOCKS" --url "$SC_KILL_URL" --status "$st" --timeout 90 >/dev/null 2>"$OUT/kill-$role.probe.err" &
  local bg=$!
  # Wait until the transfer is under way.
  local i got=0
  for i in $(seq 240); do
    got=$(pfield "$st" raw_bytes)
    [[ ${got:-0} -ge $SC_KILL_AFTER_BYTES || $(pfield "$st" "done") == True ]] && break
    sleep 0.25
  done
  if [[ ${got:-0} -lt $SC_KILL_AFTER_BYTES || $(pfield "$st" "done") == True ]]; then
    result FAIL "chaos.kill_$role" "the transfer was not under way: ${got:-0} bytes, outcome $(pfield "$st" outcome) $(pfield "$st" detail) (is SC_KILL_URL big enough?)"
    kill "$bg" 2>/dev/null; wait "$bg" 2>/dev/null
    watch_check "kill-$role" "chaos.kill_${role}_leaks_nothing"
    return
  fi
  # The circuit carrying that transfer.
  local p; p=$(client_status | python3 -c 'import json,sys
s=json.load(sys.stdin)
c=[c for c in s["socks"]["circuits"] if c["streams"]>0 and not c["retired"]] or s["socks"]["circuits"]
print(">".join(c[0]["path"]) if c else "")')
  local idx; case $role in guard) idx=1;; middle) idx=2;; exit) idx=3;; esac
  local victim_peer; victim_peer=$(awk -F'>' -v i=$idx '{print $i}' <<<"$p")
  local guard_before; guard_before=$(awk -F'>' '{print $1}' <<<"$p")
  local victim=""; local n; for n in "${NAMES[@]}"; do [[ ${PEER[$n]} == "$victim_peer" ]] && victim=$n; done
  if [[ -z $victim ]]; then
    result FAIL "chaos.kill_$role" "no circuit to read the $role from: [$p]"
    kill "$bg" 2>/dev/null; wait "$bg" 2>/dev/null
    watch_check "kill-$role" "chaos.kill_${role}_leaks_nothing"
    return
  fi
  local log_from; log_from=$(wc -l <"$OUT/client.log")
  local sent; sent=$(date +%s.%N)
  local killed; killed=$(kill_relay "$victim" KILL | head -1)
  wait "$bg"; local rc=$?
  # What the client logged from the kill on: circuit and connection events.
  tail -n "+$((log_from + 1))" "$OUT/client.log" >"$OUT/kill-$role.client.log" 2>/dev/null
  local last end outcome bytes
  last=$(pfield "$st" last_byte); end=$(pfield "$st" end)
  outcome=$(pfield "$st" outcome); bytes=$(pfield "$st" raw_bytes)
  local d_last d_end d_quiet
  d_last=$(secs_between "$killed" "$last"); d_end=$(secs_between "$killed" "$end"); d_quiet=$(secs_between "$last" "$end")
  local timing="last byte arrived ${d_last}s after the kill, the application saw the connection end ${d_end}s after it (${d_quiet}s without data before the end)"
  local after; after=$(FETCH_TIMEOUT=25 fetch "http://after-kill-$role.$TAG.$SC_NIP_SUFFIX/")
  if [[ $rc != 0 && $outcome != complete ]]; then
    result PASS "chaos.kill_${role}_stream_fails" "$victim@${HOST[$victim]} killed mid-transfer; probe outcome $outcome after $bytes bytes: $(pfield "$st" detail)"
  else
    result FAIL "chaos.kill_${role}_stream_fails" "the transfer finished: outcome $outcome, $bytes bytes, $(pfield "$st" detail)"
  fi
  # A connection that only ended because the probe gave up was never told.
  if [[ $outcome == eof || $outcome == error ]]; then
    result PASS "chaos.kill_${role}_app_is_told" "$timing"
  else
    result FAIL "chaos.kill_${role}_app_is_told" "outcome $outcome: $timing"
  fi
  result INFO "chaos.kill_${role}_timing" "last_byte=+${d_last}s app_saw_end=+${d_end}s quiet=${d_quiet}s; kill sent at $sent (this host), signalled at $killed (${HOST[$victim]} clock); client log: kill-$role.client.log"
  if [[ $after != rc=0* ]]; then
    result PASS "chaos.kill_${role}_then_refused" "$after"
  else
    result INFO "chaos.kill_${role}_then_refused" "a path without $victim exists: $after"
  fi
  # With a second exit listed, the dead one must not keep requests failing:
  # at most one more request may walk into it (that failure puts it in
  # backoff), then a stream goes out through another exit, same guard.
  if [[ $role == exit && ${#EXIT_NAMES[@]} -ge 2 ]]; then
    local t r2="" won="" np2 g2 e2
    for t in 1 2; do
      r2=$(FETCH_TIMEOUT=45 fetch "http://takeover-$t.$TAG.$SC_NIP_SUFFIX/")
      [[ $r2 == *"http=$SC_HTTP_EXPECT"* ]] && { won=$t; break; }
    done
    np2=$(path_under_stream)
    g2=$(awk -F'>' '{print $1}' <<<"$np2"); e2=$(awk -F'>' '{print $3}' <<<"$np2")
    if [[ -n $won && -n $np2 && $e2 != "$victim_peer" && $g2 == "$guard_before" ]] && is_exit_peer "$e2"; then
      result PASS chaos.kill_exit_other_exit_takes_over "request $won of 2 worked; path $(named_path "$np2"); guard unchanged"
    else
      result FAIL chaos.kill_exit_other_exit_takes_over "last fetch: $r2; path now [$(named_path "$np2")]; guard before $(name_of "$guard_before")"
    fi
  fi
  watch_check "kill-$role" "chaos.kill_${role}_leaks_nothing"
  start_relay "$victim"
  local ok="" r
  local t0 t1
  t0=$(date +%s)
  for i in $(seq 40); do
    r=$(FETCH_TIMEOUT=20 fetch "http://recover-$role-$i.$TAG.$SC_NIP_SUFFIX/")
    [[ $r == *"http=$SC_HTTP_EXPECT"* ]] && { ok=1; break; }
    sleep 5
  done
  t1=$(date +%s)
  local np; np=$(newest_path)
  if [[ -n $ok ]]; then
    result PASS "chaos.kill_${role}_recovers" "after restart: ok in $((t1 - t0))s ($i tries), path $(named_path "$np")"
  else
    result FAIL "chaos.kill_${role}_recovers" "no success in $((t1 - t0))s: $r"
  fi
}

# Freeze a relay (SIGSTOP) in the middle of a transfer. Unlike a kill, the
# frozen process closes nothing: its connections stay open and its kernel
# keeps acknowledging what arrives, which is what the neighbours of a host
# that lost power or fell off the network see for as long as TCP is
# patient. Only the link keepalive (link protocol v3: a keepalive after 5 s
# without sending, a link closed after 20 s without hearing) notices that.
# The relay is thawed (SIGCONT) afterwards, not restarted.
SC_FREEZE_MAX_SECS=${SC_FREEZE_MAX_SECS:-30}
t_freeze() { # t_freeze ROLE(guard|middle|exit)
  local role=$1
  watch_start "freeze-$role" 80
  local st=$OUT/freeze-$role.probe.json
  rm -f "$st"
  "$PROBE" --socks "$SOCKS" --url "$SC_KILL_URL" --status "$st" --timeout 90 >/dev/null 2>"$OUT/freeze-$role.probe.err" &
  local bg=$!
  local i got=0
  for i in $(seq 240); do
    got=$(pfield "$st" raw_bytes)
    [[ ${got:-0} -ge $SC_KILL_AFTER_BYTES || $(pfield "$st" "done") == True ]] && break
    sleep 0.25
  done
  if [[ ${got:-0} -lt $SC_KILL_AFTER_BYTES || $(pfield "$st" "done") == True ]]; then
    result FAIL "chaos.freeze_$role" "the transfer was not under way: ${got:-0} bytes, outcome $(pfield "$st" outcome) $(pfield "$st" detail)"
    kill "$bg" 2>/dev/null; wait "$bg" 2>/dev/null
    watch_check "freeze-$role" "chaos.freeze_${role}_leaks_nothing"
    return
  fi
  local p; p=$(client_status | python3 -c 'import json,sys
s=json.load(sys.stdin)
c=[c for c in s["socks"]["circuits"] if c["streams"]>0 and not c["retired"]] or s["socks"]["circuits"]
print(">".join(c[0]["path"]) if c else "")')
  local idx; case $role in guard) idx=1;; middle) idx=2;; exit) idx=3;; esac
  local victim_peer; victim_peer=$(awk -F'>' -v i=$idx '{print $i}' <<<"$p")
  local victim=""; local n; for n in "${NAMES[@]}"; do [[ ${PEER[$n]} == "$victim_peer" ]] && victim=$n; done
  if [[ -z $victim ]]; then
    result FAIL "chaos.freeze_$role" "no circuit to read the $role from: [$p]"
    kill "$bg" 2>/dev/null; wait "$bg" 2>/dev/null
    watch_check "freeze-$role" "chaos.freeze_${role}_leaks_nothing"
    return
  fi
  local d; d=$(rdir "$victim")
  local log_from; log_from=$(wc -l <"$OUT/client.log")
  # Timed on this host's clock only: the relay hosts' clocks can be far off
  # (one was 77 s behind on 2026-12-22). The signal lands between `before`
  # and `after`, so the time since `before` is an upper bound on how long
  # the application waited, and the time since `after` a lower bound.
  local before after_sig
  before=$(date +%s.%N)
  on "${HOST[$victim]}" "kill -STOP \$(cat $d/pid)"
  after_sig=$(date +%s.%N)
  wait "$bg"; local rc=$?
  tail -n "+$((log_from + 1))" "$OUT/client.log" >"$OUT/freeze-$role.client.log" 2>/dev/null
  local last end outcome bytes d_last d_end
  last=$(pfield "$st" last_byte); end=$(pfield "$st" end)
  outcome=$(pfield "$st" outcome); bytes=$(pfield "$st" raw_bytes)
  d_last=$(secs_between "$before" "$last"); d_end=$(secs_between "$before" "$end")
  local d_end_min; d_end_min=$(secs_between "$after_sig" "$end")
  local timing="$victim@${HOST[$victim]} frozen after $bytes bytes; the application saw the connection end between ${d_end_min}s and ${d_end}s after the freeze, last byte at most ${d_last}s after it (outcome $outcome; this host's clock)"
  if [[ $rc != 0 && ( $outcome == eof || $outcome == error ) ]] && python3 -c "import sys; sys.exit(0 if float('$d_end') <= $SC_FREEZE_MAX_SECS else 1)" 2>/dev/null; then
    result PASS "chaos.freeze_${role}_app_is_told" "$timing (limit ${SC_FREEZE_MAX_SECS}s)"
  else
    result FAIL "chaos.freeze_${role}_app_is_told" "$timing (limit ${SC_FREEZE_MAX_SECS}s)"
  fi
  local after; after=$(FETCH_TIMEOUT=25 fetch "http://after-freeze-$role.$TAG.$SC_NIP_SUFFIX/")
  if [[ $after != rc=0* ]]; then
    result PASS "chaos.freeze_${role}_then_refused" "$after"
  else
    result INFO "chaos.freeze_${role}_then_refused" "a path without $victim exists: $after"
  fi
  watch_check "freeze-$role" "chaos.freeze_${role}_leaks_nothing"
  on "${HOST[$victim]}" "kill -CONT \$(cat $d/pid)"
  local ok="" r t0 t1
  t0=$(date +%s)
  for i in $(seq 40); do
    r=$(FETCH_TIMEOUT=20 fetch "http://thaw-$role-$i.$TAG.$SC_NIP_SUFFIX/")
    [[ $r == *"http=$SC_HTTP_EXPECT"* ]] && { ok=1; break; }
    sleep 5
  done
  t1=$(date +%s)
  if [[ -n $ok ]]; then
    result PASS "chaos.freeze_${role}_works_after_thaw" "ok in $((t1 - t0))s ($i tries), path $(named_path "$(newest_path)")"
  else
    result FAIL "chaos.freeze_${role}_works_after_thaw" "no success in $((t1 - t0))s: $r"
  fi
}

# ------------------------------------------------------------------ netem ---

ns_on() { on "$SC_NETNS_HOST" "$@"; }

t_netem() {
  [[ -n $SC_NETNS_HOST ]] || { result INFO netem "skipped (no SC_NETNS_HOST)"; return; }
  # Two namespaces joined by one veth: $NS (the client) and ${NS}g (a relay
  # gateway). netem shapes that veth only; no host interface is touched.
  # Neither namespace has a route out and the host firewall is unchanged:
  # the gateway reaches the host over unix sockets, and a forwarder on the
  # host carries those to the relays (ciphertext only).
  local d=$SC_NETNS_DIR/netem-client gw="" host_fw="" n i=1 peers=""
  ns_on "set -e; mkdir -p $d/bin $d/home/data $d/home/config
    sudo -n ip netns list | grep -qw '$NS' && { echo 'netns $NS exists'; exit 1; }
    sudo -n ip netns add $NS
    sudo -n ip netns add ${NS}g
    sudo -n ip link add ${NS}a netns $NS type veth peer name ${NS}b netns ${NS}g
    sudo -n ip netns exec $NS ip addr add 10.238.6.2/30 dev ${NS}a
    sudo -n ip netns exec ${NS}g ip addr add 10.238.6.1/30 dev ${NS}b
    sudo -n ip netns exec $NS ip link set ${NS}a up
    sudo -n ip netns exec ${NS}g ip link set ${NS}b up
    sudo -n ip netns exec $NS ip link set lo up
    sudo -n ip netns exec ${NS}g ip link set lo up" || { result FAIL netem.setup "could not create the namespaces"; return; }
  copy "$SC_NETNS_HOST" "$SC_CLIENT_BIN" "$d/bin/c0mpute"
  copy "$SC_NETNS_HOST" "$(dirname "$0")/scallion-tcp-forward.py" "$d/bin/fwd.py"
  for n in "${NAMES[@]}"; do
    gw+="10.238.6.1:$((47330 + i))=unix:$d/relay-$i.sock "
    host_fw+="unix:$d/relay-$i.sock=${IP[$n]}:${PORT[$n]} "
    peers+="/ip4/10.238.6.1/tcp/$((47330 + i))/p2p/${PEER[$n]},"
    i=$((i + 1))
  done
  ns_on "cd $d || exit 1; nohup python3 $d/bin/fwd.py $host_fw >fwd-host.log 2>&1 </dev/null & echo \$! > fwd-host.pid"
  local u; u=$(ns_on 'id -un')
  ns_on "cd $d || exit 1; sleep 1; sudo -n ip netns exec ${NS}g sudo -n -u $u nohup python3 $d/bin/fwd.py $gw >fwd-gw.log 2>&1 </dev/null & sleep 1; cat fwd-gw.log"
  local cenv="XDG_DATA_HOME=$d/home/data XDG_CONFIG_HOME=$d/home/config HOME=$d/home C0MPUTE_NO_AUTO_UPDATE=1 C0MPUTE_DISABLE_MDNS=1 C0MPUTE_BOOTSTRAP_MODE=community C0MPUTE_BOOTSTRAP_PEERS=${peers%,}"
  ns_on "cd $d || exit 1; sudo -n ip netns exec $NS sudo -n -u $u env $cenv nohup $d/bin/c0mpute scallion start --port 47320 >client.log 2>&1 </dev/null & sleep 2; pgrep -u $u -f '$d/bin/c0mpute' >/dev/null && echo started"
  local ok=""
  for i in $(seq 120); do
    if ns_on "python3 -c 'import json,sys; s=json.load(open(\"$d/home/data/c0mpute/scallion-client/status.json\")); sys.exit(0 if s[\"exits_known\"]>=1 and s[\"relays_known\"]>=${#NAMES[@]} else 1)'" 2>/dev/null; then ok=1; break; fi
    sleep 1
  done
  [[ -n $ok ]] || { result FAIL netem.client_up "the namespaced client heard no relays"; ns_on "tail -5 $d/client.log"; return; }
  nsfetch() { ns_on "sudo -n ip netns exec $NS sudo -n -u $u curl --socks5-hostname 127.0.0.1:47320 -sS -m ${2:-40} -o /dev/null -w 'rc=0 http=%{http_code} time=%{time_total}' '$1' 2>&1 || echo \" rc=\$?\""; }
  local base; base=$(nsfetch "http://netem-base.$TAG.$SC_NIP_SUFFIX/")
  if [[ $base == *"http=$SC_HTTP_EXPECT"* ]]; then
    result PASS netem.baseline "$base"
  else
    result FAIL netem.baseline "$base"
  fi
  local direct; direct=$(ns_on "sudo -n ip netns exec $NS curl -sS -m 5 -o /dev/null -w '%{http_code}' http://$SC_DEST_IP/ 2>&1; echo ' rc='\$?")
  result INFO netem.namespace_has_no_direct_route "direct curl inside the namespace: $direct"
  # Latency and loss, both directions, on the dedicated veth only.
  ns_on "sudo -n ip netns exec $NS tc qdisc add dev ${NS}a root netem delay 150ms 40ms loss 5% && sudo -n ip netns exec ${NS}g tc qdisc add dev ${NS}b root netem delay 150ms 40ms loss 5%"
  local okc=0 j r times=""
  for j in 1 2 3 4 5; do
    r=$(nsfetch "http://netem-lossy-$j.$TAG.$SC_NIP_SUFFIX/" 60)
    [[ $r == *"http=$SC_HTTP_EXPECT"* ]] && okc=$((okc + 1))
    times+="$(grep -o 'time=[0-9.]*' <<<"$r" | head -1) "
  done
  result INFO netem.delay150ms_loss5pct "$okc/5 fetches ok; $times"
  if [[ $okc -ge 1 ]]; then
    result PASS netem.works_under_loss "$okc/5"
  else
    result FAIL netem.works_under_loss "0/5"
  fi
  # Total loss: every request must fail, not go anywhere else.
  ns_on "sudo -n ip netns exec $NS tc qdisc change dev ${NS}a root netem loss 100% && sudo -n ip netns exec ${NS}g tc qdisc change dev ${NS}b root netem loss 100%"
  r=$(nsfetch "http://netem-blackhole.$TAG.$SC_NIP_SUFFIX/" 45)
  if [[ $r != *"http=$SC_HTTP_EXPECT"* ]]; then
    result PASS netem.blackhole_fails_closed "$r"
  else
    result FAIL netem.blackhole_fails_closed "$r"
  fi
  # Heal and time the recovery.
  ns_on "sudo -n ip netns exec $NS tc qdisc del dev ${NS}a root; sudo -n ip netns exec ${NS}g tc qdisc del dev ${NS}b root; true"
  local t0; t0=$(date +%s); ok=""
  for j in $(seq 30); do
    r=$(nsfetch "http://netem-heal-$j.$TAG.$SC_NIP_SUFFIX/" 30)
    [[ $r == *"http=$SC_HTTP_EXPECT"* ]] && { ok=1; break; }
    sleep 5
  done
  if [[ -n $ok ]]; then
    result PASS netem.recovers_after_heal "ok after $(( $(date +%s) - t0 ))s ($j tries)"
  else
    result FAIL netem.recovers_after_heal "no success in $(( $(date +%s) - t0 ))s: $r"
  fi
  ns_on "cat $d/home/data/c0mpute/scallion-client/status.json" >"$OUT/netem-client-status.json" 2>/dev/null
  ns_on "cp $d/client.log /dev/stdout" >"$OUT/netem-client.log" 2>/dev/null
  netem_down
}

netem_down() {
  [[ -n $SC_NETNS_HOST ]] || return 0
  local d=$SC_NETNS_DIR/netem-client
  # (ns_on sends the script on stdin, so these patterns never match the shell running them.)
  ns_on "pkill -u \$(id -un) -f '$d/bin/c0mpute' 2>/dev/null; pkill -u \$(id -un) -f '$d/bin/fwd.py' 2>/dev/null
    [ -f $d/fwd-host.pid ] && kill \$(cat $d/fwd-host.pid) 2>/dev/null; sleep 1
    sudo -n ip netns del $NS 2>/dev/null
    sudo -n ip netns del ${NS}g 2>/dev/null
    rm -rf $d; true"
}

# ------------------------------------------------------------------- down ---

down() {
  stop_client
  for n in "${NAMES[@]}"; do
    kill_relay "$n" TERM >/dev/null 2>&1
    on "${HOST[$n]}" "cp $(rdir "$n")/relay.log /dev/stdout 2>/dev/null" >"$OUT/relay-$n.log" 2>/dev/null
    on "${HOST[$n]}" "rm -rf $(rdir "$n")"
  done
  netem_down
  client_status >"$OUT/client-status-final.json" 2>/dev/null
  rm -rf "$CLIENT_HOME"
  log "stopped and removed: relays ${NAMES[*]}, client, netns"
}

summary() {
  {
    echo "run $RUN_ID tag $TAG"
    echo "client: $("$SC_CLIENT_BIN" --version 2>/dev/null)"
    for n in "${NAMES[@]}"; do echo "relay $n: ${HOST[$n]} ${IP[$n]}:${PORT[$n]} exit=${ISEXIT[$n]} ${PEER[$n]:-}"; done
    echo "kill probe: $SC_KILL_URL, killed after $SC_KILL_AFTER_BYTES bytes"
  } >"$OUT/meta.txt"
  echo "--- $OUT/results.txt"
  cat "$OUT/results.txt"
}

case ${1:-all} in
  up) up ;;
  down) down ;;
  all)
    trap 'down' EXIT
    up || exit 1
    skip circuit || t_circuit
    skip leak || t_leak
    skip failclosed || t_failclosed
    skip kill_middle || t_kill middle
    skip kill_guard || t_kill guard
    skip kill_exit || t_kill exit
    skip freeze_middle || t_freeze middle
    skip freeze_guard || t_freeze guard
    skip freeze_exit || t_freeze exit
    skip netem || t_netem
    summary
    ;;
  *) echo "usage: $0 all|up|down|plan" >&2; exit 2 ;;
esac
