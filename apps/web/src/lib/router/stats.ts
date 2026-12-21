// What the router has learned: per (model, category) success counts, and per
// model health (latency, recent errors).
//
// Quality is a Beta posterior: the prior counts as PRIOR_WEIGHT pseudo-
// observations, each real outcome adds one. A result that passed the checks
// and was accepted is a success; a draft that failed verification, was
// rejected by a judge, or errored is a failure. So routing improves with use
// and a model that starts misbehaving loses traffic within a few requests.

import type { Category } from "./types";

export const PRIOR_WEIGHT = 6;
/** Errors in a row before a model sits out. */
export const ERROR_STREAK_COOLDOWN = 2;
// A failed call on this network takes 50-100 s to surface ("Network is busy",
// a node whose runtime died), so a 2-minute bench after 3 failures let one
// dead model eat several minutes of every chat (2026-11-30).
export const COOLDOWN_MS = 10 * 60_000;
/** How long a model sits out after a call so slow the caller gave up on it. */
export const SLOW_COOLDOWN_MS = 30 * 60_000;
const EWMA = 0.2;
/**
 * An error rate halves every this long with no new call. A model the router
 * stops picking gets no successes to clear its record, so errors from a GPU
 * that was down for an hour kept the house 9B out of "auto" all evening
 * while it answered in 16 s (2026-12-20).
 */
export const ERROR_HALF_LIFE_MS = 15 * 60_000;
/** One wait counts as at most this long, so a single cold start does not bury a model. */
export const MAX_SAMPLE_WAIT_MS = 120_000;
/** The wait assumed for a model nobody has timed. */
export const DEFAULT_WAIT_MS = 400;
/** A measured wait is half forgotten after this long without a call. */
export const WAIT_HALF_LIFE_MS = 20 * 60_000;
/** Waits move faster than speeds: the queue changes by the minute. */
const WAIT_EWMA = 0.35;
/** Faster than this per token is a node that sent its answer in one piece, not a speed. */
const MIN_PLAUSIBLE_MS_PER_TOKEN = 2;
/** One observation counts as at most this slow (ms per output token). */
export const MAX_SAMPLE_MS_PER_TOKEN = 400;

export type QualityRow = { ok: number; fail: number };
export type HealthRow = {
  /** EWMA ms per output token (generation speed). */
  msPerToken?: number;
  /** EWMA ms to first byte / fixed overhead. */
  overheadMs?: number;
  /** EWMA ms from the request to the first token, measured (queue + auction + load). */
  waitMs?: number;
  /** EWMA error rate 0..1. */
  errorRate: number;
  errorStreak: number;
  coolUntil?: number;
  calls: number;
  /** When the last call was counted (ms): old errors fade from then. */
  lastAt?: number;
};

export type Snapshot = {
  v: 1;
  quality: Record<string, QualityRow>; // key: model \u0001 category
  health: Record<string, HealthRow>;
};

const key = (model: string, category: Category) => `${model}\u0001${category}`;

export class Stats {
  quality = new Map<string, QualityRow>();
  health = new Map<string, HealthRow>();
  /** Bumped on every change; a store saves when it moved. */
  version = 0;

  static from(s?: Snapshot | null): Stats {
    const st = new Stats();
    if (s?.v === 1) {
      for (const [k, v] of Object.entries(s.quality ?? {})) st.quality.set(k, { ok: +v.ok || 0, fail: +v.fail || 0 });
      for (const [k, v] of Object.entries(s.health ?? {})) st.health.set(k, { ...v, coolUntil: undefined, errorStreak: 0 });
    }
    return st;
  }

  snapshot(): Snapshot {
    return { v: 1, quality: Object.fromEntries(this.quality), health: Object.fromEntries(this.health) };
  }

  /** Posterior mean: the prior as PRIOR_WEIGHT pseudo-counts plus real outcomes. */
  qualityOf(model: string, category: Category, priorQ: number): number {
    const r = this.quality.get(key(model, category));
    if (!r) return priorQ;
    return (priorQ * PRIOR_WEIGHT + r.ok) / (PRIOR_WEIGHT + r.ok + r.fail);
  }

  observations(model: string, category: Category): number {
    const r = this.quality.get(key(model, category));
    return r ? r.ok + r.fail : 0;
  }

  recordOutcome(model: string, category: Category, ok: boolean) {
    const k = key(model, category);
    const r = this.quality.get(k) ?? { ok: 0, fail: 0 };
    if (ok) r.ok += 1;
    else r.fail += 1;
    // Cap total so old evidence decays and the model can recover.
    const total = r.ok + r.fail;
    if (total > 200) {
      r.ok *= 200 / total;
      r.fail *= 200 / total;
    }
    this.quality.set(k, r);
    this.version++;
  }

  /**
   * `genMs` is the time from the first token to the last. Without it the
   * speed is guessed from the whole call, which on this network is mostly
   * queue and auction: a 60-token answer after a 30 s wait read as 400 ms a
   * token for a GPU that writes 30 a second.
   */
  recordCall(model: string, r: { ok: boolean; ms: number; outTokens: number; genMs?: number; firstTokenMs?: number }, now = Date.now()) {
    const h = this.health.get(model) ?? { errorRate: 0, errorStreak: 0, calls: 0 };
    h.calls += 1;
    h.errorRate = this.faded(h, now) * (1 - EWMA) + (r.ok ? 0 : 1) * EWMA;
    h.lastAt = now;
    if (r.ok) {
      h.errorStreak = 0;
      h.coolUntil = undefined;
      if (r.outTokens > 8) {
        // Split wall time into overhead + per-token cost with a fixed 400 ms overhead guess.
        // Capped: a cold model load on a node (60-100 s once) must not
        // read as the model's speed forever; EWMA does the rest.
        const measured = r.genMs !== undefined ? r.genMs / r.outTokens : undefined;
        const per = Math.min(MAX_SAMPLE_MS_PER_TOKEN, measured !== undefined && measured >= MIN_PLAUSIBLE_MS_PER_TOKEN ? measured : Math.max(1, (r.ms - 400) / r.outTokens));
        h.msPerToken = h.msPerToken === undefined ? per : h.msPerToken * (1 - EWMA) + per * EWMA;
        h.overheadMs = h.overheadMs === undefined ? 400 : h.overheadMs * (1 - EWMA) + 400 * EWMA;
      }
      // The wait for the first token is the queue and the auction: on a busy
      // night it is most of what the person sits through (the house 4B took
      // 25 to 54 s to answer three lines, the GPU 9B 8 s; 2026-12-20).
      if (r.firstTokenMs !== undefined && r.firstTokenMs >= 0) {
        const wait = Math.min(MAX_SAMPLE_WAIT_MS, r.firstTokenMs);
        h.waitMs = h.waitMs === undefined ? wait : h.waitMs * (1 - WAIT_EWMA) + wait * WAIT_EWMA;
      }
    } else {
      // A call that died waiting says the queue is at least that long.
      if (r.ms > 0) {
        const wait = Math.min(MAX_SAMPLE_WAIT_MS, r.ms);
        h.waitMs = h.waitMs === undefined ? wait : h.waitMs * (1 - WAIT_EWMA) + wait * WAIT_EWMA;
      }
      h.errorStreak += 1;
      if (h.errorStreak >= ERROR_STREAK_COOLDOWN) h.coolUntil = now + COOLDOWN_MS;
    }
    this.health.set(model, h);
    this.version++;
  }

  /**
   * A node answered but far too slowly to wait for (the caller moved on to
   * another model). One such call benches the model: a second person should
   * not sit through it too. 2026-12-20: "auto" kept devstral, whose only
   * server wrote 0.05 tokens a second, because a slow call is not an error.
   */
  recordSlow(model: string, now = Date.now()) {
    const h = this.health.get(model) ?? { errorRate: 0, errorStreak: 0, calls: 0 };
    h.calls += 1;
    h.errorRate = this.faded(h, now) * (1 - EWMA) + EWMA;
    h.lastAt = now;
    h.msPerToken = MAX_SAMPLE_MS_PER_TOKEN;
    h.coolUntil = Math.max(h.coolUntil ?? 0, now + SLOW_COOLDOWN_MS);
    this.health.set(model, h);
    this.version++;
  }

  /** Sitting out after repeated errors. */
  cooling(model: string, now = Date.now()): boolean {
    const h = this.health.get(model);
    return !!h?.coolUntil && h.coolUntil > now;
  }

  /** The recent error rate, faded by the time since the last call. */
  errorRate(model: string, now = Date.now()): number {
    const h = this.health.get(model);
    return h ? this.faded(h, now) : 0;
  }

  private faded(h: HealthRow, now: number): number {
    if (!h.lastAt || now <= h.lastAt) return h.errorRate;
    return h.errorRate * Math.pow(0.5, (now - h.lastAt) / ERROR_HALF_LIFE_MS);
  }

  msPerToken(model: string): number | undefined {
    return this.health.get(model)?.msPerToken;
  }

  /** Learned wait for the first token (queue, auction, model load), ms. */
  waitMs(model: string, now = Date.now(), rest = DEFAULT_WAIT_MS): number | undefined {
    const h = this.health.get(model);
    if (h?.waitMs === undefined) return undefined;
    // A queue seen a while ago is a guess: it fades back to `rest`, what the
    // caller would assume for a model nobody has timed, so a model that waited
    // once is tried again instead of being avoided for good. Fading to the
    // bare default made a model that had waited 31 s look instant two hours
    // later, ahead of ones never timed (2026-12-21).
    if (!h.lastAt || now <= h.lastAt) return h.waitMs;
    return rest + (h.waitMs - rest) * Math.pow(0.5, (now - h.lastAt) / WAIT_HALF_LIFE_MS);
  }
}

/** Where learned stats live between processes. */
export interface StatsStore {
  load(): Promise<Snapshot | null>;
  save(s: Snapshot): Promise<void>;
}

export class MemoryStore implements StatsStore {
  data: Snapshot | null = null;
  async load() {
    return this.data;
  }
  async save(s: Snapshot) {
    this.data = JSON.parse(JSON.stringify(s));
  }
}
