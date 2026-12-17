# Handoff: typed decisions endpoint (`POST /api/v1/decide`), 2026-12-17

Anthony asked whether typesafe.ai (typed answers with confidence instead of text) could be cloned into c0mpute, then "is it live??". It was not; this branch builds it.

Worktree: `~/src/profullstack/c0mpute/.claude/worktrees/typed-decisions`, branch `worktree-typed-decisions`, cut from origin/master 78977a94.

## Done
- `apps/web/src/lib/ai/decide.ts`: pure logic. `parseDecideBody`, prompt builder, JSON extraction, per-type vote validation, `tally`, `decide()`, plus the MCP tool definition (`DECIDE_TOOLS`, `decideTool`). Question types: choice, score, bool. Probabilities and confidence are vote shares over `samples` repeated asks (default 5, max 9), null with one sample. Each sample is one `aiText` call (c0mpute first, paid fallback, billed there).
- `apps/web/src/app/api/v1/decide/route.ts`: the route (auth scope `inference`, 120 calls/hour).
- `apps/web/src/lib/ai/decide.test.ts`: 13 tests, all pass with `cd apps/web && bun test src/lib/ai/decide.test.ts`.
- MCP: `decide` tool wired in `apps/web/src/lib/chat/mcp.ts` (import, `ctx.decide`, tools list, dispatch, instructions text) and `apps/web/src/lib/chat/mcp-http.ts` (deps).
- Docs: `#decide` section in `apps/web/src/app/docs/page.tsx`, one line in `apps/web/public/llms.txt`.

## Blockers
- No typecheck or full test run yet: dev2 must not build c0mpute (standing rule), so CI is the check. The MCP wiring and docs edits are untested.
- Real token log-probabilities need Infernet to carry `logprobs` to the node; it does not today (`lib/chat/completions.ts` notes Infernet carries no format field). Vote share is the honest stand-in.
- No Rust CLI command yet (`c0mpute decide`); cargo cannot run on dev2.

## Next steps
1. Delete this HANDOFF.md, commit, push, open a PR against master. Watch CI; fix type errors (likely spots: `ctx.decide` typing in mcp.ts, any test that snapshots the MCP tool list or the remote catalog from #871).
2. Merge, cut the release the repo's usual way (see recent `release: v0.3.x` PRs), deploy c0mpute.com with the prebuilt GHCR flow (memory note `c0mpute-com-prebuilt-ghcr-deploys`, `deploy-app.sh`).
3. Verify live: `curl -sS https://c0mpute.com/api/v1/decide` with a `c0k_` key and a 3-question body; expect `method: "vote_share"`. Check `https://c0mpute.com/docs#decide` renders.
4. Follow-ups: `c0mpute decide` CLI command; logprobs through Infernet for real calibrated probabilities; an image `box` type once a grounding vision model is served.
