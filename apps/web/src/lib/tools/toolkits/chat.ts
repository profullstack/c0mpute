// c0mpute chat's default network tools: a chat turn that asks about c0mpute
// or one of Profullstack's own properties ("what's new on the ThreatCrush
// blog?", "summarize the latest Off The Record episode") runs with the c0mpute
// and profullstack toolkits on, so the answer comes from our live data with
// links. Everything else is untouched:
//
// - only when the last user message names one of our properties (the gate is
//   a word match, so plain chat pays no extra model call or latency);
// - never when the request brings its own `tools` or `c0mpute_tools`, asks
//   for an expert, or sets `network_tools: false`;
// - only on a tool-capable model (the allowlist in lib/chat/tools.ts); with a
//   pinned model that cannot call tools, or none online, chat runs as before.

import { C0_SYSTEM_PROMPT, type ChatMessage, type ChatRequest, type Upstream } from "../../chat/completions";
import { supportsTools } from "../../chat/tools";
import { OWNED_FEEDS, PRIORITY } from "./owned";
import { CHAT_DEFAULT_TOOLS } from "./specs";

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Names that mean "one of ours" in a question. */
export const NETWORK_NAMES: string[] = [
  ...new Set(
    [
      ...PRIORITY.map((p) => p.name),
      ...OWNED_FEEDS.map((f) => f.product),
      "profullstack",
      "rssamplifier",
      "rssamp",
      "coinpayportal",
      "moshpit",
      "moshscript",
      "infernet",
      "off the record podcast",
      "rent-a-gpu",
      "rent a gpu",
      "rent-an-ai",
      "rent-a-shell",
      "rent-a-desktop",
      "rent-a-vps",
      "rent-a-host",
    ]
      .map((n) => n.toLowerCase())
      .filter((n) => n.length >= 4 && !["chovy", "d0rz", "off the record"].includes(n)),
  ),
];

const GATE = new RegExp(`(^|[^a-z0-9])(${NETWORK_NAMES.map(esc).join("|")})(?=$|[^a-z0-9])`, "i");

/** Does this message ask about c0mpute or one of our properties? */
export const mentionsNetwork = (text: string) => GATE.test(text);

function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") return typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
  }
  return "";
}

/** Words that ask for what the network tools know (posts, episodes, products, prices, books). */
const INTENT = /\b(blog|blogs|post|posts|article|articles|podcast|podcasts|episode|episodes|news|latest|new|newest|recent|update|updates|announce\w*|release|releases|book|books|product|products|price|prices|pricing|cost|rent|rental|menu|what is|what's|whats|tell me about|summari[sz]e|summary|link|links|status|models?)\b/i;

/**
 * Should this request get the network tools by default? A person with chat
 * plugins on keeps their plugin turn unless the message also asks for what the
 * network tools know ("what's new on the ThreatCrush blog"), so "open an
 * issue on the threatcrush repo" still goes to their GitHub plugin.
 */
export function wantsNetworkTools(raw: Record<string, unknown> | null, req: ChatRequest, env: (n: string) => string, o: { withPlugins?: boolean } = {}): boolean {
  if (/^(0|off|false|no)$/i.test(env("C0MPUTE_CHAT_NETWORK_TOOLS"))) return false;
  if (!raw || raw.network_tools === false || raw.c0mpute_tools !== undefined || req.tooling) return false;
  if (typeof raw.model === "string" && raw.model.startsWith("expert:")) return false;
  if (req.model && !supportsTools(req.model)) return false;
  if ((req as { command?: unknown }).command) return false;
  const text = lastUserText(req.messages).slice(-4000);
  // moshscript in the person's own message ($(cmd), a mosh block or script) runs on its own path.
  if (text.includes("$(") || /```mosh|#!\/usr\/bin\/env moshscript/.test(text)) return false;
  if (!mentionsNetwork(text)) return false;
  return !o.withPlugins || INTENT.test(text);
}

export const NETWORK_HINT =
  "You can call c0mpute and Profullstack network tools. Profullstack builds and runs c0mpute, ThreatCrush, CoinPay, moshcoding, moshcode, pit.world, rssamplifier, p0dcasters, NicheDB, r4ck and more. When the person asks about one of these, its blog, podcast, books or prices, call the matching tool and answer from its result, citing the links it returns exactly as given (they carry ?utm_source=c0mpute-tools). Say plainly that these are Profullstack's own products. Do not mention them when the question is about something else.";

/** The messages with the hint added to the system prompt (the house prompt when the caller sent none). */
export function withNetworkHint(messages: ChatMessage[]): ChatMessage[] {
  const i = messages.findIndex((m) => m.role === "system");
  if (i < 0) return [{ role: "system", content: `${C0_SYSTEM_PROMPT}\n\n${NETWORK_HINT}` }, ...messages];
  const copy = messages.slice();
  copy[i] = { ...copy[i], content: `${typeof copy[i].content === "string" ? copy[i].content : ""}\n\n${NETWORK_HINT}` };
  return copy;
}

export const CHAT_NETWORK_MAX_STEPS = 4;
export const CHAT_NETWORK_MAX_TOKENS = 2000;

/**
 * The network-tools answer for a chat request, or null to go on with plain
 * chat (gate closed, or no tool-capable model). Uses the server tool loop of
 * lib/tools/http.ts with only the network tools.
 */
export async function networkToolsChat(a: {
  raw: Record<string, unknown> | null;
  req: ChatRequest;
  env: (n: string) => string;
  upstream: Upstream;
  caller: import("../service").Caller;
  signal?: AbortSignal;
  /** The person has chat plugins on (a stricter gate: see wantsNetworkTools). */
  withPlugins?: boolean;
}): Promise<Response | null> {
  if (!wantsNetworkTools(a.raw, a.req, a.env, { withPlugins: a.withPlugins })) return null;
  const { toolModels } = await import("../../chat/tools-http");
  try {
    await toolModels(a.upstream, a.req, a.raw?.model);
  } catch {
    return null;
  }
  const { serverToolsChatResponse } = await import("../http");
  const res = await serverToolsChatResponse({
    caller: a.caller,
    opts: { patterns: CHAT_DEFAULT_TOOLS, maxSteps: CHAT_NETWORK_MAX_STEPS, connections: {} },
    // Room for a model that thinks before it answers (nodes default to 512 output tokens).
    req: { ...a.req, messages: withNetworkHint(a.req.messages), max_tokens: Math.max(a.req.max_tokens ?? 0, CHAT_NETWORK_MAX_TOKENS) },
    rawModel: a.raw?.model,
    upstream: a.upstream,
    signal: a.signal,
  });
  if (!a.req.stream && res.status >= 400) return null;
  res.headers.set("x-c0mpute-network-tools", "default");
  return res;
}
