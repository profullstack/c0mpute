// HubSpot with a private app access token. CRM API v3:
// https://developers.hubspot.com/docs/api-reference/crm-objects-v3

import type { ProviderModule } from "./types";
import { arr, limit, matchArg, num, obj, optStr, record, s, str, strList, EMAIL } from "./shared";
import { ToolError } from "../errors";

const CONTACT_PROPS = ["email", "firstname", "lastname", "company", "phone", "lifecyclestage", "hs_lastmodifieddate"];
const DEAL_PROPS = ["dealname", "amount", "dealstage", "pipeline", "closedate", "hs_lastmodifieddate"];
const COMPANY_PROPS = ["name", "domain", "industry", "city", "country", "hs_lastmodifieddate"];
const row = (x: any) => ({ id: x?.id, properties: x?.properties ?? {}, updated_at: x?.updatedAt ?? null });

async function search(c: any, type: string, a: Record<string, unknown>, props: string[]) {
  const body: Record<string, unknown> = { limit: num(a, "limit", 20, 1, 100), properties: strList(a, "properties", 30) ?? props };
  const q = optStr(a, "query", 300);
  if (q) body.query = q;
  const after = optStr(a, "after", 100);
  if (after) body.after = after;
  const d = await c.post(`/crm/v3/objects/${type}/search`, body);
  return { results: arr(d?.results).map(row), total: d?.total ?? null, after: d?.paging?.next?.after ?? null };
}
const SEARCH = obj({ query: s("Text to search (name, email, domain...). Empty: most recent."), properties: { type: "array", items: { type: "string" }, description: "Properties to return." }, limit: limit(20, 100), after: s("Paging cursor from a previous answer.") });

export const hubspot: ProviderModule = {
  id: "hubspot",
  name: "HubSpot",
  blurb: "Contacts, companies and deals in HubSpot CRM.",
  apiBase: "https://api.hubapi.com",
  hosts: ["api.hubapi.com"],
  token: { label: "private app access token", hint: "A private app's access token (pat-...) with crm.objects.contacts/companies/deals read (and write for create_contact).", docs: "https://app.hubspot.com/private-apps/" },
  header: (t) => ({ authorization: `Bearer ${t}` }),
  verify: async (c) => {
    const d = await c.get("/account-info/v3/details");
    return d?.portalId ? `portal ${d.portalId}` : null;
  },
  tags: ["crm"],
  actions: [
    { action: "search_contacts", description: "Search HubSpot contacts by text.", params: SEARCH, write: false, run: (a, c) => search(c, "contacts", a, CONTACT_PROPS) },
    { action: "search_companies", description: "Search HubSpot companies by text.", params: SEARCH, write: false, run: (a, c) => search(c, "companies", a, COMPANY_PROPS) },
    { action: "search_deals", description: "Search HubSpot deals by text.", params: SEARCH, write: false, run: (a, c) => search(c, "deals", a, DEAL_PROPS) },
    {
      action: "get_contact",
      description: "Read one HubSpot contact by id, or by email.",
      params: obj({ id: s("Contact id."), email: s("Or: the contact's email.") }),
      write: false,
      run: async (a, c) => {
        const email = optStr(a, "email", 300);
        if (email) return row(await c.get(`/crm/v3/objects/contacts/${encodeURIComponent(email)}`, { idProperty: "email", properties: CONTACT_PROPS.join(",") }));
        return row(await c.get(`/crm/v3/objects/contacts/${matchArg(a, "id", /^\d{1,20}$/, "a numeric contact id")}`, { properties: CONTACT_PROPS.join(",") }));
      },
    },
    {
      action: "create_contact",
      description: "Create a HubSpot contact.",
      params: obj({ email: s("Email address."), firstname: s("First name."), lastname: s("Last name."), company: s("Company name."), phone: s("Phone."), properties: { type: "object", description: "Other properties (internal name -> value).", additionalProperties: { type: "string" } } }, ["email"]),
      write: true,
      run: async (a, c) => {
        const email = str(a, "email", 300);
        if (!EMAIL.test(email)) throw new ToolError("email must be an email address", 400, "bad_args");
        const props: Record<string, unknown> = { ...(record(a, "properties") ?? {}), email };
        for (const k of ["firstname", "lastname", "company", "phone"]) {
          const v = optStr(a, k, 300);
          if (v) props[k] = v;
        }
        return row(await c.post("/crm/v3/objects/contacts", { properties: props }));
      },
    },
  ],
};
