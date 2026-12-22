// Server wiring for Auto Earn: the site database, the session and node-signature
// checks, and the node -> account link behind ./api.ts.
import "server-only";
import { checkNodeRequest } from "../accounts/node-auth";
import { cloudSql, currentUser, rateLimit, sameOrigin, siteUrl } from "../chat/server";
import { ownerLookup } from "../market/settle";
import type { AutoEarnApiDeps } from "./api";
import { createBudgetAuthority, type BudgetAuthority } from "./budget";
import { createReceiptStore, type ReceiptStore } from "./receipts";
import { createReportStore, type ReportStore } from "./reports";
import { createRouteStore, type RouteStore } from "./routes";

let _budget: BudgetAuthority | null = null;
/** The one budget authority: every node of an account reserves through it. */
export const budgetAuthority = (): BudgetAuthority => (_budget ??= createBudgetAuthority({ sql: cloudSql }));
let _routes: RouteStore | null = null;
export const routeStore = (): RouteStore => (_routes ??= createRouteStore({ sql: cloudSql }));
let _receipts: ReceiptStore | null = null;
export const receiptStore = (): ReceiptStore => (_receipts ??= createReceiptStore({ sql: cloudSql }));
let _reports: ReportStore | null = null;
export const reportStore = (): ReportStore => (_reports ??= createReportStore({ sql: cloudSql }));

/** A node asks at most this often per hour, all Auto Earn calls together. */
const NODE_CALLS_PER_HOUR = 7200;

/** The wiring for the /api/v1/auto-earn routes. */
export const autoEarnApiDeps = (): AutoEarnApiDeps => ({
  // A browser session or a full API key; a key an MCP client got through OAuth is not the operator.
  currentUser,
  sameOrigin,
  // The same signed envelope as a fleet poll; the request rides in `state`, whose hash is signed.
  checkNode: (body, maxPayloadBytes) => checkNodeRequest(siteUrl(), body, "poll", undefined, maxPayloadBytes),
  // The account the node linked itself to with its identity key (fleet_node_meta, full peer id match).
  ownerOf: ownerLookup(cloudSql),
  budget: budgetAuthority(),
  routes: routeStore(),
  receipts: receiptStore(),
  reports: reportStore(),
  rateLimit: (key) => rateLimit(key, NODE_CALLS_PER_HOUR).ok,
});
