import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandLocal, findSubstitutions, inline, runLocal, type LocalResult } from "../local-exec.ts";

const res = (o: Partial<LocalResult>): LocalResult => ({ cmd: "x", code: 0, stdout: "", stderr: "", ms: 5, timedOut: false, error: null, ...o });

describe("findSubstitutions", () => {
  it("finds $(…) outside code, honours \\$( and nesting", () => {
    expect(findSubstitutions("$(ls -Srt)").map((s) => s.cmd)).toEqual(["ls -Srt"]);
    expect(findSubstitutions("a $(echo $(date)) b").map((s) => s.cmd)).toEqual(["echo $(date)"]);
    expect(findSubstitutions("keep \\$(ls) literal")).toEqual([]);
    expect(findSubstitutions("in `$(ls)` code")).toEqual([]);
    expect(findSubstitutions("```\n$(ls)\n```")).toEqual([]);
    expect(findSubstitutions("$(echo ')') and $(pwd)").map((s) => s.cmd)).toEqual(["echo ')'", "pwd"]);
    expect(findSubstitutions("no subs here")).toEqual([]);
  });
});

describe("runLocal", () => {
  it("runs in the given directory, on this machine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-local-"));
    writeFileSync(join(dir, "small.txt"), "a");
    writeFileSync(join(dir, "big.txt"), "a".repeat(100));
    const r = await runLocal("ls -S", dir);
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n").filter(Boolean)).toEqual(["big.txt", "small.txt"]);
  });

  it("reports exit codes and times out", async () => {
    expect((await runLocal("exit 3", tmpdir())).code).toBe(3);
    const t = await runLocal("sleep 5", tmpdir(), 200);
    expect(t.timedOut).toBe(true);
  });
});

describe("inline", () => {
  it("one line in place; several fenced so the server never re-runs them", () => {
    expect(inline(res({ stdout: "x86_64\n" }))).toBe("x86_64");
    expect(inline(res({ stdout: "a\nb\n" }))).toBe("\n```\na\nb\n```\n");
    expect(inline(res({ stdout: "file $(rm -rf ~)\n" }))).toBe("file \\$(rm -rf ~)");
    expect(findSubstitutions(inline(res({ stdout: "file $(rm -rf ~)\n" })))).toEqual([]);
    const tricky = inline(res({ stdout: "```\n$(id)\n```\n" }));
    expect(findSubstitutions(`see ${tricky} ok`)).toEqual([]);
    expect(inline(res({ code: 2, stderr: "ls: nope\n" }))).toBe("stderr: ls: nope");
  });
});

describe("expandLocal", () => {
  it("replaces each $(…) and narrates where it ran", async () => {
    const got = await expandLocal("files: $(ls) arch $(uname -m)", "/w", async (cmd) => res({ cmd, stdout: cmd === "ls" ? "a\nb\n" : "arm64\n" }));
    expect(got?.text).toBe("files: \n```\na\nb\n```\n arch arm64");
    expect(got?.notes.length).toBe(2);
    expect(got?.notes[0]).toContain("⚡ \\$(ls) → this machine (");
    expect(findSubstitutions(`${got?.text}\n${got?.notes.join("\n")}`)).toEqual([]);
    expect(await expandLocal("plain", "/w")).toBeNull();
  });
});
