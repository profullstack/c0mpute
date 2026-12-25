# HANDOFF: c0mpute task models, live capacity, public record (2026-12-25)

## Done
- `/tasks` (cutout, upscale, 3d, detect, speakers, forecast) and `/tasks/translate` are live. Merged: #989, #992, #993, #1002 (v0.3.231, tagged). Infernet #308 (Hy-MT3 7B) merged.
- #1004 `feat/node-capacity` (v0.3.232): every node publishes `hardware.live`. Compiles; release queued.
- #1005 `feat/verified-by-jobs` (to become v0.3.233): `track_record.rs`, bids ranked by real-job record. Compiles; release queued.
- `feat/capacity-page` (this branch, web only, stacked on #1005): `/capacity` page, `/api/capacity` (JSON, log, CSV), `capacity_log` table and 5-minute recorder. Typecheck and 6 tests pass.
- Notes: memory files `c0mpute-task-models.md`, `c0mpute-no-windows-vm-rentals.md`.

## Blockers
- None that need a person. GitHub Mac runners are slow (30 to 50 min a release).
- Release scripts run inside the Claude job: `$CLAUDE_JOB_DIR/tmp/ship5.sh` (#1004), `ship6.sh` (#1005). ship6 needs the `task-models` worktree clean on `feat/verified-by-jobs`; do not touch that worktree while it waits.

## Next steps
1. If the scripts died: for #1004 then #1005, merge master in, bump (`scripts/bump-version.sh X`, then the same version in `Cargo.lock`), merge only when every check is green, tag `vX`.
2. This branch: look at `/capacity` rendered on a phone and a desktop width, open the PR, merge after #1005, delete this HANDOFF.md first. Web only: merging deploys it, no version bump.
3. Verify live: `curl https://c0mpute.com/api/capacity`, then the log after 10 minutes (`?log=1`).
4. Time all six tools live once nodes run v0.3.231 or newer (photo to 3D never finished a live run before it). Report honest numbers.
5. Later: persist the job record, a faster upscaler (Swin2SR takes minutes at 512x512), photo editing on FLUX.2 klein (238 s at 512x512 on 4 CPU cores; needs a GPU or a queue, and must refuse photos of people).
