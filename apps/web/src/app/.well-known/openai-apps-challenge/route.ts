export const dynamic = "force-dynamic";

/** OpenAI's plugin portal proves we own this domain by reading the token it issued us here (issue #841). */
export function GET() {
  const token = process.env["C0MPUTE_OPENAI_APPS_CHALLENGE"]?.trim();
  if (!token) return new Response("not found", { status: 404 });
  return new Response(token, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}
