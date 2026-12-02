# c0mpute db: PostgreSQL 17 + pgvector as a c0mpute app (see dips/0047-postgres-on-c0mpute.md).
#
# Deployed by `c0mpute db create <name>` (or by hand: `c0mpute apps deploy plugins/postgres/app
# --name <name> --port 8080 --health /health --state /data`). Postgres listens on 127.0.0.1 only;
# the door is the HTTP API in server.ts (SQL + vector collections, Bearer DB_TOKEN). PGDATA lives in
# /data/pg, which the app snapshots to its standbys every --snapshot-secs.
FROM oven/bun:1.2.23-debian AS bun

FROM pgvector/pgvector:0.8.0-pg17
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY entrypoint.sh server.ts /app/
# Explicit modes: COPY keeps the build context's (often 0600), and everything runs as postgres.
RUN chmod 0755 /app /app/entrypoint.sh && chmod 0644 /app/server.ts
ENV PGDATA=/data/pg \
    PORT=8080
EXPOSE 8080
ENTRYPOINT ["/app/entrypoint.sh"]
