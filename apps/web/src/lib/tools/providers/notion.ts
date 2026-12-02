// More Notion actions on the Notion connection (API: https://developers.notion.com/reference).

import type { Extension } from "./types";
import { ToolError } from "../errors";
import { arr, limit, num, obj, optStr, record, s, str } from "./shared";

const NID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const nid = (a: Record<string, unknown>, k: string) => {
  const v = str(a, k, 200);
  const m = /([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#].*)?$/i.exec(v);
  const id = m ? m[1] : v;
  if (!NID.test(id)) throw new ToolError(`${k}: a Notion id (32 hex characters) or a notion.so link`, 400, "bad_args");
  return id;
};
const rich = (r: unknown) => arr(r).map((t) => t?.plain_text ?? "").join("");
/** A property value as plain JSON. */
function prop(p: any): unknown {
  switch (p?.type) {
    case "title":
    case "rich_text":
      return rich(p[p.type]);
    case "number":
    case "checkbox":
    case "url":
    case "email":
    case "phone_number":
    case "created_time":
    case "last_edited_time":
      return p[p.type];
    case "select":
    case "status":
      return p[p.type]?.name ?? null;
    case "multi_select":
      return arr(p.multi_select).map((x) => x?.name);
    case "date":
      return p.date ? { start: p.date.start, end: p.date.end } : null;
    case "people":
      return arr(p.people).map((x) => x?.name ?? x?.id);
    case "relation":
      return arr(p.relation).map((x) => x?.id);
    case "formula":
      return p.formula?.[p.formula?.type] ?? null;
    default:
      return null;
  }
}
const props = (o: any) => Object.fromEntries(Object.entries(o?.properties ?? {}).map(([k, v]) => [k, prop(v)]));
const blockText = (b: any) => {
  const t = b?.type;
  const body = t ? b[t] : null;
  return { id: b?.id, type: t, text: body?.rich_text ? rich(body.rich_text) : body?.title ?? null, has_children: !!b?.has_children, ...(t === "to_do" ? { checked: !!body?.checked } : {}) };
};

export const notionMore: Extension = {
  id: "notion",
  hosts: ["api.notion.com"],
  tags: ["docs"],
  actions: [
    {
      action: "get_page",
      description: "Read a Notion page's properties (title, status, dates...).",
      params: obj({ page_id: s("Page id or notion.so link.") }, ["page_id"]),
      write: false,
      run: async (a, c) => {
        const p = await c.get(`/pages/${nid(a, "page_id")}`);
        return { id: p?.id, url: p?.url, archived: p?.archived ?? p?.in_trash ?? false, last_edited_time: p?.last_edited_time, properties: props(p) };
      },
    },
    {
      action: "read_blocks",
      description: "Read the content of a Notion page (or block) as text blocks, one level deep.",
      params: obj({ page_id: s("Page or block id, or a notion.so link."), page_size: limit(100, 100), start_cursor: s("Paging cursor from a previous answer.") }, ["page_id"]),
      write: false,
      run: async (a, c) => {
        const d = await c.get(`/blocks/${nid(a, "page_id")}/children`, { page_size: num(a, "page_size", 100, 1, 100), start_cursor: optStr(a, "start_cursor", 200) });
        return { blocks: arr(d?.results).map(blockText), next: d?.has_more ? d.next_cursor : null };
      },
    },
    {
      action: "query_database",
      description: "List rows of a Notion database, optionally with a Notion filter and sorts.",
      params: obj({ database_id: s("Database id or link."), filter: { type: "object", description: "A Notion filter object, e.g. { property: \"Status\", status: { equals: \"Done\" } }.", additionalProperties: true }, sorts: { type: "array", items: { type: "object" }, description: "Notion sorts, e.g. [{ timestamp: \"last_edited_time\", direction: \"descending\" }]." }, page_size: limit(25, 100), start_cursor: s("Paging cursor from a previous answer.") }, ["database_id"]),
      write: false,
      run: async (a, c) => {
        const body: Record<string, unknown> = { page_size: num(a, "page_size", 25, 1, 100) };
        const f = record(a, "filter");
        if (f) body.filter = f;
        if (Array.isArray(a.sorts)) body.sorts = a.sorts.slice(0, 5);
        const sc = optStr(a, "start_cursor", 200);
        if (sc) body.start_cursor = sc;
        const d = await c.post(`/databases/${nid(a, "database_id")}/query`, body);
        return { rows: arr(d?.results).map((r) => ({ id: r?.id, url: r?.url, properties: props(r) })), next: d?.has_more ? d.next_cursor : null };
      },
    },
    {
      action: "append_text",
      description: "Append paragraphs (one per line) to the end of a Notion page.",
      params: obj({ page_id: s("Page id or link."), content: s("Text; each line becomes a paragraph.") }, ["page_id", "content"]),
      write: true,
      run: async (a, c) => {
        const lines = str(a, "content", 50_000).split("\n").filter((l) => l.trim()).slice(0, 100);
        const children = lines.map((l) => ({ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: l.slice(0, 2000) } }] } }));
        const d = await c.patch(`/blocks/${nid(a, "page_id")}/children`, { children });
        return { appended: arr(d?.results).length };
      },
    },
  ],
};
