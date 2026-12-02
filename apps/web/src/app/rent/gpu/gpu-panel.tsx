"use client";

import { useCallback, useEffect, useState } from "react";

type Offer = {
  id: string;
  provider: string;
  provider_label: string;
  gpu_name: string;
  num_gpus: number;
  gpu_ram_gb: number | null;
  cpu_cores: number | null;
  cpu_ram_gb: number | null;
  disk_gb: number;
  location: string | null;
  reliability: number | null;
  price_usd_per_hour: number;
  rentable: boolean;
};
type Image = { id: string; label: string; default: boolean };
type Rental = {
  id: string;
  status: string;
  provider: string;
  gpu_name: string;
  num_gpus: number;
  price_usd_per_hour: number;
  max_hours: number | null;
  hours_paid: number;
  charged_usd: number;
  paid_until: string | null;
  connect: string | null;
  error: string | null;
  created_at: string;
};
type ApiError = { message?: string; code?: string; top_up_url?: string };

const card = "border border-[var(--color-rule)] bg-[var(--color-card)] rounded-lg p-4 sm:p-5 space-y-3";
const btn = "border border-[var(--color-accent)] px-3 py-1.5 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";
const quiet = "border border-[var(--color-rule)] px-3 py-1.5 text-[var(--color-dim)] hover:text-[var(--color-fg)] disabled:opacity-50";
const input = "bg-transparent border border-[var(--color-rule)] px-2 py-1";
const LIVE = ["creating", "running", "stopping"];

/** Browse cloud GPU offers, rent one by the hour, manage this account's GPU rentals. */
export function GpuPanel({ next, initialOffer }: { next: string; initialOffer?: string }) {
  const [offers, setOffers] = useState<Offer[] | null>(null);
  const [images, setImages] = useState<Image[]>([]);
  const [gpu, setGpu] = useState("");
  const [maxPrice, setMaxPrice] = useState("");
  const [pick, setPick] = useState<string>(initialOffer ?? "");
  const [rentals, setRentals] = useState<Rental[] | null | undefined>(undefined);
  const [key, setKey] = useState("");
  const [hours, setHours] = useState("");
  const [image, setImage] = useState("pytorch");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);

  const loadOffers = useCallback(async () => {
    const q = new URLSearchParams({ limit: "40" });
    if (gpu.trim()) q.set("gpu", gpu.trim());
    if (Number(maxPrice) > 0) q.set("max_usd_per_hour", maxPrice);
    const r = await fetch(`/api/v1/gpus/offers?${q}`, { cache: "no-store" });
    if (!r.ok) return setOffers([]);
    const j = (await r.json()) as { offers: Offer[]; images: Image[] };
    setOffers(j.offers);
    setImages(j.images);
  }, [gpu, maxPrice]);
  const loadRentals = useCallback(async () => {
    const r = await fetch("/api/v1/gpus/rentals", { cache: "no-store" });
    if (r.status === 401) return setRentals(null);
    if (r.ok) setRentals(((await r.json()) as { data: Rental[] }).data);
  }, []);
  useEffect(() => {
    loadOffers();
  }, [loadOffers]);
  useEffect(() => {
    loadRentals();
  }, [loadRentals]);
  const waiting = rentals?.some((r) => r.status === "creating" || r.status === "stopping");
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(loadRentals, 5000);
    return () => clearInterval(t);
  }, [waiting, loadRentals]);

  async function send(url: string, body: unknown) {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) setErr((j as { error?: ApiError }).error ?? { message: `HTTP ${r.status}` });
      await Promise.all([loadRentals(), loadOffers()]);
    } finally {
      setBusy(false);
    }
  }

  const chosen = offers?.find((o) => o.id === pick) ?? null;
  return (
    <div className="space-y-6">
      <section className={card}>
        <h2 className="font-bold">GPUs you can rent now</h2>
        <form
          className="flex flex-wrap gap-2 text-sm items-end"
          onSubmit={(e) => {
            e.preventDefault();
            loadOffers();
          }}
        >
          <label>
            GPU <input className={`${input} w-36`} placeholder="RTX 4090" value={gpu} onChange={(e) => setGpu(e.target.value)} />
          </label>
          <label>
            max $/h <input className={`${input} w-20`} inputMode="decimal" value={maxPrice} onChange={(e) => setMaxPrice(e.target.value)} />
          </label>
          <button className={quiet} type="submit">
            search
          </button>
        </form>
        {offers === null ? (
          <p className="text-sm">loading offers…</p>
        ) : offers.length === 0 ? (
          <p className="text-sm">Nothing matches right now. Widen the search, or check back in a few minutes.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs sm:text-sm">
              <thead className="text-left text-[var(--color-dim)]">
                <tr>
                  <th className="py-1 pr-2" />
                  <th className="py-1 pr-2">GPU</th>
                  <th className="py-1 pr-2">VRAM</th>
                  <th className="py-1 pr-2">CPU / RAM</th>
                  <th className="py-1 pr-2">where</th>
                  <th className="py-1 pr-2">from</th>
                  <th className="py-1 pr-2 text-right">$/hour</th>
                </tr>
              </thead>
              <tbody>
                {offers.map((o) => (
                  <tr key={o.id} className={`border-t border-[var(--color-rule)] ${o.rentable ? "" : "opacity-50"}`}>
                    <td className="py-1 pr-2">
                      <input type="radio" name="offer" aria-label={`pick ${o.gpu_name}`} disabled={!o.rentable} checked={pick === o.id} onChange={() => setPick(o.id)} />
                    </td>
                    <td className="py-1 pr-2">
                      {o.num_gpus > 1 ? `${o.num_gpus}x ` : ""}
                      {o.gpu_name}
                    </td>
                    <td className="py-1 pr-2">{o.gpu_ram_gb ? `${o.gpu_ram_gb} GB` : "?"}</td>
                    <td className="py-1 pr-2">
                      {o.cpu_cores ?? "?"} vCPU{o.cpu_ram_gb ? ` / ${o.cpu_ram_gb} GB` : ""}
                    </td>
                    <td className="py-1 pr-2">{o.location ?? "?"}</td>
                    <td className="py-1 pr-2">
                      {o.provider_label}
                      {o.rentable ? "" : " (soon)"}
                    </td>
                    <td className="py-1 pr-2 text-right accent">${o.price_usd_per_hour.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {rentals === null ? (
        <section className={card}>
          <h2 className="font-bold">Sign in to rent</h2>
          <p className="text-sm">GPU rentals are paid by the hour from your c0mpute balance, which you top up with CoinPay.</p>
          <p>
            <a className={btn} href={`/api/auth/coinpay/login?next=${encodeURIComponent(next)}`}>
              sign in with CoinPay
            </a>
          </p>
        </section>
      ) : (
        <section className={card} id="rent">
          <h2 className="font-bold">Rent {chosen ? `${chosen.num_gpus > 1 ? `${chosen.num_gpus}x ` : ""}${chosen.gpu_name} at $${chosen.price_usd_per_hour.toFixed(2)}/hour` : "the GPU you picked"}</h2>
          <label className="block text-sm">
            your SSH public key
            <textarea className={`${input} w-full mt-1 font-mono text-xs`} rows={2} placeholder="ssh-ed25519 AAAA... you@laptop" value={key} onChange={(e) => setKey(e.target.value)} />
          </label>
          <div className="flex flex-wrap gap-4 text-sm">
            <label>
              image{" "}
              <select className={input} value={image} onChange={(e) => setImage(e.target.value)}>
                {images.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              stop after <input className={`${input} w-20`} inputMode="numeric" placeholder="∞" value={hours} onChange={(e) => setHours(e.target.value.replace(/\D/g, ""))} /> hours
            </label>
          </div>
          <p className="text-xs text-[var(--color-dim)]">
            Nothing is charged while it boots, or if it never comes up. Each hour is charged from your balance as it starts; with no hour limit it renews while your balance pays. Stopping deletes the box and everything on it; the current hour is not refunded.
          </p>
          <button className={btn} disabled={busy || !chosen || !key.trim()} onClick={() => send("/api/v1/gpus/rentals", { offer_id: pick, ssh_key: key.trim(), image, ...(hours ? { hours: Number(hours) } : {}) })}>
            {busy ? "renting…" : "rent it"}
          </button>
          {err && (
            <p className="text-sm text-[var(--color-warn,#e66)]">
              {err.message}
              {err.top_up_url && (
                <>
                  {" "}
                  <a href={err.top_up_url}>add funds</a>
                </>
              )}
            </p>
          )}
        </section>
      )}

      {rentals && rentals.length > 0 && (
        <section className={card}>
          <h2 className="font-bold">Your GPU rentals</h2>
          <ul className="space-y-3 text-sm">
            {rentals.map((r) => (
              <li key={r.id} className="border-t border-[var(--color-rule)] pt-2 space-y-1">
                <div className="flex flex-wrap gap-x-3 items-baseline">
                  <strong>
                    {r.num_gpus > 1 ? `${r.num_gpus}x ` : ""}
                    {r.gpu_name}
                  </strong>
                  <span className={r.status === "running" ? "accent" : "text-[var(--color-dim)]"}>{r.status === "creating" ? "booting…" : r.status}</span>
                  <span className="text-[var(--color-dim)]">
                    ${r.price_usd_per_hour.toFixed(2)}/h · {r.hours_paid} h paid (${r.charged_usd.toFixed(2)}){r.max_hours ? ` of ${r.max_hours}` : ""}
                  </span>
                  {LIVE.includes(r.status) && r.status !== "stopping" && (
                    <button className={quiet} disabled={busy} onClick={() => send(`/api/v1/gpus/rentals/${r.id}/stop`, {})}>
                      stop
                    </button>
                  )}
                </div>
                {r.connect && <pre className="text-xs overflow-x-auto p-2 border border-[var(--color-rule)]">{r.connect}</pre>}
                {r.status === "running" && r.paid_until && <p className="text-xs text-[var(--color-dim)]">paid until {new Date(r.paid_until).toLocaleString()}</p>}
                {r.error && <p className="text-xs text-[var(--color-dim)]">{r.error}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
