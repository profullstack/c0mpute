import type { Catalog, Row } from "@/lib/models/catalog";
import { badgeOf, searchText } from "@/lib/models/catalog";
import { LoadButton } from "./load-button";

const CHAT_CURL = `curl -s https://c0mpute.com/v1/chat/completions -H "Authorization: Bearer $C0MPUTE_API_KEY" \\
  -H 'content-type: application/json' -d '{"model":"auto","messages":[{"role":"user","content":"hi"}]}'`;

const HOSTED_CURL: Partial<Record<string, (id: string) => string>> = {
  "text-embeddings": (id) => `curl -s https://c0mpute.com/v1/embeddings -H "Authorization: Bearer $C0MPUTE_API_KEY" \\
  -H 'content-type: application/json' -d '{"model":"${id}","input":["hello world"]}'`,
  sparse: (id) => `curl -s https://c0mpute.com/v1/embeddings -H "Authorization: Bearer $C0MPUTE_API_KEY" \\
  -H 'content-type: application/json' -d '{"model":"${id}","input":["hybrid search"]}'   # -> {indices, values} per input`,
  rerankers: (id) => `curl -s https://c0mpute.com/v1/rerank -H "Authorization: Bearer $C0MPUTE_API_KEY" \\
  -H 'content-type: application/json' -d '{"model":"${id}","query":"what is a cat?","documents":["A cat is a feline.","Stocks rose."]}'`,
  "multi-vector": (id) => `curl -s https://c0mpute.com/v1/rerank -H "Authorization: Bearer $C0MPUTE_API_KEY" \\
  -H 'content-type: application/json' -d '{"model":"${id}","query":"what is a cat?","documents":["A cat is a feline.","Stocks rose."]}'`,
  entities: (id) => `curl -s https://c0mpute.com/v1/extract -H "Authorization: Bearer $C0MPUTE_API_KEY" \\
  -H 'content-type: application/json' -d '{"model":"${id}","input":"Marie Curie was born in Warsaw.","labels":["person","location"]}'`,
  "zero-shot": (id) => `curl -s https://c0mpute.com/v1/extract -H "Authorization: Bearer $C0MPUTE_API_KEY" \\
  -H 'content-type: application/json' -d '{"model":"${id}","input":"The team won the cup.","labels":["sports","technology"]}'`,
};

function example(sectionId: string, rows: Row[]): string | null {
  const first = rows.find((r) => r.live) ?? rows[0];
  if (!first) return null;
  const hosted = HOSTED_CURL[sectionId];
  if (first.live && hosted) return hosted(first.id);
  if (sectionId === "chat" || sectionId === "router" || sectionId === "experts") {
    return CHAT_CURL.replace('"model":"auto"', `"model":"${first.id}"`);
  }
  return null;
}

/** The /models list: pure, server-rendered (the page and its test both use it). */
export function CatalogView({ catalog, liveOk }: { catalog: Catalog; liveOk: boolean }) {
  const firstInstall = catalog.sections.find((s) => s.rows.some((r) => r.installable))?.id;
  return (
    <div className="space-y-10">
      {firstInstall && (
        <p>
          <a href={`#${firstInstall}`} className="inline-block font-bold px-4 py-2 !border border-[var(--color-accent)]">
            Install a model ({catalog.hosted} ready)
          </a>
          <span className="block mt-2 text-xs text-[var(--color-dim)]">One click. c0mpute picks a node with room and shows the progress. Installing is free.</span>
        </p>
      )}
      <nav aria-label="model sections" className="text-xs leading-6">
        {catalog.sections.map((s) => (
          <a key={s.id} href={`#${s.id}`} className="mr-4 whitespace-nowrap">
            {s.title} ({s.rows.length})
          </a>
        ))}
      </nav>
      {!liveOk && <p className="text-xs text-[var(--color-dim)]">The live network list did not answer just now; network chat models will show again in a minute.</p>}
      {catalog.sections.map((s) => {
        const ex = example(s.id, s.rows);
        const anyLive = s.rows.some((r) => r.live);
        return (
          <section key={s.id} id={s.id} data-model-section={s.id} className="space-y-3">
            <h2 className="font-semibold text-[var(--color-fg)]">
              <a href={`#${s.id}`}>[ {s.title} ]</a> <span className="text-xs text-[var(--color-dim)]">{s.rows.length}</span>
            </h2>
            <p className="text-xs text-[var(--color-dim)]">
              {s.blurb} {anyLive ? <a href={s.docs}>API docs</a> : <span>
                  Not ready to install yet. {firstInstall && <a href={`#${firstInstall}`}>See the {catalog.hosted} models you can install now</a>}
                </span>}
            </p>
            {ex && <pre className="text-xs overflow-x-auto">{ex}</pre>}
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-[var(--color-dim)]">
                    <th className="pr-3 py-1">model</th>
                    <th className="pr-3 py-1">task</th>
                    <th className="pr-3 py-1">size</th>
                    <th className="pr-3 py-1">license</th>
                    <th className="pr-3 py-1">price</th>
                    <th className="pr-3 py-1">runs on</th>
                  </tr>
                </thead>
                <tbody>
                  {s.rows.map((r) => (
                    <tr key={r.id} data-q={searchText(r)} className="border-t border-[var(--color-rule)] align-top">
                      <td className="pr-3 py-1">
                        <code className="select-all break-all">{r.id}</code>
                        {r.hf && (
                          <>
                            {" "}
                            <a href={r.hf} rel="noopener noreferrer" target="_blank" className="text-[var(--color-dim)]">
                              HF
                            </a>
                          </>
                        )}
                        <div className="text-[var(--color-dim)]">{r.vendor}</div>
                        {badgeOf(r.status) && r.status !== "cold" && (
                          <span data-status={r.status} className={`inline-block mt-1 px-1 border ${r.status === "warm" ? "border-[var(--color-accent)] text-[var(--color-accent)]" : "border-[var(--color-rule)] text-[var(--color-dim)]"}`}>
                            {badgeOf(r.status)!.label}
                            {r.status === "warm" && r.warm_nodes ? ` · ${r.warm_nodes} node${r.warm_nodes > 1 ? "s" : ""}` : ""}
                          </span>
                        )}
                        {r.installable && <LoadButton id={r.id} initial={r.status ?? "cold"} section={s.id} />}
                        {r.note && <div className="text-[var(--color-dim)] mt-1">{r.note}</div>}
                      </td>
                      <td className="pr-3 py-1">{r.task}</td>
                      <td className="pr-3 py-1">{r.size ?? "-"}</td>
                      <td className="pr-3 py-1">{r.license ?? "-"}</td>
                      <td className="pr-3 py-1">{r.live ? r.price : <em>{r.price}</em>}</td>
                      <td className="pr-3 py-1">{r.runsOn}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </div>
  );
}
