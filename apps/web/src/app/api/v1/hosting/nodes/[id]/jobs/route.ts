import { nodeJob } from "@/lib/chat/push";
import { bad, pushErr } from "@/lib/chat/push-http";
import { currentUser, json, pushStore, unauthorized } from "@/lib/chat/server";
import { dbService } from "@/lib/databases/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/hosting/nodes/<id>/jobs: the node's poll. Marks it online and
 * claims its queued pushes and deletes (at most 5 per poll). The cloud node
 * also gets database jobs (`kind: "db"`) once it runs a release that knows them.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  // A poll claims work, so it is not something a browser session does: with
  // the cookie alone, a link someone followed could claim a node's queue.
  if (user.token_kind !== "key") return bad("only a linked node polls for jobs (use its API key)", 403);
  const { id } = await params;
  try {
    const ps = pushStore();
    const jobs = (await ps.claimJobs(user.id, id)).map(nodeJob) as Record<string, unknown>[];
    const node = await ps.node(user.id, id);
    if (node && ps.isCloud(node.id)) {
      const dbJobs = await dbService()
        .jobs({ id: node.id, user_id: node.user_id, version: node.version, last_seen_at: node.last_seen_at })
        .catch((e) => {
          console.error("databases: claim failed", e);
          return [];
        });
      jobs.push(...dbJobs);
    }
    return json({ jobs });
  } catch (e) {
    return pushErr(e);
  }
}
