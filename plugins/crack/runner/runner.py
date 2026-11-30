#!/usr/bin/env python3
"""c0mpute `crack` runner — authorized offline hash cracking with hashcat / John.

Contract with the node (node/crates/c0mpute-core/src/crack.rs), all files:

    /job/job.json      the job spec (written by the node from the sealed offer)
    /job/hashes.txt    the hash list (fetched from the chunk store, verified)
    /job/out/          created here: cracked.txt + report.json

The node runs this image with /job bind-mounted read-write, a read-only
/cache (wordlists + rules), NO network (`--network none`), as the node user,
and `--gpus all` only when the job asks for the GPU backend. This script never
reaches the network and never runs a login/online attack: it reads a hash
list and runs the chosen engine against it offline. A job with no
`authorization` block is refused here as well as at the node.

Exit codes: 0 ok (zero or more cracked); 2 bad/unauthorized job; 3 engine
missing/setup; 4 engine error; 124 time limit. The node reads out/report.json
regardless and pays on the stored result file.
"""
from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
import time
from pathlib import Path

JOB_DIR = Path(os.environ.get("C0MPUTE_JOB_DIR", "/job"))
CACHE_DIR = Path(os.environ.get("C0MPUTE_CACHE_DIR", "/cache"))

# Attacks and the authorization assertions we accept. Kept in step with
# plugins/crack/module.toml and the DIP.
ATTACKS = {"wordlist", "mask"}
ASSERTIONS = {"own-system", "authorized-engagement", "ctf", "password-recovery"}
# Named rulesets/wordlists the image provides; a job names one, never a path.
RULES = {"best64": "best64.rule", "d3ad0ne": "d3ad0ne.rule", "dive": "dive.rule"}
WORDLISTS = {"rockyou": "rockyou.txt", "top10k": "top10k.txt"}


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
    """Refuse anything we will not run. Mirrors crack.rs::validate so a job
    that gets past the node is also acceptable here (defence in depth)."""
    auth = job.get("authorization")
    if not isinstance(auth, dict):
        raise JobError("missing authorization assertion (this workload runs only authorized jobs)")
    if auth.get("assertion") not in ASSERTIONS:
        raise JobError(
            f"authorization.assertion must be one of {sorted(ASSERTIONS)}"
        )
    if not str(auth.get("scope", "")).strip():
        raise JobError("authorization.scope is required (name the engagement / owner / CTF)")
    if not str(auth.get("buyer_did", "")).strip():
        raise JobError("authorization.buyer_did is required")

    attack = job.get("attack")
    if attack not in ATTACKS:
        raise JobError(f"attack must be one of {sorted(ATTACKS)}")
    if attack == "wordlist" and job.get("wordlist") not in WORDLISTS:
        raise JobError(f"wordlist must be one of {sorted(WORDLISTS)}")
    if attack == "mask" and not str(job.get("mask", "")).strip():
        raise JobError("mask is required for a mask attack")
    if job.get("rules") not in (None, "none") and job.get("rules") not in RULES:
        raise JobError(f"rules must be omitted, 'none', or one of {sorted(RULES)}")
    if job.get("backend", "gpu") not in ("gpu", "cpu"):
        raise JobError("backend must be 'gpu' or 'cpu'")
    try:
        hm = int(job.get("hash_mode"))
    except (TypeError, ValueError) as e:
        raise JobError("hash_mode (hashcat -m value) must be an integer") from e
    if hm < 0:
        raise JobError("hash_mode must be >= 0")


def hashcat_argv(job: dict, hashes: Path, potfile: Path, cache: Path = CACHE_DIR) -> list[str]:
    """Build the hashcat argv for this job. Pure: no I/O, so it is tested."""
    argv = [
        "hashcat",
        "--quiet",
        # Containers/VMs have no "real" OpenCL device by hashcat's self-check,
        # which otherwise aborts nonzero; --force proceeds (pocl CPU or the GPU).
        "--force",
        "--potfile-path", str(potfile),
        "-m", str(int(job["hash_mode"])),
    ]
    # Let hashcat auto-detect devices: a GPU job gets the card via the NVIDIA
    # runtime, a CPU node uses pocl. Pinning -D to a device type breaks on
    # runners where that OpenCL platform is not registered.
    rules = job.get("rules")
    if job["attack"] == "wordlist":
        argv += ["-a", "0", str(hashes), str(cache / "wordlists" / WORDLISTS[job["wordlist"]])]
        if rules and rules != "none":
            argv += ["-r", str(cache / "rules" / RULES[rules])]
    else:  # mask
        argv += ["-a", "3", str(hashes), str(job["mask"])]
    return argv


def john_argv(job: dict, hashes: Path) -> list[str]:
    """CPU-only John the Ripper fallback (jtr_format names the --format)."""
    argv = ["john", f"--format={job.get('jtr_format', 'raw-md5')}"]
    if job["attack"] == "wordlist":
        argv += [f"--wordlist={CACHE_DIR / 'wordlists' / WORDLISTS[job['wordlist']]}"]
        if job.get("rules") and job["rules"] != "none":
            argv += ["--rules"]
    else:
        argv += ["--mask=" + str(job["mask"])]
    argv += [str(hashes)]
    return argv


def parse_potfile(potfile: Path) -> list[str]:
    """hashcat potfile lines are `hash:plain`; return them as cracked pairs."""
    if not potfile.exists():
        return []
    return [ln for ln in potfile.read_text(errors="replace").splitlines() if ":" in ln]


def build_report(job: dict, engine: str, cracked: list[str], total: int,
                 started: float, exit_code: int, timed_out: bool) -> dict:
    return {
        "workload": "crack.run",
        "engine": engine,
        "hash_mode": job.get("hash_mode"),
        "attack": job.get("attack"),
        "total_hashes": total,
        "cracked": len(cracked),
        "runtime_secs": round(time.time() - started, 2),
        "engine_exit": exit_code,
        "timed_out": timed_out,
        # The assertion is echoed into the receipt so the buyer and the
        # operator both have the accountable record.
        "authorization": {k: job["authorization"].get(k) for k in ("assertion", "scope", "buyer_did")},
    }


def count_hashes(hashes: Path) -> int:
    try:
        return sum(1 for ln in hashes.read_text(errors="replace").splitlines() if ln.strip())
    except FileNotFoundError:
        return 0


def main() -> int:
    job = load_job()
    validate_job(job)

    hashes = JOB_DIR / "hashes.txt"
    if not hashes.exists():
        raise JobError("hashes.txt missing")
    out = JOB_DIR / "out"
    out.mkdir(parents=True, exist_ok=True)
    potfile = JOB_DIR / "cracked.pot"

    engine = "john" if job.get("backend") == "cpu" and job.get("engine") == "john" else "hashcat"
    argv = john_argv(job, hashes) if engine == "john" else hashcat_argv(job, hashes, potfile)

    started = time.time()
    timed_out = False
    try:
        proc = subprocess.run(  # noqa: S603 — argv only, no shell, no network in the container
            argv, cwd=JOB_DIR, timeout=int(job.get("time_limit_secs", 3600)),
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
        exit_code = proc.returncode
        # Surface the engine's own output when it failed, so a device/platform
        # problem is diagnosable from the job log instead of a bare exit code.
        if exit_code not in (0, 1):
            sys.stderr.write(proc.stdout.decode(errors="replace"))
    except FileNotFoundError:
        print(f"[crack] engine not installed: {argv[0]}", file=sys.stderr)
        return 3
    except subprocess.TimeoutExpired:
        timed_out = True
        exit_code = 124

    if engine == "hashcat":
        # `--show` prints hash:plain for everything already in the potfile.
        show = subprocess.run(
            ["hashcat", "--quiet", "--potfile-path", str(potfile), "-m",
             str(int(job["hash_mode"])), "--show", str(hashes)],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        cracked = [ln for ln in show.stdout.decode(errors="replace").splitlines() if ":" in ln]
        if not cracked:
            cracked = parse_potfile(potfile)
    else:
        john_show = subprocess.run(
            ["john", "--show", f"--format={job.get('jtr_format', 'raw-md5')}", str(hashes)],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        cracked = [ln for ln in john_show.stdout.decode(errors="replace").splitlines() if ":" in ln][:-1]

    (out / "cracked.txt").write_text("\n".join(cracked) + ("\n" if cracked else ""))
    report = build_report(job, engine, cracked, count_hashes(hashes), started, exit_code, timed_out)
    (out / "report.json").write_text(json.dumps(report, indent=2))
    print(f"[crack] {engine}: {report['cracked']}/{report['total_hashes']} cracked in {report['runtime_secs']}s")
    # A clean run (even with zero cracked) is success; only an engine fault fails.
    return 0 if exit_code in (0, 1) or timed_out else 4


if __name__ == "__main__":
    try:
        sys.exit(main())
    except JobError as e:
        print(f"[crack] refusing job: {e}", file=sys.stderr)
        sys.exit(2)
