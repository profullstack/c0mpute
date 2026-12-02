// Server wiring for the network toolkits (toolkits/network.ts).
//
// Summaries (profullstack.summarize) are free to the caller, so the house
// pays: the c0mpute network first with a short first-token wait, then a paid
// model through @profullstack/ai-providers (house rule 2026-11-30: c0mpute
// first, OpenAI/Claude fallback). Anthropic is tried before OpenAI here.

import { randomBytes } from "node:crypto";
import { AnthropicProvider, OpenAIProvider, type TextProvider } from "@profullstack/ai-providers";
import { createAiFallback, type AiFallback } from "../../ai/fallback";
import { aiTextDeps } from "../../ai/server";
import { aiText } from "../../ai/text";
import { listModels, streamChatText } from "../../chat/completions";
import { env, infernet, infernetFor } from "../../chat/server";
import { supportsTools } from "../../chat/tools";
import { getNodesPayload } from "../../nodes";
import { getStatusPayload } from "../../status";
import type { NetworkDeps } from "./network";
import { summarizeWith } from "./summary";

/** First-token wait per c0mpute model for a summary, and the whole c0mpute budget. */
export const SUMMARY_FIRST_TOKEN_MS = 12_000;
export const SUMMARY_BUDGET_MS = 20_000;
const SUMMARY_MODELS = ["qwen3:4b", "nemotron-3-nano:4b", "qwen3.8:27b"];

let summaryAi: AiFallback | null = null;
function summaryRouter(): AiFallback {
  if (summaryAi) return summaryAi;
  const e = process.env as Record<string, string | undefined>;
  const timeoutMs = 60_000;
  const paid: TextProvider[] = [];
  if (!/^(0|off|false|no|none|disabled?)$/i.test(e.AI_PAID_FALLBACK ?? "")) {
    if (e.ANTHROPIC_API_KEY) paid.push(new AnthropicProvider({ apiKey: e.ANTHROPIC_API_KEY, model: e.AI_ANTHROPIC_MODEL || undefined, timeoutMs }));
    if (e.OPENAI_API_KEY) paid.push(new OpenAIProvider({ apiKey: e.OPENAI_API_KEY, model: e.AI_OPENAI_MODEL || undefined, timeoutMs }));
  }
  summaryAi = createAiFallback({ env: { ...e, C0MPUTE_AI_FIRST_TOKEN_MS: String(SUMMARY_FIRST_TOKEN_MS), C0MPUTE_AI_BUDGET_MS: String(SUMMARY_BUDGET_MS) }, paid });
  return summaryAi;
}

/** A house-paid summary: c0mpute first (short wait), then the paid fallback. */
export async function summarizeText(text: string, o: { title?: string; focus?: string; signal?: AbortSignal }, ai: AiFallback = summaryRouter()) {
  const upstream = infernetFor(null);
  return summarizeWith(
    ai,
    async (messages, limits) => {
      let last: unknown = null;
      const models = env("C0MPUTE_SUMMARY_MODELS").split(",").map((s) => s.trim()).filter(Boolean);
      for (const model of models.length ? models : SUMMARY_MODELS) {
        if (Date.now() >= limits.deadline) break;
        try {
          const s = await streamChatText(upstream, { model, messages, max_tokens: 700 }, { signal: o.signal, firstByteMs: Math.min(limits.firstTokenMs, Math.max(1000, limits.deadline - Date.now())), idleMs: 30_000 });
          if (!s.text.trim()) throw new Error("empty answer");
          return { text: s.text, model: s.model || model, prompt_tokens: 0, completion_tokens: 0 };
        } catch (e) {
          last = e;
        }
      }
      throw last instanceof Error ? last : new Error("no c0mpute model answered in time");
    },
    text,
    o,
  );
}

let modelsCache: { at: number; ids: string[] } | null = null;

export function networkDeps(): NetworkDeps {
  return {
    models: async () => {
      if (modelsCache && Date.now() - modelsCache.at < 30_000) return modelsCache.ids;
      const ids = await listModels(infernet);
      modelsCache = { at: Date.now(), ids };
      return ids;
    },
    supportsTools,
    status: async () => {
      const [st, nodes] = await Promise.all([getStatusPayload(), getNodesPayload().catch(() => null)]);
      return {
        generated_at: st.generated_at,
        source: st.source,
        network: st.network,
        nodes_online: nodes?.workers_online ?? st.network.workers_online,
        operators: nodes?.operators?.length ?? null,
      };
    },
    ask: async (user, body) => {
      const r = await aiText(aiTextDeps(), user, {
        messages: [...(body.system ? [{ role: "system" as const, content: body.system }] : []), { role: "user" as const, content: body.prompt }],
        max_tokens: body.max_tokens,
        model: body.model ?? null,
        idem_key: randomBytes(12).toString("base64url"),
        app: "c0mpute-tools",
      });
      if ("error" in r.body) throw new Error(r.body.error.message + (r.body.error.top_up_url ? ` (top up: ${r.body.error.top_up_url})` : ""));
      return { text: r.body.text, model: r.body.model, provider: r.body.provider, billed: r.body.billed };
    },
    summarize: (text, o) => summarizeText(text, o),
  };
}
