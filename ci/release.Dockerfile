# syntax=docker/dockerfile:1
#
# Release builds of the `c0mpute` binary, run by `c0mpute ci` on a builder
# node (see `[ci]` in c0mpute.toml and docs/ci.md). One stage per platform,
# picked with the job's `target`. Each ends in a small image that holds only
# /out/c0mpute (or c0mpute.exe); the job's `run` steps check the version,
# pack the archive the installer expects and write its .sha256.
#
# The cargo registry and each platform's target directory are BuildKit cache
# mounts, so they stay on the builder between runs and never enter an image.

FROM rust:1-bookworm AS base
ENV CARGO_TERM_COLOR=never
WORKDIR /src

# ---- linux x86_64: static (musl), as release.yml builds it -----------------
FROM base AS linux-x86_64-build
RUN apt-get update \
 && apt-get install -y --no-install-recommends musl-tools cmake \
 && rm -rf /var/lib/apt/lists/*
RUN rustup target add x86_64-unknown-linux-musl
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/src/target,id=c0mpute-release-linux-x86_64 \
    cargo build --release --bin c0mpute --target x86_64-unknown-linux-musl \
 && mkdir -p /out \
 && cp target/x86_64-unknown-linux-musl/release/c0mpute /out/c0mpute

FROM debian:bookworm-slim AS linux-x86_64
COPY --from=linux-x86_64-build /out/c0mpute /out/c0mpute

# ---- linux aarch64: static (musl), cross-compiled --------------------------
# release.yml builds this natively on an arm64 runner. A builder is usually
# x86_64, so zig is the C compiler and linker for the target here
# (cargo-zigbuild); the result is run under qemu-user in the job to prove it
# starts. zig is pinned by version and checksum (ziglang.org/download).
FROM base AS linux-aarch64-build
ARG ZIG_VERSION=0.15.2
ARG ZIG_SHA256=02aa270f183da276e5b5920b1dac44a63f1a49e55050ebde3aecc9eb82f93239
RUN apt-get update \
 && apt-get install -y --no-install-recommends cmake xz-utils \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /tmp/zig.tar.xz "https://ziglang.org/download/${ZIG_VERSION}/zig-x86_64-linux-${ZIG_VERSION}.tar.xz" \
 && echo "${ZIG_SHA256}  /tmp/zig.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/zig && tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1 \
 && ln -s /opt/zig/zig /usr/local/bin/zig && rm /tmp/zig.tar.xz && zig version
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    cargo install --locked cargo-zigbuild --version 0.25.1
RUN rustup target add aarch64-unknown-linux-musl
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/src/target,id=c0mpute-release-linux-aarch64 \
    cargo zigbuild --release --bin c0mpute --target aarch64-unknown-linux-musl \
 && mkdir -p /out \
 && cp target/aarch64-unknown-linux-musl/release/c0mpute /out/c0mpute

FROM debian:bookworm-slim AS linux-aarch64
RUN apt-get update \
 && apt-get install -y --no-install-recommends qemu-user-static file \
 && rm -rf /var/lib/apt/lists/*
COPY --from=linux-aarch64-build /out/c0mpute /out/c0mpute

# ---- windows x86_64 (msvc), cross-compiled ----------------------------------
# The same target release.yml builds on a Windows runner. cargo-xwin fetches
# the Microsoft CRT and Windows SDK (using it accepts their licence:
# https://go.microsoft.com/fwlink/?LinkId=2086102) and drives clang-cl and
# lld-link. The job runs the .exe under wine to prove it starts.
FROM rust:1-trixie AS windows-x86_64-build
ENV CARGO_TERM_COLOR=never
WORKDIR /src
RUN apt-get update \
 && apt-get install -y --no-install-recommends clang lld llvm cmake ninja-build nasm \
 && rm -rf /var/lib/apt/lists/*
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    cargo install --locked cargo-xwin --version 0.25.0
RUN rustup target add x86_64-pc-windows-msvc
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/root/.cache/cargo-xwin \
    --mount=type=cache,target=/src/target,id=c0mpute-release-windows-x86_64 \
    cargo xwin build --release --bin c0mpute --target x86_64-pc-windows-msvc \
 && mkdir -p /out \
 && cp target/x86_64-pc-windows-msvc/release/c0mpute.exe /out/c0mpute.exe

FROM debian:trixie-slim AS windows-x86_64
RUN apt-get update \
 && apt-get install -y --no-install-recommends wine wine64 zip \
 && rm -rf /var/lib/apt/lists/*
COPY --from=windows-x86_64-build /out/c0mpute.exe /out/c0mpute.exe

# ---- build + test: what rust.yml's `build + test` job runs ------------------
# The toolchain is the one .mise.toml pins. The job has no `run`: it passes
# when this stage builds, and the build is the workspace build and the tests.
# There is no /dev/fuse in a build, so the FUSE round-trip test skips itself
# (C0MPUTE_REQUIRE_FUSE is left unset).
FROM rust:1.92-bookworm AS test
ENV CARGO_TERM_COLOR=never RUST_BACKTRACE=1 \
    C0MPUTE_DISABLE_MDNS=1 C0MPUTE_BID_MAX_LOAD_PER_CPU=off
WORKDIR /src
RUN apt-get update \
 && apt-get install -y --no-install-recommends cmake fuse3 python3 \
 && rm -rf /var/lib/apt/lists/*
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/src/target,id=c0mpute-test \
    cargo build --workspace --all-targets --locked
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/src/target,id=c0mpute-test \
    sh ci/test.sh
