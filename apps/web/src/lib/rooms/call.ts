// The call for a room, on group.call (group.call.pit.world): a phone party
// line with a four-digit code. People dial one number and key the code, or are
// rung; the room's AI participants are voice agents dialled in over SIP, one
// per model, so "ChatGPT" and "Claude" are two voices on the line.
//
// c0mpute talks to group.call's REST API with the key of an operator account
// (operators may dial SIP agents in). Nothing here holds call state: group.call
// owns the conference and survives its own deploys; the room row only keeps the
// code and a transcript cursor.
//
//   C0MPUTE_CALL_VOICE     "say" (default) or "sip": see CallMode below
//   GROUPCALL_URL          default https://group.call.pit.world
//   GROUPCALL_API_KEY      gc_... of an operator account on that instance
//   C0MPUTE_CALL_AGENT_SIP chatgpt=sip:...@sip.rtc.elevenlabs.io,claude=sip:...
//                          (printed by scripts/deploy-call-agents.ts)

import type { RoomAgent } from "./agents";

export type CallLine = { id: number; who: string; kind: "person" | "agent" | "typed"; text: string; at: string };

/**
 * How the models are heard on a call.
 *  - "say" (default): the model that answers in the text room answers the
 *    call too. c0mpute reads the line's transcript, and when someone says a
 *    model's name it asks that model and has group.call speak the answer.
 *    Needs nothing but group.call.
 *  - "sip": each model is an ElevenLabs voice agent dialled in over SIP, with
 *    natural turn-taking. Needs credits on the ElevenLabs account
 *    (C0MPUTE_CALL_VOICE=sip and C0MPUTE_CALL_AGENT_SIP).
 */
export type CallMode = "say" | "sip";

export type CallClient = {
  mode: CallMode;
  /** Agent ids that have a SIP voice agent on this server ("sip" mode). */
  voices: () => string[];
  /** Speak a line into the room as `as` ("Claude says: ..."). False when nobody is on the line to hear it. */
  say: (code: string, text: string, as: string) => Promise<boolean>;
  open: (name: string) => Promise<{ code: string; dial_in: string }>;
  dialAgent: (code: string, agent: RoomAgent, ctx: CallContext) => Promise<void>;
  ringPhone: (code: string, phone: string, name: string) => Promise<void>;
  lines: (code: string, after: number) => Promise<CallLine[]>;
  onTheLine: (code: string) => Promise<number | null>;
  close: (code: string) => Promise<void>;
};

export type CallContext = { room_name: string; asked_by: string; people: string[]; brief: string };

export class CallError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** "a=sip:x,b=sip:y" (or JSON) -> { a: "sip:x", b: "sip:y" }, keeping only SIP URIs. */
export function parseSipMap(raw: string | undefined): Record<string, string> {
  const s = (raw ?? "").trim();
  if (!s) return {};
  let pairs: Array<[string, unknown]> = [];
  if (s.startsWith("{")) {
    try {
      pairs = Object.entries(JSON.parse(s) as Record<string, unknown>);
    } catch {
      return {};
    }
  } else {
    pairs = s.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as [string, unknown];
    });
  }
  const out: Record<string, string> = {};
  for (const [k, v] of pairs) if (k && typeof v === "string" && /^sips?:[^\s@,]+@[^\s;:@,]+(;[a-z0-9-]+=[a-z0-9.-]+)*$/i.test(v)) out[k.toLowerCase()] = v;
  return out;
}

/**
 * SIP header values: one line, cut to a length carriers pass, and only letters,
 * digits, spaces, periods, colons and hyphens. The carrier refuses a call whose
 * custom header carries other punctuation (measured 2026-12-20: a pipe or an
 * apostrophe gets HTTP 422 and no call), so everything else becomes a space and
 * apostrophes are dropped ("what's" reads "whats").
 */
export function headerValue(v: string, max = 180): string {
  return v
    .normalize("NFKD")
    .replace(/['\u2019`]/g, "")
    .replace(/[^A-Za-z0-9 .:-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
}

/** The X-C0-* headers a voice agent's prompt reads as {{sip_c0_*}}. */
export function callHeaders(agent: RoomAgent, ctx: CallContext): Record<string, string> {
  const h: Record<string, string> = {
    "X-C0-Agent": headerValue(agent.name, 40),
    "X-C0-Room-Name": headerValue(ctx.room_name, 80) || "a team room",
    "X-C0-Asked-By": headerValue(ctx.asked_by, 60) || "someone on the team",
    "X-C0-People": headerValue(ctx.people.join(" and "), 160) || "the team",
    "X-C0-Brief": headerValue(ctx.brief, 400) || "The team wants to talk something through.",
  };
  return h;
}

export function createCallClient(o: { url: string; apiKey: string; sip: Record<string, string>; mode?: CallMode; fetch?: typeof fetch; timeoutMs?: number }): CallClient {
  const base = o.url.replace(/\/+$/, "");
  const f = o.fetch ?? fetch;
  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await f(`${base}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${o.apiKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
      });
    } catch (e) {
      throw new CallError(502, `the call service did not answer (${e instanceof Error ? e.message : String(e)})`.slice(0, 200));
    }
    const data = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (!res.ok) throw new CallError(res.status === 401 || res.status === 403 ? 503 : res.status >= 500 ? 502 : res.status, String(data.error ?? `the call service answered ${res.status}`).slice(0, 300));
    return data as T;
  }
  const code = (c: string) => {
    if (!/^\d{3,8}$/.test(c)) throw new CallError(400, "bad call code");
    return c;
  };

  return {
    mode: o.mode ?? "say",
    voices: () => Object.keys(o.sip),
    async say(c, text, as) {
      const r = await api<{ said?: unknown }>("POST", `/rooms/${code(c)}/say`, { text: text.slice(0, 500), as: as.slice(0, 40) });
      return r.said === true;
    },
    async open(name) {
      const r = await api<{ code?: unknown; dial_in?: unknown }>("POST", "/rooms", { name: name.slice(0, 60) });
      if (typeof r.code !== "string" || !/^\d{3,8}$/.test(r.code)) throw new CallError(502, "the call service did not return a room code");
      return { code: r.code, dial_in: typeof r.dial_in === "string" ? r.dial_in : "" };
    },
    async dialAgent(c, agent, ctx) {
      const sip = o.sip[agent.id];
      if (!sip) throw new CallError(503, `${agent.name} has no voice on this server yet`);
      await api("POST", `/rooms/${code(c)}/call`, { sip, name: agent.name, headers: callHeaders(agent, ctx) });
    },
    async ringPhone(c, phone, name) {
      await api("POST", `/rooms/${code(c)}/call`, { phone, name: name.slice(0, 40) });
    },
    async lines(c, after) {
      const r = await api<{ lines?: unknown }>("GET", `/rooms/${code(c)}/transcript?limit=200${after > 0 ? `&after=${Math.floor(after)}` : ""}`);
      const rows = Array.isArray(r.lines) ? (r.lines as Array<Record<string, unknown>>) : [];
      return rows
        .filter((l) => Number.isFinite(Number(l.id)) && typeof l.text === "string" && l.text.trim())
        .map((l) => ({ id: Number(l.id), who: String(l.who ?? "someone"), kind: l.kind === "agent" ? "agent" : l.kind === "typed" ? "typed" : "person", text: String(l.text), at: String(l.at ?? "") }) as CallLine)
        .sort((a, b) => a.id - b.id);
    },
    async onTheLine(c) {
      try {
        const r = await api<{ on_the_line?: unknown }>("GET", `/rooms/${code(c)}`);
        const n = Number(r.on_the_line);
        return Number.isFinite(n) ? n : null;
      } catch {
        return null;
      }
    },
    async close(c) {
      await api("DELETE", `/rooms/${code(c)}`);
    },
  };
}

/** The client from the environment, or null when calls are not set up here. */
export function callClientFromEnv(env: (name: string) => string): CallClient | null {
  const apiKey = env("GROUPCALL_API_KEY");
  if (!apiKey.startsWith("gc_")) return null;
  const sip = parseSipMap(env("C0MPUTE_CALL_AGENT_SIP"));
  return createCallClient({ url: env("GROUPCALL_URL") || "https://group.call.pit.world", apiKey, sip, mode: env("C0MPUTE_CALL_VOICE") === "sip" && Object.keys(sip).length ? "sip" : "say" });
}
