// Zoom through an OAuth sign-in only: listed, with its tools, but "coming soon"
// until its client id and secret are configured (no client app is registered yet).
// API: https://developers.zoom.us/docs/api/

import type { ProviderModule } from "./types";
import { arr, bearer, limit, matchArg, num, oauthEnv, obj, optStr, pick, RFC3339, s, str } from "./shared";

export const zoom: ProviderModule = {
  id: "zoom",
  name: "Zoom",
  blurb: "Meetings and recordings in Zoom.",
  apiBase: "https://api.zoom.us/v2",
  hosts: ["api.zoom.us"],
  oauth: { authorizeUrl: "https://zoom.us/oauth/authorize", tokenUrl: "https://zoom.us/oauth/token", scopes: [], tokenAuth: "basic", ...oauthEnv("zoom") },
  header: bearer,
  tags: ["meetings"],
  actions: [
    {
      action: "list_meetings",
      description: "List your Zoom meetings (upcoming by default).",
      params: obj({ type: s("upcoming (default), scheduled or live.", { enum: ["upcoming", "scheduled", "live"] }), page_size: limit(30, 300) }),
      write: false,
      run: async (a, c) => {
        const t = optStr(a, "type", 10);
        return arr((await c.get("/users/me/meetings", { type: t && ["upcoming", "scheduled", "live"].includes(t) ? t : "upcoming", page_size: num(a, "page_size", 30, 1, 300) }))?.meetings).map((m) => pick(m, ["id", "topic", "start_time", "duration", "timezone", "join_url"]));
      },
    },
    {
      action: "create_meeting",
      description: "Schedule a Zoom meeting.",
      params: obj({ topic: s("Topic."), start_time: s("Start, e.g. 2026-12-03T15:00:00Z."), duration: { type: "integer", minimum: 1, maximum: 1440, description: "Minutes (default 30)." }, timezone: s("IANA timezone, e.g. America/Los_Angeles."), agenda: s("Agenda.") }, ["topic", "start_time"]),
      write: true,
      run: async (a, c) => {
        const body: Record<string, unknown> = { topic: str(a, "topic", 200), type: 2, start_time: matchArg(a, "start_time", RFC3339, "an ISO 8601 time"), duration: num(a, "duration", 30, 1, 1440) };
        const tz = optStr(a, "timezone", 60);
        if (tz && /^[A-Za-z_]+(\/[A-Za-z_+-]+)*$/.test(tz)) body.timezone = tz;
        const ag = optStr(a, "agenda", 2000);
        if (ag) body.agenda = ag;
        return pick(await c.post("/users/me/meetings", body), ["id", "topic", "start_time", "duration", "join_url"]);
      },
    },
    {
      action: "list_recordings",
      description: "List your Zoom cloud recordings in a date range (default the last 30 days).",
      params: obj({ from: s("YYYY-MM-DD."), to: s("YYYY-MM-DD."), page_size: limit(30, 300) }),
      write: false,
      run: async (a, c) => {
        const day = (x: string | undefined, d: number) => (x && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : new Date(Date.now() - d * 864e5).toISOString().slice(0, 10));
        return arr((await c.get("/users/me/recordings", { from: day(optStr(a, "from", 10), 30), to: day(optStr(a, "to", 10), 0), page_size: num(a, "page_size", 30, 1, 300) }))?.meetings).map((m) => ({ ...pick(m, ["id", "topic", "start_time", "duration", "share_url"]), files: arr(m?.recording_files).length }));
      },
    },
  ],
};
