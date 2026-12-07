// Server wiring for network operator kicks and bans: the store, who counts as
// a network operator, and the actions every surface (API, MCP, CLI, TUI)
// runs, each written to the operator's audit log (fleet_audit).
import "server-only";
import { balanceFor, cloudSql, env } from "../chat/server";
import { accountStore } from "../accounts/server";
import { BanError, createBanStore, DEFAULT_KICK_COOLDOWN_S, parseDuration, type BanStore } from "./bans";

let _bans: BanStore | null = null;
export const banStore = () => (_bans ??= createBanStore(cloudSql));

export type Operator = { id: string; name: string | null; did?: string | null; coinpay_sub?: string | null };

/**
 * Network operators: the c0mpute.com admin accounts (CoinPay subject in
 * C0MPUTE_ADMIN_SUBS, or an account Infernet marks admin), the same check
 * the gallery, doofbox and rentals use.
 */
export async function isNetworkOperator(user: { coinpay_sub?: string | null } | null): Promise<boolean> {
  const sub = user?.coinpay_sub;
  if (!sub) return false;
  if (env("C0MPUTE_ADMIN_SUBS").split(",").map((s) => s.trim()).filter(Boolean).includes(sub)) return true;
  const b = (await balanceFor(sub).catch(() => null)) as { admin?: unknown } | null;
  return b?.admin === true;
}

const who = (u: Operator) => ({ id: u.id, name: u.name ?? u.did ?? null });

async function audit(u: Operator, actor: string, node: string | null, action: string, args: unknown, outcome: string) {
  await accountStore()
    .audit(u.id, { node, action, args, actor, outcome })
    .catch((e) => console.error("network bans: audit write failed", e));
}

export type OpResult = { ok: true; [k: string]: unknown } | { ok: false; error: string; status: number };

const fail = (e: unknown): OpResult =>
  e instanceof BanError ? { ok: false, error: e.message, status: e.status } : { ok: false, error: e instanceof Error ? e.message : String(e), status: 500 };

export async function opKick(u: Operator, actor: string, body: { node?: unknown; reason?: unknown; cooldown_s?: unknown }): Promise<OpResult> {
  const cooldown = body.cooldown_s == null || body.cooldown_s === "" ? DEFAULT_KICK_COOLDOWN_S : Number(body.cooldown_s);
  try {
    const ban = await banStore().kick(body.node, body.reason, cooldown, who(u));
    await audit(u, actor, ban.node, "network.kick", { reason: ban.reason, cooldown_s: cooldown, peer_id: ban.peer_id }, "ok");
    invalidateActive();
    return { ok: true, ban, cooldown_s: cooldown };
  } catch (e) {
    await audit(u, actor, typeof body.node === "string" ? body.node.slice(-8) : null, "network.kick", { node: body.node }, `error: ${e instanceof Error ? e.message : e}`);
    return fail(e);
  }
}

export async function opBan(u: Operator, actor: string, body: { node?: unknown; reason?: unknown; duration?: unknown }): Promise<OpResult> {
  const ms = parseDuration(body.duration);
  if (ms === "invalid") return { ok: false, error: "duration: 30m, 12h, 7d, 2w (at most a year), or leave it out for until unbanned", status: 400 };
  try {
    const ban = await banStore().ban(body.node, body.reason, ms, who(u));
    await audit(u, actor, ban.node, "network.ban", { reason: ban.reason, expires_at: ban.expires_at, peer_id: ban.peer_id }, "ok");
    invalidateActive();
    return { ok: true, ban };
  } catch (e) {
    await audit(u, actor, typeof body.node === "string" ? body.node.slice(-8) : null, "network.ban", { node: body.node }, `error: ${e instanceof Error ? e.message : e}`);
    return fail(e);
  }
}

export async function opUnban(u: Operator, actor: string, body: { node?: unknown }): Promise<OpResult> {
  try {
    const r = await banStore().unban(body.node, u.id);
    await audit(u, actor, r.node, "network.unban", {}, r.lifted ? "ok" : "nothing to lift");
    invalidateActive();
    return { ok: true, ...r };
  } catch (e) {
    return fail(e);
  }
}

export async function opBans(all: boolean): Promise<OpResult> {
  try {
    return { ok: true, bans: await banStore().list({ all }) };
  } catch (e) {
    return fail(e);
  }
}

// The live list, cached briefly: every node on the network polls it.
let _active: { at: number; entries: Awaited<ReturnType<BanStore["active"]>> } | null = null;
export async function activeEntries(maxAgeMs = 5_000) {
  if (_active && Date.now() - _active.at < maxAgeMs) return _active.entries;
  const entries = await banStore().active();
  _active = { at: Date.now(), entries };
  return entries;
}
/** Drop the cache after a change so the next poll sees it. */
export function invalidateActive() {
  _active = null;
}

/** Which surface an operator used, for the audit log. */
export function actorOf(req: Request, user: { token_kind: string }): string {
  if (user.token_kind === "session") return "web";
  const ua = req.headers.get("user-agent") ?? "";
  if (ua.startsWith("c0mpute-tui")) return "tui";
  if (ua.startsWith("c0mpute-cli")) return "cli";
  return "api";
}

/** Board ids banned right now (for c0mpute.com/nodes). Never throws. */
export async function bannedBoardIds(): Promise<Set<string>> {
  try {
    return new Set((await activeEntries(30_000)).filter((e) => e.kind === "ban").map((e) => e.node));
  } catch {
    return new Set();
  }
}
