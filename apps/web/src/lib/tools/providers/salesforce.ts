// Salesforce through an OAuth sign-in only: listed, with its tools, but "coming soon"
// until its client id and secret are configured (no client app is registered yet).
// API: https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/

import type { ProviderModule } from "./types";
import { ToolError } from "../errors";
import { arr, bearer, matchArg, oauthEnv, obj, pick, record, s, str } from "./shared";

export const SALESFORCE_API = "v62.0";
const SOBJECT = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const SFID = /^[A-Za-z0-9]{15}([A-Za-z0-9]{3})?$/;
export const salesforce: ProviderModule = {
  id: "salesforce",
  name: "Salesforce",
  blurb: "SOQL queries and records in your Salesforce org.",
  apiBase: null,
  base: (f) => `https://${f.instance}.my.salesforce.com/services/data/${SALESFORCE_API}`,
  hosts: [".my.salesforce.com"],
  oauth: { authorizeUrl: "https://login.salesforce.com/services/oauth2/authorize", tokenUrl: "https://login.salesforce.com/services/oauth2/token", scopes: ["api", "refresh_token"], ...oauthEnv("salesforce") },
  header: bearer,
  tags: ["crm"],
  actions: [
    {
      action: "soql_query",
      description: "Run a SOQL query, e.g. `SELECT Id, Name FROM Account ORDER BY LastModifiedDate DESC LIMIT 20`.",
      params: obj({ q: s("SOQL query.") }, ["q"]),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/query", { q: str(a, "q", 20_000) });
        return { total: d?.totalSize ?? null, done: d?.done ?? null, records: arr(d?.records).slice(0, 500).map((r) => { const { attributes, ...rest } = r ?? {}; return { type: attributes?.type, ...rest }; }) };
      },
    },
    {
      action: "get_record",
      description: "Read one Salesforce record by object type and id.",
      params: obj({ sobject: s("Object type, e.g. Account, Contact, Opportunity."), id: s("Record id.") }, ["sobject", "id"]),
      write: false,
      run: async (a, c) => {
        const { attributes, ...rest } = (await c.get(`/sobjects/${matchArg(a, "sobject", SOBJECT, "an object type")}/${matchArg(a, "id", SFID, "a record id")}`)) ?? {};
        return { type: attributes?.type, ...rest };
      },
    },
    {
      action: "create_record",
      description: "Create a Salesforce record (e.g. a Lead or a Task).",
      params: obj({ sobject: s("Object type, e.g. Lead."), fields: { type: "object", description: "Field API name -> value.", additionalProperties: true } }, ["sobject", "fields"]),
      write: true,
      run: async (a, c) => {
        const f = record(a, "fields");
        if (!f) throw new ToolError("fields: an object of field -> value", 400, "bad_args");
        return pick(await c.post(`/sobjects/${matchArg(a, "sobject", SOBJECT, "an object type")}`, f), ["id", "success", "errors"]);
      },
    },
  ],
};
