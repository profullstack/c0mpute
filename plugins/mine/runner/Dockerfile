# syntax=docker/dockerfile:1.7
#
# c0mpute's `mine` runner: XMRig (GPL-3.0, unmodified) built from its public
# repository at one reviewed tag, run headless under c0mpute's idle governor.
# This Dockerfile and c0mpute-mine-run are c0mpute's (MIT). XMRig is GPL-3.0; it
# is not modified, linked or imported — the node only runs this image and reads
# its log lines. XMRig is heavily AV-flagged because cryptojackers abuse it; it
# runs only in this labelled container, only when the operator opts in.
#
# CPU build by default (RandomX/Monero). A GPU build needs the xmrig-cuda
# plugin and a CUDA base image; that is a downstream layer, kept out of the
# default image so a CPU node is not carrying CUDA.

ARG BASE_IMAGE=debian:bookworm-slim
FROM ${BASE_IMAGE} AS build

ARG XMRIG_VERSION=6.22.2
ARG XMRIG_REPO=https://github.com/xmrig/xmrig.git

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      git build-essential cmake automake libtool autoconf ca-certificates \
      libuv1-dev libssl-dev libhwloc-dev \
 && rm -rf /var/lib/apt/lists/*

# Exactly the reviewed tag; refuse anything else.
RUN git clone --depth 1 --branch "v${XMRIG_VERSION}" "${XMRIG_REPO}" /src \
 && cd /src \
 && test "$(git describe --tags --exact-match)" = "v${XMRIG_VERSION}" \
 && mkdir build && cd build \
 && cmake .. -DWITH_HWLOC=ON -DWITH_TLS=ON -DCMAKE_BUILD_TYPE=Release \
 && make -j"$(nproc)" \
 && strip xmrig

FROM ${BASE_IMAGE}
ARG XMRIG_VERSION=6.22.2

LABEL org.c0mpute.mine.xmrig="${XMRIG_VERSION}" \
      org.opencontainers.image.description="XMRig (GPL-3.0, unmodified) run by c0mpute's idle-mining governor; mines to the c0mpute house pool" \
      org.opencontainers.image.licenses="GPL-3.0-or-later AND MIT"

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libuv1 libssl3 libhwloc15 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /src/build/xmrig /usr/local/bin/xmrig
COPY c0mpute-mine-run /usr/local/bin/c0mpute-mine-run
RUN chmod 0755 /usr/local/bin/c0mpute-mine-run \
 && /usr/local/bin/xmrig --version \
 && mkdir -p /data && chmod 0777 /data

WORKDIR /data
# c0mpute runs it as the node user (--user <uid>:<gid> of the cache dir); never
# root, even when started by hand.
USER 65534:65534
ENTRYPOINT ["/usr/local/bin/c0mpute-mine-run"]
CMD []
