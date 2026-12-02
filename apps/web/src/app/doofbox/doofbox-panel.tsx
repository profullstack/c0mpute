"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { catalog as catalogFn, Quote } from "@/lib/doofbox/catalog";

type Catalog = ReturnType<typeof catalogFn>;
type Cfg = { base: string; gpu: string; gpu_qty: number; ram: string; ram_qty: number; nvme: string; nvme_qty: number; hdd: string; hdd_qty: number; delivery: "hosted" | "ship" };
type Suggest = { best: Quote | null; cheaper: Quote | null; bigger: Quote | null };
type Order = { id: string; status: string; price_usd: number; quote: Quote; created_at: string; node_id: string | null };
type ApiError = { message?: string; code?: string; sign_in_url?: string };

const card = "border border-[var(--color-rule)] bg-[var(--color-card)] rounded-lg p-4 sm:p-5 space-y-3";
const btn = "border border-[var(--color-accent)] px-3 py-1.5 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";
const quiet = "border border-[var(--color-rule)] px-3 py-1.5 text-[var(--color-dim)] hover:text-[var(--color-fg)] disabled:opacity-50";
const field = "w-full bg-transparent border border-[var(--color-rule)] px-2 py-1 text-sm";
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const STATUS: Record<string, string> = {
  awaiting_payment: "awaiting payment",
  paid: "paid, buying parts soon",
  sourcing: "buying parts",
  building: "building + burn-in",
  deployed: "deployed, earning",
  shipped: "shipped",
  cancelled: "cancelled",
  refunded: "refunded",
};

const toBody = (c: Cfg) => ({
  base: c.base,
  gpu: c.gpu || undefined,
  gpu_qty: c.gpu ? c.gpu_qty : undefined,
  ram: c.ram || undefined,
  ram_qty: c.ram ? c.ram_qty : undefined,
  storage: [...(c.nvme ? [{ id: c.nvme, qty: c.nvme_qty }] : []), ...(c.hdd ? [{ id: c.hdd, qty: c.hdd_qty }] : [])],
  delivery: c.delivery,
});

const fromQuote = (q: Quote): Cfg => {
  const st = q.config.storage;
  const nv = st.find((s) => s.id.startsWith("nvme"));
  const hd = st.find((s) => s.id.startsWith("hdd"));
  return {
    base: q.config.base,
    gpu: q.config.gpu ?? "",
    gpu_qty: q.config.gpu_qty || 1,
    ram: q.config.ram ?? "",
    ram_qty: q.config.ram_qty || 1,
    nvme: nv?.id ?? "",
    nvme_qty: nv?.qty ?? 1,
    hdd: hd?.id ?? "",
    hdd_qty: hd?.qty ?? 1,
    delivery: q.config.delivery,
  };
};

async function post<T>(url: string, body: unknown): Promise<{ ok: boolean; status: number; data: T & { error?: ApiError } }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { ok: r.ok, status: r.status, data: (await r.json().catch(() => ({}))) as T & { error?: ApiError } };
}

/** Pick a budget or the parts, see the 2x quote with every store link, order and pay with CoinPay. */
export function DoofboxPanel({ catalog }: { catalog: Catalog }) {
  const [mode, setMode] = useState<"budget" | "parts">("budget");
  const [budget, setBudget] = useState(2500);
  const [goal, setGoal] = useState<"inference" | "storage" | "balanced">("inference");
  const [suggest, setSuggest] = useState<Suggest | null>(null);
  const [cfg, setCfg] = useState<Cfg>({ base: "thinkstation-p520", gpu: "rtx-3060-12gb", gpu_qty: 1, ram: "", ram_qty: 1, nvme: "nvme-1tb", nvme_qty: 1, hdd: "", hdd_qty: 1, delivery: "hosted" });
  const [q, setQ] = useState<Quote | null>(null);
  const [qErr, setQErr] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [shipTo, setShipTo] = useState("");
  const [notes, setNotes] = useState("");
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  const [orders, setOrders] = useState<Order[] | null | undefined>(undefined);

  const base = useMemo(() => catalog.bases.find((b) => b.id === cfg.base), [catalog, cfg.base]);
  const gpus = useMemo(() => catalog.gpus.filter((g) => base?.gpu_fit !== "lowprofile" || g.slot === "lowprofile"), [catalog, base]);
  const rams = useMemo(() => catalog.ram.filter((r) => r.ram_type === base?.ram_type), [catalog, base]);

  const loadOrders = useCallback(async () => {
    const r = await fetch("/api/v1/doofbox/orders", { cache: "no-store" });
    if (r.status === 401) return setOrders(null);
    if (r.ok) setOrders(((await r.json()) as { data: Order[] }).data);
  }, []);
  useEffect(() => {
    loadOrders();
  }, [loadOrders]);

  // Budget mode: ask for the best build at this budget.
  useEffect(() => {
    if (mode !== "budget") return;
    const t = setTimeout(async () => {
      const r = await post<Suggest>("/api/v1/doofbox/quote", { budget_usd: budget, goal, delivery: cfg.delivery });
      if (r.ok) {
        setSuggest(r.data);
        if (r.data.best) {
          setQ(r.data.best);
          setQErr(null);
        }
      } else {
        setSuggest({ best: null, cheaper: null, bigger: (r.data as unknown as { error?: { bigger?: Quote } }).error?.bigger ?? null });
        setQ(null);
        setQErr(r.data.error?.message ?? "nothing fits");
      }
    }, 250);
    return () => clearTimeout(t);
  }, [mode, budget, goal, cfg.delivery]);

  // Parts mode: price the config as it changes.
  useEffect(() => {
    if (mode !== "parts") return;
    const t = setTimeout(async () => {
      const r = await post<{ quote: Quote }>("/api/v1/doofbox/quote", toBody(cfg));
      setQ(r.ok ? r.data.quote : null);
      setQErr(r.ok ? null : (r.data.error?.message ?? "cannot be built"));
    }, 200);
    return () => clearTimeout(t);
  }, [mode, cfg]);

  const use = (x: Quote) => {
    setCfg(fromQuote(x));
    setMode("parts");
  };

  const order = async () => {
    if (!q) return;
    setBusy(true);
    setErr(null);
    const r = await post<{ order: Order; checkout_url: string | null }>("/api/v1/doofbox/orders", {
      ...toBody(fromQuote(q)),
      contact_email: email,
      ship_to: q.config.delivery === "ship" ? shipTo : undefined,
      notes: notes || undefined,
    });
    setBusy(false);
    if (r.status === 401) return setErr({ message: "sign in with CoinPay to order: the box is linked to your account", sign_in_url: "/signin?next=/doofbox" });
    if (!r.ok) return setErr(r.data.error ?? { message: "could not place the order" });
    if (r.data.checkout_url) window.location.href = r.data.checkout_url;
    else window.location.href = `/doofbox/orders/${r.data.order.id}`;
  };

  const set = (p: Partial<Cfg>) => setCfg((c) => ({ ...c, ...p }));

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="space-y-4">
        <div className="flex gap-2 text-sm" role="tablist">
          <button role="tab" aria-selected={mode === "budget"} className={mode === "budget" ? btn : quiet} onClick={() => setMode("budget")}>
            set a budget
          </button>
          <button role="tab" aria-selected={mode === "parts"} className={mode === "parts" ? btn : quiet} onClick={() => setMode("parts")}>
            pick the parts
          </button>
        </div>

        {mode === "budget" ? (
          <section className={card}>
            <label className="block text-sm space-y-1">
              <span>
                What do you want to spend? <strong className="accent">{usd(budget)}</strong>
              </span>
              <input type="range" min={700} max={12000} step={100} value={budget} onChange={(e) => setBudget(Number(e.target.value))} className="w-full" />
              <input type="number" min={100} max={catalog.max_order_usd} step={50} value={budget} onChange={(e) => setBudget(Math.max(100, Number(e.target.value) || 0))} className={field} aria-label="budget in USD" />
            </label>
            <fieldset className="text-sm space-y-1">
              <legend>What is it for?</legend>
              {(
                [
                  ["inference", "AI inference: as much GPU as the money buys"],
                  ["storage", "storage + hosting: as many terabytes as possible"],
                  ["balanced", "a bit of both"],
                ] as const
              ).map(([g, label]) => (
                <label key={g} className="flex items-center gap-2">
                  <input type="radio" name="goal" checked={goal === g} onChange={() => setGoal(g)} /> {label}
                </label>
              ))}
            </fieldset>
            <Delivery value={cfg.delivery} onChange={(d) => set({ delivery: d })} ship={catalog.ship_to_you_usd} />
            {suggest && (
              <div className="space-y-2 text-sm">
                {(
                  [
                    ["best fit", suggest.best],
                    ["cheaper", suggest.cheaper],
                    ["one step up", suggest.bigger],
                  ] as const
                ).map(([label, x]) =>
                  x ? (
                    <div key={label} className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-rule)] pt-2">
                      <span>
                        <span className="text-xs uppercase tracking-widest text-[var(--color-dim)]">{label}</span>
                        <br />
                        {x.summary} <strong className="accent">{usd(x.total_usd)}</strong>
                      </span>
                      <button className={quiet} onClick={() => use(x)}>
                        customize
                      </button>
                    </div>
                  ) : null,
                )}
              </div>
            )}
          </section>
        ) : (
          <section className={card}>
            <Pick label="Base machine" value={cfg.base} onChange={(v) => set({ base: v, ram: "" })} options={catalog.bases.map((b) => [b.id, `${b.name}: ${b.cpu}, ${b.ram_gb} GB, ${usd(b.cost_usd)}`])} />
            {base && <p className="text-xs text-[var(--color-dim)] leading-5">{base.note}</p>}
            <div className="grid grid-cols-[1fr_5rem] gap-2">
              <Pick label="GPU" value={cfg.gpu} onChange={(v) => set({ gpu: v })} options={[["", "no GPU"], ...gpus.map((g) => [g.id, `${g.name}, ${usd(g.cost_usd)}`] as [string, string])]} />
              <Qty label="qty" value={cfg.gpu_qty} max={base?.max_gpus ?? 1} onChange={(n) => set({ gpu_qty: n })} disabled={!cfg.gpu} />
            </div>
            <div className="grid grid-cols-[1fr_5rem] gap-2">
              <Pick label="Extra memory" value={cfg.ram} onChange={(v) => set({ ram: v })} options={[["", `none (${base?.ram_gb ?? 0} GB included)`], ...rams.map((r) => [r.id, `${r.name}, ${usd(r.cost_usd)}`] as [string, string])]} />
              <Qty label="qty" value={cfg.ram_qty} max={4} onChange={(n) => set({ ram_qty: n })} disabled={!cfg.ram} />
            </div>
            <div className="grid grid-cols-[1fr_5rem] gap-2">
              <Pick label="SSD" value={cfg.nvme} onChange={(v) => set({ nvme: v })} options={[["", "none (256 GB boot SSD in the build kit)"], ...catalog.storage.filter((d) => d.media === "nvme").map((d) => [d.id, `${d.name}, ${usd(d.cost_usd)}`] as [string, string])]} />
              <Qty label="qty" value={cfg.nvme_qty} max={2} onChange={(n) => set({ nvme_qty: n })} disabled={!cfg.nvme} />
            </div>
            <div className="grid grid-cols-[1fr_5rem] gap-2">
              <Pick label="Hard drives" value={cfg.hdd} onChange={(v) => set({ hdd: v })} options={[["", "none"], ...catalog.storage.filter((d) => d.media === "hdd").map((d) => [d.id, `${d.name}, ${usd(d.cost_usd)}`] as [string, string])]} />
              <Qty label="qty" value={cfg.hdd_qty} max={base?.drive_bays ?? 1} onChange={(n) => set({ hdd_qty: n })} disabled={!cfg.hdd} />
            </div>
            <Delivery value={cfg.delivery} onChange={(d) => set({ delivery: d })} ship={catalog.ship_to_you_usd} />
          </section>
        )}
      </div>

      <div className="space-y-4">
        <section className={card} aria-live="polite">
          <h2 className="font-bold">your quote</h2>
          {qErr && <p className="text-sm text-[var(--color-warn,#e0a040)]">{qErr}</p>}
          {q && (
            <>
              <p className="text-sm">{q.summary}</p>
              <ul className="text-xs space-y-1">
                {q.lines.map((l) => (
                  <li key={l.id} className="flex justify-between gap-3">
                    <span className="min-w-0">
                      {l.qty > 1 ? `${l.qty}x ` : ""}
                      {l.name}{" "}
                      <a href={l.url} target="_blank" rel="noopener noreferrer nofollow" className="text-[var(--color-dim)]">
                        ({catalog.stores[l.store]})
                      </a>
                    </span>
                    <span className="shrink-0">{usd(l.unit_usd * l.qty + l.ship_usd)}</span>
                  </li>
                ))}
                <li className="flex justify-between gap-3 text-[var(--color-dim)]">
                  <span>build kit (256 GB boot SSD, paste, cables, adapters)</span>
                  <span>{usd(catalog.build_kit_usd)}</span>
                </li>
              </ul>
              <dl className="text-sm grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 border-t border-[var(--color-rule)] pt-2">
                <dt>parts cost</dt>
                <dd>{usd(q.cost_usd)}</dd>
                <dt>box ({q.markup}x parts: sourcing, build, burn-in, deploy)</dt>
                <dd>{usd(q.box_usd)}</dd>
                {q.delivery_usd > 0 && (
                  <>
                    <dt>shipping to you (at cost)</dt>
                    <dd>{usd(q.delivery_usd)}</dd>
                  </>
                )}
                <dt className="font-bold">total, paid once</dt>
                <dd className="font-bold accent">{usd(q.total_usd)}</dd>
              </dl>
              <p className="text-xs text-[var(--color-dim)] leading-5">
                {q.specs.gpus ? `${q.specs.vram_gb} GB VRAM, ` : ""}
                {q.specs.ram_gb} GB RAM{q.specs.storage_tb ? `, ${q.specs.storage_tb} TB storage` : ""}. Draws about {q.specs.idle_w} W idle, {q.specs.load_w} W flat out.
                {q.power_usd_month !== null ? ` Hosted, a month flat out uses about ${usd(q.power_usd_month)} of electricity, paid at cost from what it earns.` : " Shipped: you pay your own electricity."} You keep{" "}
                {Math.round(q.owner_share * 100)}% of what it earns.
              </p>
            </>
          )}
        </section>

        {q && (
          <section className={card}>
            <h2 className="font-bold">order it</h2>
            <label className="block text-sm space-y-1">
              <span>Email for build updates and the receipt</span>
              <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className={field} />
            </label>
            {q.config.delivery === "ship" && (
              <label className="block text-sm space-y-1">
                <span>Ship to (continental US)</span>
                <textarea rows={3} autoComplete="street-address" value={shipTo} onChange={(e) => setShipTo(e.target.value)} className={field} />
              </label>
            )}
            <label className="block text-sm space-y-1">
              <span>Anything we should know (optional)</span>
              <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} className={field} />
            </label>
            <label className="flex items-start gap-2 text-xs leading-5">
              <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} className="mt-1" />
              <span>
                I understand the box is priced at {q.markup}x parts, earnings depend on network demand and are not promised, and if parts cost more than{" "}
                {Math.round(catalog.price_slack * 100)}% over this quote you ask me before buying.
              </span>
            </label>
            {err && (
              <p className="text-sm text-[var(--color-warn,#e0a040)]">
                {err.message} {err.sign_in_url && <a href={err.sign_in_url}>sign in</a>}
              </p>
            )}
            <button className={btn} disabled={busy || !agree || !email} onClick={order}>
              {busy ? "opening checkout…" : `order and pay ${usd(q.total_usd)} with CoinPay`}
            </button>
          </section>
        )}

        {orders && orders.length > 0 && (
          <section className={card}>
            <h2 className="font-bold">your doofboxes</h2>
            <ul className="text-sm space-y-2">
              {orders.map((o) => (
                <li key={o.id} className="flex flex-wrap justify-between gap-2">
                  <a href={`/doofbox/orders/${o.id}`}>{o.quote?.summary ?? o.id}</a>
                  <span className="text-[var(--color-dim)]">
                    {STATUS[o.status] ?? o.status} · {usd(o.price_usd)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}

function Pick({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <label className="block text-sm space-y-1 min-w-0">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={field}>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </label>
  );
}

function Qty({ label, value, max, onChange, disabled }: { label: string; value: number; max: number; onChange: (n: number) => void; disabled?: boolean }) {
  return (
    <label className="block text-sm space-y-1">
      <span>{label}</span>
      <input type="number" min={1} max={Math.max(1, max)} value={value} disabled={disabled} onChange={(e) => onChange(Math.min(Math.max(1, Number(e.target.value) || 1), Math.max(1, max)))} className={field} />
    </label>
  );
}

function Delivery({ value, onChange, ship }: { value: "hosted" | "ship"; onChange: (d: "hosted" | "ship") => void; ship: number }) {
  return (
    <fieldset className="text-sm space-y-1">
      <legend>Where it runs</legend>
      <label className="flex items-center gap-2">
        <input type="radio" name="delivery" checked={value === "hosted"} onChange={() => onChange("hosted")} /> hosted by us (power at cost, out of earnings)
      </label>
      <label className="flex items-center gap-2">
        <input type="radio" name="delivery" checked={value === "ship"} onChange={() => onChange("ship")} /> shipped to you (${ship}, node already linked)
      </label>
    </fieldset>
  );
}
