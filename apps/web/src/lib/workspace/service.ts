// Workspaces, the server half: queue an owner's request for one of their
// nodes as a signed fleet command (`workspace.<op>`), hand it to that node's
// long poll, keep the output the node streams back (signed with its identity
// key over each payload's SHA-256), and show runs, the audit trail and
// `/connect list`.
//
// Who may: only the account the node is verified to (`c0mpute node link`);
// fleet roles beyond the owner do not exist yet. Where it runs: inside the
// owner's devvm/Kata VM on the node, never its host: the node refuses without
// one (node/crates/c0mpute-core/src/workspace.rs). docs/workspaces.md.

import { randomBytes } from "node:crypto";
import type { Sql } from "../chat/store";
import { nodeKey } from "../earnings/store";
import type { FleetNode, FleetService } from "../accounts/fleet";
import { sha256Hex } from "../accounts/fleet";
import { looksLikePeerId, verifyPeerSignature } from "../accounts/peer";
import { SKEW_S } from "../accounts/node-auth";
import type { AccountStore } from "../accounts/store";
import { dottedPrefix } from "../chat/shell-connect";
import { MAX_OUTPUT_BYTES, MAX_PENDING_PER_NODE, opSummary, RUN_FINAL, WS_PREFIX, WS_TTL_MS, type Chunk, type OpName, type RunView, type WsOp } from "./shared";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS workspace_output (
     id      INTEGER PRIMARY KEY AUTOINCREMENT,
     cmd_id  TEXT NOT NULL,
     seq     INTEGER NOT NULL,
     stream  TEXT NOT NULL,
     data    TEXT NOT NULL,
     at      TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_workspace_output_cmd ON workspace_output(cmd_id, id)`,
  `CREATE TABLE IF NOT EXISTS workspace_nodes (
     peer_id   TEXT PRIMARY KEY,
     node      TEXT NOT NULL,
     user_id   TEXT NOT NULL,
     state     TEXT NOT NULL,
     polled_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_workspace_nodes_user ON workspace_nodes(user_id)`,
];

/** Longest a node's poll is held waiting for a request. */
export const HOLD_MS = 20_000;
/** A node that polled this recently is listening for workspace requests. */
export const LISTENING_MS = 90_000;
/** Largest output payload one node post may carry. */
export const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

/** What the node signs to send output (workspace_agent.rs `output_message`). */
export function outputMessage(o: { site: string; peerId: string; ts: number; id: string; payload: string }): string {
  return `c0mpute node workspace v1\nsite: ${o.site}\nnode: ${o.peerId}\nts: ${o.ts}\nid: ${o.id}\npayload: ${sha256Hex(o.payload)}`;
}

/** Why a node's output post is refused, or null (signature, clock, size). */
export function checkOutputRequest(site: string, body: { peer_id?: unknown; ts?: unknown; id?: unknown; payload?: unknown; signature?: unknown }, nowS = Math.floor(Date.now() / 1000)): string | null {
  if (!looksLikePeerId(body.peer_id)) return "peer_id is required";
  const ts = Number(body.ts);
  if (!Number.isInteger(ts) || Math.abs(nowS - ts) > SKEW_S) return "ts: unix seconds within 5 minutes of now (check the node's clock)";
  if (typeof body.id !== "string" || !body.id) return "id is required";
  if (typeof body.payload !== "string" || body.payload.length > MAX_PAYLOAD_BYTES) return "payload: a JSON string under 2 MiB";
  if (typeof body.signature !== "string") return "signature is required";
  const msg = outputMessage({ site, peerId: body.peer_id, ts, id: body.id, payload: body.payload });
  return verifyPeerSignature(body.peer_id, msg, body.signature) ? null : "signature does not match the node's identity key";
}

/** What a node reports on its workspace poll (workspace_agent.rs `poll_state`), cleaned. */
export type WsNodeState = {
  version: string | null;
  workspace: { enabled: boolean; ready: boolean; backend: string | null; reason: string };
  running: number;
  apps: { app: string; state: string; status: string }[];
};

export function cleanWsState(raw: unknown): WsNodeState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, any>;
  const w = (r.workspace ?? {}) as Record<string, unknown>;
  const str = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : "");
  return {
    version: typeof r.version === "string" ? r.version.slice(0, 32) : null,
    workspace: { enabled: w.enabled === true, ready: w.ready === true, backend: typeof w.backend === "string" ? w.backend.slice(0, 64) : null, reason: str(w.reason, 600) },
    running: Number.isFinite(Number(r.running)) ? Math.max(0, Math.min(64, Number(r.running))) : 0,
    apps: Array.isArray(r.apps)
      ? r.apps
          .filter((a: unknown) => a && typeof a === "object" && typeof (a as Record<string, unknown>).app === "string")
          .slice(0, 50)
          .map((a: Record<string, unknown>) => ({ app: str(a.app, 80), state: str(a.state, 32), status: str(a.status, 80) }))
      : [],
  };
}

/**
 * Pick one of the account's nodes by what a person types: the 8-char id, the
 * peer id, its label, its public name, or the first part of either
 * (`seed` for seed.vienna...). Ambiguous or unknown: why.
 */
export function resolveNode(nodes: FleetNode[], q: string): FleetNode | string {
  const k = q.trim().toLowerCase();
  if (!k) return "say which node (try /connect list)";
  const exact = nodes.filter((n) => {
    const names = [n.node, n.peer_id, n.label, n.node_state?.name, n.node_state?.hostname].filter(Boolean).map((s) => String(s).toLowerCase());
    return names.includes(k) || (k.length >= 8 && !!n.peer_id && n.peer_id.toLowerCase().endsWith(k));
  });
  const pick = (list: FleetNode[]) => (list.length === 1 ? list[0] : list.length > 1 ? `"${q}" matches ${list.length} nodes (${list.map((n) => n.node).join(", ")}): use the node id` : null);
  const e = pick(exact);
  if (e) return e;
  // Leading dotted parts: `seed` and `seed.vienna` both name seed.vienna.profullstack.com.
  const prefix = nodes.filter((n) => [n.label, n.node_state?.name, n.node_state?.hostname].filter(Boolean).some((s) => dottedPrefix(String(s), k)));
  return pick(prefix) ?? `not one of your nodes: ${q} (try /connect list)`;
}

type Waiter = () => void;
const waiters = new Map<string, Set<Waiter>>();
/** Wake a node's held poll (a request was queued for it in this process). */
export function wake(peerId: string) {
  for (const w of waiters.get(peerId) ?? []) w();
}

const parse = <T>(s: unknown, d: T): T => {
  try {
    return s == null ? d : (JSON.parse(String(s)) as T);
  } catch {
    return d;
  }
};

export function createWorkspaceService(deps: { sql: Sql; accounts: AccountStore; fleet: FleetService; now?: () => number; holdMs?: number; tickMs?: number }) {
  const { sql, accounts, fleet } = deps;
  const clock = deps.now ?? Date.now;
  const iso = (ms = clock()) => new Date(ms).toISOString();
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      await fleet.init();
      for (const q of SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  const toView = (r: Record<string, unknown>): RunView => {
    const args = parse<WsOp | null>(r.args, null);
    const result = parse<RunView["result"] | null>(r.result, null);
    const status = String(r.status) as RunView["status"];
    return {
      id: String(r.id),
      node: String(r.node),
      op: String(r.action).slice(WS_PREFIX.length) as OpName,
      what: args ? opSummary(args) : "",
      status,
      created_at: String(r.created_at),
      done_at: (r.done_at as string) ?? null,
      result,
      error: result?.error ?? (status === "expired" ? "the node did not pick it up within 2 minutes: is it online and on v0.3.160 or later? (/connect list)" : null),
    };
  };

  return {
    init,

    /**
     * Queue one request for one of the account's nodes. The caller checked the
     * account owns `n` (resolveNode over its fleet) and the rate limit.
     */
    async start(userId: string, n: FleetNode, op: WsOp, actor: string): Promise<{ id: string } | { error: string; code: number }> {
      await init();
      if (!n.verified || !n.peer_id) return { error: `${n.node} is not verified to your account: run \`c0mpute node link\` on it`, code: 409 };
      const owner = await accounts.verifiedOwner(n.node);
      if (!owner || owner.user_id !== userId || owner.peer_id !== n.peer_id) return { error: "not your node", code: 403 };
      const busy = await sql.all(`SELECT COUNT(*) AS n FROM fleet_commands WHERE peer_id = ? AND action LIKE 'workspace.%' AND status IN ('queued', 'delivered') AND expires_at > ?`, [n.peer_id, iso()]);
      if (Number(busy[0]?.n ?? 0) >= MAX_PENDING_PER_NODE) return { error: `${MAX_PENDING_PER_NODE} requests are already waiting on ${n.node}: wait for them`, code: 429 };
      const id = "fc_" + randomBytes(12).toString("hex");
      // Delivered requests stay "delivered" while they run; the TTL only bounds the pick-up.
      await sql.run(
        `INSERT INTO fleet_commands (id, user_id, node, peer_id, action, args, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        [id, userId, n.node, n.peer_id, WS_PREFIX + op.op, JSON.stringify(op), iso(), iso(clock() + WS_TTL_MS)],
      );
      await accounts.audit(userId, { node: n.node, action: WS_PREFIX + op.op, args: { id, what: opSummary(op) }, actor, outcome: "queued" });
      wake(n.peer_id);
      return { id };
    },

    /**
     * A node's poll (the caller checked its signature): keep its state, then
     * hand it its queued requests, holding up to HOLD_MS for one to arrive.
     */
    async poll(peerId: string, state: WsNodeState | null, hold: boolean): Promise<{ account_id: string | null; commands: unknown[] }> {
      await init();
      const k = nodeKey(peerId);
      const owner = await accounts.verifiedOwner(k?.node ?? "");
      if (!owner || owner.peer_id !== peerId) return { account_id: null, commands: [] };
      if (state)
        await sql.run(
          `INSERT INTO workspace_nodes (peer_id, node, user_id, state, polled_at) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(peer_id) DO UPDATE SET node = excluded.node, user_id = excluded.user_id, state = excluded.state, polled_at = excluded.polled_at`,
          [peerId, k!.node, owner.user_id, JSON.stringify(state), iso()],
        );
      const until = clock() + (hold ? (deps.holdMs ?? HOLD_MS) : 0);
      for (;;) {
        const r = await fleet.forNode(peerId, { workspace: true });
        if (r.commands.length || clock() >= until) return r;
        // Woken at once by a request queued in this process; a slow tick covers other processes.
        await new Promise<void>((res) => {
          const set = waiters.get(peerId) ?? new Set<Waiter>();
          const done = () => {
            clearTimeout(t);
            set.delete(done);
            if (!set.size) waiters.delete(peerId);
            res();
          };
          const t = setTimeout(done, Math.min(deps.tickMs ?? 3000, Math.max(0, until - clock())));
          set.add(done);
          waiters.set(peerId, set);
        });
      }
    },

    /** Output (and, last, the outcome) a node sends for one of its requests. The caller checked the signature. */
    async output(peerId: string, id: string, payload: string): Promise<{ ok: true } | { error: string; code: number }> {
      await init();
      const r = (await sql.all(`SELECT * FROM fleet_commands WHERE id = ?`, [id]))[0];
      if (!r || r.peer_id !== peerId || !String(r.action).startsWith(WS_PREFIX)) return { error: "no such request for this node", code: 404 };
      const p = parse<{ seq?: unknown; chunks?: unknown; done?: unknown } | null>(payload, null);
      if (!p || typeof p !== "object") return { error: "payload is not JSON", code: 400 };
      const seq = Number.isInteger(Number(p.seq)) ? Number(p.seq) : 0;
      if (RUN_FINAL.has(String(r.status))) return { ok: true };
      const chunks = Array.isArray(p.chunks) ? p.chunks : [];
      if (chunks.length) {
        const have = Number((await sql.all(`SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM workspace_output WHERE cmd_id = ?`, [id]))[0]?.n ?? 0);
        let room = MAX_OUTPUT_BYTES + 4096 - have;
        for (const c of chunks.slice(0, 64) as Record<string, unknown>[]) {
          if (room <= 0) break;
          const d = typeof c?.d === "string" ? c.d.slice(0, room) : "";
          if (!d) continue;
          room -= d.length;
          await sql.run(`INSERT INTO workspace_output (cmd_id, seq, stream, data, at) VALUES (?, ?, ?, ?, ?)`, [id, seq, c.s === "e" ? "e" : "o", d, iso()]);
        }
      }
      if (r.status === "queued") await sql.run(`UPDATE fleet_commands SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'queued'`, [iso(), id]);
      if (p.done && typeof p.done === "object") {
        const d = p.done as Record<string, unknown>;
        const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
        const result = {
          code: d.code == null || !Number.isFinite(Number(d.code)) ? null : Number(d.code),
          timed_out: d.timed_out === true,
          duration_ms: num(d.duration_ms),
          stdout_bytes: num(d.stdout_bytes),
          stderr_bytes: num(d.stderr_bytes),
          truncated: d.truncated === true,
          error: typeof d.error === "string" ? d.error.slice(0, 1000) : null,
          backend: typeof d.backend === "string" ? d.backend.slice(0, 64) : null,
          guest: typeof d.guest === "string" ? d.guest.slice(0, 64) : null,
        };
        const ok = !result.error;
        await sql.run(`UPDATE fleet_commands SET status = ?, done_at = ?, result = ? WHERE id = ?`, [ok ? "done" : "failed", iso(), JSON.stringify(result), id]);
        const bytes = result.stdout_bytes + result.stderr_bytes;
        const outcome = ok
          ? `exit ${result.code ?? "?"}${result.timed_out ? " (timed out)" : ""} · ${bytes} bytes out · ${result.duration_ms} ms · ${result.backend ?? "vm"}${result.guest ? ` @ ${result.guest}` : ""}`
          : `refused: ${result.error}`;
        await accounts.audit(String(r.user_id), { node: String(r.node), action: `${r.action}:result`, args: { id }, actor: "node", outcome: outcome.slice(0, 400) });
      }
      return { ok: true };
    },

    /** One run with its output after `after` (the last chunk seq the caller has). Owner only. */
    async view(userId: string, id: string, after = 0): Promise<{ run: RunView; chunks: Chunk[] } | null> {
      await init();
      let r = (await sql.all(`SELECT * FROM fleet_commands WHERE id = ? AND user_id = ? AND action LIKE 'workspace.%'`, [id, userId]))[0];
      if (!r) return null;
      if (r.status === "queued" && String(r.expires_at) < iso()) {
        await sql.run(`UPDATE fleet_commands SET status = 'expired' WHERE id = ? AND status = 'queued'`, [id]);
        r = { ...r, status: "expired" };
      }
      // A run that was picked up but never finished (the node went away) ends after its longest timeout.
      if (r.status === "delivered" && Date.parse(String(r.delivered_at ?? r.created_at)) < clock() - (15 * 60_000)) {
        const result = JSON.stringify({ code: null, timed_out: true, duration_ms: 0, stdout_bytes: 0, stderr_bytes: 0, truncated: false, error: "the node stopped answering for this request", backend: null, guest: null });
        await sql.run(`UPDATE fleet_commands SET status = 'failed', done_at = ?, result = ? WHERE id = ? AND status = 'delivered'`, [iso(), result, id]);
        r = { ...r, status: "failed", result };
      }
      const rows = await sql.all(`SELECT id, stream, data FROM workspace_output WHERE cmd_id = ? AND id > ? ORDER BY id LIMIT 500`, [id, Math.max(0, Math.floor(after))]);
      return { run: toView(r), chunks: rows.map((c) => ({ seq: Number(c.id), s: c.stream === "e" ? "e" : "o", d: String(c.data) })) };
    },

    /** The account's recent workspace runs. */
    async runs(userId: string, limit = 50): Promise<RunView[]> {
      await init();
      const rows = await sql.all(`SELECT * FROM fleet_commands WHERE user_id = ? AND action LIKE 'workspace.%' ORDER BY created_at DESC LIMIT ?`, [userId, Math.min(Math.max(limit, 1), 200)]);
      return rows.map(toView);
    },

    /** What each of the account's nodes last said on its workspace poll. */
    async nodeStates(userId: string): Promise<Map<string, { state: WsNodeState; polled_at: string }>> {
      await init();
      const out = new Map<string, { state: WsNodeState; polled_at: string }>();
      for (const r of await sql.all(`SELECT node, state, polled_at FROM workspace_nodes WHERE user_id = ?`, [userId])) {
        const st = cleanWsState(parse(r.state, null));
        if (st) out.set(String(r.node), { state: st, polled_at: String(r.polled_at) });
      }
      return out;
    },

    /** The account's workspace audit entries (requests and their outcomes). */
    async audit(userId: string, node: string | null, limit = 100) {
      const log = await accounts.auditLog(userId, 500);
      return log.filter((e) => e.action.startsWith(WS_PREFIX) && (!node || e.node === node)).slice(0, limit);
    },
  };
}

export type WorkspaceService = ReturnType<typeof createWorkspaceService>;

// ── /connect list ────────────────────────────────────────────────────────────

export type ConnectSite = { name: string; status: string; url: string | null; node: string | null };
export type ConnectList = {
  nodes: {
    node: string;
    label: string | null;
    online: boolean;
    last_seen_s: number | null;
    last_active_at: string;
    version: string | null;
    workspace: { listening: boolean; ready: boolean; backend: string | null; reason: string | null; polled_at: string | null };
    apps: { app: string; state: string; status: string }[];
  }[];
  sites: ConnectSite[];
  claims: { kind: string; value: string; label: string | null }[];
  text: string;
};

const ago = (s: number) => (s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`);

export function buildConnectList(o: {
  nodes: FleetNode[];
  states: Map<string, { state: WsNodeState; polled_at: string }>;
  sites: ConnectSite[];
  claims: { kind: string; value: string; label: string | null }[];
  now?: number;
}): ConnectList {
  const now = o.now ?? Date.now();
  const nodes = o.nodes
    .filter((n) => !n.archived)
    .map((n) => {
      const st = o.states.get(n.node);
      const listening = !!st && now - Date.parse(st.polled_at) < LISTENING_MS;
      return {
        node: n.node,
        label: n.label ?? n.node_state?.name ?? null,
        online: n.online,
        last_seen_s: n.last_seen_s,
        last_active_at: n.last_active_at,
        version: st?.state.version ?? n.version,
        workspace: {
          listening,
          ready: !!st?.state.workspace.ready,
          backend: st?.state.workspace.backend ?? null,
          reason: st ? st.state.workspace.reason || null : null,
          polled_at: st?.polled_at ?? null,
        },
        apps: st?.state.apps ?? [],
      };
    });
  const lines: string[] = [];
  lines.push(`nodes (${nodes.length}, ${nodes.filter((n) => n.online).length} online):`);
  if (!nodes.length) lines.push("  none yet: on a machine run `c0mpute login` then `c0mpute node link`");
  for (const n of nodes) {
    const seen = n.online ? "online" : `offline, last seen ${ago((now - Date.parse(n.last_active_at)) / 1000)}`;
    const ws = n.workspace.ready
      ? `workspace: ${n.workspace.backend}${n.workspace.listening ? "" : " (not polling right now)"}`
      : n.workspace.polled_at
        ? `workspace: unavailable (${(n.workspace.reason ?? "").split(":")[0] || "no VM isolation"})`
        : "workspace: needs c0mpute v0.3.160+";
    lines.push(`  ${n.node}  ${(n.label ?? "").padEnd(28).slice(0, 28)}  ${seen.padEnd(28)}  v${n.version ?? "?"}  ${ws}`);
    for (const a of n.apps) lines.push(`      app ${a.app}  ${a.state}${a.status ? ` (${a.status})` : ""}`);
  }
  lines.push("");
  lines.push(`hosting sites (${o.sites.length + o.claims.length}):`);
  if (!o.sites.length && !o.claims.length) lines.push("  none yet: /push hosting <name> publishes this chat's files");
  for (const s of o.sites) lines.push(`  ${s.name.padEnd(24)}  ${s.status.padEnd(10)}  ${s.url ?? ""}${s.node ? `  via ${s.node}` : ""}`);
  for (const c of o.claims) lines.push(`  ${(c.label ?? c.value).padEnd(24).slice(0, 40)}  ${c.kind}`);
  lines.push("");
  lines.push("/files <node> ls|cat|put|rm|mv|mkdir  ·  /run <node> <command>  (in your workspace VM on that node, never its host)");
  return { nodes, sites: o.sites, claims: o.claims, text: lines.join("\n") + "\n" };
}
