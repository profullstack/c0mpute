// MCP tools for group chat rooms: the same operations as the REST API, as
// text an agent can read. A paid feature: answers and call minutes come out
// of the caller's c0mpute balance.

import type { RoomService, RoomUser } from "./service";
import { RoomError } from "./store";

const room = { type: "string", description: "The room id (room_...) from rooms_list" };

export const ROOM_TOOLS = [
  {
    name: "rooms_list",
    description: "Your group chat rooms (a team's shared conversation with AI models such as ChatGPT and Claude as named participants), the team rooms you could join, and your teams.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "My team rooms", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "room_create",
    description: 'Open a group chat room on a team. agents: participant ids, default ["chatgpt","claude"] (also "claude-opus", "chatgpt-mini", "c0mpute"). With no org_id it uses your own team, made on first use and named after you. Paid: needs a funded c0mpute balance.',
    inputSchema: { type: "object", properties: { name: { type: "string" }, org_id: { type: "string" }, agents: { type: "array", items: { type: "string" } }, reply_mode: { type: "string", enum: ["always", "mention"], description: '"always": the models answer every message; "mention": only when @mentioned' } } },
    annotations: { title: "Open a team room", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "room_read",
    description: "Read a room: who is in it, and its latest messages (or what changed after a rev). Lines said on the room's call appear too.",
    inputSchema: { type: "object", properties: { room, after: { type: "number", description: "Only what changed after this rev (from an earlier room_read)" } }, required: ["room"] },
    annotations: { title: "Read a team room", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "room_post",
    description: "Say something in a room. The AI participants it addresses answer (@claude, @chatgpt, @all; or every one in \"always\" mode); with wait (default true) their answers are returned. Each paid answer is charged to your balance.",
    inputSchema: { type: "object", properties: { room, content: { type: "string" }, wait: { type: "boolean" } }, required: ["room", "content"] },
    annotations: { title: "Post to a team room", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "room_invite",
    description: "Invite someone to a room by email. They are mailed a one-time link; accepting adds them to the room's team and the room. Team owners and admins only. Each team member adds 15% to what room usage costs. Sends an email: confirm the address with the user first.",
    inputSchema: { type: "object", properties: { room, email: { type: "string" } }, required: ["room", "email"] },
    annotations: { title: "Invite by email", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "room_call",
    description: 'Start or end the room\'s phone call (on group.call). action "start": the room\'s AI participants dial in as voices and the tool returns the number and code people dial; phones: numbers to ring. action "end": hang up. Charged per started minute per AI participant to whoever starts it: confirm with the user first.',
    inputSchema: { type: "object", properties: { room, action: { type: "string", enum: ["start", "end"] }, phones: { type: "array", items: { type: "string" } } }, required: ["room", "action"] },
    annotations: { title: "Start or end a room call", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "room_add_team",
    description: "Add everyone on the room's team who is not in the room yet (the person who made the room, or a team owner or admin).",
    inputSchema: { type: "object", properties: { room }, required: ["room"] },
    annotations: { title: "Add the whole team to a room", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "teams_list",
    description: "Your teams for group chat: who is on each, and (if you own or admin it) who has been invited and not yet accepted.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "My teams and their members", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "team_create",
    description: "Make a team you own (for people, or for your agents). Invite into it with team_invite, open rooms on it with room_create org_id.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    annotations: { title: "Create a team", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "team_invite",
    description: "Invite someone to a team by email (owner or admin). They are mailed a one-time link; accepting adds them to the team. With no team it is your own team, made on first use. Sends an email: confirm the address with the user first.",
    inputSchema: { type: "object", properties: { team: { type: "string", description: "The team id (org_...) from teams_list" }, email: { type: "string" }, role: { type: "string", enum: ["member", "admin"] } }, required: ["email"] },
    annotations: { title: "Invite to a team by email", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
] as const;

export const ROOM_TOOL_NAMES = new Set<string>(ROOM_TOOLS.map((t) => t.name));

const WAIT_MS = 150_000;

export async function roomTool(name: string, args: Record<string, unknown>, user: RoomUser, svc: RoomService, o: { signal?: AbortSignal; sleep?: (ms: number) => Promise<void> } = {}): Promise<{ text: string; isError?: boolean }> {
  const id = String(args.room ?? "");
  const line = (m: { author_name: string; kind: string; status: string; content: string }) => `${m.author_name}${m.kind === "agent" ? " (AI)" : ""}: ${m.status === "pending" ? "(answering…)" : m.content}`;
  try {
    if (name === "rooms_list") {
      const r = await svc.list(user);
      const rooms = r.rooms.map((x) => `${x.id} "${x.name}" · team ${x.org.name} · ${x.agents.join(", ") || "no AI"}${x.on_call ? " · on a call" : ""}`);
      const join = r.joinable.map((x) => `${x.id} "${x.name}" · team ${x.org.name} (not joined)`);
      const orgs = r.orgs.map((x) => `${x.id} ${x.name} (${x.role})`);
      return { text: [rooms.length ? rooms.join("\n") : "no rooms yet (room_create)", ...(join.length ? ["", "joinable:", ...join] : []), ...(orgs.length ? ["", "teams:", ...orgs] : [])].join("\n") };
    }
    if (name === "room_create") {
      const r = await svc.create(user, args);
      return { text: `room ${r.id} "${r.name}" on team ${r.org.name} with ${r.agents.map((a) => a.name).join(", ") || "no AI participants"}.\nOpen it: https://c0mpute.com/chat/rooms?room=${r.id}` };
    }
    if (name === "room_read") {
      const after = Number(args.after);
      const [v, m] = [await svc.get(user, id), await svc.messages(user, id, Number.isInteger(after) && after > 0 ? { after } : {})];
      const head = `"${v.name}" · team ${v.org.name} · people: ${v.members.map((x) => x.name || "someone").join(", ")} · AI: ${v.agents.map((a) => a.name).join(", ") || "none"}${m.call ? ` · on a call: dial ${m.call.dial_in}, code ${m.call.code}` : ""} · rev ${m.rev}`;
      return { text: [head, "", ...m.messages.slice(-60).map(line)].join("\n") };
    }
    if (name === "room_post") {
      const before = (await svc.messages(user, id)).rev ?? 0;
      const r = await svc.post(user, id, { content: args.content });
      if (r.notice) return { text: r.notice.content, isError: true };
      if (!r.pending.length) return { text: "posted. No AI participant was addressed (use @claude, @chatgpt or @all)." };
      if (args.wait === false) return { text: `posted. Answering: ${r.pending.map((p) => p.name).join(", ")} (room_read to see them).` };
      const sleep = o.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
      const ids = new Set(r.pending.map((p) => p.id));
      const end = Date.now() + WAIT_MS;
      let got = new Map<string, { author_name: string; kind: string; status: string; content: string }>();
      while (Date.now() < end && !o.signal?.aborted) {
        const m = await svc.messages(user, id, { after: before });
        got = new Map(m.messages.filter((x) => ids.has(x.id)).map((x) => [x.id, x]));
        if ([...ids].every((x) => got.has(x) && got.get(x)!.status !== "pending")) break;
        await sleep(1500);
      }
      return { text: r.pending.map((p) => (got.has(p.id) ? line(got.get(p.id)!) : `${p.name}: (still answering; room_read later)`)).join("\n\n") };
    }
    if (name === "room_invite") {
      const r = await svc.invite(user, id, { email: args.email });
      return { text: `${r.resent ? "sent again" : "invite sent"} to ${r.invited} for team ${r.org.name}. ${r.note}` };
    }
    if (name === "room_add_team") {
      const r = await svc.addTeam(user, id);
      return { text: r.added ? `added ${r.added} from ${r.room.team.name}. In the room now: ${r.room.members.map((m) => m.name || "someone").join(", ")}.` : `everyone on ${r.room.team.name} is already in the room` };
    }
    if (name === "teams_list") {
      const r = await svc.teams(user);
      if (!r.teams.length) return { text: "no teams yet (team_create, or open a room and one is made for you)" };
      return { text: r.teams.map((t) => `${t.id} "${t.name}" (${t.role}): ${t.members.map((m) => `${m.name || "someone"} [${m.role}]`).join(", ")}${t.invited.length ? `; invited: ${t.invited.map((i) => i.email).join(", ")}` : ""}`).join("\n") };
    }
    if (name === "team_create") {
      const t = await svc.createTeam(user, args);
      return { text: `team ${t.id} "${t.name}" created; you own it. Invite into it with team_invite.` };
    }
    if (name === "team_invite") {
      const r = await svc.inviteToTeam(user, typeof args.team === "string" && args.team ? args.team : null, { email: args.email, role: args.role });
      return { text: `${r.resent ? "sent again" : "invite sent"} to ${r.invited} for team ${r.org.name} (${r.role}).` };
    }
    if (name === "room_call") {
      if (args.action === "end") return { text: (await svc.stopCall(user, id)).ok ? "call ended" : "no call was running" };
      if (args.action !== "start") return { text: 'action: "start" or "end"', isError: true };
      const c = await svc.startCall(user, id, { phones: args.phones });
      return { text: `${c.already ? "a call is already running" : "call started"}: dial ${c.dial_in} and key ${c.code}#. On the line: ${c.agents.join(", ")}. What is said appears in the room (room_read).` };
    }
    return { text: `unknown tool: ${name}`, isError: true };
  } catch (e) {
    if (e instanceof RoomError) return { text: `${e.message}${e.extra.top_up_url ? ` (${String(e.extra.top_up_url)})` : ""}`, isError: true };
    throw e;
  }
}
