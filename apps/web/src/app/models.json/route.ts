import { loadCatalog } from "@/lib/models/server";

export const dynamic = "force-dynamic";

/** GET /models.json: the catalog c0mpute.com/models shows, as data. Public. */
export async function GET() {
  const { catalog } = await loadCatalog();
  return Response.json(catalog, { headers: { "cache-control": "public, max-age=60", "access-control-allow-origin": "*" } });
}
