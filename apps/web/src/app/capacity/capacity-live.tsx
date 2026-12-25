"use client";

import { useEffect, useMemo, useState } from "react";
import ActivityChart, { type ChartPoint } from "@/app/leaderboard/activity-chart";
import type { NetworkPoint } from "@/lib/capacity/store";
import { liveLines, liveTotals, storageLines, verifiedLines, type NodeRow } from "@/lib/nodes-core";

type Data = { totals: { online: number } & ReturnType<typeof liveTotals>; nodes: NodeRow[]; history: NetworkPoint[] };
const EVERY_MS = 10_000;
const GIB = 1024 ** 3;

const SORTS = {
  cores: { label: "most free CPU", key: (n: NodeRow) => (n.cores ?? 0) * Math.max(0, 1 - (n.live?.load ?? 1)) },
  ram: { label: "most free memory", key: (n: NodeRow) => n.live?.ram_free_bytes ?? -1 },
  gpu: { label: "most free GPU memory", key: (n: NodeRow) => n.live?.gpu?.vram_free_bytes ?? -1 },
  storage: { label: "most storage for rent", key: (n: NodeRow) => n.storage?.free_bytes ?? -1 },
  net: { label: "fastest download", key: (n: NodeRow) => n.live?.down_bytes_per_s ?? -1 },
  jobs: { label: "most proven jobs", key: (n: NodeRow) => n.verified?.jobs ?? -1 },
} as const;
type Sort = keyof typeof SORTS;

/** The last reading of each hour, oldest first. */
export function hourly(history: NetworkPoint[], value: (p: NetworkPoint) => number): ChartPoint[] {
  const by = new Map<number, NetworkPoint>();
  for (const p of history) by.set(Math.floor(p.at / 3600), p);
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([h, p]) => {
    const iso = new Date(h * 3_600_000).toISOString();
    return { label: `${iso.slice(0, 10)}, ${iso.slice(11, 16)} UTC`, tick: iso.slice(11, 16), value: value(p) };
  });
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="border border-[var(--color-rule)] p-4">
      <p className="text-xs text-[var(--color-dim)]">{label}</p>
      <p className="text-2xl font-bold">{value}</p>
      {note && <p className="text-xs text-[var(--color-dim)]">{note}</p>}
    </div>
  );
}

export function CapacityLive({ initial }: { initial: Data }) {
  const [data, setData] = useState(initial);
  const [sort, setSort] = useState<Sort>("cores");
  const [find, setFind] = useState("");
  const [stale, setStale] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      if (document.hidden) return; // nobody is looking
      try {
        const r = await fetch("/api/capacity", { signal: AbortSignal.timeout(9_000) });
        if (!r.ok) throw new Error(String(r.status));
        const d = (await r.json()) as Data;
        if (alive) {
          setData(d);
          setStale(false);
        }
      } catch {
        if (alive) setStale(true);
      }
    };
    const t = setInterval(load, EVERY_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      alive = false;
      clearInterval(t);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);

  const { totals, history } = data;
  const nodes = useMemo(() => {
    const q = find.trim().toLowerCase();
    return data.nodes
      .filter((n) => !q || `${n.name ?? ""} ${n.id} ${n.class}`.toLowerCase().includes(q))
      .sort((a, b) => Number(!!b.live) - Number(!!a.live) || SORTS[sort].key(b) - SORTS[sort].key(a) || a.id.localeCompare(b.id));
  }, [data.nodes, find, sort]);

  return (
    <>
      <section className="space-y-3" aria-label="Free right now">
        <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
          <Tile label="nodes online" value={totals.online.toLocaleString("en-US")} />
          <Tile label="CPU cores free" value={totals.nodes ? totals.cores_free.toLocaleString("en-US") : "-"} />
          <Tile label="memory free" value={totals.nodes ? totals.ram_free : "-"} />
          <Tile label="GPU memory free" value={totals.nodes ? totals.vram_free : "-"} />
          <Tile label="disk free" value={totals.nodes ? totals.disk_free : "-"} />
          <Tile label="storage for rent" value={totals.storage_offered} note={totals.storage_from_usd_tb_month === null ? undefined : `from $${totals.storage_from_usd_tb_month.toFixed(2)}/TB a month`} />
          <Tile label="jobs running" value={totals.nodes ? totals.jobs.toLocaleString("en-US") : "-"} />
        </div>
        <p className="text-xs text-[var(--color-dim)]" role="status">
          {stale ? "Could not refresh; showing the last numbers." : `From ${totals.nodes} of ${totals.online} nodes. Refreshes every ${EVERY_MS / 1000} seconds; nodes report twice a minute. ${totals.computers} computers, each counted once however many nodes it runs.`}
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">last 24 hours</h2>
        <div className="grid gap-4 md:grid-cols-2">
          <ActivityChart title="CPU cores free" note="Across all reporting nodes, at each hour's last reading" unit="count" points={hourly(history, (p) => p.cores_free)} empty="The log starts filling as nodes report." />
          <ActivityChart title="Memory free, GB" note="Across all reporting nodes, at each hour's last reading" unit="count" points={hourly(history, (p) => p.ram_free / GIB)} empty="The log starts filling as nodes report." />
          <ActivityChart title="Storage for rent, GB" note="Space nodes offer, at each hour's last reading" unit="count" points={hourly(history, (p) => p.storage_free / GIB)} empty="The log starts filling as nodes report." />
          <ActivityChart title="Jobs running" note="Across all reporting nodes, at each hour's last reading" unit="count" points={hourly(history, (p) => p.jobs)} empty="No jobs were running at the last readings." />
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">every node</h2>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2">
            Find
            <input value={find} onChange={(e) => setFind(e.target.value)} placeholder="name, id or gpu" className="border border-[var(--color-rule)] bg-transparent px-2 py-1" />
          </label>
          <label className="flex items-center gap-2">
            Sort by
            <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} className="border border-[var(--color-rule)] bg-transparent px-2 py-1">
              {Object.entries(SORTS).map(([k, s]) => (
                <option key={k} value={k}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm tabular-nums">
            <thead className="text-xs text-[var(--color-dim)]">
              <tr>
                {["node", "type", "free now", "storage", "proven by jobs", "seen", "record"].map((h) => (
                  <th key={h} scope="col" className="py-2 pr-4 font-normal">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {nodes.map((n) => (
                <tr key={n.id} className="border-t border-[var(--color-rule)] align-top">
                  <td className="py-2 pr-4">
                    <span className="font-bold">{n.name ?? "unnamed"}</span>
                    <span className="block font-mono text-xs text-[var(--color-dim)]">{n.id}</span>
                  </td>
                  <td className="py-2 pr-4 whitespace-nowrap">
                    {n.class}
                    <span className="block text-xs text-[var(--color-dim)]">
                      {n.cores ?? "?"} cores{n.ram_bytes ? `, ${Math.round(n.ram_bytes / GIB)} GB` : ""}
                    </span>
                  </td>
                  <td className="py-2 pr-4 whitespace-nowrap">
                    {n.live ? liveLines(n.live).map((l) => <span key={l} className="block">{l}</span>) : <span className="text-[var(--color-dim)]">not reporting yet{n.version ? ` (v${n.version})` : ""}</span>}
                  </td>
                  <td className="py-2 pr-4 whitespace-nowrap">
                    {n.storage ? storageLines(n.storage).map((l) => <span key={l} className="block">{l}</span>) : <span className="text-[var(--color-dim)]">none offered</span>}
                  </td>
                  <td className="py-2 pr-4 whitespace-nowrap">
                    {verifiedLines(n.verified).length ? verifiedLines(n.verified).map((l) => <span key={l} className="block">{l}</span>) : <span className="text-[var(--color-dim)]">no jobs measured yet</span>}
                  </td>
                  <td className="py-2 pr-4 whitespace-nowrap">{n.last_seen_s < 90 ? `${n.last_seen_s}s ago` : `${Math.round(n.last_seen_s / 60)}m ago`}</td>
                  <td className="py-2 whitespace-nowrap">
                    <a href={`/api/capacity?format=csv&hours=168&node=${n.id}`} aria-label={`Download the week's record of ${n.name ?? n.id} as CSV`}>
                      week, CSV
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!nodes.length && <p className="text-sm">{data.nodes.length ? "No node matches." : "The network board is not answering right now; try again shortly."}</p>}
      </section>
    </>
  );
}
