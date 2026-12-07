import { json } from "@/lib/chat/server";
import { sandboxCaller, sandboxErrorResponse, sandboxService } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/sandboxes/<id>/files[?path=src]: a directory listing, or a file's content (utf8, else base64). */
export async function GET(req: Request, { params }: Ctx) {
  const { id } = await params;
  const who = await sandboxCaller(req, { sandbox: id, scope: "files:read" });
  if (who instanceof Response) return who;
  try {
    const path = new URL(req.url).searchParams.get("path");
    return json(await sandboxService().files(who, id, path), 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}

/** PUT /api/v1/sandboxes/<id>/files {files: [{path, content | content_b64, executable?}]}: write files (free, nothing runs). */
export async function PUT(req: Request, { params }: Ctx) {
  const { id } = await params;
  const who = await sandboxCaller(req, { write: true, sandbox: id, scope: "files:write" });
  if (who instanceof Response) return who;
  try {
    const r = await sandboxService().putFiles(who, id, await req.json().catch(() => null));
    return json({ written: r.written, sandbox: sandboxService().view(r.sandbox) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}

/** DELETE /api/v1/sandboxes/<id>/files?path=build: remove a file or directory. */
export async function DELETE(req: Request, { params }: Ctx) {
  const { id } = await params;
  const who = await sandboxCaller(req, { write: true, sandbox: id, scope: "files:write" });
  if (who instanceof Response) return who;
  try {
    const path = new URL(req.url).searchParams.get("path") ?? "";
    return json(await sandboxService().removeFile(who, id, path), 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}
