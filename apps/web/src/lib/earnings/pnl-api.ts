// The HTTP half of /api/v1/earnings, with its dependencies passed in so the
// auth and tenant-isolation tests run without the site database or Infernet.
//
// The account is always the one the request's own credentials name. Nothing in
// a query string or body can pick another account: there is no user or account
// parameter to send.

import { parseWindow, type EarningsDoc, type WindowKey } from "./pnl";
import { CostError } from "./pnl-service";

type ApiUser = { id: string; coinpay_sub: string | null };

export interface EarningsApiDeps {
  /** The signed-in account for this request (browser session or API key), or null. */
  currentUser: (req: Request) => Promise<ApiUser | null>;
  /** Cookie-authenticated writes must come from our own pages. */
  sameOrigin: (req: Request) => boolean;
  doc: (user: ApiUser, window: WindowKey) => Promise<EarningsDoc>;
  costs: (userId: string) => Promise<unknown>;
  setCosts: (userId: string, body: unknown) => Promise<unknown>;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const err = (status: number, code: string, message: string) => json({ error: { message, type: code, code: status } }, status);
const unauthorized = () => err(401, "unauthorized", "Sign in at https://c0mpute.com/signin, or send Authorization: Bearer c0k_... from https://c0mpute.com/account.");

/** GET /api/v1/earnings?window=24h|7d|30d|all */
export async function getEarnings(req: Request, d: EarningsApiDeps): Promise<Response> {
  const user = await d.currentUser(req);
  if (!user) return unauthorized();
  const raw = new URL(req.url).searchParams.get("window");
  if (raw !== null && parseWindow(raw) !== raw) return err(400, "bad_request", "window: 24h, 7d, 30d or all");
  try {
    return json(await d.doc({ id: user.id, coinpay_sub: user.coinpay_sub }, parseWindow(raw)));
  } catch (e) {
    console.error("earnings", e);
    return err(503, "unavailable", "could not read your earnings right now");
  }
}

/** GET /api/v1/earnings/costs */
export async function getCosts(req: Request, d: EarningsApiDeps): Promise<Response> {
  const user = await d.currentUser(req);
  if (!user) return unauthorized();
  try {
    return json({ nodes: await d.costs(user.id) });
  } catch (e) {
    console.error("earnings costs", e);
    return err(503, "unavailable", "could not read your node costs right now");
  }
}

/** PUT /api/v1/earnings/costs {"nodes":[{"node","monthly_usd","hourly_usd","note"}]} */
export async function putCosts(req: Request, d: EarningsApiDeps): Promise<Response> {
  const user = await d.currentUser(req);
  if (!user) return unauthorized();
  if (!d.sameOrigin(req)) return err(403, "forbidden", "cross-site request refused");
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return err(400, "bad_request", "send a JSON body");
  }
  try {
    return json({ nodes: await d.setCosts(user.id, body) });
  } catch (e) {
    if (e instanceof CostError) return err(e.status, e.code, e.message);
    console.error("earnings costs", e);
    return err(503, "unavailable", "could not save your node costs right now");
  }
}
