# HANDOFF (usage-limit checkpoint, remove before opening the PR)

Task: "fix the open issues" on profullstack/c0mpute. Branch `worktree-issues-867-841`, based on
`origin/master` (the default branch is `master`, not `main`).

## Done

- Triage of the four open issues:
  - #867 transcoding queue (HLS + AV1 through REST, MCP, PWA, price caps): real build, all in `queue/`.
  - #841 ChatGPT/Codex plugin: PR #843 and #871 already merged; remaining deliverables not yet audited.
  - #386, #389 Scallion: left open on purpose after v0.3.188. What remains is tests by operators
    outside the project and an independent security assessment. Not fixable from inside the repo.
- Read `queue/` (README, presets, worker, core, config, mcp, migrations) and the public media
  contract in `node/crates/c0mpute-transcode/src/lib.rs` (presets `video-720p`, `video-1080p`,
  `video-4k`, `video-4k-av1`, `video-4k-hevc`, `hls`).
- No code changed yet.

## Blockers

- This box is apps.buffalo (dev2): no cargo builds here (standing rule). `queue/` is Bun/TypeScript,
  so it can be tested here: bun 1.3.14, ffmpeg with libx264 + libsvtav1, docker for a throwaway
  Postgres (`TEST_DATABASE_URL`, database name must contain "test").
- #841 portal submission needs an OpenAI organization owner. #867 forbids new charges until funding
  and cancellation rules are defined, and the deployment smoke test needs an authorized test budget.

## Next steps

Plan for #867, in order, committing after each:

1. `queue/src/presets.ts`: add contract presets (`hls@1` as a ZIP bundle, `video-4k-av1@1`, and the
   other contract names) with `kind`, `requires` (ffmpeg encoders) and display metadata. Keep
   `h264-480p/720p/1080p@1` byte-for-byte.
2. `queue/src/worker.ts`: detect encoders with `ffmpeg -encoders` and enroll only presets it can
   run; HLS four-rendition ladder (same arguments as `hls_args` in the Rust crate), playlist and
   segment validation, stored (uncompressed) ZIP; AV1 output verification.
3. Coordinator: validate a bundle's ZIP directory before publishing; quotes with an aggregate
   maximum cost, idempotent across retries and reruns; nothing is charged (receipts say so);
   single-job retry; preview URLs. New migration `003_*.sql` plus `sql/functions.sql`.
4. REST `/v1`, MCP tools and the PWA at parity: preset metadata, quote, progress, cancel, retry,
   download, preview, receipts. CLI where cheap.
5. Tests in `queue/test/queue.test.ts` with real ffmpeg HLS and AV1 fixtures, tenant isolation,
   cap and retry/cancel races. README. Do not advertise the features on the site.

Then audit #841 against its deliverable list (`git show a49da877 --stat`, `06e86394`) and comment
on #386/#389 only if there is something new to say.
