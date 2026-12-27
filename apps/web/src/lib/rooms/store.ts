// Group chat rooms: one conversation shared by several people on a team and
// several AI models, each a named participant ("ChatGPT", "Claude").
//
// A room belongs to a team (grid_orgs). Its people are rows in
// chat_room_members; its models are a short list on the room itself. Messages
// are one row each, sealed at rest like account conversations (AES-256-GCM,
// bound to their row), with a per-room `rev` that every insert and edit
// raises, so a browser asks only for what changed since the last rev it saw.
//
// seq and rev are both computed inside the INSERT/UPDATE statement itself:
// two writers can never hand out a rev lower than one a reader already saw.

import { randomBytes } from "node:crypto";
import { seal, unseal } from "../chat/plugin-store";
import type { Row, Sql } from "../chat/store";
import { DEFAULT_AGENT_IDS, agentById, type RoomAgent } from "./agents";

export const ROOM_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS chat_rooms (
     id         TEXT PRIMARY KEY,
     org_id     TEXT NOT NULL,
     name       TEXT NOT NULL,
     created_by TEXT NOT NULL,
     reply_mode TEXT NOT NULL DEFAULT 'always',
     agents     TEXT NOT NULL DEFAULT '[]',
     topic      TEXT NOT NULL DEFAULT '',
     call       TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS chat_rooms_org ON chat_rooms (org_id)`,
  `CREATE TABLE IF NOT EXISTS chat_room_members (
     room_id   TEXT NOT NULL,
     user_id   TEXT NOT NULL,
     role      TEXT NOT NULL,
     joined_at TEXT NOT NULL,
     PRIMARY KEY (room_id, user_id)
   )`,
  `CREATE INDEX IF NOT EXISTS chat_room_members_user ON chat_room_members (user_id)`,
  `CREATE TABLE IF NOT EXISTS chat_room_messages (
     room_id     TEXT NOT NULL,
     seq         INTEGER NOT NULL,
     id          TEXT NOT NULL,
     rev         INTEGER NOT NULL,
     kind        TEXT NOT NULL,
     author_id   TEXT NOT NULL,
     author_name TEXT NOT NULL,
     status      TEXT NOT NULL,
     content     TEXT NOT NULL,
     meta        TEXT,
     created_at  TEXT NOT NULL,
     PRIMARY KEY (room_id, seq)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS chat_room_messages_id ON chat_room_messages (room_id, id)`,
  `CREATE INDEX IF NOT EXISTS chat_room_messages_rev ON chat_room_messages (room_id, rev)`,
];

export const ROOM_ID = /^room_[0-9a-f]{18}$/;
export const MAX_ROOMS_PER_ORG = 200;
export const MAX_ROOM_MEMBERS = 50;
export const MAX_ROOM_AGENTS = 4;
export const MAX_MESSAGE_CHARS = 16_000;
export const MAX_TOPIC_CHARS = 280;
export const MAX_MESSAGES_PER_ROOM = 20_000;
export const PAGE = 200;

export type ReplyMode = "always" | "mention";
export type MsgKind = "user" | "agent" | "system" | "call";
export type MsgStatus = "done" | "pending" | "error";

export type RoomCall = {
  /** The group.call room code people key in. */
  code: string;
  dial_in: string;
  started_by: string;
  started_at: string;
  /** Agent ids on the call: dialled in ("sip") or answering through the line's voice ("say"). */
  agents: string[];
  /** How the models are heard (lib/rooms/call.ts CallMode). Calls from before this field were "sip". */
  mode?: "say" | "sip";
  /** The last transcript line id mirrored into the room. */
  cursor: number;
  /** When the transcript was last pulled (ms), so several open tabs pull it once. */
  pulled_at: number;
  /** Minutes already charged (per agent). */
  billed_minutes: number;
};

export type Room = {
  id: string;
  org_id: string;
  name: string;
  created_by: string;
  reply_mode: ReplyMode;
  agents: RoomAgent[];
  topic: string;
  call: RoomCall | null;
  created_at: string;
  updated_at: string;
};

export type RoomMember = { user_id: string; name: string | null; role: "owner" | "member"; joined_at: string };

export type RoomMessage = {
  id: string;
  seq: number;
  rev: number;
  kind: MsgKind;
  author_id: string;
  author_name: string;
  status: MsgStatus;
  content: string;
  meta: Record<string, unknown> | null;
  created_at: string;
};

export class RoomError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const KINDS = new Set<MsgKind>(["user", "agent", "system", "call"]);
const STATUSES = new Set<MsgStatus>(["done", "pending", "error"]);

function parseJson<T>(v: unknown, fallback: T): T {
  if (typeof v !== "string" || !v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

function roomRow(r: Row): Room {
  const ids = parseJson<unknown[]>(r.agents, []);
  const agents = (Array.isArray(ids) ? ids : []).map((x) => (typeof x === "string" ? agentById(x) : null)).filter((a): a is RoomAgent => !!a);
  const call = parseJson<RoomCall | null>(r.call, null);
  return {
    id: String(r.id),
    org_id: String(r.org_id),
    name: String(r.name),
    created_by: String(r.created_by),
    reply_mode: r.reply_mode === "mention" ? "mention" : "always",
    agents,
    topic: typeof r.topic === "string" ? r.topic : "",
    call: call && typeof call === "object" && typeof call.code === "string" ? call : null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}

/** A room topic: one line, control chars stripped, capped. Empty string clears it. */
export function cleanTopic(v: unknown): string {
  return typeof v === "string"
    ? v
        .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_TOPIC_CHARS)
    : "";
}

/** One clean line for a room or author name. */
export function cleanName(v: unknown, max = 80): string {
  return typeof v === "string"
    ? v
        .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max)
    : "";
}

export function createRoomStore(sql: Sql, opts: { key: Buffer | null; now?: () => number }) {
  const iso = () => new Date((opts.now ?? Date.now)()).toISOString();
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const s of ROOM_SCHEMA) await sql.run(s);
      // Add columns to tables created before they existed. ADD COLUMN throws
      // "duplicate column" once the column is there, which is the normal case.
      try {
        await sql.run(`ALTER TABLE chat_rooms ADD COLUMN topic TEXT NOT NULL DEFAULT ''`);
      } catch (e) {
        if (!/duplicate column/i.test(e instanceof Error ? e.message : String(e))) throw e;
      }
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  const aad = (roomId: string, id: string) => `${roomId}|${id}|content`;
  function key(): Buffer {
    if (!opts.key) throw new RoomError(503, "not_configured", "group chat is not set up on this server (no storage key)");
    return opts.key;
  }

  function msgRow(roomId: string, r: Row): RoomMessage {
    const id = String(r.id);
    const plain = unseal(key(), String(r.content), aad(roomId, id));
    return {
      id,
      seq: Number(r.seq),
      rev: Number(r.rev),
      kind: KINDS.has(r.kind as MsgKind) ? (r.kind as MsgKind) : "system",
      author_id: String(r.author_id),
      author_name: String(r.author_name),
      status: plain == null ? "error" : STATUSES.has(r.status as MsgStatus) ? (r.status as MsgStatus) : "done",
      content: plain ?? "(this message could not be read)",
      meta: parseJson<Record<string, unknown> | null>(r.meta, null),
      created_at: String(r.created_at),
    };
  }

  async function roomById(id: string): Promise<Room | null> {
    if (!ROOM_ID.test(id)) return null;
    const rows = await sql.all(`SELECT * FROM chat_rooms WHERE id = ?`, [id]);
    return rows[0] ? roomRow(rows[0]) : null;
  }

  async function memberRole(roomId: string, userId: string): Promise<"owner" | "member" | null> {
    const rows = await sql.all(`SELECT role FROM chat_room_members WHERE room_id = ? AND user_id = ?`, [roomId, userId]);
    const r = rows[0]?.role;
    return r === "owner" || r === "member" ? r : null;
  }

  return {
    init,

    /** The room, for one of its members; anyone else gets "no such room". */
    async room(userId: string, roomId: string): Promise<Room & { role: "owner" | "member" }> {
      await init();
      const room = await roomById(roomId);
      const role = room ? await memberRole(roomId, userId) : null;
      if (!room || !role) throw new RoomError(404, "not_found", "no such room");
      return { ...room, role };
    },

    /** A room without a membership check, for server-side work that already did one. */
    raw: async (roomId: string) => (await init(), roomById(roomId)),
    role: async (roomId: string, userId: string) => (await init(), memberRole(roomId, userId)),

    /** The rooms this person is in, newest activity first. */
    async list(userId: string): Promise<Array<Room & { role: "owner" | "member" }>> {
      await init();
      const rows = await sql.all(
        `SELECT r.*, m.role AS member_role FROM chat_rooms r JOIN chat_room_members m ON m.room_id = r.id WHERE m.user_id = ? ORDER BY r.updated_at DESC LIMIT 500`,
        [userId],
      );
      return rows.map((r) => ({ ...roomRow(r), role: r.member_role === "owner" ? ("owner" as const) : ("member" as const) }));
    },

    /** Rooms of a team this person could join (they are on the team but not in the room). */
    async joinable(userId: string, orgIds: string[]): Promise<Array<{ id: string; name: string; org_id: string }>> {
      await init();
      if (!orgIds.length) return [];
      const rows = await sql.all(
        `SELECT id, name, org_id FROM chat_rooms WHERE org_id IN (${orgIds.map(() => "?").join(",")}) AND id NOT IN (SELECT room_id FROM chat_room_members WHERE user_id = ?) ORDER BY updated_at DESC LIMIT 200`,
        [...orgIds, userId],
      );
      return rows.map((r) => ({ id: String(r.id), name: String(r.name), org_id: String(r.org_id) }));
    },

    /** A new room on a team. The caller has checked the person is on that team. */
    async create(userId: string, o: { org_id: string; name: string; agents?: string[]; reply_mode?: ReplyMode }): Promise<Room> {
      await init();
      const name = cleanName(o.name);
      if (!name) throw new RoomError(400, "invalid_request", "name: 1 to 80 characters");
      const ids = [...new Set(o.agents ?? DEFAULT_AGENT_IDS)];
      if (ids.length > MAX_ROOM_AGENTS) throw new RoomError(400, "invalid_request", `at most ${MAX_ROOM_AGENTS} AI participants in a room`);
      const unknown = ids.find((id) => !agentById(id));
      if (unknown) throw new RoomError(400, "invalid_request", `no such AI participant: ${unknown}`);
      const n = await sql.all(`SELECT COUNT(*) AS n FROM chat_rooms WHERE org_id = ?`, [o.org_id]);
      if (Number(n[0]?.n ?? 0) >= MAX_ROOMS_PER_ORG) throw new RoomError(429, "too_many_rooms", `at most ${MAX_ROOMS_PER_ORG} rooms per team`);
      const at = iso();
      const id = `room_${randomBytes(9).toString("hex")}`;
      await sql.run(`INSERT INTO chat_rooms (id, org_id, name, created_by, reply_mode, agents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
        id,
        o.org_id,
        name,
        userId,
        o.reply_mode === "mention" ? "mention" : "always",
        JSON.stringify(ids),
        at,
        at,
      ]);
      await sql.run(`INSERT INTO chat_room_members (room_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`, [id, userId, at]);
      return (await roomById(id))!;
    },

    /** Set (or clear, with "") a room's topic. Any member may do this — it is the /topic command. */
    async setTopic(roomId: string, topic: string): Promise<Room> {
      await init();
      await sql.run(`UPDATE chat_rooms SET topic = ?, updated_at = ? WHERE id = ?`, [cleanTopic(topic), iso(), roomId]);
      return (await roomById(roomId))!;
    },

    /** Rename, change who answers, change the AI participants, or set the topic (room owner only). */
    async update(userId: string, roomId: string, patch: { name?: string; reply_mode?: ReplyMode; agents?: string[]; topic?: string }): Promise<Room> {
      await init();
      const room = await this.room(userId, roomId);
      if (room.role !== "owner") throw new RoomError(403, "forbidden", "only the person who made the room can change it");
      const name = patch.name !== undefined ? cleanName(patch.name) : room.name;
      if (!name) throw new RoomError(400, "invalid_request", "name: 1 to 80 characters");
      const topic = patch.topic !== undefined ? cleanTopic(patch.topic) : room.topic;
      let ids = room.agents.map((a) => a.id);
      if (patch.agents !== undefined) {
        ids = [...new Set(patch.agents)];
        if (ids.length > MAX_ROOM_AGENTS) throw new RoomError(400, "invalid_request", `at most ${MAX_ROOM_AGENTS} AI participants in a room`);
        const unknown = ids.find((id) => !agentById(id));
        if (unknown) throw new RoomError(400, "invalid_request", `no such AI participant: ${unknown}`);
      }
      const mode = patch.reply_mode === "mention" || patch.reply_mode === "always" ? patch.reply_mode : room.reply_mode;
      await sql.run(`UPDATE chat_rooms SET name = ?, reply_mode = ?, agents = ?, topic = ?, updated_at = ? WHERE id = ?`, [name, mode, JSON.stringify(ids), topic, iso(), roomId]);
      return (await roomById(roomId))!;
    },

    async remove(userId: string, roomId: string): Promise<boolean> {
      await init();
      const room = await roomById(roomId);
      if (!room) return false;
      if ((await memberRole(roomId, userId)) !== "owner") throw new RoomError(403, "forbidden", "only the person who made the room can delete it");
      await sql.run(`DELETE FROM chat_room_messages WHERE room_id = ?`, [roomId]);
      await sql.run(`DELETE FROM chat_room_members WHERE room_id = ?`, [roomId]);
      await sql.run(`DELETE FROM chat_rooms WHERE id = ?`, [roomId]);
      return true;
    },

    async members(roomId: string): Promise<RoomMember[]> {
      await init();
      const rows = await sql.all(
        `SELECT m.user_id, m.role, m.joined_at, u.name FROM chat_room_members m LEFT JOIN chat_users u ON u.id = m.user_id WHERE m.room_id = ? ORDER BY m.joined_at`,
        [roomId],
      );
      return rows.map((r) => ({ user_id: String(r.user_id), name: (r.name as string) ?? null, role: r.role === "owner" ? "owner" : "member", joined_at: String(r.joined_at) }));
    },

    /** Put a person in the room. The caller has checked they are on the room's team. True when they were not in it before. */
    async addMember(roomId: string, userId: string): Promise<boolean> {
      await init();
      if (await memberRole(roomId, userId)) return false;
      const n = await sql.all(`SELECT COUNT(*) AS n FROM chat_room_members WHERE room_id = ?`, [roomId]);
      if (Number(n[0]?.n ?? 0) >= MAX_ROOM_MEMBERS) throw new RoomError(429, "room_full", `at most ${MAX_ROOM_MEMBERS} people in a room`);
      await sql.run(`INSERT INTO chat_room_members (room_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?) ON CONFLICT (room_id, user_id) DO NOTHING`, [roomId, userId, iso()]);
      return true;
    },

    /** Leave, or (room owner) remove someone. The owner cannot leave: delete the room instead. */
    async removeMember(userId: string, roomId: string, target: string): Promise<boolean> {
      await init();
      const mine = await memberRole(roomId, userId);
      if (!mine) throw new RoomError(404, "not_found", "no such room");
      const theirs = await memberRole(roomId, target);
      if (!theirs) return false;
      if (theirs === "owner") throw new RoomError(409, "is_owner", "the person who made the room cannot leave it; delete the room instead");
      if (target !== userId && mine !== "owner") throw new RoomError(403, "forbidden", "only the person who made the room can remove someone");
      await sql.run(`DELETE FROM chat_room_members WHERE room_id = ? AND user_id = ?`, [roomId, target]);
      return true;
    },

    /** Drop a person from every room of a team (they left or were removed from the team). */
    async removeFromOrg(orgId: string, userId: string): Promise<void> {
      await init();
      await sql.run(`DELETE FROM chat_room_members WHERE user_id = ? AND role != 'owner' AND room_id IN (SELECT id FROM chat_rooms WHERE org_id = ?)`, [userId, orgId]);
    },

    /** Append a message. seq and rev are assigned inside the statement. */
    async post(roomId: string, m: { kind: MsgKind; author_id: string; author_name: string; content: string; status?: MsgStatus; meta?: Record<string, unknown> | null; id?: string }): Promise<RoomMessage> {
      await init();
      const content = m.content.slice(0, MAX_MESSAGE_CHARS);
      const id = m.id ?? `m_${randomBytes(10).toString("hex")}`;
      const at = iso();
      await sql.run(
        `INSERT INTO chat_room_messages (room_id, seq, id, rev, kind, author_id, author_name, status, content, meta, created_at)
         SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, COALESCE(MAX(rev), 0) + 1, ?, ?, ?, ?, ?, ?, ? FROM chat_room_messages WHERE room_id = ?`,
        [roomId, id, m.kind, m.author_id, cleanName(m.author_name, 60) || "someone", m.status ?? "done", seal(key(), content, aad(roomId, id)), m.meta ? JSON.stringify(m.meta) : null, at, roomId],
      );
      await sql.run(`UPDATE chat_rooms SET updated_at = ? WHERE id = ?`, [at, roomId]);
      const rows = await sql.all(`SELECT * FROM chat_room_messages WHERE room_id = ? AND id = ?`, [roomId, id]);
      if (!rows[0]) throw new RoomError(500, "internal", "the message was not saved");
      return msgRow(roomId, rows[0]);
    },

    /** Replace a message's text and status (an AI answer arriving, or failing). Raises its rev. */
    async edit(roomId: string, id: string, patch: { content: string; status: MsgStatus; meta?: Record<string, unknown> | null }): Promise<RoomMessage | null> {
      await init();
      const content = patch.content.slice(0, MAX_MESSAGE_CHARS);
      await sql.run(
        `UPDATE chat_room_messages SET content = ?, status = ?, meta = COALESCE(?, meta),
           rev = (SELECT COALESCE(MAX(rev), 0) + 1 FROM chat_room_messages WHERE room_id = ?)
         WHERE room_id = ? AND id = ?`,
        [seal(key(), content, aad(roomId, id)), patch.status, patch.meta ? JSON.stringify(patch.meta) : null, roomId, roomId, id],
      );
      const rows = await sql.all(`SELECT * FROM chat_room_messages WHERE room_id = ? AND id = ?`, [roomId, id]);
      return rows[0] ? msgRow(roomId, rows[0]) : null;
    },

    /** What changed after `rev` (new messages and edits), oldest first; with no rev, the latest page. */
    async since(roomId: string, rev?: number): Promise<{ messages: RoomMessage[]; rev: number }> {
      await init();
      const rows =
        rev != null && rev > 0
          ? await sql.all(`SELECT * FROM chat_room_messages WHERE room_id = ? AND rev > ? ORDER BY rev LIMIT ${PAGE}`, [roomId, rev])
          : (await sql.all(`SELECT * FROM chat_room_messages WHERE room_id = ? ORDER BY seq DESC LIMIT ${PAGE}`, [roomId])).reverse();
      const messages = rows.map((r) => msgRow(roomId, r));
      return { messages, rev: messages.reduce((n, m) => Math.max(n, m.rev), rev ?? 0) };
    },

    /** An older page: the messages before `seq`, oldest first. */
    async before(roomId: string, seq: number): Promise<RoomMessage[]> {
      await init();
      const rows = await sql.all(`SELECT * FROM chat_room_messages WHERE room_id = ? AND seq < ? ORDER BY seq DESC LIMIT ${PAGE}`, [roomId, seq]);
      return rows.reverse().map((r) => msgRow(roomId, r));
    },

    /** The last `n` finished messages, oldest first: what a model is shown. */
    async context(roomId: string, n: number): Promise<RoomMessage[]> {
      await init();
      const rows = await sql.all(`SELECT * FROM chat_room_messages WHERE room_id = ? AND status = 'done' ORDER BY seq DESC LIMIT ?`, [roomId, n]);
      return rows.reverse().map((r) => msgRow(roomId, r));
    },

    async count(roomId: string): Promise<number> {
      await init();
      return Number((await sql.all(`SELECT COUNT(*) AS n FROM chat_room_messages WHERE room_id = ?`, [roomId]))[0]?.n ?? 0);
    },

    /** Answers left "pending" by a server that went away mid-answer become errors, so nobody waits on them forever. */
    async failStale(roomId: string, olderThanMs: number): Promise<void> {
      await init();
      const cutoff = new Date((opts.now ?? Date.now)() - olderThanMs).toISOString();
      const rows = await sql.all(`SELECT id FROM chat_room_messages WHERE room_id = ? AND status = 'pending' AND created_at < ?`, [roomId, cutoff]);
      for (const r of rows) await this.edit(roomId, String(r.id), { content: "No answer came back. Ask again.", status: "error" });
    },

    // ── the call ────────────────────────────────────────────────────────────
    /** Rooms with a call running, for the sweeper that bills and closes calls nobody is watching. */
    async onCall(): Promise<string[]> {
      await init();
      return (await sql.all(`SELECT id FROM chat_rooms WHERE call IS NOT NULL LIMIT 500`)).map((r) => String(r.id));
    },

    async setCall(roomId: string, call: RoomCall | null): Promise<void> {
      await init();
      await sql.run(`UPDATE chat_rooms SET call = ?, updated_at = ? WHERE id = ?`, [call ? JSON.stringify(call) : null, iso(), roomId]);
    },

    /**
     * Claim the next transcript pull for a call: true for exactly one caller
     * per `everyMs`, so ten open tabs do not pull the same lines ten times.
     */
    async claimPull(roomId: string, everyMs: number): Promise<RoomCall | null> {
      await init();
      const room = await roomById(roomId);
      const call = room?.call;
      if (!call) return null;
      const t = (opts.now ?? Date.now)();
      if (t - (call.pulled_at || 0) < everyMs) return null;
      const before = JSON.stringify(call);
      const next = { ...call, pulled_at: t };
      await sql.run(`UPDATE chat_rooms SET call = ? WHERE id = ? AND call = ?`, [JSON.stringify(next), roomId, before]);
      const now = (await roomById(roomId))?.call;
      return now && now.pulled_at === t ? now : null;
    },
  };
}

export type RoomStore = ReturnType<typeof createRoomStore>;
