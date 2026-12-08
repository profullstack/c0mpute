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
#
# Configuration (environment; defaults are the hosts used for the first run):
#   SC_WORK            scratch dir on this machine (client, results). Required.
#   SC_RELAY_BIN       scallion_testnet_relay binary (Linux x86_64) on this machine. Required.
#   SC_CLIENT_BIN      c0mpute binary for the client on this machine. Required.
#   SC_RELAYS          space-separated name|ssh-host|listen-ip|port|remote-dir|exit
#                      ("local" as ssh-host runs it here). Exactly one exit.
#   SC_SOCKS_PORT      loopback SOCKS5 port for the client (default 29320)
#   SC_CAPTURE         command prefix that runs tcpdump as root here, read only
#                      (default: ssh root@localhost)
#   SC_DEST_IP / SC_DEST_IP6   a web server on port 80 nothing else here talks to
#   SC_NIP_SUFFIX      wildcard DNS suffix resolving to SC_DEST_IP (nip.io style)
#   SC_V6_NAME         a name with only an AAAA record, served on port 80
#   SC_BIG_URL         a large download for mid-stream kills (fetched rate-limited)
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
SC_NETNS_HOST=${SC_NETNS_HOST-devchovy}
SC_NETNS_DIR=${SC_NETNS_DIR:-/mnt/vdb/scallion-test}
SC_SKIP=${SC_SKIP:-}

RUN_ID=${SC_RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)}
TAG="sc386r$(date +%s)$RANDOM"   # unique label inside every test hostname
OUT=$SC_WORK/results/$RUN_ID
CLIENT_HOME=$SC_WORK/client
SOCKS=127.0.0.1:$SC_SOCKS_PORT
NS=sc386
mkdir -p "$OUT"

declare -A HOST IP PORT DIR ISEXIT PEER
NAMES=()
EXIT_NAME=""
for spec in $SC_RELAYS; do
  IFS='|' read -r n h ip port dir ex <<<"$spec"
  NAMES+=("$n"); HOST[$n]=$h; IP[$n]=$ip; PORT[$n]=$port; DIR[$n]=$dir; ISEXIT[$n]=$ex
  [[ $ex == 1 ]] && EXIT_NAME=$n
done
[[ -n $EXIT_NAME ]] || { echo "SC_RELAYS needs one exit" >&2; exit 2; }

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

kill_relay() { # kill_relay NAME [SIGNAL]
  local d; d=$(rdir "$1")
  on "${HOST[$1]}" "kill -${2:-TERM} \$(cat $d/pid) 2>/dev/null; sleep 1; kill -0 \$(cat $d/pid) 2>/dev/null && kill -KILL \$(cat $d/pid); true"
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
  env $(client_env) nohup "$SC_CLIENT_BIN" scallion start --port "$SC_SOCKS_PORT" \
    >>"$OUT/client.log" 2>&1 </dev/null &
  echo $! >"$CLIENT_HOME/pid"
  local i s
  for i in $(seq 120); do
    s=$(client_status)
    if [[ -n $s ]] && [[ $(jget exits_known <<<"$s") -ge 1 ]] && [[ $(jget relays_known <<<"$s") -ge ${#NAMES[@]} ]]; then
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
  start_relay "$EXIT_NAME"
  for n in "${NAMES[@]}"; do [[ $n != "$EXIT_NAME" ]] && start_relay "$n"; done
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
  [[ $exit_hop == "${PEER[$EXIT_NAME]}" ]] && result PASS circuit.exit_is_the_exit_host "$(name_of "$exit_hop")" \
    || result FAIL circuit.exit_is_the_exit_host "exit hop $exit_hop"
  local hosts; hosts=$(for x in ${p//>/ }; do name_of "$x"; done | sed 's/.*@//' | sort -u | wc -l)
  result INFO circuit.distinct_hosts "$hosts hosts on the path"
}

t_leak() {
  watch_start leak 75
  local r1 r2 r3 r4 r5 ip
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
  [[ $r1 == *http=301* ]] && result PASS leak.http_by_name_works "$r1" || result FAIL leak.http_by_name_works "$r1"
  [[ $r2 == *http=301* ]] && result PASS leak.ipv6_literal_via_exit "$r2" || result FAIL leak.ipv6_literal_via_exit "$r2"
  [[ $r3 == rc=0* ]] && result PASS leak.aaaa_only_name_via_exit "$r3" || result FAIL leak.aaaa_only_name_via_exit "$r3"
  [[ $r4 == *http=301* ]] && result PASS leak.ipv4_literal_via_exit "$r4" || result FAIL leak.ipv4_literal_via_exit "$r4"
  result INFO leak.egress_ip_seen_by_destination "$ip"
  watch_check leak leak.no_dns_no_direct_traffic
  local v6q; v6q=$(pread leak-dns -vv | grep -ci "$SC_V6_NAME")
  [[ $v6q == 0 ]] && result PASS leak.no_dns_for_aaaa_only_name "0 queries for $SC_V6_NAME on this host" \
    || result FAIL leak.no_dns_for_aaaa_only_name "$v6q packets name $SC_V6_NAME (other software on this host may have asked; check)"
  local relayips="" n; for n in "${NAMES[@]}"; do relayips+="${IP[$n]} "; done
  local bad=""; for a in $remotes; do [[ " $relayips " == *" $a "* || $a == 127.0.0.1 ]] || bad+="$a "; done
  [[ -z $bad ]] && result PASS leak.client_sockets_only_relays "remotes: $remotes" || result FAIL leak.client_sockets_only_relays "non-relay remotes: $bad"
  [[ $listen != *0.0.0.0* && $listen != *'[::]'* && $listen == *"127.0.0.1"* ]] && result PASS leak.listen_loopback_only "$listen" \
    || result FAIL leak.listen_loopback_only "$listen"
}

t_failclosed() {
  watch_start fc 60
  local a b c
  a=$(FETCH_TIMEOUT=20 fetch "http://port.$TAG.$SC_NIP_SUFFIX:8080/")
  b=$(FETCH_TIMEOUT=20 fetch "http://10.1.2.3/")
  c=$(FETCH_TIMEOUT=20 fetch "http://localhost/")
  # curl's SOCKS errors end with the reply code in brackets.
  [[ $a == *"(3)"* ]] && result PASS failclosed.no_exit_for_port_reply3 "$a" || result FAIL failclosed.no_exit_for_port_reply3 "$a"
  [[ $b == *"(2)"* ]] && result PASS failclosed.exit_policy_private_reply2 "$b" || result FAIL failclosed.exit_policy_private_reply2 "$b"
  [[ $c == *"(2)"* ]] && result PASS failclosed.exit_policy_localhost_reply2 "$c" || result FAIL failclosed.exit_policy_localhost_reply2 "$c"
  watch_check fc failclosed.refusals_leak_nothing
}

# Kill a relay in the middle of a transfer, check the stream fails closed
# and nothing goes direct, then restart it and time the recovery.
t_kill() { # t_kill ROLE(guard|middle|exit)
  local role=$1
  watch_start "kill-$role" 100
  local errf=$OUT/kill-$role.curl
  curl --socks5-hostname "$SOCKS" -sS -m 90 --limit-rate 150k -o /dev/null -w '%{size_download}' "$SC_BIG_URL" >"$errf.out" 2>"$errf.err" &
  local bg=$!
  sleep 10
  # The circuit carrying that transfer.
  local p; p=$(client_status | python3 -c 'import json,sys
s=json.load(sys.stdin)
c=[c for c in s["socks"]["circuits"] if c["streams"]>0 and not c["retired"]] or s["socks"]["circuits"]
print(">".join(c[0]["path"]) if c else "")')
  local idx; case $role in guard) idx=1;; middle) idx=2;; exit) idx=3;; esac
  local victim_peer; victim_peer=$(awk -F'>' -v i=$idx '{print $i}' <<<"$p")
  local victim=""; local n; for n in "${NAMES[@]}"; do [[ ${PEER[$n]} == "$victim_peer" ]] && victim=$n; done
  [[ -n $victim ]] || { result FAIL "chaos.kill_$role" "no circuit to read the $role from: [$p]"; wait $bg; return; }
  kill_relay "$victim" KILL
  local t0; t0=$(date +%s)
  wait $bg; local rc=$?
  local t1; t1=$(date +%s)
  local after; after=$(FETCH_TIMEOUT=25 fetch "http://after-kill-$role.$TAG.$SC_NIP_SUFFIX/")
  if [[ $rc != 0 ]]; then
    result PASS "chaos.kill_${role}_stream_fails" "$victim@${HOST[$victim]} killed mid-transfer; curl rc=$rc after $((t1 - t0))s, $(cat "$errf.out") bytes, $(head -c 120 "$errf.err" | tr '\n' ' ')"
  else
    result FAIL "chaos.kill_${role}_stream_fails" "curl finished rc=0 with $(cat "$errf.out") bytes"
  fi
  [[ $after != rc=0* ]] && result PASS "chaos.kill_${role}_then_refused" "$after" || result INFO "chaos.kill_${role}_then_refused" "a path without $victim exists: $after"
  watch_check "kill-$role" "chaos.kill_${role}_leaks_nothing"
  start_relay "$victim"
  local i ok="" r
  t0=$(date +%s)
  for i in $(seq 40); do
    r=$(FETCH_TIMEOUT=20 fetch "http://recover-$role-$i.$TAG.$SC_NIP_SUFFIX/")
    [[ $r == *http=301* ]] && { ok=1; break; }
    sleep 5
  done
  t1=$(date +%s)
  local np; np=$(circuit_paths | grep -v retired | head -1 | awk '{print $1}')
  [[ -n $ok ]] && result PASS "chaos.kill_${role}_recovers" "after restart: ok in $((t1 - t0))s ($i tries), path $(named_path "$np")" \
    || result FAIL "chaos.kill_${role}_recovers" "no success in $((t1 - t0))s: $r"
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
  [[ $base == *http=301* ]] && result PASS netem.baseline "$base" || result FAIL netem.baseline "$base"
  local direct; direct=$(ns_on "sudo -n ip netns exec $NS curl -sS -m 5 -o /dev/null -w '%{http_code}' http://$SC_DEST_IP/ 2>&1; echo ' rc='\$?")
  result INFO netem.namespace_has_no_direct_route "direct curl inside the namespace: $direct"
  # Latency and loss, both directions, on the dedicated veth only.
  ns_on "sudo -n ip netns exec $NS tc qdisc add dev ${NS}a root netem delay 150ms 40ms loss 5% && sudo -n ip netns exec ${NS}g tc qdisc add dev ${NS}b root netem delay 150ms 40ms loss 5%"
  local okc=0 j r times=""
  for j in 1 2 3 4 5; do
    r=$(nsfetch "http://netem-lossy-$j.$TAG.$SC_NIP_SUFFIX/" 60)
    [[ $r == *http=301* ]] && okc=$((okc + 1))
    times+="$(grep -o 'time=[0-9.]*' <<<"$r" | head -1) "
  done
  result INFO netem.delay150ms_loss5pct "$okc/5 fetches ok; $times"
  [[ $okc -ge 1 ]] && result PASS netem.works_under_loss "$okc/5" || result FAIL netem.works_under_loss "0/5"
  # Total loss: every request must fail, not go anywhere else.
  ns_on "sudo -n ip netns exec $NS tc qdisc change dev ${NS}a root netem loss 100% && sudo -n ip netns exec ${NS}g tc qdisc change dev ${NS}b root netem loss 100%"
  r=$(nsfetch "http://netem-blackhole.$TAG.$SC_NIP_SUFFIX/" 45)
  [[ $r != *http=301* ]] && result PASS netem.blackhole_fails_closed "$r" || result FAIL netem.blackhole_fails_closed "$r"
  # Heal and time the recovery.
  ns_on "sudo -n ip netns exec $NS tc qdisc del dev ${NS}a root; sudo -n ip netns exec ${NS}g tc qdisc del dev ${NS}b root; true"
  local t0; t0=$(date +%s); ok=""
  for j in $(seq 30); do
    r=$(nsfetch "http://netem-heal-$j.$TAG.$SC_NIP_SUFFIX/" 30)
    [[ $r == *http=301* ]] && { ok=1; break; }
    sleep 5
  done
  [[ -n $ok ]] && result PASS netem.recovers_after_heal "ok after $(( $(date +%s) - t0 ))s ($j tries)" \
    || result FAIL netem.recovers_after_heal "no success in $(( $(date +%s) - t0 ))s: $r"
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
    kill_relay "$n" TERM 2>/dev/null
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
    skip netem || t_netem
    summary
    ;;
  *) echo "usage: $0 all|up|down" >&2; exit 2 ;;
esac
