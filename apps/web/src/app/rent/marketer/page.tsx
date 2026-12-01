import { MarketerPanel } from "./marketer-panel";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "rent-a-marketer: an AI marketer billed at 2x cost, on c0mpute",
  description:
    "Rent an AI marketer that reads your product site, writes posts, publishes them to Bluesky and Mastodon on a daily or weekly schedule, leaves ready-to-post cards for X, LinkedIn, Reddit and Hacker News, and reports every run. Billed at 2x its measured cost from your c0mpute balance, under a cap you set.",
  alternates: { canonical: "https://c0mpute.com/rent/marketer" },
};

export default function RentMarketerPage() {
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">rent-a-marketer</h1>
        <p className="comment">// an AI marketer for your product, billed at 2x what it costs</p>
        <p className="text-sm leading-7">
          Give it your product URL and what you want. It reads the site, writes a brief, then on a daily or weekly schedule writes new posts, publishes
          them to <strong>Bluesky</strong> and <strong>Mastodon</strong> with app passwords you give it, and leaves ready-to-post cards for X, LinkedIn,
          Reddit and Hacker News. Every run leaves a report: links to what it posted, likes, reposts and replies on earlier posts, and what the run
          cost.
        </p>
        <p className="text-sm leading-7">
          <strong className="accent">Price: 2x cost, measured per run.</strong> The model runs on the c0mpute network and the network bills its tokens
          to your balance at its posted price (<a href="https://infernetprotocol.com/api/v1/pricing">live prices</a>); the marketer fee is that same
          amount again plus twice the server time. If the network cannot answer within about 20 seconds, OpenAI or Anthropic writes that step
          instead; the report names which one and its list-price cost, and the fee charges twice that. A run that never reached a model costs nothing. You set a total spend cap and it stops before a
          run could cross it. Today a run costs well under a cent.
        </p>
      </header>
      <MarketerPanel next="/rent/marketer" />
      <section className="text-sm leading-7 space-y-2">
        <h2 className="font-bold">from the terminal, an agent or the API</h2>
        <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">{`c0mpute login                                  # CoinPay sign-in
BLUESKY_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx \\
c0mpute rent marketer start https://your-product.com \\
  --goals "indie developers" --bluesky you.bsky.social --handoff x,linkedin --cap 5
c0mpute rent marketer list | show <id> | run <id> | pause <id> | stop <id>`}</pre>
        <p>
          API: <code>POST /api/v1/marketers {"{urls, goals, cadence, cap_usd, bluesky, mastodon, handoff}"}</code>, then{" "}
          <code>GET /api/v1/marketers/&lt;id&gt;</code> for runs and reports. MCP (<code>https://c0mpute.com/api/mcp</code>): <code>rent_marketer</code>,{" "}
          <code>marketer_status</code>, <code>marketer_control</code>, <code>list_marketers</code>.
        </p>
      </section>
      <p className="text-xs leading-6 text-[var(--color-dim)]">
        It posts as you, so it only says what your site says: no fake reviews, no follow-or-reply spam, no posting into other people&apos;s threads.
        Use app passwords, not your main password; they are stored encrypted and deleted when you stop the marketer. We stop marketers used for spam
        without refund.
      </p>
    </div>
  );
}
