# c0mpute db: PostgreSQL 17 + pgvector + PostGIS as a c0mpute app (see dips/0047-postgres-on-c0mpute.md).
#
# Deployed by `c0mpute db create <name>` (or by hand: `c0mpute apps deploy plugins/postgres/app
# --name <name> --port 8080 --health /health --state /data`). Postgres listens on 127.0.0.1 only;
# the door is the HTTP API in server.ts (SQL + vector collections, Bearer DB_TOKEN). PGDATA lives in
# /data/pg, which the app snapshots to its standbys every --snapshot-secs.
FROM oven/bun:1.2.23-debian AS bun

FROM pgvector/pgvector:0.8.0-pg17
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
# GIS: PostGIS (geometry/geography, GeoJSON), pgRouting (routes over road graphs) and H3 (hexagonal
# grid, with h3_postgis bindings), from the base image's apt.postgresql.org repo (server.ts creates
# them at start). cube, earthdistance, pg_trgm, fuzzystrmatch and btree_gist ship with postgres
# itself (contrib). postgresql-17 is upgraded in the same step: the repo's extensions are built
# against the latest 17.x minor and fail to load on an older server ("undefined symbol:
# heap_datum_check"). Minor upgrades keep the on-disk format, and pgvector is built for the major.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      postgresql-17 postgresql-17-postgis-3 postgresql-17-postgis-3-scripts postgresql-17-pgrouting postgresql-17-h3 \
 && rm -rf /var/lib/apt/lists/*
COPY entrypoint.sh archive.sh server.ts replica.ts stream.ts tx.ts pitr.ts /app/
# Explicit modes: COPY keeps the build context's (often 0600), and everything runs as postgres.
RUN chmod 0755 /app /app/entrypoint.sh /app/archive.sh && chmod 0644 /app/server.ts /app/replica.ts /app/stream.ts /app/tx.ts /app/pitr.ts
ENV PGDATA=/data/pg \
    PORT=8080
EXPOSE 8080
ENTRYPOINT ["/app/entrypoint.sh"]
