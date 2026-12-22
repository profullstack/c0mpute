import { getRoutes, putRoutes } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/auto-earn/routes: the direction switches, the mode and every route approval. */
export function GET(req: Request) {
  return getRoutes(req, autoEarnApiDeps());
}

/**
 * PUT /api/v1/auto-earn/routes
 * {"route":"vast->c0mpute","approved":true,"scope":{}} approves or revokes one directed route;
 * {"enable_import":true,"mode":"shadow"} sets switches. Approving a route never approves its reverse.
 */
export function PUT(req: Request) {
  return putRoutes(req, autoEarnApiDeps());
}
