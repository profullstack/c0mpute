// Driving a rented browser (DIP 0041) with @profullstack/tron-agent: snapshots
// with refs, find/click/fill/wait, network and console, several commands per
// call. The connection to a browser is kept between calls, so refs, console
// history and routes survive from one call to the next, and dropped after a
// quiet minute (a gateway carries 64 sessions at once).

import { AgentError, Cdp, COMMANDS, Engine, findCommand, help, runCommand, splitLine, type Memory, type Result } from "@profullstack/tron-agent";
import { bridgeUrl, type BrowserRef } from "./cdp";

const IDLE_MS = 60_000;
export const MAX_COMMANDS = 25;
const MAX_TEXT = 60_000;
/** One call's budget: the proxy in front gives up soon after. */
const CALL_MS = 90_000;

type Live = { engine: Promise<Engine>; memory: Memory; queue: Promise<unknown>; timer?: ReturnType<typeof setTimeout>; busy: number };
const live = new Map<string, Live>();
const key = (ref: BrowserRef) => `${ref.gateway} ${ref.id} ${ref.token}`;

export type Connect = (ref: BrowserRef) => Promise<Engine>;
const connect: Connect = async (ref) => {
  const cdp = await Cdp.connect({ url: bridgeUrl(ref.gateway), hello: JSON.stringify({ v: 1, w: ref.host, id: ref.id, token: ref.token }) });
  try {
    return await Engine.open(cdp, { remote: true, timeoutMs: 20_000 });
  } catch (e) {
    cdp.close();
    throw e;
  }
};

function drop(k: string, l: Live): void {
  clearTimeout(l.timer);
  if (live.get(k) === l) live.delete(k);
  l.engine.then((e) => e.cdp.close()).catch(() => {});
}

export type Step = { command: string[]; ok: boolean; text?: string; data?: unknown; error?: string; code?: string };

/** Each command as an argument list. Throws a message for the caller. */
export function parseCommands(v: unknown): string[][] {
  const list = typeof v === "string" ? [v] : v;
  if (!Array.isArray(list) || !list.length) throw new AgentError("usage", 'commands: a list like ["goto example.com", "snapshot -i"]');
  if (list.length > MAX_COMMANDS) throw new AgentError("usage", `at most ${MAX_COMMANDS} commands in one call`);
  return list.map((c) => {
    const argv = typeof c === "string" ? splitLine(c) : Array.isArray(c) ? c.map(String) : [];
    if (argv.join(" ").length > 100_000) throw new AgentError("usage", "that command is too long");
    if (!findCommand(argv[0] ?? "")) throw new AgentError("usage", `unknown command ${argv[0] ?? ""} (call with ["help"] for the list)`);
    return argv;
  });
}

/** Run commands in order, stopping at the first that fails. */
export async function driveBrowser(ref: BrowserRef, commands: string[][], open: Connect = connect): Promise<{ steps: Step[]; image?: Result["image"] }> {
  const k = key(ref);
  let l = live.get(k);
  if (!l) {
    l = { engine: open(ref), memory: { pending: new Map(), scratch: new Map() }, queue: Promise.resolve(), busy: 0 };
    live.set(k, l);
    const mine = l;
    l.engine.then((e) => e.cdp.onClose(() => drop(k, mine)), () => drop(k, mine));
  }
  const me = l;
  clearTimeout(me.timer);
  me.busy++;
  const job = me.queue.then(async () => {
    const engine = await me.engine;
    const steps: Step[] = [];
    let image: Result["image"];
    const end = Date.now() + CALL_MS;
    for (const command of commands) {
      const left = end - Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (left <= 0) throw new AgentError("timeout", "out of time; send the rest in another call");
        const r = await Promise.race([
          runCommand({ engine, memory: me.memory, run: async (argv) => runCommand({ engine, memory: me.memory, run: async () => ({}) }, argv) }, command),
          new Promise<never>((_, no) => {
            timer = setTimeout(() => no(new AgentError("timeout", `${command[0]} took too long`)), left);
          }),
        ]);
        image = r.image ?? image;
        const text = r.text ?? "";
        steps.push({ command, ok: true, text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n... (cut; narrow it with snapshot -i, -s or -g)` : text, data: r.data });
      } catch (e) {
        steps.push({ command, ok: false, error: e instanceof Error ? e.message : String(e), code: e instanceof AgentError ? e.code : "failed" });
        break;
      } finally {
        clearTimeout(timer);
      }
    }
    return { steps, ...(image ? { image } : {}) };
  });
  me.queue = job.catch(() => {});
  try {
    return await job;
  } finally {
    if (--me.busy === 0) {
      me.timer = setTimeout(() => drop(k, me), IDLE_MS);
      (me.timer as { unref?: () => void }).unref?.();
    }
  }
}

export const stepsText = (steps: Step[]): string =>
  steps.length === 1 && steps[0]!.ok ? steps[0]!.text || "ok" : steps.map((s) => `$ ${s.command.join(" ")}\n${s.ok ? s.text || "ok" : `error (${s.code}): ${s.error}`}`).join("\n\n");

/** The commands that work on a rented browser (the rest need local files). */
export const browserHelp = (): string => {
  const local = new Set(COMMANDS.filter((c) => c.local).map((c) => c.name));
  return help()
    .split("\n")
    .reduce<{ out: string[]; skip: boolean }>((a, line) => {
      const m = /^ {2}(\S+)/.exec(line);
      if (m && !line.startsWith("    ")) a.skip = local.has(m[1]!);
      else if (!line.startsWith(" ")) a.skip = false;
      if (!a.skip) a.out.push(line);
      return a;
    }, { out: [], skip: false })
    .out.join("\n");
};
