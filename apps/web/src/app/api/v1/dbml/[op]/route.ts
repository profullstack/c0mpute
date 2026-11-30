import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { dbmlErrorResponse, dbmlService, staticAnswer } from "@/lib/dbml/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Ctx = { params: Promise<{ op: string }> };

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, authorization",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

/** The input field each op reads from a text/plain body (dbml.db does the same). */
const FIELD: Record<string, string> = { "sql-to-dbml": "sql", scaffold: "schema" };

/**
 * dbml on the c0mpute network (DIP 0046): the dbml.db API, served by network
 * nodes and paid per call ($0.001; the first 10 calls a day are free).
 *
 *   POST /api/v1/dbml/{validate|parse|summary|review|format|dbml-to-sql|sql-to-dbml|scaffold}
 *     JSON {dbml|sql|schema|input, dialect?, rules?, target?, from?, name?}, or the
 *     schema as text/plain with options in the query (?dialect=mysql).
 *     200 / 422 / 400 with dbml.db's answer, plus `c0mpute: {served_by, cost_usd, free_left, ...}`
 *     402 {error: {code: "no_account" | "insufficient_balance", top_up_url}}
 *   GET /api/v1/dbml/rules, GET /api/v1/dbml/syntax   free, no sign-in
 *
 * A browser session or an API key (`c0mpute login`).
 */
export async function GET(_req: Request, { params }: Ctx) {
  const { op } = await params;
  if (op === "rules") return json(staticAnswer("rules"), 200, { ...CORS, "cache-control": "public, max-age=3600" });
  if (op === "syntax") return new Response(String(staticAnswer("syntax")), { headers: { ...CORS, "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } });
  return json({ error: { message: `POST /api/v1/dbml/${op} (GET only for rules and syntax)`, code: "method_not_allowed" } }, 405, CORS);
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(req: Request, { params }: Ctx) {
  const { op } = await params;
  if (op === "rules" || op === "syntax") return GET(req, { params });
  const user = await currentUser(req, { oauth: true });
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`dbml:${user.id}`, 6000).ok) return json({ error: { message: "too many dbml calls this hour", code: "slow_down" } }, 429, CORS);
  let body: unknown;
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    body = await req.json().catch(() => undefined);
    if (body === undefined) return json({ error: "body is not valid JSON" }, 400, CORS);
  } else {
    const text = await req.text();
    const q = Object.fromEntries(new URL(req.url).searchParams);
    body = { ...q, [FIELD[op] ?? "dbml"]: text };
  }
  try {
    const r = await dbmlService().call({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, op, body);
    const out = r.body && typeof r.body === "object" && !Array.isArray(r.body) ? { ...(r.body as object), c0mpute: r.meta } : r.body;
    return json(out, r.status, { ...CORS, "x-c0mpute-served-by": r.meta.served_by, "x-c0mpute-cost-usd": String(r.meta.cost_usd) });
  } catch (e) {
    return dbmlErrorResponse(e);
  }
}
