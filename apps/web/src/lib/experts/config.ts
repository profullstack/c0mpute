// Experts store knobs. Prices and the trial length are store policy, not code:
// each has a default here and an env override (read at request time, so a
// change is an app.env edit + restart, no deploy).

const num = (name: string, fallback: number, env: Record<string, string | undefined>): number => {
  const v = Number(env[name]);
  return env[name] !== undefined && env[name] !== "" && Number.isFinite(v) && v >= 0 ? v : fallback;
};

export type ExpertsConfig = {
  /** Free days per CoinPay account, once, covering every expert. */
  trialDays: number;
  /** One expert, per period, USD. When unset the manifest's list price is used. */
  priceUsd: number | null;
  /** Every expert, per period, USD. */
  bundlePriceUsd: number;
  /** A paid period, days. */
  periodDays: number;
  /** Expert questions per account per hour (on top of the chat rate limit). */
  asksPerHour: number;
  /** Free asks per account per UTC day, across every expert, for anyone without a plan or a running trial. */
  freeAsksPerDay: number;
  /** Prepaid ask packs, smallest first: what an account spends once the day's free asks are gone. */
  packs: AskPack[];
  /** The model a house-paid ask tries first (the one the house GPUs serve); "" keeps the manifest's order. */
  houseModel: string;
  /** Free asks a day, across every account, that the house pays inference for; past it a free ask bills the asker. */
  freeHouseAsksPerDay: number;
};

/** A prepaid bundle of asks. Asks do not expire and work on every expert. */
export type AskPack = { id: string; asks: number; price_usd: number };

export const DEFAULT_PACKS: AskPack[] = [
  { id: "50", asks: 50, price_usd: 5 },
  { id: "150", asks: 150, price_usd: 12 },
  { id: "500", asks: 500, price_usd: 30 },
];

/**
 * "50:5,150:12,500:30" (asks:usd) to packs, smallest first. Anything malformed
 * (or an empty list) falls back to the defaults: a typo must not switch sales off.
 */
export function parsePacks(raw: string | undefined): AskPack[] {
  if (!raw || !raw.trim()) return DEFAULT_PACKS;
  const out: AskPack[] = [];
  for (const part of raw.split(",")) {
    const [a, u] = part.split(":").map((x) => Number(x.trim()));
    if (!Number.isInteger(a) || a < 1 || a > 100_000 || !Number.isFinite(u) || u <= 0 || u > 10_000) return DEFAULT_PACKS;
    if (out.some((p) => p.asks === a)) return DEFAULT_PACKS;
    out.push({ id: String(a), asks: a, price_usd: u });
  }
  return out.length ? out.sort((x, y) => x.asks - y.asks) : DEFAULT_PACKS;
}

export const EXPERTS_DEFAULTS = {
  // 2026-12-04: no new trials. Every account gets freeAsksPerDay instead, then
  // spends from an ask pack. A trial already running is honored to its end;
  // C0MPUTE_EXPERTS_TRIAL_DAYS > 0 turns trials back on.
  trialDays: 0,
  bundlePriceUsd: 29,
  periodDays: 30,
  asksPerHour: 60,
  freeAsksPerDay: 10,
  houseModel: "eriktonon/qwen3.8-uncensored:9b",
  freeHouseAsksPerDay: 500,
} as const;

export function expertsConfig(env: Record<string, string | undefined> = process.env): ExpertsConfig {
  const per = env.C0MPUTE_EXPERTS_PRICE_USD;
  return {
    trialDays: Math.floor(num("C0MPUTE_EXPERTS_TRIAL_DAYS", EXPERTS_DEFAULTS.trialDays, env)),
    priceUsd: per !== undefined && per !== "" && Number.isFinite(Number(per)) && Number(per) >= 0 ? Number(per) : null,
    bundlePriceUsd: num("C0MPUTE_EXPERTS_BUNDLE_PRICE_USD", EXPERTS_DEFAULTS.bundlePriceUsd, env),
    periodDays: Math.max(1, Math.floor(num("C0MPUTE_EXPERTS_PERIOD_DAYS", EXPERTS_DEFAULTS.periodDays, env))),
    asksPerHour: Math.max(1, Math.floor(num("C0MPUTE_EXPERTS_ASKS_PER_HOUR", EXPERTS_DEFAULTS.asksPerHour, env))),
    freeAsksPerDay: Math.floor(num("C0MPUTE_EXPERTS_FREE_ASKS_PER_DAY", EXPERTS_DEFAULTS.freeAsksPerDay, env)),
    packs: parsePacks(env.C0MPUTE_EXPERTS_PACKS),
    houseModel: (env.C0MPUTE_EXPERTS_HOUSE_MODEL ?? EXPERTS_DEFAULTS.houseModel).trim(),
    freeHouseAsksPerDay: Math.floor(num("C0MPUTE_EXPERTS_FREE_HOUSE_ASKS_PER_DAY", EXPERTS_DEFAULTS.freeHouseAsksPerDay, env)),
  };
}

/** The price of one expert: the store override, else the publisher's list price. */
export function expertPriceUsd(listPriceUsd: number, cfg: ExpertsConfig): number {
  return cfg.priceUsd ?? listPriceUsd;
}
