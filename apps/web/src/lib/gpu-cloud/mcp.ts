// MCP tools for cloud GPU rentals: gpu_offers, rent_gpu, gpu_rentals,
// gpu_rental_status, stop_gpu. Thin over the same service as /api/v1/gpus.
// Renting needs confirm_charge: true, so an agent says the hourly price to its
// person before it buys.

import type { Buyer } from "../rentals/service";
import { IMAGES } from "./providers";
import { GpuRentalError, MAX_HOURS, type GpuService } from "./service";

export const GPU_TOOLS = [
  {
    name: "gpu_offers",
    description:
      "Cloud GPUs c0mpute can rent this account now (Vast.ai, Thunder Compute, Akash), priced per hour from the c0mpute balance. Filter by gpu (e.g. \"RTX 4090\"), num_gpus, min_gpu_ram_gb, max_usd_per_hour, provider. Each offer has an id to pass to rent_gpu; rentable: false means listed but not on sale yet.",
    inputSchema: {
      type: "object",
      properties: {
        gpu: { type: "string" },
        num_gpus: { type: "integer", minimum: 1, maximum: 8 },
        min_gpu_ram_gb: { type: "number" },
        max_usd_per_hour: { type: "number" },
        provider: { type: "string", enum: ["vast", "thunder", "akash", "runpod"] },
        limit: { type: "integer", minimum: 1, maximum: 64 },
      },
    },
    annotations: { title: "GPU offers", readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "rent_gpu",
    description: `Rent a cloud GPU box (SSH in with your public key) by the hour from this account's c0mpute balance. Nothing is charged while it boots or if it never comes up; each hour is charged as it starts. hours (1-${MAX_HOURS}) caps it; leave it out to renew hourly while the balance pays. image: ${IMAGES.join(", ")} (default pytorch). Tell the person the offer's price_usd_per_hour and pass confirm_charge: true. Poll gpu_rental_status until "running" for the ssh command. stop_gpu deletes the box (the current hour is not refunded). No mining, scanning or spam.`,
    inputSchema: {
      type: "object",
      properties: {
        offer_id: { type: "string", description: "an id from gpu_offers (provider:offer)" },
        ssh_key: { type: "string", description: "one OpenSSH public key line (ssh-ed25519 AAAA...)" },
        hours: { type: "integer", minimum: 1, maximum: MAX_HOURS },
        image: { type: "string", enum: [...IMAGES] },
        confirm_charge: { type: "boolean", description: "true: the person agreed to the hourly price" },
      },
      required: ["offer_id", "ssh_key", "confirm_charge"],
    },
    annotations: { title: "Rent a GPU", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "gpu_rentals",
    description: "This account's cloud GPU rentals: id, GPU, status, hours paid, ssh command once running.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "List GPU rentals", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "gpu_rental_status",
    description: "One cloud GPU rental: status and, once running, the ssh command.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "GPU rental status", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "stop_gpu",
    description: "Stop a cloud GPU rental now. The box and everything on it is deleted; the current hour is not refunded.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Stop a GPU rental", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
] as const;

export const GPU_TOOL_NAMES = new Set<string>(GPU_TOOLS.map((t) => t.name));

export async function gpuTool(name: string, args: Record<string, unknown>, user: Buyer, svc: GpuService): Promise<{ text: string; isError?: boolean }> {
  const out = (v: unknown) => ({ text: JSON.stringify(v, null, 2) });
  try {
    switch (name) {
      case "gpu_offers":
        return out(await svc.offers(args));
      case "rent_gpu":
        if (args.confirm_charge !== true) return { text: "Not rented: tell the person the offer's price_usd_per_hour (charged each hour from their c0mpute balance once the box is up), then call again with confirm_charge: true.", isError: true };
        return out(await svc.create(user, { offer_id: args.offer_id, ssh_key: args.ssh_key, hours: args.hours, image: args.image }));
      case "gpu_rentals":
        return out(await svc.list(user));
      case "gpu_rental_status":
        return out(await svc.get(user, String(args.id ?? "")));
      case "stop_gpu":
        return out(await svc.stop(user, String(args.id ?? "")));
      default:
        return { text: `unknown tool: ${name}`, isError: true };
    }
  } catch (e) {
    if (e instanceof GpuRentalError) return { text: JSON.stringify({ error: e.message, code: e.code, ...e.extra }), isError: true };
    throw e;
  }
}
