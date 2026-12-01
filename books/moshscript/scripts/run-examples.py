#!/usr/bin/env python3
"""Run every example in examples/*.mosh for real and save what it printed.

    python3 scripts/run-examples.py              # all of them
    python3 scripts/run-examples.py 05-fanout    # just these

A `// run: <command line>` comment in an example says how to run it ({file}
is the example's file name); the default is `moshscript {file}`. Several
`// run:` lines run one after another into the same output. The output, with
the command line shown as `$ ...`, goes to examples/out/<name>.out, which the
chapters include (scripts/expand.py): the code in the book is the code that
ran, and the output is what it printed.

The two banner lines moshcode prints around every run ("running moshscript"
and "N loop(s), no bugs") are left out; the book says so. Nothing else is
edited.
"""
import pathlib
import re
import subprocess
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent / "examples"
OUT = ROOT / "out"
OUT.mkdir(exist_ok=True)
BANNER = re.compile(r"^(🎸 moshcode . running moshscript.*|✓ \d+ loop\(s\) . no bugs, only features.*)$")

names = sys.argv[1:] or sorted(p.stem for p in ROOT.glob("*.mosh"))
failed = []
for n in names:
    f = ROOT / f"{n}.mosh"
    if not f.exists():
        print(f"no such example: {f}", file=sys.stderr)
        failed.append(n)
        continue
    runs = [m.group(1) for m in re.finditer(r"^// run: (.+)$", f.read_text(), re.M)] or ["moshscript {file}"]
    chunks = []
    for line in runs:
        cmd = line.replace("{file}", f.name)
        print(f"== {n}: {cmd}", file=sys.stderr)
        # A job that never ran (no exec host took it, the host vanished, or c0mpute.com
        # was restarting) cost nothing and says nothing about the example: run it again,
        # a few times, rather than record a transient outage as its output.
        for attempt in range(6):
            p = subprocess.run(["bash", "-c", cmd], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=900)
            if not any(m in p.stdout for m in ("no_host", "host_lost", "(HTTP 503)", "did not answer", "no exec host")):
                break
            print(f"   transient failure on attempt {attempt + 1}, running it again", file=sys.stderr)
            time.sleep(30)
        text = p.stdout
        if any(m in text for m in ("no_host", "host_lost", "(HTTP 503)", "did not answer", "no exec host")):
            print(f"   {n}: the network never ran it; keeping the last recorded output", file=sys.stderr)
            failed.append(n)
            chunks = None
            break
        lines = [l for l in text.splitlines() if not BANNER.match(l)]
        while lines and not lines[0].strip():
            lines.pop(0)
        while lines and not lines[-1].strip():
            lines.pop()
        chunk = [f"$ {cmd}", *lines]
        if p.returncode != 0:
            chunk.append(f"[exit {p.returncode}]")
        chunks.append("\n".join(chunk))
    if chunks is None:
        continue
    (OUT / f"{n}.out").write_text("\n\n".join(chunks) + "\n")
    print("\n".join(chunks[-1].splitlines()[-4:]), file=sys.stderr)
sys.exit(1 if failed else 0)
