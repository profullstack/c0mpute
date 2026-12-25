// Server wiring for the earnings page: the site database, Infernet and the
// deployment's settings behind ./pnl-service.ts.
import "server-only";
import { balanceFor, cloudSql, currentUser, env, sameOrigin, spendStore } from "../chat/server";
import type { EarningsApiDeps } from "./pnl-api";
import { createPnlStore } from "./pnl-store";
import { createEarningsService, type EarningsService } from "./pnl-service";
import { earningsStore, marketSettlementOn } from "./recorder";
import { infernetHours, operatorNodes } from "./server";

let _service: EarningsService | null = null;
export const earningsService = (): EarningsService =>
  (_service ??= createEarningsService({
    earnings: earningsStore(),
    pnl: createPnlStore(cloudSql),
    spend: spendStore(),
    nodes: operatorNodes,
    settled: infernetHours,
    balance: async (sub) => (await balanceFor(sub)) as Record<string, unknown> | null,
    // The same list market settlement refuses to charge (./recorder.ts).
    houseSubs: () =>
      `${env("C0MPUTE_ADMIN_SUBS")},${env("C0MPUTE_HOUSE_SUBS")}`
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    marketSettlementLive: marketSettlementOn,
  }));

/** The wiring for the /api/v1/earnings routes: a browser session or a full API key, like the routes next to them. */
export const earningsApiDeps = (): EarningsApiDeps => ({
  currentUser,
  sameOrigin,
  doc: (user, window) => earningsService().doc(user, window),
  costs: (userId) => earningsService().costs(userId),
  setCosts: (userId, body) => earningsService().setCosts(userId, body),
});
