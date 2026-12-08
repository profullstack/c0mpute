import { describe, expect, it } from "bun:test";
import { renderToText, type KeyEvent } from "@profullstack/hqtui";
import { Api } from "../api.ts";
import { Controller } from "../controller.ts";
import { demoSandboxes, demoState, NOW } from "../demo.ts";
import { handleKey } from "../keys.ts";
import type { Exec } from "../node.ts";
import {
  clampScroll,
  cliError,
  confirmText,
  logLines,
  parseLogs,
  parsePort,
  parseProcesses,
  parseSandboxes,
  processRow,
  sandboxArgv,
  sandboxPreview,
  sandboxRow,
} from "../sandboxes.ts";
import type { AppState } from "../state.ts";
import { c0mputeTheme } from "../theme.ts";
import { renderApp } from "../views/app.ts";

const keyEvent = (key: string): KeyEvent => ({ type: "key", name: key, key, char: key.length === 1 ? key : undefined, ctrl: false, alt: false, shift: false, raw: key });
const press = (ctl: Controller, ...keys: string[]) => {
  for (const k of keys) handleKey(ctl, keyEvent(k));
};
const draw = (s: AppState, width = 140, height = 40) => renderToText(({ ui, theme }) => renderApp(ui, s, theme), { width, height, theme: c0mputeTheme });
const tick = () => new Promise((r) => setTimeout(r, 20));
const ok = (body: unknown): Exec => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

const LIST = { object: "list", data: demoSandboxes };
const LOGS = { object: "sandbox.process.logs", process: "sbp_dev1a2b3c4d", state: "running", tail: 500, stdout: "ready on :3000\nGET / 200\n", stderr: "warn: slow\n" };

/** A controller on the Sandboxes tab whose `c0mpute` is a stub answering by argv. */
function sbxController(answer: (args: string[]) => Exec = () => ok(LIST), key: string | null = "c0k_test", over: Partial<AppState> = {}) {
  const calls: string[][] = [];
  const api = new Api({ url: "https://c0mpute.test", key, source: key ? "file" : null }, async () => new Response("{}", { status: 404 }));
  const s = demoState();
  const ctl = new Controller(
    { ...s, creds: api.creds, tab: "sandboxes", chat: { ...s.chat, typing: false }, ...over },
    {
      api,
      invalidate: () => {},
      persist: false,
      probes: false,
      now: () => NOW,
      sandboxCli: async (args) => {
        calls.push(args);
        return answer(args);
      },
    },
  );
  return { ctl, calls, writes: () => calls.filter((c) => c[2] === "start" || c[2] === "stop") };
}

describe("sandbox CLI calls and parsing", () => {
  it("uses the c0mpute sandbox CLI with --json (one client, no HTTP of its own)", () => {
    expect(sandboxArgv.list()).toEqual(["sandbox", "list", "--processes", "--json"]);
    expect(sandboxArgv.processes("sbx_abcdef12")).toEqual(["sandbox", "process", "list", "sbx_abcdef12", "--json"]);
    expect(sandboxArgv.start("sbx_abcdef12", "npm run dev -- --host", 3000)).toEqual(["sandbox", "process", "start", "sbx_abcdef12", "--json", "--port", "3000", "--", "npm run dev -- --host"]);
    expect(sandboxArgv.start("sbx_abcdef12", "worker", null)).toEqual(["sandbox", "process", "start", "sbx_abcdef12", "--json", "--", "worker"]);
    expect(sandboxArgv.logs("sbx_abcdef12", "sbp_abcdef12")).toEqual(["sandbox", "process", "logs", "sbx_abcdef12", "sbp_abcdef12", "--tail", "500", "--json"]);
    expect(sandboxArgv.stop("sbx_abcdef12", "sbp_abcdef12")).toEqual(["sandbox", "process", "stop", "sbx_abcdef12", "sbp_abcdef12", "--json"]);
  });

  it("parses the list with processes, and process lists live-first", () => {
    const list = parseSandboxes(JSON.stringify(LIST));
    expect(list.map((s) => s.id)).toEqual(["sbx_web1a2b3c4d", "sbx_scr5e6f7g8h"]);
    expect(list[0]!.processes!.length).toBe(2);
    expect(parseSandboxes(JSON.stringify({ data: [{ id: "sbx_x1y2z3", processes_error: "HTTP 500" }, { nope: 1 }] }))).toMatchObject([{ id: "sbx_x1y2z3", processes_error: "HTTP 500", network: false, image: "?" }]);
    const procs = parseProcesses(JSON.stringify({ data: [{ id: "sbp_a00001", state: "stopped", created_at: "2026-11-11T12:00:00Z" }, { id: "sbp_b00002", state: "running", created_at: "2026-11-11T09:00:00Z" }] }));
    expect(procs.map((p) => p.id)).toEqual(["sbp_b00002", "sbp_a00001"]);
    expect(() => parseSandboxes("Error: nope")).toThrow("c0mpute update");
  });

  it("turns CLI failures into what to do", () => {
    expect(cliError({ code: 127, stdout: "", stderr: "spawn c0mpute ENOENT" })).toContain("install.sh");
    expect(cliError({ code: 2, stdout: "", stderr: "error: unrecognized subcommand 'sandbox'" })).toContain("c0mpute update");
    expect(cliError({ code: 2, stdout: "", stderr: "error: unexpected argument '--processes' found" })).toContain("c0mpute update");
    expect(cliError({ code: 1, stdout: "", stderr: "Error: not signed in: run `c0mpute login` (or set C0MPUTE_API_KEY)" })).toContain("c0mpute chat login");
    expect(cliError({ code: 1, stdout: "", stderr: "Error: process sbp_x already has port 3000\n" })).toBe("process sbp_x already has port 3000");
  });

  it("rows: status, size and the preview from a live process", () => {
    expect(sandboxRow(demoSandboxes[0]!)).toMatchObject({ id: "sbx_web1a2b3c4d", name: "web", status: "1 running", size: "42 files 3M", preview: "https://gateway.c0mpute.com/a/0123456789abcdef0123/", live: true });
    expect(sandboxRow(demoSandboxes[1]!)).toMatchObject({ name: "", status: "idle", preview: "-", image: "alpine" });
    expect(sandboxRow({ ...demoSandboxes[1]!, busy: true }).status).toBe("busy");
    expect(sandboxPreview({ ...demoSandboxes[1]!, preview_url: "https://p.example/" })).toBe("https://p.example/");
    expect(processRow(demoSandboxes[0]!.processes![1]!)).toMatchObject({ state: "failed", port: "-", failed: true });
    expect(processRow({ ...demoSandboxes[0]!.processes![1]!, state: "exited", exit_code: 0 }).state).toBe("exit 0");
  });

  it("log lines: stdout, then stderr under a rule", () => {
    const lines = logLines(parseLogs(JSON.stringify(LOGS)));
    expect(lines.map((l) => l.text)).toEqual(["ready on :3000", "GET / 200", "── stderr ──", "warn: slow"]);
    expect(lines.filter((l) => l.err).length).toBe(2);
    expect(logLines({ process: "p", state: "starting", tail: 1, stdout: "", stderr: "" })[0]!.text).toBe("(no output yet)");
    expect(clampScroll(-3, 10)).toBe(0);
    expect(clampScroll(50, 10)).toBe(9);
  });

  it("ports and confirmations", () => {
    expect(parsePort("")).toEqual({ port: null });
    expect(parsePort(" 3000 ")).toEqual({ port: 3000 });
    expect(parsePort("80")).toHaveProperty("error");
    expect(parsePort("abc")).toHaveProperty("error");
    expect(confirmText({ action: "stop", sandbox: "sbx_a", pid: "sbp_b", cmd: "npm run dev" }, "web")).toBe("Stop sbp_b (npm run dev) in sbx_a (web)? Billing stops; paid minutes are not refunded. y/N");
    expect(confirmText({ action: "start", sandbox: "sbx_a", cmd: "npm run dev", port: 3000 })).toBe('Start "npm run dev" in sbx_a on port 3000 (HTTPS preview)? Billed per minute while it runs. y/N');
  });
});

describe("sandboxes rendering", () => {
  it("lists sandboxes with status, size and preview, and the highlighted one's processes", () => {
    const text = draw({ ...demoState(), tab: "sandboxes" });
    expect(text).toContain("7 Sandboxes");
    expect(text).toContain("2 sandboxes · 1 processes running");
    expect(text).toContain("sbx_web1a2b3c4d");
    expect(text).toContain("1 running");
    expect(text).toContain("42 files 3M");
    expect(text).toContain("https://gateway.c0mpute.com/a/");
    expect(text).toContain("sbp_dev1a2b3c4d");
    expect(text).toContain("npm run dev");
  });

  it("says how to sign in when there is no key", () => {
    const s = demoState();
    const text = draw({ ...s, tab: "sandboxes", creds: { ...s.creds, key: null, source: null } });
    expect(text).toContain("Not signed in. L: sign in here");
    expect(text).toContain("c0mpute login");
    expect(text).toContain("L sign in");
  });

  it("fits 80x24 and shows the help line for the tab", () => {
    expect(draw({ ...demoState(), tab: "sandboxes" }, 80, 24)).toContain("Sandboxes");
    expect(draw({ ...demoState(), tab: "sandboxes", help: true })).toContain("Sandboxes: ↑↓ move");
  });
});

describe("sandboxes navigation", () => {
  it("loads on entering the tab through the CLI and keeps the highlight", async () => {
    const { ctl, calls } = sbxController(() => ok(LIST), "c0k_test", { tab: "settings" });
    ctl.state = { ...ctl.state, sandboxes: { ...ctl.state.sandboxes, list: { data: demoSandboxes, error: null, at: NOW, loading: false }, sel: 1 } };
    ctl.setTab("sandboxes");
    await tick();
    expect(calls).toEqual([sandboxArgv.list()]);
    expect(ctl.state.sandboxes.sel).toBe(1);
    expect(ctl.state.sandboxes.procsFor).toBe("sbx_scr5e6f7g8h");
  });

  it("signed out: nothing runs, the login hint", async () => {
    const { ctl, calls } = sbxController(() => ok(LIST), null);
    await ctl.refreshSandboxes();
    expect(calls).toEqual([]);
    expect(ctl.state.sandboxes.list.error).toContain("c0mpute chat login");
  });

  it("keeps stale rows and shows the error when the CLI fails", async () => {
    const { ctl } = sbxController(() => ({ code: 2, stdout: "", stderr: "error: unrecognized subcommand 'sandbox'" }));
    await ctl.refreshSandboxes();
    expect(ctl.state.sandboxes.list.data!.length).toBe(2);
    expect(ctl.state.sandboxes.list.error).toContain("c0mpute update");
    expect(draw(ctl.state)).toContain("stale since");
  });

  it("j/k move sandboxes; Enter opens processes, Enter again the logs; Esc goes back", async () => {
    const { ctl, calls } = sbxController((a) => (a[1] === "process" && a[2] === "logs" ? ok(LOGS) : a[2] === "list" && a[1] === "process" ? ok({ data: demoSandboxes[0]!.processes }) : ok(LIST)));
    press(ctl, "j");
    expect(ctl.state.sandboxes.sel).toBe(1);
    expect(ctl.state.sandboxes.procsFor).toBe("sbx_scr5e6f7g8h");
    press(ctl, "k", "enter");
    expect(ctl.state.sandboxes.focus).toBe("processes");
    await tick();
    expect(calls.at(-1)).toEqual(sandboxArgv.processes("sbx_web1a2b3c4d"));
    press(ctl, "j");
    expect(ctl.state.sandboxes.procSel).toBe(1);
    press(ctl, "k", "enter");
    expect(ctl.state.sandboxes.focus).toBe("logs");
    await tick();
    expect(calls.at(-1)).toEqual(sandboxArgv.logs("sbx_web1a2b3c4d", "sbp_dev1a2b3c4d"));
    expect(ctl.state.sandboxes.logs!.data.data!.stdout).toContain("ready on :3000");
    const text = draw(ctl.state);
    expect(text).toContain("logs sbp_dev1a2b3c4d");
    expect(text).toContain("GET / 200");
    expect(text).toContain("warn: slow");
    // ↑ scrolls back, ↓ forward, clamped.
    press(ctl, "up", "up");
    expect(ctl.state.sandboxes.logs!.scroll).toBe(2);
    press(ctl, "down", "down", "down");
    expect(ctl.state.sandboxes.logs!.scroll).toBe(0);
    press(ctl, "r");
    await tick();
    expect(calls.filter((c) => c[2] === "logs").length).toBe(2);
    press(ctl, "escape");
    expect(ctl.state.sandboxes.focus).toBe("processes");
    press(ctl, "escape");
    expect(ctl.state.sandboxes.focus).toBe("sandboxes");
  });
});

describe("start and stop need a confirmation", () => {
  const started = { id: "sbp_new1a2b3c4", sandbox: "sbx_web1a2b3c4d", cmd: "python -m http.server 8080", port: 8080, state: "starting", preview_url: "https://gateway.c0mpute.com/a/new/" };

  it("s asks for a command, then a port, then y/N; n sends nothing", () => {
    const { ctl, writes } = sbxController();
    press(ctl, "s");
    expect(ctl.state.sandboxes.prompt!.step).toBe("cmd");
    for (const ch of "sleep 9") press(ctl, ch);
    press(ctl, "enter");
    expect(ctl.state.sandboxes.prompt!.step).toBe("port");
    press(ctl, "enter");
    expect(ctl.state.sandboxes.confirm!.text).toBe('Start "sleep 9" in sbx_web1a2b3c4d (web)? Billed per minute while it runs. y/N');
    expect(draw(ctl.state)).toContain("y: go ahead");
    press(ctl, "n");
    expect(ctl.state.sandboxes.confirm).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("a bad port keeps the prompt with the reason; an empty command cancels", () => {
    const { ctl, writes } = sbxController();
    press(ctl, "s", "x", "enter", "8", "0", "enter");
    expect(ctl.state.sandboxes.prompt!.error).toContain("1024 to 65535");
    expect(draw(ctl.state)).toContain("1024 to 65535");
    press(ctl, "escape");
    expect(ctl.state.sandboxes.prompt).toBeNull();
    press(ctl, "s", "enter");
    expect(ctl.state.sandboxes.prompt).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("a sandbox without network skips the port", () => {
    const { ctl } = sbxController();
    press(ctl, "j", "s", "l", "s", "enter");
    expect(ctl.state.sandboxes.confirm!.req).toEqual({ action: "start", sandbox: "sbx_scr5e6f7g8h", cmd: "ls", port: null });
  });

  it("y starts it through the CLI and highlights the new process", async () => {
    const { ctl, writes } = sbxController((a) => (a[2] === "start" ? ok(started) : a[1] === "process" ? ok({ data: [started, ...demoSandboxes[0]!.processes!] }) : ok(LIST)));
    press(ctl, "s");
    for (const ch of "python -m http.server 8080") press(ctl, ch);
    press(ctl, "enter", "8", "0", "8", "0", "enter", "y");
    await tick();
    expect(writes()).toEqual([sandboxArgv.start("sbx_web1a2b3c4d", "python -m http.server 8080", 8080)]);
    expect(ctl.state.sandboxes.focus).toBe("processes");
    expect(ctl.state.sandboxes.procs.data![ctl.state.sandboxes.procSel]!.id).toBe("sbp_new1a2b3c4");
    expect(ctl.state.toast!.text).toContain("started sbp_new1a2b3c4 · https://gateway.c0mpute.com/a/new/");
  });

  it("x stops the highlighted live process after y; a finished one is refused", async () => {
    const stopped = { ...demoSandboxes[0]!.processes![0]!, state: "stopped" };
    const { ctl, writes } = sbxController((a) => (a[2] === "stop" ? ok(stopped) : a[1] === "process" ? ok({ data: [stopped] }) : ok(LIST)));
    press(ctl, "x");
    expect(ctl.state.sandboxes.confirm).toBeNull();
    expect(ctl.state.toast!.text).toContain("highlight a process");
    press(ctl, "enter");
    await tick();
    ctl.state = { ...ctl.state, sandboxes: { ...ctl.state.sandboxes, procs: { data: demoSandboxes[0]!.processes!, error: null, at: NOW, loading: false } } };
    press(ctl, "j", "x");
    expect(ctl.state.sandboxes.confirm).toBeNull();
    expect(ctl.state.toast!.text).toContain("has already failed");
    press(ctl, "k", "x");
    expect(ctl.state.sandboxes.confirm!.text).toContain("Stop sbp_dev1a2b3c4d (npm run dev -- --host) in sbx_web1a2b3c4d (web)?");
    press(ctl, "enter");
    expect(ctl.state.sandboxes.confirm).toBeNull();
    expect(writes()).toEqual([]);
    press(ctl, "x", "y");
    await tick();
    expect(writes()).toEqual([sandboxArgv.stop("sbx_web1a2b3c4d", "sbp_dev1a2b3c4d")]);
    expect(ctl.state.toast!.text).toBe("stopped sbp_dev1a2b3c4d (stopped)");
    expect(ctl.state.sandboxes.procs.data![0]!.state).toBe("stopped");
  });

  it("a failed stop is an error toast", async () => {
    const { ctl } = sbxController((a) => (a[2] === "stop" ? { code: 1, stdout: "", stderr: "Error: not found\n" } : a[1] === "process" ? ok({ data: demoSandboxes[0]!.processes }) : ok(LIST)));
    press(ctl, "enter");
    await tick();
    press(ctl, "x", "y");
    await tick();
    expect(ctl.state.toast).toMatchObject({ kind: "error", text: "stop: not found" });
  });
});
