# syntax=docker/dockerfile:1.7
#
# c0mpute's `rea` runner: the MIT rea-agents CLI (github.com/morluto/rea),
# installed at a reviewed version, wrapped by c0mpute's runner.py (MIT). The
# node runs this image with /job read-write, as the node user, and NO network
# except a single egress allow to the node's OWN inference endpoint (passed as
# REA_LLM_BASE_URL). rea-agents is not modified; it is called via `npx
# --no-install` so it never pulls a different version at run time. REA's binary
# tooling (radare2) is open; Ghidra/Hopper integrations are opt-in and not
# baked in here. See node/crates/c0mpute-core/src/rea.rs.

ARG BASE_IMAGE=node:22-bookworm-slim
FROM ${BASE_IMAGE}

# `latest` for now; CI resolves and records the exact version, and rea.rs
# pins it with a unit test once published (see the DIP, Future work).
ARG REA_VERSION=latest

LABEL org.c0mpute.rea.version="${REA_VERSION}" \
      org.opencontainers.image.description="rea-agents (MIT, unmodified) run by c0mpute's authorized reverse-engineering workload" \
      org.opencontainers.image.licenses="MIT"

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    C0MPUTE_JOB_DIR=/job \
    NODE_ENV=production \
    npm_config_update_notifier=false

# python3 for the runner wrapper, plus the open tools REA shells out to for
# triage (binutils = objdump/strings/nm, file, unzip for APK/Electron). git +
# ca-certificates for npm. radare2 / Ghidra / Hopper are opt-in integrations
# and are not baked in here (radare2 is not in Debian stable); add them in a
# downstream layer if a node wants deeper disassembly.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      python3 ca-certificates git unzip binutils file \
 && rm -rf /var/lib/apt/lists/*

# Install rea-agents at the pinned version into a global prefix so `npx
# --no-install rea-agents` resolves it at run time without touching the
# network. Fail the build if the pinned version will not install.
RUN npm install -g "rea-agents@${REA_VERSION}" \
 && npx --no-install rea-agents --version || (echo "rea-agents install check" && npm ls -g rea-agents)

COPY runner.py test_runner.py /opt/rea/
# Contract tests gate the build.
RUN cd /opt/rea && python3 test_runner.py

WORKDIR /job
USER 65534:65534
ENTRYPOINT ["python3", "/opt/rea/runner.py"]
CMD []
