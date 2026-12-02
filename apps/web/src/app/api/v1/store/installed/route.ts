import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { invocations } from "@/lib/store/service";
import { storeDb, storeOwner } from "@/lib/store/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/store/installed: this account's installed store plugins and the slash commands they add (the web chat's "/" list). */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const db = storeDb();
  const owner = storeOwner(user);
  const rows = await db.installs(owner);
  const data = [];
  for (const i of rows) {
    data.push({
      name: i.name,
      marketplace: i.marketplace,
      version: i.version,
      commit_sha: i.commit_sha,
      verdict: i.verdict,
      forced: i.forced,
      enabled: i.enabled,
      installed_at: i.installed_at,
      commands: invocations(i),
      command_names: [...i.components.skills.filter((s) => s.userInvocable).map((s) => s.name), ...i.components.commands.map((c) => c.name)],
      requires: i.requires,
      env_set: await db.envKeys(owner, i.name),
    });
  }
  return json({ object: "list", count: data.length, data });
}
