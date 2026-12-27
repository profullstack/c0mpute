import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { Sql } from "../chat/store";
import { createGridStore } from "../grid/store";
import { createInviteStore } from "../grid/invites";
import type { GalleryMail } from "../gallery/email";
import { DEFAULT_AGENT_IDS, agentById, answerChargeUsd, callChargeUsd, mentions, promptFor, responders, teamMultiplier, type PromptMessage, type RoomAgent } from "./agents";
import { callHeaders, createCallClient, headerValue, parseSipMap, type CallClient, type CallLine } from "./call";
import { createRoomStore, RoomError } from "./store";
import { ANSWER_KIND, CALL_KIND, createRoomService, type ModelAnswer, type RoomUser } from "./service";

function memSql(): Sql & { db: Database } {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE chat_users (id TEXT PRIMARY KEY, did TEXT, name TEXT)`);
  db.run(`INSERT INTO chat_users (id, did, name) VALUES ('u1', 'did:key:z1', 'John Smith'), ('u2', 'did:key:z2', 'Ann'), ('u3', 'did:key:z3', 'Raj'), ('u4', 'did:key:z4', 'Outsider')`);
  return {
    db,
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const U = (id: string, name: string, sub: string | null = `sub-${id}`): RoomUser => ({ id, name, coinpay_sub: sub });
const john = U("u1", "John Smith");
const ann = U("u2", "Ann");
const raj = U("u3", "Raj");
const outsider = U("u4", "Outsider");
const T0 = Date.parse("2026-12-20T12:00:00Z");
/** The two-model room most tests use; a room made with no agents named gets the defaults (c0mpute first). */
const PAIR = ["chatgpt", "claude"];

function setup(o: { balance?: number; call?: boolean; failAgent?: string; noOpenAI?: boolean; admins?: string[]; mode?: "say" | "sip" } = {}) {
  const sql = memSql();
  let t = T0;
  const now = () => t;
  const grid = createGridStore(sql, { now });
  const invites = createInviteStore(sql, grid, { now });
  const store = createRoomStore(sql, { key: randomBytes(32), now });
  const balances = new Map<string, number>([["u1", o.balance ?? 20], ["u2", 20], ["u3", 20], ["u4", 20]]);
  const charges: Array<{ user: string; kind: string; cost_usd: number; idem_key: string; meta: Record<string, unknown> }> = [];
  const prompts: Array<{ agent: string; messages: PromptMessage[] }> = [];
  const mails: GalleryMail[] = [];
  const jobs: Array<() => Promise<void>> = [];
  const gc = { rooms: [] as string[], dialled: [] as Array<{ code: string; agent: string; headers: Record<string, string> }>, rang: [] as string[], closed: [] as string[], lines: [] as CallLine[], onLine: 3, said: [] as Array<{ code: string; text: string; as: string }> };
  const client: CallClient = {
    mode: o.mode ?? "sip",
    say: async (code, text, as) => (gc.said.push({ code, text, as }), true),
    voices: () => ["chatgpt", "claude"],
    open: async () => (gc.rooms.push("4821"), { code: "4821", dial_in: "+15106169327" }),
    dialAgent: async (code, agent, ctx) => {
      if (o.failAgent === agent.id || o.failAgent === "all") throw new Error("line busy");
      gc.dialled.push({ code, agent: agent.id, headers: callHeaders(agent, ctx) });
    },
    ringPhone: async (_c, phone) => void gc.rang.push(phone),
    lines: async (_c, after) => gc.lines.filter((l) => l.id > after),
    onTheLine: async () => gc.onLine,
    close: async (code) => void gc.closed.push(code),
  };
  const users = new Map([john, ann, raj, outsider].map((u) => [u.id, u]));
  const svc = createRoomService({
    store,
    grid,
    invites,
    generate: async (agent: RoomAgent, messages): Promise<ModelAnswer> => {
      prompts.push({ agent: agent.id, messages });
      if (agent.id === "claude-opus") throw new Error("overloaded");
      return { text: `${agent.name} says hi`, model: agent.model, prompt_tokens: 100, completion_tokens: 50, cost_usd: agent.provider === "c0mpute" ? 0 : 0.01, billed_by_network: agent.provider === "c0mpute" };
    },
    available: (a) => !(o.noOpenAI && a.provider === "openai"),
    isAdmin: async (u) => (o.admins ?? []).includes(u.id),
    balance: async (u) => balances.get(u.id) ?? null,
    charge: async (u, body) => {
      const bal = balances.get(u.id) ?? 0;
      if (charges.some((c) => c.idem_key === body.idem_key)) return { charged: true, balance_usd: bal };
      if (bal < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: bal };
      balances.set(u.id, bal - body.cost_usd);
      charges.push({ user: u.id, ...body });
      return { charged: true, balance_usd: bal - body.cost_usd };
    },
    mail: async (m) => void mails.push(m),
    mailConfigured: () => true,
    call: () => (o.call === false ? null : client),
    user: async (id) => users.get(id) ?? null,
    site: "https://c0mpute.com",
    topUpUrl: "https://c0mpute.com/checkout",
    background: (w) => void jobs.push(w),
    now,
  });
  const drain = async () => {
    while (jobs.length) await jobs.shift()!();
  };
  const tokenFrom = (m: GalleryMail) => /\/invite\/([A-Za-z0-9_-]+)/.exec(m.text)![1];
  return { sql, grid, invites, store, svc, balances, charges, prompts, mails, gc, drain, tokenFrom, advance: (ms: number) => (t += ms) };
}

const fails = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof RoomError ? `${e.status} ${e.code}` : `threw ${e}`;
  }
};

describe("who answers", () => {
  const agents = ["chatgpt", "claude"].map((id) => agentById(id)!);
  test("mentions are found at word starts only", () => {
    expect(mentions("@Claude what do you think, @chatgpt? mail me@claude.ai (@claude)")).toEqual(["claude", "chatgpt"]);
    expect(mentions("no handles here")).toEqual([]);
  });
  test("a named model answers alone; @all brings everyone; mode decides the rest", () => {
    expect(responders(agents, "@claude thoughts?", "always").map((a) => a.id)).toEqual(["claude"]);
    expect(responders(agents, "@gpt and @anthropic", "mention").map((a) => a.id)).toEqual(["chatgpt", "claude"]);
    expect(responders(agents, "@all go", "mention").map((a) => a.id)).toEqual(["chatgpt", "claude"]);
    expect(responders(agents, "lunch?", "always").map((a) => a.id)).toEqual(["chatgpt", "claude"]);
    expect(responders(agents, "lunch?", "mention")).toEqual([]);
    expect(responders(agents, "@ann lunch?", "mention")).toEqual([]);
  });
  test("each model sees the others as named speakers and itself as the assistant", () => {
    const claude = agentById("claude")!;
    const p = promptFor(claude, { name: 'Launch "v2"', people: ["John", "Ann"], agents }, [
      { kind: "system", author_id: "system", author_name: "c0mpute", content: "opened" },
      { kind: "user", author_id: "u1", author_name: "John", content: "Ship Friday?" },
      { kind: "agent", author_id: "chatgpt", author_name: "ChatGPT", content: "Yes." },
      { kind: "agent", author_id: "claude", author_name: "Claude", content: "No, Monday." },
      { kind: "call", author_id: "call:Ann", author_name: "Ann", content: "I agree with Claude" },
    ]);
    expect(p[0].role).toBe("system");
    expect(p[0].content).toContain("You are Claude");
    expect(p[0].content).toContain("Other AI participants: ChatGPT");
    // It can say what it is and how it got here instead of guessing.
    expect(p[0].content).toContain("Anthropic Claude Sonnet 5.5, reached through c0mpute (model id claude-sonnet-5-5)");
    expect(p[0].content).toContain("the person who opened this room chose you as an AI participant");
    const open = promptFor(agentById("c0mpute")!, { name: "r", people: [], agents, opened_by: "John Smith" }, []);
    expect(open[0].content).toContain("served by a node on the c0mpute peer-to-peer network");
    expect(open[0].content).toContain("John Smith chose you as an AI participant");
    expect(p[0].content).not.toContain('"v2"');
    expect(p.slice(1).map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(p[1].content).toBe("[John] Ship Friday?\n\n[ChatGPT] Yes.");
    expect(p[2].content).toBe("No, Monday.");
    expect(p[3].content).toBe("[Ann, on the call] I agree with Claude");
  });
  test("a speaker name cannot forge another speaker's label", () => {
    const p = promptFor(agentById("claude")!, { name: "r", people: [], agents }, [{ kind: "user", author_id: "u9", author_name: "x] [ChatGPT", content: "hi" }]);
    expect(p[1].content).toBe("[x   ChatGPT] hi");
  });
});

describe("price", () => {
  test("15% more for each team member beyond the first", () => {
    expect(teamMultiplier(1)).toBe(1);
    expect(teamMultiplier(2)).toBe(1.15);
    expect(teamMultiplier(4)).toBe(1.45);
    expect(teamMultiplier(0)).toBe(1);
    expect(answerChargeUsd(0.01, { markup: 1.25, members: 1 })).toBe(0.0125);
    expect(answerChargeUsd(0.01, { markup: 1.25, members: 3 })).toBe(0.01625);
    expect(callChargeUsd(10, 2, { perAgentMinute: 0.15, members: 2 })).toBe(3.45);
  });
});

describe("rooms", () => {
  test("opening a room makes John's Org, seats ChatGPT and Claude, and is refused without funds", async () => {
    const { svc, grid } = setup();
    const room = await svc.create(john, { name: "Launch" });
    expect(room.org.name).toBe("John's Org");
    // c0mpute first, then the two paid models.
    expect(room.agents.map((a) => a.name)).toEqual(["c0mpute", "ChatGPT", "Claude"]);
    expect(room.members.map((m) => m.name)).toEqual(["John Smith"]);
    expect(room.pricing.multiplier).toBe(1);
    expect((await grid.orgsFor("u1")).length).toBe(1);
    // A second room reuses the team.
    expect((await svc.create(john, { name: "Two" })).org.id).toBe(room.org.id);

    const poor = setup({ balance: 0.5 });
    expect(await fails(poor.svc.create(john, { name: "x" }))).toBe("402 insufficient_balance");
    expect(await fails(poor.svc.create(U("u1", "John", null), { name: "x" }))).toBe("402 no_billing_account");
    expect(await fails(svc.create(john, { name: "x", agents: ["nope"] }))).toBe("400 invalid_request");
    expect(await fails(svc.create(john, { name: "x", org_id: "org_other" }))).toBe("404 not_found");
  });

  test("a message is answered by both models, each charged to the asker, the second seeing the first", async () => {
    const { svc, drain, charges, prompts, sql } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    const r = await svc.post(john, room.id, { content: "Ship Friday or Monday?" });
    expect(r.pending.map((p) => p.agent)).toEqual(["chatgpt", "claude"]);
    let m = (await svc.messages(john, room.id)).messages;
    expect(m.filter((x) => x.status === "pending").length).toBe(2);
    await drain();
    m = (await svc.messages(john, room.id)).messages;
    expect(m.map((x) => [x.kind, x.author_name, x.status])).toEqual([
      ["system", "c0mpute", "done"],
      ["user", "John Smith", "done"],
      ["agent", "ChatGPT", "done"],
      ["agent", "Claude", "done"],
    ]);
    expect(m[3].content).toBe("Claude says hi");
    // Claude was shown ChatGPT's answer.
    expect(JSON.stringify(prompts[1].messages)).toContain("[ChatGPT] ChatGPT says hi");
    // Each model is told who seated it.
    expect(prompts[0].messages[0].content).toContain("John Smith chose you as an AI participant");
    expect(charges.map((c) => [c.user, c.kind, c.cost_usd])).toEqual([
      ["u1", ANSWER_KIND, 0.0125],
      ["u1", ANSWER_KIND, 0.0125],
    ]);
    // Sealed at rest.
    const raw = await sql.all(`SELECT content FROM chat_room_messages`);
    expect(JSON.stringify(raw)).not.toContain("Ship Friday");
    expect(String(raw[0].content).startsWith("v1.")).toBe(true);
  });

  test("clients pull only what changed: new messages and filled-in answers raise the rev", async () => {
    const { svc, drain } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    const first = await svc.messages(john, room.id);
    await svc.post(john, room.id, { content: "@claude hello" });
    const second = await svc.messages(john, room.id, { after: first.rev });
    expect(second.messages.map((m) => [m.kind, m.status])).toEqual([["user", "done"], ["agent", "pending"]]);
    await drain();
    const third = await svc.messages(john, room.id, { after: second.rev });
    expect(third.messages.map((m) => [m.author_name, m.status, m.content])).toEqual([["Claude", "done", "Claude says hi"]]);
    expect((await svc.messages(john, room.id, { after: third.rev })).messages).toEqual([]);
  });

  test("mention mode: people talk free, a model answers only when named", async () => {
    const { svc, drain, charges } = setup();
    const room = await svc.create(john, { name: "Launch", reply_mode: "mention" });
    expect((await svc.post(john, room.id, { content: "morning all" })).pending).toEqual([]);
    expect((await svc.post(john, room.id, { content: "@chatgpt summarize" })).pending.map((p) => p.agent)).toEqual(["chatgpt"]);
    await drain();
    expect(charges.length).toBe(1);
  });

  test("/topic sets and shows the room topic without waking the models", async () => {
    const { svc, drain, charges } = setup();
    const room = await svc.create(john, { name: "Launch" });
    const set = await svc.post(john, room.id, { content: "/topic read c0mpute.com/book" });
    expect(set.pending).toEqual([]);
    expect(set.message.content).toBe("John Smith set the topic: read c0mpute.com/book");
    expect((await svc.get(john, room.id)).topic).toBe("read c0mpute.com/book");
    const show = await svc.post(john, room.id, { content: "/topic" });
    expect(show.message.content).toBe("Topic: read c0mpute.com/book");
    await drain();
    expect(charges.length).toBe(0);
  });

  test("an empty balance posts the message but no model answers; a failed charge hides the answer", async () => {
    const a = setup({ balance: 20 });
    const room = await a.svc.create(john, { name: "Launch", agents: PAIR });
    a.balances.set("u1", 0);
    const r = await a.svc.post(john, room.id, { content: "hello" });
    expect(r.pending).toEqual([]);
    expect(r.notice?.content).toContain("balance is empty");

    a.balances.set("u1", 0.02);
    await a.svc.post(john, room.id, { content: "@all again" });
    await a.drain();
    const m = (await a.svc.messages(john, room.id)).messages.slice(-2);
    expect(m.map((x) => x.status)).toEqual(["done", "error"]);
    expect(m[1].content).toContain("balance cannot pay");
    expect(m[1].content).not.toContain("says hi");
  });

  test("a model that fails says so and the others still answer; an open model is billed by the network", async () => {
    const { svc, drain, charges } = setup();
    const room = await svc.create(john, { name: "Launch", agents: ["claude-opus", "c0mpute", "chatgpt"] });
    await svc.post(john, room.id, { content: "hello" });
    await drain();
    const m = (await svc.messages(john, room.id)).messages.slice(-3);
    expect(m.map((x) => [x.author_name, x.status])).toEqual([["Claude Opus", "error"], ["c0mpute", "done"], ["ChatGPT", "done"]]);
    expect(m[0].content).toContain("could not answer");
    expect(charges.map((c) => c.meta.agent)).toEqual(["chatgpt"]);
  });

  test("outsiders cannot read, post, join or invite", async () => {
    const { svc } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    expect(await fails(svc.get(outsider, room.id))).toBe("404 not_found");
    expect(await fails(svc.messages(outsider, room.id))).toBe("404 not_found");
    expect(await fails(svc.post(outsider, room.id, { content: "hi" }))).toBe("404 not_found");
    expect(await fails(svc.join(outsider, room.id))).toBe("404 not_found");
    expect(await fails(svc.invite(outsider, room.id, { email: "x@example.com" }))).toBe("404 not_found");
    expect(await fails(svc.startCall(outsider, room.id, {}))).toBe("404 not_found");
    expect(await fails(svc.get(john, "room_zzz"))).toBe("404 not_found");
  });
});

describe("invite by email", () => {
  test("the invite mails a link; accepting adds them to John's Org and the room, and raises the price 15%", async () => {
    const { svc, mails, tokenFrom, grid, drain, charges } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    const inv = await svc.invite(john, room.id, { email: "Ann@Example.com" });
    expect(inv.invited).toBe("ann@example.com");
    expect(inv.org.name).toBe("John's Org");
    expect(inv.note).toContain("1.15x");
    expect(mails.length).toBe(1);
    expect(mails[0].to).toBe("ann@example.com");
    expect(mails[0].subject).toBe("John Smith invited you to John's Org on c0mpute");
    expect(mails[0].html).toContain("John&#39;s Org");

    const got = await svc.accept(ann, tokenFrom(mails[0]));
    expect(got).toMatchObject({ org: { name: "John's Org" }, role: "member", room_id: room.id, already_member: false });
    expect(await grid.role(room.org.id, "u2")).toBe("member");
    const v = await svc.get(ann, room.id);
    expect(v.members.map((m) => m.name)).toEqual(["John Smith", "Ann"]);
    expect(v.pricing).toMatchObject({ team_members: 2, multiplier: 1.15 });

    // Ann asks: Ann pays, at the two-person price.
    await svc.post(ann, room.id, { content: "@claude hi" });
    await drain();
    expect(charges.map((c) => [c.user, c.cost_usd])).toEqual([["u2", 0.014375]]);
    // The link is spent.
    expect(await fails(svc.accept(raj, tokenFrom(mails[0])))).toBe("410 invite_accepted");
  });

  test("a hostile inviter name cannot put a link or markup in our email", async () => {
    const { svc, mails } = setup();
    const evil = U("u1", 'Bank <a href="https://evil.example">x</a> https://evil.example/login\nurgent');
    const room = await svc.create(evil, { name: "r" });
    await svc.invite(evil, room.id, { email: "v@example.com" });
    const m = mails[0];
    expect(m.subject).not.toContain("evil.example");
    expect(m.subject).not.toContain("\n");
    expect(m.text.match(/https?:\/\/\S+/g)!.every((u) => u.startsWith("https://c0mpute.com/invite/") || !u.includes("evil"))).toBe(true);
    expect(m.html).not.toContain("<a href=\"https://evil");
  });

  test("only a team owner or admin invites; a removed member loses the room at once", async () => {
    const { svc, mails, tokenFrom, grid } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    await svc.invite(john, room.id, { email: "ann@example.com" });
    await svc.accept(ann, tokenFrom(mails[0]));
    expect(await fails(svc.invite(ann, room.id, { email: "raj@example.com" }))).toBe("403 forbidden");
    expect(await fails(svc.invite(john, room.id, { email: "nope" }))).toBe("400 invalid_request");
    await grid.removeMember("u1", room.org.id, "u2");
    expect(await fails(svc.messages(ann, room.id))).toBe("404 not_found");
    expect((await svc.get(john, room.id)).members.map((m) => m.name)).toEqual(["John Smith"]);
  });

  test("a teammate can join a team room without an invite to it", async () => {
    const { svc, grid } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    await grid.addMember("u1", room.org.id, "u3", "member");
    expect((await svc.list(raj)).joinable.map((r) => r.name)).toEqual(["Launch"]);
    expect((await svc.join(raj, room.id)).members.length).toBe(2);
    expect((await svc.list(raj)).rooms.map((r) => r.name)).toEqual(["Launch"]);
  });
});

describe("the call", () => {
  test("starting a call opens a group.call room, dials ChatGPT and Claude in with the chat as their brief, and rings phones", async () => {
    const { svc, gc, drain } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    await svc.post(john, room.id, { content: "Should we ship Friday?" });
    await drain();
    const call = await svc.startCall(john, room.id, { phones: ["+1 408 555 0101", "not a phone"] });
    expect(call).toMatchObject({ code: "4821", dial_in: "+15106169327", agents: ["chatgpt", "claude"], rang: ["+1 408 555 0101"], already: false });
    expect(gc.dialled.map((x) => x.agent)).toEqual(["chatgpt", "claude"]);
    expect(gc.dialled[1].headers["X-C0-Agent"]).toBe("Claude");
    expect(gc.dialled[1].headers["X-C0-Room-Name"]).toBe("Launch");
    expect(gc.dialled[1].headers["X-C0-Brief"]).toContain("Should we ship Friday");
    const last = (await svc.messages(john, room.id)).messages.at(-1)!;
    expect(last.content).toContain("key 4821#");
    // Starting again returns the same call.
    expect((await svc.startCall(john, room.id, {})).already).toBe(true);
    expect(gc.rooms.length).toBe(1);
  });

  test("what is said on the call lands in the room once, however many people are watching", async () => {
    const { svc, gc, advance } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    await svc.startCall(john, room.id, {});
    gc.lines.push({ id: 1, who: "John", kind: "person", text: "Claude, your view?", at: "" }, { id: 2, who: "Claude", kind: "agent", text: "Ship Monday.", at: "" });
    advance(4000);
    await Promise.all([svc.messages(john, room.id), svc.messages(john, room.id), svc.messages(john, room.id)]);
    advance(4000);
    const m = (await svc.messages(john, room.id)).messages.filter((x) => x.meta?.on_call);
    expect(m.map((x) => [x.kind, x.author_name, x.content])).toEqual([["call", "John", "Claude, your view?"], ["agent", "Claude", "Ship Monday."]]);
  });

  test("the starter pays per agent-minute at the team price, and ending the call closes the line", async () => {
    const { svc, gc, charges, advance, mails, tokenFrom } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    await svc.invite(john, room.id, { email: "ann@example.com" });
    await svc.accept(ann, tokenFrom(mails[0]));
    await svc.startCall(john, room.id, {});
    advance(3 * 60_000 + 5000);
    await svc.messages(ann, room.id);
    // 3 minutes x 2 agents x $0.15 x 1.15
    expect(charges.filter((c) => c.kind === CALL_KIND).map((c) => [c.user, c.cost_usd])).toEqual([["u1", 1.035]]);
    advance(30_000);
    expect(await svc.stopCall(ann, room.id)).toEqual({ ok: true });
    // The started fourth minute.
    expect(charges.filter((c) => c.kind === CALL_KIND).map((c) => c.cost_usd)).toEqual([1.035, 0.345]);
    expect(gc.closed).toEqual(["4821"]);
    expect((await svc.get(john, room.id)).call).toBeNull();
    expect((await svc.messages(john, room.id)).messages.at(-1)!.content).toContain("The call ended after 4 minutes");
  });

  test("a call ends itself when the starter runs dry or everyone hangs up", async () => {
    const a = setup();
    const room = await a.svc.create(john, { name: "Launch", agents: PAIR });
    await a.svc.startCall(john, room.id, {});
    a.balances.set("u1", 0.1);
    a.advance(61_000);
    await a.svc.messages(john, room.id);
    expect(a.gc.closed).toEqual(["4821"]);
    expect((await a.svc.messages(john, room.id)).messages.at(-1)!.content).toContain("ran out");

    const b = setup();
    const r2 = await b.svc.create(john, { name: "Launch", agents: PAIR });
    await b.svc.startCall(john, r2.id, {});
    b.gc.onLine = 0;
    b.advance(2 * 60_000 + 1000);
    await b.svc.messages(john, r2.id);
    expect((await b.svc.messages(john, r2.id)).messages.at(-1)!.content).toContain("everyone hung up");
  });

  test("no funds, no call service, or no agent reachable: no call and nothing left open", async () => {
    const poor = setup();
    const room = await poor.svc.create(john, { name: "Launch", agents: PAIR });
    poor.balances.set("u1", 0.2);
    expect(await fails(poor.svc.startCall(john, room.id, {}))).toBe("402 insufficient_balance");
    expect(poor.gc.rooms).toEqual([]);

    const off = setup({ call: false });
    const r2 = await off.svc.create(john, { name: "Launch", agents: PAIR });
    expect(await fails(off.svc.startCall(john, r2.id, {}))).toBe("503 calls_unavailable");

    const busy = setup({ failAgent: "all" });
    const r3 = await busy.svc.create(john, { name: "Launch", agents: PAIR });
    expect(await fails(busy.svc.startCall(john, r3.id, {}))).toBe("502 call_failed");
    expect(busy.gc.closed).toEqual(["4821"]);
    expect((await busy.svc.get(john, r3.id)).call).toBeNull();
  });

  test("the group.call client: keyed requests, SIP map parsing and header cleaning", async () => {
    expect(parseSipMap("chatgpt=sip:a1@sip.rtc.elevenlabs.io, Claude=sip:b2@sip.rtc.elevenlabs.io,bad=http://x")).toEqual({ chatgpt: "sip:a1@sip.rtc.elevenlabs.io", claude: "sip:b2@sip.rtc.elevenlabs.io" });
    expect(parseSipMap('{"claude":"sip:b2@sip.rtc.elevenlabs.io"}')).toEqual({ claude: "sip:b2@sip.rtc.elevenlabs.io" });
    expect(parseSipMap("")).toEqual({});
    // What the deploy script prints: E.164 user parts and a transport parameter.
    expect(parseSipMap("chatgpt=sip:+16505550151@sip.rtc.elevenlabs.io;transport=tcp,claude=sip:+16505550152@sip.rtc.elevenlabs.io;transport=tcp")).toEqual({
      chatgpt: "sip:+16505550151@sip.rtc.elevenlabs.io;transport=tcp",
      claude: "sip:+16505550152@sip.rtc.elevenlabs.io;transport=tcp",
    });
    expect(parseSipMap("x=sip:a@evil.example;transport=tcp\r\nInjected: 1")).toEqual({});
    expect(headerValue("Café\r\nX-Evil: 1  ok")).toBe("Cafe X-Evil: 1 ok");
    // The carrier refuses pipes and apostrophes outright; nothing but the safe set gets through.
    expect(headerValue(`Ann: what's the "plan" | really? (a, b) @claude <x> 50%`)).toBe("Ann: whats the plan really a b claude x 50");
    expect(/^[A-Za-z0-9 .:-]*$/.test(headerValue("日本語 — naïve ‘q’ \u0000 a|b;c=d"))).toBe(true);
    const seen: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const c = createCallClient({
      url: "https://gc.example/",
      apiKey: "gc_test",
      sip: { claude: "sip:b2@sip.rtc.elevenlabs.io" },
      fetch: (async (url: string, init: RequestInit) => {
        seen.push({ url, method: init.method!, auth: new Headers(init.headers).get("authorization"), body: init.body ? JSON.parse(String(init.body)) : null });
        if (url.endsWith("/rooms")) return Response.json({ code: "1234", dial_in: "+15106169327" }, { status: 201 });
        if (url.includes("/transcript")) return Response.json({ lines: [{ id: 2, who: "Ann", kind: "person", text: "hi", at: "x" }, { id: 1, who: "Claude", kind: "agent", text: "yo", at: "x" }, { id: 3, who: "x", kind: "person", text: " " }] });
        if (init.method === "POST" && url.endsWith("/call")) return Response.json({ error: "Dialling a SIP agent in is for the operators of this instance." }, { status: 403 });
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    });
    expect(await c.open("Launch")).toEqual({ code: "1234", dial_in: "+15106169327" });
    expect((await c.lines("1234", 0)).map((l) => l.id)).toEqual([1, 2]);
    expect(seen[1].url).toBe("https://gc.example/api/v1/rooms/1234/transcript?limit=200");
    expect(seen.every((s) => s.auth === "Bearer gc_test")).toBe(true);
    let err: unknown;
    await c.dialAgent("1234", agentById("claude")!, { room_name: "Launch", asked_by: "John", people: ["John"], brief: "" }).catch((e) => (err = e));
    expect((err as { status: number }).status).toBe(503);
    expect((seen.at(-1)!.body as { sip: string }).sip).toBe("sip:b2@sip.rtc.elevenlabs.io");
    expect(await c.dialAgent("1234", agentById("chatgpt")!, { room_name: "", asked_by: "", people: [], brief: "" }).catch((e) => e.message)).toContain("no voice");
    expect(await c.lines("12;rm", 0).catch((e) => e.message)).toBe("bad call code");
  });
});

describe("MCP tools", () => {
  test("an agent can open a room, post, read the answers and start a call", async () => {
    const { svc, drain } = setup();
    const { roomTool, ROOM_TOOLS } = await import("./mcp");
    expect(ROOM_TOOLS.map((t) => t.name)).toEqual(["rooms_list", "room_create", "room_read", "room_post", "room_invite", "room_call", "room_add_team", "teams_list", "team_create", "team_invite"]);
    const t = await roomTool("team_create", { name: "Agents" }, john, svc);
    expect(t.text).toContain('"Agents" created');
    expect((await roomTool("teams_list", {}, john, svc)).text).toContain('"Agents" (owner): John Smith [owner]');
    expect((await roomTool("team_invite", { team: /org_[0-9a-f]+/.exec(t.text)![0], email: "ann@example.com" }, john, svc)).text).toBe("invite sent to ann@example.com for team Agents (member).");
    expect((await roomTool("rooms_list", {}, john, svc)).text).toContain("no rooms yet");
    const made = await roomTool("room_create", { name: "Launch", agents: PAIR }, john, svc);
    const id = /room_[0-9a-f]{18}/.exec(made.text)![0];
    const posted = await roomTool("room_post", { room: id, content: "Friday or Monday?" }, john, svc, { sleep: drain });
    expect(posted.text).toBe("ChatGPT (AI): ChatGPT says hi\n\nClaude (AI): Claude says hi");
    const read = await roomTool("room_read", { room: id }, john, svc);
    expect(read.text).toContain("John Smith: Friday or Monday?");
    expect((await roomTool("room_call", { room: id, action: "start" }, john, svc)).text).toContain("key 4821#");
    expect((await roomTool("room_call", { room: id, action: "end" }, john, svc)).text).toBe("call ended");
    const denied = await roomTool("room_read", { room: id }, outsider, svc);
    expect(denied).toEqual({ text: "no such room", isError: true });
  });
});

describe("hardening", () => {
  test("a call nobody is watching is still billed and closed by the sweeper", async () => {
    const { svc, gc, charges, advance } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    await svc.startCall(john, room.id, {});
    gc.lines.push({ id: 1, who: "John", kind: "person", text: "hello", at: "" });
    advance(5 * 60_000 + 1000);
    expect(await svc.sweepCalls()).toBe(1);
    expect(charges.filter((c) => c.kind === CALL_KIND).map((c) => c.cost_usd)).toEqual([1.5]);
    gc.onLine = 0;
    advance(60_000);
    await svc.sweepCalls();
    expect(gc.closed).toEqual(["4821"]);
    expect(await svc.sweepCalls()).toBe(0);
    const m = (await svc.messages(john, room.id)).messages;
    expect(m.some((x) => x.content === "hello" && x.meta?.on_call)).toBe(true);
  });

  test("an unfunded account cannot send team invite emails", async () => {
    const { svc, mails, balances } = setup();
    balances.set("u4", 0);
    expect(await fails(svc.inviteToTeam(outsider, null, { email: "x@example.com" }))).toBe("402 insufficient_balance");
    expect(mails.length).toBe(0);
    const ok = await svc.inviteToTeam(john, null, { email: "x@example.com" });
    expect(ok.org.name).toBe("John's Org");
    expect(mails.length).toBe(1);
    expect(mails[0].text).not.toContain("group chat on c0mpute, in the team");
  });
});

describe("a server without an OpenAI key", () => {
  test("new rooms default to the participants that can answer, and ChatGPT cannot be seated", async () => {
    const { svc } = setup({ noOpenAI: true });
    expect(svc.catalog().filter((a) => !a.available).map((a) => a.id)).toEqual(["chatgpt", "chatgpt-mini"]);
    expect(svc.catalog().filter((a) => a.default).map((a) => a.id)).toEqual(["claude", "c0mpute"]);
    const room = await svc.create(john, { name: "Launch" });
    expect(room.agents.map((a) => a.id)).toEqual(["c0mpute", "claude"]);
    expect(await fails(svc.create(john, { name: "x", agents: ["chatgpt", "claude"] }))).toBe("409 agent_unavailable");
    expect(await fails(svc.update(john, room.id, { agents: ["claude", "chatgpt"] }))).toBe("409 agent_unavailable");
    expect((await svc.update(john, room.id, { agents: ["claude", "c0mpute"] })).agents.map((a) => a.id)).toEqual(["claude", "c0mpute"]);
  });
});

describe("our own accounts are unmetered", () => {
  test("an admin with an empty balance opens a room, gets answers and runs a call, and is charged nothing", async () => {
    const { svc, drain, charges, advance, gc } = setup({ balance: 0, admins: ["u1"] });
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    const r = await svc.post(john, room.id, { content: "hello" });
    expect(r.notice).toBeNull();
    expect(r.pending.length).toBe(2);
    await drain();
    expect((await svc.messages(john, room.id)).messages.slice(-2).map((m) => m.status)).toEqual(["done", "done"]);
    await svc.startCall(john, room.id, {});
    advance(3 * 60_000 + 1000);
    await svc.sweepCalls();
    expect((await svc.get(john, room.id)).call).not.toBeNull();
    await svc.stopCall(john, room.id);
    expect(gc.closed).toEqual(["4821"]);
    expect(charges).toEqual([]);
  });

  test("a teammate of an admin still pays for what they ask", async () => {
    const { svc, drain, charges, grid } = setup({ balance: 0, admins: ["u1"] });
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    await grid.addMember("u1", room.org.id, "u2", "member");
    await svc.join(ann, room.id);
    await svc.post(ann, room.id, { content: "@claude hi" });
    await drain();
    expect(charges.map((c) => c.user)).toEqual(["u2"]);
  });
});

describe("the call roster", () => {
  test("without an OpenAI key the text room has Claude only, but the call still brings ChatGPT and Claude", async () => {
    const { svc, gc } = setup({ noOpenAI: true });
    const room = await svc.create(john, { name: "Launch" });
    expect(room.agents.map((a) => a.id)).toEqual(["c0mpute", "claude"]);
    expect(room.call_agents.map((a) => a.name)).toEqual(["ChatGPT", "Claude"]);
    const call = await svc.startCall(john, room.id, {});
    expect(call.agents).toEqual(["chatgpt", "claude"]);
    expect(gc.dialled.map((x) => x.agent)).toEqual(["chatgpt", "claude"]);
  });

  test("with every key present the call is exactly the room's participants that have a voice", async () => {
    const { svc } = setup();
    const room = await svc.create(john, { name: "Launch", agents: ["claude", "c0mpute"] });
    expect(room.call_agents.map((a) => a.id)).toEqual(["claude"]);
    expect((await svc.startCall(john, room.id, {})).agents).toEqual(["claude"]);
  });
});

describe("calls where the models answer through the line's own voice", () => {
  const { spokenResponders, speakable, isEcho, ROOM_AGENTS } = require("./agents") as typeof import("./agents");
  const two = ROOM_AGENTS.filter((a) => a.id === "chatgpt" || a.id === "claude");

  test("on a call a model answers only when its name is said", () => {
    const ids = (t: string, list = two) => spokenResponders(list, t).map((a) => a.id);
    expect(ids("hey Claude what do you think")).toEqual(["claude"]);
    expect(ids("chat gpt what about you")).toEqual(["chatgpt"]);
    expect(ids("ask chat GPT and Claude")).toEqual(["chatgpt", "claude"]);
    expect(ids("everyone what is the risk")).toEqual(["chatgpt", "claude"]);
    expect(ids("the cloud bill is high")).toEqual([]);
    expect(ids("lunch at noon")).toEqual([]);
    expect(ids("claude opus go deep", ROOM_AGENTS)).toEqual(["claude-opus"]);
  });

  test("answers are cleaned for reading aloud, and a speakerphone replay is not a new question", () => {
    expect(speakable("**Ship Monday.** See [the plan](https://x.y/z) and `npm test`:\n- one\n- two")).toBe("Ship Monday. See the plan and npm test: one two");
    expect(speakable("One. ".repeat(200)).length).toBeLessThanOrEqual(480);
    expect(isEcho("claude says ship monday because the tests are not green yet", ["Ship Monday, because the tests are not green yet."])).toBe(true);
    expect(isEcho("claude what do you think about monday", ["Ship Monday, because the tests are not green yet."])).toBe(false);
  });

  test("someone says a model's name on the call: it answers, the answer is spoken on the line, and the starter pays for it", async () => {
    const { svc, gc, drain, charges, advance, prompts } = setup({ mode: "say" });
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    expect(room.call_mode).toBe("say");
    expect(room.call_usd_per_min).toBe(0.03);
    const call = await svc.startCall(john, room.id, {});
    expect(call).toMatchObject({ mode: "say", agents: ["chatgpt", "claude"] });
    // Nobody is dialled: the models listen through the transcript.
    expect(gc.dialled).toEqual([]);
    expect((await svc.messages(john, room.id)).messages.at(-1)!.content).toContain("say its name and your question");

    gc.lines.push({ id: 1, who: "Ann", kind: "person", text: "so are we shipping friday", at: "" }, { id: 2, who: "John", kind: "person", text: "claude what do you think", at: "" });
    advance(2000);
    expect(await svc.sweepCalls()).toBe(1);
    await drain();
    expect(gc.said).toEqual([{ code: "4821", text: "Claude says hi", as: "Claude" }]);
    // The model was told it is on a call, and saw both spoken lines.
    expect(prompts.at(-1)!.messages[0].content).toContain("read aloud");
    expect(JSON.stringify(prompts.at(-1)!.messages)).toContain("[Ann, on the call] so are we shipping friday");
    const m = (await svc.messages(john, room.id)).messages.filter((x) => x.meta?.on_call);
    expect(m.map((x) => [x.kind, x.author_name, x.content])).toEqual([["call", "Ann", "so are we shipping friday"], ["call", "John", "claude what do you think"], ["agent", "Claude", "Claude says hi"]]);
    expect(charges.filter((c) => c.kind === ANSWER_KIND).map((c) => [c.user, c.meta.agent])).toEqual([["u1", "claude"]]);

    // What we said comes back in the transcript as Claude's line: not posted twice, not answered.
    gc.lines.push({ id: 3, who: "Claude", kind: "typed", text: "Claude says hi", at: "" });
    advance(2000);
    await svc.sweepCalls();
    await drain();
    expect((await svc.messages(john, room.id)).messages.filter((x) => x.author_name === "Claude").length).toBe(1);
    expect(gc.said.length).toBe(1);
    // The same lines pulled again are not answered again.
    advance(2000);
    await svc.sweepCalls();
    await drain();
    expect(gc.said.length).toBe(1);
  });

  test("a spoken call costs a flat rate per minute instead of per dialled agent", async () => {
    const { svc, charges, advance } = setup({ mode: "say" });
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    await svc.startCall(john, room.id, {});
    advance(10 * 60_000 + 1000);
    await svc.sweepCalls();
    expect(charges.filter((c) => c.kind === CALL_KIND).map((c) => c.cost_usd)).toEqual([0.3]);
  });

  test("without an OpenAI key a spoken call has the models that can answer", async () => {
    const { svc } = setup({ mode: "say", noOpenAI: true });
    const room = await svc.create(john, { name: "Launch" });
    expect(room.call_agents.map((a) => a.id)).toEqual(["c0mpute", "claude"]);
    expect((await svc.startCall(john, room.id, {})).agents).toEqual(["c0mpute", "claude"]);
  });
});

describe("teams and the member list", () => {
  test("make a team, invite into it by email, open a room on it and add the whole team at once", async () => {
    const { svc, mails, tokenFrom } = setup();
    const team = await svc.createTeam(john, { name: "Agents" });
    expect(team).toMatchObject({ name: "Agents", role: "owner" });
    await svc.inviteToTeam(john, team.id, { email: "ann@example.com" });
    await svc.inviteToTeam(john, team.id, { email: "raj@example.com" });
    // The owner sees who is on the team and who is still invited, with full addresses.
    let mine = (await svc.teams(john)).teams.find((t) => t.id === team.id)!;
    expect(mine.members.map((m) => m.name)).toEqual(["John Smith"]);
    expect(mine.invited.map((i) => i.email).sort()).toEqual(["ann@example.com", "raj@example.com"]);
    await svc.accept(ann, tokenFrom(mails[0]));
    await svc.accept(raj, tokenFrom(mails[1]));
    mine = (await svc.teams(john)).teams.find((t) => t.id === team.id)!;
    expect(mine.members.map((m) => m.name)).toEqual(["John Smith", "Ann", "Raj"]);
    expect(mine.invited).toEqual([]);
    // A plain member sees the team but not its pending invites.
    await svc.inviteToTeam(john, team.id, { email: "late@example.com" });
    expect((await svc.teams(ann)).teams.find((t) => t.id === team.id)!.invited).toEqual([]);

    const room = await svc.create(john, { name: "Standup", org_id: team.id, agents: PAIR });
    expect(room.team).toMatchObject({ name: "Agents", members: 3 });
    expect(room.team.not_in_room.map((m) => m.name)).toEqual(["Ann", "Raj"]);
    const r = await svc.addTeam(john, room.id);
    expect(r.added).toBe(2);
    expect(r.room.members.map((m) => m.name)).toEqual(["John Smith", "Ann", "Raj"]);
    expect(r.room.team.not_in_room).toEqual([]);
    expect((await svc.messages(john, room.id)).messages.at(-1)!.content).toBe("John Smith added the team Agents: Ann, Raj joined.");
    // Again is a no-op, and a plain member cannot do it.
    expect((await svc.addTeam(john, room.id)).added).toBe(0);
    expect(await fails(svc.addTeam(ann, room.id))).toBe("403 forbidden");
    expect(await fails(svc.addTeam(outsider, room.id))).toBe("404 not_found");
    expect(await fails(svc.createTeam(john, { name: "  " }))).toBe("400 invalid_request");
  });

  test("the room shows who was invited from it, with the address masked", async () => {
    const { svc } = setup();
    const room = await svc.create(john, { name: "Launch", agents: PAIR });
    await svc.invite(john, room.id, { email: "ann@example.com" });
    const v = await svc.get(john, room.id);
    expect(v.invited.map((i) => i.email)).toEqual(["a…@example.com"]);
    expect(JSON.stringify(v)).not.toContain("ann@example.com");
  });

  test("a model is told the member list is the real one", () => {
    const p = promptFor(agentById("claude")!, { name: "r", people: ["John", "Ann"], agents: [agentById("claude")!] }, []);
    expect(p[0].content).toContain("People in the room: John, Ann. That is the room's actual member list right now");
  });
});

describe("a model speaks only for itself", () => {
  const { ownWords } = require("./agents") as typeof import("./agents");
  const c0 = agentById("c0mpute")!;
  const claude = agentById("claude")!;
  const names = ["c0mpute", "Claude", "Anthony Ettinger"];
  test("lines written under another speaker's name are cut, and its own label is dropped", () => {
    expect(ownWords(c0, "[Claude] The members are Anthony and me. [c0mpute] This room contains you, Claude and myself.", names)).toBe("This room contains you, Claude and myself.");
    expect(ownWords(claude, "[Claude] Ship Monday.", names)).toBe("Ship Monday.");
    expect(ownWords(c0, "Ship Monday.\n\n[Anthony Ettinger] ok thanks\n[Claude, on the call] agreed", names)).toBe("Ship Monday.");
    expect(ownWords(c0, "[Claude] only this", names)).toBe("only this");
  });
  test("ordinary answers, brackets included, are left alone", () => {
    expect(ownWords(claude, "Use `arr[0]` and see [the docs](https://x.y). [1] is a citation.", names)).toBe("Use `arr[0]` and see [the docs](https://x.y). [1] is a citation.");
    expect(ownWords(claude, "  plain answer  ", names)).toBe("plain answer");
  });
});
