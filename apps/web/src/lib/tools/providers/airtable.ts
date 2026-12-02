// Airtable with a personal access token. Web API: https://airtable.com/developers/web/api/introduction

import type { ProviderModule } from "./types";
import { arr, limit, matchArg, num, obj, optStr, pick, record, s } from "./shared";
import { ToolError } from "../errors";

const base = (a: Record<string, unknown>) => matchArg(a, "base_id", /^app[A-Za-z0-9]{14}$/, "a base id like appXXXXXXXXXXXXXX");
const table = (a: Record<string, unknown>) => {
  const t = optStr(a, "table", 200);
  if (!t || /[/\\]|^\.+$/.test(t)) throw new ToolError("table: the table name or id (tblXXXX)", 400, "bad_args");
  return encodeURIComponent(t);
};
const fields = (a: Record<string, unknown>) => {
  const f = record(a, "fields");
  if (!f || !Object.keys(f).length) throw new ToolError("fields: an object of field name -> value", 400, "bad_args");
  return f;
};

export const airtable: ProviderModule = {
  id: "airtable",
  name: "Airtable",
  blurb: "Bases, tables and records in Airtable.",
  apiBase: "https://api.airtable.com/v0",
  hosts: ["api.airtable.com"],
  token: { label: "personal access token", hint: "A personal access token (pat...) with data.records:read/write and schema.bases:read, granted to the bases it should see.", docs: "https://airtable.com/create/tokens" },
  header: (t) => ({ authorization: `Bearer ${t}` }),
  verify: async (c) => {
    const w = await c.get("/meta/whoami");
    return w?.email ?? w?.id ?? null;
  },
  tags: ["data"],
  actions: [
    {
      action: "list_bases",
      description: "List the Airtable bases the token can reach.",
      params: obj({ offset: s("Paging token from a previous answer.") }),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/meta/bases", { offset: optStr(a, "offset", 500) });
        return { bases: arr(d?.bases).map((x) => pick(x, ["id", "name", "permissionLevel"])), offset: d?.offset ?? null };
      },
    },
    {
      action: "list_tables",
      description: "List the tables in an Airtable base with their fields.",
      params: obj({ base_id: s("Base id (appXXXX).") }, ["base_id"]),
      write: false,
      run: async (a, c) => arr((await c.get(`/meta/bases/${base(a)}/tables`))?.tables).map((t) => ({ ...pick(t, ["id", "name", "primaryFieldId"]), fields: arr(t?.fields).map((f) => pick(f, ["id", "name", "type"])) })),
    },
    {
      action: "list_records",
      description: "List records in an Airtable table, optionally filtered by a formula or a view.",
      params: obj({ base_id: s("Base id (appXXXX)."), table: s("Table name or id."), filter_by_formula: s("Airtable formula, e.g. {Status} = 'Open'."), view: s("View name or id."), page_size: limit(50, 100), offset: s("Paging token from a previous answer.") }, ["base_id", "table"]),
      write: false,
      run: async (a, c) => {
        const d = await c.get(`/${base(a)}/${table(a)}`, { pageSize: num(a, "page_size", 50, 1, 100), filterByFormula: optStr(a, "filter_by_formula", 2000), view: optStr(a, "view", 200), offset: optStr(a, "offset", 500) });
        return { records: arr(d?.records).map((r) => pick(r, ["id", "createdTime", "fields"])), offset: d?.offset ?? null };
      },
    },
    {
      action: "create_record",
      description: "Create a record in an Airtable table.",
      params: obj({ base_id: s("Base id (appXXXX)."), table: s("Table name or id."), fields: { type: "object", description: "Field name -> value.", additionalProperties: true }, typecast: { type: "boolean", description: "Let Airtable convert strings to the field types." } }, ["base_id", "table", "fields"]),
      write: true,
      run: async (a, c) => {
        const d = await c.post(`/${base(a)}/${table(a)}`, { records: [{ fields: fields(a) }], typecast: a.typecast === true });
        return arr(d?.records).map((r) => pick(r, ["id", "createdTime", "fields"]))[0] ?? null;
      },
    },
    {
      action: "update_record",
      description: "Update some fields of an Airtable record (other fields are kept).",
      params: obj({ base_id: s("Base id (appXXXX)."), table: s("Table name or id."), record_id: s("Record id (recXXXX)."), fields: { type: "object", description: "Field name -> new value.", additionalProperties: true }, typecast: { type: "boolean", description: "Let Airtable convert strings to the field types." } }, ["base_id", "table", "record_id", "fields"]),
      write: true,
      run: async (a, c) => pick(await c.patch(`/${base(a)}/${table(a)}/${matchArg(a, "record_id", /^rec[A-Za-z0-9]{14}$/, "a record id like recXXXXXXXXXXXXXX")}`, { fields: fields(a), typecast: a.typecast === true }), ["id", "createdTime", "fields"]),
    },
  ],
};
