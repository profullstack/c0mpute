// Grid gateway (DIP 0054): per-API-key policies enforced on /v1/chat/completions
// and /v1/messages. A key can carry a monthly spend cap, an allowed-models
// list, a team (org) whose own monthly cap it also counts against, and a paid
// fallback switch (c0mpute first, then OpenAI or Claude through
// lib/ai/fallback.ts). Every answer on a key is metered per model and
// provider, so a team sees what each key spent on what.
//
// Pure: no database, no network (store.ts and server.ts wire those).

import { MARKUP } from "../ai/text";

export type FallbackMode = "off" | "paid";

export type KeyPolicy = {
  /** The key's public id: the first 16 hex chars of its hash (as in GET /api/v1/keys). */
  key_id: string;
  user_id: string;
  org_id: string | null;
  /** USD per calendar month (UTC); null means no cap of its own. */
  monthly_cap_usd: number | null;
  /** Model patterns ("auto:*", "qwen3*", an exact id); empty means every model. */
  allowed_models: string[];
  fallback: FallbackMode;
  updated_at: string;
};

export type Org = { id: string; name: string; owner_id: string; monthly_cap_usd: number | null; created_at: string };
export type OrgRole = "owner" | "admin" | "member";

export type UsageRow = { model: string; provider: string; requests: number; prompt_tokens: number; completion_tokens: number; cost_usd: number };

export const MAX_CAP_USD = 100_000;
/**
 * The monthly cap a NEW Grid key gets when its creator names none (POST
 * /api/v1/grid/keys, `c0mpute grid setup`, MCP grid_key_create): $25, so a
 * leaked or runaway coding-agent key cannot drain a balance. Pass
 * monthly_cap_usd: null (or "none") for no cap. Keys made before this, and
 * keys with no Grid policy, keep no cap (DIP 0054).
 */
export const DEFAULT_GRID_KEY_CAP_USD = 25;
export const MAX_ALLOWED_MODELS = 50;
export const MAX_PATTERN_LEN = 120;

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** "2026-12" for a date, in UTC: caps reset at 00:00 UTC on the 1st. */
export function monthKey(at: Date | number = Date.now()): string {
  const d = typeof at === "number" ? new Date(at) : at;
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** When the current month's cap resets (ISO). */
export function resetsAt(at: Date | number = Date.now()): string {
  const d = typeof at === "number" ? new Date(at) : at;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

/** A glob with `*` only, case-insensitive. */
export function modelMatches(pattern: string, model: string): boolean {
  const p = pattern.trim().toLowerCase();
  const m = model.trim().toLowerCase();
  if (!p) return false;
  if (p === "*") return true;
  const re = new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(m);
}

export function modelAllowed(patterns: string[], model: string): boolean {
  return patterns.length === 0 || patterns.some((p) => modelMatches(p, model));
}

/** The model a chat body asks for, as the gateway sees it ("auto" when absent). */
export function requestedModel(raw: unknown): string {
  const m = (raw as { model?: unknown } | null)?.model;
  return typeof m === "string" && m.trim() ? m.trim() : "auto";
}

export type PolicyPatch = { monthly_cap_usd?: number | null; allowed_models?: string[]; org_id?: string | null; fallback?: FallbackMode };

/** Checks a policy body (PUT /api/v1/grid/keys/<id>); a string is the error. */
export function parsePolicyPatch(raw: unknown): PolicyPatch | string {
  const b = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null) as Record<string, unknown> | null;
  if (!b) return "a JSON object is required";
  const out: PolicyPatch = {};
  if ("monthly_cap_usd" in b) {
    const v = b.monthly_cap_usd;
    if (v === null || (typeof v === "string" && /^(none|null|off|unlimited)$/i.test(v.trim()))) out.monthly_cap_usd = null;
    else {
      const n = Number(v);
      if (typeof v === "boolean" || !Number.isFinite(n) || n < 0 || n > MAX_CAP_USD) return `monthly_cap_usd: a number from 0 to ${MAX_CAP_USD}, or null for no cap`;
      out.monthly_cap_usd = round6(n);
    }
  }
  if ("allowed_models" in b) {
    const v = b.allowed_models;
    if (v === null) out.allowed_models = [];
    else {
      if (!Array.isArray(v) || v.length > MAX_ALLOWED_MODELS) return `allowed_models: an array of up to ${MAX_ALLOWED_MODELS} model ids or patterns ("auto:*", "qwen3*"), or [] for every model`;
      const list: string[] = [];
      for (const p of v) {
        if (typeof p !== "string" || !p.trim() || p.length > MAX_PATTERN_LEN || !/^[\x21-\x7e]+$/.test(p.trim())) return `allowed_models: each entry is a model id or pattern of 1 to ${MAX_PATTERN_LEN} printable characters`;
        if (!list.includes(p.trim())) list.push(p.trim());
      }
      out.allowed_models = list;
    }
  }
  if ("org_id" in b) {
    const v = b.org_id;
    if (v === null || v === "") out.org_id = null;
    else if (typeof v !== "string" || !/^org_[A-Za-z0-9]{6,40}$/.test(v)) return "org_id: an org id (org_...) or null";
    else out.org_id = v;
  }
  if ("fallback" in b) {
    if (b.fallback !== "off" && b.fallback !== "paid") return `fallback: "off" (c0mpute only) or "paid" (c0mpute first, then OpenAI or Claude, billed to you at ${MARKUP}x list price)`;
    out.fallback = b.fallback;
  }
  if (!Object.keys(out).length) return "nothing to change: send monthly_cap_usd, allowed_models, org_id or fallback";
  return out;
}

export type GateRefusal = { status: 403 | 429; code: string; message: string; headers?: Record<string, string> };

/**
 * May this key make a call for `model`, given what it and its org spent this
 * month? A call that starts under the cap may finish over it (an answer's
 * cost is known only at the end); the next one is refused.
 */
export function gate(input: {
  policy: KeyPolicy | null;
  org: Org | null;
  model: string;
  keySpentUsd: number;
  orgSpentUsd: number;
  now?: number;
}): GateRefusal | null {
  const { policy, org, model } = input;
  if (!policy) return null;
  const reset = resetsAt(input.now ?? Date.now());
  const retry = String(Math.max(1, Math.ceil((Date.parse(reset) - (input.now ?? Date.now())) / 1000)));
  if (!modelAllowed(policy.allowed_models, model)) {
    return {
      status: 403,
      code: "model_not_allowed",
      message: `this API key may not use model "${model}"; it is limited to: ${policy.allowed_models.join(", ")}. Change it with PUT /api/v1/grid/keys/${policy.key_id} or \`c0mpute grid policy\``,
    };
  }
  if (policy.monthly_cap_usd != null && input.keySpentUsd >= policy.monthly_cap_usd) {
    return {
      status: 429,
      code: "spend_cap_reached",
      message: `this API key has used its monthly spend cap ($${input.keySpentUsd.toFixed(4)} of $${policy.monthly_cap_usd.toFixed(2)}); it resets ${reset}. Raise it with PUT /api/v1/grid/keys/${policy.key_id}`,
      headers: { "retry-after": retry, "x-c0mpute-cap-resets": reset },
    };
  }
  if (org && org.monthly_cap_usd != null && input.orgSpentUsd >= org.monthly_cap_usd) {
    return {
      status: 429,
      code: "org_spend_cap_reached",
      message: `team "${org.name}" has used its monthly spend cap ($${input.orgSpentUsd.toFixed(4)} of $${org.monthly_cap_usd.toFixed(2)}); it resets ${reset}. A team owner or admin can raise it with PATCH /api/v1/grid/orgs/${org.id}`,
      headers: { "retry-after": retry, "x-c0mpute-cap-resets": reset },
    };
  }
  return null;
}

/** What one answer cost, estimated from its tokens at the model's posted network price. */
export function networkCostUsd(price: { input_per_m_usd: number; output_per_m_usd: number }, promptTokens: number, completionTokens: number): number {
  return round6((Math.max(0, promptTokens) * price.input_per_m_usd + Math.max(0, completionTokens) * price.output_per_m_usd) / 1e6);
}

/** The network's default posted price (lib/router/registry.ts) for a model with none. */
export const DEFAULT_NETWORK_PRICE = { input_per_m_usd: 0.03, output_per_m_usd: 0.12 };

export type Metered = { model: string; provider: string; prompt_tokens: number; completion_tokens: number; charged_usd: number | null };

/**
 * What an answer says it cost the person, when it says: our paid fallback's
 * `x_c0mpute_billed` (by "fallback"), or a fine-tuned adapter's
 * `x_c0mpute.cost_usd` (lib/train/serving.ts adapterReceipt: the amount the
 * network charged). Null: estimate from tokens at the posted price.
 */
function chargedOf(o: Record<string, unknown>): { provider: string; charged: number } | null {
  const billed = (o.x_c0mpute_billed ?? null) as { by?: string; charged_usd?: number; provider?: string } | null;
  if (billed?.by === "fallback") return { provider: billed.provider || "fallback", charged: Number.isFinite(Number(billed.charged_usd)) ? Number(billed.charged_usd) : 0 };
  const x = (o.x_c0mpute ?? null) as { adapter?: unknown; cost_usd?: unknown } | null;
  if (x?.adapter === true && x.cost_usd != null && Number.isFinite(Number(x.cost_usd))) return { provider: "c0mpute", charged: Math.max(0, Number(x.cost_usd)) };
  return null;
}

/** Usage from an OpenAI chat.completion body (or our fallback's), or null. */
export function usageFromJson(body: unknown, fallbackModel: string): Metered | null {
  const b = (body && typeof body === "object" ? body : null) as Record<string, unknown> | null;
  if (!b || b.error) return null;
  const u = (b.usage ?? {}) as Record<string, unknown>;
  const c = chargedOf(b);
  const choices = Array.isArray(b.choices) ? (b.choices as Array<{ message?: { content?: unknown } }>) : [];
  const text = choices.map((ch) => (typeof ch.message?.content === "string" ? ch.message.content : "")).join("");
  return {
    model: typeof b.model === "string" && b.model ? b.model : fallbackModel,
    provider: c?.provider ?? "c0mpute",
    prompt_tokens: Number(u.prompt_tokens) || 0,
    completion_tokens: Number(u.completion_tokens) || Math.ceil(text.length / 4),
    charged_usd: c ? c.charged : null,
  };
}

/**
 * Reads an OpenAI SSE stream as it passes: model, usage (when the upstream
 * sends a usage chunk) and the amount written, for an estimate when it does not.
 */
export function sseMeter(fallbackModel: string) {
  let buf = "";
  let model = fallbackModel;
  let prompt = 0;
  let completion = 0;
  let chars = 0;
  let provider = "c0mpute";
  let charged: number | null = null;
  const dec = new TextDecoder();
  const line = (l: string) => {
    if (!l.startsWith("data:")) return;
    const d = l.slice(5).trim();
    if (!d || d === "[DONE]") return;
    try {
      const j = JSON.parse(d) as Record<string, unknown>;
      if (typeof j.model === "string" && j.model) model = j.model;
      const u = j.usage as Record<string, unknown> | undefined;
      if (u) {
        prompt = Number(u.prompt_tokens) || prompt;
        completion = Number(u.completion_tokens) || completion;
      }
      const c = chargedOf(j);
      if (c) {
        provider = c.provider;
        charged = c.charged;
      }
      const x = j.x_c0mpute as { adapter?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
      if (x?.adapter === true) {
        prompt = Number(x.prompt_tokens) || prompt;
        completion = Number(x.completion_tokens) || completion;
      }
      for (const c of (Array.isArray(j.choices) ? j.choices : []) as Array<{ delta?: { content?: unknown; tool_calls?: unknown } }>) {
        if (typeof c.delta?.content === "string") chars += c.delta.content.length;
        if (c.delta?.tool_calls) chars += JSON.stringify(c.delta.tool_calls).length;
      }
    } catch {
      /* not JSON (a comment or a plugin event): ignore */
    }
  };
  return {
    push(chunk: Uint8Array) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        line(buf.slice(0, i).replace(/\r$/, ""));
        buf = buf.slice(i + 1);
      }
    },
    result(promptCharsEstimate: number): Metered {
      if (buf) line(buf);
      buf = "";
      return {
        model,
        provider,
        prompt_tokens: prompt || Math.ceil(promptCharsEstimate / 4),
        completion_tokens: completion || Math.ceil(chars / 4),
        charged_usd: charged,
      };
    },
  };
}

/** Characters in a chat body's messages (for a token estimate). */
export function promptChars(raw: unknown): number {
  const msgs = (raw as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(msgs)) return 0;
  let n = 0;
  for (const m of msgs as Array<{ content?: unknown }>) n += typeof m?.content === "string" ? m.content.length : JSON.stringify(m?.content ?? "").length;
  return n;
}

export function totals(rows: UsageRow[]): { requests: number; prompt_tokens: number; completion_tokens: number; cost_usd: number } {
  return rows.reduce(
    (t, r) => ({ requests: t.requests + r.requests, prompt_tokens: t.prompt_tokens + r.prompt_tokens, completion_tokens: t.completion_tokens + r.completion_tokens, cost_usd: round6(t.cost_usd + r.cost_usd) }),
    { requests: 0, prompt_tokens: 0, completion_tokens: 0, cost_usd: 0 },
  );
}
