# c0mpute `rea` runner

The MIT [`rea-agents`](https://github.com/morluto/rea) CLI wrapped as a
c0mpute container workload for **authorized** reverse engineering. See
`dips/0038-security-workloads.md` and `plugins/rea/module.toml`.

## Job contract (in the bind-mounted `/job`)

| path | who writes it | what |
|------|---------------|------|
| `/job/job.json` | the node | the sealed job spec |
| `/job/artifact/<name>` | the node | the uploaded artifact (not for `url` jobs) |
| `/job/out/report.md` | this runner | REA's report |
| `/job/out/report.json` | this runner | metadata + echoed authorization |

The container runs with **no network** except a single egress allow to the
node's own inference endpoint (`REA_LLM_BASE_URL`), so REA's model calls stay
on-network and it cannot reach a live target. Every job must carry an
`authorization` block (`assertion`, `scope`, `buyer_did`).

REA's LLM is the node's own inference (OpenAI-compatible); set `REA_MODEL`
(default `qwen2.5-coder:7b`, the pinned interactive coder model).

## Tests

`python3 test_runner.py` — pure job-logic contract tests (validation, env +
argv assembly, report shaping). No rea-agents/node needed; they gate the
image build.

> The exact `rea-agents analyze` flags are pinned to `REA_VERSION` in the
> Dockerfile; confirm them against that version's `--help` when bumping, and
> keep `rea_argv()` in step.
