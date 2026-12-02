import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { callerFor, toolStore } from "@/lib/tools/server";
import { apiError, errorResponse } from "@/lib/tools/api";

export const dynamic = "force-dynamic";

/**
 * GET/PUT /api/v1/tools/settings: the agent firewall (ThreatCrush) for your tool calls.
 *   { firewall: boolean, threatcrush_key?: "tc_..." | null, fail_reads?: "open"|"closed", fail_writes?: "open"|"closed" }
 * Off by default. The key is sealed and never returned (has_key says whether one is set).
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json(await toolStore().settings(callerFor(user).owner));
  } catch (e) {
    return errorResponse(e);
  }
}

export async function PUT(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return apiError(403, "forbidden", "cross-site request refused");
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) return apiError(400, "bad_request", "a JSON object is required");
  const mode = (v: unknown, k: string) => {
    if (v === undefined) return undefined;
    if (v !== "open" && v !== "closed") throw new Error(`${k} must be "open" or "closed"`);
    return v as "open" | "closed";
  };
  try {
    let fail_reads, fail_writes;
    try {
      fail_reads = mode(b.fail_reads, "fail_reads");
      fail_writes = mode(b.fail_writes, "fail_writes");
    } catch (e) {
      return apiError(400, "bad_request", (e as Error).message);
    }
    if (b.firewall !== undefined && typeof b.firewall !== "boolean") return apiError(400, "bad_request", "firewall must be true or false");
    const key = b.threatcrush_key;
    if (key !== undefined && key !== null && (typeof key !== "string" || key.length > 512 || /\s/.test(key))) return apiError(400, "bad_request", "threatcrush_key: a ThreatCrush API key, or null to remove it");
    const s = await toolStore().saveSettings(callerFor(user).owner, { firewall: b.firewall as boolean | undefined, key: key as string | null | undefined, fail_reads, fail_writes });
    return json(s);
  } catch (e) {
    return errorResponse(e);
  }
}
