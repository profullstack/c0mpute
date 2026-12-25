import { isAdminAccount } from "@/lib/accounts/alerts-runner";
import { cloudSql, currentUser, json, unauthorized } from "@/lib/chat/server";
import { createGpuRentalsStore } from "@/lib/gpu-cloud/store";
import { activeRentals, anonymize, withRenters } from "@/lib/rentals/active";
import { rentalErrorResponse } from "@/lib/rentals/server";
import { createRentalsStore } from "@/lib/rentals/store";

export const dynamic = "force-dynamic";

const rentals = createRentalsStore(cloudSql);
const gpus = createGpuRentalsStore(cloudSql);

/**
 * GET /api/v1/rentals/active: every active rental on c0mpute.
 *
 * Our own accounts get {view: "admin"} with renter, host, address and money;
 * any other signed-in account gets {view: "anonymous"}: type, running or
 * starting, and a rough age. No password, key or connect link in either.
 * `missing` lists any kind that could not be read.
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    // If the admin check itself fails, the answer is the anonymous view.
    const admin = await isAdminAccount(user.id).catch((e) => {
      console.error("active rentals: admin check:", e);
      return false;
    });
    const { rows, missing } = await activeRentals({ sql: cloudSql, rentals, gpus });
    const data = admin ? await withRenters(cloudSql, rows) : anonymize(rows, Date.now());
    return json({ object: "list", view: admin ? "admin" : "anonymous", count: data.length, data, missing }, 200, { "cache-control": "private, no-store" });
  } catch (e) {
    return rentalErrorResponse(e);
  }
}
