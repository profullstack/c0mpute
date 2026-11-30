# syntax=docker/dockerfile:1.7
#
# c0mpute's `crack` runner: hashcat (and John the Ripper) at reviewed versions,
# wrapped by c0mpute's runner.py. This Dockerfile and runner.py are c0mpute's
# (MIT). hashcat is MIT; John the Ripper is GPL-2.0 (with the OpenSSL
# exception) and is NOT linked or imported — it runs as a separate process the
# runner shells out to. The node runs this image with /job read-write,
# /cache read-only, NO network (`--network none`), as the node user, and
# `--gpus all` only for GPU jobs. See node/crates/c0mpute-core/src/crack.rs.
#
# GPU note: hashcat uses OpenCL/CUDA at run time via the NVIDIA container
# runtime; no CUDA toolkit is baked in. A CPU-only node runs hashcat's CPU
# OpenCL (pocl) or John.

ARG BASE_IMAGE=debian:bookworm-slim
FROM ${BASE_IMAGE}

ARG HASHCAT_VERSION=6.2.6
ARG JOHN_PACKAGE=john
ARG INSTALL_JOHN=1

LABEL org.c0mpute.crack.hashcat="${HASHCAT_VERSION}" \
      org.opencontainers.image.description="hashcat + John the Ripper, run by c0mpute's authorized crack workload (offline, no network)" \
      org.opencontainers.image.licenses="MIT AND GPL-2.0-or-later"

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    C0MPUTE_JOB_DIR=/job \
    C0MPUTE_CACHE_DIR=/cache

# hashcat from Debian (6.2.6 in bookworm), pocl for CPU OpenCL, python3, and
# John (openwall's "jumbo" build in Debian). ocl-icd lets the NVIDIA runtime's
# libnvidia-opencl be discovered at run time for GPU jobs.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      hashcat pocl-opencl-icd ocl-icd-libopencl1 python3 ca-certificates \
 && if [ "${INSTALL_JOHN}" = "1" ]; then DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${JOHN_PACKAGE}"; fi \
 && rm -rf /var/lib/apt/lists/* \
 && hashcat --version

# Wordlists and rules live in the read-only /cache the node mounts (pulled /
# cached by `c0mpute crack setup`), so they are not baked into the image. A
# tiny built-in list is provided as a fallback so a smoke test needs no cache.
RUN mkdir -p /opt/crack/wordlists /opt/crack/rules \
 && printf 'password\n123456\nletmein\nqwerty\nadmin\n' > /opt/crack/wordlists/top10k.txt

COPY runner.py test_runner.py /opt/crack/
# The contract tests gate the build: a change that breaks the job logic fails
# `docker build` instead of reaching a provider mid-auction.
RUN cd /opt/crack && python3 test_runner.py

WORKDIR /job
# Never root, even when started by hand; the node passes --user <uid>:<gid>.
USER 65534:65534
ENTRYPOINT ["python3", "/opt/crack/runner.py"]
CMD []
