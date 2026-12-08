"use client";

import { useEffect, useState } from "react";

/**
 * Progressive enhancement for /models: the list is server-rendered and
 * complete with JS off; this box only hides rows (and empty sections) that
 * do not match. Rows carry their search text in data-q.
 */
export function ModelFilter({ total }: { total: number }) {
  const [q, setQ] = useState("");
  const [shown, setShown] = useState(total);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  useEffect(() => {
    const needle = q.trim().toLowerCase();
    let n = 0;
    document.querySelectorAll<HTMLElement>("[data-model-section]").forEach((sec) => {
      let any = 0;
      sec.querySelectorAll<HTMLElement>("[data-q]").forEach((row) => {
        const hit = !needle || needle.split(/\s+/).every((w) => (row.dataset.q ?? "").includes(w));
        row.hidden = !hit;
        if (hit) any++;
      });
      sec.hidden = any === 0;
      n += any;
    });
    setShown(n);
  }, [q]);
  if (!ready) return null;
  return (
    <div className="flex items-center gap-3 text-sm">
      <label htmlFor="model-filter" className="text-[var(--color-dim)]">
        filter
      </label>
      <input
        id="model-filter"
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="bge, rerank, gliner, apache-2.0, qwen..."
        className="flex-1 bg-transparent border border-[var(--color-rule)] px-2 py-1"
        autoComplete="off"
      />
      <span className="text-xs text-[var(--color-dim)]">
        {shown} / {total}
      </span>
    </div>
  );
}
