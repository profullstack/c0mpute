#!/usr/bin/env python3
"""c0mpute `rea` runner — authorized AI-assisted reverse engineering.

Wraps the MIT `rea-agents` CLI (github.com/morluto/rea). Contract with the
node (node/crates/c0mpute-core/src/rea.rs), all files:

    /job/job.json       the job spec
    /job/artifact/<f>   the uploaded artifact (omitted for a url job)
    /job/out/report.md  created here: REA's report
    /job/out/report.json created here: metadata + echoed authorization

The node runs this image with /job read-write, as the node user, and NO
network except a single egress allow to the node's OWN inference endpoint
(passed as REA_LLM_BASE_URL). REA analyzes the submitted artifact; it does not
reach out to a live target. A job with no `authorization` block is refused.

rea-agents is installed at a pinned version at build time; this runner calls
it with `npx --no-install` so it never pulls a different version at run time.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

JOB_DIR = Path(os.environ.get("C0MPUTE_JOB_DIR", "/job"))
ARTIFACT_KINDS = {"binary", "apk", "dotnet", "electron", "url"}
ASSERTIONS = {"authorized-research", "own-software", "malware-triage", "ctf", "interop"}


class JobError(Exception):
    """A job we refuse to run (exit 2)."""


def load_job(job_dir: Path = JOB_DIR) -> dict:
    try:
        return json.loads((job_dir / "job.json").read_text())
    except FileNotFoundError as e:
        raise JobError("job.json missing") from e
    except json.JSONDecodeError as e:
        raise JobError(f"job.json is not valid JSON: {e}") from e


def validate_job(job: dict) -> None:
    auth = job.get("authorization")
    if not isinstance(auth, dict):
        raise JobError("missing authorization assertion (this workload runs only authorized, lawful jobs)")
    if auth.get("assertion") not in ASSERTIONS:
        raise JobError(f"authorization.assertion must be one of {sorted(ASSERTIONS)}")
    if not str(auth.get("scope", "")).strip():
        raise JobError("authorization.scope is required (name what you are authorized to inspect)")
    if not str(auth.get("buyer_did", "")).strip():
        raise JobError("authorization.buyer_did is required")

    kind = job.get("artifact_kind")
    if kind not in ARTIFACT_KINDS:
        raise JobError(f"artifact_kind must be one of {sorted(ARTIFACT_KINDS)}")
    if kind == "url":
        if not str(job.get("url", "")).strip().lower().startswith(("http://", "https://")):
            raise JobError("a url job needs an http(s) url")
    else:
        if not str(job.get("artifact_name", "")).strip():
            raise JobError("artifact_name is required for a file artifact")
    if not str(job.get("task", "")).strip():
        raise JobError("task is required (what should REA find out?)")


def rea_env(job: dict, llm_base_url: str, model: str) -> dict:
    """Environment REA runs with. Pure, so it is tested. REA's LLM calls go to
    the node's own inference (OpenAI-compatible), so no third-party key and no
    egress beyond the local model."""
    env = dict(os.environ)
    env.update({
        "REA_LLM_BASE_URL": llm_base_url,
        "OPENAI_BASE_URL": llm_base_url,          # rea-agents honours OpenAI-style env
        "OPENAI_API_KEY": "c0mpute-local",        # the local gateway ignores it
        "REA_MODEL": model,
        "REA_NONINTERACTIVE": "1",
        "CI": "1",                                 # suppress prompts
        "npm_config_yes": "true",
    })
    return env


def rea_argv(job: dict, target: str) -> list[str]:
    """The rea-agents invocation for this job. argv only, no shell.

    NOTE: the exact rea-agents subcommand/flags are pinned to REA_VERSION in
    the Dockerfile and should be confirmed against that version's `--help`.
    This assembles the documented shape: `npx --no-install rea-agents analyze
    <target> --kind <k> --task <t> --out <dir> --json`."""
    return [
        "npx", "--no-install", "rea-agents", "analyze", target,
        "--kind", str(job["artifact_kind"]),
        "--task", str(job["task"]),
        "--out", str(JOB_DIR / "out"),
        "--json",
    ]


def target_for(job: dict, job_dir: Path = JOB_DIR) -> str:
    if job["artifact_kind"] == "url":
        return str(job["url"])
    return str(job_dir / "artifact" / job["artifact_name"])


def build_report(job: dict, exit_code: int, started: float, timed_out: bool) -> dict:
    return {
        "workload": "rea.analyze",
        "engine": "rea-agents",
        "artifact_kind": job.get("artifact_kind"),
        "task": job.get("task"),
        "runtime_secs": round(time.time() - started, 2),
        "engine_exit": exit_code,
        "timed_out": timed_out,
        "authorization": {k: job["authorization"].get(k) for k in ("assertion", "scope", "buyer_did")},
    }


def main() -> int:
    job = load_job()
    validate_job(job)
    out = JOB_DIR / "out"
    out.mkdir(parents=True, exist_ok=True)

    llm_base_url = os.environ.get("REA_LLM_BASE_URL", "http://127.0.0.1:11434/v1")
    model = os.environ.get("REA_MODEL", "qwen2.5-coder:7b")
    target = target_for(job)
    if job["artifact_kind"] != "url" and not Path(target).exists():
        raise JobError(f"artifact {job.get('artifact_name')!r} not found in /job/artifact")

    argv = rea_argv(job, target)
    env = rea_env(job, llm_base_url, model)
    started = time.time()
    timed_out = False
    try:
        proc = subprocess.run(  # noqa: S603 — argv only, no shell
            argv, cwd=JOB_DIR, env=env,
            timeout=int(job.get("time_limit_secs", 1800)),
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
        exit_code = proc.returncode
        log = proc.stdout.decode(errors="replace")
    except FileNotFoundError:
        print("[rea] rea-agents not installed in the image", file=sys.stderr)
        return 3
    except subprocess.TimeoutExpired as e:
        timed_out = True
        exit_code = 124
        log = (e.stdout or b"").decode(errors="replace") if e.stdout else ""

    # REA writes its own report under --out; if it did not, fall back to the
    # captured log so the buyer always gets something to read.
    report_md = out / "report.md"
    if not report_md.exists():
        report_md.write_text(f"# REA report\n\nTask: {job.get('task')}\n\n```\n{log}\n```\n")
    (out / "report.json").write_text(json.dumps(build_report(job, exit_code, started, timed_out), indent=2))
    print(f"[rea] analyze {job['artifact_kind']}: exit {exit_code} in {round(time.time()-started,2)}s")
    return 0 if exit_code == 0 or timed_out else 4


if __name__ == "__main__":
    try:
        sys.exit(main())
    except JobError as e:
        print(f"[rea] refusing job: {e}", file=sys.stderr)
        sys.exit(2)
