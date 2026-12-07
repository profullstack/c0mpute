import { fleetFor } from "@/lib/accounts/server";
import { apiPreflight, withApiCors } from "@/lib/chat/api-cors";
import { meShowsBalance, profileOnlyMe } from "@/lib/chat/oauth";
import { balanceFor, currentUser, json, unauthorized } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

async function read(req: Request) {
  // OAuth keys with the "inference" scope may read who they are and the balance they spend;
  // "db" keys (database managers such as dbml.db) who they are, to bind a sign-in to this id;
  // "profile" keys only who they are (no balance): identity-only "Sign in with c0mpute".
  const user =
    (await currentUser(req, { scope: "inference" })) ?? (await currentUser(req, { scope: "db" })) ?? (await currentUser(req, { scope: "profile" }));
  if (!user) return unauthorized();
  const money = meShowsBalance(user);
  // A profile-only key: identity and nothing else (no balance, CoinPay link, payouts or age check).
  if (!money) return json(profileOnlyMe(user));
  // What this person can spend on inference: money they topped up plus what
  // their nodes earned. Null when Infernet is unreachable or no account is
  // linked yet, which is not an error - chat then runs on the free tier.
  // An app-held (OAuth) key never sees the fleet.
  const nodesWanted = new URL(req.url).searchParams.get("nodes") === "1" && user.token_kind !== "oauth";
  const [balance, fleet] = await Promise.all([money ? balanceFor(user.coinpay_sub) : Promise.resolve(null), nodesWanted ? fleetFor(user.id).catch(() => null) : Promise.resolve(null)]);
  return json({
    id: user.id,
    did: user.did,
    name: user.name,
    auth: user.token_kind,
    coinpay: !!user.coinpay_sub,
    payouts_ready: !!user.coinpay_sub,
    adult_verified_at: user.adult_verified_at ?? null,
    balance: balance
      ? {
          spendable_usd: balance.total_spendable_usd ?? "0.000000",
          earned_spendable_usd: balance.earned_spendable_usd ?? "0.000000",
          prepaid_available_usd: balance.prepaid_available_usd ?? "0.000000",
        }
      : null,
    // ?nodes=1: the linked nodes too (what `c0mpute whoami` and the TUI show).
    ...(fleet ? { nodes: fleet.nodes.map((n) => ({ node: n.node, label: n.label, online: n.online, verified: n.verified, tags: n.tags, version: n.version })), totals: fleet.totals } : {}),
  });
}

export async function GET(req: Request) {
  return withApiCors(await read(req));
}

/** Browser preflight: an app's own page calls this with its OAuth key (lib/chat/api-cors.ts). */
export function OPTIONS() {
  return apiPreflight();
}
