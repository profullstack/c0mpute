#!/bin/bash
# WAL archive and point-in-time restore against real containers (#782 step 2), without a network:
# the archiving primary is laid out as the node lays it out (/run/c0mpute/{pg,up,io,arch}), and the
# files it hands to /run/c0mpute/arch are staged into fresh databases through /v1/restore, which is
# what `c0mpute db restore` does after reading them back from c0mpute storage.
#   pitr-test.sh [image]
# Everything it makes is named c0-pitr-test-* and removed at the end. Needs docker, curl, python3.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
IMG=${1:-}
P=c0-pitr-test
WORK=$(mktemp -d "${TMPDIR:-/tmp}/$P.XXXXXX")
TOKEN=$(head -c 24 /dev/urandom | base64 | tr -d '/+=')
cleanup() {
  set +e
  docker rm -f "$P-a" "$P-b" "$P-c" >/dev/null 2>&1
  docker volume rm "$P-a" "$P-b" "$P-c" >/dev/null 2>&1
  docker run --rm -v "$WORK:/w" --entrypoint sh "$IMG" -c 'rm -rf /w/*' >/dev/null 2>&1
  [ -n "${BUILT:-}" ] && docker rmi "$IMG" >/dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT
if [ -z "$IMG" ]; then IMG=$P:latest; docker build -q -t "$IMG" "$here" >/dev/null; BUILT=1; fi
fail() { echo "FAIL: $*" >&2; for n in a b c; do docker logs --tail 30 "$P-$n" 2>&1 | sed "s/^/  $n| /" >&2; done; exit 1; }
ok() { echo "ok   $*"; }
chmod 0755 "$WORK"
mkdir -p "$WORK/a/pg" "$WORK/a/up" "$WORK/a/io" "$WORK/a/arch"
chmod 0777 "$WORK/a/pg" "$WORK/a/io" "$WORK/a/arch"; chmod 0755 "$WORK/a" "$WORK/a/up"

docker run -d --name "$P-a" --memory 512m -p 127.0.0.1::8080 -v "$P-a:/data" \
  -v "$WORK/a/pg:/run/c0mpute/pg" -v "$WORK/a/up:/run/c0mpute/up:ro" -v "$WORK/a/io:/run/c0mpute/io" -v "$WORK/a/arch:/run/c0mpute/arch" \
  -e POSTGRES_PASSWORD=pw-a -e DB_TOKEN="$TOKEN" -e C0MPUTE_REPLICATION=stream -e C0MPUTE_ROLE=primary \
  -e C0MPUTE_NODE_TAG=c0_aaaaaaaaaaaa -e C0MPUTE_WAL_ARCHIVE=1 -e DB_ARCHIVE_TIMEOUT=5 "$IMG" >/dev/null
plain() { docker run -d --name "$P-$1" --memory 512m -p 127.0.0.1::8080 -v "$P-$1:/data" -e POSTGRES_PASSWORD="pw-$1" -e DB_TOKEN="$TOKEN" "$IMG" >/dev/null; }
url() { echo "http://127.0.0.1:$(docker port "$P-$1" 8080/tcp | head -1 | sed 's/.*://')"; }
health() { for _ in $(seq 1 150); do curl -fsS -m 2 "$(url "$1")/health" >/dev/null 2>&1 && return 0; sleep 1; done; fail "$1 not healthy"; }
post() { curl -sS -m 30 "$(url "$1")$2" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "$3"; }
sql() { post "$1" /v1/sql "{\"query\":\"$2\"}"; }
health a

for _ in $(seq 1 60); do ls "$WORK/a/arch"/base-*.tar >/dev/null 2>&1 && break; sleep 1; done
ls "$WORK/a/arch"/base-*.tar >/dev/null 2>&1 || fail "no base backup handed over"
ok "a base backup is handed to the node: $(basename "$WORK"/a/arch/base-*.tar)"
sql a "CREATE TABLE t (id int primary key, at timestamptz default now())" >/dev/null
sql a "INSERT INTO t (id) VALUES (1)" | grep -q '"count":1' || fail insert1
sleep 3; T1=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ); sleep 3
sql a "INSERT INTO t (id) VALUES (2)" | grep -q '"count":1' || fail insert2
sleep 1; sql a "INSERT INTO t (id) VALUES (3)" >/dev/null
for _ in $(seq 1 30); do
  n=$(find "$WORK/a/arch" -maxdepth 1 -name '0000*' ! -name '*.part' | wc -l)
  [ "$n" -ge 2 ] && break; sleep 1
done
[ "$n" -ge 2 ] || fail "WAL segments not archived (archive_timeout)"
sleep 6 # the segment holding row 3 closes too
ok "finished WAL segments are handed over ($(find "$WORK/a/arch" -maxdepth 1 -name '0000*' ! -name '*.part' | wc -l) so far)"

# restore <into> <target>: stage the base backup and every archived segment, as the CLI does.
restore() {
  local into=$1 target=$2
  plain "$into"; health "$into"
  post "$into" /v1/restore/begin "{\"target\":\"$target\"}" | grep -q '"ok":true' || fail "begin on $into"
  local base files
  base=$(ls "$WORK"/a/arch/base-*.tar | head -1)
  files=$(python3 - "$base" "$WORK/a/arch" "$(url "$into")" "$TOKEN" <<'PY'
import json, os, sys, urllib.request
base, arch, url, token = sys.argv[1:]
def stage(name, path):
    data = open(path, 'rb').read()
    for off in range(0, max(len(data), 1), 512 * 1024):
        req = urllib.request.Request(f"{url}/v1/restore/file?name={name.replace('/', '%2F')}&offset={off}", data=data[off:off + 512 * 1024], method='POST',
                                     headers={'authorization': f'Bearer {token}', 'content-type': 'application/octet-stream'})
        urllib.request.urlopen(req, timeout=60).read()
    return len(data)
files = {'base.tar': stage('base.tar', base)}
for f in sorted(os.listdir(arch)):
    if len(f) == 24 and all(c in '0123456789ABCDEF' for c in f):
        files[f'wal/{f}'] = stage(f'wal/{f}', os.path.join(arch, f))
print(json.dumps(files))
PY
)
  post "$into" /v1/restore/finish "{\"files\":$files}" | grep -q restarting || fail "finish on $into"
  # The container exits; a node would start it again. Here: docker start.
  for _ in $(seq 1 20); do [ "$(docker inspect -f '{{.State.Running}}' "$P-$into")" = false ] && break; sleep 0.5; done
  docker start "$P-$into" >/dev/null
  for _ in $(seq 1 120); do
    curl -sS -m 3 "$(url "$into")/v1/info" -H "authorization: Bearer $TOKEN" 2>/dev/null | grep -q '"state":"restored"' && return 0
    sleep 1
  done
  fail "$into never finished recovering"
}
count() { curl -sS -m 10 "$(url "$1")/v1/sql" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"query":"SELECT coalesce(string_agg(id::text, \u0027,\u0027 ORDER BY id), \u0027\u0027) AS ids FROM t"}' | sed -n 's/.*"ids":"\([^"]*\)".*/\1/p'; }

restore b "$T1"
[ "$(count b)" = 1 ] || fail "restore to $T1 has rows '$(count b)', want 1"
ok "restored to $T1: row 1 only (rows 2 and 3 came after)"
sql b "INSERT INTO t (id) VALUES (9)" | grep -q '"count":1' || fail "restored database refuses writes"
ok "the restored database is promoted and takes writes"
restore c latest
[ "$(count c)" = 1,2,3 ] || fail "restore to the archive's end has rows '$(count c)'"
ok "restored to the end of the archive: rows 1, 2, 3"
r=$(post a /v1/restore/begin '{"target":"latest"}')
[[ "$r" == *'table(s)'* ]] || fail "a restore into a database with data was not refused: $r"
ok "a restore never replaces a database that has tables (without force)"
echo "all point-in-time checks passed"
