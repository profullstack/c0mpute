#!/bin/bash
# archive_command for the c0mpute WAL archive (DIP 0047 phase 2): archive.sh <path> <file name>.
# Hands one finished WAL segment (or timeline history file) to the node through /run/c0mpute/arch,
# which moves it into encrypted c0mpute storage. Never makes Postgres keep WAL forever: when the
# node has fallen too far behind (MAX_PENDING files waiting), the segment is skipped with a log line
# (a gap in point-in-time recovery, not a full disk on the primary).
set -u
src=$1 name=$2 dir=/run/c0mpute/arch
MAX_PENDING=${DB_ARCHIVE_MAX_PENDING:-64}
[ -d "$dir" ] || { echo "archive: $dir is missing; skipping $name" >&2; exit 0; }
[ -e "$dir/$name" ] && exit 0
pending=$(find "$dir" -maxdepth 1 -type f -name '[0-9A-F]*' ! -name '*.part' | wc -l)
if [ "$pending" -ge "$MAX_PENDING" ]; then
  echo "archive: $pending files wait for the node; skipping $name (a gap in point-in-time recovery)" >&2
  exit 0
fi
# 0644: the node reads it as its own user, whatever uid Postgres runs as here.
cp "$src" "$dir/$name.part" && chmod 0644 "$dir/$name.part" && mv "$dir/$name.part" "$dir/$name"
