import Link from "next/link";
import { loadCatalog } from "@/lib/models/server";
import { CatalogView } from "./catalog-view";
import { ModelFilter } from "./filter";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "models — c0mpute",
  description:
    "Every model c0mpute sells through one API: open chat LLMs, the model router and Experts, plus 100+ open embedding, reranking, sparse, ColBERT, extraction, OCR, detection and speech models.",
  alternates: { canonical: "https://c0mpute.com/models" },
};

export default async function ModelsPage() {
  const { catalog, liveOk } = await loadCatalog();
  return (
    <div className="max-w-5xl mx-auto px-6 py-16 space-y-8">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">models</h1>
        <p className="text-lg">
          <strong>{catalog.count} models, one API.</strong>
        </p>
        <p className="comment">
          // OpenAI-compatible at https://c0mpute.com/v1 · billed to your compute balance · served by c0mpute nodes
        </p>
        <p className="text-xs text-[var(--color-dim)] leading-6">
          {catalog.excluded_note} The whole list as data: <a href="/models.json">/models.json</a>. API keys: <Link href="/dashboard">dashboard</Link>. Docs: <Link href="/docs#api">chat API</Link>.
        </p>
      </header>
      <ModelFilter total={catalog.count} />
      <CatalogView catalog={catalog} liveOk={liveOk} />
    </div>
  );
}
