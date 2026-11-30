"use client";

import { useCallback, useEffect, useState } from "react";
import type { Quote } from "@/lib/doofbox/catalog";

type Order = {
  id: string;
  status: string;
  delivery: "hosted" | "ship";
  quote: Quote;
  price_usd: number;
  cost_usd: number;
  contact_email: string;
  ship_to: string | null;
  notes: string | null;
  paid_usd: number;
  paid_at: string | null;
  node_id: string | null;
  tracking: string | null;
  admin_note?: string | null;
  history: { at: string; status: string; note: string | null }[];
  created_at: string;
};

const card = "border border-[var(--color-rule)] bg-[var(--color-card)] rounded-lg p-4 sm:p-5 space-y-3";
const btn = "border border-[var(--color-accent)] px-3 py-1.5 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";
const quiet = "border border-[var(--color-rule)] px-3 py-1.5 text-[var(--color-dim)] hover:text-[var(--color-fg)] disabled:opacity-50";
const field = "w-full bg-transparent border border-[var(--color-rule)] px-2 py-1 text-sm";
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const when = (s: string | null) => (s ? `${s.replace("T", " ").slice(0, 16)} UTC` : "-");
const STEPS = ["awaiting_payment", "paid", "sourcing", "building", "deployed"];
const LABEL: Record<string, string> = {
  awaiting_payment: "awaiting payment",
  paid: "paid",
  sourcing: "buying parts",
  building: "building + burn-in",
  deployed: "deployed",
  shipped: "shipped",
  cancelled: "cancelled",
  refunded: "refunded",
};
const NEXT: Record<string, string[]> = {
  awaiting_payment: ["paid", "cancelled"],
  paid: ["sourcing", "refunded"],
  sourcing: ["building", "paid", "refunded"],
  building: ["deployed", "shipped", "sourcing", "refunded"],
  deployed: ["shipped", "building"],
  shipped: ["deployed"],
};

/** One Doofbox order: progress, the locked quote, pay or cancel; admin controls for admins. */
export function OrderView({ id }: { id: string }) {
  const [o, setO] = useState<Order | null | undefined>(undefined);
  const [admin, setAdmin] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [a, setA] = useState({ status: "", note: "", node_id: "", tracking: "", admin_note: "" });

  const load = useCallback(async () => {
    const r = await fetch(`/api/v1/doofbox/orders/${encodeURIComponent(id)}`, { cache: "no-store" });
    if (r.status === 401) {
      window.location.href = `/signin?next=/doofbox/orders/${encodeURIComponent(id)}`;
      return;
    }
    if (!r.ok) return setO(null);
    const d = (await r.json()) as { order: Order; admin: boolean };
    setO(d.order);
    setAdmin(d.admin);
    setA((x) => ({ ...x, node_id: d.order.node_id ?? "", tracking: d.order.tracking ?? "", admin_note: d.order.admin_note ?? "" }));
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  const act = async (action: "pay" | "cancel") => {
    setBusy(true);
    setMsg(null);
    const r = await fetch(`/api/v1/doofbox/orders/${encodeURIComponent(id)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) });
    const d = (await r.json().catch(() => ({}))) as { checkout_url?: string; error?: { message?: string } };
    setBusy(false);
    if (!r.ok) return setMsg(d.error?.message ?? "failed");
    if (d.checkout_url) window.location.href = d.checkout_url;
    else load();
  };

  const patch = async (body: Record<string, unknown>) => {
    setBusy(true);
    setMsg(null);
    const r = await fetch(`/api/v1/doofbox/orders/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const d = (await r.json().catch(() => ({}))) as { link_command?: string; error?: { message?: string } };
    setBusy(false);
    if (!r.ok) return setMsg(d.error?.message ?? "failed");
    if (d.link_command) setLink(d.link_command);
    setMsg("saved");
    load();
  };

  if (o === undefined) return <p className="text-sm text-[var(--color-dim)]">loading…</p>;
  if (o === null) return <p className="text-sm">No such order on this account.</p>;
  const q = o.quote;
  const step = STEPS.indexOf(o.status === "shipped" ? "deployed" : o.status);
  const paidNow = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("paid") === "1";

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-bold accent">your doofbox</h1>
        <p className="text-sm">{q.summary}</p>
        <p className="text-xs text-[var(--color-dim)]">
          order {o.id} · placed {when(o.created_at)} · {o.delivery === "ship" ? "shipped to you" : "hosted by c0mpute"}
        </p>
      </header>

      {paidNow && o.status === "awaiting_payment" && <p className="text-sm">Payment received by CoinPay; it shows here once it confirms on chain (usually a few minutes).</p>}

      <section className={card}>
        <h2 className="font-bold">status: {LABEL[o.status] ?? o.status}</h2>
        {step >= 0 && (
          <ol className="flex flex-wrap gap-2 text-xs">
            {STEPS.map((s, i) => (
              <li key={s} className={`border px-2 py-1 ${i <= step ? "border-[var(--color-accent)] accent" : "border-[var(--color-rule)] text-[var(--color-dim)]"}`}>
                {s === "deployed" && o.delivery === "ship" ? "shipped" : LABEL[s]}
              </li>
            ))}
          </ol>
        )}
        {o.status === "awaiting_payment" && (
          <div className="flex flex-wrap gap-2">
            <button className={btn} disabled={busy} onClick={() => act("pay")}>
              pay {usd(o.price_usd)} with CoinPay
            </button>
            <button className={quiet} disabled={busy} onClick={() => act("cancel")}>
              cancel
            </button>
          </div>
        )}
        {o.node_id && (
          <p className="text-sm">
            Node <code className="break-all">{o.node_id}</code> is linked to your account: jobs and earnings on <a href="/dashboard/nodes">your nodes dashboard</a>.
          </p>
        )}
        {o.tracking && <p className="text-sm">Tracking: {o.tracking}</p>}
        {msg && <p className="text-sm text-[var(--color-warn,#e0a040)]">{msg}</p>}
        <ul className="text-xs text-[var(--color-dim)] space-y-0.5">
          {o.history.map((h, i) => (
            <li key={i}>
              {when(h.at)} · {LABEL[h.status] ?? h.status}
              {h.note ? ` · ${h.note}` : ""}
            </li>
          ))}
        </ul>
      </section>

      <section className={card}>
        <h2 className="font-bold">the quote (locked {when(o.created_at)})</h2>
        <ul className="text-xs space-y-1">
          {q.lines.map((l) => (
            <li key={l.id} className="flex justify-between gap-3">
              <span>
                {l.qty > 1 ? `${l.qty}x ` : ""}
                {l.name}{" "}
                <a href={l.url} target="_blank" rel="noopener noreferrer nofollow" className="text-[var(--color-dim)]">
                  ({l.store})
                </a>
              </span>
              <span>{usd(l.unit_usd * l.qty + l.ship_usd)}</span>
            </li>
          ))}
        </ul>
        <p className="text-sm">
          Parts {usd(q.cost_usd)} · box ({q.markup}x) {usd(q.box_usd)}
          {q.delivery_usd ? ` · shipping ${usd(q.delivery_usd)}` : ""} · <strong className="accent">total {usd(o.price_usd)}</strong>
          {o.paid_at ? ` · paid ${usd(o.paid_usd)} ${when(o.paid_at)}` : ""}
        </p>
      </section>

      {admin && (
        <section className={card}>
          <h2 className="font-bold">admin</h2>
          <p className="text-xs text-[var(--color-dim)]">
            {o.contact_email}
            {o.ship_to ? ` · ship to: ${o.ship_to}` : ""}
            {o.notes ? ` · notes: ${o.notes}` : ""}
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="text-sm space-y-1">
              <span>move to</span>
              <select className={field} value={a.status} onChange={(e) => setA({ ...a, status: e.target.value })}>
                <option value="">(no change)</option>
                {(NEXT[o.status] ?? []).map((s) => (
                  <option key={s} value={s}>
                    {LABEL[s] ?? s}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm space-y-1">
              <span>note (shown to the buyer)</span>
              <input className={field} value={a.note} onChange={(e) => setA({ ...a, note: e.target.value })} />
            </label>
            <label className="text-sm space-y-1">
              <span>node id</span>
              <input className={field} value={a.node_id} onChange={(e) => setA({ ...a, node_id: e.target.value })} placeholder="12D3KooW…" />
            </label>
            <label className="text-sm space-y-1">
              <span>tracking</span>
              <input className={field} value={a.tracking} onChange={(e) => setA({ ...a, tracking: e.target.value })} />
            </label>
          </div>
          <label className="block text-sm space-y-1">
            <span>admin note (private)</span>
            <textarea rows={2} className={field} value={a.admin_note} onChange={(e) => setA({ ...a, admin_note: e.target.value })} />
          </label>
          <div className="flex flex-wrap gap-2">
            <button className={btn} disabled={busy} onClick={() => patch({ ...(a.status ? { status: a.status, note: a.note } : {}), node_id: a.node_id, tracking: a.tracking, admin_note: a.admin_note })}>
              save
            </button>
            <button className={quiet} disabled={busy} onClick={() => patch({ mint_link: true })}>
              mint node link token
            </button>
          </div>
          {link && (
            <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">
              {`# on the box, once (single use, 7 days); shown only now\n${link}`}
            </pre>
          )}
          <p className="text-xs text-[var(--color-dim)]">Our cost {usd(o.cost_usd)}. Each parts purchase is confirmed by a person (exact item and price) before we buy.</p>
        </section>
      )}
    </div>
  );
}
