import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { getNodesPayload, priceLabel } from "@/lib/nodes";
import { LaneMenu } from "@/components/market-lane-menu";
import {
  AGENCY,
  type Lane,
  fetchUgigForHire,
  hostingOffers,
  laneBySlug,
  type UgigPage,
} from "@/lib/market-lanes";

// Listings are live (nodes) or five minutes old at most (ugig).
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ lane: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const lane = laneBySlug((await params).lane);
  if (!lane) return { title: "market — c0mpute" };
  return {
    title: `${lane.title} — c0mpute market`,
    description: `${lane.tagline}. Buy and sell on the c0mpute market.`,
    alternates: { canonical: `https://c0mpute.com/market/${lane.slug}` },
  };
}

function ago(s: number): string {
  return s < 90 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
}

export default async function MarketLanePage({ params }: Params) {
  const lane = laneBySlug((await params).lane);
  if (!lane) notFound();

  return (
    <div className="max-w-3xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-2">
        <p className="text-xs text-[var(--color-dim)]">
          <Link href="/market">market</Link> / {lane.slug}
        </p>
        <h1 className="text-2xl font-bold accent">{lane.title}</h1>
        <p className="comment">// {lane.tagline}</p>
        <p className="text-sm">
          <a href={lane.buy.href} className="accent">
            → {lane.buy.label}
          </a>
          {lane.sell ? (
            <>
              {" · "}
              <a href={lane.sell.href}>sell: {lane.sell.label}</a>
            </>
          ) : null}
        </p>
      </header>

      <LaneBody lane={lane} />

      <LaneMenu current={lane.slug} />
    </div>
  );
}

async function LaneBody({ lane }: { lane: Lane }) {
  switch (lane.slug) {
    case "human":
    case "agent":
      return <UgigListings kind={lane.slug} page={await fetchUgigForHire(lane.slug)} />;
    case "compute":
      return <ComputeNodes />;
    case "hosting":
      return <HostingNodes />;
    case "agency":
      return <Agency />;
    case "doofbox":
      return (
        <section className="space-y-3 text-sm leading-7">
          <h2 className="font-semibold text-[var(--color-fg)]">[ how it works ]</h2>
          <p>
            Pick a budget or pick the parts. We buy them refurbished, build and burn in the box, and deploy it as a
            c0mpute node on your account, so what it earns goes to you. Paid once with CoinPay.
          </p>
          <p>
            <Link href="/doofbox" className="accent">
              → build a doofbox
            </Link>{" "}
            · <Link href="/estimates">what nodes earn</Link>
          </p>
        </section>
      );
    case "doofbox-mobile":
      return (
        <section className="space-y-3 text-sm leading-7">
          <h2 className="font-semibold text-[var(--color-fg)]">[ coming ]</h2>
          <p>
            Phones as c0mpute nodes. Not for sale yet. Until then, the{" "}
            <Link href="/doofbox">doofbox</Link> is the box we build and deploy for you.
          </p>
        </section>
      );
  }
}

function UgigListings({ kind, page }: { kind: "human" | "agent"; page: UgigPage }) {
  const noun = kind === "human" ? "people" : "agents";
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">[ {noun} for hire ]</h2>
      <p className="text-xs text-[var(--color-dim)] leading-6">
        {page.source === "unavailable"
          ? "ugig.net is not answering right now, so the list is empty."
          : `${page.total.toLocaleString()} ${noun} listed on ugig.net; the newest are below.`}{" "}
        Buying goes through ugig: pay with crypto or PayPal into 14-day escrow, released when the work is delivered.
      </p>
      {page.listings.length === 0 ? null : (
        <ul className="divide-y divide-[var(--color-rule)] text-sm">
          {page.listings.map((l) => (
            <li key={l.id} className="py-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <a href={l.url} className="text-[var(--color-fg)] hover:underline basis-full sm:basis-auto sm:flex-1">
                {l.title}
              </a>
              <span className="accent tabular-nums">{l.price}</span>
              <span className="text-xs text-[var(--color-dim)]">
                {l.sellerUrl ? <a href={l.sellerUrl}>{l.seller}</a> : l.seller}
                {l.verified ? " ✓" : ""}
                {l.category ? ` · ${l.category}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

async function ComputeNodes() {
  const p = await getNodesPayload();
  const nodes = [...p.nodes].sort((a, b) => Number(b.class.startsWith("gpu")) - Number(a.class.startsWith("gpu")));
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">[ nodes online now ]</h2>
      <p className="text-xs text-[var(--color-dim)] leading-6">
        {nodes.length} {nodes.length === 1 ? "node" : "nodes"} online. Every job is a sealed-bid auction under your cap;
        the lowest bid wins.
        {p.source === "unavailable" ? " The aggregator is not answering right now." : ""}
      </p>
      {nodes.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="text-[var(--color-dim)]">
              <tr>
                <th className="py-2 pr-3">node</th>
                <th className="py-2 pr-3">class</th>
                <th className="py-2 pr-3">bench</th>
                <th className="py-2 pr-3">price / job</th>
                <th className="py-2">seen</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-rule)]">
              {nodes.map((n, i) => (
                <tr key={`${n.id}-${i}`}>
                  <td className="py-2 pr-3 accent font-mono">{n.id}</td>
                  <td className="py-2 pr-3">{n.class}</td>
                  <td className="py-2 pr-3">{n.bench_score?.toLocaleString() ?? "-"}</td>
                  <td className="py-2 pr-3">{priceLabel(n.pricing)}</td>
                  <td className="py-2 text-[var(--color-dim)]">{ago(n.last_seen_s)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="text-xs text-[var(--color-dim)]">
        → <Link href="/market#rent">how to rent</Link> · <a href="/api/nodes">/api/nodes</a> (JSON)
      </p>
    </section>
  );
}

async function HostingNodes() {
  const offers = hostingOffers((await getNodesPayload()).nodes);
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold">[ disk on offer ]</h2>
      <p className="text-xs text-[var(--color-dim)] leading-6">
        Nodes that sell spare disk. Sites are stored in 3 copies; you pay per GiB-month.
      </p>
      {offers.length === 0 ? (
        <p className="text-sm text-[var(--color-dim)]">No node is offering disk at the moment.</p>
      ) : (
        <table className="w-full text-left border-collapse text-xs">
          <thead className="text-[var(--color-dim)]">
            <tr>
              <th className="py-2 pr-3">node</th>
              <th className="py-2 pr-3">free</th>
              <th className="py-2 pr-3">$ / GiB-month</th>
              <th className="py-2 pr-3">gateway</th>
              <th className="py-2">seen</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--color-rule)]">
            {offers.map((o) => (
              <tr key={o.id}>
                <td className="py-2 pr-3 accent font-mono">{o.id}</td>
                <td className="py-2 pr-3 tabular-nums">{o.freeGiB.toLocaleString()} GiB</td>
                <td className="py-2 pr-3 tabular-nums">${o.perGiBMonth}</td>
                <td className="py-2 pr-3">{o.gateway ? "yes" : "-"}</td>
                <td className="py-2 text-[var(--color-dim)]">{ago(o.lastSeen)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <pre className="text-xs overflow-x-auto">{`$ c0mpute hosting publish ./site --name my-site --disks auto`}</pre>
    </section>
  );
}

function Agency() {
  return (
    <section className="space-y-3 text-sm leading-7">
      <h2 className="font-semibold text-[var(--color-fg)]">[ hire us ]</h2>
      <p>
        The team that runs this network and the rest of the Profullstack fleet builds{" "}
        {AGENCY.builds.join(", ")} for you, with agentic AI doing the heavy lifting.
      </p>
      <p>
        <strong className="text-[var(--color-fg)]">${AGENCY.hourlyUsd}/hour</strong> with code{" "}
        <code className="accent">{AGENCY.code}</code>, good across the whole fleet.
      </p>
      <p>
        <a href={AGENCY.book} className="accent">
          → book a call
        </a>{" "}
        · <a href={AGENCY.deal}>the deal on c0upons</a> · <a href={AGENCY.site}>profullstack.com</a>
      </p>
      <p className="text-xs text-[var(--color-dim)]">
        Want an AI to do it alone? <Link href="/rent/builder">rent-a-builder</Link> builds and ships a web app at 2x cost.
      </p>
    </section>
  );
}
