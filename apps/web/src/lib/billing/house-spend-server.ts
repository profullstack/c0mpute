// Server wiring for the house spend guard (lib/billing/house-spend.ts): the
// site's SQLite Cloud database and the cap from C0MPUTE_HOUSE_SPEND_CAP_USD
// (which can only lower the $5/day ceiling).

import { cloudSql, env } from "../chat/server";
import { createHouseSpend, houseSpendCap, houseSpendKeyMatches, type HouseSpend } from "./house-spend";

let _guard: HouseSpend | null = null;
export const houseSpend = (): HouseSpend =>
  (_guard ??= createHouseSpend({ sql: cloudSql, cap: () => houseSpendCap(env("C0MPUTE_HOUSE_SPEND_CAP_USD")) }));

/**
 * The house automation's (riotcoder's) key for /api/v1/house/spend only:
 * C0MPUTE_HOUSE_SPEND_KEY in the c0mpute--prod vault. It opens nothing else,
 * so the automation never needs a house account's full c0k_ key.
 */
export const isHouseSpendKey = (authorization: string | null): boolean => houseSpendKeyMatches(authorization, env("C0MPUTE_HOUSE_SPEND_KEY"));
