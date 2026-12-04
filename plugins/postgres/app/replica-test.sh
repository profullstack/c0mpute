#!/bin/bash
# Read replicas on one box: a primary with DB_REPLICATION=1 and two hot standbys that bootstrap
# from it over HTTP and follow its WAL. Checks that replicas serve reads, catch up with new
# writes, refuse writes, and rebuild themselves after the primary restarts.
# Usage: replica-test.sh <image>
set -euo pipefail
IMG=${1:-c0db:test}
T=tok-test-123
NET=c0db-repl-test
api() { curl -sS -m 10 -H "authorization: Bearer $T" -H 'content-type: application/json' "$@"; }
sql() { api -d "{\"query\":\"$2\"}" "localhost:$1/v1/sql"; }
cleanup() { docker rm -f c0db-p c0db-r1 c0db-r2 >/dev/null 2>&1 || true; docker network rm $NET >/dev/null 2>&1 || true; }
wait_health() { for _ in $(seq 120); do curl -sf -m 3 "localhost:$1/health" >/dev/null && return 0; sleep 1; done; echo "FAIL: :$1 never became healthy"; docker logs "$2" 2>&1 | tail -20; exit 1; }
# Poll a replica until a query's output contains a string; prints how long it took.
until_has() { local t0=$SECONDS; for _ in $(seq 90); do [[ "$(sql "$1" "$2" 2>/dev/null)" == *"$3"* ]] && { echo "$((SECONDS - t0))"; return 0; }; sleep 1; done; echo "FAIL: :$1 never showed $3" >&2; exit 1; }

cleanup
docker network create $NET >/dev/null
docker run -d --name c0db-p --network $NET --memory 512m -e POSTGRES_PASSWORD=pw -e DB_TOKEN=$T -e DB_REPLICATION=1 -e DB_WAL_SWITCH_SECS=2 -p 127.0.0.1:18095:8080 "$IMG" >/dev/null
wait_health 18095 c0db-p
sql 18095 "CREATE TABLE r (id int primary key, v text); INSERT INTO r VALUES (1, 'before the replicas')" >/dev/null
api -d '{"items":[{"id":"x","vector":[0.1,0.2,0.3],"text":"kept"}]}' localhost:18095/v1/collections/rt/upsert >/dev/null

for n in 1 2; do
  docker run -d --name c0db-r$n --restart always --network $NET --memory 512m -e POSTGRES_PASSWORD=pw -e DB_TOKEN=$T \
    -e DB_ROLE=replica -e DB_PRIMARY_URL=http://c0db-p:8080 -p 127.0.0.1:1809$((5 + n)):8080 "$IMG" >/dev/null
done
wait_health 18096 c0db-r1; wait_health 18097 c0db-r2
for port in 18096 18097; do
  [[ "$(sql $port 'SELECT v FROM r')" == *"before the replicas"* ]] || { echo "FAIL: replica :$port lacks the base data"; exit 1; }
  [[ "$(api localhost:$port/v1/info)" == *'"role":"replica"'* ]] || { echo "FAIL: :$port does not say it is a replica"; exit 1; }
  [[ "$(api -d '{"vector":[0.1,0.2,0.3],"k":1}' localhost:$port/v1/collections/rt/query)" == *kept* ]] || { echo "FAIL: vector query on :$port"; exit 1; }
done
echo "ok   both replicas bootstrapped from the primary and serve reads"

sql 18095 "INSERT INTO r VALUES (2, 'after the replicas')" >/dev/null
echo "ok   replica 1 caught up in $(until_has 18096 'SELECT v FROM r WHERE id = 2' 'after the replicas') s, replica 2 in $(until_has 18097 'SELECT v FROM r WHERE id = 2' 'after the replicas') s"

w=$(sql 18096 "INSERT INTO r VALUES (3, 'nope')")
[[ "$w" == *"read-only"* || "$w" == *"read replica"* || "$w" == *"recovery"* ]] || { echo "FAIL: a replica accepted a write: $w"; exit 1; }
[[ "$(api -X POST -d '{"dim":3}' localhost:18096/v1/collections/nope)" == *"read replica"* ]] || { echo "FAIL: a replica accepted a collection create"; exit 1; }
ro=$(api -d '{"query":"SELECT count(*)::int AS n FROM r","readOnly":true}' localhost:18097/v1/sql)
[[ "$ro" == *'"n":2'* ]] || { echo "FAIL: readOnly on a replica: $ro"; exit 1; }
[[ "$(api localhost:18096/v1/replication/info)" == *"is a replica"* ]] || { echo "FAIL: a replica served replication"; exit 1; }
echo "ok   replicas refuse writes and answer read-only SQL"

# The primary restarts: its history may no longer be what the replicas replayed, so each one
# must notice, exit, and come back from a fresh base backup with everything.
docker restart c0db-p >/dev/null; wait_health 18095 c0db-p
sql 18095 "INSERT INTO r VALUES (4, 'after the primary restarted')" >/dev/null
echo "ok   after a primary restart, replica 1 rebuilt and caught up in $(until_has 18096 'SELECT v FROM r WHERE id = 4' 'after the primary restarted') s, replica 2 in $(until_has 18097 'SELECT v FROM r WHERE id = 4' 'after the primary restarted') s"
[[ "$(sql 18097 'SELECT count(*)::int AS n FROM r')" == *'"n":3'* ]] || { echo "FAIL: replica 2 row count"; exit 1; }
echo "     replica 1 base backups taken: $(docker logs c0db-r1 2>&1 | grep -c 'base backup restored')"
cleanup
echo "replica test passed"
