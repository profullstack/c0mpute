import type { Metadata } from "next";
import { BookCallout } from "@/components/book-callout";
import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";
import { getStatusPayload } from "@/lib/status";
import { NODE_GOAL } from "@/lib/nodes";
import { SOLUTIONS, solutionPath } from "@/lib/solutions";

// ad.network publisher claim for c0mpute.com: the meta tag lets ad.network
// verify ownership from the server-rendered HTML. No ad unit on the home page.
const AD_NETWORK_CODE = "vpG989NPYf0fcWqU";

export const metadata: Metadata = {
  other: { "ad.network": AD_NETWORK_CODE },
};

// Live node count above the fold: refresh every minute instead of hourly.
export const revalidate = 60;

export default async function HomePage() {
  const status = await getStatusPayload({ revalidate: 30 });
  const online = status.source === "aggregator" ? status.network.workers_online : null;
  const tags = status.network.workers_with_tag;
  const gpus =
    (tags["c0mpute:gpu:nvidia"] ?? 0) + (tags["c0mpute:gpu:amd"] ?? 0) + (tags["c0mpute:gpu:apple"] ?? 0);
  const pct = online === null ? 0 : Math.max(0.5, Math.min(100, (online / NODE_GOAL) * 100));

  return (
    <div className="max-w-3xl mx-auto px-6 py-16 space-y-12">
      {/* Above the fold, for the person we most need: someone with a machine.
          The pitch is the mission, the CTA is one command, and the proof is the
          live count, however small it is today. */}
      <section className="space-y-5">
        <p className="comment">// the open compute network</p>
        <h1 className="text-3xl font-bold accent">Run a node. Help build open AI.</h1>
        <p className="text-[var(--color-fg)] leading-relaxed">
          c0mpute pools spare CPUs and GPUs from ordinary machines into one open
          network. One command turns your box into a node that serves inference,
          transcoding and storage jobs.
        </p>
        <p className="text-sm text-[var(--color-dim)] leading-relaxed">
          The goal is 100,000 nodes. At that size the network has enough
          capacity to train and serve open-weight models in the open, on
          hardware owned by the people running it, instead of leaving frontier
          AI to a handful of companies. That is the mission, not a claim about
          today.
        </p>

        <div className="border border-[var(--color-rule)] bg-[var(--color-card)] rounded-md px-4 py-3 space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
            <span>
              <span className="accent font-bold text-lg">
                {online === null ? "?" : online.toLocaleString()}
              </span>{" "}
              nodes online now
              {online !== null && gpus > 0 ? ` (${gpus} with a GPU)` : ""}
            </span>
            <span className="text-xs text-[var(--color-dim)]">goal: {NODE_GOAL.toLocaleString()}</span>
          </div>
          <div className="h-1.5 w-full rounded bg-[var(--color-rule)] overflow-hidden" aria-hidden="true">
            <div className="h-full bg-[var(--color-accent)]" style={{ width: `${pct}%` }} />
          </div>
          <p className="text-xs text-[var(--color-dim)]">
            Counted live from signed node adverts. → <Link href="/nodes">see every node</Link>
          </p>
        </div>

        <div id="mcp" className="border border-[var(--color-rule)] bg-[var(--color-card)] rounded-md p-4 space-y-3">
          <h2 className="font-bold accent">Use c0mpute in ChatGPT, Codex and Claude</h2>
          <p className="text-sm leading-6">
            Ask which nodes are online, check your balance or compare GPU prices.
            For read-only access, add the ChatGPT plugin’s MCP URL in a client
            that supports custom connectors and sign in with c0mpute.
          </p>
          <CodeBlock>{`https://c0mpute.com/api/plugin/mcp`}</CodeBlock>
          <details className="text-sm space-y-2">
            <summary className="cursor-pointer accent">Connect from Codex or Claude Code</summary>
            <CodeBlock>{`codex mcp add c0mpute --url https://c0mpute.com/api/plugin/mcp
codex mcp login c0mpute`}</CodeBlock>
            <CodeBlock>{`claude mcp add --transport http c0mpute https://c0mpute.com/api/plugin/mcp`}</CodeBlock>
            <p>For jobs and rentals, use the <Link href="/docs">full MCP server</Link> at{" "}
              <code className="break-all">https://c0mpute.com/api/mcp</code>. It can spend your balance and run commands.
              To deploy from a machine with the CLI and your signing identity, use the local Apps server.</p>
            <CodeBlock>{`codex mcp add c0mpute-apps -- c0mpute apps mcp`}</CodeBlock>
          </details>
        </div>

        <Link
          href="/estimates"
          className="!border !border-[var(--color-accent-dim)] bg-[var(--color-card)] rounded-md px-4 py-3 flex flex-wrap items-center justify-between gap-3 hover:!border-[var(--color-accent)]"
        >
          <span>
            <span className="block text-sm font-bold text-[var(--color-fg)]">What could your hardware earn?</span>
            <span className="block text-xs text-[var(--color-dim)] mt-1">Compare illustrative CPU and GPU earning scenarios.</span>
          </span>
          <span className="text-sm accent whitespace-nowrap">estimate →</span>
        </Link>

        <div className="space-y-2" id="run">
          <p className="comment">// run a node: Linux, macOS, or Windows via WSL2 (x86_64 / arm64), CPU or GPU</p>
          <CodeBlock>{`$ curl -fsSL https://c0mpute.com/install.sh | sh`}</CodeBlock>
          <p className="text-xs text-[var(--color-dim)] leading-6">
            The installer starts the worker for you (a systemd service where it
            can, otherwise a background daemon). Check it with{" "}
            <code>c0mpute worker status</code>. No account and no port
            forwarding needed to join. → <Link href="/providers">what running a node involves</Link> ·{" "}
            <Link href="/nodes#refer">invite people with your own link</Link>
          </p>
          <p className="text-xs text-[var(--color-dim)] leading-6">
            Nodes also pull and serve Infernet&apos;s{" "}
            <a href="https://infernetprotocol.com/docs/house-models">house models</a>{" "}
            that fit them (on by default, never your own models). Opt out with{" "}
            <code>--no-house-models</code> (uncensored only:{" "}
            <code>--no-uncensored-models</code>) or later{" "}
            <code>infernet house-models off</code>.
          </p>
        </div>

        <div className="space-y-2" id="operator">
          <p className="comment">// become an operator: one command on Linux or a Mac, about five minutes</p>
          <CodeBlock>{`$ curl -fsSL https://c0mpute.com/operator.sh | bash -s -- --enroll c0e_...`}</CodeBlock>
          <p className="text-xs text-[var(--color-dim)] leading-6">
            For a machine you want working for you: it turns on everything the hardware can do (the network&apos;s
            standard jobs, storage, site hosting, desktop rentals, VM desktops where there is KVM) and asks first
            when you run it in a terminal. On Linux it installs c0mpute and Docker, links the node to your account,
            installs the guard that keeps rented boxes off your network, keeps the machine awake and starts the
            worker; it asks for your sudo password once and then runs to the end. On a Mac the same command sets up
            the standard jobs, storage and site hosting and asks for no password. Make the token with{" "}
            <code>c0mpute fleet token create</code>. → <Link href="/operator">how to become an operator</Link> ·{" "}
            <Link href="/operator#mac">on a Mac</Link>
          </p>
        </div>

        <p className="text-xs text-[var(--color-dim)]">
          Here to buy compute instead? → <Link href="/getting-started">submit a job</Link> ·{" "}
          <Link href="/status">explore the network</Link> ·{" "}
          <Link href="/leaderboard">leaderboard</Link> ·{" "}
          <Link href="/protocol">read the protocol</Link>
        </p>
      </section>

      {/* The one idea the rest of the site hangs off. Above the fold on
          purpose: a visitor who reads only this should understand that the
          unit of purchase is finished work, not a rented machine. */}
      <section className="space-y-4 rule pt-8">
        <p className="comment">// buy execution, not machines</p>
        <div className="grid gap-3 sm:grid-cols-3">
          <Step
            n="1"
            title="Describe the job"
            body="Workload, deadline, trust level, validation, max price. You never name a machine."
          />
          <Step
            n="2"
            title="The network finds providers"
            body="Capability discovery, then competitive signed offers from providers that qualify."
          />
          <Step
            n="3"
            title="Pay for accepted work"
            body="Validation, then settlement, then a signed receipt you can verify yourself."
          />
        </div>
        <p className="text-xs text-[var(--color-dim)] leading-6">
          You do not pick a server, a region, or a vendor unless you want to.
          You state constraints; your own client — or a gateway you chose —
          picks an offer that satisfies them.
        </p>
      </section>

      <section className="space-y-3">
        <p className="comment">// run a worker (login ties it to your accounts; register mints your DID)</p>
        <CodeBlock>{`$ c0mpute login
$ c0mpute worker register
$ c0mpute worker start --gpu`}</CodeBlock>
      </section>

      <section className="space-y-3">
        <p className="comment">// submit a job</p>
        <CodeBlock>{`$ c0mpute transcode submit input.mov --preset hls
$ c0mpute infernet chat --model huihui_ai/qwen3.5-abliterated:4b "hello"`}</CodeBlock>
      </section>

      <section className="space-y-3">
        <p className="comment">// interactive dashboard</p>
        <CodeBlock>{`$ c0mpute tui`}</CodeBlock>
      </section>

      <section className="space-y-3">
        <p className="comment">// upgrade or remove</p>
        <CodeBlock>{`$ c0mpute update              # check for + apply new release
$ c0mpute uninstall --all     # remove c0mpute and peer binaries`}</CodeBlock>
      </section>

      <section className="space-y-3 rule pt-8">
        <p className="comment">// what you can build: each has a page with the install, an example and use cases</p>
        <ul className="grid gap-x-6 gap-y-1 sm:grid-cols-2 text-sm leading-6">
          {SOLUTIONS.map((s) => (
            <li key={s.slug}>
              <Link href={solutionPath(s)}>{s.label}</Link>{" "}
              <span className="text-xs text-[var(--color-dim)]">{s.desc}</span>
            </li>
          ))}
        </ul>
        <p className="text-sm text-[var(--color-dim)]">
          → <Link href="/solutions">all solutions</Link> · <Link href="/gallery">what people built</Link>
        </p>
      </section>

      <section className="space-y-2 rule pt-8">
        <p className="comment">// no one in the middle</p>
        <div className="border border-[var(--color-rule)] rounded-md px-4 py-3 text-sm leading-6 space-y-2">
          <p>
            Every record on the network — provider adverts, job manifests,
            offers, receipts — carries its own signature, so it stays
            verifiable after it leaves the wire. Your identity is a keypair
            you generate locally, with no account anywhere.
          </p>
          <p className="text-[var(--color-dim)]">
            Indexers and gateways can cache, proxy and bill. None of them is
            authoritative.{" "}
            <span className="text-[var(--color-fg)]">
              If c0mpute.com disappears, c0mpute keeps computing.
            </span>
          </p>
          <p className="text-[var(--color-dim)]">
            → <Link href="/protocol">the protocol</Link>
          </p>
        </div>
      </section>

      <section className="space-y-2 rule pt-8">
        <p className="comment">// for ai agents · webmcp</p>
        <div className="border border-[var(--color-rule)] rounded-md px-4 py-3 text-sm leading-6">
          <p>
            This site speaks{" "}
            <a href="https://webmachinelearning.github.io/webmcp/">WebMCP</a>. A
            browser AI agent can call c0mpute tools directly —{" "}
            <code>c0mpute_list_plugins</code>,{" "}
            <code>c0mpute_network_status</code>,{" "}
            <code>c0mpute_latest_release</code>,{" "}
            <code>c0mpute_install_command</code> — no scraping.
          </p>
          <p className="mt-1 text-[var(--color-dim)]">
            → <Link href="/agents">buying compute as an agent</Link> ·{" "}
            <Link href="/docs#agents">docs / ai agents</Link>
          </p>
        </div>
      </section>

      <BookCallout source="home" />

      <section className="space-y-3 rule pt-8">
        <p className="comment">// next</p>
        <ul className="space-y-1 text-sm">
          <li>→ <Link href="/train">train your own AI agent</Link></li>
          <li>→ <Link href="/getting-started">getting-started</Link></li>
          <li>→ <Link href="/protocol">protocol</Link></li>
          <li>→ <Link href="/providers">providers</Link></li>
          <li>→ <Link href="/agents">agents</Link></li>
          <li>→ <Link href="/plugins">plugins</Link></li>
          <li>→ <Link href="/docs">docs</Link></li>
          <li>→ <a href="https://github.com/profullstack/c0mpute">github.com/profullstack/c0mpute</a></li>
        </ul>
      </section>
    </div>
  );
}

function Step({ n, title, body }: { n: string; title: string; body: string }) {
  return (
    <div className="border border-[var(--color-rule)] bg-[var(--color-card)] rounded p-4 space-y-1">
      <p className="text-xs text-[var(--color-dim)]">{n}.</p>
      <p className="text-sm accent">{title}</p>
      <p className="text-xs text-[var(--color-dim)] leading-6">{body}</p>
    </div>
  );
}
