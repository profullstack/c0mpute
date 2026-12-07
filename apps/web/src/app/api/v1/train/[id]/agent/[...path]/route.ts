import { json } from "@/lib/chat/server";
import { trainErrorResponse, trainService } from "@/lib/train/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; path: string[] }> };

// The rented box's side of a fine-tuning job (DIP 0056), authorized by the
// job's own token (Authorization: Bearer c0t_...), never a user key:
//   GET  script | agent.mjs | job | dataset
//   POST events | finish
//   GET  api/v1/storage/identity, POST api/v1/storage/uploads[/<id>]
//        (the storage:write API shape @profullstack/c0mpute-sealed speaks,
//        scoped to the job owner, so the box seals the adapter itself)

const token = (req: Request) => (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
const text = (body: string, type: string) => new Response(body, { status: 200, headers: { "content-type": type, "cache-control": "no-store" } });

export async function GET(req: Request, { params }: Ctx) {
  const { id, path } = await params;
  const a = trainService().agent;
  const tok = token(req);
  try {
    switch (path.join("/")) {
      case "script":
        return text(await a.script(id, tok), "text/x-shellscript; charset=utf-8");
      case "agent.mjs":
        return text(await a.module(id, tok), "text/javascript; charset=utf-8");
      case "job":
        return json(await a.job(id, tok));
      case "dataset":
        return text(await a.dataset(id, tok), "application/x-ndjson; charset=utf-8");
      case "api/v1/storage/identity":
        return json(await a.storageIdentity(id, tok));
      default:
        return json({ error: { message: "not found", code: "not_found", status: 404 } }, 404);
    }
  } catch (e) {
    return trainErrorResponse(e);
  }
}

export async function POST(req: Request, { params }: Ctx) {
  const { id, path } = await params;
  const a = trainService().agent;
  const tok = token(req);
  const body = await req.json().catch(() => null);
  try {
    const p = path.join("/");
    if (p === "events") return json(await a.events(id, tok, body));
    if (p === "finish") return json(await a.finish(id, tok, body));
    if (p === "api/v1/storage/uploads") return json(await a.startUpload(id, tok, body), 201);
    const m = /^api\/v1\/storage\/uploads\/(up_[0-9a-f]{24})$/.exec(p);
    if (m) return json(await a.completeUpload(id, tok, m[1]!, body));
    return json({ error: { message: "not found", code: "not_found", status: 404 } }, 404);
  } catch (e) {
    return trainErrorResponse(e);
  }
}
