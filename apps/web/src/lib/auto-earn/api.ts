// The HTTP half of /api/v1/auto-earn, with its dependencies passed in so the
// auth and tenant-isolation tests run without the site database.
//
// Two kinds of caller:
//
//   * The operator (a browser session or a full API key). The account is the
//     one the credentials name; nothing in a query string or body can pick
//     another. Only the operator sets the budget, the switches and approvals.
//   * A node, signing with its identity key. The account is the one that node
//     is linked to (`c0mpute node link`); a node linked to no account is
//     refused. A node's request names no account and no node: both come from
//     the signature.
//
// A node request is the same signed envelope as a fleet poll
// (lib/accounts/node-auth.ts): {peer_id, ts, signature, state}. `state` is the
// request itself as a JSON string; its SHA-256 is in the signed text, so the
// body cannot be changed in transit. Every payload names the call it is for
// ("call": "budget.reserve"), so a signed request for one endpoint is not
// accepted by another, and a plain fleet poll is not accepted here at all.
//
// A refusal is an answer, not an error: a reservation that does not fit comes
// back HTTP 200 {ok: false, refusal: {code, ...}}. Only a bad signature (401),
// an unlinked node (403) or a malformed request (400) are HTTP errors.

import type { BudgetAuthority, BudgetPolicy, BudgetPolicyInput, Fence, Refusal, ReserveRequest } from "./budget";
import { isWeekday } from "./calendar";
import { AUTO_EARN_FEE_BPS, formatUsd, parseUsd } from "./money";
import { toCsv, type ReceiptInput, type ReceiptStore } from "./receipts";
import type { ReportStore } from "./reports";
import { parseRoute, RouteError, type RouteStore } from "./routes";

type ApiUser = { id: string };
export type NodeEnvelope = { peer_id?: unknown; ts?: unknown; signature?: unknown; state?: unknown };

export interface AutoEarnApiDeps {
  /** The signed-in account for this request (browser session or full API key), or null. */
  currentUser: (req: Request) => Promise<ApiUser | null>;
  /** Cookie-authenticated writes must come from our own pages. */
  sameOrigin: (req: Request) => boolean;
  /** Why a node's signed envelope is not acceptable (bad signature, stale ts, payload too large), or null. */
  checkNode: (body: NodeEnvelope, maxPayloadBytes: number) => string | null;
  /** The account a node is linked to, proven with its identity key; null when it is linked to none. */
  ownerOf: (peerId: string) => Promise<{ user_id: string } | null>;
  budget: BudgetAuthority;
  routes: RouteStore;
  receipts: ReceiptStore;
  reports: ReportStore;
  /** Unix seconds. */
  now?: () => number;
  /** False when this caller should slow down. */
  rateLimit?: (key: string) => boolean;
}

/** A node report older than this is shown as stale. */
export const STALE_REPORT_SECS = 300;
export const DEFAULT_LEASE_SECS = 120;
/** Exports pay the operator's own external account directly; no authorized path collects a c0mpute fee from them, so none is booked. */
export const EXPORT_FEE_BPS = 0;
export const MAX_API_LEASE_SECS = 3600;
const MAX_CALL_BYTES = 64 * 1024;
const MAX_REPORT_BYTES = 512 * 1024;
const MAX_RECEIPTS_PER_REPORT = 200;
export const PERIODS_S: Record<string, number> = { "24h": 86_400, "7d": 7 * 86_400, "30d": 30 * 86_400 };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const err = (status: number, code: string, message: string) => json({ error: { message, type: code, code: status } }, status);
const unauthorized = () => err(401, "unauthorized", "Sign in at https://c0mpute.com/signin, or send Authorization: Bearer c0k_... from https://c0mpute.com/account.");
const nowS = (d: AutoEarnApiDeps) => (d.now ?? (() => Math.floor(Date.now() / 1000)))();
const unavailable = (what: string, e: unknown) => {
  console.error(`auto-earn ${what}`, e);
  return err(503, "unavailable", `could not ${what} right now, try again`);
};
/** What a store returned: a malformed request is a 400, any other refusal is a 200 answer. */
const answer = (r: { ok: boolean; refusal?: Refusal }) => (!r.ok && r.refusal?.code === "invalid_request" ? err(400, "bad_request", r.refusal.message) : json(r));

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = await req.json();
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ── the operator: budget ─────────────────────────────────────────────────────

/** The policy with its caps as USD strings next to the integer micro-USD. */
function policyDoc(p: BudgetPolicy | null) {
  if (!p) return null;
  const usd = (v: number | null) => (v === null ? null : formatUsd(v));
  return { ...p, usd: { daily: usd(p.daily), weekly: usd(p.weekly), monthly: usd(p.monthly), max_locked_collateral: formatUsd(p.max_locked_collateral) } };
}

/** GET /api/v1/auto-earn/budget */
export async function getBudget(req: Request, d: AutoEarnApiDeps): Promise<Response> {
  const user = await d.currentUser(req);
  if (!user) return unauthorized();
  try {
    return json({ policy: policyDoc(await d.budget.policy(user.id)), status: await d.budget.status(user.id), holds: await d.budget.openHolds(user.id) });
  } catch (e) {
    return unavailable("read your budget", e);
  }
}

/** The body of PUT budget as a policy input, or what is wrong with it. Amounts are decimal USD strings. */
export function parseBudgetBody(body: Record<string, unknown>): { input: BudgetPolicyInput; dry_run: boolean } | { error: string } {
  const cap = (name: string): number | null | { error: string } => {
    const v = body[name];
    if (v === undefined || v === null) return null;
    const m = parseUsd(v);
    return m === null ? { error: `${name}: a USD amount as a string such as "25" or "0.50" (at most 6 decimals), or null for no limit` } : m;
  };
  const out: Record<string, number | null> = {};
  for (const name of ["daily", "weekly", "monthly"]) {
    const v = cap(name);
    if (v !== null && typeof v === "object") return v;
    out[name] = v;
  }
  let collateral: number | undefined;
  if (body.max_locked_collateral !== undefined && body.max_locked_collateral !== null) {
    const m = parseUsd(body.max_locked_collateral);
    if (m === null) return { error: 'max_locked_collateral: a USD amount as a string such as "5"' };
    collateral = m;
  }
  if (typeof body.timezone !== "string") return { error: "timezone: an IANA zone name such as America/Los_Angeles" };
  if (!isWeekday(body.week_starts)) return { error: "week_starts: sunday, monday, tuesday, wednesday, thursday, friday or saturday" };
  if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") return { error: "dry_run: true or false" };
  if (body.currency !== undefined && typeof body.currency !== "string") return { error: 'currency: "USD"' };
  return {
    input: {
      timezone: body.timezone,
      week_starts: body.week_starts,
      daily: out.daily,
      weekly: out.weekly,
      monthly: out.monthly,
      max_locked_collateral: collateral,
      currency: body.currency as string | undefined,
      carry_forward: body.carry_forward === true,
      reinvest_revenue: body.reinvest_revenue === true,
    },
    dry_run: body.dry_run === true,
  };
}

/**
 * PUT /api/v1/auto-earn/budget
 * {"daily":"25","weekly":"100","monthly":"300","timezone":"America/Los_Angeles","week_starts":"monday","dry_run":true}
 */
export async function putBudget(req: Request, d: AutoEarnApiDeps): Promise<Response> {
  const user = await d.currentUser(req);
  if (!user) return unauthorized();
  if (!d.sameOrigin(req)) return err(403, "forbidden", "cross-site request refused");
  const body = await readJson(req);
  if (!body) return err(400, "bad_request", "send a JSON body");
  const parsed = parseBudgetBody(body);
  if ("error" in parsed) return err(400, "bad_request", parsed.error);
  try {
    if (parsed.dry_run) {
      const r = await d.budget.preview(user.id, parsed.input, "operator");
      if (!r.ok) return err(400, r.refusal.code, r.refusal.message);
      return json({ ok: true, dry_run: true, policy: policyDoc(r.policy), status: r.status });
    }
    const r = await d.budget.setPolicy(user.id, parsed.input, "operator");
    if (!r.ok) return err(400, r.refusal.code, r.refusal.message);
    return json({ ok: true, dry_run: false, policy: policyDoc(r.policy), status: await d.budget.status(user.id) });
  } catch (e) {
    return unavailable("save your budget", e);
  }
}

// ── the operator: routes ─────────────────────────────────────────────────────

/** GET /api/v1/auto-earn/routes */
export async function getRoutes(req: Request, d: AutoEarnApiDeps): Promise<Response> {
  const user = await d.currentUser(req);
  if (!user) return unauthorized();
  try {
    return json(await d.routes.get(user.id));
  } catch (e) {
    return unavailable("read your routes", e);
  }
}

/**
 * PUT /api/v1/auto-earn/routes
 * {"route":"vast->c0mpute","approved":true,"scope":{...}} and/or
 * {"enable_import":true,"enable_export":false,"enable_cross_market":false,"mode":"shadow"}
 * or just {"enabled":true}: the whole of Auto Earn, on or off.
 */
export async function putRoutes(req: Request, d: AutoEarnApiDeps): Promise<Response> {
  const user = await d.currentUser(req);
  if (!user) return unauthorized();
  if (!d.sameOrigin(req)) return err(403, "forbidden", "cross-site request refused");
  const body = await readJson(req);
  if (!body) return err(400, "bad_request", "send a JSON body");
  const hasEnabled = body.enabled !== undefined;
  const hasApproval = body.route !== undefined || body.approved !== undefined;
  const hasSwitch = ["enable_import", "enable_export", "enable_cross_market", "mode"].some((k) => body[k] !== undefined);
  if (!hasEnabled && !hasApproval && !hasSwitch) return err(400, "bad_request", "send {enabled: true or false}, a route approval ({route, approved}) or switches (enable_import, enable_export, enable_cross_market, mode)");
  try {
    if (hasEnabled) await d.routes.setEnabled(user.id, body.enabled, user.id);
    if (hasApproval) await d.routes.setApproval(user.id, { route: body.route, approved: body.approved, scope: body.scope }, user.id);
    if (hasSwitch) await d.routes.setSwitches(user.id, body);
    return json(await d.routes.get(user.id));
  } catch (e) {
    if (e instanceof RouteError) return err(e.status, e.code, e.message);
    return unavailable("save your routes", e);
  }
}

// ── the operator: status and earnings ────────────────────────────────────────

/** GET /api/v1/auto-earn/status: everything the dashboard shows, for the signed-in account. */
export async function getStatus(req: Request, d: AutoEarnApiDeps): Promise<Response> {
  const user = await d.currentUser(req);
  if (!user) return unauthorized();
  try {
    const now = nowS(d);
    const [policy, status, holds, routes, reports, decisions] = await Promise.all([
      d.budget.policy(user.id),
      d.budget.status(user.id),
      d.budget.openHolds(user.id),
      d.routes.get(user.id),
      d.reports.reports(user.id),
      d.reports.decisions(user.id, 50),
    ]);
    const earnings: Record<string, unknown> = {};
    for (const [name, secs] of Object.entries(PERIODS_S)) earnings[name] = await d.receipts.summary(user.id, { sinceUtc: now - secs, untilUtc: now + 1 });
    return json({
      now,
      fee_bps: AUTO_EARN_FEE_BPS,
      export_fee_bps: EXPORT_FEE_BPS,
      budget: { policy: policyDoc(policy), status, holds },
      routes,
      nodes: reports.map((r) => ({ ...r, stale: now - r.reported_at > STALE_REPORT_SECS, last_decision: decisions.find((x) => x.node === r.node) ?? null })),
      decisions,
      earnings,
      unmatched_funds: await d.receipts.unmatched(user.id, 50),
    });
  } catch (e) {
    return unavailable("read Auto Earn", e);
  }
}

/** GET /api/v1/auto-earn/earnings?period=24h|7d|30d&format=json|csv */
export async function getEarnings(req: Request, d: AutoEarnApiDeps): Promise<Response> {
  const user = await d.currentUser(req);
  if (!user) return unauthorized();
  const q = new URL(req.url).searchParams;
  const period = q.get("period") ?? "30d";
  const format = q.get("format") ?? "json";
  if (!(period in PERIODS_S)) return err(400, "bad_request", "period: 24h, 7d or 30d");
  if (format !== "json" && format !== "csv") return err(400, "bad_request", "format: json or csv");
  try {
    const now = nowS(d);
    const window = { sinceUtc: now - PERIODS_S[period], untilUtc: now + 1 };
    const receipts = await d.receipts.list(user.id, { ...window, limit: 10_000 });
    if (format === "csv") {
      return new Response(toCsv(receipts), {
        headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store", "content-disposition": `attachment; filename="auto-earn-${period}.csv"` },
      });
    }
    return json({ period, summary: await d.receipts.summary(user.id, window), receipts, unmatched_funds: await d.receipts.unmatched(user.id) });
  } catch (e) {
    return unavailable("read your earnings", e);
  }
}

// ── nodes ────────────────────────────────────────────────────────────────────

type NodeCall = { account: string; node: string; payload: Record<string, unknown> };

/** Check the envelope, find the account the node is linked to, and unwrap the payload for `call`. */
async function nodeCall(req: Request, d: AutoEarnApiDeps, call: string, maxBytes = MAX_CALL_BYTES): Promise<NodeCall | Response> {
  const body = (await readJson(req)) as NodeEnvelope | null;
  if (!body) return err(400, "bad_request", "send a JSON body: {peer_id, ts, signature, state}");
  if (typeof body.state !== "string") return err(400, "bad_request", "state: the request as a JSON string (its SHA-256 is part of the signed text)");
  const problem = d.checkNode(body, maxBytes);
  if (problem) return err(401, "unauthorized", problem);
  const node = body.peer_id as string;
  if (d.rateLimit && !d.rateLimit(`auto-earn:${node}`)) return err(429, "rate_limited", "slow down");
  let owner: { user_id: string } | null;
  try {
    owner = await d.ownerOf(node);
  } catch (e) {
    return unavailable("look up the node's account", e);
  }
  if (!owner) return err(403, "node_not_linked", "this node is not linked to an account: run `c0mpute node link` first");
  let payload: unknown;
  try {
    payload = JSON.parse(body.state);
  } catch {
    return err(400, "bad_request", "state: not JSON");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return err(400, "bad_request", "state: a JSON object");
  const p = payload as Record<string, unknown>;
  if (p.call !== call) return err(400, "wrong_call", `state.call must be "${call}" for this endpoint`);
  return { account: owner.user_id, node, payload: p };
}

/**
 * The holder a node's request speaks for: "<signer peer id>#<instance>". The
 * scope is ALWAYS the signer, so a node can never acquire or use another
 * node's lease; `instance` (default "0") tells two daemons of one node apart.
 */
function holderOf(node: string, instance: unknown): string | null {
  if (instance === undefined || instance === null) return `${node}#0`;
  return typeof instance === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(instance) ? `${node}#${instance}` : null;
}
const BAD_INSTANCE = "instance: 1 to 32 characters of A-Z a-z 0-9 _ -";
/** The fence for a reserve or release: the epoch from the payload, the holder built from the signer. */
function fenceOf(p: Record<string, unknown>, node: string): Fence | null {
  const f = (p.fence && typeof p.fence === "object" ? p.fence : {}) as Record<string, unknown>;
  const holder = holderOf(node, p.instance);
  return holder ? { holder, epoch: Number.isSafeInteger(f.epoch) ? (f.epoch as number) : -1 } : null;
}

const refuse = (code: string, message: string, details: Record<string, unknown> = {}) => json({ ok: false, refusal: { code, ...details, message } });

export type BudgetCall = "acquire" | "reserve" | "uncertain" | "confirm" | "post" | "release";

/**
 * POST /api/v1/auto-earn/budget/{acquire|reserve|uncertain|confirm|post|release}, node-signed.
 *
 *   acquire   {call:"budget.acquire", instance?, lease_secs?}
 *   reserve   {call:"budget.reserve", instance?, fence:{epoch}, request:{op_id, trade_id, route, lines:[{at_utc,amount,kind}], collateral, available_cash}}
 *   uncertain {call:"budget.uncertain", op_id}
 *   confirm   {call:"budget.confirm", op_id}
 *   post      {call:"budget.post", op_id, charge_id, amount, finality?}   or, for spend with no hold, {call, charge_id, amount, at_utc, note?}
 *   release   {call:"budget.release", instance?, op_id, evidence, fence:{epoch}}
 *
 * Amounts are integer micro-USD. The account is the node's owner and the
 * hold's `node` is the signer: neither is read from the payload.
 */
export async function postBudget(req: Request, d: AutoEarnApiDeps, action: BudgetCall): Promise<Response> {
  const c = await nodeCall(req, d, `budget.${action}`);
  if (c instanceof Response) return c;
  const { account, node, payload: p } = c;
  try {
    switch (action) {
      case "acquire": {
        const holder = holderOf(node, p.instance);
        const lease = p.lease_secs === undefined ? DEFAULT_LEASE_SECS : p.lease_secs;
        if (!holder) return err(400, "bad_request", BAD_INSTANCE);
        if (!Number.isSafeInteger(lease) || (lease as number) < 1 || (lease as number) > MAX_API_LEASE_SECS) return err(400, "bad_request", `lease_secs: whole seconds from 1 to ${MAX_API_LEASE_SECS}`);
        const r = await d.budget.acquire(account, holder, lease as number);
        return r.ok ? json({ ok: true, fence: { holder: r.holder, epoch: r.epoch }, lease_until: r.lease_until }) : answer(r);
      }
      case "reserve": {
        const raw = (p.request && typeof p.request === "object" ? p.request : null) as Record<string, unknown> | null;
        if (!raw) return err(400, "bad_request", "request: {op_id, trade_id, route, lines, collateral, available_cash}");
        // The operator's switches and approvals are checked here as well as on the node: nothing is bought on a route nobody approved.
        const route = parseRoute(raw.route);
        if (!route) return refuse("route_invalid", 'route: "<from>-><to>" with two different known venues', { route: raw.route ?? null });
        const routes = await d.routes.get(account);
        const on = route.direction === "import" ? routes.switches.enable_import : route.direction === "export" ? routes.switches.enable_export : routes.switches.enable_cross_market;
        if (!on) return refuse("direction_disabled", `${route.direction} is switched off for this account`, { direction: route.direction, route: route.route });
        if (!routes.approvals.some((a) => a.route === route.route && a.approved)) return refuse("route_not_approved", `the operator has not approved ${route.route}`, { route: route.route });
        const request = { ...raw, route: route.route, node, collateral: raw.collateral ?? 0, trade_id: raw.trade_id ?? "" } as unknown as ReserveRequest;
        const fence = fenceOf(p, node);
        if (!fence) return err(400, "bad_request", BAD_INSTANCE);
        return answer(await d.budget.reserve(account, request, fence));
      }
      case "uncertain":
        return answer(await d.budget.markUncertain(account, String(p.op_id ?? "")));
      case "confirm":
        return answer(await d.budget.markConfirmed(account, String(p.op_id ?? "")));
      case "post": {
        if (p.op_id === undefined || p.op_id === null) {
          return answer(await d.budget.postUnreserved(account, p.charge_id as string, p.amount as number, p.at_utc as number, typeof p.note === "string" ? p.note : ""));
        }
        return answer(await d.budget.post(account, String(p.op_id), p.charge_id as string, p.amount as number, (p.finality ?? null) as never));
      }
      case "release": {
        const fence = fenceOf(p, node);
        if (!fence) return err(400, "bad_request", BAD_INSTANCE);
        return answer(await d.budget.release(account, String(p.op_id ?? ""), p.evidence as never, fence));
      }
    }
  } catch (e) {
    return unavailable(`${action} against the budget`, e);
  }
}

/**
 * POST /api/v1/auto-earn/status/node {call:"status"}, node-signed: what the
 * daemon caches. The account's switches, mode, approvals, policy and budget status.
 */
export async function postNodeStatus(req: Request, d: AutoEarnApiDeps): Promise<Response> {
  const c = await nodeCall(req, d, "status");
  if (c instanceof Response) return c;
  try {
    const [policy, status, routes] = await Promise.all([d.budget.policy(c.account), d.budget.status(c.account), d.routes.get(c.account)]);
    return json({ now: nowS(d), account: c.account, node: c.node, fee_bps: AUTO_EARN_FEE_BPS, export_fee_bps: EXPORT_FEE_BPS, policy, status, routes });
  } catch (e) {
    return unavailable("read Auto Earn", e);
  }
}

/**
 * POST /api/v1/auto-earn/report, node-signed:
 * {call:"report", mode, state:{...}, decisions:[{id, at, resource, action, route, reason_code, detail}], receipts:[...], unmatched:[...]}
 * Everything in it is idempotent by id, so a report can be sent again whole.
 */
export async function postReport(req: Request, d: AutoEarnApiDeps): Promise<Response> {
  const c = await nodeCall(req, d, "report", MAX_REPORT_BYTES);
  if (c instanceof Response) return c;
  const { account, node, payload: p } = c;
  try {
    const saved = await d.reports.saveReport(account, node, { mode: p.mode as string, state: p.state, decisions: Array.isArray(p.decisions) ? p.decisions : [] });
    const receipts: { id: unknown; ok: boolean; duplicate?: boolean; status?: string; error?: { code: string; message: string } }[] = [];
    for (const raw of Array.isArray(p.receipts) ? p.receipts.slice(0, MAX_RECEIPTS_PER_REPORT) : []) {
      // The receipt is this node's, whatever the payload says.
      const r = await d.receipts.record(account, { ...(raw as ReceiptInput), node });
      receipts.push(r.ok ? { id: r.receipt.id, ok: true, duplicate: r.duplicate, status: r.receipt.status } : { id: (raw as { id?: unknown })?.id ?? null, ok: false, error: r.error });
    }
    let unmatched = 0;
    for (const raw of Array.isArray(p.unmatched) ? p.unmatched.slice(0, MAX_RECEIPTS_PER_REPORT) : []) {
      if ((await d.receipts.recordUnmatched(account, raw)).ok) unmatched++;
    }
    return json({ ok: true, decisions_saved: saved.decisions_saved, receipts, unmatched_saved: unmatched });
  } catch (e) {
    return unavailable("save the report", e);
  }
}
