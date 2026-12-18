import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Paying for work beyond the free allowance, from the person's c0mpute balance.
 *
 * The person connects billing once (OAuth at c0mpute with the "billing" scope). The key they
 * grant is kept sealed, and used for one thing: POST /api/v1/billing/charge, kind "queue.job",
 * for the exact amount a held submission owes, under an idempotency key that names that
 * submission. c0mpute decides who is charged (the key's own person) and whether the balance
 * covers it; this code never names an account.
 */
export const BILLING_KIND = 'queue.job';
export const BILLING_SCOPES = ['profile', 'billing'];
/** c0mpute refuses a single app charge above this. */
export const MAX_CHARGE_MICROS = 50_000_000;

const key = (secret: string) => createHash('sha256').update(`c0q billing key|${secret}`).digest();

/** Seal a billing key for storage: AES-256-GCM, a fresh nonce each time. */
export function seal(secret: string, text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(secret), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url')}`;
}

/** The key a sealed value holds, or null when it was not sealed with this secret or was altered. */
export function open(secret: string, sealed: string | null | undefined): string | null {
  if (!sealed?.startsWith('v1.')) return null;
  try {
    const raw = Buffer.from(sealed.slice(3), 'base64url');
    const d = createDecipheriv('aes-256-gcm', key(secret), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export type ChargeResult =
  | { ok: true; balanceMicros: number | null }
  /** The balance does not cover it, or the account has no balance to draw on. */
  | { ok: false; why: 'insufficient'; reason: string; balanceMicros: number | null; topUpUrl: string }
  /** c0mpute no longer accepts the key: billing has to be connected again. */
  | { ok: false; why: 'unauthorized' }
  /** No answer, or one that says nothing about the charge: the same request may be sent again. */
  | { ok: false; why: 'unavailable'; message: string };

const micros = (usd: unknown) => (Number.isFinite(Number(usd)) ? Math.round(Number(usd) * 1e6) : null);

/** Charge `amountMicros` to the person behind `token`. Safe to repeat with the same `idemKey`. */
export async function chargeBalance(
  fetchImpl: typeof fetch, origin: string, token: string,
  charge: { idemKey: string; amountMicros: number; meta: Record<string, unknown> },
): Promise<ChargeResult> {
  let r: Response;
  try {
    r = await fetchImpl(`${origin}/api/v1/billing/charge`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ idem_key: charge.idemKey, kind: BILLING_KIND, cost_usd: charge.amountMicros / 1e6, meta: charge.meta }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e: any) {
    return { ok: false, why: 'unavailable', message: `c0mpute billing did not answer (${e?.name ?? 'network error'})` };
  }
  const d: any = await r.json().catch(() => ({}));
  if (r.status === 200 && d?.charged === true) return { ok: true, balanceMicros: micros(d.balance_usd) };
  if (r.status === 402) {
    return { ok: false, why: 'insufficient', reason: String(d?.reason ?? 'insufficient_balance'), balanceMicros: micros(d?.balance_usd), topUpUrl: String(d?.top_up_url ?? `${origin}/checkout`) };
  }
  if (r.status === 401 || r.status === 403) return { ok: false, why: 'unauthorized' };
  return { ok: false, why: 'unavailable', message: `c0mpute billing answered ${r.status}${d?.error?.message ? `: ${String(d.error.message).slice(0, 200)}` : ''}` };
}

/** Give a key back to c0mpute. Best effort: a key that cannot be revoked is still forgotten here. */
export async function revokeKey(fetchImpl: typeof fetch, origin: string, token: string): Promise<void> {
  await fetchImpl(`${origin}/api/oauth/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
    signal: AbortSignal.timeout(8000),
  }).catch(() => {});
}
