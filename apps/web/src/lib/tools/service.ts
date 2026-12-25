// One tool call, end to end: resolve the tool, pick and open the linked
// account, decide how it is paid, ask the firewall about the call, run it, ask
// the firewall about the result, charge, and write the ledger/audit row.
// Every surface (POST /v1/tools/execute, the chat tool loop, the session MCP
// server, the main MCP server, the CLI through the API) goes through here.

import { publicTool, resolveTool, toolEnabled, type ToolSpec } from "./catalog";
import { scrub, stripSecrets } from "./crypto";
import { executorFor, ToolError } from "./executors";
import { blockedMessage, DEFAULT_FIREWALL_URL, firewallCheck, type FirewallOutcome } from "./firewall";
import { chargeCall, planPayment, type BalanceReader, type Charger } from "./billing";
import { needsRefresh, refreshTokens } from "./oauth";
import type { Lookup } from "./net";
import { newId, type Connection, type OAuthSecret, type ToolStore } from "./store";
import type { MoshDeps } from "../mosh/chat";
import type { NetworkDeps } from "./toolkits/network";
import { TOOLKIT_EXECUTORS } from "./toolkits";

type Env = (name: string) => string;

export type Caller = {
  /** CoinPay sub, or c0mpute:<user id>, or x402:<payer>. Never an email. */
  owner: string;
  /** The CoinPay subject billing goes to (null: free calls only). */
  subject: string | null;
  /** May this caller use linked accounts? (false for app-held OAuth keys on /v1 and for x402 callers). */
  connections: boolean;
  /** Already paid for this call (x402). */
  prepaid?: boolean;
  /** The signed-in person's c0mpute user id (tools that bill through another service need it: mosh.*). */
  user_id?: string;
};

export type ServiceDeps = {
  store: ToolStore;
  env: Env;
  charge: Charger;
  balance: BalanceReader;
  fetch?: typeof fetch;
  lookup?: Lookup;
  now?: () => number;
  freePerDay?: number;
  /** moshscript runners for a person (lib/mosh/server.ts), for the mosh.* tools. */
  mosh?: (user: { id: string; coinpay_sub: string | null }) => MoshDeps;
  /** The network toolkits' server hooks (c0mpute.*, profullstack.*). */
  network?: () => NetworkDeps;
};

export type CallInput = { tool: string; args?: Record<string, unknown>; connection_id?: string | null; via: string; session?: string; signal?: AbortSignal };

export type CallResult =
  | { ok: true; call_id: string; tool: string; result: unknown; cost_usd: number; free: boolean; free_left: number | null; connection_id: string | null; verdict: string; duration_ms: number; note?: string }
  | { ok: false; call_id: string; tool: string; status: number; code: string; error: string; cost_usd: 0; connection_id: string | null; verdict: string | null; duration_ms: number; balance_usd?: number | null; retry_after?: number };

/** Tools this caller can run now: enabled, and (for linked-account tools) a live connection of that provider. */
export function availableTools(tools: ToolSpec[], env: Env, connections: Connection[], callerMayConnect: boolean): ToolSpec[] {
  const live = new Set(connections.filter((c) => c.status !== "revoked").map((c) => c.provider));
  return tools.filter((t) => {
    if (!toolEnabled(t, env)) return false;
    if (!t.needs_connection) return true;
    if (!callerMayConnect) return false;
    if (t.name === "http.request") return live.size > 0;
    return live.has(t.provider as Connection["provider"]);
  });
}

async function pickConnection(store: ToolStore, owner: string, t: ToolSpec, id: string | null | undefined): Promise<Connection> {
  if (id) {
    const c = await store.get(owner, id);
    if (!c) throw new ToolError(`no connection ${id} on this account`, 404, "no_connection");
    if (t.name !== "http.request" && c.provider !== t.provider) throw new ToolError(`${t.name} needs a ${t.provider} connection; ${id} is ${c.provider}`, 400, "wrong_connection");
    return c;
  }
  if (t.name === "http.request") throw new ToolError("http.request needs connection_id (GET /api/v1/connections lists them)", 400, "no_connection");
  const list = (await store.list(owner)).filter((c) => c.provider === t.provider && c.status === "active");
  if (!list.length) throw new ToolError(`${t.name} needs a linked ${t.provider} account: connect one at https://c0mpute.com/account/connections or \`c0mpute connections add ${t.provider}\``, 400, "no_connection");
  // Most recently used first, then newest.
  list.sort((a, b) => String(b.last_used_at ?? b.created_at).localeCompare(String(a.last_used_at ?? a.created_at)));
  return list[0];
}

/** The usable credential for a connection; refreshes an OAuth token that is about to expire. */
async function openCredential(deps: ServiceDeps, owner: string, c: Connection): Promise<string> {
  const raw = await deps.store.secret(owner, c.id);
  if (!raw) throw new ToolError(`connection ${c.id} could not be opened; connect it again`, 401, "auth");
  if (c.auth_kind !== "oauth2") return raw;
  let tokens: OAuthSecret;
  try {
    tokens = JSON.parse(raw) as OAuthSecret;
  } catch {
    throw new ToolError(`connection ${c.id} is damaged; connect it again`, 401, "auth");
  }
  if (needsRefresh(c.meta.expires_at, (deps.now ?? Date.now)())) {
    try {
      const next = await refreshTokens(c.provider, deps.env, tokens, deps.fetch);
      await deps.store.replaceSecret(owner, c.id, JSON.stringify(next.secret), { ...c.meta, expires_at: next.expires_at });
      tokens = next.secret;
    } catch (e) {
      await deps.store.setStatus(owner, c.id, "error").catch(() => {});
      throw new ToolError(`${c.provider} sign-in expired and could not be refreshed (${e instanceof Error ? e.message : e}); connect it again`, 401, "auth");
    }
  }
  return tokens.access_token;
}

const verdictText = (o: FirewallOutcome | null) => (o ? (o.via === "off" ? "off" : o.via === "checked" ? o.verdict : `${o.verdict}(${o.via})`) : null);

/** Required arguments present; unknown ones dropped (models add stray keys). */
function validateArgs(t: ToolSpec, args: Record<string, unknown>): Record<string, unknown> {
  const schema = t.parameters as { required?: string[]; properties?: Record<string, unknown> };
  for (const r of schema.required ?? []) if (args[r] === undefined || args[r] === null || args[r] === "") throw new ToolError(`${t.name}: ${r} is required`, 400, "bad_args");
  const known = new Set(Object.keys(schema.properties ?? {}));
  return Object.fromEntries(Object.entries(args).filter(([k]) => known.has(k)));
}

export async function executeTool(deps: ServiceDeps, caller: Caller, input: CallInput): Promise<CallResult> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const callId = newId("call");
  let args: Record<string, unknown> = input.args && typeof input.args === "object" && !Array.isArray(input.args) ? input.args : {};
  const t = resolveTool(input.tool, args);
  let connectionId: string | null = null;
  let verdict: FirewallOutcome | null = null;
  let secret: string | null = null;
  let freeDay: string | null = null;

  const finish = async (r: CallResult, resultBytes = 0) => {
    await deps.store
      .record({
        id: callId,
        owner: caller.owner,
        tool: input.tool.slice(0, 80),
        connection_id: connectionId,
        via: input.via,
        status: r.ok ? "ok" : r.code,
        cost_usd: r.cost_usd,
        free: r.ok ? r.free : false,
        duration_ms: r.duration_ms,
        verdict: verdictText(verdict),
        args: stripSecrets(args),
        result_bytes: resultBytes,
        error: r.ok ? (r.note ?? null) : r.error,
      })
      .catch((e) => console.error("tools ledger write failed", e));
    return r;
  };
  const fail = (status: number, code: string, error: string, extra: { balance_usd?: number | null; retry_after?: number } = {}) =>
    finish({ ok: false, call_id: callId, tool: input.tool, status, code, error: scrub(error, [secret]), cost_usd: 0, connection_id: connectionId, verdict: verdictText(verdict), duration_ms: now() - t0, ...extra });

  try {
    if (!t) return fail(404, "unknown_tool", `unknown tool "${input.tool}" (GET https://c0mpute.com/v1/tools lists them)`);
    if (!toolEnabled(t, deps.env)) return fail(501, "coming_soon", `${t.name} is coming soon on this server`);
    args = validateArgs(t, args);
    const exec = executorFor(t.name) ?? TOOLKIT_EXECUTORS[t.name];
    if (!exec) return fail(501, "coming_soon", `${t.name} has no executor`);

    // Linked account.
    let conn: Connection | null = null;
    if (t.needs_connection) {
      if (!caller.connections) return fail(403, "connections_not_allowed", "this credential may only run instant tools (linked accounts need a full c0k_ key or the session MCP sign-in)");
      conn = await pickConnection(deps.store, caller.owner, t, (t.name === "http.request" ? (args.connection_id as string) : null) ?? input.connection_id);
      connectionId = conn.id;
      secret = await openCredential(deps, caller.owner, conn);
    }

    // Payment, decided before anything runs. A $0 tool bills itself (mosh.*: the
    // exec service charges each run), so it neither costs nor uses a free call.
    const plan = caller.prepaid
      ? ({ kind: "x402" } as const)
      : t.price_usd === 0
        ? ({ kind: "self" } as const)
        : await planPayment({ owner: caller.owner, subject: caller.subject, price: t.price_usd, free: deps.store, balance: deps.balance, now: now(), freePerDay: t.paid_only ? 0 : deps.freePerDay });
    if (plan.kind === "refused") return fail(402, "payment_required", plan.reason, { balance_usd: plan.balance_usd });
    if (plan.kind === "free") freeDay = plan.day;

    // Firewall on the call.
    const settings = await deps.store.settings(caller.owner).catch(() => null);
    const fwOn = !!settings?.firewall;
    const fwDeps = fwOn
      ? { url: deps.env("THREATCRUSH_FIREWALL_URL") || DEFAULT_FIREWALL_URL, key: (await deps.store.firewallKey(caller.owner).catch(() => null)) || deps.env("THREATCRUSH_FIREWALL_KEY") || null, fetch: deps.fetch, timeoutMs: Number(deps.env("THREATCRUSH_FIREWALL_TIMEOUT_MS")) || undefined, writeTimeoutMs: Number(deps.env("THREATCRUSH_FIREWALL_WRITE_TIMEOUT_MS")) || undefined }
      : { url: "", key: null };
    const session = input.session ?? callId;
    const fwArgs = t.name === "http.request" ? { ...args } : args;
    verdict = await firewallCheck(settings ?? { firewall: false, fail_reads: "open", fail_writes: "closed" }, { direction: "call", tool: t.name, mutating: t.mutating, payload: { args: fwArgs }, owner: caller.owner, session }, fwDeps);
    if (verdict.verdict === "block") {
      if (freeDay) await deps.store.untakeFree(caller.owner, freeDay).catch(() => {});
      return fail(403, "blocked", blockedMessage(verdict));
    }
    let runArgs = args;
    if (verdict.verdict === "redact" && verdict.redacted && typeof verdict.redacted === "object") {
      const red = verdict.redacted as { args?: unknown };
      if (red.args && typeof red.args === "object") runArgs = red.args as Record<string, unknown>;
    }

    // Run it. A pass-through tool may report a lower actual price (never above its catalog price).
    let price = t.price_usd;
    const setPrice = (usd: number) => {
      if (Number.isFinite(usd) && usd > 0) price = Math.min(t.price_usd, usd);
    };
    let result: unknown;
    try {
      result = await exec(runArgs, {
        secret: secret ?? undefined,
        provider: conn?.provider,
        meta: conn?.meta,
        env: deps.env,
        signal: input.signal,
        net: { fetch: deps.fetch, lookup: deps.lookup },
        // Only a person's full key or session (never an app-held OAuth key or an x402 payer) runs code on their balance.
        mosh: caller.user_id && caller.connections && !caller.prepaid && deps.mosh ? deps.mosh({ id: caller.user_id, coinpay_sub: caller.subject }) : undefined,
        network: deps.network?.(),
        setPrice,
        user: caller.user_id && caller.connections && !caller.prepaid ? { id: caller.user_id, coinpay_sub: caller.subject } : undefined,
      });
    } catch (e) {
      if (freeDay) await deps.store.untakeFree(caller.owner, freeDay).catch(() => {});
      if (e instanceof ToolError && e.code === "auth" && conn) await deps.store.setStatus(caller.owner, conn.id, "error").catch(() => {});
      if (e instanceof ToolError) return fail(e.status, e.code, e.message, e.retryAfter ? { retry_after: e.retryAfter } : {});
      return fail(502, "tool_error", e instanceof Error ? e.message : String(e));
    }
    if (conn) await deps.store.touch(caller.owner, conn.id).catch(() => {});

    // Firewall on the result.
    const rv = await firewallCheck(settings ?? { firewall: false, fail_reads: "open", fail_writes: "closed" }, { direction: "result", tool: t.name, mutating: t.mutating, payload: { result }, owner: caller.owner, session }, fwDeps);
    if (rv.via !== "off") verdict = rv.verdict === "allow" && verdict.verdict !== "allow" ? verdict : rv;
    if (rv.verdict === "block") {
      // It ran (a write already happened), so a paid call is still charged; a free one stays counted.
      if (plan.kind === "paid" && caller.subject) await chargeCall(deps.charge, { subject: caller.subject, callId, tool: t.name, price, owner: caller.owner });
      return fail(403, "blocked", blockedMessage(rv));
    }
    if (rv.verdict === "redact") result = (rv.redacted as { result?: unknown })?.result ?? rv.redacted;

    // Charge.
    let cost = 0;
    let note: string | undefined;
    if (plan.kind === "paid" && caller.subject) {
      const c = await chargeCall(deps.charge, { subject: caller.subject, callId, tool: t.name, price, owner: caller.owner });
      if (c.charged) cost = price;
      else note = `not charged: ${c.note}`;
    } else if (plan.kind === "x402") cost = t.price_usd;
    const text = JSON.stringify(result ?? null);
    return finish(
      {
        ok: true,
        call_id: callId,
        tool: t.name,
        result: secret ? JSON.parse(scrub(text, [secret])) : result,
        cost_usd: cost,
        free: plan.kind === "free",
        free_left: plan.kind === "free" ? plan.free_left : null,
        connection_id: connectionId,
        verdict: verdictText(verdict) ?? "off",
        duration_ms: now() - t0,
        ...(note ? { note } : {}),
      },
      text.length,
    );
  } catch (e) {
    if (freeDay) await deps.store.untakeFree(caller.owner, freeDay).catch(() => {});
    if (e instanceof ToolError) return fail(e.status, e.code, e.message);
    const status = typeof (e as { status?: unknown })?.status === "number" ? (e as { status: number }).status : 500;
    return fail(status, "error", e instanceof Error ? e.message : String(e));
  }
}

/** A result as the text a model reads: compact JSON, cut to `max` characters. */
export function resultForModel(r: CallResult, max = 8000): string {
  if (!r.ok) return JSON.stringify({ error: r.error, code: r.code, ...(r.retry_after ? { retry_after: r.retry_after } : {}) });
  const text = JSON.stringify(r.result ?? null);
  return text.length > max ? `${text.slice(0, max)}…(cut; ${text.length} chars in all)` : text;
}

export { publicTool };
