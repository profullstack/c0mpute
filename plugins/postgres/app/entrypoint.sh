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
# Streaming between holders (DIP 0047 phase 2): the record says C0MPUTE_REPLICATION=stream and
# the node mounted the control directories (/run/c0mpute/{pg,up,io}) and said which copy this is
# (C0MPUTE_ROLE=primary|standby). A node that cannot stream (an older one, or a VM per app) sets
# neither, and the database runs exactly as before: one primary, snapshots to the standbys.
STREAM=0
if [ "${C0MPUTE_REPLICATION:-}" = stream ] && [ -n "${C0MPUTE_ROLE:-}" ] && [ -d /run/c0mpute/pg ] && [ "$DB_ROLE" != replica ]; then
  STREAM=1
fi
COPY_ROLE=primary
if [ "$STREAM" = 1 ] && [ "${C0MPUTE_ROLE}" = standby ]; then COPY_ROLE=standby; fi
export C0MPUTE_STREAM=$STREAM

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
  # Point-in-time restores stage here (pitr.ts); postgres cannot create it in a root-owned /data.
  install -d -o postgres -g postgres -m 0700 /data/.restore
  if [ "$STREAM" = 1 ]; then
    # The status file the node reads, written by server.ts as postgres.
    chown postgres:postgres /run/c0mpute/io /run/c0mpute/pg 2>/dev/null || true
  fi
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
if [ "$STREAM" = 1 ]; then
  # Only these may log in over the sockets the node can reach (pg/ on the primary): the
  # replication role with its password, and other roles with theirs. The superuser only from
  # inside this container (peer). Loopback inside the container stays as it always was.
  hba=/tmp/c0mpute-pg_hba.conf
  cat > "$hba" <<'HBA'
local   all           postgres                      peer
local   replication   c0mpute_repl                  scram-sha-256
local   replication   all                           reject
local   all           c0mpute_repl                  reject
local   all           all                           scram-sha-256
host    all           all           127.0.0.1/32    trust
host    replication   all           127.0.0.1/32    trust
host    all           all           ::1/128         trust
HBA
  pg_flags+=(
    -c hba_file="$hba"
    -c wal_keep_size="${PG_WAL_KEEP_MB:-256}MB"
    -c max_wal_senders=10
    -c wal_sender_timeout=30s
    -c wal_receiver_timeout=30s
    -c hot_standby=on
  )
  # The replication password: derived from POSTGRES_PASSWORD, which every copy has.
  REPL_PASSWORD=$(bun -e 'process.stdout.write(require("node:crypto").createHmac("sha256", process.env.POSTGRES_PASSWORD).update("c0mpute-repl").digest("hex"))')
  export REPL_PASSWORD
  # synchronous_standby_names lives in postgresql.auto.conf (server.ts sets it with ALTER SYSTEM).
  # A copy coming up must not wait for standbys that may not exist yet: server.ts sets it again.
  if [ -f "$PGDATA/postgresql.auto.conf" ]; then
    sed -i '/^synchronous_standby_names/d' "$PGDATA/postgresql.auto.conf"
  fi
fi

if [ "$COPY_ROLE" = standby ]; then
  # A follower: Postgres as a hot standby of the primary, reached through the node's socket in
  # /run/c0mpute/up (a tunnel over the c0mpute connection between the two nodes). What is in
  # PGDATA can keep streaming only if it is already a standby that has not asked to start over;
  # anything else (a fresh volume, or an old primary that was fenced out and holds a history the
  # new primary does not) is replaced by a fresh base backup. The old data stays until the backup
  # has fully arrived.
  if [ ! -f "$PGDATA/standby.signal" ] || [ ! -f "$PGDATA/global/pg_control" ] || [ -f /data/.replication/rebootstrap ]; then
    base=/data/.replication/base
    # The backup WAL stream cannot acknowledge a commit on a live
    # standby. Only the actual postgres receiver uses the holder tag.
    for attempt in $(seq 1 60); do
      rm -rf "$base"; mkdir -p -m 0700 "$base"
      echo "taking a base backup from the primary (attempt $attempt)" >&2
      if PGPASSWORD="$REPL_PASSWORD" pg_basebackup -h /run/c0mpute/up -p 5432 -U c0mpute_repl -D "$base" \
           -X stream -c fast -d "application_name=bootstrap_${C0MPUTE_NODE_TAG:-c0_standby}" -l "c0mpute follower ${C0MPUTE_NODE_TAG:-}"; then
        break
      fi
      rm -rf "$base"
      sleep 5
    done
    [ -d "$base" ] || { echo "no base backup from the primary; exiting so the node retries later" >&2; exit 1; }
    find "$PGDATA" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
    find "$base" -mindepth 1 -maxdepth 1 -exec mv -t "$PGDATA" {} +
    rmdir "$base"
    sed -i '/^synchronous_standby_names/d' "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
    touch "$PGDATA/standby.signal"
    rm -f /data/.replication/rebootstrap
    chmod 0700 "$PGDATA"
    echo "base backup in place; starting as a streaming standby" >&2
  fi
  postgres -D "$PGDATA" "${pg_flags[@]}" \
    -c primary_conninfo="host=/run/c0mpute/up port=5432 user=c0mpute_repl password=$REPL_PASSWORD application_name=${C0MPUTE_NODE_TAG:-c0_standby}" \
    -c recovery_target_timeline=latest \
    -c hot_standby_feedback=on &
elif [ "$DB_ROLE" = replica ]; then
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
  if [ "${DB_REPLICATION:-0}" = 1 ] && [ "$STREAM" = 0 ]; then
    # Keep finished segments around long enough for replicas to fetch them.
    pg_flags+=(-c wal_keep_size="${PG_WAL_KEEP_MB:-96}MB")
  fi
  if [ "$STREAM" = 1 ]; then
    # The node connects here for its followers (never a TCP port).
    pg_flags+=(-c unix_socket_directories=/var/run/postgresql,/run/c0mpute/pg)
  fi
  if [ "$STREAM" = 1 ] && [ "${C0MPUTE_WAL_ARCHIVE:-0}" = 1 ] && [ -d /run/c0mpute/arch ]; then
    # Every finished segment to the node (archive.sh), at least once a minute while there are writes.
    pg_flags+=(-c archive_mode=on -c archive_command='/app/archive.sh %p %f' -c archive_timeout="${DB_ARCHIVE_TIMEOUT:-60}")
  fi
  # A point-in-time restore staged through /v1/restore (server.ts): replace the data directory
  # with the base backup and recover to the target with the archived WAL, then promote.
  if [ -f /data/.restore/ready ]; then
    echo "restoring: base backup + WAL to $(cat /data/.restore/target)" >&2
    find "$PGDATA" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
    tar -xf /data/.restore/base.tar -C "$PGDATA"
    rm -f "$PGDATA/standby.signal" "$PGDATA/postmaster.pid"
    sed -i '/^synchronous_standby_names/d;/^restore_command/d;/^recovery_target/d' "$PGDATA/postgresql.auto.conf" 2>/dev/null || true
    {
      echo "restore_command = 'f=/data/.restore/wal/%f; test -f \$f && cp \$f %p'"
      [ "$(cat /data/.restore/target)" = latest ] || echo "recovery_target_time = '$(cat /data/.restore/target)'"
      echo "recovery_target_action = 'promote'"
      echo "recovery_target_timeline = 'latest'"
    } >> "$PGDATA/postgresql.auto.conf"
    touch "$PGDATA/recovery.signal"
    chmod 0700 "$PGDATA"
    rm -f /data/.restore/ready /data/.restore/base.tar
    touch /data/.restore/recovering
  fi
  rm -f /data/.replication/rebootstrap
  docker-entrypoint.sh postgres "${pg_flags[@]}" &
fi
pg_pid=$!

for _ in $(seq 1 240); do
  if pg_isready -h 127.0.0.1 -U postgres -q; then break; fi
  if ! kill -0 "$pg_pid" 2>/dev/null; then echo "postgres exited during startup" >&2; exit 1; fi
  sleep 0.5
done
pg_isready -h 127.0.0.1 -U postgres -q || { echo "postgres did not become ready" >&2; exit 1; }

# A point-in-time restore: serve only once recovery reached the target and promoted.
if [ -f /data/.restore/recovering ]; then
  for _ in $(seq 1 1800); do
    [ "$(psql -h /var/run/postgresql -U postgres -d postgres -qAtc 'SELECT pg_is_in_recovery()' 2>/dev/null)" = f ] && break
    kill -0 "$pg_pid" 2>/dev/null || { echo "postgres stopped during the restore's recovery" >&2; exit 1; }
    sleep 1
  done
fi

# A primary must never be a standby: a follower elected for its WAL (or any copy whose data
# directory still says standby) is promoted here, onto a new timeline the other followers switch to.
if [ "$COPY_ROLE" = primary ] && [ "$DB_ROLE" != replica ] && [ -f "$PGDATA/standby.signal" ]; then
  echo "this copy is the primary now; promoting its standby data directory" >&2
  psql -h /var/run/postgresql -U postgres -d postgres -qAtc 'SELECT pg_promote(true, 120)' | grep -qx t \
    || { echo "promotion failed" >&2; exit 1; }
fi

bun /app/server.ts &
api_pid=$!

trap 'kill -TERM "$api_pid" "$pg_pid" 2>/dev/null; wait' TERM INT
wait -n "$pg_pid" "$api_pid"
code=$?
echo "a process exited ($code); stopping" >&2
kill -TERM "$api_pid" "$pg_pid" 2>/dev/null || true
wait || true
exit "$code"
