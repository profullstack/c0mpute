// MCP tools for managed fine-tuning (DIP 0056): train_create, train_status,
// train_list, train_cancel. Thin over the same service as /api/v1/train.
// A real (non dry-run) train_create needs confirm_charge: true, so an agent
// tells its person the quote before the GPU is rented on their balance.

import type { Buyer } from "../rentals/service";
import { TrainError, type TrainService } from "./service";

export const TRAIN_TOOLS = [
  {
    name: "train_create",
    description:
      "Fine-tune a LoRA adapter on a rented GPU, paid from this account's c0mpute balance. base_model: a Hugging Face id (e.g. Qwen/Qwen2.5-0.5B-Instruct). dataset: {jsonl: \"<JSON lines>\"} or {url: \"https://...\"}; each line {\"text\"}, {\"prompt\",\"completion\"} or {\"messages\":[...]}, at least 2. max_cost_usd caps the GPU hours charged. Call first with dry_run: true for the quote (GPU, $/hour, estimate, blockers); then tell the person and call again with confirm_charge: true. The finished adapter is sealed into the account's c0mpute storage and gets the model id ft:<base>:<job id>.",
    inputSchema: {
      type: "object",
      properties: {
        base_model: { type: "string" },
        dataset: {
          type: "object",
          properties: { jsonl: { type: "string" }, url: { type: "string" }, storage_ref: { type: "string" } },
        },
        max_cost_usd: { type: "number", exclusiveMinimum: 0 },
        name: { type: "string" },
        lora: {
          type: "object",
          properties: {
            rank: { type: "integer", minimum: 1, maximum: 128 },
            epochs: { type: "integer", minimum: 1, maximum: 20 },
            lr: { type: "number", exclusiveMinimum: 0, maximum: 0.01 },
            seq_len: { type: "integer", minimum: 32, maximum: 4096 },
            batch_size: { type: "integer", minimum: 1, maximum: 64 },
            max_steps: { type: "integer", minimum: 1 },
            system_prompt: { type: "string" },
          },
        },
        gpu: { type: "object", properties: { name: { type: "string" }, min_gpu_ram_gb: { type: "number" }, max_usd_per_hour: { type: "number" } } },
        dry_run: { type: "boolean", description: "true: validate and quote only; nothing is rented or charged" },
        confirm_charge: { type: "boolean", description: "true: the person agreed to the quote (required unless dry_run)" },
      },
      required: ["base_model", "dataset", "max_cost_usd"],
    },
    annotations: { title: "Fine-tune a model", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "train_status",
    description: "One fine-tuning job: status (queued, renting, booting, training, uploading, done, failed, cancelled), progress, logs, checkpoints, cost so far, and the adapter's storage ref and model id once done.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Fine-tuning status", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "train_list",
    description: "This account's fine-tuning jobs, newest first.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "List fine-tuning jobs", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "train_cancel",
    description: "Cancel a fine-tuning job now: the GPU is deleted. GPU hours already charged are not refunded; checkpoints already sealed stay in storage.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Cancel fine-tuning", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
] as const;

export const TRAIN_TOOL_NAMES = new Set<string>(TRAIN_TOOLS.map((t) => t.name));

export async function trainTool(name: string, args: Record<string, unknown>, user: Buyer, svc: Pick<TrainService, "create" | "get" | "list" | "cancel">): Promise<{ text: string; isError?: boolean }> {
  const out = (v: unknown) => ({ text: JSON.stringify(v, null, 2) });
  try {
    switch (name) {
      case "train_create": {
        const { confirm_charge, ...body } = args;
        if (body.dry_run !== true && confirm_charge !== true) {
          return { text: "Not started: call with dry_run: true for the quote, tell the person the GPU, hourly price and max_cost_usd (charged from their c0mpute balance), then call again with confirm_charge: true.", isError: true };
        }
        return out(await svc.create(user, body));
      }
      case "train_status":
        return out(await svc.get(user, String(args.id ?? "")));
      case "train_list":
        return out(await svc.list(user));
      case "train_cancel":
        return out(await svc.cancel(user, String(args.id ?? "")));
      default:
        return { text: `unknown tool: ${name}`, isError: true };
    }
  } catch (e) {
    if (e instanceof TrainError) return { text: JSON.stringify({ error: e.message, code: e.code, ...e.extra }), isError: true };
    const st = e as { status?: number; code?: string; message?: string };
    if (typeof st.status === "number" && typeof st.code === "string") return { text: JSON.stringify({ error: st.message, code: st.code }), isError: true };
    throw e;
  }
}
