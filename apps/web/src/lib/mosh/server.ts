// Server wiring for moshscript in chat: `$(cmd)` / net.exec on the network
// exec service (DIP 0040, billed to the person, kind exec.run) and ai() on
// the /api/v1/ai/text path (network first, billed fallback).

import { randomBytes } from "node:crypto";
import { aiTextDeps } from "../ai/server";
import { aiText } from "../ai/text";
import { ExecError } from "../exec/service";
import { execService, ownedShellNodes } from "../exec/server";
import type { MoshDeps } from "./chat";
import { DEFAULT_EXEC_MAX_USD, type ExecOutcome } from "./sandbox";
import { storePluginExec } from "../store/server";

export type MoshUser = {
  id: string;
  coinpay_sub: string | null;
  /** `/connect shell <node>`: the full peer id of the node their own `$(cmd)` runs on. */
  shell_node?: string | null;
};

/** A chat request's `shell_node`: a full base58 peer id, else nothing. */
export function shellNodeOf(raw: unknown): string | null {
  return typeof raw === "string" && /^[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(raw) ? raw : null;
}

const OPEN = new Set(["queued", "running"]);

/** One command on the network, waited for: its outcome, or an Error that says why nothing came back. */
export async function execOnNetwork(user: MoshUser, cmd: string, opts: { image?: string; max_usd?: number; timeout_secs?: number; stdin?: string; network?: boolean; env?: Record<string, string> }): Promise<ExecOutcome> {
  const svc = execService();
  let job;
  try {
    job = await svc.create(user, {
      cmd,
      ...(opts.image ? { image: opts.image } : {}),
      ...(opts.stdin ? { stdin: opts.stdin } : {}),
      ...(opts.timeout_secs ? { timeout_secs: opts.timeout_secs } : {}),
      max_usd: opts.max_usd ?? DEFAULT_EXEC_MAX_USD,
      network: opts.network === true,
      ...(opts.env && Object.keys(opts.env).length ? { env: opts.env } : {}),
    });
  } catch (e) {
    if (e instanceof ExecError) {
      const top = typeof e.extra.top_up_url === "string" ? ` (top up: ${e.extra.top_up_url})` : "";
      throw new Error(`${e.message}${top}`);
    }
    throw e;
  }
  const until = Date.now() + (job.timeout_secs + 120) * 1000;
  for (;;) {
    const v = await svc.wait(user, job.id, 25_000);
    if (!OPEN.has(v.status)) {
      if (v.status !== "done") throw new Error(v.error ?? `the command ended ${v.status} (nothing charged)`);
      return {
        ok: v.exit_code === 0,
        code: v.exit_code,
        stdout: v.stdout ?? "",
        stderr: v.stderr ?? "",
        cost_usd: v.cost_usd,
        duration_ms: v.duration_ms,
        host: v.host,
        image: v.image,
        timed_out: v.timed_out,
      };
    }
    if (Date.now() > until) throw new Error("the command never finished on the network (nothing charged)");
  }
}

/**
 * One of the person's own commands on their own node (`/connect shell`): queued
 * pinned to that node, which runs it with `sh -c` (never charged). The service
 * refuses a node that is not linked (verified) to this account.
 */
export async function execOnOwnNode(user: MoshUser, node: string, cmd: string): Promise<ExecOutcome> {
  const svc = execService();
  const mine = (await ownedShellNodes(user.id).catch(() => [])).find((n) => n.peer_id === node);
  const name = mine?.label ?? (mine ? mine.node : node.slice(-8));
  let job;
  try {
    job = await svc.create(user, { cmd, timeout_secs: 30 }, { ownerNode: node });
  } catch (e) {
    if (e instanceof ExecError) throw new Error(e.message);
    throw e;
  }
  const until = Date.now() + (job.timeout_secs + 60) * 1000;
  for (;;) {
    const v = await svc.wait(user, job.id, 25_000);
    if (!OPEN.has(v.status)) {
      if (v.status !== "done") throw new Error(v.error ?? `the command ended ${v.status} on ${name}`);
      return {
        ok: v.exit_code === 0,
        code: v.exit_code,
        stdout: v.stdout ?? "",
        stderr: v.stderr ?? "",
        cost_usd: 0,
        duration_ms: v.duration_ms,
        host: v.host,
        image: "host",
        timed_out: v.timed_out,
        owner: name,
      };
    }
    if (Date.now() > until) throw new Error(`${name} never answered (is its worker running with [shell] owner_exec = true?)`);
  }
}

/** One ai() answer for a script, billed like POST /api/v1/ai/text. */
export async function aiForScript(user: MoshUser, prompt: string): Promise<string> {
  const r = await aiText(aiTextDeps(), user, {
    messages: [{ role: "user", content: prompt.slice(0, 60_000) }],
    max_tokens: 1200,
    model: null,
    idem_key: randomBytes(12).toString("base64url"),
    app: "chat-moshscript",
  });
  if ("error" in r.body) throw new Error(r.body.error.message);
  return r.body.text;
}

/** The person's runners: everything bills to them. */
export function moshDepsFor(user: MoshUser): MoshDeps {
  return {
    // `c0plugin …` reaches the person's installed store plugins (lib/store/runner.ts).
    exec: storePluginExec(user, (cmd, opts) => execOnNetwork(user, cmd, opts)),
    ai: (prompt) => aiForScript(user, prompt),
    // Only the person's own typed $(cmd) (see MoshDeps.ownerExec).
    ...(user.shell_node ? { ownerExec: (cmd: string) => execOnOwnNode(user, user.shell_node!, cmd) } : {}),
  };
}

/** Can this person pay for a run at all? (no CoinPay account: runs would only fail, so the model is not offered them) */
export const canRun = (user: MoshUser) => !!user.coinpay_sub;

/**
 * moshscript for one person's chat turn: their own `$(cmd)` always runs (it
 * fails with a sign-in / top-up message when they cannot pay), and the model is
 * offered code only when they have a CoinPay account to bill.
 */
export function chatMosh(user: MoshUser): { deps: MoshDeps; modelRuns: boolean } {
  return { deps: moshDepsFor(user), modelRuns: canRun(user) };
}
