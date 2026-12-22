// Auto Earn money: integer micro-USD (1 USD = 1_000_000), the same unit as the
// Rust side (node/crates/c0mpute-auto-earn/src/money.rs). Nothing here is a float.

import { MARKET_FEE_PCT } from "../market";

export const MICROS_PER_USD = 1_000_000;

/**
 * c0mpute's one market fee in basis points. It is MARKET_FEE_PCT and nothing
 * else: Auto Earn never adds a second fee on top.
 */
export const AUTO_EARN_FEE_BPS = MARKET_FEE_PCT * 100;

/** A non-negative safe integer: what every amount in this feature must be. */
export const isMicros = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
/** A safe integer of either sign (net amounts, corrections). */
export const isSignedMicros = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/**
 * "25", "0.50", "0.004" -> micro-USD. Digits, an optional dot, at most six
 * decimals; no sign, no exponent, no spaces inside. Null when it is not that.
 */
export function parseUsd(s: unknown): number | null {
  if (typeof s !== "string") return null;
  const t = s.trim();
  if (t.length === 0 || t.length > 24) return null;
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(t);
  if (!m) return null;
  const whole = BigInt(m[1]) * BigInt(MICROS_PER_USD) + BigInt((m[2] ?? "").padEnd(6, "0"));
  if (whole > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(whole);
}

/** Micro-USD as a decimal string with at least two decimals: "0.45", "12.00", "0.004". */
export function formatUsd(micros: number): string {
  const neg = micros < 0;
  const m = Math.abs(micros);
  const whole = Math.floor(m / MICROS_PER_USD);
  let digits = String(m % MICROS_PER_USD).padStart(6, "0");
  while (digits.length > 2 && digits.endsWith("0")) digits = digits.slice(0, -1);
  return `${neg ? "-" : ""}${whole}.${digits}`;
}

/** The platform fee on a gross amount, rounded down (the convention everywhere else). */
export function platformFee(grossMicros: number): number {
  return Number((BigInt(grossMicros) * BigInt(AUTO_EARN_FEE_BPS)) / 10_000n);
}
