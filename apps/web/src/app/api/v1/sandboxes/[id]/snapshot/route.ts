import { sandboxErrorResponse, sandboxService } from "@/lib/sandbox/server";
import { MAX_PART_BODY } from "@/lib/sandbox/service";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ id: string }> };

/**
 * The snapshot URLs a sandbox's container uses (DIP 0055). Not for people:
 * each URL is signed for one sandbox, one command (or a read-only fetch for a
 * process host), get or put, and expires with the command.
 *
 * GET  ?x&op=get&exp&sig           the current /work as a gzipped tar
 * PUT  ?x&op=put&exp&sig&part=N[&enc=b64]  one part (up to 4 MiB) of the new /work;
 * POST                             the same (busybox wget can only POST)
 */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const gz = await sandboxService().transferGet((await params).id, new URL(req.url).searchParams);
    return new Response(new Uint8Array(gz), { status: 200, headers: { "content-type": "application/gzip", "content-length": String(gz.length), "cache-control": "no-store" } });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}

export async function PUT(req: Request, { params }: Ctx) {
  try {
    const len = Number(req.headers.get("content-length") ?? 0);
    if (len > MAX_PART_BODY) return Response.json({ error: { message: `a part is at most ${MAX_PART_BODY} bytes`, code: "too_large", status: 413 } }, { status: 413 });
    const body = Buffer.from(await req.arrayBuffer());
    return Response.json(await sandboxService().transferPut((await params).id, new URL(req.url).searchParams, body), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}

export const POST = PUT;
