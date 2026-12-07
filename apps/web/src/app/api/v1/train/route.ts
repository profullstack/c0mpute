import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { TrainError } from "@/lib/train/service";
import { trainErrorResponse, trainService } from "@/lib/train/server";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Managed fine-tuning (DIP 0056): a LoRA adapter trained on a GPU rented for
 * the job, paid from your c0mpute balance, sealed into your c0mpute storage.
 *
 *   GET  /api/v1/train      your jobs
 *   POST /api/v1/train      start one (JSON, or multipart with a "dataset" file)
 *     { base_model: "Qwen/Qwen2.5-0.5B-Instruct",
 *       dataset: {jsonl: "<JSON lines>"} | {url: "https://..."} | {storage_ref: "c0p1:..."},
 *       max_cost_usd: 5,
 *       lora?: {rank, epochs, lr, seq_len, batch_size, max_steps, system_prompt},
 *       gpu?: {name, min_gpu_ram_gb, max_usd_per_hour}, name?, dry_run? }
 *     dry_run: true -> 200 {dry_run, plan} (validates, quotes; rents nothing).
 *     Else 201 {job}; poll GET /api/v1/train/<id>. 400 bad_request | bad_dataset,
 *     402 no_account | insufficient_balance (top_up_url), 409 no_capacity |
 *     storage_not_linked, 413 dataset_too_large, 429 too_many, 501 storage_ref datasets.
 *
 * A browser session or a full API key (`c0mpute login`).
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json({ data: await trainService().list({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }) });
  } catch (e) {
    return trainErrorResponse(e);
  }
}

/** A multipart form as the JSON body: the "dataset" (or "file") part is the JSONL; lora / gpu / options are JSON strings. */
async function formBody(req: Request): Promise<Record<string, unknown>> {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new TrainError(400, "bad_request", "could not read the multipart form");
  }
  const parseJson = (k: string, v: string) => {
    try {
      return JSON.parse(v) as unknown;
    } catch {
      throw new TrainError(400, "bad_request", `${k} must be JSON`);
    }
  };
  const out: Record<string, unknown> = {};
  const opts = form.get("options");
  if (typeof opts === "string" && opts.trim()) Object.assign(out, parseJson("options", opts));
  for (const [k, v] of form.entries()) {
    if (k === "options") continue;
    if (k === "dataset" || k === "file") {
      out.dataset = typeof v === "string" ? v : new Uint8Array(await v.arrayBuffer());
    } else if (typeof v === "string") {
      out[k] = k === "lora" || k === "gpu" ? parseJson(k, v) : k === "max_cost_usd" ? Number(v) : v;
    }
  }
  return out;
}

export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`train-create:${user.id}`, 30).ok) return json({ error: { message: "too many fine-tuning requests this hour", code: "slow_down" } }, 429);
  try {
    const ct = req.headers.get("content-type") ?? "";
    const body = ct.startsWith("multipart/form-data") ? await formBody(req) : await req.json().catch(() => null);
    const res = await trainService().create({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, body);
    return res.dry_run ? json(res, 200) : json({ job: res.job }, 201);
  } catch (e) {
    return trainErrorResponse(e);
  }
}
