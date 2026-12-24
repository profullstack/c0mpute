// Can this buyer pay for an auction job? Nodes ask before they bid
// (GET /api/v1/market/payable), so a buyer whose node is linked to no account,
// or to an account with no money, no longer gets work for free.
//
// 2026-12-24: 729,924 jobs ($740 of agreed prices) had been run for buyers
// settlement could not charge, almost all because the buying node was linked
// to no account. Settlement can only refuse after the work is done; this lets
// a worker refuse before it starts.
//
// No "server-only" import: the pure decision is tested with plain fakes.
import type { Owner, OwnerOf } from "./settle";

export type PayableReason = "own" | "house" | "balance" | "not_linked" | "no_coinpay" | "no_balance" | "unknown";
export interface Payable {
  payable: boolean;
  reason: PayableReason;
}

export interface PayableDeps {
  ownerOf: OwnerOf;
  /** True for one of our own (house) CoinPay subjects. Throws when it cannot tell. */
  isHouse: (coinpaySub: string) => Promise<boolean>;
  /** Spendable USD, 0 when there is none. Throws when it cannot be read. */
  spendable: (coinpaySub: string) => Promise<number>;
}

/**
 * Whether `buyer` can be charged for a job `worker` would run:
 * - the buyer's node is linked to the worker's own account: free and fine;
 * - a house account: our own traffic, served as before;
 * - an account with CoinPay and a positive balance: it will be charged.
 * Anything else is not payable. When billing cannot be asked the answer is
 * "unknown", which a worker treats as payable: an outage of this site must not
 * stop the network.
 */
export async function payableFor(buyer: string, worker: string | null, deps: PayableDeps): Promise<Payable> {
  let owner: Owner | null;
  try {
    owner = await deps.ownerOf(buyer);
  } catch {
    return { payable: true, reason: "unknown" };
  }
  if (!owner) return { payable: false, reason: "not_linked" };
  if (worker) {
    const w = await deps.ownerOf(worker).catch(() => null);
    if (w && w.user_id === owner.user_id) return { payable: true, reason: "own" };
  }
  if (!owner.coinpay_sub) return { payable: false, reason: "no_coinpay" };
  try {
    if (await deps.isHouse(owner.coinpay_sub)) return { payable: true, reason: "house" };
    return (await deps.spendable(owner.coinpay_sub)) > 0 ? { payable: true, reason: "balance" } : { payable: false, reason: "no_balance" };
  } catch {
    return { payable: true, reason: "unknown" };
  }
}

/** A libp2p peer id as nodes print it (base58, 12D3KooW... or Qm...). */
export const isPeerId = (s: string | null): s is string => !!s && /^(12D3KooW|Qm)[1-9A-HJ-NP-Za-km-z]{30,60}$/.test(s);
