// Server wiring for rentals (DIP 0038): SQLite Cloud, the Infernet house charge
// (kinds rent.shell / rent.desktop / rent.w3bs / rent.browser / rent.mac), the balance check and the host list.

import { balanceFor, cloudSql, env, infernet, json, siteUrl } from "../chat/server";
import { houseFeeRate } from "../billing/house-fee";
import { accountStore } from "../accounts/server";
import { nodeKey } from "../earnings/store";
import { createRentalsService, parseHosts, RentalError, type Charger, type RentalsService } from "./service";
import { createRentalsStore } from "./store";

const charge: Charger = async (subject, body) => {
  try {
    const r = await infernet(
      "/api/v1/billing/usage-charge",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "house", ...body }), signal: AbortSignal.timeout(15_000) },
      { subject },
    );
    const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (r.status >= 400) return { error: String(data.error ?? `billing answered ${r.status}`) };
    const dd = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
    const bal = Number(dd.balance_usd);
    const balance_usd = Number.isFinite(bal) ? bal : null;
    return dd.charged === true ? { charged: true, balance_usd } : { charged: false, reason: String(dd.reason ?? "insufficient_balance"), balance_usd };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

/** vienna (seed.vienna, node AmaKBdpB): /mnt/vdb disk, public :28000-28199. */
export const DEFAULT_RENT_HOSTS = "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB,12D3KooWS4GCJ6c46n3yN6vKTAmQ2Faqx1Yufvkhob6bJxgFtvuX";
/** inference.vienna (node FtvuX, 8 cores, mostly idle): browser sessions go here, not to the busy seed.vienna. */
export const DEFAULT_BROWSER_HOSTS = "12D3KooWS4GCJ6c46n3yN6vKTAmQ2Faqx1Yufvkhob6bJxgFtvuX";

let _svc: RentalsService | null = null;
export const rentalsService = () =>
  (_svc ??= createRentalsService({
    store: createRentalsStore(cloudSql),
    charge,
    balance: async (sub) => {
      // Infernet's balance: total_spendable_usd (top-ups plus node earnings), a decimal string.
      const b = (await balanceFor(sub)) as { total_spendable_usd?: unknown; balance_usd?: unknown } | null;
      const n = Number(b?.total_spendable_usd ?? b?.balance_usd);
      return b && Number.isFinite(n) ? n : null;
    },
    // Our own rental hosts by peer id (not a secret); C0MPUTE_RENT_HOSTS replaces the list.
    hosts: () => parseHosts(env("C0MPUTE_RENT_HOSTS") || DEFAULT_RENT_HOSTS),
    // Peer Macs: the account the node is linked to (`c0mpute node link`), so its owner is credited.
    peerOwner: async (peer) => {
      const k = nodeKey(peer);
      const owner = k ? await accountStore().verifiedOwner(k.node) : null;
      return owner && owner.peer_id === peer ? owner.user_id : null;
    },
    // Which of those take browser sessions (C0MPUTE_BROWSER_HOSTS replaces the list).
    browserHosts: () => parseHosts(env("C0MPUTE_BROWSER_HOSTS") || DEFAULT_BROWSER_HOSTS),
    // Our own accounts (C0MPUTE_ADMIN_SUBS or an Infernet admin) run house boxes, uncharged.
    isAdmin: async (sub) => {
      if (env("C0MPUTE_ADMIN_SUBS").split(",").map((x) => x.trim()).includes(sub)) return true;
      const b = (await balanceFor(sub)) as { admin?: unknown } | null;
      return b?.admin === true;
    },
    houseFeeRate: () => houseFeeRate(env("C0MPUTE_HOUSE_FEE_RATE")),
    // Rent-a-mac (DIP 0044): a Mac is 2x the host's daily cost (default $6, see service.ts).
    macHostUsdPerDay: () => env("C0MPUTE_RENT_MAC_HOST_USD_PER_DAY") || undefined,
    // Apple's license asks a lessor to tell Apple before leasing: set to the date it was sent.
    macLeasing: () => /^\d{4}-\d{2}-\d{2}/.test(env("C0MPUTE_RENT_MAC_APPLE_NOTICE")),
    topUpUrl: `${siteUrl()}/checkout`,
  }));

/** A RentalError (or anything) as the API's error envelope. */
export function rentalErrorResponse(e: unknown) {
  if (e instanceof RentalError) return json({ error: { message: e.message, code: e.code, status: e.status, ...e.extra } }, e.status);
  console.error("rentals:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), code: "internal", status: 500 } }, 500);
}
