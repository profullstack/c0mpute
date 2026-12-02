// Sentry with an auth token (user auth token or an organization token).
// Web API: https://docs.sentry.io/api/  (US: sentry.io, EU: de.sentry.io)

import type { ProviderModule } from "./types";
import { arr, limit, matchArg, num, obj, optStr, pick, s } from "./shared";

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const org = (a: Record<string, unknown>) => matchArg(a, "org", SLUG, "an organization slug");
const issue = (x: any) => ({ ...pick(x, ["id", "shortId", "title", "culprit", "level", "status", "count", "userCount", "firstSeen", "lastSeen", "permalink"]), project: x?.project?.slug ?? null });

export const sentry: ProviderModule = {
  id: "sentry",
  name: "Sentry",
  blurb: "Organizations, projects and issues in Sentry.",
  apiBase: null,
  base: (f) => (f.region === "de" ? "https://de.sentry.io/api/0" : "https://sentry.io/api/0"),
  hosts: ["sentry.io", "de.sentry.io", "us.sentry.io"],
  token: { label: "auth token", hint: "A user auth token (org:read, project:read, event:read; event:write to resolve) or an organization token. Region: us (default) or de.", docs: "https://sentry.io/settings/account/api/auth-tokens/" },
  fields: [{ key: "region", label: "region (optional)", placeholder: "us or de", optional: true }],
  prepare: (token, f) => {
    const r = (f.region ?? "").trim().toLowerCase();
    if (r && r !== "us" && r !== "de") throw new Error("region: us or de");
    const fields: Record<string, string> = r === "de" ? { region: "de" } : {};
    return { secret: token, fields };
  },
  header: (t) => ({ authorization: `Bearer ${t}` }),
  verify: async (c) => {
    const orgs = arr(await c.get("/organizations/", { member: true }));
    return orgs.length ? orgs.map((o) => o.slug).slice(0, 3).join(", ") : "sentry";
  },
  tags: ["monitoring"],
  actions: [
    {
      action: "list_organizations",
      description: "List the Sentry organizations the token can see.",
      params: obj({}),
      write: false,
      run: async (_a, c) => arr(await c.get("/organizations/", { member: true })).map((o) => pick(o, ["id", "slug", "name"])),
    },
    {
      action: "list_projects",
      description: "List projects in a Sentry organization.",
      params: obj({ org: s("Organization slug.") }, ["org"]),
      write: false,
      run: async (a, c) => arr(await c.get(`/organizations/${org(a)}/projects/`)).slice(0, 200).map((p) => pick(p, ["id", "slug", "name", "platform"])),
    },
    {
      action: "list_issues",
      description: "List Sentry issues in an organization, unresolved by default, most recent first.",
      params: obj({ org: s("Organization slug."), query: s("Sentry search, e.g. `is:unresolved level:error` (default is:unresolved)."), project: s("Project id (numeric) to narrow to."), stats_period: s("14d, 24h... (default 14d)."), limit: limit(25, 100) }, ["org"]),
      write: false,
      run: async (a, c) => {
        const p = optStr(a, "project", 20);
        const sp = optStr(a, "stats_period", 5);
        return arr(await c.get(`/organizations/${org(a)}/issues/`, { query: optStr(a, "query", 500) ?? "is:unresolved", project: p && /^\d+$/.test(p) ? p : undefined, statsPeriod: sp && /^\d{1,3}[hdw]$/.test(sp) ? sp : "14d", limit: num(a, "limit", 25, 1, 100), sort: "date" })).map(issue);
      },
    },
    {
      action: "get_issue",
      description: "Read one Sentry issue.",
      params: obj({ org: s("Organization slug."), issue_id: s("Issue id (numeric).") }, ["org", "issue_id"]),
      write: false,
      run: async (a, c) => issue(await c.get(`/organizations/${org(a)}/issues/${matchArg(a, "issue_id", /^\d{1,20}$/, "a numeric issue id")}/`)),
    },
    {
      action: "update_issue",
      description: "Resolve, ignore or reopen a Sentry issue.",
      params: obj({ org: s("Organization slug."), issue_id: s("Issue id (numeric)."), status: s("resolved, ignored or unresolved.", { enum: ["resolved", "ignored", "unresolved"] }) }, ["org", "issue_id", "status"]),
      write: true,
      run: async (a, c) => {
        const st = matchArg(a, "status", /^(resolved|ignored|unresolved)$/, "resolved, ignored or unresolved");
        return issue(await c.put(`/organizations/${org(a)}/issues/${matchArg(a, "issue_id", /^\d{1,20}$/, "a numeric issue id")}/`, { status: st }));
      },
    },
  ],
};
