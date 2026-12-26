// Rent-a-marketer (DIP 0039): an AI marketer that reads a renter's product
// site, writes posts for the networks they pick, publishes the ones it can
// (Bluesky, Mastodon) on a daily or weekly cadence, leaves hand-off cards for
// the rest, and reports what happened. Billed at 2x what it cost us, from the
// renter's c0mpute balance (CoinPay sub, never an email).
//
// Money, per run:
//   inference_usd = prompt_tokens x input price + completion_tokens x output
//                   price, at the network's posted price (Infernet
//                   /api/v1/pricing) for the model that answered. Infernet
//                   bills these tokens to the renter as ordinary chat usage.
//   host_usd      = the run's wall-clock seconds x C0MPUTE_MARKETER_HOST_USD_PER_HOUR.
//   fallback_usd  = tokens x list price of OpenAI/Anthropic for any call the
//                   c0mpute network could not answer in time (lib/ai/fallback.ts),
//                   from the provider's own usage numbers. We pay that bill, so
//                   it is its own named line ("fallback: anthropic ...").
//   cost_usd      = inference_usd + fallback_usd + host_usd
//   fee_usd       = 2 x cost_usd - inference_usd, charged as Infernet usage
//                   kind "rent.marketer" (house), idempotent per run.
// So the renter pays inference_usd + fee_usd = 2 x cost_usd, fallback included. A run that never
// reached the model (site unreadable, paused, over the cap, no balance)
// charges nothing. The renter's spend cap stops the marketer before a run
// that could cross it.
//
// Pure: storage, billing, inference, page reads and network calls are passed
// in (lib/marketer/server.ts wires them), so it runs under bun:test.

import { randomBytes } from "node:crypto";
import { AUTO_NETWORKS, APP_PASSWORD, HANDLE, HANDOFF_NETWORKS, LIMITS, NETWORK_LABEL, fit, handoffLink, publish, stats, verify, type AutoNetwork, type Creds, type Fetch, type HandoffNetwork } from "./networks";
import type { Cadence, Marketer, MarketerStatus, MarketerStore, PostRecord, Run } from "./store";

export const MARKUP = 2;
export const KIND = "rent.marketer";
export const MIN_BALANCE_USD = 0.1;
export const DEFAULT_CAP_USD = 5;
export const MIN_CAP_USD = 0.5;
export const MAX_CAP_USD = 500;
export const MAX_ACTIVE_PER_USER = 3;
export const MAX_URLS = 3;
/** Re-read the site after this long. */
export const BRIEF_TTL_MS = 7 * 86_400_000;
/** A manual "run now" at most this often. */
export const MANUAL_GAP_MS = 10 * 60_000;
export const CADENCE_MS: Record<Cadence, number> = { daily: 86_400_000, weekly: 7 * 86_400_000 };
/** Per call; with at most two calls a run, these bound a run's tokens for the cap check. */
export const MAX_TOKENS = { brief: 700, posts: 1200 } as const;
export const MAX_INPUT_TOKENS = 9_000;
/** Longest a run is assumed to take, for the cap check. */
export const MAX_RUN_SECONDS = 600;
export const DEFAULT_HOST_USD_PER_HOUR = 0.02;

export class MarketerError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type Buyer = { id: string; coinpay_sub: string | null };
export type ChargeResult = { charged: true; balance_usd: number | null } | { charged: false; reason: string; balance_usd: number | null } | { error: string };
export type Charger = (subject: string, body: { idem_key: string; kind: string; cost_usd: number; meta: Record<string, unknown> }) => Promise<ChargeResult>;
export type Price = { input_per_m_usd: number; output_per_m_usd: number };
export type LlmMessage = { role: "system" | "user"; content: string };
export type LlmResult = {
  text: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  /** Who answered: "c0mpute" (billed by the network) or a paid fallback ("openai", "anthropic"). Missing means c0mpute. */
  provider?: string;
  /** A paid fallback's cost to us at list price (0 or missing for c0mpute). */
  cost_usd?: number;
  /** The cost-breakdown line for a paid fallback. */
  cost_line?: string | null;
  /** Why the model stopped, when the node says: "length" means it hit its output limit mid-answer. */
  finish_reason?: string;
};
/** True when a paid provider answered (its cost is ours, so it goes in the fee). */
export const isFallback = (r: LlmResult) => !!r.provider && r.provider !== "c0mpute";
/** Thrown by `llm` when the renter's balance cannot pay for inference (stop, do not try another model). */
export class OutOfBalance extends Error {}
export type Page = { title: string | null; description: string | null; text: string };
export type Sealer = { seal: (plain: string, aad: string) => string; open: (sealed: string, aad: string) => string | null };

export type MarketerDeps = {
  store: MarketerStore;
  charge: Charger;
  balance: (subject: string) => Promise<number | null>;
  isAdmin?: (subject: string) => Promise<boolean>;
  /** One chat completion billed to `subject`; tries the configured models in order. */
  llm: (subject: string, messages: LlmMessage[], maxTokens: number) => Promise<LlmResult>;
  /** The network's posted price for a model, or null when it cannot be read. */
  price: (model: string) => Promise<Price | null>;
  /** The models runs prefer (the first one's price bounds the cap check). */
  models: string[];
  /** The dearest paid fallback's list price (bounds the cap check too), or null with no paid fallback. */
  fallbackPrice?: Price | null;
  /** Read a public https page (no private addresses), or null. */
  readPage: (url: string) => Promise<Page | null>;
  /** Shape check for a public https URL (no DNS); normalized href or null. */
  checkUrl: (url: string) => string | null;
  fetch: Fetch;
  sealer: Sealer | null;
  hostUsdPerHour: number;
  topUpUrl: string;
  now?: () => Date;
};

export const MARKETER_ID = /^mkt_[A-Za-z0-9_-]{6,34}$/;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const usd = (n: number) => `$${n < 0.01 && n > 0 ? n.toFixed(6) : n.toFixed(2)}`;

/** What one run costs us, and what the renter pays for it. */
export function runMoney(o: { prompt_tokens: number; completion_tokens: number; price: Price | null; seconds: number; hostUsdPerHour: number; fallbackUsd?: number }) {
  const inference = o.price ? (o.prompt_tokens * o.price.input_per_m_usd + o.completion_tokens * o.price.output_per_m_usd) / 1e6 : 0;
  const fallback = Math.max(0, o.fallbackUsd ?? 0);
  const host = (Math.max(0, o.seconds) / 3600) * o.hostUsdPerHour;
  const cost = inference + fallback + host;
  // The renter already pays `inference` to the network for the tokens; the fee
  // is the rest of 2x cost: inference again, twice the paid fallback (which
  // nobody else bills) and twice the host time.
  const fee = MARKUP * cost - inference;
  return { inference_usd: round6(inference), fallback_usd: round6(fallback), host_usd: round6(host), cost_usd: round6(cost), fee_usd: round6(fee), total_usd: round6(MARKUP * cost) };
}

/** The dearer of two prices, part by part (null when both are). */
export function worstOf(a: Price | null | undefined, b: Price | null | undefined): Price | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return { input_per_m_usd: Math.max(a.input_per_m_usd, b.input_per_m_usd), output_per_m_usd: Math.max(a.output_per_m_usd, b.output_per_m_usd) };
}

/** Extra output a paid fallback may spend thinking, per call (lib/ai/fallback.ts PAID_OUTPUT_ALLOWANCE). */
export const FALLBACK_OUTPUT_ALLOWANCE = 2048;

/** The most one run could cost the renter (both parts), for the spend cap; a paid fallback's price counts when it is dearer. */
export function maxRunUsd(price: Price | null, hostUsdPerHour: number, fallbackPrice: Price | null = null): number {
  const p = worstOf(price, fallbackPrice) ?? { input_per_m_usd: 2, output_per_m_usd: 2 };
  const extra = fallbackPrice ? 2 * FALLBACK_OUTPUT_ALLOWANCE : 0;
  return runMoney({ prompt_tokens: MAX_INPUT_TOKENS, completion_tokens: MAX_TOKENS.brief + MAX_TOKENS.posts + extra, price: p, seconds: MAX_RUN_SECONDS, hostUsdPerHour }).total_usd;
}

/** Drop <think> blocks and fences, and the em dashes models love. */
export function cleanText(s: string): string {
  return s
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*?<\/think>/i, "")
    .replace(/\s*—\s*/g, ", ")
    .replace(/–/g, "-")
    .trim();
}

/** The first JSON object in a model's answer. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const t = cleanText(text).replace(/```(?:json)?/gi, "");
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(t.slice(start, end + 1));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** What the renter sees: never the credentials. */
export function view(m: Marketer, runs: Run[] = []) {
  return {
    id: m.id,
    name: m.name,
    status: m.status,
    urls: m.urls,
    goals: m.goals,
    cadence: m.cadence,
    networks: m.networks,
    accounts: m.accounts,
    cap_usd: m.cap_usd,
    spent_usd: round6(m.spent_usd),
    cost_usd: round6(m.cost_usd),
    markup: MARKUP,
    next_run_at: m.status === "active" ? m.next_run_at : null,
    last_run_at: runs[0]?.started_at ?? null,
    error: m.error,
    created_at: m.created_at,
    runs: runs.map((r) => ({
      id: r.id,
      status: r.status,
      started_at: r.started_at,
      ended_at: r.ended_at,
      model: r.model,
      tokens: { prompt: r.prompt_tokens, completion: r.completion_tokens },
      cost_usd: r.cost_usd,
      inference_usd: r.inference_usd,
      fallback_usd: r.fallback_usd,
      fallback: r.fallback,
      host_usd: r.host_usd,
      fee_usd: r.fee_usd,
      paid_usd: round6(r.inference_usd + (r.charged ? r.fee_usd : 0)),
      charged: r.charged,
      charge_error: r.charge_error,
      posts: r.posts,
      report: r.report,
      error: r.error,
    })),
  };
}
export type MarketerView = ReturnType<typeof view>;

function nameFor(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "marketer";
  }
}

export function createMarketerService(d: MarketerDeps) {
  const now = () => d.now?.() ?? new Date();
  const iso = (t: Date | number) => new Date(t).toISOString();
  const admin = async (sub: string) => (d.isAdmin ? await d.isAdmin(sub).catch(() => false) : false);

  async function owned(user: Buyer, id: string): Promise<Marketer> {
    const m = MARKETER_ID.test(id) ? await d.store.get(id) : null;
    if (!m || m.user_id !== user.id) throw new MarketerError(404, "not_found", `no marketer ${id} on this account`);
    return m;
  }

  async function capEstimate(): Promise<number> {
    const p = d.models[0] ? await d.price(d.models[0]).catch(() => null) : null;
    return maxRunUsd(p, d.hostUsdPerHour, d.fallbackPrice ?? null);
  }

  function openCreds(m: Marketer): Creds {
    if (!m.creds || !d.sealer) return {};
    const plain = d.sealer.open(m.creds, m.id);
    if (!plain) return {};
    try {
      return JSON.parse(plain) as Creds;
    } catch {
      return {};
    }
  }

  async function full(m: Marketer) {
    return view(m, await d.store.runs(m.id, 20));
  }

  /** One run of `m` (already claimed). Never throws. */
  async function runOnce(m: Marketer): Promise<Run> {
    const t0 = now();
    const run = await d.store.insertRun({
      id: `run_${randomBytes(9).toString("base64url")}`,
      marketer_id: m.id,
      status: "running",
      started_at: iso(t0),
      ended_at: null,
      model: null,
      prompt_tokens: 0,
      completion_tokens: 0,
      inference_usd: 0,
      fallback_usd: 0,
      fallback: null,
      host_seconds: 0,
      host_usd: 0,
      cost_usd: 0,
      fee_usd: 0,
      charged: false,
      charge_error: null,
      posts: [],
      report: null,
      error: null,
    });
    let prompt = 0;
    let completion = 0;
    let model: string | null = null;
    let priceOf: Price | null = null;
    let inference = 0;
    let fallback = 0;
    const fallbackLines: string[] = [];
    const posts: PostRecord[] = [];
    let error: string | null = null;
    let brief = m.brief;
    let briefAt = m.brief_at;
    let pause: string | null = null;

    const ask = async (messages: LlmMessage[], max: number) => {
      const r = await d.llm(m.coinpay_sub, messages, max);
      if (isFallback(r)) {
        model ??= `${r.provider}:${r.model}`;
        // We paid OpenAI/Anthropic for this one: it is a cost line of its own,
        // not network tokens (the network billed the renter nothing for it).
        fallback += Math.max(0, r.cost_usd ?? 0);
        fallbackLines.push(r.cost_line ?? `fallback: ${r.provider} ${r.model}, ${r.prompt_tokens + r.completion_tokens} tokens, ${usd(r.cost_usd ?? 0)}`);
        return cleanText(r.text);
      }
      model = r.model;
      prompt += r.prompt_tokens;
      completion += r.completion_tokens;
      const p = await d.price(r.model).catch(() => null);
      if (p) {
        priceOf = p;
        inference += (r.prompt_tokens * p.input_per_m_usd + r.completion_tokens * p.output_per_m_usd) / 1e6;
      }
      return cleanText(r.text);
    };

    try {
      const creds = openCreds(m);
      // 1. The brief: what the product is, from its own pages.
      if (!brief || !briefAt || t0.getTime() - Date.parse(briefAt) > BRIEF_TTL_MS) {
        const pages: string[] = [];
        for (const u of m.urls.slice(0, MAX_URLS)) {
          const p = await d.readPage(u).catch(() => null);
          if (p && (p.text || p.description)) pages.push(`URL: ${u}\nTitle: ${p.title ?? ""}\nDescription: ${p.description ?? ""}\nText: ${p.text.slice(0, 9000)}`);
        }
        if (!pages.length) throw new Error(`could not read ${m.urls.join(", ")} (it must be a public https page that answers with HTML)`);
        brief = await ask(
          [
            {
              role: "system",
              content:
                "You are a product marketer. From the pages below, write a factual brief of the product in plain sentences: what it is, who it is for, the main features, pricing if stated, and three distinct angles for social posts. Only state what the pages say. No em dashes. At most 250 words.",
            },
            { role: "user", content: `${pages.join("\n\n---\n\n").slice(0, 26_000)}\n\nThe owner's goals: ${m.goals || "(none given)"}` },
          ],
          MAX_TOKENS.brief,
        );
        if (!brief) throw new Error("the model wrote an empty brief");
        briefAt = iso(t0);
      }

      // 2. Posts, one per network, avoiding what it said lately.
      const recent = (await d.store.runs(m.id, 6)).flatMap((r) => r.posts.map((p) => p.text)).slice(0, 8);
      const nets = m.networks;
      const specs = nets.map((n) => `- ${n}: at most ${LIMITS[n as keyof typeof LIMITS] ?? 280} characters${n === "reddit" || n === "hackernews" ? " (a submission title, no URL in it)" : ", include the product URL once"}`).join("\n");
      const answer = await ask(
        [
          {
            role: "system",
            content: `You are the social media marketer for this product. Write one new post for each network listed. Plain, specific, human: short sentences, no hype words, no em dashes, at most two hashtags, no emoji walls, nothing the brief does not support. Take a different angle from the recent posts. Answer with JSON only: {"posts": [{"network": "<name>", "text": "<post>"}]}.`,
          },
          {
            role: "user",
            content: `Product URL: ${m.urls[0]}\nOwner's goals: ${m.goals || "(none given)"}\n\nBrief:\n${brief}\n\nNetworks:\n${specs}\n\nRecent posts (do not repeat):\n${recent.map((t) => `- ${t.slice(0, 200)}`).join("\n") || "(none yet)"}`,
          },
        ],
        MAX_TOKENS.posts,
      );
      const parsed = parseJsonObject(answer);
      const list = Array.isArray(parsed?.posts) ? (parsed!.posts as unknown[]) : [];
      const byNet = new Map<string, string>();
      for (const x of list) {
        const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
        const n = String(o.network ?? "").toLowerCase().replace(/[^a-z]/g, "");
        const text = typeof o.text === "string" ? cleanText(o.text) : "";
        if (nets.includes(n) && text && !byNet.has(n)) byNet.set(n, text);
      }
      if (!byNet.size) throw new Error("the model did not write usable posts this time; the next run tries again");

      // 3. Publish what can be published; cards for the rest.
      for (const n of nets) {
        const text = byNet.get(n);
        if (!text) continue;
        if ((AUTO_NETWORKS as readonly string[]).includes(n)) {
          const net = n as AutoNetwork;
          if (!creds[net]) {
            posts.push({ network: n, text: fit(text, LIMITS[net]), mode: "auto", error: "no saved sign-in for this network" });
            continue;
          }
          try {
            const p = await publish(d.fetch, net, creds, text, `${run.id}:${n}`);
            posts.push({ network: n, text: fit(text, LIMITS[net]), mode: "auto", url: p.url, ref: p.ref });
          } catch (e) {
            posts.push({ network: n, text: fit(text, LIMITS[net]), mode: "auto", error: e instanceof Error ? e.message.slice(0, 300) : String(e) });
          }
        } else if ((HANDOFF_NETWORKS as readonly string[]).includes(n)) {
          const net = n as HandoffNetwork;
          const body = fit(text, LIMITS[net]);
          posts.push({ network: n, text: body, mode: "handoff", link: handoffLink(net, body, m.urls[0]!, body), done: false });
        }
      }
    } catch (e) {
      if (e instanceof OutOfBalance) pause = `paused: ${e.message}`;
      error = e instanceof Error ? e.message.slice(0, 500) : String(e);
    }

    // 4. Engagement on what it published lately (public reads; free).
    const earlier = (await d.store.runs(m.id, 15)).filter((r) => r.id !== run.id && Date.parse(r.started_at) > t0.getTime() - 14 * 86_400_000);
    const creds = openCreds(m);
    let likes = 0;
    let reposts = 0;
    let replies = 0;
    for (const r of earlier) {
      let changed = false;
      for (const p of r.posts) {
        if (p.mode !== "auto" || !p.ref) continue;
        const s = await stats(d.fetch, p.network as AutoNetwork, creds, p.ref);
        if (s) {
          p.stats = s;
          changed = true;
        }
        likes += p.stats?.likes ?? 0;
        reposts += p.stats?.reposts ?? 0;
        replies += p.stats?.replies ?? 0;
      }
      if (changed) await d.store.updateRun(r.id, { posts: r.posts });
    }

    // 5. Money: nothing when the model never ran.
    const t1 = now();
    const seconds = (t1.getTime() - t0.getTime()) / 1000;
    const ran = prompt + completion > 0 || fallbackLines.length > 0;
    const inferenceUsd = round6(inference);
    const fallbackUsd = round6(fallback);
    const hostUsd = ran ? round6((seconds / 3600) * d.hostUsdPerHour) : 0;
    const costUsd = round6(inferenceUsd + fallbackUsd + hostUsd);
    // The renter pays the tokens to the network; the fee is the rest of 2x cost.
    const feeUsd = ran ? round6(MARKUP * costUsd - inferenceUsd) : 0;
    let charged = false;
    let chargeError: string | null = null;
    if (ran && feeUsd >= 0.000001) {
      if (await admin(m.coinpay_sub)) {
        chargeError = "house account: fee not charged";
      } else {
        const c = await d.charge(m.coinpay_sub, { idem_key: `mkt:${m.id}:run:${run.id}`, kind: KIND, cost_usd: feeUsd, meta: { marketer: m.id, run: run.id, c0mpute_user: m.user_id, cost_usd: costUsd, fallback_usd: fallbackUsd, model } });
        if ("error" in c) chargeError = c.error;
        else if (!c.charged) chargeError = c.reason;
        else charged = true;
        if (!charged) pause = `paused: the fee could not be charged (${chargeError}); top up and resume`;
      }
    }
    const paid = round6(inferenceUsd + (charged ? feeUsd : 0));

    // 6. The report for this run.
    const published = posts.filter((p) => p.mode === "auto" && p.url);
    const cards = posts.filter((p) => p.mode === "handoff");
    const lines = [
      `${m.name}, ${m.cadence} run ${iso(t0).slice(0, 16).replace("T", " ")} UTC`,
      error ? `Problem: ${error}` : `Published ${published.length} post(s)${published.length ? `: ${published.map((p) => `${NETWORK_LABEL[p.network as AutoNetwork]} ${p.url}`).join(", ")}` : ""}.`,
      ...posts.filter((p) => p.mode === "auto" && p.error).map((p) => `${NETWORK_LABEL[p.network as AutoNetwork]} failed: ${p.error}`),
      cards.length ? `${cards.length} hand-off card(s) to post yourself: ${cards.map((p) => NETWORK_LABEL[p.network as HandoffNetwork]).join(", ")}.` : "",
      earlier.length ? `Last 14 days on earlier posts: ${likes} likes, ${reposts} reposts, ${replies} replies.` : "",
      ran
        ? `This run: ${prompt + completion} tokens on the c0mpute network${prompt + completion ? ` (${model ?? "?"}, ${usd(inferenceUsd)} network price${priceOf ? "" : ", price unavailable so not marked up"})` : ""}${fallbackLines.length ? `, ${fallbackLines.join("; ")}` : ""}, ${Math.round(seconds)} s of server time (${usd(hostUsd)}). Cost ${usd(costUsd)}; you paid ${usd(paid)} (2x cost${charged ? "" : chargeError ? `; fee not charged: ${chargeError}` : ""}).`
        : "Nothing ran, nothing charged.",
      `Total so far: ${usd(m.spent_usd + paid)} of your ${usd(m.cap_usd)} cap.`,
    ].filter(Boolean);

    const done = await d.store.updateRun(run.id, {
      status: error ? (ran ? "failed" : "skipped") : "done",
      ended_at: iso(t1),
      model,
      prompt_tokens: prompt,
      completion_tokens: completion,
      inference_usd: inferenceUsd,
      fallback_usd: fallbackUsd,
      fallback: fallbackLines.length ? fallbackLines.join("\n") : null,
      host_seconds: Math.round(seconds),
      host_usd: hostUsd,
      cost_usd: costUsd,
      fee_usd: feeUsd,
      charged,
      charge_error: chargeError,
      posts,
      report: lines.join("\n"),
      error,
    });

    // 7. The marketer's totals, and whether the next run fits under the cap.
    const fresh = (await d.store.get(m.id))!;
    const spent = round6(fresh.spent_usd + paid);
    let status: MarketerStatus = fresh.status;
    let note: string | null = error && !pause ? `last run: ${error}` : null;
    if (pause && status === "active") {
      status = "paused";
      note = pause;
    } else if (status === "active" && spent + (await capEstimate()) > fresh.cap_usd) {
      status = "capped";
      note = `stopped at the spend cap (${usd(spent)} of ${usd(fresh.cap_usd)}); raise the cap to resume`;
    }
    await d.store.update(m.id, { spent_usd: spent, cost_usd: round6(fresh.cost_usd + costUsd), brief, brief_at: briefAt, running_at: null, status, error: note });
    return done!;
  }

  return {
    runOnce,

    async create(user: Buyer, body: unknown): Promise<MarketerView> {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      if (!user.coinpay_sub) throw new MarketerError(402, "no_account", "a marketer is paid from your c0mpute balance: sign in with CoinPay first", { top_up_url: d.topUpUrl });
      const rawUrls = Array.isArray(b.urls) ? b.urls : typeof b.url === "string" ? [b.url] : [];
      const urls = [...new Set(rawUrls.map((u) => (typeof u === "string" ? d.checkUrl(u.trim()) : null)))];
      if (!urls.length || urls.length > MAX_URLS || urls.some((u) => !u)) throw new MarketerError(400, "bad_request", `urls: 1 to ${MAX_URLS} public https URLs of your product`);
      const goals = typeof b.goals === "string" ? b.goals.trim().slice(0, 1000) : "";
      const cadence = (b.cadence ?? "daily") as Cadence;
      if (cadence !== "daily" && cadence !== "weekly") throw new MarketerError(400, "bad_request", "cadence: daily or weekly");
      const cap = b.cap_usd === undefined ? DEFAULT_CAP_USD : Number(b.cap_usd);
      if (!Number.isFinite(cap) || cap < MIN_CAP_USD || cap > MAX_CAP_USD) throw new MarketerError(400, "bad_request", `cap_usd: your total spend cap, ${MIN_CAP_USD} to ${MAX_CAP_USD}`);

      const nets: string[] = [];
      const creds: Creds = {};
      const bs = (b.bluesky ?? null) as Record<string, unknown> | null;
      if (bs && (bs.handle || bs.app_password)) {
        const handle = String(bs.handle ?? "").trim().replace(/^@/, "").toLowerCase();
        const pw = String(bs.app_password ?? "").trim();
        if (!HANDLE.test(handle)) throw new MarketerError(400, "bad_request", "bluesky.handle: your handle, like you.bsky.social");
        if (!APP_PASSWORD.test(pw)) throw new MarketerError(400, "bad_request", "bluesky.app_password: an app password (Settings > Privacy and security > App passwords, xxxx-xxxx-xxxx-xxxx), never your main password");
        creds.bluesky = { handle, app_password: pw };
        nets.push("bluesky");
      }
      const ms = (b.mastodon ?? null) as Record<string, unknown> | null;
      if (ms && (ms.instance || ms.token)) {
        const inst = d.checkUrl(String(ms.instance ?? "").trim().replace(/^(?!https?:\/\/)/, "https://"));
        const token = String(ms.token ?? "").trim();
        if (!inst) throw new MarketerError(400, "bad_request", "mastodon.instance: your server, like https://mastodon.social");
        if (!/^[A-Za-z0-9_-]{20,200}$/.test(token)) throw new MarketerError(400, "bad_request", "mastodon.token: an access token with write:statuses (Preferences > Development > New application)");
        creds.mastodon = { instance: new URL(inst).origin, token };
        nets.push("mastodon");
      }
      const handoff = Array.isArray(b.handoff) ? b.handoff.map((x) => String(x).toLowerCase()) : [];
      for (const h of handoff) {
        if (!(HANDOFF_NETWORKS as readonly string[]).includes(h)) throw new MarketerError(400, "bad_request", `handoff: any of ${HANDOFF_NETWORKS.join(", ")}`);
        if (!nets.includes(h)) nets.push(h);
      }
      if (!nets.length) throw new MarketerError(400, "bad_request", "pick at least one network: bluesky, mastodon, or hand-off cards (handoff: [\"x\", \"linkedin\", ...])");
      if ((creds.bluesky || creds.mastodon) && !d.sealer) throw new MarketerError(503, "unavailable", "saving network sign-ins is not configured on this server; use hand-off cards for now");

      const mine = await d.store.forUser(user.id, 100);
      const isAdmin = await admin(user.coinpay_sub);
      if (!isAdmin && mine.filter((m) => m.status !== "stopped").length >= MAX_ACTIVE_PER_USER) throw new MarketerError(429, "too_many", `at most ${MAX_ACTIVE_PER_USER} marketers at once; stop one first`);
      const bal = isAdmin ? null : await d.balance(user.coinpay_sub);
      if (bal !== null && bal < MIN_BALANCE_USD) {
        throw new MarketerError(402, "insufficient_balance", `a marketer needs at least ${usd(MIN_BALANCE_USD)} on your balance (you have ${usd(bal)})`, { balance_usd: bal, top_up_url: d.topUpUrl });
      }

      // Check each sign-in once (nothing is posted), so a typo fails here, not at 3 a.m.
      const accounts: Record<string, string> = {};
      for (const n of AUTO_NETWORKS) {
        if (!creds[n]) continue;
        try {
          accounts[n] = await verify(d.fetch, n, creds);
        } catch (e) {
          throw new MarketerError(400, "sign_in_failed", `${NETWORK_LABEL[n]} sign-in failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      for (const n of nets) if (!accounts[n]) accounts[n] = "hand-off";

      const id = `mkt_${randomBytes(12).toString("base64url")}`;
      const t = iso(now());
      const m = await d.store.insert({
        id,
        user_id: user.id,
        coinpay_sub: user.coinpay_sub,
        status: "active",
        name: typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 80) : nameFor(urls[0]!),
        urls: urls as string[],
        goals,
        cadence,
        networks: nets,
        accounts,
        creds: creds.bluesky || creds.mastodon ? d.sealer!.seal(JSON.stringify(creds), id) : null,
        cap_usd: cap,
        spent_usd: 0,
        cost_usd: 0,
        brief: null,
        brief_at: null,
        // The first run starts within a minute.
        next_run_at: t,
        running_at: null,
        error: null,
        created_at: t,
        updated_at: t,
      });
      return full(m);
    },

    async list(user: Buyer): Promise<MarketerView[]> {
      const out: MarketerView[] = [];
      for (const m of await d.store.forUser(user.id)) out.push(view(m, await d.store.runs(m.id, 3)));
      return out;
    },

    async get(user: Buyer, id: string): Promise<MarketerView> {
      return full(await owned(user, id));
    },

    /** pause | resume | stop | run | cap {cap_usd} | handoff_done {run, index} */
    async control(user: Buyer, id: string, body: unknown): Promise<MarketerView> {
      const m = await owned(user, id);
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const t = now();
      switch (b.action) {
        case "pause":
          if (m.status !== "active") throw new MarketerError(409, "not_active", `marketer is ${m.status}`);
          return full((await d.store.update(m.id, { status: "paused", error: null }))!);
        case "resume": {
          if (m.status !== "paused" && m.status !== "capped") throw new MarketerError(409, "not_paused", `marketer is ${m.status}`);
          if (m.spent_usd + (await capEstimate()) > m.cap_usd) throw new MarketerError(409, "at_cap", `the next run could pass your ${usd(m.cap_usd)} cap (spent ${usd(m.spent_usd)}); raise the cap first`);
          const due = m.next_run_at && Date.parse(m.next_run_at) > t.getTime() ? m.next_run_at : iso(t);
          return full((await d.store.update(m.id, { status: "active", error: null, next_run_at: due }))!);
        }
        case "stop":
          // Over for good: the saved sign-ins are deleted.
          return full((await d.store.update(m.id, { status: "stopped", creds: null, next_run_at: null, error: null }))!);
        case "run": {
          if (m.status !== "active") throw new MarketerError(409, "not_active", `marketer is ${m.status}; resume it first`);
          if (m.running_at) throw new MarketerError(409, "running", "a run is in progress");
          const last = (await d.store.runs(m.id, 1))[0];
          if (last && t.getTime() - Date.parse(last.started_at) < MANUAL_GAP_MS) throw new MarketerError(429, "slow_down", "one run every 10 minutes at most");
          return full((await d.store.update(m.id, { next_run_at: iso(t) }))!);
        }
        case "cap": {
          const cap = Number(b.cap_usd);
          if (!Number.isFinite(cap) || cap < MIN_CAP_USD || cap > MAX_CAP_USD) throw new MarketerError(400, "bad_request", `cap_usd: ${MIN_CAP_USD} to ${MAX_CAP_USD}`);
          const patch: Partial<Marketer> = { cap_usd: cap };
          if (m.status === "capped" && m.spent_usd + (await capEstimate()) <= cap) Object.assign(patch, { status: "active", error: null });
          return full((await d.store.update(m.id, patch))!);
        }
        case "handoff_done": {
          const run = typeof b.run === "string" ? await d.store.getRun(b.run) : null;
          const i = Number(b.index);
          if (!run || run.marketer_id !== m.id || !Number.isInteger(i) || !run.posts[i] || run.posts[i]!.mode !== "handoff") throw new MarketerError(404, "not_found", "no such hand-off card");
          run.posts[i]!.done = b.done !== false;
          await d.store.updateRun(run.id, { posts: run.posts });
          return full(m);
        }
      }
      throw new MarketerError(400, "bad_request", "action: pause, resume, stop, run, cap or handoff_done");
    },

    /** Claim and run every due marketer, one at a time. Returns how many ran. */
    async tick(limit = 10): Promise<number> {
      const t = now();
      let n = 0;
      for (const m of await d.store.due(iso(t), limit)) {
        // Claim: move next_run_at on only if no other server did.
        const mine = iso(t);
        const next = iso(t.getTime() + CADENCE_MS[m.cadence]);
        const got = await d.store.update(m.id, { next_run_at: next, running_at: mine }, { status: ["active"], next_run_at: m.next_run_at });
        if (!got || got.running_at !== mine || got.next_run_at !== next) continue;
        // Over the cap or out of balance: no run, nothing charged.
        if (got.spent_usd + (await capEstimate()) > got.cap_usd) {
          await d.store.update(m.id, { status: "capped", running_at: null, error: `stopped at the spend cap (${usd(got.spent_usd)} of ${usd(got.cap_usd)}); raise the cap to resume` });
          continue;
        }
        if (!(await admin(got.coinpay_sub))) {
          const bal = await d.balance(got.coinpay_sub);
          if (bal !== null && bal < MIN_BALANCE_USD) {
            await d.store.update(m.id, { status: "paused", running_at: null, error: `paused: your balance is ${usd(bal)}; top up and resume` });
            continue;
          }
        }
        await runOnce(got);
        n++;
      }
      return n;
    },
  };
}

export type MarketerService = ReturnType<typeof createMarketerService>;
