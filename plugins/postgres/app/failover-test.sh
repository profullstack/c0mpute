#!/bin/bash
# Simulate a c0mpute app failover on one box: write, take the snapshot the way the app runtime
# does (docker pause + docker cp /data), restore it into a NEW container with more memory, and
# read the data back. Usage: failover-test.sh <image> <workdir>
set -euo pipefail
IMG=${1:-c0db:test}; W=${2:-/mnt/vdb/c0db-test}
T=tok-test-123
api() { curl -sS -H "authorization: Bearer $T" -H 'content-type: application/json' "$@"; }

docker rm -f c0db-a c0db-b >/dev/null 2>&1 || true
rm -rf "$W/a" "$W/b" && mkdir -p "$W/a" "$W/b"
docker run -d --name c0db-a --memory 512m -e POSTGRES_PASSWORD=pw -e DB_TOKEN=$T -v "$W/a:/data" -p 127.0.0.1:18090:8080 "$IMG" >/dev/null
for _ in $(seq 60); do curl -sf localhost:18090/health >/dev/null && break; sleep 1; done
api -d "{\"query\":\"CREATE TABLE fo (v text); INSERT INTO fo VALUES ('survived')\"}" localhost:18090/v1/sql >/dev/null
api -d '{"items":[{"id":"x","vector":[0.1,0.2,0.3],"text":"kept"}]}' localhost:18090/v1/collections/fo/upsert >/dev/null
# Writes with no checkpoint since: the snapshot is a crash image, Postgres must replay WAL.
docker pause c0db-a >/dev/null
docker cp c0db-a:/data - > "$W/snap.tar"
docker unpause c0db-a >/dev/null
echo "snapshot bytes: $(stat -c %s "$W/snap.tar")"
tar -xf "$W/snap.tar" -C "$W/b" --strip-components=1
docker run -d --name c0db-b --memory 1g -e POSTGRES_PASSWORD=pw -e DB_TOKEN=$T -v "$W/b:/data" -p 127.0.0.1:18091:8080 "$IMG" >/dev/null
for _ in $(seq 60); do curl -sf localhost:18091/health >/dev/null && break; sleep 1; done
docker logs c0db-b 2>&1 | grep -E "not properly shut down|redo|ready to accept" | tail -3
row=$(api -d "{\"query\":\"SELECT v, current_setting('shared_buffers') AS sb FROM fo\"}" localhost:18091/v1/sql)
vec=$(api -d '{"vector":[0.1,0.2,0.3],"k":1}' localhost:18091/v1/collections/fo/query)
echo "row: $row"; echo "vec: $vec"
[[ "$row" == *survived* && "$row" == *256MB* && "$vec" == *kept* ]] || { echo "FAIL"; exit 1; }
docker rm -f c0db-a c0db-b >/dev/null
echo "failover test passed (crash recovery ok, shared_buffers re-sized to the new 1g limit)"
