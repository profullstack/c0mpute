// More Google actions on the Google connection (OAuth only; "coming soon"
// until C0MPUTE_GOOGLE_OAUTH_CLIENT_ID/SECRET are set). Each API's own host:
// Drive https://developers.google.com/drive/api/reference/rest/v3, Sheets
// https://developers.google.com/sheets/api/reference/rest, Docs
// https://developers.google.com/docs/api/reference/rest, YouTube Data
// https://developers.google.com/youtube/v3/docs, Calendar
// https://developers.google.com/calendar/api/v3/reference.

import type { Extension } from "./types";
import { ToolError } from "../errors";
import { arr, EMAIL, limit, matchArg, num, obj, optStr, pick, s, str } from "./shared";

const FILE_ID = /^[A-Za-z0-9_-]{10,100}$/;
const docId = (a: Record<string, unknown>, k: string) => {
  const v = str(a, k, 500);
  const m = /\/d\/([A-Za-z0-9_-]{10,100})/.exec(v);
  const id = m ? m[1] : v;
  if (!FILE_ID.test(id)) throw new ToolError(`${k}: a Google file id or its docs.google.com link`, 400, "bad_args");
  return id;
};
const range = (a: Record<string, unknown>) => {
  const r = str(a, "range", 200);
  if (/[/\\?#]/.test(r)) throw new ToolError("range: A1 notation like Sheet1!A1:D20", 400, "bad_args");
  return encodeURIComponent(r);
};
function docText(d: any, max = 50_000): string {
  const out: string[] = [];
  for (const el of arr(d?.body?.content)) {
    for (const pe of arr(el?.paragraph?.elements)) if (typeof pe?.textRun?.content === "string") out.push(pe.textRun.content);
    if (out.join("").length > max) break;
  }
  return out.join("").slice(0, max);
}

export const googleMore: Extension = {
  id: "google",
  hosts: ["www.googleapis.com", "sheets.googleapis.com", "docs.googleapis.com", "youtube.googleapis.com"],
  tags: [],
  actions: [
    {
      action: "drive_search",
      description: "Search Google Drive files by name or text (Drive query syntax also works, e.g. `mimeType = 'application/pdf'`).",
      params: obj({ query: s("Words to find, or a Drive q expression."), page_size: limit(20, 100), page_token: s("Paging token from a previous answer.") }, ["query"]),
      write: false,
      tags: ["files"],
      run: async (a, c) => {
        const q = str(a, "query", 1000);
        const expr = /\b(contains|=|!=|<|>|in)\b|'/.test(q) ? q : `fullText contains '${q.replace(/['\\]/g, " ")}' and trashed = false`;
        const d = await c.get("https://www.googleapis.com/drive/v3/files", { q: expr, pageSize: num(a, "page_size", 20, 1, 100), pageToken: optStr(a, "page_token", 500), fields: "nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,owners(displayName))" });
        return { files: arr(d?.files).map((f) => ({ ...pick(f, ["id", "name", "mimeType", "modifiedTime", "webViewLink"]), owner: f?.owners?.[0]?.displayName ?? null })), next: d?.nextPageToken ?? null };
      },
    },
    {
      action: "sheets_read",
      description: "Read cell values from a Google Sheet range.",
      params: obj({ spreadsheet_id: s("Spreadsheet id or link."), range: s("A1 range, e.g. Sheet1!A1:D50.") }, ["spreadsheet_id", "range"]),
      write: false,
      tags: ["sheets"],
      run: async (a, c) => {
        const d = await c.get(`https://sheets.googleapis.com/v4/spreadsheets/${docId(a, "spreadsheet_id")}/values/${range(a)}`, { majorDimension: "ROWS" });
        return { range: d?.range, values: arr(d?.values).slice(0, 1000) };
      },
    },
    {
      action: "sheets_append",
      description: "Append rows to a Google Sheet (after the last row of the table in range).",
      params: obj({ spreadsheet_id: s("Spreadsheet id or link."), range: s("A1 range of the table, e.g. Sheet1!A:D."), rows: { type: "array", items: { type: "array", items: {} }, description: "Rows, each a list of cell values." } }, ["spreadsheet_id", "range", "rows"]),
      write: true,
      tags: ["sheets"],
      run: async (a, c) => {
        const rows = Array.isArray(a.rows) ? a.rows.filter(Array.isArray).slice(0, 500) : [];
        if (!rows.length) throw new ToolError("rows: a list of rows (lists of values)", 400, "bad_args");
        const d = await c.post(`https://sheets.googleapis.com/v4/spreadsheets/${docId(a, "spreadsheet_id")}/values/${range(a)}:append`, { values: rows }, { query: { valueInputOption: "USER_ENTERED", insertDataOption: "INSERT_ROWS" } });
        return pick(d?.updates, ["updatedRange", "updatedRows", "updatedCells"]);
      },
    },
    {
      action: "docs_read",
      description: "Read a Google Doc as plain text.",
      params: obj({ document_id: s("Document id or link.") }, ["document_id"]),
      write: false,
      tags: ["docs"],
      run: async (a, c) => {
        const d = await c.get(`https://docs.googleapis.com/v1/documents/${docId(a, "document_id")}`);
        return { id: d?.documentId, title: d?.title, text: docText(d) };
      },
    },
    {
      action: "youtube_search",
      description: "Search YouTube videos.",
      params: obj({ q: s("Search terms."), max_results: limit(10, 50), order: s("relevance (default), date, viewCount or rating.", { enum: ["relevance", "date", "viewCount", "rating"] }) }, ["q"]),
      write: false,
      tags: ["video"],
      run: async (a, c) => {
        const o = optStr(a, "order", 20);
        const d = await c.get("https://www.googleapis.com/youtube/v3/search", { part: "snippet", type: "video", q: str(a, "q", 300), maxResults: num(a, "max_results", 10, 1, 50), order: o && ["relevance", "date", "viewCount", "rating"].includes(o) ? o : "relevance" });
        return arr(d?.items).map((x) => ({ id: x?.id?.videoId, url: x?.id?.videoId ? `https://www.youtube.com/watch?v=${x.id.videoId}` : null, title: x?.snippet?.title, channel: x?.snippet?.channelTitle, published_at: x?.snippet?.publishedAt, description: x?.snippet?.description }));
      },
    },
    {
      action: "calendar_create_event",
      description: "Create an event on a Google Calendar.",
      params: obj({ calendar_id: s("Calendar id (default primary)."), summary: s("Title."), start: s("RFC 3339 start, e.g. 2026-12-03T15:00:00-08:00."), end: s("RFC 3339 end."), description: s("Notes."), location: s("Location."), attendees: { type: "array", items: { type: "string" }, description: "Attendee emails." } }, ["summary", "start", "end"]),
      write: true,
      tags: ["calendar"],
      run: async (a, c) => {
        const cal = optStr(a, "calendar_id", 200) ?? "primary";
        const att = (Array.isArray(a.attendees) ? a.attendees : []).filter((x) => typeof x === "string" && EMAIL.test(x)).slice(0, 50);
        const body: Record<string, unknown> = { summary: str(a, "summary", 1000), start: { dateTime: matchArg(a, "start", /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/, "an RFC 3339 time") }, end: { dateTime: matchArg(a, "end", /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/, "an RFC 3339 time") } };
        for (const k of ["description", "location"]) {
          const v = optStr(a, k, 8000);
          if (v) body[k] = v;
        }
        if (att.length) body.attendees = att.map((email) => ({ email }));
        const e = await c.post(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(cal)}/events`, body);
        return { id: e?.id, url: e?.htmlLink, start: e?.start, end: e?.end };
      },
    },
  ],
};
