// Server wiring for the house spend guard (lib/billing/house-spend.ts): the
// site's SQLite Cloud database and the cap from C0MPUTE_HOUSE_SPEND_CAP_USD
// (which can only lower the $5/day ceiling).

import { cloudSql, env } from "../chat/server";
import { createHouseSpend, houseSpendCap, type HouseSpend } from "./house-spend";

let _guard: HouseSpend | null = null;
export const houseSpend = (): HouseSpend =>
  (_guard ??= createHouseSpend({ sql: cloudSql, cap: () => houseSpendCap(env("C0MPUTE_HOUSE_SPEND_CAP_USD")) }));
