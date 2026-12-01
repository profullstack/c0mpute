import { json, siteUrl } from "@/lib/chat/server";
import { dbmlService } from "@/lib/dbml/server";
import { priceCard, WORK_OPS } from "@/lib/dbml/service";

export const dynamic = "force-dynamic";

/** GET /api/v1/dbml: what the dbml API does, its price and how many nodes serve it (public, DIP 0046). */
export async function GET() {
  const site = siteUrl();
  const s = dbmlService().status();
  return json(
    {
      name: "dbml on c0mpute",
      about: "The dbml.db engine (DBML validate, parse, summary, review, format, DBML <-> SQL, clean-room scaffold) served by c0mpute network nodes, paid per call.",
      endpoints: [...WORK_OPS.map((op) => `POST ${site}/api/v1/dbml/${op}`), `GET ${site}/api/v1/dbml/rules`, `GET ${site}/api/v1/dbml/syntax`, `GET ${site}/api/v1/dbml/price`],
      mcp: `${site}/api/mcp (tools validate_dbml, review_dbml, dbml_to_sql, sql_to_dbml, scaffold_dbml, ...)`,
      cli: "c0mpute dbml validate|parse|summary|review|format|to-sql|from-sql|scaffold|rules|syntax <file>",
      docs: `${site}/docs#dbml`,
      price: priceCard(),
      nodes_online: s.nodes_online,
    },
    200,
    { "cache-control": "public, max-age=30", "access-control-allow-origin": "*" },
  );
}
