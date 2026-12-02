// Supabase Management API with a personal access token (sbp_...).
// https://supabase.com/docs/reference/api/introduction

import type { ProviderModule } from "./types";
import { arr, matchArg, obj, pick, s, str, b } from "./shared";

const ref = (a: Record<string, unknown>) => matchArg(a, "project_ref", /^[a-z]{20}$/, "a project ref (20 lowercase letters)");

export const supabase: ProviderModule = {
  id: "supabase",
  name: "Supabase",
  blurb: "Projects, edge functions and SQL on Supabase (Management API).",
  apiBase: "https://api.supabase.com/v1",
  hosts: ["api.supabase.com"],
  token: { label: "personal access token", hint: "A Supabase personal access token (sbp_...). It can reach every project of your account: run_sql runs as the database owner.", docs: "https://supabase.com/dashboard/account/tokens" },
  header: (t) => ({ authorization: `Bearer ${t}` }),
  verify: async (c) => {
    const orgs = arr(await c.get("/organizations"));
    return orgs.length ? orgs.map((o) => o.name).slice(0, 3).join(", ") : "supabase";
  },
  tags: ["database", "infra"],
  actions: [
    {
      action: "list_organizations",
      description: "List your Supabase organizations.",
      params: obj({}),
      write: false,
      run: async (_a, c) => arr(await c.get("/organizations")).map((o) => pick(o, ["id", "name"])),
    },
    {
      action: "list_projects",
      description: "List your Supabase projects (ref, name, region, status).",
      params: obj({}),
      write: false,
      run: async (_a, c) => arr(await c.get("/projects")).map((p) => ({ ref: p?.id ?? p?.ref, ...pick(p, ["name", "region", "status", "organization_id", "created_at"]) })),
    },
    {
      action: "list_functions",
      description: "List a Supabase project's edge functions.",
      params: obj({ project_ref: s("Project ref.") }, ["project_ref"]),
      write: false,
      run: async (a, c) => arr(await c.get(`/projects/${ref(a)}/functions`)).map((f) => pick(f, ["id", "slug", "name", "status", "version", "updated_at"])),
    },
    {
      action: "get_health",
      description: "Health of a Supabase project's services (database, auth, REST, storage, realtime).",
      params: obj({ project_ref: s("Project ref.") }, ["project_ref"]),
      write: false,
      run: async (a, c) => arr(await c.get(`/projects/${ref(a)}/health`, { services: ["db", "auth", "rest", "storage", "realtime"] })).map((x) => pick(x, ["name", "healthy", "status", "error"])),
    },
    {
      action: "run_sql",
      description: "Run SQL on a Supabase project's database as the owner. Changes data when the SQL does; set read_only for a read-only transaction.",
      params: obj({ project_ref: s("Project ref."), query: s("SQL."), read_only: b("Run in a read-only transaction (default false).") }, ["project_ref", "query"]),
      write: true,
      run: async (a, c) => {
        const q = str(a, "query", 100_000);
        const rows = await c.post(`/projects/${ref(a)}/database/query`, { query: q, ...(a.read_only === true ? { read_only: true } : {}) });
        return Array.isArray(rows) ? { rows: rows.slice(0, 500), row_count: rows.length } : rows;
      },
    },
  ],
};
