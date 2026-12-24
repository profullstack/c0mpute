// Server wiring for rentals (DIP 0038): SQLite Cloud, the Infernet house charge
// (kinds rent.shell / rent.desktop / rent.w3bs / rent.browser / rent.mac), the balance check and the host list.

import { balanceFor, cloudSql, env, json, siteUrl, store as chatStore } from "../chat/server";
import { houseFeeRate } from "../billing/house-fee";
import { accountStore } from "../accounts/server";
import { nodeKey } from "../earnings/store";
import { charge } from "./charge";
import { createRentalsService, DESKTOP_FREE_MINUTES_PER_DAY, parseHosts, RentalError, type RentalsService } from "./service";
import { createRentalsStore } from "./store";
import { createAlertStore } from "../accounts/alerts";
import { resendMailer } from "../gallery/email";
import { renderRentalMail } from "./mail";

export { charge };

/** vienna (seed.vienna, node AmaKBdpB): /mnt/vdb disk, public :28000-28199. */
export const DEFAULT_RENT_HOSTS = "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB,12D3KooWS4GCJ6c46n3yN6vKTAmQ2Faqx1Yufvkhob6bJxgFtvuX";
/** inference.vienna (node FtvuX, 8 cores, mostly idle): browser sessions go here, not to the busy seed.vienna. */
export const DEFAULT_BROWSER_HOSTS = "12D3KooWS4GCJ6c46n3yN6vKTAmQ2Faqx1Yufvkhob6bJxgFtvuX";

/** Our own accounts: C0MPUTE_ADMIN_SUBS or an Infernet admin. */
async function isAdminSub(sub: string): Promise<boolean> {
  if (!sub) return false;
  if (env("C0MPUTE_ADMIN_SUBS").split(",").map((x) => x.trim()).includes(sub)) return true;
  const b = (await balanceFor(sub)) as { admin?: unknown } | null;
  return b?.admin === true;
}

/** The account a node is linked to (`c0mpute node link`, verified with its identity key), or null. */
async function ownerOf(peer: string): Promise<string | null> {
  const k = nodeKey(peer);
  const owner = k ? await accountStore().verifiedOwner(k.node) : null;
  return owner && owner.peer_id === peer ? owner.user_id : null;
}

// Is this node linked to one of our own accounts? Hosts poll every 30 s, so the answer is kept
// for a few minutes (a node that was just linked is picked up within that time).
const HOUSE_TTL_MS = 5 * 60_000;
const _house = new Map<string, { at: number; ok: boolean }>();
async function houseOwned(peer: string): Promise<boolean> {
  const hit = _house.get(peer);
  if (hit && Date.now() - hit.at < (hit.ok ? HOUSE_TTL_MS : 60_000)) return hit.ok;
  let ok = false;
  try {
    const userId = await ownerOf(peer);
    const user = userId ? await chatStore().userById(userId) : null;
    ok = !!user?.coinpay_sub && (await isAdminSub(user.coinpay_sub));
  } catch {
    ok = false;
  }
  if (_house.size > 2_000) _house.clear();
  _house.set(peer, { at: Date.now(), ok });
  return ok;
}

/** One of our own rental hosts: listed in C0MPUTE_RENT_HOSTS (or the default list), or linked to one of our accounts. */
export async function isHouseHost(peer: string): Promise<boolean> {
  return parseHosts(env("C0MPUTE_RENT_HOSTS") || DEFAULT_RENT_HOSTS).includes(peer) || (await houseOwned(peer).catch(() => false));
}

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
    peerOwner: ownerOf,
    // A node linked to one of our own accounts hosts like a listed one (no list to edit per machine).
    houseOwned,
    // Which of those take browser sessions (C0MPUTE_BROWSER_HOSTS replaces the list).
    browserHosts: () => parseHosts(env("C0MPUTE_BROWSER_HOSTS") || DEFAULT_BROWSER_HOSTS),
    // Our own accounts (C0MPUTE_ADMIN_SUBS or an Infernet admin) run house boxes, uncharged.
    isAdmin: isAdminSub,
    houseFeeRate: () => houseFeeRate(env("C0MPUTE_HOUSE_FEE_RATE")),
    // Rent-a-mac (DIP 0044): a Mac is 2x the host's daily cost (default $6, see service.ts).
    macHostUsdPerDay: () => env("C0MPUTE_RENT_MAC_HOST_USD_PER_DAY") || undefined,
    // Apple's license asks a lessor to tell Apple before leasing: set to the date it was sent.
    macLeasing: () => /^\d{4}-\d{2}-\d{2}/.test(env("C0MPUTE_RENT_MAC_APPLE_NOTICE")),
    // Rent-a-desktop (DIP 0048): free minutes per account and IP bucket per UTC day; 0 turns the free tier off.
    desktopFreeMinutes: () => {
      const raw = env("C0MPUTE_RENT_DESKTOP_FREE_MINUTES").trim();
      const n = Number(raw);
      return raw !== "" && Number.isFinite(n) && n >= 0 ? n : DESKTOP_FREE_MINUTES_PER_DAY;
    },
    topUpUrl: `${siteUrl()}/checkout`,
    // The login details when a box is up: to the address given with the order, else the
    // renter's confirmed alert address. Never an unconfirmed CoinPay address.
    notifyRunning: async (r, details) => {
      const to = r.notify_email ?? (await confirmedEmail(r.user_id));
      if (!to) return;
      await resendMailer(await renderRentalMail(to, r, details, siteUrl()));
    },
  }));

let _alerts: ReturnType<typeof createAlertStore> | null = null;
/** The account's fleet alert address, when its owner confirmed it (double opt-in). */
async function confirmedEmail(userId: string): Promise<string | null> {
  const s = await (_alerts ??= createAlertStore(cloudSql)).get(userId).catch(() => null);
  return s?.email && s.email_verified ? s.email : null;
}

/** A RentalError (or anything) as the API's error envelope. */
export function rentalErrorResponse(e: unknown) {
  if (e instanceof RentalError) return json({ error: { message: e.message, code: e.code, status: e.status, ...e.extra } }, e.status);
  console.error("rentals:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), code: "internal", status: 500 } }, 500);
}
