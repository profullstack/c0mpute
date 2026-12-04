#!/bin/bash
# Start Postgres (localhost only) and the HTTP API; if either exits, the container exits so the
# c0mpute app runtime restarts it (and, after 3 failed starts, hands the app to a standby).
set -euo pipefail

: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is not set: c0mpute db create sets it as a sealed app secret}"
: "${DB_TOKEN:?DB_TOKEN is not set: c0mpute db create sets it as a sealed app secret}"
export POSTGRES_PASSWORD
# DB_ROLE=replica: a read-only hot standby of DB_PRIMARY_URL (see replica.ts). It keeps no state
# of its own: every start takes a fresh base backup from the primary.
DB_ROLE=${DB_ROLE:-primary}
if [ "$DB_ROLE" = replica ]; then
  : "${DB_PRIMARY_URL:?DB_PRIMARY_URL is not set: the URL of the primary database (https://<gateway>/a/<app id>)}"
fi

if [ "$(id -u)" = 0 ]; then
  # An initdb cut off part way (container killed on first start) leaves PG_VERSION but no
  # global/pg_control: Postgres then refuses to start forever. Such a directory holds no usable
  # data, so move it aside (never delete) and initialize again.
  if [ -f "$PGDATA/PG_VERSION" ] && [ ! -f "$PGDATA/global/pg_control" ]; then
    aside="$PGDATA.incomplete-$(date -u +%Y%m%dT%H%M%SZ)"
    echo "PGDATA has no global/pg_control (interrupted initdb); moving it to $aside" >&2
    mv "$PGDATA" "$aside"
  fi
  if [ "$DB_ROLE" = replica ]; then rm -rf "$PGDATA" /data/.replication; fi
  mkdir -p "$PGDATA"
  # Replication scratch (base backups on a primary, bootstrap files on a replica).
  install -d -o postgres -g postgres -m 0700 /data/.replication
  # The state volume can arrive owned by another uid with mode 0770 (and a restored snapshot keeps
  # whatever owner it was taken with); Postgres runs as the postgres user and must reach PGDATA.
  chmod 0755 "$(dirname "$PGDATA")"
  chown -R postgres:postgres "$PGDATA"
  chmod 0700 "$PGDATA"
  # Then run everything as postgres. The c0mpute app runtime drops CAP_KILL, so a root shell could
  # not even signal (or kill -0) a postgres-owned process: one uid for supervisor and children.
  exec gosu postgres "$0" "$@"
fi

# Size Postgres from the container's memory limit (the app record's memory_mb), so a redeploy with
# more memory is a vertical scale-up with no config change.
limit_bytes=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || echo max)
if [[ "$limit_bytes" =~ ^[0-9]+$ ]] && (( limit_bytes < 1099511627776 )); then
  mem_mb=$(( limit_bytes / 1048576 ))
else
  mem_mb=${MEMORY_MB:-512}
fi
shared_mb=$(( mem_mb / 4 )); (( shared_mb < 16 )) && shared_mb=16
cache_mb=$(( mem_mb * 3 / 4 ))
work_mb=$(( mem_mb / 64 )); (( work_mb < 1 )) && work_mb=1
maint_mb=$(( mem_mb / 16 )); (( maint_mb < 16 )) && maint_mb=16
max_conn=${PG_MAX_CONNECTIONS:-$(( mem_mb / 8 > 200 ? 200 : (mem_mb / 8 < 20 ? 20 : mem_mb / 8) ))}

pg_flags=(
  -c listen_addresses=127.0.0.1
  -c max_connections="$max_conn"
  -c shared_buffers="${shared_mb}MB"
  -c effective_cache_size="${cache_mb}MB"
  -c work_mem="${work_mb}MB"
  -c maintenance_work_mem="${maint_mb}MB"
  -c statement_timeout="${PG_STATEMENT_TIMEOUT_MS:-12000}"
  -c idle_in_transaction_session_timeout=60000
  -c wal_level=replica
  -c max_wal_size=1GB
  -c huge_pages=off
)
if [ "$DB_ROLE" = replica ]; then
  # Base backup first (it replaces PGDATA), then Postgres in standby mode: it replays what the
  # backup carries, then asks restore_command for each next segment, and answers read-only
  # queries meanwhile. A standby needs max_connections at least the primary's: deploy replicas
  # with the primary's memory, or set PG_MAX_CONNECTIONS on both.
  bun /app/replica.ts bootstrap
  postgres -D "$PGDATA" "${pg_flags[@]}" \
    -c hot_standby=on \
    -c restore_command='bun /app/replica.ts wal %f %p' \
    -c wal_retrieve_retry_interval=2s \
    -c max_standby_archive_delay=30s \
    -c hot_standby_feedback=off &
else
  if [ "${DB_REPLICATION:-0}" = 1 ]; then
    # Keep finished segments around long enough for replicas to fetch them.
    pg_flags+=(-c wal_keep_size="${PG_WAL_KEEP_MB:-96}MB")
  fi
  docker-entrypoint.sh postgres "${pg_flags[@]}" &
fi
pg_pid=$!

for _ in $(seq 1 240); do
  if pg_isready -h 127.0.0.1 -U postgres -q; then break; fi
  if ! kill -0 "$pg_pid" 2>/dev/null; then echo "postgres exited during startup" >&2; exit 1; fi
  sleep 0.5
done
pg_isready -h 127.0.0.1 -U postgres -q || { echo "postgres did not become ready" >&2; exit 1; }

bun /app/server.ts &
api_pid=$!

trap 'kill -TERM "$api_pid" "$pg_pid" 2>/dev/null; wait' TERM INT
wait -n "$pg_pid" "$api_pid"
code=$?
echo "a process exited ($code); stopping" >&2
kill -TERM "$api_pid" "$pg_pid" 2>/dev/null || true
wait || true
exit "$code"
