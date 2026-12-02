// Microsoft through an OAuth sign-in only: listed, with its tools, but "coming soon"
// until its client id and secret are configured (no client app is registered yet).
// API: Microsoft Graph, https://learn.microsoft.com/graph/api/overview

import type { ProviderModule } from "./types";
import { ToolError } from "../errors";
import { arr, bearer, EMAIL, limit, matchArg, num, oauthEnv, obj, optStr, pick, RFC3339, s, str } from "./shared";

export const microsoft: ProviderModule = {
  id: "microsoft",
  name: "Microsoft 365 (Outlook, Teams, OneDrive)",
  blurb: "Mail, calendar, OneDrive files and Teams messages through Microsoft Graph.",
  apiBase: "https://graph.microsoft.com/v1.0",
  hosts: ["graph.microsoft.com"],
  oauth: {
    authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    scopes: ["offline_access", "User.Read", "Mail.Read", "Mail.Send", "Calendars.Read", "Files.Read", "Team.ReadBasic.All", "Channel.ReadBasic.All", "ChannelMessage.Send"],
    ...oauthEnv("microsoft"),
  },
  header: bearer,
  tags: [],
  actions: [
    {
      action: "outlook_search_mail",
      description: "Search the linked Outlook mailbox; returns sender, subject, date and preview per message.",
      params: obj({ query: s("Words to search for."), top: limit(10, 50) }, ["query"]),
      write: false,
      tags: ["email"],
      run: async (a, c) =>
        arr((await c.get("/me/messages", { $search: `"${str(a, "query", 300).replace(/"/g, " ")}"`, $top: num(a, "top", 10, 1, 50), $select: "id,subject,from,receivedDateTime,bodyPreview,webLink" }))?.value).map((m) => ({ ...pick(m, ["id", "subject", "receivedDateTime", "bodyPreview", "webLink"]), from: m?.from?.emailAddress?.address ?? null })),
    },
    {
      action: "outlook_send_mail",
      description: "Send an email from the linked Outlook account.",
      params: obj({ to: { type: "array", items: { type: "string" }, description: "Recipient addresses." }, subject: s("Subject."), body: s("Plain-text body.") }, ["to", "subject", "body"]),
      write: true,
      tags: ["email"],
      run: async (a, c) => {
        const to = (Array.isArray(a.to) ? a.to : [a.to]).filter((x) => typeof x === "string" && EMAIL.test(x)).slice(0, 50);
        if (!to.length) throw new ToolError("to: one or more email addresses", 400, "bad_args");
        await c.post("/me/sendMail", { message: { subject: str(a, "subject", 500), body: { contentType: "Text", content: str(a, "body", 100_000) }, toRecipients: to.map((address) => ({ emailAddress: { address } })) }, saveToSentItems: true });
        return { sent: true, to };
      },
    },
    {
      action: "calendar_list_events",
      description: "List Outlook calendar events between two times (default: the next 7 days).",
      params: obj({ start: s("RFC 3339 start (default now)."), end: s("RFC 3339 end (default start + 7 days)."), top: limit(25, 100) }),
      write: false,
      tags: ["calendar"],
      run: async (a, c) => {
        const start = optStr(a, "start", 40) ?? new Date().toISOString();
        const end = optStr(a, "end", 40) ?? new Date(Date.parse(start) + 7 * 864e5).toISOString();
        if (!RFC3339.test(start) || !RFC3339.test(end)) throw new ToolError("start/end: RFC 3339 times", 400, "bad_args");
        return arr((await c.get("/me/calendarView", { startDateTime: start, endDateTime: end, $top: num(a, "top", 25, 1, 100), $select: "subject,start,end,location,organizer,webLink", $orderby: "start/dateTime" }))?.value).map((e) => ({ subject: e?.subject, start: e?.start, end: e?.end, location: e?.location?.displayName ?? null, organizer: e?.organizer?.emailAddress?.address ?? null, url: e?.webLink }));
      },
    },
    {
      action: "onedrive_search",
      description: "Search files in the linked OneDrive.",
      params: obj({ query: s("Words to find."), top: limit(20, 100) }, ["query"]),
      write: false,
      tags: ["files"],
      run: async (a, c) => arr((await c.get(`/me/drive/root/search(q='${encodeURIComponent(str(a, "query", 200).replace(/'/g, "''"))}')`, { $top: num(a, "top", 20, 1, 100) }))?.value).map((f) => ({ ...pick(f, ["id", "name", "size", "webUrl", "lastModifiedDateTime"]), folder: !!f?.folder })),
    },
    {
      action: "teams_list_teams",
      description: "List the Microsoft Teams teams you are in, with their channels.",
      params: obj({}),
      write: false,
      tags: ["chat"],
      run: async (_a, c) => {
        const teams = arr((await c.get("/me/joinedTeams"))?.value).slice(0, 25);
        const out = [];
        for (const t of teams) out.push({ id: t.id, name: t.displayName, channels: arr((await c.get(`/teams/${encodeURIComponent(t.id)}/channels`, { $select: "id,displayName" }))?.value).map((ch) => ({ id: ch.id, name: ch.displayName })) });
        return out;
      },
    },
    {
      action: "teams_post_message",
      description: "Post a message to a Microsoft Teams channel.",
      params: obj({ team_id: s("Team id."), channel_id: s("Channel id."), text: s("Message text.") }, ["team_id", "channel_id", "text"]),
      write: true,
      tags: ["chat"],
      run: async (a, c) => {
        const team = matchArg(a, "team_id", /^[0-9a-f-]{36}$/i, "a team id");
        const ch = matchArg(a, "channel_id", /^[A-Za-z0-9:@._-]{5,200}$/, "a channel id");
        return pick(await c.post(`/teams/${team}/channels/${encodeURIComponent(ch)}/messages`, { body: { contentType: "text", content: str(a, "text", 28_000) } }), ["id", "createdDateTime", "webUrl"]);
      },
    },
  ],
};
