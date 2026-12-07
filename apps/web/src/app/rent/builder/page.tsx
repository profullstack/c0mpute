import { BuilderPanel } from "./builder-panel";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "rent-a-builder: an AI developer that builds and ships your web app, billed at 2x cost, on c0mpute",
  description:
    "Rent an AI developer that plans your web app, writes it with models on the c0mpute network, checks it in a sandboxed container, fixes what fails, deploys it to c0mpute hosting and hands you the source for your own c0mpute git repo. Billed at 2x its measured cost from your c0mpute balance, under a cap you set.",
  alternates: { canonical: "https://c0mpute.com/rent/builder" },
};

type Search = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const list = (v: string | string[] | undefined) =>
  one(v)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 40);

export default async function RentBuilderPage({ searchParams }: { searchParams: Search }) {
  const q = await searchParams;
  // Prefill from profullstack.com/stack/build: ?describe=&name=&surfaces=a,b&modules=x,y
  const prefill = {
    description: one(q.describe).slice(0, 4000),
    name: one(q.name).slice(0, 80),
    surfaces: list(q.surfaces),
    modules: list(q.modules),
  };
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">rent-a-builder</h1>
        <p className="comment">// an AI developer that builds and ships your app, billed at 2x what it costs</p>
        <p className="text-sm leading-7">
          Describe the app. The builder plans it as files, writes each one with models on the c0mpute network, then checks the result in a sandboxed
          container on our own exec hosts (no network, read-only, capped CPU, memory and time): every script syntax-checked and the unit tests run. It
          fixes what fails, deploys the site to <strong>c0mpute hosting</strong> and reports every step with a live URL. The source is yours:{" "}
          <code>c0mpute rent builder pull &lt;id&gt; --push</code> puts it in your own c0mpute git repo, signed by your key.
        </p>
        <p className="text-sm leading-7">
          <strong className="accent">Price: 2x cost, measured per run, line by line.</strong> Model tokens at the network&apos;s posted price (
          <a href="https://infernetprotocol.com/api/v1/pricing">live prices</a>, billed by the network), builder server time, sandboxed container time,
          and deploy (free today: the network&apos;s free hosting copies). If the network cannot write a step in time (one to four minutes, by the size of the step), OpenAI or
          Anthropic writes it instead: that call is its own &quot;fallback&quot; line at the provider&apos;s list price. The builder fee is the rest of 2x. A run that did nothing costs nothing; it
          stops before any step that could pass your spend cap, and pauses when your balance runs out.
        </p>
        <p className="text-xs leading-6 text-[var(--color-dim)]">
          Version 1 builds static web apps: HTML, CSS and plain JavaScript, optionally an installable PWA, with unit tests, no npm dependencies and no
          server code. Ask for changes as often as you like; each change is its own metered run.
        </p>
      </header>
      <BuilderPanel next="/rent/builder" prefill={prefill} />
      <section className="text-sm leading-7 space-y-2">
        <h2 className="font-bold">from the terminal, an agent or the API</h2>
        <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">{`c0mpute login                                  # CoinPay sign-in
c0mpute rent builder start "A PWA that tracks dive logs: date, site, depth, notes" --cap 5
c0mpute rent builder show <id>                 # steps, tests, live URL, cost lines
c0mpute rent builder run <id> "add a CSV export"
c0mpute rent builder pull <id> ./dive-log --push   # your own c0mpute git repo
c0mpute rent builder list | pause <id> | resume <id> | stop <id>`}</pre>
        <p>
          API: <code>POST /api/v1/builders {"{description, name, stack, cap_usd}"}</code>, then <code>GET /api/v1/builders/&lt;id&gt;</code> for steps and
          cost lines and <code>GET /api/v1/builders/&lt;id&gt;/files</code> for the source. MCP (<code>https://c0mpute.com/api/mcp</code>):{" "}
          <code>rent_builder</code>, <code>builder_status</code>, <code>builder_files</code>, <code>builder_control</code>, <code>list_builders</code>.
        </p>
      </section>
    </div>
  );
}
