import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { Sql } from "../chat/store";
import { PLUGIN_EVENT_OBJECT, type PluginEvent } from "../chat/plugin-shared";
import { createToolStore } from "../tools/store";
import { executeTool, type ServiceDeps } from "../tools/service";
import { toolByName } from "../tools/catalog";
import {
  bareRunArgs,
  callMoshTool,
  commandOnlyTurn,
  findSubstitutions,
  isShebangScript,
  moshBlocks,
  moshChatText,
  moshStream,
  MOSH_PROMPT,
  narrate,
  onlyRuns,
  runUserTurn,
  TurnBudget,
  withMoshPrompt,
  type MoshDeps,
} from "./chat";
import { prepareSource, runMoshscript, type ExecOpts, type ExecOutcome } from "./sandbox";

// ── fakes ───────────────────────────────────────────────────────────────────

const outcome = (stdout: string, over: Partial<ExecOutcome> = {}): ExecOutcome => ({ ok: true, code: 0, stdout, stderr: "", cost_usd: 0.0011, duration_ms: 900, host: "12D3KooWAmaKBdpB", image: "alpine", timed_out: false, ...over });

/** A fake network: `uname -m` → x86_64\n, `echo X` → X\n, `fail` → exit 1, else the command itself. */
function fakeNet(opts: { delayMs?: number } = {}) {
  const runs: { cmd: string; opts: ExecOpts; at: number }[] = [];
  let active = 0;
  let peak = 0;
  const exec = async (cmd: string, o: ExecOpts): Promise<ExecOutcome> => {
    runs.push({ cmd, opts: o, at: Date.now() });
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, opts.delayMs ?? 1));
    active--;
    if (cmd === "uname -m") return outcome("x86_64\n");
    if (cmd.startsWith("echo ")) return outcome(`${cmd.slice(5).replace(/^'(.*)'$/, "$1")}\n`, { image: o.image ?? "alpine" });
    if (cmd === "fail") return outcome("", { ok: false, code: 1, stderr: "boom\n" });
    if (cmd === "nobalance") throw new Error("this command's cap is $0.01 and your balance is $0.0000 (top up: https://c0mpute.com/checkout)");
    return outcome(`${cmd}\n`);
  };
  const asks: string[] = [];
  const ai = async (prompt: string) => {
    asks.push(prompt);
    return `answer to ${prompt}`;
  };
  return { deps: { exec, ai } as MoshDeps, runs, asks, peak: () => peak };
}

// ── parsing ─────────────────────────────────────────────────────────────────

describe("findSubstitutions", () => {
  test("finds $(cmd) in prose, with nested parens and quotes", () => {
    const s = findSubstitutions("what is $(uname -m) and $(echo \"a)b\" | wc -c) and $(echo $(date))?");
    expect(s.map((x) => x.cmd)).toEqual(["uname -m", 'echo "a)b" | wc -c', "echo $(date)"]);
  });
  test("skips code fences, inline code and \\$(", () => {
    const text = "run `$(rm -rf /)` and \\$(nope) but $(uname -m)\n```sh\necho $(whoami)\n```";
    expect(findSubstitutions(text).map((x) => x.cmd)).toEqual(["uname -m"]);
  });
  test("an unclosed $( is left alone", () => {
    expect(findSubstitutions("price is $(5 and rising")).toEqual([]);
  });
});

describe("moshBlocks / isShebangScript", () => {
  test("only mosh / moshscript fences run, think sections skipped", () => {
    const t = "<think>```mosh\nsay(1)\n```</think>\n```js\nsay(2)\n```\n```mosh\nsay(3)\n```\n```moshscript\nsay(4)\n```";
    expect(moshBlocks(t).map((b) => b.trim())).toEqual(["say(3)", "say(4)"]);
  });
  test("typographic quotes in a block become ASCII", () => {
    expect(moshBlocks("```mosh\nsay($(python3 -c \u2019print(1)\u2019), \u201Cx\u201D)\n```")).toEqual([`say($(python3 -c 'print(1)'), "x")\n`]);
  });
  test("the prompt's example picks an image that has python", () => {
    expect(MOSH_PROMPT).toContain('$.config({ image: "python" })');
  });
  test("a shebang message is a script", () => {
    expect(isShebangScript("#!/usr/bin/env moshscript\nsay($(uname -m))")).toBe(true);
    expect(isShebangScript("#!/bin/sh\necho hi")).toBe(false);
  });
});

describe("prompt", () => {
  test("adds the house prompt when there is no system message, else extends it", () => {
    const a = withMoshPrompt([{ role: "user", content: "hi" }]);
    expect(a[0].role).toBe("system");
    expect(a[0].content).toContain("You are c0");
    expect(a[0].content).toContain(MOSH_PROMPT);
    const b = withMoshPrompt([{ role: "system", content: "be brief" }, { role: "user", content: "hi" }]);
    expect(b).toHaveLength(2);
    expect(b[0].content.startsWith("be brief")).toBe(true);
  });
  test("narration matches moshscript's", () => {
    expect(narrate("uname -m", outcome("x"), null)).toBe("⚡ $(uname -m) → c0mpute network @AmaKBdpB · 0.9s · $0.0011");
    expect(narrate("fail", outcome("", { code: 1 }), null)).toContain("exit 1");
    expect(narrate("x", null, "no exec host")).toBe("⚡ $(x) → failed: no exec host");
  });
});

// ── sandbox ─────────────────────────────────────────────────────────────────

describe("runMoshscript", () => {
  test("$(cmd) is rewritten like moshscript and returns chomped stdout", async () => {
    expect(prepareSource("#!/usr/bin/env moshscript\nconst a = $(uname -m)")).toBe('const a = $("uname -m")');
    const net = fakeNet();
    const r = await runMoshscript("const arch = $(uname -m)\nsay(`arch=${arch}`, $.last.code)", net.deps);
    expect(r.error).toBeNull();
    expect(r.ok).toBe(true);
    expect(r.output).toBe("arch=x86_64 0");
    expect(net.runs.map((x) => x.cmd)).toEqual(["uname -m"]);
    expect(r.cost_usd).toBe(0.0011);
  });

  test("each command runs once across replays; output is from the final pass only", async () => {
    const net = fakeNet();
    const r = await runMoshscript("say('start')\nconst a = $(echo one)\nsay(a)\nconst b = $(echo two)\nsay(a + b)", net.deps);
    expect(r.output).toBe("start\none\nonetwo");
    expect(net.runs.map((x) => x.cmd)).toEqual(["echo one", "echo two"]);
    expect(r.passes).toBe(3);
  });

  test("tagged template quotes values, never commands", async () => {
    const net = fakeNet();
    const r = await runMoshscript("const v = \"a b; rm -rf /\"\nsay($`echo ${v}`)", net.deps);
    expect(net.runs[0].cmd).toBe("echo 'a b; rm -rf /'");
    expect(r.output).toBe("a b; rm -rf /");
  });

  test("Promise.all over net.exec fans out in one batch", async () => {
    const net = fakeNet({ delayMs: 30 });
    const r = await runMoshscript(
      "const rs = await Promise.all(['a','b','c','d'].map((w) => net.exec(`echo ${net.quote(w)}`, { image: 'python' })))\nsay(rs.map((x) => x.stdout.trim()).join(','), rs[0].image)",
      net.deps,
    );
    expect(r.error).toBeNull();
    expect(r.output).toBe("a,b,c,d python");
    expect(net.peak()).toBe(4);
    expect(r.passes).toBe(2);
  });

  test("ai() asks the network and awaits", async () => {
    const net = fakeNet();
    const r = await runMoshscript("const where = $(uname -m)\nconsole.log(await ai(`one line about ${where}`))", net.deps);
    expect(r.output).toBe("answer to one line about x86_64");
    expect(net.asks).toEqual(["one line about x86_64"]);
  });

  test("a non-zero exit does not throw; $.last has the code and stderr", async () => {
    const r = await runMoshscript("$(fail)\nsay($.last.code, $.last.stderr.trim())", fakeNet().deps);
    expect(r.output).toBe("1 boom");
  });

  test("a failed run throws inside the script, catchable, and the replay still works", async () => {
    const r = await runMoshscript("try { $(nobalance) } catch (e) { say('caught', e.message.includes('balance')) }\nsay($(echo after))", fakeNet().deps);
    expect(r.error).toBeNull();
    expect(r.output).toBe("caught true\nafter");
  });

  test("the sandbox has no process, require, fetch or timers", async () => {
    const r = await runMoshscript("say(typeof process, typeof require, typeof fetch, typeof setTimeout, typeof globalThis.Bun)", fakeNet().deps);
    expect(r.output).toBe("undefined undefined undefined undefined undefined");
  });

  test("Math.random and Date.now are stable across replays", async () => {
    const net = fakeNet();
    const r = await runMoshscript("const x = Math.random()\nconst t = Date.now()\n$(uname -m)\nsay(x === Math.random() ? 'same' : 'diff', typeof t)", net.deps);
    expect(r.error).toBeNull();
    expect(r.output).toBe("diff number");
  });

  test("a runaway loop is stopped by the CPU limit", async () => {
    const r = await runMoshscript("while (true) {}", { ...fakeNet().deps, limits: { passMs: 200 } });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("CPU");
  });

  test("the call budget and the spend cap hold", async () => {
    const net = fakeNet();
    const r = await runMoshscript("for (let i = 0; i < 5; i++) { try { $(echo " + "x" + ") } catch (e) { say(e.message) } }", { ...net.deps, limits: { maxCalls: 2 } });
    expect(net.runs).toHaveLength(2);
    expect(r.output).toContain("call budget used up");
    const cap = fakeNet();
    const r2 = await runMoshscript("try { $(echo a) } catch (e) { say(e.message) }", { ...cap.deps, limits: { maxUsd: 0.005 } });
    expect(cap.runs).toHaveLength(0);
    expect(r2.output).toContain("spend cap");
  });

  test("a syntax error comes back as an error, nothing runs", async () => {
    const net = fakeNet();
    const r = await runMoshscript("say(", net.deps);
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect(net.runs).toHaveLength(0);
  });
});

// ── chat turns ──────────────────────────────────────────────────────────────

describe("commandText", () => {
  test("a command that printed nothing says so", async () => {
    const { commandText } = await import("./chat");
    expect(commandText("ls -Srt", outcome(""), null)).toContain("(no output, exit 0;");
    expect(commandText("uname -m", outcome("x86_64\n"), null)).not.toContain("no output");
  });
});

describe("runUserTurn", () => {
  test("$(cmd) is replaced by its output; events say what ran", async () => {
    const net = fakeNet();
    const events: PluginEvent[] = [];
    const out = await runUserTurn([{ role: "user", content: "old $(echo never)" }, { role: "assistant", content: "ok" }, { role: "user", content: "my arch is $(uname -m), right?" }], {
      deps: net.deps,
      budget: new TurnBudget(),
      emit: (e) => events.push(e),
    });
    expect(out[2].content.startsWith("my arch is x86_64, right?")).toBe(true);
    expect(out[2].content).toContain("⚡ $(uname -m) → c0mpute network");
    expect(out[0].content).toBe("old $(echo never)");
    expect(net.runs.map((r) => r.cmd)).toEqual(["uname -m"]);
    expect(events.map((e) => e.type)).toEqual(["tool_call", "tool_result"]);
  });

  test("a pasted shebang script runs as a script", async () => {
    const net = fakeNet();
    const out = await runUserTurn([{ role: "user", content: "#!/usr/bin/env moshscript\nsay('hi', $(uname -m))" }], { deps: net.deps, budget: new TurnBudget(), emit: () => {} });
    expect(out[0].content).toContain("hi x86_64");
  });

  test("nothing to run: the messages come back as they were", async () => {
    const msgs = [{ role: "user" as const, content: "just a question" }];
    expect(await runUserTurn(msgs, { deps: fakeNet().deps, budget: new TurnBudget(), emit: () => {} })).toBe(msgs);
  });
});

const enc = new TextEncoder();
function sseOf(parts: string[], finish = "stop"): ReadableStream<Uint8Array> {
  const lines = [
    ": route {}",
    ...parts.map((p) => `data: ${JSON.stringify({ id: "chatcmpl-x", object: "chat.completion.chunk", model: "qwen3:8b", choices: [{ index: 0, delta: { content: p }, finish_reason: null }] })}`),
    `data: ${JSON.stringify({ id: "chatcmpl-x", object: "chat.completion.chunk", model: "qwen3:8b", choices: [{ index: 0, delta: {}, finish_reason: finish }] })}`,
    "data: [DONE]",
  ];
  return new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(enc.encode(`${l}\n\n`));
      c.close();
    },
  });
}
async function readAll(s: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(s).text();
}
const dataLines = (text: string) =>
  text
    .split("\n\n")
    .filter((b) => b.startsWith("data:"))
    .map((b) => b.slice(5).trim());

describe("moshStream", () => {
  test("a ```mosh block the model writes runs, and the answer goes on in the same stream", async () => {
    const net = fakeNet();
    const seen: { role: string; content: string }[][] = [];
    const s = moshStream({
      messages: [{ role: "user", content: "how many bits in 2**64?" }],
      deps: net.deps,
      modelRuns: true,
      events: true,
      open: async (msgs, step) => {
        seen.push(msgs);
        return step === 0 ? sseOf(["Let me check.\n```mosh\n", "say($(echo 65))\n```"]) : sseOf(["It is 65 bits."]);
      },
    });
    const text = await readAll(s);
    const data = dataLines(text);
    expect(data.filter((d) => d === "[DONE]")).toHaveLength(1);
    expect(data[data.length - 1]).toBe("[DONE]");
    const chunks = data.filter((d) => d !== "[DONE]").map((d) => JSON.parse(d));
    const finishes = chunks.filter((c) => c.choices?.[0]?.finish_reason);
    expect(finishes).toHaveLength(1);
    expect(chunks.indexOf(finishes[0])).toBe(chunks.length - 1);
    const events = chunks.filter((c) => c.object === PLUGIN_EVENT_OBJECT).map((c) => c.event as PluginEvent);
    expect(events.map((e) => `${e.type}:${"tool" in e ? e.tool : ""}`)).toEqual(["tool_call:moshscript", "tool_result:moshscript"]);
    const answer = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
    expect(answer).toContain("It is 65 bits.");
    expect(net.runs.map((r) => r.cmd)).toEqual(["echo 65"]);
    // step 0 got the moshscript prompt; step 1 got the block's output to continue from.
    expect(seen[0][0].content).toContain(MOSH_PROMPT);
    expect(seen[1][seen[1].length - 1].content).toContain("65");
    expect(text).toContain(": route {}");
  });

  test("without events, results show up as answer text; the model may not run code when modelRuns is false", async () => {
    const net = fakeNet();
    const s = moshStream({
      messages: [{ role: "user", content: "arch: $(uname -m)" }],
      deps: net.deps,
      modelRuns: false,
      events: false,
      open: async (msgs) => {
        expect(msgs[0].content).toContain("x86_64");
        expect(msgs.some((m) => m.content.includes(MOSH_PROMPT))).toBe(false);
        return sseOf(["```mosh\nsay($(echo nope))\n```"]);
      },
    });
    const text = await readAll(s);
    const answer = dataLines(text)
      .filter((d) => d !== "[DONE]")
      .map((d) => JSON.parse(d).choices?.[0]?.delta?.content ?? "")
      .join("");
    expect(answer).toContain("⚡ $(uname -m)");
    expect(net.runs.map((r) => r.cmd)).toEqual(["uname -m"]);
  });

  test("stops after maxSteps even if the model keeps writing blocks", async () => {
    const net = fakeNet();
    let opened = 0;
    const s = moshStream({
      messages: [{ role: "user", content: "loop" }],
      deps: net.deps,
      modelRuns: true,
      events: true,
      maxSteps: 2,
      open: async () => {
        opened++;
        return sseOf(["```mosh\nsay($(echo again))\n```"]);
      },
    });
    await readAll(s);
    expect(opened).toBe(3);
    expect(net.runs).toHaveLength(2);
  });
});

describe("moshChatText", () => {
  test("non-streaming: runs the block and joins the steps", async () => {
    const net = fakeNet();
    let n = 0;
    const r = await moshChatText({
      messages: [{ role: "user", content: "compute" }],
      deps: net.deps,
      modelRuns: true,
      complete: async () => ({ text: n++ === 0 ? "```mosh\nsay($(echo 42))\n```" : "The answer is 42.", model: "m" }),
    });
    expect(r.text).toContain("The answer is 42.");
    expect(r.text).toContain("⚡ $(echo 42)");
    expect(r.events.map((e) => e.type)).toEqual(["tool_call", "tool_result"]);
  });
});

describe("plugin tools", () => {
  test("mosh__run and mosh__script", async () => {
    const net = fakeNet();
    const t = { deps: net.deps, budget: new TurnBudget() };
    const a = await callMoshTool("run", { cmd: "uname -m", image: "python" }, t);
    expect(a.isError).toBe(false);
    expect(a.text).toContain("x86_64");
    expect(net.runs[0].opts.image).toBe("python");
    const b = await callMoshTool("script", { script: "say($(echo hi))" }, t);
    expect(b.text).toContain("hi");
    expect((await callMoshTool("run", {}, t)).isError).toBe(true);
  });
});

// ── the tool catalog: mosh.run / mosh.script ────────────────────────────────

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      if (!p.length) db.exec(q);
      else db.query(q).run(...(p as never[]));
    },
  };
}

describe("mosh.* catalog tools", () => {
  const setup = (withMosh: boolean) => {
    const net = fakeNet();
    const charges: unknown[] = [];
    const d: ServiceDeps = {
      store: createToolStore(memSql(), { key: randomBytes(32) }),
      env: () => "",
      charge: async (_s, body) => {
        charges.push(body);
        return { charged: true, balance_usd: 1 };
      },
      balance: async () => 5,
      freePerDay: 1,
      ...(withMosh ? { mosh: () => net.deps } : {}),
    };
    return { d, net, charges };
  };

  test("listed at $0 (the exec service bills each run)", () => {
    expect(toolByName("mosh.run")?.price_usd).toBe(0);
    expect(toolByName("mosh.script")?.needs_connection).toBe(false);
  });

  test("runs for a signed-in person, uses no free call and charges nothing at the tool layer", async () => {
    const { d, net, charges } = setup(true);
    const caller = { owner: "sub_1", subject: "sub_1", connections: true, user_id: "u1" };
    const a = await executeTool(d, caller, { tool: "mosh.run", args: { cmd: "uname -m" }, via: "api" });
    expect(a.ok).toBe(true);
    if (a.ok) expect((a.result as ExecOutcome).stdout).toBe("x86_64\n");
    const b = await executeTool(d, caller, { tool: "mosh.script", args: { script: "say($(echo hi))" }, via: "api" });
    expect(b.ok && (b.result as { output: string }).output).toBe("hi");
    expect(net.runs).toHaveLength(2);
    expect(charges).toHaveLength(0);
    // The one free call of the day is still there for a priced tool.
    expect(await d.store.takeFree("sub_1", new Date().toISOString().slice(0, 10))).toBe(1);
  });

  test("an app-held OAuth key (connections: false) cannot run code", async () => {
    const { d, net } = setup(true);
    const r = await executeTool(d, { owner: "sub_1", subject: "sub_1", connections: false, user_id: "u1" }, { tool: "mosh.run", args: { cmd: "uname -m" }, via: "api" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(402);
    expect(net.runs).toHaveLength(0);
  });
});

describe("a message that is only commands", () => {
  test("onlyRuns: bare $(cmd), several, a mosh block or a shebang script; any words make it a question", () => {
    expect(onlyRuns("$(ls -Srt)")).toBe(true);
    expect(onlyRuns("  $(uname -m)\n$(echo hi)  ")).toBe(true);
    expect(onlyRuns("```mosh\nsay(1)\n```")).toBe(true);
    expect(onlyRuns("#!/usr/bin/env moshscript\nsay(1)")).toBe(true);
    expect(onlyRuns("what arch is $(uname -m)?")).toBe(false);
    expect(onlyRuns("hello")).toBe(false);
    expect(onlyRuns("`$(ls)`")).toBe(false);
    expect(onlyRuns("\\$(ls)")).toBe(false);
  });

  test("stream: the command output is the answer and no model is asked", async () => {
    const net = fakeNet();
    let opened = 0;
    const s = moshStream({
      messages: [{ role: "user", content: "$(uname -m)" }],
      deps: net.deps,
      modelRuns: true,
      events: true,
      open: async () => {
        opened++;
        return sseOf(["a made-up answer"]);
      },
    });
    const data = dataLines(await readAll(s));
    expect(opened).toBe(0);
    expect(data[data.length - 1]).toBe("[DONE]");
    const chunks = data.filter((d) => d !== "[DONE]").map((d) => JSON.parse(d));
    const answer = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
    expect(answer).toContain("⚡ $(uname -m) → c0mpute network");
    expect(answer).toContain("x86_64");
    expect(answer).not.toContain("made-up");
    expect(chunks.filter((c) => c.choices?.[0]?.finish_reason)).toHaveLength(1);
    expect(chunks.filter((c) => c.object === PLUGIN_EVENT_OBJECT).map((c) => c.event.type)).toEqual(["tool_call", "tool_result"]);
  });

  test("stream: a command that printed nothing answers (no output), not a model's guess", async () => {
    const net = fakeNet();
    const deps: MoshDeps = { ...net.deps, exec: async () => outcome("") };
    let opened = 0;
    const s = moshStream({
      messages: [{ role: "user", content: "$(ls -Srt)" }],
      deps,
      modelRuns: true,
      events: false,
      open: async () => {
        opened++;
        return sseOf(["guess"]);
      },
    });
    const chunks = dataLines(await readAll(s))
      .filter((d) => d !== "[DONE]")
      .map((d) => JSON.parse(d));
    const answer = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
    expect(opened).toBe(0);
    expect(answer).toContain("(no output, exit 0");
    expect(answer).not.toContain("guess");
  });

  test("non-stream: the same, with the events", async () => {
    const net = fakeNet();
    let asked = 0;
    const r = await moshChatText({
      messages: [{ role: "user", content: "$(echo hi)" }],
      deps: net.deps,
      modelRuns: true,
      complete: async () => {
        asked++;
        return { text: "guess", model: "m" };
      },
    });
    expect(asked).toBe(0);
    expect(r.model).toBe("moshscript");
    expect(r.text).toContain("hi");
    expect(r.events.map((e) => e.type)).toEqual(["tool_call", "tool_result"]);
  });

  test("words around a command still go to the model", async () => {
    const net = fakeNet();
    let asked = 0;
    const r = await moshChatText({
      messages: [{ role: "user", content: "explain $(uname -m)" }],
      deps: net.deps,
      modelRuns: false,
      complete: async () => {
        asked++;
        return { text: "it is a 64-bit PC", model: "m" };
      },
    });
    expect(asked).toBe(1);
    expect(r.text).toBe("it is a 64-bit PC");
  });
});

// ── leaked run calls (2026-12-02 share f-5M5tXyrsO-7FAM: `$(ls -Srt)` answered with {"cmd": "ls -Srt", ...}) ──

describe("bare run calls", () => {
  test("commandOnlyTurn only looks at the person's last message", () => {
    expect(commandOnlyTurn([{ role: "user", content: "$(ls -Srt)" }])).toBe("$(ls -Srt)");
    expect(commandOnlyTurn([{ role: "user", content: "list: $(ls)" }])).toBeNull();
    expect(commandOnlyTurn([{ role: "user", content: "$(ls)" }, { role: "assistant", content: "x" }])).toBeNull();
  });

  test("bareRunArgs reads a leaked run call and nothing else", () => {
    expect(bareRunArgs('{"cmd": "ls -Srt", "image": "alpine", "stdin": ""}')).toEqual({ cmd: "ls -Srt", image: "alpine" });
    expect(bareRunArgs('```json\n{"cmd": "ls"}\n```')).toEqual({ cmd: "ls" });
    expect(bareRunArgs('{"cmd": "ls", "rm": true}')).toBeNull();
    expect(bareRunArgs('Here: {"cmd": "ls"}')).toBeNull();
    expect(bareRunArgs('{"name": "x"}')).toBeNull();
    expect(bareRunArgs('{"cmd": ""}')).toBeNull();
  });

  test("a model step that answers with a bare run call runs it and goes on", async () => {
    const net = fakeNet();
    const r = await moshChatText({
      messages: [{ role: "user", content: "what arch is the container?" }],
      deps: net.deps,
      modelRuns: true,
      complete: async (msgs) => ({ text: msgs[msgs.length - 1].content.includes("x86_64") ? "It is x86_64." : '{"cmd": "uname -m", "image": "alpine", "stdin": ""}', model: "m" }),
    });
    expect(net.runs.map((x) => x.cmd)).toEqual(["uname -m"]);
    expect(r.text).toContain("It is x86_64.");
  });
});

// ── /connect shell: the person's own $(cmd) on their own node ──────────────────

describe("ownerExec (/connect shell)", () => {
  test("runs only the $(cmd) the person types, never the model's code", async () => {
    const net = fakeNet();
    const mine: string[] = [];
    const deps: MoshDeps = {
      ...net.deps,
      ownerExec: async (cmd) => {
        mine.push(cmd);
        return outcome("tiny.txt\nbig.bin\n", { owner: "apps.buffalo", cost_usd: 0, host: "12D3KooWffig7P4J" });
      },
    };
    let step = 0;
    const r = await moshChatText({
      messages: [{ role: "user", content: "what's here: $(ls -Srt)" }],
      deps,
      modelRuns: true,
      // The model answers with code of its own (say a web page told it to): that must stay in the sandbox.
      complete: async () => ({ text: step++ === 0 ? "checking\n```mosh\nsay($(cat ~/.ssh/id_ed25519))\n```" : "done", model: "m" }),
    });
    expect(mine).toEqual(["ls -Srt"]);
    expect(net.runs.map((x) => x.cmd)).toEqual(["cat ~/.ssh/id_ed25519"]);
    expect(r.text).toContain("done");
  });

  test("narrates where it ran, without a price or the sandbox note", () => {
    const o = outcome("", { owner: "apps.buffalo", cost_usd: 0 });
    expect(narrate("ls -Srt", o, null)).toBe("⚡ $(ls -Srt) → your node apps.buffalo · 0.9s");
    expect(narrate("ls -Srt", outcome(""), null)).toContain("→ c0mpute network @AmaKBdpB");
  });
});
