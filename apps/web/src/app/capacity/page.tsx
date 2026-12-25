import type { Metadata } from "next";
import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";
import { lastDay, liveBoard } from "@/lib/capacity/server";
import { liveTotals } from "@/lib/nodes-core";
import { pageOg } from "@/lib/og";
import { CapacityLive } from "./capacity-live";

const title = "Live capacity of every c0mpute node";
const description = "What every node on the c0mpute network has free right now: CPU, memory, GPU, disk, storage for rent and network speed, checked against real jobs. Open data, with a public log.";

export const metadata: Metadata = { title, description, alternates: { canonical: "https://c0mpute.com/capacity" }, ...pageOg(title, description, "/capacity") };
export const dynamic = "force-dynamic";

export default async function CapacityPage() {
  const [board, history] = await Promise.all([liveBoard(), lastDay().catch(() => [])]);
  const nodes = board.nodes.filter((n) => !n.banned);
  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-16 space-y-10">
      <header className="space-y-3">
        <p className="comment">// public record</p>
        <h1 className="text-2xl font-bold accent">{title}</h1>
        <p className="leading-relaxed max-w-3xl">
          Every node measures itself and publishes what it has free. Real jobs then check it: whether the node finished them, how its time compared
          with what it promised, and how fast its results came back.
        </p>
      </header>
      <CapacityLive initial={{ totals: { online: nodes.length, ...liveTotals(nodes) }, nodes, history }} />
      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">open data</h2>
        <p className="text-sm leading-6">
          The log keeps every node&apos;s numbers each five minutes for a week, then one an hour for good. No key needed.{" "}
          <a href="/api/capacity?format=csv&hours=24">Download the last day (CSV)</a>.
        </p>
        <CodeBlock>{`curl https://c0mpute.com/api/capacity                          # every node now
curl "https://c0mpute.com/api/capacity?log=1&node=NODE_ID&hours=168"   # one node's week
curl -O -J "https://c0mpute.com/api/capacity?format=csv&hours=720"     # the log as CSV`}</CodeBlock>
      </section>
      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">how to read it</h2>
        <ul className="list-disc pl-6 text-sm leading-6">
          <li>Free numbers are each node&apos;s own word. &quot;Proven by jobs&quot; is what c0mpute.com measured on jobs it gave the node.</li>
          <li>&quot;Disk free&quot; is on the disk a node works from. &quot;Storage for rent&quot; is what its operator offers, which may be other disks.</li>
          <li>CPU over 100% means more work than cores: jobs there are waiting on each other.</li>
          <li>Download speed shows once a node has downloaded something, and upload speed once it has sent back a large enough result. No test traffic is sent.</li>
          <li>GPU numbers cover NVIDIA cards so far. Nodes on older versions show no live numbers until they update.</li>
        </ul>
        <p className="text-sm">
          More: <Link href="/nodes">jobs and earnings per node</Link>, <Link href="/providers">run a node</Link>.
        </p>
      </section>
    </div>
  );
}
