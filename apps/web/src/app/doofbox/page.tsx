import Link from "next/link";
import { BookCallout } from "@/components/book-callout";
import { catalog, MARKUP, OWNER_SHARE, POWER_USD_PER_KWH, PRICE_SLACK, PRICES_AS_OF, SHIP_TO_YOU_USD } from "@/lib/doofbox/catalog";
import { DoofboxPanel } from "./doofbox-panel";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Doofbox: a refurbished compute box that earns on c0mpute",
  description: `Pick a budget or pick the parts. We buy them refurbished on eBay, Amazon Renewed or Newegg, build and burn in the box, and deploy it as a c0mpute node on your account: you keep ${Math.round(OWNER_SHARE * 100)}% of what it earns. Priced at ${MARKUP}x parts, paid once with CoinPay.`,
  alternates: { canonical: "https://c0mpute.com/doofbox" },
};

export default function DoofboxPage() {
  const pct = Math.round(OWNER_SHARE * 100);
  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-10">
      <header className="space-y-3 max-w-3xl">
        <h1 className="text-2xl font-bold accent">doofbox</h1>
        <p className="comment">// a compute box built from refurbished parts, deployed on c0mpute, earning to you</p>
        <p className="text-sm leading-7">
          Tell us what you want to spend, or pick every part. We buy the parts refurbished on <strong>eBay</strong>, <strong>Amazon Renewed</strong> or{" "}
          <strong>Newegg</strong>, build the box, burn it in for 48 hours and deploy it as a c0mpute node linked to <em>your</em> account. It sells GPU,
          CPU and storage time on the network and <strong className="accent">you keep {pct}%</strong> of what it earns: the network&apos;s 5% house fee
          is the only cut.
        </p>
        <p className="text-sm leading-7">
          <strong className="accent">Price: {MARKUP}x what the parts cost us</strong>, paid once with CoinPay (any coin or PayPal). That covers sourcing,
          testing, the build and the deploy. Hosted with us, electricity is passed through at cost (${POWER_USD_PER_KWH.toFixed(2)}/kWh) out of what the box
          earns; or we ship it to you (${SHIP_TO_YOU_USD}, continental US) already linked, and you plug it in.
        </p>
      </header>

      <DoofboxPanel catalog={catalog()} />

      <section className="max-w-3xl text-sm leading-7 space-y-3">
        <h2 className="font-bold">how it goes</h2>
        <ol className="list-decimal pl-5 space-y-1">
          <li>You order and pay. The quote is locked to the order.</li>
          <li>We buy the parts within 3 business days. If they cost more than {Math.round(PRICE_SLACK * 100)}% over the quote that day, we ask you first: pay the difference at {MARKUP}x, take a swap, or get a full refund.</li>
          <li>We build it, update the firmware, wipe and test the drives, and run a 48-hour GPU and memory burn-in.</li>
          <li>We install c0mpute and link the node to your account. You see it, its jobs and its earnings on <Link href="/dashboard/nodes">your nodes dashboard</Link>.</li>
          <li>Hosted: it runs in our rack and we look after it. Shipped: it arrives ready, plug in power and Ethernet.</li>
        </ol>
        <h2 className="font-bold pt-2">straight talk on earnings</h2>
        <p>
          What a box earns depends on how much work the network has, and demand today is small: we do not promise any return. Look at real numbers before
          you buy: <Link href="/estimates">earnings estimates</Link>, <Link href="/nodes">the nodes board</Link> and <Link href="/market">the market</Link>.
          Hosted boxes pay their electricity first; in a month where a box earns less than its power, we pause it and tell you, and you never get a bill.
        </p>
        <p className="text-xs text-[var(--color-dim)]">
          Reference prices as of {PRICES_AS_OF}. GPU and memory prices moved a lot this year (a used RTX 3090 is up about 30% since August; memory and
          drives cost 2-4x what they did a year ago). Full refund until the parts are bought; after that, parts we can return are refunded at cost.
          Refurbished parts carry the seller&apos;s warranty (usually 90 days to 2 years); we replace anything that fails the burn-in.
        </p>
      </section>

      <section className="max-w-3xl text-sm leading-7 space-y-2">
        <h2 className="font-bold">from the terminal, an agent or the API</h2>
        <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">{`curl -s https://c0mpute.com/api/v1/doofbox                       # the catalog
curl -s -X POST https://c0mpute.com/api/v1/doofbox/quote \\
  -H 'content-type: application/json' -d '{"budget_usd": 2500, "goal": "inference"}'
curl -s -X POST https://c0mpute.com/api/v1/doofbox/orders -H "authorization: Bearer $C0MPUTE_KEY" \\
  -H 'content-type: application/json' \\
  -d '{"base":"thinkstation-p520","gpu":"rtx-3090-24gb","storage":[{"id":"nvme-1tb","qty":1}],"contact_email":"you@example.com"}'`}</pre>
        <p>
          MCP (<code>https://c0mpute.com/api/mcp</code>): <code>doofbox_catalog</code>, <code>doofbox_suggest</code>, <code>doofbox_quote</code>,{" "}
          <code>order_doofbox</code>, <code>list_doofboxes</code>.
        </p>
      </section>
      <BookCallout source="doofbox" />
    </div>
  );
}
