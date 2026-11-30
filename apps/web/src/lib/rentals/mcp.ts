// MCP tools for rentals (DIP 0038): rent_box, list_rentals, rental_status,
// extend_rental, stop_rental. Thin over the same service as /api/v1/rentals.
// Anything that spends needs confirm_charge: true, so an agent says the price
// to its person before it buys.

import { PRICE_USD_PER_DAY, RentalError, type Buyer, type RentalsService } from "./service";

export const RENTAL_TOOLS = [
  {
    name: "rent_box",
    description: `Rent a Linux box on c0mpute by the day, paid from this account's c0mpute balance: kind "shell" (SSH in with your public key; 1 vCPU, 1 GiB) or "desktop" (Debian + Xfce, opened on a phone or in any browser from the c0mpute.com/desktop link, reached over the c0mpute network; 2 vCPU, 4 GiB). $${PRICE_USD_PER_DAY}/day, 1-30 days, charged when the box is up (nothing if it never starts). Tell the person the price and pass confirm_charge: true. Then poll rental_status until status is "running" for the connection details. No mining, scanning or spam: abusive boxes are killed without refund.`,
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["shell", "desktop"] },
        days: { type: "integer", minimum: 1, maximum: 30 },
        ssh_key: { type: "string", description: "shell only: one OpenSSH public key line (ssh-ed25519 AAAA...)" },
        confirm_charge: { type: "boolean", description: `true: the person agreed to $${PRICE_USD_PER_DAY}/day` },
      },
      required: ["kind", "confirm_charge"],
    },
    annotations: { title: "Rent a shell or desktop", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "list_rentals",
    description: "This account's rented shells and desktops: id, kind, status, connection, expiry.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "List rentals", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "rental_status",
    description: "One rental: status and, once running, how to connect (ssh command, or desktop URL with user and password).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Rental status", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "extend_rental",
    description: `Add days to a running rental ($${PRICE_USD_PER_DAY}/day, charged now). Pass confirm_charge: true.`,
    inputSchema: { type: "object", properties: { id: { type: "string" }, days: { type: "integer", minimum: 1, maximum: 30 }, confirm_charge: { type: "boolean" } }, required: ["id", "days", "confirm_charge"] },
    annotations: { title: "Extend a rental", readOnlyHint: false, openWorldHint: false },
  },
  {
    name: "stop_rental",
    description: "End a rental now. The box and everything on it is deleted; days left are not refunded.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Stop a rental", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
];
export const RENTAL_TOOL_NAMES = new Set(RENTAL_TOOLS.map((t) => t.name));

export async function rentalTool(name: string, args: Record<string, unknown>, user: Buyer, svc: RentalsService): Promise<{ text: string; isError?: boolean }> {
  const out = (v: unknown) => ({ text: JSON.stringify(v, null, 2) });
  try {
    switch (name) {
      case "rent_box":
        if (args.confirm_charge !== true) return { text: `Not rented: tell the person it costs $${PRICE_USD_PER_DAY}/day from their c0mpute balance, then call again with confirm_charge: true.`, isError: true };
        return out(await svc.create(user, { kind: args.kind, days: args.days ?? 1, ssh_key: args.ssh_key }));
      case "list_rentals":
        return out(await svc.list(user));
      case "rental_status":
        return out(await svc.get(user, String(args.id ?? "")));
      case "extend_rental":
        if (args.confirm_charge !== true) return { text: `Not extended: it costs $${PRICE_USD_PER_DAY}/day; call again with confirm_charge: true.`, isError: true };
        return out(await svc.extend(user, String(args.id ?? ""), { days: args.days }));
      case "stop_rental":
        return out(await svc.stop(user, String(args.id ?? "")));
    }
    return { text: `unknown tool: ${name}`, isError: true };
  } catch (e) {
    if (e instanceof RentalError) return { text: JSON.stringify({ error: e.code, message: e.message, ...e.extra }), isError: true };
    return { text: e instanceof Error ? e.message : String(e), isError: true };
  }
}
