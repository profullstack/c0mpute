// Autoscaling for account databases (DIP 0047 phase 3, item 2).
//
// Once per metered hour the controller looks at what a database used of the
// size it has (the hourly app meter, lib/disk/apps.ts) and at how often
// Postgres found a page in memory (pg_stat_database, read through the
// database's own SQL door), and moves memory and CPU one step:
//
//   up    the hour averaged over 70% of its CPU, or over 85% of its memory,
//         or its buffer cache hit ratio was under 95%
//   down  the hour was idle (under 10% CPU): CPU one step; memory too when it
//         used under 40% of it and the cache was not missing
//
// between the smallest size and the database's own max. A step is a resize
// job for the cloud node (`c0mpute db create` at the new size: one restart),
// so it is rare by design: an hour at the new size before anything else is
// judged, and nothing goes down within COOLDOWN_DOWN_MS of the last resize.
// An account with unpaid usage is never made bigger.

import type { Row, Sql } from "../chat/store";
import { APPS_SCHEMA } from "../disk/apps";
import { ensureDbSchema, LIMITS, type DbRow, type DbStore } from "./service";

const HOUR_MS = 3_600_000;
/** The sizes a database steps through. */
export const MEMORY_STEPS = [256, 512, 1024, 2048];
export const CPU_STEPS = [250, 500, 1000, 2000];
export const CPU_UP = 0.7;
export const MEMORY_UP = 0.85;
export const CACHE_HIT_UP = 0.95;
export const CPU_IDLE = 0.1;
/** Memory steps down only when the hour used under this share of it (half the size still leaves room). */
export const MEMORY_DOWN = 0.4;
/** A cache hit ratio at or above this does not hold memory up. */
export const CACHE_HIT_OK = 0.99;
/** Nothing steps down this soon after the last resize. */
export const COOLDOWN_DOWN_MS = 6 * HOUR_MS;
/** An hour metered for less than this is not judged (the database was restarting or moving). */
export const MIN_SECS = 1800;
/** Fewer page lookups than this in the window say nothing about the cache. */
export const MIN_CACHE_BLOCKS = 50_000;

/** One hour of one database: every holder's report for it added up. */
export type MeteredHour = { hour: number; secs: number; cpu_s: number; ram_gib_h: number };
export type Size = { memory_mb: number; millicpus: number };
export type Decision = Size & { reason: string };

const up = (steps: number[], v: number, max: number) => steps.find((s) => s > v && s <= max) ?? v;
const down = (steps: number[], v: number, min: number) => [...steps].reverse().find((s) => s < v && s >= min) ?? v;
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** What share of its CPU and memory a database used in an hour. */
export function utilization(h: MeteredHour, size: Size): { cpu: number; memory: number } {
  const cpus = size.millicpus / 1000;
  const cpu = h.secs > 0 && cpus > 0 ? h.cpu_s / (h.secs * cpus) : 0;
  const memory = h.secs > 0 && size.memory_mb > 0 ? h.ram_gib_h / (h.secs / 3600) / (size.memory_mb / 1024) : 0;
  return { cpu: Number.isFinite(cpu) ? cpu : 0, memory: Number.isFinite(memory) ? memory : 0 };
}

/**
 * The step to take after `hour` (the newest finished hour at the current
 * size), or null. `cacheHit` is the buffer cache hit ratio over about the
 * same hour, or null when there is nothing to go on.
 */
export function decide(o: { size: Size; max: Size; hour: MeteredHour; cacheHit: number | null; lastScaledMs: number | null; nowMs: number }): Decision | null {
  const { size, hour } = o;
  if (hour.secs < MIN_SECS) return null;
  const u = utilization(hour, size);
  const max = { memory_mb: Math.min(o.max.memory_mb, LIMITS.memory_mb.max), millicpus: Math.min(o.max.millicpus, LIMITS.cpus.max * 1000) };

  const next: Size = { ...size };
  const why: string[] = [];
  if (u.cpu > CPU_UP && up(CPU_STEPS, size.millicpus, max.millicpus) !== size.millicpus) {
    next.millicpus = up(CPU_STEPS, size.millicpus, max.millicpus);
    why.push(`CPU averaged ${pct(u.cpu)} of ${size.millicpus / 1000} for an hour`);
  }
  const cacheLow = o.cacheHit !== null && o.cacheHit < CACHE_HIT_UP;
  if ((u.memory > MEMORY_UP || cacheLow) && up(MEMORY_STEPS, size.memory_mb, max.memory_mb) !== size.memory_mb) {
    next.memory_mb = up(MEMORY_STEPS, size.memory_mb, max.memory_mb);
    why.push(u.memory > MEMORY_UP ? `memory averaged ${pct(u.memory)} of ${size.memory_mb} MiB for an hour` : `the buffer cache hit ratio was ${pct(o.cacheHit!)}`);
  }
  if (why.length) return { ...next, reason: `scaled up: ${why.join("; ")}` };

  // Down: only after an idle hour, and never soon after another resize.
  if (o.lastScaledMs !== null && o.nowMs - o.lastScaledMs < COOLDOWN_DOWN_MS) return null;
  if (u.cpu >= CPU_IDLE) return null;
  const min = { memory_mb: LIMITS.memory_mb.min, millicpus: LIMITS.cpus.min * 1000 };
  if (down(CPU_STEPS, size.millicpus, min.millicpus) !== size.millicpus) {
    next.millicpus = down(CPU_STEPS, size.millicpus, min.millicpus);
    why.push(`CPU averaged ${pct(u.cpu)} for an hour`);
  }
  const cacheFine = o.cacheHit === null || o.cacheHit >= CACHE_HIT_OK;
  if (u.memory < MEMORY_DOWN && cacheFine && down(MEMORY_STEPS, size.memory_mb, min.memory_mb) !== size.memory_mb) {
    next.memory_mb = down(MEMORY_STEPS, size.memory_mb, min.memory_mb);
    why.push(`memory averaged ${pct(u.memory)} of ${size.memory_mb} MiB`);
  }
  return why.length ? { ...next, reason: `scaled down after an idle hour: ${why.join("; ")}` } : null;
}

/** Cumulative page counters of a database (pg_stat_database). */
export type CacheCounters = { hit: number; read: number };
/** What the controller keeps between passes (c0_databases.scale_state). */
export type ScaleState = { hour?: number; cache?: CacheCounters & { at: number } };

export function parseState(s: string | null): ScaleState {
  try {
    const v = s ? (JSON.parse(s) as ScaleState) : {};
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/** The hit ratio between two readings, or null (too few lookups, counters reset, too far apart). */
export function cacheHitRatio(before: (CacheCounters & { at: number }) | undefined, now: CacheCounters, nowMs: number): number | null {
  if (!before || nowMs - before.at > 3 * HOUR_MS || nowMs <= before.at) return null;
  const hit = now.hit - before.hit;
  const read = now.read - before.read;
  if (hit < 0 || read < 0 || hit + read < MIN_CACHE_BLOCKS) return null;
  return hit / (hit + read);
}

export type AutoscaleDeps = {
  store: DbStore;
  /** Finished hours of one app since `sinceMs`, newest first. */
  hours: (appId: string, sinceMs: number) => Promise<MeteredHour[]>;
  /** The database's page counters now, or null when it did not answer. */
  cache: (db: DbRow) => Promise<CacheCounters | null>;
  /** Micro-USD the account owes (unpaid usage): it is not made bigger while this is over zero. */
  owedMicros: (userId: string) => Promise<number>;
  /** Whether the cloud node can take a resize job now. */
  nodeReady: () => Promise<boolean>;
  now?: () => number;
};

export type AutoscalePass = { judged: number; up: number; down: number; held: number };

export function createAutoscaler(d: AutoscaleDeps) {
  const now = d.now ?? (() => Date.now());

  /** Judge every database that has a new finished hour; queue at most one step each. */
  async function pass(): Promise<AutoscalePass> {
    const out: AutoscalePass = { judged: 0, up: 0, down: 0, held: 0 };
    if (!(await d.nodeReady().catch(() => false))) return out;
    for (const db of await d.store.autoscalable()) {
      if (!db.app_id) continue;
      const t = now();
      const lastScaledMs = db.scaled_at ? Date.parse(db.scaled_at) : null;
      // Only hours that ran entirely at the size it has now, and recent ones.
      const since = Math.max(t - 3 * HOUR_MS, lastScaledMs ?? 0, Date.parse(db.created_at) || 0);
      const hour = (await d.hours(db.app_id, since).catch(() => []))[0];
      const state = parseState(db.scale_state);
      if (!hour || hour.hour === state.hour) continue; // nothing new to judge
      const counters = await d.cache(db).catch(() => null);
      const cacheHit = counters ? cacheHitRatio(state.cache, counters, t) : null;
      await d.store.setScaleState(db.id, JSON.stringify({ hour: hour.hour, ...(counters ? { cache: { ...counters, at: t } } : {}) } satisfies ScaleState));
      out.judged++;

      const step = decide({ size: db, max: { memory_mb: db.max_memory_mb, millicpus: db.max_millicpus }, hour, cacheHit, lastScaledMs, nowMs: t });
      if (!step) continue;
      const bigger = step.memory_mb > db.memory_mb || step.millicpus > db.millicpus;
      if (bigger && (await d.owedMicros(db.user_id).catch(() => 1)) > 0) {
        out.held++; // unpaid usage: not made bigger
        continue;
      }
      if (await d.store.resize(db.id, step.memory_mb, step.millicpus, step.reason)) bigger ? out.up++ : out.down++;
    }
    return out;
  }

  return { pass };
}

export type Autoscaler = ReturnType<typeof createAutoscaler>;

/** The hours of an app from the filed usage reports (every holder's report for an hour added up). */
export function createUsageHours(sql: Sql) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      await ensureDbSchema(sql);
      for (const q of APPS_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  return async (appId: string, sinceMs: number): Promise<MeteredHour[]> => {
    await ensure();
    const rows = await sql.all(
      `SELECT hour, SUM(secs) AS secs, SUM(cpu_s) AS cpu_s, SUM(ram_gib_h) AS ram_gib_h FROM app_usage WHERE app_id = ? AND hour >= ? GROUP BY hour ORDER BY hour DESC LIMIT 6`,
      [appId, sinceMs],
    );
    return rows.map((r: Row) => ({ hour: Number(r.hour), secs: Math.min(Number(r.secs) || 0, 3600), cpu_s: Number(r.cpu_s) || 0, ram_gib_h: Number(r.ram_gib_h) || 0 }));
  };
}
