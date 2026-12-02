// Confluence Cloud with an Atlassian API token. REST API v2 (pages, spaces)
// and v1 CQL search: https://developer.atlassian.com/cloud/confluence/rest/v2/

import type { ProviderModule } from "./types";
import { arr, idArg, limit, matchArg, num, obj, optStr, pick, s, str, stripHtml } from "./shared";
import { ATLASSIAN_FIELDS, ATLASSIAN_HOSTS, ATLASSIAN_TOKEN, atlassianBase, atlassianHeader, atlassianPrepare } from "./atlassian";

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const confluence: ProviderModule = {
  id: "confluence",
  name: "Confluence",
  blurb: "Search, read and create Confluence Cloud pages.",
  apiBase: null,
  base: atlassianBase,
  hosts: ATLASSIAN_HOSTS,
  token: ATLASSIAN_TOKEN,
  fields: ATLASSIAN_FIELDS,
  prepare: atlassianPrepare,
  header: atlassianHeader,
  verify: async (c) => (await c.get("/wiki/rest/api/user/current"))?.displayName ?? null,
  tags: ["docs"],
  actions: [
    {
      action: "search",
      description: "Search Confluence with CQL, or plain words (searched as text ~ \"...\").",
      params: obj({ query: s("CQL (type=page AND space=ENG AND text ~ \"deploy\") or plain words."), limit: limit(20, 50) }, ["query"]),
      write: false,
      run: async (a, c) => {
        const q = str(a, "query", 2000);
        const cql = /[=~]|\b(AND|OR|ORDER BY)\b/.test(q) ? q : `text ~ "${q.replace(/["\\]/g, " ")}"`;
        const d = await c.get("/wiki/rest/api/search", { cql, limit: num(a, "limit", 20, 1, 50) });
        return arr(d?.results).map((r) => ({ id: r?.content?.id ?? null, type: r?.content?.type ?? r?.entityType ?? null, title: r?.title ?? r?.content?.title ?? null, excerpt: stripHtml(r?.excerpt, 500), url: r?.url ? `https://${c.fields.site}.atlassian.net/wiki${r.url}` : null, last_modified: r?.lastModified ?? null }));
      },
    },
    {
      action: "list_spaces",
      description: "List Confluence spaces (id, key, name).",
      params: obj({ limit: limit(25, 100) }),
      write: false,
      run: async (a, c) => arr((await c.get("/wiki/api/v2/spaces", { limit: num(a, "limit", 25, 1, 100) }))?.results).map((x) => pick(x, ["id", "key", "name", "type", "status"])),
    },
    {
      action: "get_page",
      description: "Read a Confluence page as plain text.",
      params: obj({ page_id: s("Page id.") }, ["page_id"]),
      write: false,
      run: async (a, c) => {
        const p = await c.get(`/wiki/api/v2/pages/${idArg(a, "page_id")}`, { "body-format": "storage" });
        return { ...pick(p, ["id", "title", "status", "spaceId", "parentId"]), version: p?.version?.number ?? null, url: p?._links?.webui ? `https://${c.fields.site}.atlassian.net/wiki${p._links.webui}` : null, text: stripHtml(p?.body?.storage?.value) };
      },
    },
    {
      action: "create_page",
      description: "Create a Confluence page in a space (optionally under a parent page) from plain text.",
      params: obj({ space_id: s("Space id (list_spaces gives it)."), title: s("Page title."), content: s("Plain text; each line becomes a paragraph."), parent_id: s("Parent page id.") }, ["space_id", "title", "content"]),
      write: true,
      run: async (a, c) => {
        const html = str(a, "content", 200_000).split("\n").filter((l) => l.trim()).map((l) => `<p>${esc(l)}</p>`).join("");
        const parent = optStr(a, "parent_id", 30);
        const p = await c.post("/wiki/api/v2/pages", {
          spaceId: matchArg(a, "space_id", /^\d{1,20}$/, "a numeric space id"),
          status: "current",
          title: str(a, "title", 255),
          ...(parent && /^\d{1,20}$/.test(parent) ? { parentId: parent } : {}),
          body: { representation: "storage", value: html },
        });
        return { ...pick(p, ["id", "title"]), url: p?._links?.webui ? `https://${c.fields.site}.atlassian.net/wiki${p._links.webui}` : null };
      },
    },
  ],
};
