import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";
import { LaneMenu } from "@/components/market-lane-menu";
import { getNodesPayload, priceLabel } from "@/lib/nodes";
import { DYNAMIC_IDLE_SHARE, MARKET_FEE_PCT, UNDERCUT, OPERATOR_SHARE_PCT, splitPrice } from "@/lib/market";
import { MarketGuide } from "./guide";

export const metadata = {
  title: "market — c0mpute",
  description: `Buy and sell humans, agents, compute, hosting, doofboxes and our agency. Rent GPU and CPU time from the c0mpute nodes online right now. The node operator keeps ${OPERATOR_SHARE_PCT}% of every market job that settles and c0mpute takes a ${MARKET_FEE_PCT}% market fee; direct protocol deals pay 0%.`,
  alternates: { canonical: "https://c0mpute.com/market" },
};

// Live supply, not a build-time snapshot.
export const dynamic = "force-dynamic";

const EXAMPLES = [1, 5, 20];

function ago(s: number): string {
  if (s < 90) return `${s}s ago`;
  return `${Math.round(s / 60)}m ago`;
}

export default async function MarketPage() {
  const p = await getNodesPayload();
  const gpus = p.nodes.filter((n) => n.class.startsWith("gpu"));
  const cpus = p.nodes.length - gpus.length;

  return (
    <div className="max-w-3xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">market</h1>
        <p className="comment">
          // rent compute from the nodes online now · operators will keep {OPERATOR_SHARE_PCT}% of market jobs
        </p>
      </header>

      <LaneMenu />

      <MarketGuide />

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ the split ]</h2>
        <p>
          Every job bought through the market that settles pays the node operator{" "}
          <strong className="text-[var(--color-fg)]">{OPERATOR_SHARE_PCT}%</strong> of
          the price, and c0mpute keeps a{" "}
          <strong className="text-[var(--color-fg)]">{MARKET_FEE_PCT}% market fee</strong>{" "}
          for matching, billing, settlement and support. A job settles when the
          buyer&apos;s node is linked to a c0mpute account (<code>c0mpute node link</code>)
          with a balance: the agreed price is charged to that balance once the
          node&apos;s receipt is in. A job from a buyer with no linked account is
          agreed but not paid. Payment-processor fees come out of the payment,
          not out of the operator&apos;s share on top.
        </p>
        <table className="w-full text-left border-collapse text-xs">
          <thead className="text-[var(--color-dim)]">
            <tr>
              <th className="py-2 pr-6">job price</th>
              <th className="py-2 pr-6">operator gets</th>
              <th className="py-2">c0mpute fee</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--color-rule)]">
            {EXAMPLES.map((usd) => {
              const s = splitPrice(usd);
              return (
                <tr key={usd}>
                  <td className="py-2 pr-6">${usd.toFixed(2)}</td>
                  <td className="py-2 pr-6 accent">${s.operator.toFixed(2)}</td>
                  <td className="py-2 text-[var(--color-dim)]">${s.fee.toFixed(2)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="text-xs text-[var(--color-dim)] leading-6">
          <a href="https://infernetprotocol.com" target="_blank" rel="noopener noreferrer">Infernet</a>{" "}
          charges the same {MARKET_FEE_PCT}% house fee on paid inference jobs,
          which also run on these nodes, so the operator keeps{" "}
          {OPERATOR_SHARE_PCT}% either way; the market fee never applies on
          top of an Infernet job. Two peers dealing directly
          over the open protocol, without the market, pay no protocol fee. →{" "}
          <Link href="/pricing">pricing</Link>
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">[ GPUs online now ]</h2>
        <p className="text-xs text-[var(--color-dim)] leading-6">
          {gpus.length} GPU {gpus.length === 1 ? "node" : "nodes"} and {cpus} CPU{" "}
          {cpus === 1 ? "node" : "nodes"} online, read from the signed adverts
          each worker gossips every minute.
          {p.source === "unavailable" ? " The aggregator is not answering right now, so the list is empty." : ""}
        </p>
        {gpus.length === 0 ? (
          <p className="text-sm text-[var(--color-dim)]">No GPU nodes online at the moment.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="text-[var(--color-dim)]">
                <tr>
                  <th className="py-2 pr-3">node</th>
                  <th className="py-2 pr-3">class</th>
                  <th className="py-2 pr-3">bench</th>
                  <th className="py-2 pr-3">price / job</th>
                  <th className="py-2 pr-3">version</th>
                  <th className="py-2">seen</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-rule)]">
                {gpus.map((n, i) => (
                  <tr key={`${n.id}-${i}`}>
                    <td className="py-2 pr-3 accent font-mono">{n.id}</td>
                    <td className="py-2 pr-3">{n.class}</td>
                    <td className="py-2 pr-3">{n.bench_score?.toLocaleString() ?? "-"}</td>
                    <td className="py-2 pr-3">{priceLabel(n.pricing)}</td>
                    <td className="py-2 pr-3 text-[var(--color-dim)]">{n.version ?? "-"}</td>
                    <td className="py-2 text-[var(--color-dim)]">{ago(n.last_seen_s)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-xs text-[var(--color-dim)]">
          → <Link href="/nodes">every node</Link> · <a href="/api/nodes">/api/nodes</a> (JSON)
        </p>
      </section>

      <section id="rent" className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ rent ]</h2>
        <p>
          <strong className="text-[var(--color-fg)]">GPU inference.</strong> Paid
          model inference runs through{" "}
          <a href="https://infernetprotocol.com" target="_blank" rel="noopener noreferrer">Infernet</a>{" "}
          on these nodes, billed through{" "}
          <a href="https://coinpayportal.com" target="_blank" rel="noopener noreferrer">CoinPay</a>{" "}
          in crypto or PayPal.
        </p>
        <p>
          <strong className="text-[var(--color-fg)]">Batch jobs.</strong> Submit
          from the CLI with a price cap; nodes bid under it, the lowest bid
          wins, and the job pays out when the result validates.
        </p>
        <CodeBlock>{`$ curl -fsSL https://c0mpute.com/install.sh | sh
$ c0mpute transcode submit input.mov --preset hls --max-price 1.25`}</CodeBlock>
        <p>
          <strong className="text-[var(--color-fg)]">Rent-a-shell and rent-a-desktop.</strong>{" "}
          A Linux shell you SSH into, or a Linux desktop in your browser, on a
          node in this list. A shell is $5/day (1-30 days), paid from your c0mpute balance
          after you sign in with CoinPay; a desktop is free for 2 hours a day, then from $0.20 an hour. <Link href="/rent/shell">rent a shell</Link> ·{" "}
          <Link href="/rent/desktop">rent a desktop</Link>
        </p>
        <CodeBlock>{`$ c0mpute rent shell --days 1 --ssh-key ~/.ssh/id_ed25519.pub
$ c0mpute rent desktop --minutes 120`}</CodeBlock>
        <p>
          <strong className="text-[var(--color-fg)]">Rent-a-dbadmin.</strong>{" "}
          An AI Postgres DBA: a read-only health check of your database on a
          daily or weekly schedule, with ranked findings and the exact SQL to
          fix each one. Billed at usage (tokens at the network price, probe time
          at the exec price) plus a 5% fee, about a cent a check.{" "}
          <Link href="/rent/dbadmin">rent a dbadmin</Link>
        </p>
        <p>
          More on the market: <Link href="/rent/marketer">rent-a-marketer</Link> ·{" "}
          <Link href="/rent/builder">rent-a-builder</Link> ·{" "}
          <Link href="/doofbox">doofbox</Link> (own a refurbished GPU box that
          earns here; you keep 95%).
        </p>
        <p>
          <strong className="text-[var(--color-fg)]">Database schemas (dbml).</strong>{" "}
          Validate, review and convert schemas (DBML to SQL and back) and
          scaffold clean-room migrations, served by every node that runs the
          default <code>dbml</code> role. $0.001 per successful call from your
          balance, the first 10 a day free; the node keeps 95%. API, MCP and
          CLI: <Link href="/docs#dbml">docs</Link> · <a href="/api/v1/dbml/price">/api/v1/dbml/price</a>
        </p>
        <CodeBlock>{`$ c0mpute dbml review schema.dbml
$ c0mpute dbml scaffold schema.sql --out ./clone   # DBML + review + SQLite migrations`}</CodeBlock>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ sell your GPU ]</h2>
        <p>
          Install the node, set where your {OPERATOR_SHARE_PCT}% lands, and it
          shows up here as soon as it advertises.
        </p>
        <CodeBlock>{`$ curl -fsSL https://c0mpute.com/install.sh | sh
$ infernet payout set USDC 0xYourAddress --network polygon`}</CodeBlock>
        <p>
          <strong className="text-[var(--color-fg)]">Prices are set by competition.</strong>{" "}
          There is no rate card. Every job is a sealed-bid auction: the buyer
          posts a cap, the nodes that can run it bid, and the lowest bid wins
          automatically. Nodes price themselves by default: a new node starts
          at {Math.round(DYNAMIC_IDLE_SHARE * 100)}% of the cap, undercuts the
          winning price by {Math.round(UNDERCUT * 100)}% after it loses to a
          cheaper bid, edges back up after it wins, and asks more as its job
          queue fills. All you set is a minimum: it never bids under it, and
          jobs capped below it are skipped. New nodes default to a $0.001
          minimum per job; existing node settings are preserved. Or ask one
          fixed price.
        </p>
        <CodeBlock>{`$ c0mpute pricing set --min 0.05          # dynamic, never under $0.05 a job
$ c0mpute pricing set --fixed 0.40        # always $0.40 a job
$ c0mpute pricing                         # show your listing
$ c0mpute worker stop && c0mpute worker start -d   # apply`}</CodeBlock>
        <p className="text-xs text-[var(--color-dim)] leading-6">
          Your listing (mode and minimum) rides in the node&apos;s capability
          ad and shows in the table above and in <a href="/api/nodes">/api/nodes</a>.
          The {MARKET_FEE_PCT}% market fee comes out of the price you win a
          market job at when it settles; direct protocol deals pay 0%.
        </p>
        <p className="text-xs text-[var(--color-dim)]">
          → <Link href="/providers">running a node</Link>
        </p>
      </section>
    </div>
  );
}
