# c0mpute `mine` runner

XMRig wrapped as a c0mpute idle-mining container. The node's governor
(`node/crates/c0mpute-core/src/mine.rs`) starts it only when the node is idle
and stops it the instant paid work arrives. See `dips/0039-mining.md` for the
design, the 5% house fee, and the ethical line (opt-in, operator's own
hardware, no buyer side — not cryptojacking).

## How it runs

The node starts this image with one writable mount (`/data`, the XMRig cache),
as the node user, `--gpus all` only for the GPU backend, reaching only the
house pool. Config is passed as environment (`C0MPUTE_MINE_POOL`,
`C0MPUTE_MINE_USER` = node identity, `C0MPUTE_MINE_WORKER`, `C0MPUTE_MINE_COIN`,
`C0MPUTE_MINE_ALGO`, `C0MPUTE_MINE_BACKEND`). A watchdog stops XMRig when the
governor's heartbeat (`/data/c0mpute-heartbeat`) goes stale, so a crashed
worker never leaves a miner running unsupervised.

## Build / smoke by hand

```sh
docker build -t c0mpute/mine-runner:stable .
docker run --rm c0mpute/mine-runner:stable --version   # (overrides entrypoint? no:)
docker run --rm --entrypoint xmrig c0mpute/mine-runner:stable --version
```

XMRig is GPL-3.0 and unmodified; it is AV-flagged (cryptojackers abuse it) and
runs only here, only when the operator enables `c0mpute mine`.

## Tests

The entrypoint is checked with `sh -n` + shellcheck in CI; the pool/argv and
hashrate-parsing logic is unit-tested in `mine.rs` (compiled by CI).
