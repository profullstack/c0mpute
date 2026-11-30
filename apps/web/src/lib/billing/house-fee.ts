/**
 * The house fee: the one number for "we take a little bit" on work that runs
 * on the c0mpute stack (DIP 0041). Default 0.05%, so whoever runs the work
 * keeps 99.95%. Override with C0MPUTE_HOUSE_FEE_RATE (a fraction, 0 to 0.2);
 * anything else falls back to the default.
 *
 * Note: 0.05% is "keep 99.95%" (three nines), not five nines (that would be
 * 0.001%). Copy must say what the rate really is: use keepLabel().
 *
 * Today it is recorded on browser-session charges (meta house_fee_usd /
 * operator_usd). Those sessions run on our own nodes, so both parts are house
 * revenue until community hosts are paid out.
 */

export const DEFAULT_HOUSE_FEE_RATE = 0.0005;
const MAX_RATE = 0.2;

/** The configured rate (pass the raw env value; Next inlines process.env at build time). */
export function houseFeeRate(raw?: string | null): number {
  if (raw === undefined || raw === null || raw.trim() === "") return DEFAULT_HOUSE_FEE_RATE;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= MAX_RATE ? n : DEFAULT_HOUSE_FEE_RATE;
}

const micro = (usd: number) => Math.round(usd * 1_000_000) / 1_000_000;

/** Split a charge into the house fee and the operator's share, to the micro-dollar. */
export function splitHouseFee(usd: number, rate = DEFAULT_HOUSE_FEE_RATE): { house_fee_usd: number; operator_usd: number; house_fee_rate: number } {
  const fee = micro(usd * rate);
  return { house_fee_usd: fee, operator_usd: micro(usd - fee), house_fee_rate: rate };
}

/** "0.05%" */
export function feeLabel(rate = DEFAULT_HOUSE_FEE_RATE): string {
  return `${trim(rate * 100)}%`;
}

/** "99.95%": what the operator keeps. */
export function keepLabel(rate = DEFAULT_HOUSE_FEE_RATE): string {
  return `${trim(100 - rate * 100)}%`;
}

function trim(n: number): string {
  return String(Number(n.toFixed(4)));
}
