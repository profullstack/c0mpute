// PagerDuty with a REST API key. REST API v2: https://developer.pagerduty.com/api-reference/
// (Authorization: Token token=<key>).

import type { ProviderModule } from "./types";
import { ToolError } from "../errors";
import { arr, EMAIL, limit, matchArg, num, obj, optStr, pick, s, str, strList } from "./shared";

const inc = (x: any) => ({ ...pick(x, ["id", "incident_number", "title", "status", "urgency", "created_at", "html_url"]), service: x?.service?.summary ?? null, assigned: arr(x?.assignments).map((y) => y?.assignee?.summary) });
const ID = /^[A-Z0-9]{5,20}$/;

export const pagerduty: ProviderModule = {
  id: "pagerduty",
  name: "PagerDuty",
  blurb: "Incidents, on-call and services in PagerDuty.",
  apiBase: "https://api.pagerduty.com",
  hosts: ["api.pagerduty.com"],
  token: { label: "REST API key", hint: "A REST API key (Integrations > API Access Keys; read-only is enough for read tools). Changing an incident also needs the email of a PagerDuty user (from_email).", docs: "https://support.pagerduty.com/main/docs/api-access-keys" },
  header: (t) => ({ authorization: `Token token=${t}`, accept: "application/vnd.pagerduty+json;version=2" }),
  verify: async (c) => {
    const d = await c.get("/abilities");
    return Array.isArray(d?.abilities) ? "PagerDuty account" : null;
  },
  tags: ["monitoring", "oncall"],
  actions: [
    {
      action: "list_incidents",
      description: "List PagerDuty incidents (triggered and acknowledged by default).",
      params: obj({ statuses: { type: "array", items: { type: "string", enum: ["triggered", "acknowledged", "resolved"] }, description: "Which statuses (default triggered, acknowledged)." }, since: s("ISO start time."), until: s("ISO end time."), limit: limit(25, 100), offset: { type: "integer", minimum: 0, maximum: 10000, description: "Paging offset." } }),
      write: false,
      run: async (a, c) => {
        const st = (strList(a, "statuses", 3) ?? ["triggered", "acknowledged"]).filter((x) => ["triggered", "acknowledged", "resolved"].includes(x));
        const d = await c.get("/incidents", { "statuses[]": st, since: optStr(a, "since", 40), until: optStr(a, "until", 40), limit: num(a, "limit", 25, 1, 100), offset: num(a, "offset", 0, 0, 10000), "sort_by": "created_at:desc" });
        return { incidents: arr(d?.incidents).map(inc), more: !!d?.more };
      },
    },
    {
      action: "get_incident",
      description: "Read one PagerDuty incident.",
      params: obj({ id: s("Incident id (e.g. PT4KHLK).") }, ["id"]),
      write: false,
      run: async (a, c) => inc((await c.get(`/incidents/${matchArg(a, "id", ID, "an incident id")}`))?.incident),
    },
    {
      action: "list_oncalls",
      description: "Who is on call now, per escalation policy and schedule.",
      params: obj({ limit: limit(50, 100) }),
      write: false,
      run: async (a, c) => arr((await c.get("/oncalls", { limit: num(a, "limit", 50, 1, 100), earliest: true }))?.oncalls).map((o) => ({ user: o?.user?.summary ?? null, schedule: o?.schedule?.summary ?? null, escalation_policy: o?.escalation_policy?.summary ?? null, level: o?.escalation_level, start: o?.start, end: o?.end })),
    },
    {
      action: "list_services",
      description: "List PagerDuty services.",
      params: obj({ query: s("Filter by name."), limit: limit(50, 100) }),
      write: false,
      run: async (a, c) => arr((await c.get("/services", { query: optStr(a, "query", 200), limit: num(a, "limit", 50, 1, 100) }))?.services).map((x) => pick(x, ["id", "name", "status", "html_url"])),
    },
    {
      action: "update_incident",
      description: "Acknowledge or resolve a PagerDuty incident, acting as a PagerDuty user.",
      params: obj({ id: s("Incident id."), status: s("acknowledged or resolved.", { enum: ["acknowledged", "resolved"] }), from_email: s("Email of the PagerDuty user making the change.") }, ["id", "status", "from_email"]),
      write: true,
      run: async (a, c) => {
        const from = str(a, "from_email", 300);
        if (!EMAIL.test(from)) throw new ToolError("from_email must be an email address", 400, "bad_args");
        const st = matchArg(a, "status", /^(acknowledged|resolved)$/, "acknowledged or resolved");
        return inc((await c.put(`/incidents/${matchArg(a, "id", ID, "an incident id")}`, { incident: { type: "incident_reference", status: st } }, { headers: { from } }))?.incident);
      },
    },
  ],
};
