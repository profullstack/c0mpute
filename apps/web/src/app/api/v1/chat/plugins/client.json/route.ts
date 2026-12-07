import { clientDocument } from "@/lib/chat/plugins";

export const dynamic = "force-dynamic";

/**
 * c0mpute chat's client ID metadata document. A plugin's sign-in server that
 * reads such documents fetches this URL (it is our client_id there) to learn
 * the app's name and where it may send the person back. Used for servers that
 * will not register a hosted app (Mozart registers loopback and a few known
 * hosts only). Public on purpose: it holds no secret.
 */
export function GET() {
  return new Response(JSON.stringify(clientDocument()), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" },
  });
}
