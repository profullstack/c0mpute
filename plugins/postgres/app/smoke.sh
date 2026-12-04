#!/bin/bash
# Smoke test for a running c0mpute db API: smoke.sh <base-url> <token> [<read-only token>]
# Exits non-zero on the first failed check.
set -euo pipefail
B=${1:?base url}; T=${2:?token}; R=${3:-}
H=(-H "authorization: Bearer $T" -H 'content-type: application/json')
# Never print the token: failure lines echo the curl arguments, which carry it.
fail() { local msg="$*"; msg=${msg//$T/<token>}; [[ -n "$R" ]] && msg=${msg//$R/<ro-token>}; echo "FAIL: $msg" >&2; exit 1; }
req() { curl -sS -w '\n%{http_code}' "$@"; }
check() { # check <expected-status> <jq-ish grep> <curl args...>
  local want=$1 grep=$2; shift 2
  local out code body
  out=$(req "$@"); code=${out##*$'\n'}; body=${out%$'\n'*}
  [[ "$code" == "$want" ]] || fail "$* -> HTTP $code (want $want): $body"
  [[ -z "$grep" || "$body" == *"$grep"* ]] || fail "$* -> body lacks '$grep': $body"
  echo "ok $want ${*: -1}"
}

check 200 '"ok":true' "$B/health"
check 401 'Bearer' "$B/v1/info"
check 200 '"pgvector":"0.8' "${H[@]}" "$B/v1/info"
check 200 '"postgis":"3.' "${H[@]}" "$B/v1/info"
# GIS: geography distance (Austin -> Dallas, about 293 km), GeoJSON, H3 cell, pgRouting, earthdistance
check 200 '"km":"29' "${H[@]}" -d '{"query":"SELECT round((ST_Distance(ST_MakePoint(-97.7431,30.2672)::geography, ST_MakePoint(-96.7970,32.7767)::geography)/1000)::numeric) AS km"}' "$B/v1/sql"
check 200 'Point' "${H[@]}" -d '{"query":"SELECT ST_AsGeoJSON(ST_SetSRID(ST_MakePoint(-97.7431,30.2672),4326)) AS g"}' "$B/v1/sql"
check 200 '"cell":"89' "${H[@]}" -d '{"query":"SELECT h3_lat_lng_to_cell(point(-97.7431,30.2672), 9)::text AS cell"}' "$B/v1/sql"
check 200 '"cost":3' "${H[@]}" -d '{"query":"SELECT max(agg_cost) AS cost FROM pgr_dijkstra($$SELECT * FROM (VALUES (1,1,2,1.0::float8,1.0::float8),(2,2,3,2.0,2.0),(3,1,3,5.0,5.0)) AS e(id,source,target,cost,reverse_cost)$$, 1, 3)"}' "$B/v1/sql"
check 200 '"mi":' "${H[@]}" -d '{"query":"SELECT round((point(-97.7431,30.2672) <@> point(-96.7970,32.7767))::numeric) AS mi"}' "$B/v1/sql"
check 200 '"command":"CREATE TABLE"' "${H[@]}" -d '{"query":"CREATE TABLE IF NOT EXISTS notes (id serial primary key, body text)"}' "$B/v1/sql"
check 200 '"count":1' "${H[@]}" -d '{"query":"INSERT INTO notes (body) VALUES ($1)","params":["hello"]}' "$B/v1/sql"
check 200 '"body":"hello"' "${H[@]}" -d '{"query":"SELECT body FROM notes WHERE body = $1","params":["hello"]}' "$B/v1/sql"
check 400 'syntax' "${H[@]}" -d '{"query":"SELEC 1"}' "$B/v1/sql"
check 200 '"upserted":3' "${H[@]}" -d '{"items":[
  {"id":"a","vector":[1,0,0],"text":"apples are red","metadata":{"kind":"fruit"}},
  {"id":"b","vector":[0.9,0.1,0],"text":"cherries are red too","metadata":{"kind":"fruit"}},
  {"id":"c","vector":[0,0,1],"text":"the sky is blue","metadata":{"kind":"sky"}}]}' "$B/v1/collections/smoke/upsert"
check 200 '"id":"a"' "${H[@]}" -d '{"vector":[1,0,0],"k":2}' "$B/v1/collections/smoke/query"
check 200 '"metadata":{"kind":"sky"}' "${H[@]}" -d '{"vector":[1,0,0],"k":1,"filter":{"kind":"sky"}}' "$B/v1/collections/smoke/query"
# metadata is stored as a jsonb object (not a JSON string), so ->> and @> on its keys work
check 200 '"t":"object"' "${H[@]}" -d '{"query":"SELECT jsonb_typeof(metadata) AS t, metadata->>'"'"'kind'"'"' AS kind FROM vec_smoke WHERE id = $1","params":["a"]}' "$B/v1/sql"
check 400 'dimensions' "${H[@]}" -d '{"vector":[1,0],"k":1}' "$B/v1/collections/smoke/query"
check 200 '"name":"smoke"' "${H[@]}" "$B/v1/collections"
check 200 '"deleted":1' "${H[@]}" -d '{"ids":["c"]}' "$B/v1/collections/smoke/delete"
check 200 '"ok":true' "${H[@]}" -X DELETE "$B/v1/collections/smoke"
check 200 '' "${H[@]}" -d '{"query":"DROP TABLE notes"}' "$B/v1/sql"

# readOnly: the agent door (role c0mpute_ro, READ ONLY transaction, one statement)
check 200 '"readOnly"' "${H[@]}" "$B/v1/info"
check 200 '"command":"SELECT"' "${H[@]}" -d '{"query":"CREATE TABLE ro_t AS SELECT g AS n FROM generate_series(1,25) g"}' "$B/v1/sql"
check 200 '"truncated":false' "${H[@]}" -d '{"query":"SELECT count(*)::int AS c FROM ro_t","readOnly":true}' "$B/v1/sql"
check 200 '"count":25' "${H[@]}" -d '{"query":"SELECT n FROM ro_t","readOnly":true,"maxRows":10}' "$B/v1/sql"
check 200 '"truncated":true' "${H[@]}" -d '{"query":"SELECT n FROM ro_t WHERE n > $1","params":[0],"readOnly":true,"maxRows":10}' "$B/v1/sql"
check 400 '' "${H[@]}" -d '{"query":"INSERT INTO ro_t VALUES (99)","readOnly":true}' "$B/v1/sql"
check 400 'exactly one' "${H[@]}" -d '{"query":"SELECT 1; COMMIT; DROP TABLE ro_t","readOnly":true}' "$B/v1/sql"
check 400 'control' "${H[@]}" -d '{"query":"SET TRANSACTION READ WRITE","readOnly":true}' "$B/v1/sql"
check 400 '' "${H[@]}" -d '{"query":"COPY (SELECT 1) TO PROGRAM '"'"'true'"'"'","readOnly":true}' "$B/v1/sql"
check 400 '' "${H[@]}" -d '{"query":"SELECT pg_read_file('"'"'/etc/passwd'"'"')","readOnly":true}' "$B/v1/sql"
check 400 '57014' "${H[@]}" -d '{"query":"SELECT pg_sleep(2)","readOnly":true,"timeoutMs":200}' "$B/v1/sql"
check 400 'readOnly must be a boolean' "${H[@]}" -d '{"query":"SELECT 1","readOnly":"yes"}' "$B/v1/sql"
# the escape attempt above left the table alone
check 200 '"c":25' "${H[@]}" -d '{"query":"SELECT count(*)::int AS c FROM ro_t","readOnly":true}' "$B/v1/sql"
check 200 'POSTGIS=' "${H[@]}" -d '{"query":"SELECT postgis_full_version() AS v","readOnly":true}' "$B/v1/sql"
check 200 '"d":' "${H[@]}" -d '{"query":"SELECT round(ST_DistanceSphere(ST_MakePoint(-122.4,37.8), ST_MakePoint(-73.9,40.7))::numeric) AS d","readOnly":true}' "$B/v1/sql"
if [[ -n "$R" ]]; then
  # the reader token (DB_RO_TOKEN): reads only, every SQL statement as the read-only role
  RH=(-H "authorization: Bearer $R" -H 'content-type: application/json')
  check 200 '"readerToken"' "${RH[@]}" "$B/v1/info"
  check 200 '"c":25' "${RH[@]}" -d '{"query":"SELECT count(*)::int AS c FROM ro_t"}' "$B/v1/sql"
  check 400 '' "${RH[@]}" -d '{"query":"INSERT INTO ro_t VALUES (100)"}' "$B/v1/sql"
  check 403 'readOnly: false' "${RH[@]}" -d '{"query":"SELECT 1","readOnly":false}' "$B/v1/sql"
  check 403 'only reads' "${RH[@]}" -d '{"dim":3}' "$B/v1/collections/nope"
  check 403 'only reads' "${RH[@]}" -X DELETE "$B/v1/collections/nope"
fi
check 200 '' "${H[@]}" -d '{"query":"DROP TABLE ro_t"}' "$B/v1/sql"
echo "all checks passed"
