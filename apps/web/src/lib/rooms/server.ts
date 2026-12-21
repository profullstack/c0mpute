// Server wiring for group chat rooms (lib/rooms/service.ts): the stores on the
// site database, the three kinds of model, billing through Infernet, the site
// mailer and the group.call client.
import { AnthropicProvider, OpenAIProvider } from "@profullstack/ai-providers";
import { paidCostUsd } from "../ai/fallback";
import { MARKUP } from "../ai/text";
import { aiTextDeps } from "../ai/server";
import { billingSubject } from "../chat/billed-subject";
import { streamChatText } from "../chat/completions";
import { convoKey } from "../chat/convo-store";
import { pluginKey } from "../chat/plugin-store";
import { balanceFor, cloudSql, currentUser, env, infernetFor, json, rateLimit, sameOrigin, siteUrl, store, unauthorized } from "../chat/server";
import { gridStore } from "../grid/server";
import { createInviteStore, type InviteStore } from "../grid/invites";
import { inviteMailer } from "../grid/invite-mail";
import { GridError } from "../grid/store";
import type { PromptMessage, RoomAgent } from "./agents";
import { callClientFromEnv, type CallClient } from "./call";
import { createRoomService, type ModelAnswer, type RoomService, type RoomUser } from "./service";
import { createRoomStore, RoomError, type RoomStore } from "./store";

const G = globalThis as typeof globalThis & { __c0RoomStore?: RoomStore; __c0InviteStore?: InviteStore; __c0RoomService?: RoomService; __c0RoomCall?: { at: number; client: CallClient | null }; __c0RoomSweep?: ReturnType<typeof setInterval>; __c0RoomKick?: () => void };

export const inviteStore = () => (G.__c0InviteStore ??= createInviteStore(cloudSql, gridStore()));
export const roomStore = () =>
  (G.__c0RoomStore ??= createRoomStore(cloudSql, { key: convoKey(pluginKey(env("C0MPUTE_CHAT_KEY")), pluginKey(env("C0MPUTE_PLUGIN_KEY"))) }));

/** The group.call client, re-read from the environment at most once a minute. */
function callClient(): CallClient | null {
  const c = G.__c0RoomCall;
  if (c && Date.now() - c.at < 60_000) return c.client;
  const client = callClientFromEnv(env);
  G.__c0RoomCall = { at: Date.now(), client };
  return client;
}

const num = (name: string, fallback: number, min: number, max: number) => {
  const n = Number(env(name));
  return env(name) && Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

const ANSWER_TIMEOUT_MS = 180_000;

/** One answer from the participant's own provider. */
async function generate(agent: RoomAgent, messages: PromptMessage[], user: RoomUser, o: { maxTokens: number }): Promise<ModelAnswer> {
  if (agent.provider === "c0mpute") {
    // An open model on the network: Infernet bills the person's balance itself.
    const r = await streamChatText(infernetFor(billingSubject(user)), { model: agent.model, messages, max_tokens: o.maxTokens }, { firstByteMs: 120_000, idleMs: 90_000 });
    const input = messages.reduce((n, m) => n + m.content.length, 0);
    return {
      text: r.text,
      model: r.model || agent.model,
      prompt_tokens: Number(r.usage?.prompt_tokens) || Math.ceil(input / 4),
      completion_tokens: Number(r.usage?.completion_tokens) || Math.ceil(r.text.length / 4),
      cost_usd: 0,
      billed_by_network: true,
    };
  }
  const keyName = agent.provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
  const apiKey = env(keyName);
  if (!apiKey) throw new Error(`${agent.name} is not set up on this server`);
  const provider =
    agent.provider === "openai" ? new OpenAIProvider({ apiKey, model: agent.model, timeoutMs: ANSWER_TIMEOUT_MS }) : new AnthropicProvider({ apiKey, model: agent.model, timeoutMs: ANSWER_TIMEOUT_MS });
  const r = await provider.generate({ messages, maxTokens: o.maxTokens });
  const model = r.model || agent.model;
  const input = Number(r.usage?.inputTokens) || 0;
  const output = Number(r.usage?.outputTokens) || 0;
  // Priced by the model we asked for: a dated id the provider answers with is the same family.
  return { text: r.text ?? "", model, prompt_tokens: input, completion_tokens: output, cost_usd: paidCostUsd(agent.model, input, output), billed_by_network: false };
}

/**
 * One sweep per process: calls are heard, billed and closed whether or not
 * anyone is looking at the room. It idles at one check every 30 s, and while
 * any call is running it loops every 3 s, because in "say" mode this loop is
 * what hears a question on the line and has the model answer.
 */
function startSweep(svc: RoomService) {
  if (G.__c0RoomSweep || env("NODE_ENV") === "test") return;
  let fast = false;
  const log = (e: unknown) => console.error("room call sweep", e instanceof Error ? e.message : e);
  const loop = async () => {
    if (fast) return;
    fast = true;
    try {
      while ((await svc.sweepCalls().catch((e) => (log(e), 0))) > 0) await new Promise((r) => setTimeout(r, 3000));
    } finally {
      fast = false;
    }
  };
  G.__c0RoomKick = () => void loop();
  G.__c0RoomSweep = setInterval(() => void loop(), 30_000);
  (G.__c0RoomSweep as { unref?: () => void }).unref?.();
  void loop();
}

export const roomService = (): RoomService =>
  (G.__c0RoomService ??= (() => {
    const text = aiTextDeps();
    const svc = createRoomService({
      store: roomStore(),
      grid: gridStore(),
      invites: inviteStore(),
      generate,
      available: (a) => a.provider === "c0mpute" || !!env(a.provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"),
      // Our own accounts, as rentals and the marketer define them: C0MPUTE_ADMIN_SUBS or an Infernet admin.
      isAdmin: async (u) => {
        if (!u.coinpay_sub) return false;
        if (env("C0MPUTE_ADMIN_SUBS").split(",").map((x) => x.trim()).includes(u.coinpay_sub)) return true;
        const b = (await balanceFor(u.coinpay_sub)) as { admin?: unknown } | null;
        return b?.admin === true;
      },
      balance: async (u) => (u.coinpay_sub ? text.balance(u.coinpay_sub) : null),
      charge: async (u, body) => (u.coinpay_sub ? text.charge(u.coinpay_sub, body) : { charged: false as const, reason: "no_billing_account", balance_usd: null }),
      mail: (m) => inviteMailer()(m),
      mailConfigured: () => !!env("RESEND_API_KEY"),
      call: callClient,
      callStarted: () => G.__c0RoomKick?.(),
      user: async (id) => {
        const u = await store().userById(id);
        return u ? { id: u.id, name: u.name, coinpay_sub: u.coinpay_sub } : null;
      },
      site: siteUrl(),
      topUpUrl: `${siteUrl()}/checkout`,
      background: (work) => {
        void work().catch((e) => console.error("room answer", e instanceof Error ? e.message : e));
      },
      config: {
        markup: MARKUP,
        memberSurcharge: num("C0MPUTE_ROOM_MEMBER_SURCHARGE", 0.15, 0, 5),
        minBalanceUsd: num("C0MPUTE_ROOM_MIN_BALANCE_USD", 1, 0, 1000),
        callAgentUsdPerMin: num("C0MPUTE_ROOM_CALL_AGENT_USD_PER_MIN", 0.15, 0, 100),
        callSpokenUsdPerMin: num("C0MPUTE_ROOM_CALL_SPOKEN_USD_PER_MIN", 0.03, 0, 100),
        callMaxMinutes: num("C0MPUTE_ROOM_CALL_MAX_MINUTES", 120, 1, 720),
      },
    });
    startSweep(svc);
    return svc;
  })());

/** A RoomError or GridError as its HTTP answer. */
export function roomError(e: unknown): Response {
  if (e instanceof RoomError) return json({ error: { message: e.message, type: "c0mpute_error", code: e.code, status: e.status, ...e.extra } }, e.status);
  if (e instanceof GridError) return json({ error: { message: e.message, type: "c0mpute_error", code: e.code, status: e.status } }, e.status);
  console.error("rooms:", e);
  return json({ error: { message: "internal error", type: "c0mpute_error", code: "internal", status: 500 } }, 500);
}

/**
 * The caller for the rooms API: a browser session or a full API key. App
 * (OAuth) keys are refused: a room spends the person's balance and reads their
 * team's conversations, which no app scope covers yet.
 */
export async function roomCaller(req: Request, opts: { write?: boolean; limit?: boolean } = {}): Promise<RoomUser | Response> {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "oauth") return json({ error: { message: "app (OAuth) keys cannot use group chat rooms", type: "c0mpute_error", code: "forbidden", status: 403 } }, 403);
  if (opts.write && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", type: "c0mpute_error", code: "forbidden", status: 403 } }, 403);
  if (opts.limit) {
    // A bucket of its own, so room messages and web chats do not use up each other's hour.
    const r = rateLimit(`rooms:${user.id}`);
    if (!r.ok) return json({ error: { message: "too many messages; slow down", type: "c0mpute_error", code: "rate_limited", status: 429 } }, 429, { "retry-after": String(r.retryAfter) });
  }
  return { id: user.id, name: user.name, coinpay_sub: user.coinpay_sub };
}
