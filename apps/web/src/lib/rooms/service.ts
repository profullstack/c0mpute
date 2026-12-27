// Group chat rooms: the operations behind the REST API, the MCP tools and the
// page. Pure apart from the deps passed in, so it is tested on bun:sqlite with
// fake models, a fake mailer and a fake call service.
//
// Rooms are a paid feature. There is no free tier:
//  - opening a room or starting a call needs a funded c0mpute balance;
//  - a ChatGPT or Claude answer is charged to the person whose message asked
//    for it, at the provider's list price x the house markup x the team
//    multiplier (15% more for each team member beyond the first);
//  - a call is charged to the person who started it, per started minute for
//    each AI participant on the line, x the same team multiplier.
// People talking to each other in a room costs nothing.

import type { GridStore } from "../grid/store";
import { GridError } from "../grid/store";
import type { InviteStore } from "../grid/invites";
import type { Mailer } from "../gallery/email";
import { renderInviteMail } from "../grid/invite-mail";
import {
  ANSWER_MAX_TOKENS,
  CONTEXT_MESSAGES,
  DEFAULT_AGENT_IDS,
  DEFAULT_CALL_AGENT_USD_PER_MIN,
  DEFAULT_CALL_SPOKEN_USD_PER_MIN,
  DEFAULT_MEMBER_SURCHARGE,
  DEFAULT_MIN_BALANCE_USD,
  ROOM_AGENTS,
  answerChargeUsd,
  callChargeUsd,
  isEcho,
  ownWords,
  promptFor,
  responders,
  speakable,
  spokenResponders,
  teamMultiplier,
  type PromptMessage,
  type RoomAgent,
} from "./agents";
import { CallError, type CallClient } from "./call";
import { MAX_MESSAGE_CHARS, RoomError, cleanName, type ReplyMode, type Room, type RoomCall, type RoomMessage, type RoomStore } from "./store";

export type RoomUser = { id: string; name: string | null; coinpay_sub: string | null };

export type ModelAnswer = {
  text: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  /** The provider's list cost. 0 when the network already billed the person itself. */
  cost_usd: number;
  billed_by_network: boolean;
};

export type ChargeOutcome = { charged: true; balance_usd: number | null } | { charged: false; reason: string; balance_usd: number | null } | { error: string };

export type RoomServiceDeps = {
  store: RoomStore;
  grid: GridStore;
  invites: InviteStore;
  /** One answer from the participant's own provider and model. Throws when it cannot answer. */
  generate: (agent: RoomAgent, messages: PromptMessage[], user: RoomUser, o: { maxTokens: number }) => Promise<ModelAnswer>;
  /** The person's spendable balance in USD, or null when it cannot be read. */
  balance: (user: RoomUser) => Promise<number | null>;
  charge: (user: RoomUser, body: { idem_key: string; kind: string; cost_usd: number; meta: Record<string, unknown> }) => Promise<ChargeOutcome>;
  /** One of our own accounts (C0MPUTE_ADMIN_SUBS or an Infernet admin): unmetered, as in the rest of the site. */
  isAdmin?: (user: RoomUser) => Promise<boolean>;
  /** Can this participant answer on this server (its provider has a key)? */
  available: (agent: RoomAgent) => boolean;
  mail: Mailer;
  mailConfigured: () => boolean;
  call: () => CallClient | null;
  site: string;
  topUpUrl: string;
  /** Load a person by account id (to charge the starter of a call someone else ends). */
  user: (id: string) => Promise<RoomUser | null>;
  /** A call just started: the server speeds up its sweep so spoken questions are heard within seconds. */
  callStarted?: () => void;
  /** Run work after the response has gone out. Tests run it inline. */
  background: (work: () => Promise<void>) => void;
  now?: () => number;
  config?: Partial<RoomConfig>;
};

export type RoomConfig = {
  /** House markup on a paid provider's list price. */
  markup: number;
  /** Added per team member beyond the first. */
  memberSurcharge: number;
  minBalanceUsd: number;
  callAgentUsdPerMin: number;
  /** Per started minute of a call where the models answer through the line's own voice. */
  callSpokenUsdPerMin: number;
  /** A call nobody ended is closed after this long. */
  callMaxMinutes: number;
};

export const ANSWER_KIND = "chat.room.answer";
export const CALL_KIND = "chat.room.call";
const PULL_EVERY_MS = 3000;
const PENDING_STALE_MS = 6 * 60_000;

const bad = (m: string) => new RoomError(400, "invalid_request", m);
const obj = (raw: unknown) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {});

export function createRoomService(d: RoomServiceDeps) {
  const cfg: RoomConfig = { markup: 1.25, memberSurcharge: DEFAULT_MEMBER_SURCHARGE, minBalanceUsd: DEFAULT_MIN_BALANCE_USD, callAgentUsdPerMin: DEFAULT_CALL_AGENT_USD_PER_MIN, callSpokenUsdPerMin: DEFAULT_CALL_SPOKEN_USD_PER_MIN, callMaxMinutes: 120, ...d.config };
  const ms = () => (d.now ?? Date.now)();
  const display = (u: RoomUser) => cleanName(u.name, 60) || "someone";

  const paymentRequired = (message: string) => new RoomError(402, "insufficient_balance", message, { top_up_url: d.topUpUrl });

  const admin = async (user: RoomUser) => (user.coinpay_sub && d.isAdmin ? await d.isAdmin(user).catch(() => false) : false);

  /** Rooms are paid: the person must be billable and funded. Our own accounts are unmetered. */
  async function requireFunds(user: RoomUser, what: string): Promise<number> {
    if (await admin(user)) return Number.POSITIVE_INFINITY;
    if (!user.coinpay_sub) throw new RoomError(402, "no_billing_account", `${what} is a paid feature: sign in with CoinPay so it can be charged to your balance`, { top_up_url: d.topUpUrl });
    const bal = await d.balance(user).catch(() => null);
    if (bal == null) throw new RoomError(503, "billing_unavailable", "your balance could not be read; try again in a moment");
    if (bal < cfg.minBalanceUsd) throw paymentRequired(`${what} is a paid feature and needs a balance of at least $${cfg.minBalanceUsd.toFixed(2)} (yours is $${bal.toFixed(2)}); top it up`);
    return bal;
  }

  /**
   * The room, for someone who is in it AND still on its team. Leaving or being
   * removed from the team ends access to its rooms at once.
   */
  async function member(user: RoomUser, roomId: string) {
    const room = await d.store.room(user.id, roomId);
    if (!(await d.grid.role(room.org_id, user.id))) {
      await d.store.removeFromOrg(room.org_id, user.id).catch(() => {});
      throw new RoomError(404, "not_found", "no such room");
    }
    return room;
  }

  async function teamSize(orgId: string): Promise<number> {
    // The owner is always a member of their own team, so this is never 0 for a live team.
    const owner = (await d.grid.org(orgId))?.owner_id;
    if (!owner) return 1;
    try {
      return Math.max(1, (await d.grid.members(owner, orgId)).length);
    } catch {
      return 1;
    }
  }

  /** A new room's participants when none are named: ChatGPT and Claude where they can answer, else whatever can. */
  function defaultAgents(): string[] {
    const ok = (id: string) => ROOM_AGENTS.some((a) => a.id === id && d.available(a));
    const picked = DEFAULT_AGENT_IDS.filter(ok);
    if (picked.length) return picked;
    const any = ROOM_AGENTS.find((a) => d.available(a));
    return any ? [any.id] : [];
  }

  /** Refuse a participant that could only ever answer with an error. */
  function checkAgents(ids: string[]) {
    for (const id of ids) {
      const a = ROOM_AGENTS.find((x) => x.id === id);
      if (a && !d.available(a)) throw new RoomError(409, "agent_unavailable", `${a.name} is not available on this server yet; pick another AI participant`);
    }
  }

  /**
   * Which AI participants are on a room's call.
   *  - "say" mode: the room's own participants that can answer here; they are
   *    the same models as in the text room, heard through the line's voice.
   *  - "sip" mode: the room's participants that have a voice agent, plus
   *    ChatGPT or Claude when they have one but cannot be seated for text here
   *    (the voice service runs the model itself).
   */
  function callRoster(room: Room, client: CallClient | null): RoomAgent[] {
    if (!client) return [];
    if (client.mode === "say") return room.agents.filter((a) => d.available(a));
    const voices = client.voices();
    return ROOM_AGENTS.filter((a) => voices.includes(a.id) && (room.agents.some((r) => r.id === a.id) || (DEFAULT_AGENT_IDS.includes(a.id) && !d.available(a))));
  }

  /** What a minute of this room's call costs before the team multiplier. */
  const callRate = (mode: "say" | "sip", agents: number) => (mode === "say" ? cfg.callSpokenUsdPerMin : cfg.callAgentUsdPerMin * agents);

  /** Addresses invited to a team and not yet accepted; with a room, only the invites sent from it. Read as the team owner: the caller is already known to be in the room. */
  async function pendingInvites(orgId: string, ownerId: string | null, roomId?: string): Promise<Array<{ id: string; email: string; expires_at: string }>> {
    if (!ownerId) return [];
    try {
      return (await d.invites.list(ownerId, orgId)).filter((i) => i.state === "pending" && (!roomId || i.room_id === roomId)).map((i) => ({ id: i.id, email: i.email, expires_at: i.expires_at }));
    } catch {
      return [];
    }
  }

  async function view(room: Room & { role?: "owner" | "member" }) {
    const [members, org, size] = await Promise.all([d.store.members(room.id), d.grid.org(room.org_id), teamSize(room.org_id)]);
    const client = d.call();
    const mode = client?.mode ?? null;
    const roster = callRoster(room, client);
    // Who is on the team but not in the room yet, and who has been invited: the sidebar shows both.
    const teamRole = org ? await d.grid.members(org.owner_id, room.org_id).catch(() => []) : [];
    const inRoom = new Set(members.map((m) => m.user_id));
    const outside = teamRole.filter((m) => !inRoom.has(m.user_id));
    // Everyone in the room sees that someone was invited; the full address stays with the team's owner and admins (GET /api/v1/rooms/teams).
    const mask = (e: string) => e.replace(/^(.).*(@.*)$/, "$1…$2");
    const invited = (await pendingInvites(room.org_id, org?.owner_id ?? null, room.id)).map((i) => ({ id: i.id, email: mask(i.email), expires_at: i.expires_at }));
    const onCall = (a: RoomAgent) => roster.some((r) => r.id === a.id);
    return {
      id: room.id,
      name: room.name,
      org: { id: room.org_id, name: org?.name ?? "" },
      role: room.role ?? null,
      reply_mode: room.reply_mode,
      topic: room.topic,
      agents: room.agents.map((a) => ({ id: a.id, name: a.name, about: a.about, available: d.available(a), on_call: onCall(a) })),
      members: members.map((m) => ({ user_id: m.user_id, name: m.name, role: m.role })),
      team: { id: room.org_id, name: org?.name ?? "", members: teamRole.length, not_in_room: outside.map((m) => ({ user_id: m.user_id, name: m.name })) },
      invited,
      call_agents: roster.map((a) => ({ id: a.id, name: a.name })),
      call_mode: mode,
      call_usd_per_min: mode ? Math.round(callRate(mode, roster.length) * teamMultiplier(size, cfg.memberSurcharge) * 1e4) / 1e4 : null,
      call: room.call ? { code: room.call.code, dial_in: room.call.dial_in, started_at: room.call.started_at, started_by: room.call.started_by, agents: room.call.agents, mode: room.call.mode ?? "sip" } : null,
      pricing: { team_members: size, multiplier: teamMultiplier(size, cfg.memberSurcharge), member_surcharge: cfg.memberSurcharge, markup: cfg.markup, call_agent_usd_per_min: cfg.callAgentUsdPerMin },
      created_at: room.created_at,
      updated_at: room.updated_at,
    };
  }

  /** One participant's answer: generate, charge the asker, then reveal. */
  async function answer(room: Room, agent: RoomAgent, pendingId: string, asker: RoomUser, askId: string, o: { spoken?: boolean } = {}): Promise<string | null> {
    try {
      const [lines, members, size] = await Promise.all([d.store.context(room.id, CONTEXT_MESSAGES), d.store.members(room.id), teamSize(room.org_id)]);
      const people = members.map((m) => cleanName(m.name, 60)).filter(Boolean);
      const opened_by = cleanName(members.find((m) => m.user_id === room.created_by)?.name, 60) || null;
      const out = await d.generate(agent, promptFor(agent, { name: room.name, people, agents: room.agents, spoken: o.spoken, opened_by, topic: room.topic }, lines), asker, { maxTokens: ANSWER_MAX_TOKENS });
      // Its own words only: a model that also wrote lines for the others does not get to speak for them.
      const text = ownWords(agent, out.text, [...room.agents.map((a) => a.name), ...people]);
      if (!text) throw new Error("the model returned nothing");
      let charged = 0;
      if (!out.billed_by_network && !(await admin(asker))) {
        charged = answerChargeUsd(out.cost_usd, { markup: cfg.markup, members: size, surcharge: cfg.memberSurcharge });
        const c = await d.charge(asker, {
          idem_key: `room:${room.id}:${pendingId}`.slice(0, 200),
          kind: ANSWER_KIND,
          cost_usd: charged,
          meta: { room: room.id, org: room.org_id, agent: agent.id, model: out.model, prompt_tokens: out.prompt_tokens, completion_tokens: out.completion_tokens, cost_usd: out.cost_usd, team_members: size, c0mpute_user: asker.id },
        });
        if ("error" in c) throw new Error("the answer could not be charged; ask again");
        if (!c.charged) {
          await d.store.edit(room.id, pendingId, { content: `${display(asker)}'s balance cannot pay for this answer. Top it up: ${d.topUpUrl}`, status: "error", meta: { agent: agent.id, reason: "insufficient_balance", reply_to: askId } });
          return null;
        }
      }
      await d.store.edit(room.id, pendingId, {
        content: text,
        status: "done",
        meta: { agent: agent.id, model: out.model, reply_to: askId, paid_by: asker.id, charged_usd: charged, tokens: out.prompt_tokens + out.completion_tokens, ...(o.spoken ? { on_call: true } : {}) },
      });
      return text;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      await d.store.edit(room.id, pendingId, { content: `${agent.name} could not answer (${why.slice(0, 200)}). Ask again.`, status: "error", meta: { agent: agent.id, reply_to: askId } }).catch(() => {});
      return null;
    }
  }

  /** Mirror what was said on the call into the room, once, whoever is watching. */
  async function pullCall(roomId: string, force = false, everyMs = PULL_EVERY_MS): Promise<void> {
    const client = d.call();
    if (!client) return;
    const call = force ? ((await d.store.raw(roomId))?.call ?? null) : await d.store.claimPull(roomId, everyMs);
    if (!call) return;
    let lines;
    try {
      lines = await client.lines(call.code, call.cursor);
    } catch {
      return;
    }
    let cursor = call.cursor;
    const spoken = (call.mode ?? "sip") === "say";
    const room = spoken ? await d.store.raw(roomId) : null;
    const roster = room ? callRoster(room, client) : [];
    const asked: Array<{ agent: RoomAgent; pendingId: string; askId: string }> = [];
    for (const l of lines) {
      if (l.id <= cursor) continue;
      cursor = l.id;
      const named = ROOM_AGENTS.find((a) => a.name.toLowerCase() === l.who.toLowerCase());
      // Our own spoken answers come back as lines: they are already in the room as that model's message.
      if (spoken && named && l.kind !== "person") continue;
      const agent = l.kind === "agent" ? named : null;
      const posted = await d.store
        .post(roomId, { id: `call_${call.code}_${l.id}`, kind: agent ? "agent" : "call", author_id: agent ? agent.id : `call:${l.who}`.slice(0, 80), author_name: l.who, content: l.text, meta: { on_call: true } })
        .catch(() => null);
      // A line seen before (two servers, a retry) is not asked twice.
      if (!posted || !spoken || !room || l.kind !== "person") continue;
      const who = spokenResponders(roster, l.text);
      if (!who.length) continue;
      const recent = (await d.store.context(roomId, 8)).filter((m) => m.kind === "agent" && m.meta?.on_call).map((m) => m.content);
      if (isEcho(l.text, recent)) continue;
      for (const a of who) {
        const p = await d.store.post(roomId, { kind: "agent", author_id: a.id, author_name: a.name, content: "", status: "pending", meta: { agent: a.id, reply_to: posted.id, on_call: true } }).catch(() => null);
        if (p) asked.push({ agent: a, pendingId: p.id, askId: posted.id });
      }
    }
    if (asked.length && room) {
      const starter = await d.user(call.started_by);
      if (starter)
        d.background(async () => {
          for (const q of asked) {
            const text = await answer(room, q.agent, q.pendingId, starter, q.askId, { spoken: true });
            // Still the same call? Then say it. A call that ended meanwhile keeps the written answer only.
            const live = (await d.store.raw(roomId))?.call;
            if (text && live && live.code === call.code) await client.say(call.code, speakable(text), q.agent.name).catch(() => false);
          }
        });
    }
    if (cursor !== call.cursor) {
      const now = (await d.store.raw(roomId))?.call;
      if (now && now.code === call.code) await d.store.setCall(roomId, { ...now, cursor: Math.max(now.cursor, cursor) });
    }
  }

  /** Charge the call's starter for the minutes not yet charged. Returns the call with its new total. */
  async function billCall(room: Room, call: RoomCall, starter: RoomUser, final: boolean): Promise<{ call: RoomCall; ok: boolean }> {
    const elapsed = (ms() - Date.parse(call.started_at)) / 60_000;
    const due = Math.max(1, final ? Math.ceil(elapsed) : Math.floor(elapsed));
    const minutes = due - call.billed_minutes;
    if (minutes <= 0) return { call, ok: true };
    const size = await teamSize(room.org_id);
    const cost = callChargeUsd(minutes, 1, { perAgentMinute: callRate(call.mode ?? "sip", call.agents.length), members: size, surcharge: cfg.memberSurcharge });
    const next = { ...call, billed_minutes: due };
    if (cost <= 0 || (await admin(starter))) return { call: next, ok: true };
    const c = await d.charge(starter, {
      idem_key: `roomcall:${room.id}:${call.code}:${call.started_at}:${due}`.slice(0, 200),
      kind: CALL_KIND,
      cost_usd: cost,
      meta: { room: room.id, org: room.org_id, code: call.code, minutes, agents: call.agents, team_members: size, c0mpute_user: starter.id },
    });
    if ("error" in c) return { call, ok: true }; // billing down: try again on the next tick, keep the call up
    if (!c.charged) return { call: next, ok: false };
    return { call: next, ok: true };
  }

  async function endCall(room: Room, why: string): Promise<void> {
    const call = room.call;
    if (!call) return;
    await pullCall(room.id, true).catch(() => {});
    const fresh = (await d.store.raw(room.id))?.call ?? call;
    await d.call()?.close(fresh.code).catch(() => {});
    const minutes = Math.max(1, Math.ceil((ms() - Date.parse(fresh.started_at)) / 60_000));
    await d.store.setCall(room.id, null);
    await d.store.post(room.id, { kind: "system", author_id: "system", author_name: "c0mpute", content: `The call ended after ${minutes} minute${minutes === 1 ? "" : "s"}${why ? ` (${why})` : ""}. What was said is above.`, meta: { call: "ended", code: fresh.code, minutes } });
  }

  return {
    config: cfg,

    /** The participants a room can have, and which have a voice for calls here. */
    catalog() {
      const client = d.call();
      const voices = client?.voices() ?? [];
      const onCall = (a: RoomAgent) => (client?.mode === "say" ? d.available(a) : voices.includes(a.id));
      return ROOM_AGENTS.map((a) => ({ id: a.id, name: a.name, about: a.about, available: d.available(a), on_call: onCall(a), default: defaultAgents().includes(a.id) }));
    },

    async list(user: RoomUser) {
      const [rooms, orgs] = await Promise.all([d.store.list(user.id), d.grid.orgsFor(user.id)]);
      const joinable = await d.store.joinable(user.id, orgs.map((o) => o.id));
      const names = new Map(orgs.map((o) => [o.id, o.name]));
      return {
        rooms: rooms.map((r) => ({ id: r.id, name: r.name, org: { id: r.org_id, name: names.get(r.org_id) ?? "" }, role: r.role, agents: r.agents.map((a) => a.name), on_call: !!r.call, updated_at: r.updated_at })),
        joinable: joinable.map((r) => ({ id: r.id, name: r.name, org: { id: r.org_id, name: names.get(r.org_id) ?? "" } })),
        orgs: orgs.map((o) => ({ id: o.id, name: o.name, role: o.role })),
      };
    },

    /** Open a room on a team (the person's own team, made on first use, when none is named). */
    async create(user: RoomUser, raw: unknown) {
      const b = obj(raw);
      const name = cleanName(b.name) || "Team room";
      if (b.agents !== undefined && (!Array.isArray(b.agents) || b.agents.some((x) => typeof x !== "string"))) throw bad("agents: a list of participant ids (see GET /api/v1/rooms/agents)");
      if (b.reply_mode !== undefined && b.reply_mode !== "always" && b.reply_mode !== "mention") throw bad('reply_mode: "always" or "mention"');
      const agents = (b.agents as string[] | undefined) ?? defaultAgents();
      checkAgents(agents);
      await requireFunds(user, "Group chat");
      let orgId: string;
      if (typeof b.org_id === "string" && b.org_id) {
        if (!(await d.grid.role(b.org_id, user.id))) throw new RoomError(404, "not_found", "no such team");
        orgId = b.org_id;
      } else orgId = (await d.invites.defaultOrg(user.id, user.name)).id;
      const room = await d.store.create(user.id, { org_id: orgId, name, agents, reply_mode: b.reply_mode as ReplyMode | undefined });
      const who = room.agents.map((a) => a.name);
      await d.store.post(room.id, {
        kind: "system",
        author_id: "system",
        author_name: "c0mpute",
        content: `${display(user)} opened this room${who.length ? ` with ${who.join(" and ")}` : ""}. ${room.reply_mode === "always" ? "Every message is answered by the AI participants" : "The AI participants answer when @mentioned"}; name one (${room.agents.map((a) => `@${a.id}`).join(", ") || "none yet"}) to ask only that one.`,
      });
      return view({ ...room, role: "owner" });
    },

    get: async (user: RoomUser, roomId: string) => view(await member(user, roomId)),

    async update(user: RoomUser, roomId: string, raw: unknown) {
      const b = obj(raw);
      if (b.agents !== undefined && (!Array.isArray(b.agents) || b.agents.some((x) => typeof x !== "string"))) throw bad("agents: a list of participant ids");
      if (b.reply_mode !== undefined && b.reply_mode !== "always" && b.reply_mode !== "mention") throw bad('reply_mode: "always" or "mention"');
      if (b.name !== undefined && typeof b.name !== "string") throw bad("name: a string");
      if (b.topic !== undefined && typeof b.topic !== "string") throw bad("topic: a string");
      const cur = await member(user, roomId);
      // Only what is being added is checked, so a room keeps a participant that went away later.
      if (Array.isArray(b.agents)) checkAgents((b.agents as string[]).filter((x) => !cur.agents.some((a) => a.id === x)));
      const room = await d.store.update(user.id, roomId, { name: b.name as string | undefined, reply_mode: b.reply_mode as ReplyMode | undefined, agents: b.agents as string[] | undefined, topic: b.topic as string | undefined });
      return view({ ...room, role: "owner" });
    },

    async remove(user: RoomUser, roomId: string) {
      const room = await member(user, roomId);
      if (room.role !== "owner") throw new RoomError(403, "forbidden", "only the person who made the room can delete it");
      if (room.call) await d.call()?.close(room.call.code).catch(() => {});
      return { ok: await d.store.remove(user.id, roomId) };
    },

    /** Join a room of a team you are on. */
    async join(user: RoomUser, roomId: string) {
      const room = await d.store.raw(roomId);
      if (!room || !(await d.grid.role(room.org_id, user.id))) throw new RoomError(404, "not_found", "no such room");
      if (await d.store.addMember(roomId, user.id)) await d.store.post(roomId, { kind: "system", author_id: "system", author_name: "c0mpute", content: `${display(user)} joined.` });
      return view(await member(user, roomId));
    },

    /**
     * Bring the room's whole team in: everyone on the team who is not in the
     * room yet is added. A team owner or admin, or the person who made the room.
     */
    async addTeam(user: RoomUser, roomId: string) {
      const room = await member(user, roomId);
      const role = await d.grid.role(room.org_id, user.id);
      if (room.role !== "owner" && role === "member") throw new RoomError(403, "forbidden", "only the person who made the room, or a team owner or admin, can add the whole team");
      const org = await d.grid.org(room.org_id);
      if (!org) throw new RoomError(404, "not_found", "this room's team no longer exists");
      const team = await d.grid.members(org.owner_id, room.org_id);
      const added: string[] = [];
      for (const m of team) {
        try {
          if (await d.store.addMember(roomId, m.user_id)) added.push(cleanName(m.name, 60) || "someone");
        } catch (e) {
          if (e instanceof RoomError && e.code === "room_full") break;
          throw e;
        }
      }
      if (added.length) await d.store.post(roomId, { kind: "system", author_id: "system", author_name: "c0mpute", content: `${display(user)} added the team ${org.name}: ${added.join(", ")} joined.` });
      return { added: added.length, room: await view(await member(user, roomId)) };
    },

    /** Your teams, with who is on each and who has been invited (invites only for owners and admins). */
    async teams(user: RoomUser) {
      const orgs = await d.grid.orgsFor(user.id);
      return {
        teams: await Promise.all(
          orgs.map(async (o) => ({
            id: o.id,
            name: o.name,
            role: o.role,
            members: (await d.grid.members(user.id, o.id).catch(() => [])).map((m) => ({ user_id: m.user_id, name: m.name, role: m.role })),
            invited: o.role === "member" ? [] : await pendingInvites(o.id, user.id),
          })),
        ),
      };
    },

    /** Make a team you own. Invite people (or your agents) into it by email, then open rooms on it. */
    async createTeam(user: RoomUser, raw: unknown) {
      const name = cleanName(obj(raw).name);
      if (!name) throw bad("name: 1 to 80 characters");
      try {
        const org = await d.grid.createOrg(user.id, name, null);
        return { id: org.id, name: org.name, role: "owner" as const, members: [{ user_id: user.id, name: user.name, role: "owner" as const }], invited: [] };
      } catch (e) {
        if (e instanceof GridError) throw new RoomError(e.status, e.code, e.message);
        throw e;
      }
    },

    async leave(user: RoomUser, roomId: string, target?: string) {
      const who = target || user.id;
      await member(user, roomId);
      const ok = await d.store.removeMember(user.id, roomId, who);
      if (ok) await d.store.post(roomId, { kind: "system", author_id: "system", author_name: "c0mpute", content: who === user.id ? `${display(user)} left.` : `${display(user)} removed someone from the room.` });
      return { ok };
    },

    /** What changed since `after` (a rev), or the latest page; `before` (a seq) pages back. */
    async messages(user: RoomUser, roomId: string, o: { after?: number; before?: number } = {}) {
      const room = await member(user, roomId);
      if (o.before != null) return { messages: await d.store.before(roomId, o.before), rev: null, call: room.call ? { code: room.call.code, dial_in: room.call.dial_in } : null };
      await d.store.failStale(roomId, PENDING_STALE_MS).catch(() => {});
      if (room.call) {
        await pullCall(roomId).catch(() => {});
        await this.tickCall(roomId).catch(() => {});
      }
      const now = await d.store.raw(roomId);
      const r = await d.store.since(roomId, o.after);
      return { ...r, call: now?.call ? { code: now.call.code, dial_in: now.call.dial_in, started_at: now.call.started_at, agents: now.call.agents } : null };
    },

    /**
     * Say something in the room. The AI participants it addresses answer in
     * room order, each one seeing the answers before it; their answers appear
     * as "pending" at once and fill in as they arrive.
     */
    async post(user: RoomUser, roomId: string, raw: unknown) {
      const b = obj(raw);
      const text = typeof b.content === "string" ? b.content.trim() : typeof b.text === "string" ? b.text.trim() : "";
      if (!text) throw bad("content: what to say");
      if (text.length > MAX_MESSAGE_CHARS) throw bad(`content: at most ${MAX_MESSAGE_CHARS} characters`);
      const room = await member(user, roomId);

      // /topic [text]: set (or, with no text, show) the room topic. Any member
      // may set it; it changes the room, posts a notice, and the AIs do not answer.
      const topicCmd = text.match(/^\/topic(?:\s+([\s\S]*))?$/i);
      if (topicCmd) {
        const arg = (topicCmd[1] ?? "").trim();
        if (!arg) {
          const msg = await d.store.post(roomId, {
            kind: "system",
            author_id: "system",
            author_name: "c0mpute",
            content: room.topic ? `Topic: ${room.topic}` : "No topic set. Type /topic <text> to set one.",
            meta: { topic_show: true },
          });
          return { message: msg, pending: [], notice: null };
        }
        const updated = await d.store.setTopic(roomId, arg);
        const msg = await d.store.post(roomId, {
          kind: "system",
          author_id: "system",
          author_name: "c0mpute",
          content: `${display(user)} set the topic: ${updated.topic}`,
          meta: { topic: updated.topic },
        });
        return { message: msg, pending: [], notice: null };
      }

      const who = responders(room.agents, text, room.reply_mode);
      const message = await d.store.post(roomId, { kind: "user", author_id: user.id, author_name: display(user), content: text });

      let notice: RoomMessage | null = null;
      let pending: RoomMessage[] = [];
      if (who.length) {
        let reason = "";
        if (!user.coinpay_sub) reason = `${display(user)} has no billing account, so the AI participants did not answer. Sign in with CoinPay to ask them.`;
        else if (!(await admin(user))) {
          const bal = await d.balance(user).catch(() => null);
          if (bal != null && bal <= 0.01) reason = `${display(user)}'s balance is empty, so the AI participants did not answer. Top it up: ${d.topUpUrl}`;
        }
        if (reason) notice = await d.store.post(roomId, { kind: "system", author_id: "system", author_name: "c0mpute", content: reason, meta: { reason: "insufficient_balance" } });
        else {
          for (const a of who) pending.push(await d.store.post(roomId, { kind: "agent", author_id: a.id, author_name: a.name, content: "", status: "pending", meta: { agent: a.id, reply_to: message.id } }));
          const jobs = who.map((a, i) => [a, pending[i].id] as const);
          d.background(async () => {
            for (const [a, id] of jobs) await answer(room, a, id, user, message.id);
          });
        }
      }
      return { message, pending: pending.map((p) => ({ id: p.id, agent: p.author_id, name: p.author_name })), notice };
    },

    // ── invites ─────────────────────────────────────────────────────────────

    /**
     * Invite someone to the room by email. They are mailed a one-time link;
     * opening it signed in adds them to the room's team and to the room.
     * Team owners and admins invite; the address is only where the link goes.
     */
    async invite(user: RoomUser, roomId: string, raw: unknown) {
      const b = obj(raw);
      const room = await member(user, roomId);
      const org = await d.grid.org(room.org_id);
      if (!org) throw new RoomError(404, "not_found", "this room's team no longer exists");
      if (!d.mailConfigured()) throw new RoomError(503, "mail_unavailable", "email is not set up on this server, so invites cannot be sent");
      let made;
      try {
        made = await d.invites.create(user.id, room.org_id, { email: String(b.email ?? ""), room_id: room.id });
      } catch (e) {
        if (e instanceof GridError) throw new RoomError(e.status, e.code, e.code === "forbidden" ? `only an owner or admin of ${org.name} can invite people to it` : e.message);
        throw e;
      }
      try {
        await d.mail(await renderInviteMail({ to: made.invite.email, site: d.site, token: made.token, inviter: user.name, org: org.name, room: true }));
      } catch (e) {
        console.error("room invite mail", e instanceof Error ? e.message : e);
        await d.invites.revoke(user.id, room.org_id, made.invite.id).catch(() => {});
        throw new RoomError(502, "mail_failed", "the invite email could not be sent; try again");
      }
      const size = await teamSize(room.org_id);
      return {
        invited: made.invite.email,
        resent: made.resent,
        org: { id: org.id, name: org.name },
        expires_at: made.invite.expires_at,
        note: `They join ${org.name} when they accept. Each team member adds ${Math.round(cfg.memberSurcharge * 100)}% to what room usage costs: with them the team is ${size + 1} and the multiplier ${teamMultiplier(size + 1, cfg.memberSurcharge)}x.`,
      };
    },

    /**
     * Invite someone to a team by email, with no room attached. With no team
     * named it is the person's own team, made on first use ("John's Org").
     */
    async inviteToTeam(user: RoomUser, orgId: string | null, raw: unknown) {
      const b = obj(raw);
      if (!d.mailConfigured()) throw new RoomError(503, "mail_unavailable", "email is not set up on this server, so invites cannot be sent");
      const role = b.role === undefined ? "member" : b.role;
      if (role !== "member" && role !== "admin") throw bad('role: "member" or "admin"');
      // Invites are mail we send in someone's name: only a paying account sends them.
      await requireFunds(user, "Inviting people to a team");
      try {
        const org = orgId ? await d.grid.org(orgId) : await d.invites.defaultOrg(user.id, user.name);
        if (!org || !(await d.grid.role(org.id, user.id))) throw new RoomError(404, "not_found", "no such team");
        const made = await d.invites.create(user.id, org.id, { email: String(b.email ?? ""), role });
        try {
          await d.mail(await renderInviteMail({ to: made.invite.email, site: d.site, token: made.token, inviter: user.name, org: org.name, room: false }));
        } catch (e) {
          console.error("team invite mail", e instanceof Error ? e.message : e);
          await d.invites.revoke(user.id, org.id, made.invite.id).catch(() => {});
          throw new RoomError(502, "mail_failed", "the invite email could not be sent; try again");
        }
        return { invited: made.invite.email, resent: made.resent, role, org: { id: org.id, name: org.name }, expires_at: made.invite.expires_at };
      } catch (e) {
        if (e instanceof GridError) throw new RoomError(e.status, e.code, e.message);
        throw e;
      }
    },

    /** A team's invites (owner or admin), without their links. */
    async teamInvites(user: RoomUser, orgId: string) {
      try {
        return { invites: (await d.invites.list(user.id, orgId)).map((i) => ({ id: i.id, email: i.email, role: i.role, state: i.state, created_at: i.created_at, expires_at: i.expires_at, accepted_at: i.accepted_at })) };
      } catch (e) {
        if (e instanceof GridError) throw new RoomError(e.status, e.code, e.message);
        throw e;
      }
    },

    async revokeInvite(user: RoomUser, orgId: string, inviteId: string) {
      try {
        return { ok: await d.invites.revoke(user.id, orgId, inviteId) };
      } catch (e) {
        if (e instanceof GridError) throw new RoomError(e.status, e.code, e.message);
        throw e;
      }
    },

    /** What an invite link is for, shown before sign-in. Never the address it was sent to. */
    invitePreview: (token: string) => d.invites.preview(token),

    /** Use an invite link: join the team, and the room it was sent from. */
    async accept(user: RoomUser, token: string) {
      let r;
      try {
        r = await d.invites.accept(token, user.id);
      } catch (e) {
        if (e instanceof GridError) throw new RoomError(e.status, e.code, e.message);
        throw e;
      }
      let roomId: string | null = null;
      if (r.room_id) {
        const room = await d.store.raw(r.room_id);
        if (room && room.org_id === r.org.id) {
          roomId = room.id;
          if (await d.store.addMember(room.id, user.id).catch(() => false)) await d.store.post(room.id, { kind: "system", author_id: "system", author_name: "c0mpute", content: `${display(user)} joined from an invite.` });
        }
      }
      return { org: { id: r.org.id, name: r.org.name }, role: r.role, room_id: roomId, already_member: r.already_member };
    },

    // ── the call ────────────────────────────────────────────────────────────

    /**
     * Start a call for the room: a group.call room is opened, the room's AI
     * participants that have a voice are dialled in, and any phone numbers
     * given are rung. Everyone else dials the number and keys the code.
     */
    async startCall(user: RoomUser, roomId: string, raw: unknown) {
      const b = obj(raw);
      const room = await member(user, roomId);
      if (room.call) return { ...(await view(room)).call!, already: true };
      const client = d.call();
      if (!client) throw new RoomError(503, "calls_unavailable", "calls are not set up on this server yet");
      const agents = callRoster(room, client);
      if (!agents.length) throw new RoomError(409, "no_voices", client.mode === "say" ? "this room has no AI participant that can answer on a call" : "none of this room's AI participants has a voice for calls yet");
      const phones = Array.isArray(b.phones) ? b.phones.filter((p): p is string => typeof p === "string" && /^\+?[0-9 ().-]{7,20}$/.test(p)).slice(0, 5) : [];
      await requireFunds(user, "A call");

      const members = await d.store.members(roomId);
      const recent = (await d.store.context(roomId, 12)).filter((l) => l.kind !== "system");
      const brief = recent.length ? `Recent chat: ${recent.slice(-6).map((l) => `${l.author_name}: ${l.content.replace(/\s+/g, " ").slice(0, 110)}`).join(". ")}` : "";
      let opened;
      try {
        opened = await client.open(room.name);
      } catch (e) {
        throw new RoomError(e instanceof CallError ? e.status : 502, "call_failed", `the call could not be opened: ${e instanceof Error ? e.message : String(e)}`);
      }
      let dialled: string[] = [];
      const failed: string[] = [];
      if (client.mode === "say") dialled = agents.map((a) => a.id);
      else {
        for (const a of agents) {
          try {
            await client.dialAgent(opened.code, a, { room_name: room.name, asked_by: display(user), people: members.map((m) => cleanName(m.name, 40)).filter(Boolean), brief });
            dialled.push(a.id);
          } catch (e) {
            failed.push(`${a.name} (${e instanceof Error ? e.message : String(e)})`.slice(0, 160));
          }
        }
        if (!dialled.length) {
          await client.close(opened.code).catch(() => {});
          throw new RoomError(502, "call_failed", `no AI participant could be brought onto the call: ${failed.join("; ")}`);
        }
      }
      const rang: string[] = [];
      for (const p of phones) {
        try {
          await client.ringPhone(opened.code, p, "");
          rang.push(p);
        } catch {}
      }
      const call: RoomCall = { code: opened.code, dial_in: opened.dial_in, started_by: user.id, started_at: new Date(ms()).toISOString(), agents: dialled, mode: client.mode, cursor: 0, pulled_at: 0, billed_minutes: 0 };
      await d.store.setCall(roomId, call);
      d.callStarted?.();
      const names = agents.filter((a) => dialled.includes(a.id)).map((a) => a.name);
      await d.store.post(roomId, {
        kind: "system",
        author_id: "system",
        author_name: "c0mpute",
        content: `${display(user)} started a call with ${names.join(" and ")}. Dial ${opened.dial_in || "the group.call number"} and key ${opened.code}#.${rang.length ? ` Ringing ${rang.length} phone${rang.length === 1 ? "" : "s"}.` : ""}${failed.length ? ` Not on the line: ${failed.join("; ")}.` : ""}${client.mode === "say" ? ` To ask a model, say its name and your question ("${names[0]}, what do you think?"); it answers out loud. Say "everyone" to ask them all.` : ""} What is said appears here.`,
        meta: { call: "started", code: opened.code, dial_in: opened.dial_in },
      });
      return { code: call.code, dial_in: call.dial_in, started_at: call.started_at, started_by: call.started_by, agents: dialled, mode: client.mode, already: false, rang, failed };
    },

    /** Anyone in the room can end its call. */
    async stopCall(user: RoomUser, roomId: string) {
      const room = await member(user, roomId);
      if (!room.call) return { ok: false };
      const starter = room.call.started_by === user.id ? user : await d.user(room.call.started_by);
      if (starter) await billCall(room, room.call, starter, true).catch(() => {});
      await endCall(room, `ended by ${display(user)}`);
      return { ok: true };
    },

    /**
     * Every call that is running: mirror its transcript, charge its minutes and
     * close it when it is over. Run on a timer by the server, so a call is
     * billed and ended even when nobody has the room open in a browser.
     */
    async sweepCalls(): Promise<number> {
      const ids = await d.store.onCall();
      for (const id of ids) {
        await pullCall(id, false, 1500).catch(() => {});
        await this.tickCall(id).catch(() => {});
      }
      return ids.length;
    },

    /**
     * Housekeeping for a live call, run when someone reads the room and by the sweeper: charge the
     * minutes that have passed, and end the call when the starter cannot pay,
     * when everyone has hung up, or when it has run too long.
     */
    async tickCall(roomId: string): Promise<void> {
      const room = await d.store.raw(roomId);
      const call = room?.call;
      if (!room || !call) return;
      const minutes = (ms() - Date.parse(call.started_at)) / 60_000;
      if (minutes >= cfg.callMaxMinutes) return endCall(room, `calls end after ${cfg.callMaxMinutes} minutes`);
      if (Math.floor(minutes) > call.billed_minutes) {
        const starter = await d.user(call.started_by);
        if (starter) {
          const r = await billCall(room, call, starter, false);
          const now = (await d.store.raw(roomId))?.call;
          if (now && now.code === call.code) await d.store.setCall(roomId, { ...now, billed_minutes: r.call.billed_minutes });
          if (!r.ok) return endCall({ ...room, call: r.call }, "the balance of the person who started it ran out");
        }
        // Past the first two minutes, an empty line means everyone hung up.
        if (minutes >= 2) {
          const n = await d.call()?.onTheLine(call.code);
          if (n === 0) return endCall(room, "everyone hung up");
        }
      }
    },
  };
}

export type RoomService = ReturnType<typeof createRoomService>;
