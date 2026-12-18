import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

const ALPHA = 'abcdefghjkmnpqrstvwxyz0123456789';
export function rand(len = 20): string {
  const b = randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHA[b[i] % ALPHA.length];
  return s;
}
export const newId = (prefix: string) => `${prefix}_${rand(20)}`;
export const newSecret = (prefix: string) => `${prefix}_${rand(40)}`;

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const hmac = (secret: string, s: string) => createHmac('sha256', secret).update(s).digest('hex');
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Signed URLs and credentials never reach stored messages or logs. */
export function scrub(s: unknown, max = 2000): string {
  return String(s ?? '')
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/\b(c0[qw]_)[a-z0-9]{8,}/g, '$1[redacted]')
    .slice(0, max);
}

/** Money is whole micro-USD everywhere; decimal strings at the edges, never floats in between. */
export function usdToMicros(v: unknown, field = 'max_cost_usd'): number {
  const s = typeof v === 'number' && Number.isFinite(v) ? v.toFixed(6) : String(v ?? '').trim();
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) throw new HttpError(422, 'bad_amount', `${field} must be a non-negative amount in USD with at most six decimals`);
  return Number(m[1]) * 1_000_000 + Number((m[2] ?? '').padEnd(6, '0'));
}
export function microsToUsd(n: unknown): string {
  const v = BigInt(Math.trunc(Number(n ?? 0)));
  return `${v / 1_000_000n}.${String(v % 1_000_000n).padStart(6, '0')}`;
}

export const sleep =(ms: number) => new Promise<void>((r) => setTimeout(r, ms));
