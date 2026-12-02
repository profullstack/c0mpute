// Server wiring for moshscript in chat: `$(cmd)` / net.exec on the network
// exec service (DIP 0040, billed to the person, kind exec.run) and ai() on
// the /api/v1/ai/text path (network first, billed fallback).

import { randomBytes } from "node:crypto";
import { aiTextDeps } from "../ai/server";
import { aiText } from "../ai/text";
import { ExecError } from "../exec/service";
import { execService } from "../exec/server";
import type { MoshDeps } from "./chat";
import { DEFAULT_EXEC_MAX_USD, type ExecOutcome } from "./sandbox";
import { storePluginExec } from "../store/server";

export type MoshUser = {
  id: string;
  coinpay_sub: string | null;
  /** `/connect shell <node>`: the node (id or name, as /run takes it) whose workspace VM runs their own `$(cmd)`. */
  shell_node?: string | null;
};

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
 * One of the person's own commands in their workspace VM on their own node
 * (`/connect shell`): the same request as `/run <node> <cmd>` (lib/workspace),
 * so the node is resolved against the account's own nodes and a node without
 * VM isolation refuses it. Never on the node's host. Waits for the output.
 */
export async function execInWorkspace(user: MoshUser, node: string, cmd: string): Promise<ExecOutcome> {
  const { startRun, workspaceService } = await import("../workspace/server");
  const started = await startRun(user.id, { node, op: "exec", cmd, timeout_secs: 60 }, "chat $(cmd)");
  const body = started.body as { run?: { id?: string }; node?: { node?: string; label?: string | null }; error?: { message?: string } };
  if (started.status !== 202 || !body.run?.id) throw new Error(body.error?.message ?? `could not start it on ${node} (HTTP ${started.status})`);
  const id = body.run.id;
  const name = body.node?.label ?? body.node?.node ?? node;
  let after = 0;
  let stdout = "";
  let stderr = "";
  const until = Date.now() + 120_000;
  for (;;) {
    const v = await workspaceService().view(user.id, id, after);
    if (!v) throw new Error(`lost the request on ${name}`);
    for (const c of v.chunks) {
      after = Math.max(after, c.seq);
      if (c.s === "e") stderr += c.d;
      else stdout += c.d;
    }
    const st = v.run.status;
    if (st === "done" || st === "failed" || st === "expired" || st === "cancelled") {
      const r = v.run.result;
      if (st !== "done" && !(r && r.code !== null)) throw new Error(r?.error ?? `the request ended ${st} on ${name} (is it online with a workspace? /connect list)`);
      return {
        ok: r?.code === 0,
        code: r?.code ?? null,
        stdout,
        stderr,
        cost_usd: 0,
        duration_ms: r?.duration_ms ?? null,
        host: null,
        image: r?.backend ?? "vm",
        timed_out: r?.timed_out === true,
        owner: `${name} (workspace VM)`,
      };
    }
    if (Date.now() > until) throw new Error(`${name} has not answered (is it online with a workspace? /connect list)`);
    await new Promise((res) => setTimeout(res, 400));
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
    // Only the person's own typed $(cmd) (see MoshDeps.ownerExec): their workspace VM.
    ...(user.shell_node ? { ownerExec: (cmd: string) => execInWorkspace(user, user.shell_node!, cmd) } : {}),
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
