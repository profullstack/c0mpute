// Vercel with an access token. REST API: https://vercel.com/docs/rest-api
// An optional team id scopes every call to that team (teamId query parameter).

import type { ProviderModule } from "./types";
import type { Client } from "./shared";
import { arr, limit, matchArg, num, obj, optStr, pick, s } from "./shared";

const team = (c: Client) => (c.fields.team_id ? { teamId: c.fields.team_id } : {});
const dep = (d: any) => ({ id: d?.uid ?? d?.id, url: d?.url ? `https://${d.url}` : null, ...pick(d, ["name", "state", "readyState", "target", "created", "createdAt", "ready", "source"]), branch: d?.meta?.githubCommitRef ?? null, commit: typeof d?.meta?.githubCommitMessage === "string" ? d.meta.githubCommitMessage.slice(0, 200) : null });
const ID = /^[A-Za-z0-9_.-]{1,120}$/;

export const vercel: ProviderModule = {
  id: "vercel",
  name: "Vercel",
  blurb: "Projects and deployments on Vercel.",
  apiBase: "https://api.vercel.com",
  hosts: ["api.vercel.com"],
  token: { label: "access token", hint: "A Vercel access token scoped to the team it should see; add the team id (team_...) for team projects.", docs: "https://vercel.com/account/settings/tokens" },
  fields: [{ key: "team_id", label: "team id (optional)", placeholder: "team_...", optional: true }],
  prepare: (token, f) => {
    const t = (f.team_id ?? "").trim();
    if (t && !/^team_[A-Za-z0-9]{6,40}$/.test(t)) throw new Error("team_id: a Vercel team id (team_...), or leave it empty");
    const fields: Record<string, string> = t ? { team_id: t } : {};
    return { secret: token, fields };
  },
  header: (t) => ({ authorization: `Bearer ${t}` }),
  verify: async (c) => (await c.get("/v2/user"))?.user?.username ?? null,
  tags: ["infra", "deploy"],
  actions: [
    {
      action: "list_projects",
      description: "List Vercel projects.",
      params: obj({ search: s("Filter by name."), limit: limit(20, 100) }),
      write: false,
      run: async (a, c) => arr((await c.get("/v9/projects", { ...team(c), search: optStr(a, "search", 100), limit: num(a, "limit", 20, 1, 100) }))?.projects).map((p) => ({ ...pick(p, ["id", "name", "framework", "updatedAt"]), production: p?.targets?.production?.url ? `https://${p.targets.production.url}` : null })),
    },
    {
      action: "list_deployments",
      description: "List recent Vercel deployments, optionally for one project or state.",
      params: obj({ project_id: s("Project id or name."), state: s("BUILDING, ERROR, INITIALIZING, QUEUED, READY or CANCELED."), target: s("production or preview."), limit: limit(20, 100) }),
      write: false,
      run: async (a, c) => {
        const st = optStr(a, "state", 20)?.toUpperCase();
        const tg = optStr(a, "target", 20);
        const d = await c.get("/v6/deployments", { ...team(c), projectId: optStr(a, "project_id", 120), state: st && /^[A-Z,]+$/.test(st) ? st : undefined, target: tg === "production" || tg === "preview" ? tg : undefined, limit: num(a, "limit", 20, 1, 100) });
        return arr(d?.deployments).map(dep);
      },
    },
    {
      action: "get_deployment",
      description: "Read one Vercel deployment by id or URL host.",
      params: obj({ id: s("Deployment id (dpl_...) or its host (my-app-abc.vercel.app).") }, ["id"]),
      write: false,
      run: async (a, c) => {
        const d = await c.get(`/v13/deployments/${encodeURIComponent(matchArg(a, "id", ID, "a deployment id or host"))}`, team(c));
        return { ...dep(d), error: d?.errorMessage ?? null, alias: arr(d?.alias).slice(0, 10) };
      },
    },
    {
      action: "cancel_deployment",
      description: "Cancel a Vercel deployment that is still building or queued.",
      params: obj({ id: s("Deployment id (dpl_...).") }, ["id"]),
      write: true,
      run: async (a, c) => dep(await c.patch(`/v12/deployments/${encodeURIComponent(matchArg(a, "id", /^dpl_[A-Za-z0-9]{6,60}$/, "a deployment id (dpl_...)"))}/cancel`, undefined, { query: team(c) })),
    },
  ],
};
