import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRESETS, presetId } from './presets.ts';
import { microsToUsd, usdToMicros } from './util.ts';

export interface Config {
  port: number;
  publicUrl: string;
  databaseUrl: string;
  /** c0mpute db (PostgreSQL on the c0mpute network) base URL. When set it is used instead of databaseUrl. */
  c0mputeDbUrl: string;
  c0mputeDbToken: string;
  /** A read replica of that database (same token). Stale-tolerant reads go there first. */
  c0mputeDbReadUrl: string;
  /** Seconds a key lookup may be reused; spares a round trip per request on a remote database. */
  authCacheSeconds: number;
  /** Bootstrap operator credential. Empty disables it. */
  adminKey: string;
  /** Sign in with c0mpute (OAuth 2.1 + PKCE, public client). No client id = web sign-in is off. */
  c0mputeOrigin: string;
  oauthClientId: string;
  oauthScope: string;
  /** c0mpute user ids (never emails) that are operators when they sign in. */
  operatorSubs: string[];
  /** Seals the pending sign-in cookie. */
  sessionSecret: string;
  sessionDays: number;
  /** Older hostnames that still answer: a browser opening `/` there is sent to publicUrl. */
  legacyHosts: string[];
  leaseSeconds: number;
  renewSeconds: number;
  /** Most leases one claim round trip may return. */
  claimLimit: number;
  maxAttempts: number;
  backoffBaseSeconds: number;
  maxInputBytes: number;
  maxRuntimeSeconds: number;
  retentionDays: number;
  maxGroupJobs: number;
  /** Default per-tenant quota of queued + running jobs. */
  maxOpenJobs: number;
  /** How long a losing attempt's object survives, covering in-flight uploads and finalization. */
  gcGraceSeconds: number;
  reapIntervalMs: number;
  gcIntervalMs: number;
  workerOnlineSeconds: number;
  urlTtlSeconds: number;
  /**
   * Price list, micro-USD, for every preset ("name@version"). All zero = the queue is unpriced.
   * Prices are quoted and capped, never charged: see `charge` in a quote or receipt.
   */
  rates: Record<string, Rate>;
  quoteTtlSeconds: number;
  /**
   * What each account may use per calendar month (UTC) for nothing, in micro-USD of list price.
   * Beyond it, work is paid from the person's c0mpute balance. Means nothing while unpriced.
   */
  freeMonthlyMicros: number;
  storage: 'local' | 's3';
  localDir: string;
  blobSecret: string;
  s3: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; region: string };
}

export interface Rate {
  per_job_micros: number;
  per_input_gib_micros: number;
}

/**
 * QUEUE_RATES is JSON: {"*": {"per_job_usd": "0.01", "per_input_gib_usd": "0.25"}, "hls": {...},
 * "video-4k-av1@1": {...}}. The most specific entry wins: "name@version", then "name", then "*".
 */
export function parseRates(json: string | undefined): Record<string, Rate> {
  let table: Record<string, any> = {};
  if (json && json.trim()) {
    try {
      table = JSON.parse(json);
    } catch {
      throw new Error('QUEUE_RATES is not valid JSON');
    }
    if (!table || typeof table !== 'object' || Array.isArray(table)) throw new Error('QUEUE_RATES must be a JSON object');
  }
  const micros = (v: unknown, what: string) => {
    if (v == null) return 0;
    try {
      return usdToMicros(v, what);
    } catch {
      throw new Error(`QUEUE_RATES: ${what} must be a USD amount with at most six decimals`);
    }
  };
  const out: Record<string, Rate> = {};
  for (const p of PRESETS) {
    const id = presetId(p);
    const r = table[id] ?? table[p.name] ?? table['*'] ?? {};
    out[id] = { per_job_micros: micros(r.per_job_usd, `${id}.per_job_usd`), per_input_gib_micros: micros(r.per_input_gib_usd, `${id}.per_input_gib_usd`) };
  }
  return out;
}

export function loadConfig(over: Partial<Config> = {}, env: Record<string, string | undefined> = process.env): Config {
  const num = (k: string, d: number) => (env[k] !== undefined && env[k] !== '' ? Number(env[k]) : d);
  const list = (v: string | undefined) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const port = num('PORT', 8790);
  const r2Account = env.R2_ACCOUNT_ID ?? '';
  const s3 = {
    endpoint: env.S3_ENDPOINT ?? (r2Account ? `https://${r2Account}.r2.cloudflarestorage.com` : ''),
    bucket: env.R2_BUCKET ?? env.S3_BUCKET ?? '',
    accessKeyId: env.R2_ACCESS_KEY_ID ?? env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? env.S3_SECRET_ACCESS_KEY ?? '',
    region: env.S3_REGION ?? 'auto',
  };
  const storage = (env.STORAGE_DRIVER as 'local' | 's3' | undefined) ?? (s3.accessKeyId && s3.bucket ? 's3' : 'local');
  return {
    port,
    publicUrl: (env.PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/+$/, ''),
    databaseUrl: env.DATABASE_URL ?? 'postgres://127.0.0.1:5432/c0mpute_queue',
    c0mputeDbUrl: (env.C0MPUTE_DB_URL ?? '').replace(/\/+$/, ''),
    c0mputeDbToken: env.C0MPUTE_DB_TOKEN ?? '',
    c0mputeDbReadUrl: (env.C0MPUTE_DB_READ_URL ?? '').replace(/\/+$/, ''),
    authCacheSeconds: num('AUTH_CACHE_SECONDS', env.C0MPUTE_DB_URL ? 15 : 0),
    adminKey: env.QUEUE_ADMIN_KEY ?? '',
    c0mputeOrigin: (env.C0MPUTE_ORIGIN ?? 'https://c0mpute.com').replace(/\/+$/, ''),
    oauthClientId: env.C0MPUTE_OAUTH_CLIENT_ID ?? '',
    // "profile": c0mpute's identity-only scope (who you are, nothing else): all the queue needs.
    oauthScope: env.C0MPUTE_OAUTH_SCOPE ?? 'profile',
    operatorSubs: list(env.QUEUE_OPERATOR_SUBS),
    sessionSecret: env.SESSION_SECRET ?? createHash('sha256').update(`c0q session|${env.BLOB_SECRET ?? env.QUEUE_ADMIN_KEY ?? 'dev-only-blob-secret'}`).digest('hex'),
    sessionDays: num('SESSION_DAYS', 30),
    legacyHosts: list(env.LEGACY_HOSTS).map((h) => h.toLowerCase()),
    leaseSeconds: num('LEASE_SECONDS', 90),
    renewSeconds: num('RENEW_SECONDS', 20),
    claimLimit: num('CLAIM_LIMIT', 1),
    maxAttempts: num('MAX_ATTEMPTS', 3),
    backoffBaseSeconds: num('BACKOFF_BASE_SECONDS', 15),
    maxInputBytes: num('MAX_INPUT_BYTES', 2 * 1024 ** 3),
    maxRuntimeSeconds: num('MAX_RUNTIME_SECONDS', 3600),
    retentionDays: num('RETENTION_DAYS', 7),
    maxGroupJobs: 100,
    maxOpenJobs: num('MAX_OPEN_JOBS', 1000),
    gcGraceSeconds: num('GC_GRACE_SECONDS', 3600),
    reapIntervalMs: num('REAP_INTERVAL_MS', 5000),
    gcIntervalMs: num('GC_INTERVAL_MS', 5 * 60_000),
    workerOnlineSeconds: num('WORKER_ONLINE_SECONDS', 60),
    urlTtlSeconds: num('URL_TTL_SECONDS', 3600),
    rates: parseRates(env.QUEUE_RATES),
    quoteTtlSeconds: num('QUOTE_TTL_SECONDS', 900),
    freeMonthlyMicros: env.QUEUE_FREE_MONTHLY_USD ? usdToMicros(env.QUEUE_FREE_MONTHLY_USD, 'QUEUE_FREE_MONTHLY_USD') : 0,
    storage,
    localDir: env.STORAGE_DIR ?? join(tmpdir(), 'c0mpute-queue-blobs'),
    blobSecret: env.BLOB_SECRET ?? env.QUEUE_ADMIN_KEY ?? 'dev-only-blob-secret',
    s3,
    ...over,
  };
}

/** Limits the operator publishes in the submission UI and API. */
export function publicLimits(cfg: Config) {
  return {
    max_input_bytes: cfg.maxInputBytes,
    max_runtime_seconds: cfg.maxRuntimeSeconds,
    retention_days: cfg.retentionDays,
    max_group_jobs: cfg.maxGroupJobs,
    max_open_jobs: cfg.maxOpenJobs,
    max_attempts: cfg.maxAttempts,
    lease_seconds: cfg.leaseSeconds,
    renew_seconds: cfg.renewSeconds,
    claim_limit: cfg.claimLimit,
    quote_ttl_seconds: cfg.quoteTtlSeconds,
  };
}

export const isPriced = (cfg: Config) => Object.values(cfg.rates).some((r) => r.per_job_micros > 0 || r.per_input_gib_micros > 0);

/** The terms, in words, wherever an amount is shown. */
export const chargeNote = (cfg: Config) => (isPriced(cfg)
  ? `Each account gets $${microsToUsd(cfg.freeMonthlyMicros).replace(/0{4}$/, '')} of work free per calendar month. Beyond that, a batch is paid from your c0mpute balance when you submit it, and it runs once the payment is confirmed. Jobs that fail or are canceled are not billed: what was paid for them stays as credit and is used first next time. max_cost_usd caps what a submission and its reruns can come to.`
  : 'This queue has no prices set: nothing is charged.');

/** What was taken for one batch. `micros` is what c0mpute confirmed, never an estimate. */
export function chargeOf(cfg: Config, micros: unknown = 0, payment = 'none') {
  const n = Number(micros ?? 0);
  return {
    status: n > 0 ? 'charged' : payment === 'pending' ? 'payment_pending' : payment === 'refused' ? 'payment_refused' : 'not_charged',
    charged_micros: n,
    charged_usd: microsToUsd(n),
    note: chargeNote(cfg),
  };
}

/** The published price list and who runs the work. */
export function publicPricing(cfg: Config) {
  return {
    currency: 'USD',
    priced: isPriced(cfg),
    rates: Object.fromEntries(Object.entries(cfg.rates).map(([id, r]) => [id, {
      per_job_usd: microsToUsd(r.per_job_micros), per_input_gib_usd: microsToUsd(r.per_input_gib_micros),
    }])),
    max_cost_required: isPriced(cfg),
    free_monthly_micros: isPriced(cfg) ? cfg.freeMonthlyMicros : null,
    free_monthly_usd: isPriced(cfg) ? microsToUsd(cfg.freeMonthlyMicros) : null,
    paid_from: isPriced(cfg) ? 'c0mpute balance' : null,
    charge: chargeOf(cfg),
  };
}

/** Queue jobs run only on machines the operator enrolled. Public P2P execution is a separate product. */
export const EXECUTION = {
  modes: ['trusted'],
  default: 'trusted',
  p2p: false,
  note: 'Jobs run on the operator\'s own enrolled workers. Public peer-to-peer execution is not offered here: it needs an explicit opt-in and a CoinPay reservation and settlement, which are not defined yet.',
} as const;
