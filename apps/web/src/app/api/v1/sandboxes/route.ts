import { json } from "@/lib/chat/server";
import { sandboxCaller, sandboxErrorResponse, sandboxService } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";

/**
 * Agent sandboxes (DIP 0052): a persistent /work on the c0mpute network that
 * survives between commands. Each command is a network exec job (DIP 0040,
 * same price); files and storage are free.
 *
 *   GET  /api/v1/sandboxes                   your sandboxes
 *   POST /api/v1/sandboxes {image?, name?, env?, network?, files?: [{path, content | content_b64, executable?}]}
 *   GET|DELETE /api/v1/sandboxes/<id>
 *   POST /api/v1/sandboxes/<id>/exec {cmd, stdin?, timeout_secs?, max_usd?, wait?}
 *   GET  /api/v1/sandboxes/<id>/runs/<run>
 *   GET  /api/v1/sandboxes/<id>/files[?path=]  list a directory or read a file
 *   PUT  /api/v1/sandboxes/<id>/files {files: [...]}   DELETE ?path=
 */
export async function GET(req: Request) {
  const who = await sandboxCaller(req);
  if (who instanceof Response) return who;
  try {
    return json({ object: "list", data: await sandboxService().list(who) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}

export async function POST(req: Request) {
  const who = await sandboxCaller(req, { write: true });
  if (who instanceof Response) return who;
  try {
    const body = await req.json().catch(() => ({}));
    return json(await sandboxService().create(who, body), 201, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}
