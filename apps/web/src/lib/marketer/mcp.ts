// MCP tools for rent-a-marketer (DIP 0039): rent_marketer, list_marketers,
// marketer_status, marketer_control. Thin over the same service as
// /api/v1/marketers. Starting one needs confirm_charge: true, so an agent says
// how it is billed before it rents.

import { HANDOFF_NETWORKS } from "./networks";
import { MARKUP, MarketerError, type Buyer, type MarketerService } from "./service";

const BILLING = `billed at ${MARKUP}x what each run costs (the network's posted price for the tokens plus server time), from the c0mpute balance, with a total spend cap you set (cap_usd, default $5); a run that does nothing costs nothing`;

export const MARKETER_TOOLS = [
  {
    name: "rent_marketer",
    description: `Rent an AI marketer on c0mpute: it reads the product site, writes posts, publishes them to Bluesky (handle + app password) and Mastodon (instance + access token) on a daily or weekly cadence, leaves hand-off cards for ${HANDOFF_NETWORKS.join(", ")}, and reports each run. ${BILLING}. Tell the person how it is billed and pass confirm_charge: true. The first run starts within a minute; poll marketer_status for its report.`,
    inputSchema: {
      type: "object",
      properties: {
        urls: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3, description: "public https URLs of the product" },
        goals: { type: "string", description: "what to promote and to whom" },
        cadence: { type: "string", enum: ["daily", "weekly"] },
        cap_usd: { type: "number", minimum: 0.5, maximum: 500, description: "total spend cap in USD" },
        bluesky: { type: "object", properties: { handle: { type: "string" }, app_password: { type: "string" } } },
        mastodon: { type: "object", properties: { instance: { type: "string" }, token: { type: "string" } } },
        handoff: { type: "array", items: { type: "string", enum: [...HANDOFF_NETWORKS] } },
        confirm_charge: { type: "boolean", description: `true: the person agreed to ${MARKUP}x cost billing up to cap_usd` },
      },
      required: ["urls", "confirm_charge"],
    },
    annotations: { title: "Rent a marketer", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "list_marketers",
    description: "This account's rented marketers: status, networks, spend against the cap, next run.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "List marketers", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "marketer_status",
    description: "One marketer with its recent runs: posts (links), hand-off cards, engagement, and each run's cost and charge.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Marketer status and report", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "marketer_control",
    description: "pause, resume, stop (deletes saved sign-ins), run (now; at most every 10 minutes), or cap (set cap_usd).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, action: { type: "string", enum: ["pause", "resume", "stop", "run", "cap"] }, cap_usd: { type: "number" } },
      required: ["id", "action"],
    },
    annotations: { title: "Control a marketer", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
];
export const MARKETER_TOOL_NAMES = new Set(MARKETER_TOOLS.map((t) => t.name));

export async function marketerTool(name: string, args: Record<string, unknown>, user: Buyer, svc: MarketerService): Promise<{ text: string; isError?: boolean }> {
  const out = (v: unknown) => ({ text: JSON.stringify(v, null, 2) });
  try {
    switch (name) {
      case "rent_marketer": {
        if (args.confirm_charge !== true) return { text: `Not rented: tell the person it is ${BILLING}, then call again with confirm_charge: true.`, isError: true };
        const { confirm_charge: _c, ...body } = args;
        return out(await svc.create(user, body));
      }
      case "list_marketers":
        return out(await svc.list(user));
      case "marketer_status":
        return out(await svc.get(user, String(args.id ?? "")));
      case "marketer_control":
        return out(await svc.control(user, String(args.id ?? ""), { action: args.action, cap_usd: args.cap_usd }));
    }
    return { text: `unknown tool: ${name}`, isError: true };
  } catch (e) {
    if (e instanceof MarketerError) return { text: JSON.stringify({ error: e.code, message: e.message, ...e.extra }), isError: true };
    return { text: e instanceof Error ? e.message : String(e), isError: true };
  }
}
