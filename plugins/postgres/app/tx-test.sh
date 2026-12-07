#!/bin/bash
# Multi-statement transactions over the HTTP API against a real container (#782 step 4).
#   tx-test.sh [image]   (builds plugins/postgres/app when no image is given)
# Everything it makes is named c0-tx-test and removed at the end. Needs docker, curl.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
IMG=${1:-}
N=c0-tx-test
TOKEN=$(head -c 24 /dev/urandom | base64 | tr -d '/+=')
cleanup() { docker rm -f "$N" >/dev/null 2>&1; docker volume rm "$N" >/dev/null 2>&1; [ -n "${BUILT:-}" ] && docker rmi "$IMG" >/dev/null 2>&1; true; }
trap cleanup EXIT
if [ -z "$IMG" ]; then IMG=$N:latest; docker build -q -t "$IMG" "$here" >/dev/null; BUILT=1; fi
docker run -d --name "$N" --memory 512m -p 127.0.0.1::8080 -v "$N:/data" \
  -e POSTGRES_PASSWORD="$(head -c 24 /dev/urandom | base64 | tr -d '/+=')" -e DB_TOKEN="$TOKEN" "$IMG" >/dev/null
B="http://127.0.0.1:$(docker port $N 8080/tcp | head -1 | sed 's/.*://')"
for _ in $(seq 1 120); do curl -fsS -m 2 "$B/health" >/dev/null 2>&1 && break; sleep 1; done
fail() { echo "FAIL: $*" >&2; docker logs --tail 30 "$N" >&2; exit 1; }
ok() { echo "ok   $*"; }
post() { curl -sS -m 20 "$B$1" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "${2:-{\}}"; }
count() { post /v1/sql '{"query":"SELECT count(*)::int AS n FROM t"}' | sed -n 's/.*"n":\([0-9]*\).*/\1/p'; }

post /v1/sql '{"query":"CREATE TABLE t (id int primary key)"}' >/dev/null
r=$(post /v1/sql '{"statements":[{"query":"INSERT INTO t VALUES ($1)","params":[1]},{"query":"INSERT INTO t VALUES (2)"},{"query":"SELECT count(*)::int AS n FROM t"}]}')
[[ "$r" == *'"results":['* && "$r" == *'"n":2'* ]] || fail "batch: $r"
ok "an array of statements runs in one transaction and sees its own writes"
r=$(post /v1/sql '{"statements":[{"query":"INSERT INTO t VALUES (3)"},{"query":"INSERT INTO t VALUES (1)"}]}')
[[ "$r" == *'"statement":1'* && "$r" == *'"rolled_back":true'* ]] || fail "batch error: $r"
[ "$(count)" = 2 ] || fail "a failed batch left rows behind"
ok "a failing statement rolls the whole array back and is named"
r=$(post /v1/sql '{"statements":[{"query":"INSERT INTO t VALUES (4)"},{"query":"COMMIT"}]}')
[[ "$r" == *'leave out BEGIN'* ]] || fail "batch with COMMIT: $r"
ok "COMMIT inside an array is refused"

tx=$(post /v1/tx | sed -n 's/.*"tx":"\([0-9a-f]*\)".*/\1/p'); [ -n "$tx" ] || fail "no tx id"
post "/v1/tx/$tx/sql" '{"query":"INSERT INTO t VALUES (10)"}' | grep -q '"count":1' || fail "tx insert"
[ "$(count)" = 2 ] || fail "an uncommitted row is visible outside the transaction"
post "/v1/tx/$tx/sql" '{"query":"INSERT INTO t VALUES (11)"}' >/dev/null
post "/v1/tx/$tx/commit" | grep -q '"committed":true' || fail "commit"
[ "$(count)" = 4 ] || fail "commit lost rows"
ok "BEGIN, two calls, COMMIT: invisible until committed, then both rows"
tx=$(post /v1/tx | sed -n 's/.*"tx":"\([0-9a-f]*\)".*/\1/p')
post "/v1/tx/$tx/sql" '{"query":"DELETE FROM t"}' >/dev/null
post "/v1/tx/$tx/rollback" | grep -q '"committed":false' || fail "rollback"
[ "$(count)" = 4 ] || fail "rollback did not undo"
ok "rollback undoes"
tx=$(post /v1/tx '{"idleTimeoutMs":2000}' | sed -n 's/.*"tx":"\([0-9a-f]*\)".*/\1/p')
post "/v1/tx/$tx/sql" '{"query":"INSERT INTO t VALUES (20)"}' >/dev/null
sleep 4
post "/v1/tx/$tx/sql" '{"query":"SELECT 1"}' | grep -q 'no such transaction' || fail "idle tx still open"
[ "$(count)" = 4 ] || fail "an idle-timed-out transaction committed"
ok "an idle transaction is rolled back"
r=$(post /v1/sql '{"query":"INSERT INTO t VALUES (30); INSERT INTO t VALUES (31)"}')
[ "$(count)" = 6 ] || fail "plain multi-statement string changed: $r"
ok "a plain query string still works as before"
echo "all transaction checks passed"
