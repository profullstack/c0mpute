// MCP tools for rent-a-dbadmin (DIP 0045): rent_dbadmin, list_dbadmins,
// dbadmin_status, dbadmin_control. Thin over the same service as
// /api/v1/dbadmins. Renting needs confirm_charge: true, so an agent says how it
// is billed first.

import { HOUSE_FEE, DbadminError, type Buyer, type DbadminService } from "./service";

const BILLING = `billed at usage from the c0mpute balance: the model's tokens at the network's posted price, plus the probe's exec time ($0.001 + $0.0001/s) with a ${HOUSE_FEE * 100}% fee, under a total spend cap you set (cap_usd, default $2); a check that cannot reach the database costs nothing. Typically about a cent per check`;

export const DBADMIN_TOOLS = [
  {
    name: "rent_dbadmin",
    description: `Rent an AI database administrator for a Postgres database on c0mpute: on a daily or weekly cadence it runs a READ-ONLY health probe (sizes, bloat, missing foreign-key indexes, unused indexes, sequential scans, cache hit ratio, connections, long and slow queries) and reports ranked findings with the exact SQL to fix each one. It never changes the database. Give a postgres:// URL with a read-only role on a host reachable from the internet. ${BILLING}. Tell the person how it is billed and pass confirm_charge: true. The first check starts within a minute.`,
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "postgres://user:password@host:5432/db?sslmode=require (use a read-only role)" },
        goals: { type: "string", description: "what matters (e.g. 'checkout is slow', 'disk keeps growing')" },
        cadence: { type: "string", enum: ["daily", "weekly"] },
        cap_usd: { type: "number", minimum: 0.25, maximum: 200 },
        confirm_charge: { type: "boolean", description: "true: the person agreed to usage billing up to cap_usd" },
      },
      required: ["url", "confirm_charge"],
    },
    annotations: { title: "Rent a dbadmin", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "list_dbadmins",
    description: "This account's dbadmins: database (password hidden), status, spend against the cap, next check.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "List dbadmins", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "dbadmin_status",
    description: "One dbadmin with its recent checks: findings (severity, detail, SQL fix), the written report, and each check's cost.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Dbadmin report", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "dbadmin_control",
    description: "pause, resume, stop (deletes the saved URL), run (now; at most every 10 minutes), cap (cap_usd) or url (replace the connection URL).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, action: { type: "string", enum: ["pause", "resume", "stop", "run", "cap", "url"] }, cap_usd: { type: "number" }, url: { type: "string" } },
      required: ["id", "action"],
    },
    annotations: { title: "Control a dbadmin", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
];
export const DBADMIN_TOOL_NAMES = new Set(DBADMIN_TOOLS.map((t) => t.name));

export async function dbadminTool(name: string, args: Record<string, unknown>, user: Buyer, svc: DbadminService): Promise<{ text: string; isError?: boolean }> {
  const out = (v: unknown) => ({ text: JSON.stringify(v, null, 2) });
  try {
    switch (name) {
      case "rent_dbadmin": {
        if (args.confirm_charge !== true) return { text: `Not rented: tell the person it is ${BILLING}, then call again with confirm_charge: true.`, isError: true };
        const { confirm_charge: _c, ...body } = args;
        return out(await svc.create(user, body));
      }
      case "list_dbadmins":
        return out(await svc.list(user));
      case "dbadmin_status":
        return out(await svc.get(user, String(args.id ?? "")));
      case "dbadmin_control":
        return out(await svc.control(user, String(args.id ?? ""), { action: args.action, cap_usd: args.cap_usd, url: args.url }));
    }
    return { text: `unknown tool: ${name}`, isError: true };
  } catch (e) {
    if (e instanceof DbadminError) return { text: JSON.stringify({ error: e.code, message: e.message, ...e.extra }), isError: true };
    return { text: e instanceof Error ? e.message : String(e), isError: true };
  }
}
