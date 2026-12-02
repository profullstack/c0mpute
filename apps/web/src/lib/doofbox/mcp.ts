// MCP tools for Doofbox (DIP 0043): doofbox_catalog, doofbox_suggest,
// doofbox_quote (public), order_doofbox and list_doofboxes (signed in).
// Ordering needs confirm_charge: true, so an agent says the price and terms first.

import { catalog, MARKUP, OWNER_SHARE, PRICE_SLACK } from "./catalog";
import { DoofboxError, type Buyer, type DoofboxService } from "./service";

export const DOOFBOX_TERMS = `priced at ${MARKUP}x what the refurbished parts cost us (eBay, Amazon Renewed, Newegg refurbished), paid once through CoinPay; we build it, burn it in and deploy it as a c0mpute node linked to the buyer's account, so the buyer keeps ${Math.round(OWNER_SHARE * 100)}% of what it earns (the network's 5% house fee is the only cut). Earnings are not guaranteed and depend on network demand. If parts cost more than ${Math.round(PRICE_SLACK * 100)}% over the quote on the day we buy, we ask first. Full refund until the parts are bought`;

const config = {
  base: { type: "string", description: "base machine id from doofbox_catalog" },
  gpu: { type: "string", description: "GPU id, or omit for none" },
  gpu_qty: { type: "integer", minimum: 1, maximum: 3 },
  ram: { type: "string", description: "extra memory id, or omit" },
  ram_qty: { type: "integer", minimum: 1, maximum: 8 },
  storage: { type: "array", items: { type: "object", properties: { id: { type: "string" }, qty: { type: "integer", minimum: 1, maximum: 8 } }, required: ["id"] } },
  delivery: { type: "string", enum: ["hosted", "ship"], description: "hosted: we run it in our rack (power at cost from earnings). ship: we ship it to you, node already linked." },
};

export const DOOFBOX_TOOLS = [
  {
    name: "doofbox_catalog",
    description: `The Doofbox parts catalog: base workstations, GPUs, memory, storage, each with its refurbished reference price, store and listing link. A Doofbox is ${DOOFBOX_TERMS}.`,
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "Doofbox catalog", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "doofbox_suggest",
    description: "The best Doofbox build for a budget (total USD) and goal (inference | storage | balanced), with a cheaper and a bigger alternative, each fully priced.",
    inputSchema: {
      type: "object",
      properties: { budget_usd: { type: "number", minimum: 100 }, goal: { type: "string", enum: ["inference", "storage", "balanced"] }, delivery: config.delivery },
      required: ["budget_usd"],
    },
    annotations: { title: "Suggest a Doofbox for a budget", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "doofbox_quote",
    description: "Price one Doofbox config: parts lines with stores, cost, the 2x price, delivery, power estimate. Says why if it cannot be built (fit, power, slots).",
    inputSchema: { type: "object", properties: config, required: ["base"] },
    annotations: { title: "Quote a Doofbox", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "order_doofbox",
    description: `Order a Doofbox: ${DOOFBOX_TERMS}. Tell the person the total and these terms, then pass confirm_charge: true. Returns the order and a CoinPay checkout_url for the person to pay.`,
    inputSchema: {
      type: "object",
      properties: {
        ...config,
        contact_email: { type: "string", description: "build updates and the CoinPay receipt" },
        ship_to: { type: "string", description: "full address, required when delivery is ship" },
        notes: { type: "string" },
        confirm_charge: { type: "boolean", description: "true: the person agreed to the total and terms" },
      },
      required: ["base", "contact_email", "confirm_charge"],
    },
    annotations: { title: "Order a Doofbox", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "list_doofboxes",
    description: "This account's Doofbox orders: status (awaiting_payment, paid, sourcing, building, deployed, shipped), the linked node, history.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "List Doofbox orders", readOnlyHint: true, openWorldHint: false },
  },
];
export const DOOFBOX_TOOL_NAMES = new Set(DOOFBOX_TOOLS.map((t) => t.name));

export async function doofboxTool(name: string, args: Record<string, unknown>, user: Buyer | null, svc: DoofboxService): Promise<{ text: string; isError?: boolean }> {
  const out = (v: unknown) => ({ text: JSON.stringify(v, null, 2) });
  try {
    switch (name) {
      case "doofbox_catalog":
        return out(catalog());
      case "doofbox_suggest":
        return out(svc.suggest(args));
      case "doofbox_quote":
        return out(svc.quote(args));
      case "order_doofbox": {
        if (!user) return { text: "sign in first (c0mpute login)", isError: true };
        if (args.confirm_charge !== true) {
          const q = svc.quote(args);
          return { text: `Not ordered. Total $${q.total_usd} for ${q.summary}. Tell the person it is ${DOOFBOX_TERMS}; then call again with confirm_charge: true.`, isError: true };
        }
        const { confirm_charge: _c, ...body } = args;
        return out(await svc.create(user, body));
      }
      case "list_doofboxes":
        if (!user) return { text: "sign in first (c0mpute login)", isError: true };
        return out(await svc.list(user));
    }
    return { text: `unknown tool: ${name}`, isError: true };
  } catch (e) {
    if (e instanceof DoofboxError) return { text: JSON.stringify({ error: e.code, message: e.message, ...e.extra }), isError: true };
    return { text: e instanceof Error ? e.message : String(e), isError: true };
  }
}
