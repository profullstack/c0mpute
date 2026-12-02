#!/usr/bin/env python3
"""Expand the example markers in book/chapters/*.md into build/chapters/*.md.

    {{example NAME}}   the code of examples/NAME.mosh, then its recorded output
    {{code NAME}}      only the code
    {{output NAME}}    only the recorded output (examples/out/NAME.out)

`// run:` lines (how scripts/run-examples.py runs an example) are left out
of the code shown; the output starts with the same command line as `$ ...`.
A marker whose output file is missing fails the build: every example in the
book has been run.
"""
import pathlib
import re
import sys

BOOK = pathlib.Path(__file__).resolve().parent.parent
SRC = BOOK / "book" / "chapters"
EX = BOOK / "examples"
DST = BOOK / "build" / "chapters"
DST.mkdir(parents=True, exist_ok=True)
MARK = re.compile(r"^\{\{(example|code|output) ([\w.-]+)\}\}\s*$", re.M)


def fence(body: str, cls: str) -> str:
    ticks = "````" if "```" in body else "```"
    return f"{ticks}{cls}\n{body.rstrip()}\n{ticks}"


def code(name: str) -> str:
    f = EX / f"{name}.mosh"
    lines = [l for l in f.read_text().splitlines() if not l.startswith("// run: ")]
    while lines and not lines[0].strip():
        lines.pop(0)
    return f"*`examples/{name}.mosh`*\n\n" + fence("\n".join(lines), "{.js .moshscript}")


def output(name: str) -> str:
    f = EX / "out" / f"{name}.out"
    if not f.exists():
        sys.exit(f"expand: {f} is missing: run python3 scripts/run-examples.py {name}")
    return fence(f.read_text(), "{.text .output}")


used = set()


def sub(m: re.Match) -> str:
    kind, name = m.group(1), m.group(2)
    used.add(name)
    if kind == "code":
        return code(name)
    if kind == "output":
        return output(name)
    return code(name) + "\n\n" + output(name)


for src in sorted(SRC.glob("*.md")):
    (DST / src.name).write_text(MARK.sub(sub, src.read_text()))

unused = sorted(p.stem for p in EX.glob("*.mosh") if p.stem not in used)
if unused:
    print("examples not in any chapter: " + ", ".join(unused), file=sys.stderr)
print(f"expanded {len(used)} examples", file=sys.stderr)
