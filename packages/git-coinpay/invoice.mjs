import { createHash } from 'node:crypto';

const hex64 = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const addr = (v) => typeof v === 'string' && hex64.test(v);
export const digest = (...xs) => createHash('sha256').update(JSON.stringify(xs)).digest('hex');
export const portal = 'https://coinpayportal.com';
export function config(c, origin) {
  if (
    !c ||
    c.enabled !== true ||
    !/^c0mpute:\/\/[0-9a-f]{64}\/[a-z0-9-]{1,59}$/.test(origin) ||
    origin !== c.repository ||
    !addr(c.inbox)
  )
    throw Error('Repository has no matching enabled c0mpute invoice inbox.');
  const cap = c.maxAmountUsd ?? 1000,
    hourly = c.repositoryHourlyCap ?? 20;
  if (
    !Number.isSafeInteger(cap) ||
    cap < 1 ||
    cap > 1000 ||
    !Number.isSafeInteger(hourly) ||
    hourly < 1 ||
    hourly > 20
  )
    throw Error('Invalid invoice limits.');
  return {
    repository: origin,
    owner: origin.slice(10, 74),
    inbox: c.inbox,
    cap,
    hourly,
    repoHash: digest('c0mpute-git-repo-v1', origin),
  };
}
// Resolve only an explicitly saved local contact. The wire format always binds the full address.
export function resolvePayer(text, contacts) {
  const m =
    typeof text === 'string' && /^\/coinpay create @([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?= )/.exec(text);
  if (!m || addr(m[1])) return text;
  const rows = contacts();
  if (!Array.isArray(rows)) throw Error('Invalid local address book.');
  const hits = rows.filter((row) => row.name === m[1]);
  if (hits.length !== 1 || hits[0].blocked !== false || !addr(hits[0].address))
    throw Error('Payer must be one unblocked local DM contact or a full DM address.');
  return text.replace(m[0], '/coinpay create @' + hits[0].address);
}
export function command(text, cap) {
  if (typeof text !== 'string' || text.length > 550 || /[\p{Cc}\p{Cf}]/u.test(text))
    throw Error('Invalid command.');
  const m =
    /^\/coinpay create @([a-f0-9]{64}) \$?((?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,2})?)(?: USD)? "([^"\\]{1,240})"( --dry-run)?$/.exec(
      text,
    );
  if (!m || !m[3].trim()) throw Error('Use /coinpay create @<payer DM address> 25 USD "description".');
  const [whole, fraction = ''] = m[2].split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (cents < 1 || cents > cap * 100)
    throw Error('Amount exceeds repository limits or is below one cent.');
  return { payer: m[1], cents, description: m[3], dry: !!m[4] };
}
export function envelope(cfg, nonce, text) {
  if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce))
    throw Error('Use a 32-hex request ID.');
  command(text, cfg.cap);
  return 'c0mpute-git-invoice/1 ' + cfg.repoHash + ' ' + nonce + '\n' + text;
}
export function verifiedRequest(cfg, m) {
  if (!addr(m?.id) || !addr(m?.from) || typeof m?.text !== 'string' || m.text.length > 720) return null;
  const [header, line, ...more] = m.text.split('\n');
  const [ver, repo, nonce, ...extra] = header.split(' ');
  if (
    more.length ||
    extra.length ||
    ver !== 'c0mpute-git-invoice/1' ||
    repo !== cfg.repoHash ||
    !/^[a-f0-9]{32}$/.test(nonce ?? '')
  )
    return null;
  try {
    return {
      ...command(line, cfg.cap),
      actor: m.from,
      event: digest('c0mpute-git-event-v1', repo, m.from, nonce),
    };
  } catch {
    return null;
  }
}
export class BillingError extends Error {
  constructor(status) {
    super('CoinPay request failed (' + status + ').');
    this.status = status;
  }
}
export async function publish(cfg, req, { business, key, fetchImpl = fetch }) {
  if (!uuid.test(business) || typeof key !== 'string' || !key.trim())
    throw Error('Configure the repository CoinPay business and API key locally.');
  if (req.dry) throw Error('Dry runs cannot call CoinPay.');
  const keyId = 'c0mpute-git:' + req.event;
  const post = async (path, body, extra = {}) => {
    const res = await fetchImpl(portal + path, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, ...extra },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new BillingError(res.status);
    const b = await res.json();
    if (b?.success !== true || typeof b.idempotentReplay !== 'boolean')
      throw Error('Unrecognized invoice response.');
    return b;
  };
  const validRow = (r) =>
    r &&
    uuid.test(r.id) &&
    r.business_id === business &&
    r.currency === 'USD' &&
    r.crypto_currency === 'usdc_pol' &&
    (typeof r.amount === 'number' || typeof r.amount === 'string') &&
    Number(r.amount) === req.cents / 100;
  const c = await post(
    '/api/invoices',
    {
      business_id: business,
      amount: req.cents / 100,
      currency: 'USD',
      crypto_currency: 'usdc_pol',
      notes: req.description,
      source_reference: {
        provider: 'c0mpute_git',
        repository: 'c0mpute-git:' + cfg.repoHash,
        event_id: req.event,
        payer_ref: digest('c0mpute-git-payer-v1', cfg.repoHash, req.payer),
      },
      source_rate_limit: cfg.hourly,
    },
    { 'Idempotency-Key': keyId },
  );
  if (!validRow(c.invoice)) throw Error('Invoice did not match business, currency or amount.');
  if (!['draft', 'sent'].includes(c.invoice.status)) return { closed: true };
  const p = await post('/api/invoices/' + c.invoice.id + '/publish');
  const link = portal + '/now/' + c.invoice.id;
  if (
    !validRow(p.invoice) ||
    p.invoice.id !== c.invoice.id ||
    p.invoice.status !== 'sent' ||
    p.emailAttempted !== false ||
    typeof p.invoice.payment_address !== 'string' ||
    !p.invoice.payment_address.trim() ||
    p.paymentLink !== link
  )
    throw Error('Could not verify published payment details.');
  const fee = p.invoice.fee_rate,
    rate = Number(fee);
  if (
    fee === null ||
    fee === undefined ||
    String(fee).trim() === '' ||
    !Number.isFinite(rate) ||
    rate < 0 ||
    rate > 1
  )
    throw Error('Invalid invoice fee.');
  return { link, feeRate: rate };
}
