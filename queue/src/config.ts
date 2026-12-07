import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  storage: 'local' | 's3';
  localDir: string;
  blobSecret: string;
  s3: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; region: string };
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
  };
}
