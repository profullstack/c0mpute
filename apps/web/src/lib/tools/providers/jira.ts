// Jira Cloud with an Atlassian API token. REST API v3:
// https://developer.atlassian.com/cloud/jira/platform/rest/v3/

import type { ProviderModule } from "./types";
import { arr, limit, matchArg, num, obj, optStr, pick, s, str } from "./shared";
import { adf, adfText, ATLASSIAN_FIELDS, ATLASSIAN_HOSTS, ATLASSIAN_TOKEN, atlassianBase, atlassianHeader, atlassianPrepare } from "./atlassian";

const KEY = /^[A-Z][A-Z0-9_]{0,30}-\d{1,9}$|^\d{1,12}$/;
const FIELDS = "summary,status,assignee,reporter,priority,issuetype,updated,created,labels";
const row = (x: any) => ({
  key: x?.key,
  summary: x?.fields?.summary ?? null,
  status: x?.fields?.status?.name ?? null,
  type: x?.fields?.issuetype?.name ?? null,
  priority: x?.fields?.priority?.name ?? null,
  assignee: x?.fields?.assignee?.displayName ?? null,
  reporter: x?.fields?.reporter?.displayName ?? null,
  labels: x?.fields?.labels ?? [],
  created: x?.fields?.created ?? null,
  updated: x?.fields?.updated ?? null,
});

export const jira: ProviderModule = {
  id: "jira",
  name: "Jira",
  blurb: "Search, read, create and comment on Jira Cloud issues.",
  apiBase: null,
  base: atlassianBase,
  hosts: ATLASSIAN_HOSTS,
  token: ATLASSIAN_TOKEN,
  fields: ATLASSIAN_FIELDS,
  prepare: atlassianPrepare,
  header: atlassianHeader,
  verify: async (c) => (await c.get("/rest/api/3/myself"))?.displayName ?? null,
  tags: ["projects"],
  actions: [
    {
      action: "search_issues",
      description: "Search Jira issues with JQL, e.g. `project = ENG AND status != Done ORDER BY updated DESC`.",
      params: obj({ jql: s("JQL query."), max_results: limit(25, 100), next_page_token: s("Paging token from a previous answer.") }, ["jql"]),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/rest/api/3/search/jql", { jql: str(a, "jql", 4000), maxResults: num(a, "max_results", 25, 1, 100), fields: FIELDS, nextPageToken: optStr(a, "next_page_token", 2000) });
        return { issues: arr(d?.issues).map(row), next_page_token: d?.nextPageToken ?? null };
      },
    },
    {
      action: "get_issue",
      description: "Read one Jira issue: fields, description text and the latest comments.",
      params: obj({ key: s("Issue key, e.g. ENG-123.") }, ["key"]),
      write: false,
      run: async (a, c) => {
        const k = matchArg(a, "key", KEY, "an issue key like ENG-123");
        const x = await c.get(`/rest/api/3/issue/${encodeURIComponent(k)}`, { fields: `${FIELDS},description,comment` });
        return {
          ...row(x),
          description: adfText(x?.fields?.description),
          comments: arr(x?.fields?.comment?.comments).slice(-10).map((m) => ({ author: m?.author?.displayName ?? null, created: m?.created, body: adfText(m?.body, 2000) })),
        };
      },
    },
    {
      action: "list_projects",
      description: "List Jira projects you can see.",
      params: obj({ query: s("Filter by name or key."), max_results: limit(50, 100) }),
      write: false,
      run: async (a, c) => arr((await c.get("/rest/api/3/project/search", { query: optStr(a, "query", 200), maxResults: num(a, "max_results", 50, 1, 100) }))?.values).map((p) => pick(p, ["id", "key", "name", "projectTypeKey"])),
    },
    {
      action: "create_issue",
      description: "Create a Jira issue in a project.",
      params: obj({ project_key: s("Project key, e.g. ENG."), summary: s("Summary (title)."), description: s("Plain-text description (one paragraph per line)."), issue_type: s("Issue type name (default Task)."), labels: { type: "array", items: { type: "string" }, description: "Labels (no spaces)." } }, ["project_key", "summary"]),
      write: true,
      run: async (a, c) => {
        const fields: Record<string, unknown> = {
          project: { key: matchArg(a, "project_key", /^[A-Z][A-Z0-9_]{0,30}$/, "a project key like ENG") },
          summary: str(a, "summary", 255),
          issuetype: { name: optStr(a, "issue_type", 60) ?? "Task" },
        };
        const d = optStr(a, "description", 30_000);
        if (d) fields.description = adf(d);
        if (Array.isArray(a.labels)) fields.labels = a.labels.filter((x) => typeof x === "string" && /^\S{1,255}$/.test(x)).slice(0, 20);
        const r = await c.post("/rest/api/3/issue", { fields });
        return { ...pick(r, ["id", "key"]), url: r?.key ? `https://${c.fields.site}.atlassian.net/browse/${r.key}` : null };
      },
    },
    {
      action: "comment_issue",
      description: "Add a comment to a Jira issue.",
      params: obj({ key: s("Issue key, e.g. ENG-123."), body: s("Plain-text comment (one paragraph per line).") }, ["key", "body"]),
      write: true,
      run: async (a, c) => pick(await c.post(`/rest/api/3/issue/${encodeURIComponent(matchArg(a, "key", KEY, "an issue key like ENG-123"))}/comment`, { body: adf(str(a, "body", 30_000)) }), ["id", "created"]),
    },
  ],
};
