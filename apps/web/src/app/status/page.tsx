import Link from "next/link";
import DashboardShell from "@/components/dashboard-shell";
import OverviewGrid from "@/components/overview-grid";
import type { OverviewCard } from "@/components/overview-grid";
import ResourceTable from "@/components/resource-table";
import LiveBadge from "@/components/live-badge";
import { getStatusPayload } from "@/lib/status";
import type { StatusPayload } from "@/lib/status";
import { getNetworkEarnings } from "@/lib/earnings/network-server";
import { moneyFlow, type MoneyFlow, type NetworkEarnings, type WindowKey } from "@/lib/earnings/network";
import { BookCallout } from "@/components/book-callout";

export const metadata = { title: "status — c0mpute" };
// Always render fresh against the aggregator. A live status surface must not
// serve a stale build-time snapshot — with ISR (`revalidate`) the page could
// be frozen as the "aggregator not deployed" stub even after the aggregator is
// up. The aggregator read is a cheap loopback call that serves in-memory data.
export const dynamic = "force-dynamic";

export default async function StatusPage() {
  const [status, earnings]: [StatusPayload, NetworkEarnings | null] = await Promise.all([
    getStatusPayload(),
    getNetworkEarnings().catch(() => null),
  ]);
  const { network } = status;

  // ── earnings: c0mpute jobs + Infernet inference, never double counted ──
  const usd = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : n >= 0.01 || n === 0 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);
  const windowLabel: Record<WindowKey, string> = { "24h": "last 24h", "7d": "last 7 days", "30d": "last 30 days", all: "all time" };
  // Money that moved, from the ledger. An agreed auction price is shown apart,
  // as unsettled, until its buyer is charged.
  const flow = (k: WindowKey) => moneyFlow(earnings, k);
  const all = flow("all");
  const allInf = earnings?.infernet?.all;
  const windows = (f: (m: MoneyFlow) => number) =>
    (["30d", "7d", "24h"] as WindowKey[]).map((k) => `${usd(f(flow(k)!))} ${k === "24h" ? "in 24h" : `in ${k.slice(0, -1)} days`}`).join(" · ");
  const earningCards: OverviewCard[] = all
    ? [
        { label: "Total in", value: usd(all.in_usd), note: `charged to buyers, all time · ${windows((m) => m.in_usd)}` },
        { label: "Earned by nodes", value: usd(all.earned_usd), note: `credited to ${allInf?.earning_nodes ?? 0} nodes, all time · ${windows((m) => m.earned_usd)}` },
        { label: "Total out", value: all.out_usd == null ? "—" : usd(all.out_usd), note: "paid out to operators' wallets, all time" },
        { label: "Fees", value: usd(all.fees_usd), note: `in minus earned · ${usd(allInf?.commissions_usd ?? 0)} of it went to ${allInf?.earning_referrers ?? 0} referrers` },
        {
          label: "Agreed, not settled",
          value: usd(all.unsettled_usd),
          note: `${all.unsettled_jobs.toLocaleString()} jobs · outside buyers who could not be charged · nodes now skip such buyers`,
        },
        { label: "House traffic", value: usd(all.house_usd), note: `${all.house_jobs.toLocaleString()} jobs our own crawler and site bought · free on purpose, not money` },
        { label: "Own-node trades", value: usd(all.own_usd), note: `${all.own_jobs.toLocaleString()} jobs an account bought from its own nodes · same money out and back in, not counted as earned` },
      ]
    : [];
  const earningRows = (["24h", "7d", "30d", "all"] as WindowKey[]).map((k) => {
    const m = flow(k);
    return {
      id: k,
      window: windowLabel[k],
      in: m ? `${usd(m.in_usd)} · ${m.jobs.toLocaleString()} jobs` : "—",
      earned: m ? usd(m.earned_usd) : "—",
      fees: m ? usd(m.fees_usd) : "—",
      unsettled: m ? `${usd(m.unsettled_usd)} · ${m.unsettled_jobs.toLocaleString()} jobs` : "—",
      median: earnings?.infernet ? usd(earnings.infernet[k].median_node_usd) : "—",
    };
  });

  const overviewCards: OverviewCard[] = [
    {
      label: "Workers online",
      value: network.workers_online,
      note: `${Object.values(network.workers_with_role).reduce((a: number, b: number) => a + b, 0)} roles assigned`,
    },
    {
      label: "Jobs in flight",
      value: network.jobs_in_flight,
      note: "active now",
    },
    {
      label: "Jobs completed (24h)",
      value: network.jobs_completed_24h.toLocaleString(),
      note: "rolling 24h",
    },
    {
      label: "Avg job latency",
      value:
        network.avg_job_latency_seconds === null
          ? "\u2014"
          : `${network.avg_job_latency_seconds.toFixed(1)}s`,
      note: "per workload",
    },
    {
      label: "Bench capacity",
      value:
        network.bench && network.bench.workers_benchmarked > 0
          ? network.bench.total_score.toLocaleString()
          : "\u2014",
      note: network.bench
        ? `${network.bench.workers_benchmarked} benchmarked \u00b7 median ${network.bench.median_score ?? "\u2014"}`
        : "run `c0mpute bench` on a worker",
    },
  ];

  const roleRows = Object.entries(network.workers_with_role)
    .sort(([, a], [, b]) => b - a)
    .map(([role, count]) => {
      const total = Object.values(network.workers_with_role).reduce(
        (a, b) => a + b,
        0,
      );
      const share =
        total > 0 ? `${((count / total) * 100).toFixed(0)}%` : "\u2014";
      return { id: role, role, count, share };
    });

  const tagRows = Object.entries(network.workers_with_tag)
    .sort(([, a], [, b]) => b - a)
    .map(([tag, count]) => {
      const label = tag.replace(/^c0mpute:/, "");
      return { id: tag, tag: label, count };
    });

  const workloadRows = Object.entries(network.workload_types)
    .sort(([, a], [, b]) => b.jobs_in_flight - a.jobs_in_flight)
    .map(([type, stats]) => ({
      id: type,
      type,
      in_flight: stats.jobs_in_flight,
      completed_24h: stats.jobs_completed_24h.toLocaleString(),
      latency:
        stats.avg_latency_seconds === null
          ? "\u2014"
          : `${stats.avg_latency_seconds.toFixed(1)}s`,
    }));

  const pct = (r: number | null | undefined) =>
    r === null || r === undefined ? "\u2014" : `${Math.round(r * 100)}%`;
  const canaryRows = Object.entries(network.auction_canary ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([type, c]) => ({
      id: type,
      type,
      probes: c.auctions,
      bid_rate: pct(c.success_rate),
      capable_rate:
        c.with_capable && c.with_capable > 0
          ? `${pct(c.capable_success_rate)} of ${c.with_capable}`
          : "no capable node",
      last: c.last_bids === null ? "\u2014" : `${c.last_bids} bids`,
    }));

  return (
    <DashboardShell>
      {/* An aggregator is an optional hosted service, and saying so is not a
          disclaimer — it is the architecture. A buyer who doubts this view
          queries the network directly. See DIP-0024. */}
      <p className="text-xs text-[var(--color-dim)] leading-6">
        An observed view of the network, not canonical state. This page reads
        from an aggregator we run; aggregators and indexers cache what peers
        publish and can be stale, partial or incomplete. They cannot forge a
        record — every advert and receipt is independently signed — and
        nothing here is authoritative.{" "}
        <Link href="/protocol" className="hover:text-[var(--color-accent)]">
          how that works
        </Link>
      </p>

      <div className="flex items-center justify-between">
        {status.source === "stub" && (
          <span className="text-xs text-[var(--color-warn)]">
            aggregator not deployed &mdash; showing placeholder data
          </span>
        )}
        {status.source === "aggregator" && <span />}
        <LiveBadge />
      </div>

      <OverviewGrid cards={overviewCards} />

      <section id="earnings" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold">[ what node operators earned ]</h2>
          <Link href="/providers" className="text-xs hover:text-[var(--color-accent)]">
            run a node and earn &rarr;
          </Link>
        </div>
        {earningCards.length === 0 ? (
          <p className="text-sm text-[var(--color-dim)]">Earnings ledgers are not answering right now.</p>
        ) : (
          <>
            <OverviewGrid cards={earningCards} />
            <ResourceTable
              title="[ earnings by window ]"
              description="Total in is what buyers were charged. Earned is what nodes were credited of it; fees are the rest. Agreed, not settled is job value nobody was charged for: it is not money."
              columns={[
                { key: "window", label: "Window" },
                { key: "in", label: "Total in" },
                { key: "earned", label: "Earned by nodes" },
                { key: "fees", label: "Fees" },
                { key: "unsettled", label: "Agreed, not settled" },
                { key: "median", label: "Median earning node" },
              ]}
              rows={earningRows}
              emptyMessage="No earnings yet."
            />
          </>
        )}
        <p className="text-xs text-[var(--color-dim)] leading-6">
          Total in, earned and total out come from the{" "}
          <a href="https://infernetprotocol.com/api/v1/network/earnings">Infernet earnings ledger</a>, with
          house subsidies and voided jobs left out. It holds chat, live relays and every auction job whose
          buyer was charged. A job settles when its buyer&apos;s node is linked to an account with a balance;
          until then its price is only agreed. Money spent, earned and spent again counts each time it moves.
          No node, account or wallet is named. Demand is early: these are real numbers, not a promise.
        </p>
      </section>

      <div className="grid gap-6 xl:grid-cols-2">
        <ResourceTable
          title="[ workers by role ]"
          description="Workers online, grouped by their configured role."
          columns={[
            { key: "role", label: "Role" },
            { key: "count", label: "Workers" },
            { key: "share", label: "Share" },
          ]}
          rows={roleRows}
          emptyMessage="No workers online."
        />

        <ResourceTable
          title="[ workload types ]"
          description="Job throughput by workload type."
          columns={[
            { key: "type", label: "Workload" },
            { key: "in_flight", label: "In flight" },
            { key: "completed_24h", label: "Completed (24h)" },
            { key: "latency", label: "Avg latency" },
          ]}
          rows={workloadRows}
          emptyMessage="No workload activity."
        />
      </div>

      <ResourceTable
        title="[ auction canary ]"
        description="One tiny offer per workload every 10 minutes, bids counted, nothing accepted (last hour). 'With a capable node' counts only probes sent while a node advertised the workload: that is the rate that should stay near 100%."
        columns={[
          { key: "type", label: "Workload" },
          { key: "probes", label: "Probes" },
          { key: "bid_rate", label: "Got a bid" },
          { key: "capable_rate", label: "With a capable node" },
          { key: "last", label: "Last probe" },
        ]}
        rows={canaryRows}
        emptyMessage="No canary probes yet (the aggregator probes every 10 minutes)."
      />

      <ResourceTable
        title="[ capability tags ]"
        description="Workers advertising each capability tag. Tags are colon-separated and hierarchical (c0mpute:role:storage, c0mpute:gpu:nvidia, etc.)."
        columns={[
          { key: "tag", label: "Capability" },
          { key: "count", label: "Workers" },
        ]}
        rows={tagRows}
        emptyMessage="No capability advertisements received."
      />

      <BookCallout source="status" />

      <footer className="text-xs text-[var(--color-dim)] space-y-2 pt-6 rule">
        <p>
          All values are aggregates across the full p2p network. No individual
          worker, job, customer, DID, IP address, or job input/output data is
          displayed. See{" "}
          <a href="https://github.com/profullstack/c0mpute/blob/master/dips/0014-status-aggregator.md">
            DIP-0014
          </a>{" "}
          for the privacy model and aggregator design.
        </p>
        {status.source === "aggregator" && (
          <p>
            generated at {status.generated_at} &middot; source:{" "}
            <span className="text-[var(--color-accent)]">aggregator</span>
          </p>
        )}
        <p>
          &rarr;{" "}
          <Link href="/getting-started">getting-started</Link> &middot;{" "}
          <Link href="/leaderboard">leaderboard</Link> &middot;{" "}
          <Link href="/docs">docs</Link> &middot;{" "}
          <Link href="/plugins">plugins</Link>
        </p>
      </footer>
    </DashboardShell>
  );
}
