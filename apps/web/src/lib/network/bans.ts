// Network operator kicks and bans (IRC style): c0mpute.com admins drop or
// refuse a node network-wide. Nodes poll the active list
// (GET /api/v1/network/bans/active) every 30 s and close and refuse
// connections to listed peers; gateways ignore their bids.
//
// A kick is an entry that lapses after a short cooldown (60 s by default);
// a ban lasts until lifted or until its expiry. Same SQLite Cloud database
// and `Sql` interface as the other stores, so tests run on bun:sqlite.

import { randomBytes } from "node:crypto";
import type { Row, Sql } from "../chat/store";
import { looksLikePeerId } from "../accounts/peer";

export const DEFAULT_KICK_COOLDOWN_S = 60;
export const MAX_KICK_COOLDOWN_S = 3600;
export const MAX_REASON = 200;
/** The longest timed ban (a year); longer is "until unbanned". */
export const MAX_BAN_MS = 366 * 86_400_000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS network_bans (
     id          TEXT PRIMARY KEY,
     node        TEXT NOT NULL,
     peer_id     TEXT,
     kind        TEXT NOT NULL,
     reason      TEXT,
     by_user     TEXT NOT NULL,
     by_name     TEXT,
     created_at  TEXT NOT NULL,
     expires_at  TEXT,
     lifted_at   TEXT,
     lifted_by   TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_network_bans_node ON network_bans(node)`,
  `CREATE INDEX IF NOT EXISTS idx_network_bans_live ON network_bans(lifted_at, expires_at)`,
];

export type BanKind = "ban" | "kick";
export type BanState = "active" | "expired" | "lifted";

export type Ban = {
  id: string;
  node: string;
  peer_id: string | null;
  kind: BanKind;
  reason: string | null;
  by: string;
  by_user: string;
  created_at: string;
  expires_at: string | null;
  lifted_at: string | null;
  lifted_by: string | null;
  state: BanState;
};

/** What every node fetches: no operator names. */
export type PublicEntry = { node: string; peer_id: string | null; kind: BanKind; expires_s: number | null; reason: string | null };

const BOARD_ID = /^[1-9A-HJ-NP-Za-km-z]{8}$/;

/**
 * An operator's `<node>`: the 8-character id c0mpute.com/nodes shows, or a
 * full peer id. Returns the board id (last 8 characters) and the peer id
 * when given, or null.
 */
export function parseNode(raw: unknown): { node: string; peer_id: string | null } | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (BOARD_ID.test(s)) return { node: s, peer_id: null };
  if (looksLikePeerId(s)) return { node: s.slice(-8), peer_id: s };
  return null;
}

/** "30m", "12h", "7d", "2w", a number of seconds; null/""/"forever" for no expiry. */
export function parseDuration(raw: unknown): number | null | "invalid" {
  if (raw == null || raw === "" || raw === "forever" || raw === "never" || raw === "permanent") return null;
  const m = /^(\d{1,7})\s*([smhdw]?)$/i.exec(String(raw).trim());
  if (!m) return "invalid";
  const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86400, w: 7 * 86400 }[m[2].toLowerCase() as "" | "s" | "m" | "h" | "d" | "w"];
  const ms = Number(m[1]) * unit * 1000;
  if (ms <= 0 || ms > MAX_BAN_MS) return "invalid";
  return ms;
}

export function cleanReason(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, MAX_REASON) : null;
}

export class BanError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export function stateOf(r: { expires_at: string | null; lifted_at: string | null }, now = Date.now()): BanState {
  if (r.lifted_at) return "lifted";
  if (r.expires_at && Date.parse(r.expires_at) <= now) return "expired";
  return "active";
}

export function createBanStore(sql: Sql, clock: () => number = Date.now) {
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  const iso = (ms: number) => new Date(ms).toISOString();

  const toBan = (r: Row): Ban => {
    const b = {
      id: String(r.id),
      node: String(r.node),
      peer_id: (r.peer_id as string) ?? null,
      kind: (r.kind === "kick" ? "kick" : "ban") as BanKind,
      reason: (r.reason as string) ?? null,
      by: String(r.by_name ?? r.by_user),
      by_user: String(r.by_user),
      created_at: String(r.created_at),
      expires_at: (r.expires_at as string) ?? null,
      lifted_at: (r.lifted_at as string) ?? null,
      lifted_by: (r.lifted_by as string) ?? null,
    };
    return { ...b, state: stateOf(b, clock()) };
  };

  async function add(o: { node: unknown; kind: BanKind; reason?: unknown; expiresInMs: number | null; by: { id: string; name: string | null } }): Promise<Ban> {
    await init();
    const target = parseNode(o.node);
    if (!target) throw new BanError("node: the 8-character id from c0mpute.com/nodes, or a full peer id (12D3KooW...)");
    const now = clock();
    const row = {
      id: `nb_${randomBytes(9).toString("base64url")}`,
      node: target.node,
      peer_id: target.peer_id,
      kind: o.kind,
      reason: cleanReason(o.reason),
      by_user: o.by.id,
      by_name: o.by.name,
      created_at: iso(now),
      expires_at: o.expiresInMs == null ? null : iso(now + o.expiresInMs),
    };
    // A new ban replaces any live one for the same node (one line per node in /bans).
    if (o.kind === "ban") {
      await sql.run(`UPDATE network_bans SET lifted_at = ?, lifted_by = ? WHERE node = ? AND kind = 'ban' AND lifted_at IS NULL`, [row.created_at, o.by.id, row.node]);
    }
    await sql.run(
      `INSERT INTO network_bans (id, node, peer_id, kind, reason, by_user, by_name, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.node, row.peer_id, row.kind, row.reason, row.by_user, row.by_name, row.created_at, row.expires_at],
    );
    return toBan({ ...row, lifted_at: null, lifted_by: null });
  }

  /** Live entries (or every entry, newest first, with `all`). */
  async function list(opts: { all?: boolean; limit?: number } = {}): Promise<Ban[]> {
    await init();
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
    const rows = opts.all
      ? await sql.all(`SELECT * FROM network_bans ORDER BY created_at DESC LIMIT ?`, [limit])
      : await sql.all(`SELECT * FROM network_bans WHERE lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT ?`, [iso(clock()), limit]);
    return rows.map(toBan);
  }

  return {
    /** Ban `node` for `expiresInMs` (null: until unbanned). */
    ban: (node: unknown, reason: unknown, expiresInMs: number | null, by: { id: string; name: string | null }) => add({ node, kind: "ban", reason, expiresInMs, by }),

    /** Kick `node`: refused for `cooldownS` seconds, then free to reconnect. */
    kick: async (node: unknown, reason: unknown, cooldownS: number, by: { id: string; name: string | null }) => {
      if (!Number.isFinite(cooldownS) || cooldownS < 1 || cooldownS > MAX_KICK_COOLDOWN_S) {
        throw new BanError(`cooldown_s: 1-${MAX_KICK_COOLDOWN_S}`);
      }
      return add({ node, kind: "kick", reason, expiresInMs: Math.round(cooldownS) * 1000, by });
    },

    /** Lift every live ban and kick on `node`. Returns how many. */
    async unban(node: unknown, by: string): Promise<{ node: string; lifted: number }> {
      await init();
      const target = parseNode(node);
      if (!target) throw new BanError("node: the 8-character id from c0mpute.com/nodes, or a full peer id");
      const nowIso = iso(clock());
      const live = await sql.all(`SELECT id FROM network_bans WHERE node = ? AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`, [target.node, nowIso]);
      if (live.length) {
        await sql.run(`UPDATE network_bans SET lifted_at = ?, lifted_by = ? WHERE node = ? AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`, [nowIso, by, target.node, nowIso]);
      }
      return { node: target.node, lifted: live.length };
    },

    list,

    /** The list every node enforces. */
    async active(): Promise<PublicEntry[]> {
      const live = await list();
      return live.map((b) => ({
        node: b.node,
        peer_id: b.peer_id,
        kind: b.kind,
        expires_s: b.expires_at ? Math.floor(Date.parse(b.expires_at) / 1000) : null,
        reason: b.kind === "ban" ? b.reason : null,
      }));
    },
  };
}

export type BanStore = ReturnType<typeof createBanStore>;
