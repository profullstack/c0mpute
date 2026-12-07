#!/bin/bash
# Streaming copies end to end on one docker host (DIP 0047 phase 2), without a c0mpute network:
# two containers from this image laid out exactly as the node lays them out (/run/c0mpute/{pg,up,io}
# bind mounts, C0MPUTE_ROLE, C0MPUTE_NODE_TAG), with a small socket relay standing in for the
# node's tunnel (up/.s.PGSQL.5432 on the follower -> pg/.s.PGSQL.5432 on the primary).
#
#   stream-test.sh [image]        (builds plugins/postgres/app when no image is given)
#
# Checks: a follower takes a base backup and streams; writes reach it; the primary reports the
# follower and its lag in status.json; DB_SYNC=strict makes a commit wait while no follower
# streams; DB_SYNC=on stops waiting after the grace period; a follower promoted to primary keeps
# every committed row and takes writes; the old primary comes back as a follower, throws its
# diverged data away for a fresh base backup, and streams from the new primary.
# Everything it makes is named c0-stream-test-* and removed at the end. Needs docker, python3, curl.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
IMG=${1:-}
P=c0-stream-test
WORK=${STREAM_TEST_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/$P.XXXXXX")}
PW=$(head -c 24 /dev/urandom | base64 | tr -d '/+=')
TOKEN=$(head -c 24 /dev/urandom | base64 | tr -d '/+=')
TAG_A=c0_aaaaaaaaaaaa
TAG_B=c0_bbbbbbbbbbbb
relays=()

cleanup() {
  set +e
  for r in "${relays[@]}"; do kill "$r" 2>/dev/null; done
  docker rm -f "$P-a" "$P-b" >/dev/null 2>&1
  docker volume rm "$P-a" "$P-b" >/dev/null 2>&1
  [ -n "${BUILT:-}" ] && docker rmi "$IMG" >/dev/null 2>&1
  # The containers wrote as their own uid; a throwaway container removes what we cannot.
  docker run --rm -v "$WORK:/w" --entrypoint sh "${IMG:-alpine}" -c 'rm -rf /w/*' >/dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT

if [ -z "$IMG" ]; then
  IMG=$P:latest
  docker build -q -t "$IMG" "$here" >/dev/null
  BUILT=1
fi

fail() { echo "FAIL: $*" >&2; docker logs --tail 40 "$P-a" 2>&1 | sed 's/^/  a| /' >&2; docker logs --tail 40 "$P-b" 2>&1 | sed 's/^/  b| /' >&2; exit 1; }
ok() { echo "ok   $*"; }

for n in a b; do
  mkdir -p "$WORK/$n/pg" "$WORK/$n/up" "$WORK/$n/io"
  chmod 0777 "$WORK/$n/pg" "$WORK/$n/io"; chmod 0755 "$WORK/$n/up" "$WORK/$n" "$WORK"
done

# relay <follower> <primary>: what the two nodes' tunnel does, minus the network.
relay() {
  python3 - "$WORK/$1/up/.s.PGSQL.5432" "$WORK/$2/pg/.s.PGSQL.5432" <<'PY' &
import asyncio, os, sys
listen, target = sys.argv[1], sys.argv[2]
async def pipe(r, w):
    try:
        while (b := await r.read(65536)):
            w.write(b); await w.drain()
    except Exception: pass
    finally:
        w.close()
async def handle(r1, w1):
    try:
        r2, w2 = await asyncio.open_unix_connection(target)
    except Exception:
        w1.close(); return
    await asyncio.gather(pipe(r1, w2), pipe(r2, w1))
async def main():
    if os.path.exists(listen): os.unlink(listen)
    srv = await asyncio.start_unix_server(handle, path=listen)
    os.chmod(listen, 0o777)
    async with srv: await srv.serve_forever()
asyncio.run(main())
PY
  relays+=($!)
}

# run <name> <role> <tag> [sync]
run() {
  docker rm -f "$P-$1" >/dev/null 2>&1 || true
  docker run -d --name "$P-$1" --memory 512m -p 127.0.0.1::8080 \
    -v "$P-$1:/data" \
    -v "$WORK/$1/pg:/run/c0mpute/pg" -v "$WORK/$1/up:/run/c0mpute/up:ro" -v "$WORK/$1/io:/run/c0mpute/io" \
    -e POSTGRES_PASSWORD="$PW" -e DB_TOKEN="$TOKEN" \
    -e C0MPUTE_REPLICATION=stream -e C0MPUTE_ROLE="$2" -e C0MPUTE_NODE_TAG="$3" -e C0MPUTE_EPOCH=1 \
    -e DB_SYNC="${4:-off}" "$IMG" >/dev/null
}
port() { docker port "$P-$1" 8080/tcp | head -1 | sed 's/.*://'; }
sql() { # sql <name> <json body> [max secs]
  curl -sS -m "${3:-20}" "http://127.0.0.1:$(port "$1")/v1/sql" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "$2"
}
wait_health() {
  for _ in $(seq 1 150); do
    curl -fsS -m 2 "http://127.0.0.1:$(port "$1" 2>/dev/null || echo 1)/health" >/dev/null 2>&1 && return 0
    sleep 1
  done
  fail "$1 never became healthy"
}
status() { cat "$WORK/$1/io/status.json" 2>/dev/null || echo '{}'; }
wait_for() { # wait_for <secs> <what> <command...>
  local secs=$1 what=$2; shift 2
  for _ in $(seq 1 "$secs"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  fail "$what"
}

# 1. Primary and follower.
run a primary "$TAG_A"
wait_health a
ok "primary up"
relay b a
run b standby "$TAG_B"
wait_health b
wait_for 60 "follower never streamed" grep -q '"streaming":true' "$WORK/b/io/status.json"
ok "follower took a base backup and streams"

sql a '{"query":"CREATE TABLE t (id int primary key, body text)"}' | grep -q CREATE || fail "create table"
sql a '{"query":"INSERT INTO t VALUES (1, $1)","params":["one"]}' | grep -q '"count":1' || fail "insert"
wait_for 15 "write never reached the follower" sh -c "curl -sS -m 5 http://127.0.0.1:$(port b)/v1/sql -H 'authorization: Bearer $TOKEN' -H 'content-type: application/json' -d '{\"query\":\"SELECT body FROM t WHERE id = 1\",\"readOnly\":true}' | grep -q '\"one\"'"
ok "a write on the primary is readable on the follower"
sql b '{"query":"INSERT INTO t VALUES (9, $1)","params":["no"]}' | grep -qi 'read' || fail "follower took a write"
ok "the follower refuses writes"
wait_for 10 "primary status lacks the follower" grep -q "\"name\":\"$TAG_B\"" "$WORK/a/io/status.json"
status a | grep -q '"replay_lsn"' || fail "no replay_lsn in the primary status"
ok "primary reports the follower and its replay position: $(status a | head -c 300)"

# 2. Synchronous commit.
echo "{\"names\":[\"$TAG_B\"]}" > "$WORK/a/io/standbys.json"
chmod 0644 "$WORK/a/io/standbys.json" # as the node writes it
docker rm -f "$P-a" >/dev/null; run a primary "$TAG_A" strict; wait_health a
wait_for 30 "strict sync never named the follower" sh -c "grep -q '\"sync\":\"strict\"' $WORK/a/io/status.json && grep -q '\"sync_state\":\"quorum\"' $WORK/a/io/status.json"
t0=$(date +%s); sql a '{"query":"INSERT INTO t VALUES (2, $1)","params":["two"]}' | grep -q '"count":1' || fail "sync insert"
(( $(date +%s) - t0 < 5 )) || fail "a synchronous commit with a streaming follower was slow"
ok "strict: commits succeed fast while the follower streams"
kill "${relays[0]}"; relays=()
docker restart "$P-b" >/dev/null # drop its connection now
sleep 2
t0=$(date +%s); sql a '{"query":"INSERT INTO t VALUES (3, $1)","params":["three"]}' 25 >/dev/null || true
waited=$(( $(date +%s) - t0 ))
(( waited >= 10 )) || fail "strict: a commit with no follower returned after ${waited}s instead of waiting"
ok "strict: with no follower a commit waits (still waiting when the client gave up after ${waited}s)"
relay b a
wait_for 60 "follower did not come back" grep -q '"streaming":true' "$WORK/b/io/status.json"
docker rm -f "$P-a" >/dev/null; run a primary "$TAG_A" on; wait_health a
kill "${relays[0]}"; relays=(); docker restart "$P-b" >/dev/null
sleep 14 # past the grace period
wait_for 10 "on: never degraded" grep -q '"sync":"degraded"' "$WORK/a/io/status.json"
t0=$(date +%s); sql a '{"query":"INSERT INTO t VALUES (4, $1)","params":["four"]}' | grep -q '"count":1' || fail "degraded insert"
(( $(date +%s) - t0 < 5 )) || fail "on: still waiting after the grace period"
ok "on: with no follower streaming, commits stop waiting after the grace period"
relay b a
wait_for 60 "follower did not come back" grep -q '"streaming":true' "$WORK/b/io/status.json"
wait_for 20 "follower missed rows" sh -c "curl -sS -m 5 http://127.0.0.1:$(port b)/v1/sql -H 'authorization: Bearer $TOKEN' -H 'content-type: application/json' -d '{\"query\":\"SELECT count(*)::int AS n FROM t\",\"readOnly\":true}' | grep -q '\"n\":4'"
ok "the follower caught up on everything after reconnecting"

# 3. Failover: the primary goes, the follower is promoted on its own volume.
kill "${relays[0]}"; relays=()
docker rm -f "$P-a" >/dev/null
docker rm -f "$P-b" >/dev/null; run b primary "$TAG_B"; wait_health b
sql b '{"query":"SELECT count(*)::int AS n FROM t"}' | grep -q '"n":4' || fail "promoted copy lost rows: $(sql b '{"query":"SELECT * FROM t"}')"
sql b '{"query":"INSERT INTO t VALUES (5, $1)","params":["five"]}' | grep -q '"count":1' || fail "promoted copy refuses writes"
ok "promoted follower kept every committed row and takes writes"

# 4. The old primary comes back as a follower of the new one: fresh base backup, then streams.
relay a b
run a standby "$TAG_A"
wait_health a
wait_for 90 "old primary never streamed from the new one" grep -q '"streaming":true' "$WORK/a/io/status.json"
docker logs "$P-a" 2>&1 | grep -q 'taking a base backup' || fail "the old primary did not start over from a base backup"
wait_for 15 "old primary missed the new write" sh -c "curl -sS -m 5 http://127.0.0.1:$(port a)/v1/sql -H 'authorization: Bearer $TOKEN' -H 'content-type: application/json' -d '{\"query\":\"SELECT body FROM t WHERE id = 5\",\"readOnly\":true}' | grep -q five"
ok "the fenced old primary re-bootstrapped and follows the new primary"
echo "all streaming checks passed"
