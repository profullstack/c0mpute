import type { Metadata } from "next";
import { CodeBlock } from "@/components/CodeBlock";
import { pageOg } from "@/lib/og";
import { siteUrl } from "@/lib/chat/server";
import { publicPlugin } from "@/lib/store/api";
import { storeDb } from "@/lib/store/server";

const title = "c0mpute plugin store: vetted agent skills and plugins, security scanned";
const description =
  "Agent skills, slash commands and MCP servers from public plugin marketplaces, pinned to a commit and scanned with ThreatCrush (code, secrets and the agent firewall for prompt injection) before they are listed. Install them in c0mpute chat, the TUI or the CLI with /plugin install.";

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: "https://c0mpute.com/store" },
  ...pageOg(title, description, "/store"),
};

export const dynamic = "force-dynamic";

const k = (n: number | null) => (n === null ? "?" : n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const VERDICT: Record<string, string> = { pass: "scan: pass", warn: "scan: warnings (needs --force)", block: "scan: blocked" };

type SP = Promise<{ q?: string; category?: string }>;

export default async function StorePage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const q = (sp.q ?? "").slice(0, 100);
  const category = (sp.category ?? "").slice(0, 60);
  let rows: ReturnType<typeof publicPlugin>[] = [];
  let cats: { category: string; n: number }[] = [];
  let error: string | null = null;
  try {
    const db = storeDb();
    const found = await db.search({ q: q || undefined, category: category || undefined, owner: null, limit: 300 });
    const names = new Map<string, number>();
    for (const r of found) names.set(r.name, (names.get(r.name) ?? 0) + 1);
    rows = found.map((p) => publicPlugin(p, siteUrl(), { unique: names.get(p.name) === 1 }));
    cats = await db.categories();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const total = cats.reduce((n, c) => n + c.n, 0);
  return (
    <div className="max-w-5xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-3">
        <p className="comment">// c0mpute plugin store</p>
        <h1 className="text-2xl font-bold accent">Plugins for your agent, scanned before you install them</h1>
        <p className="leading-relaxed">
          Skills, slash commands and MCP servers from public plugin marketplaces (the <code>.claude-plugin/marketplace.json</code> format and
          plain <code>SKILL.md</code> repos), each pinned to one commit, stored by us, and scanned with{" "}
          <a href="https://threatcrush.com">ThreatCrush</a> before it is listed: its code scanner for vulnerabilities and leaked secrets, and
          the agent firewall on every instruction file for prompt injection and exfiltration. A plugin the scan blocks cannot be installed; one
          with warnings needs <code>--force</code>. Hooks never run here. Scripts run on the c0mpute network, billed per run.
        </p>
        <p className="text-sm text-[var(--color-dim)]">
          {total} plugins listed. <a href="/api/v1/store/plugins">JSON</a> · open the <a href="/chat">chat</a> and type <code>/plugin search</code>
        </p>
      </header>

      <section className="space-y-3">
        <p className="comment">// in c0mpute chat, the TUI or `c0mpute chat`</p>
        <CodeBlock>{`/plugin search research
/plugin install last30days
/last30days AI video tools
/plugin marketplace add owner/repo      # any marketplace; scanned the same way before install
/plugin list`}</CodeBlock>
      </section>

      <form className="flex flex-wrap gap-2 items-center" action="/store">
        <input name="q" defaultValue={q} placeholder="search plugins" className="flex-1 min-w-[12rem] px-3 py-2 bg-transparent !border border-[var(--color-rule)]" />
        {category && <input type="hidden" name="category" value={category} />}
        <button className="px-4 py-2 !border border-[var(--color-accent)] accent">search</button>
      </form>

      <nav className="flex flex-wrap gap-2 text-sm">
        <a href={q ? `/store?q=${encodeURIComponent(q)}` : "/store"} className={!category ? "accent font-bold" : ""}>
          all
        </a>
        {cats.map((c) => (
          <a key={c.category} href={`/store?category=${encodeURIComponent(c.category)}${q ? `&q=${encodeURIComponent(q)}` : ""}`} className={category === c.category ? "accent font-bold" : ""}>
            {c.category} ({c.n})
          </a>
        ))}
      </nav>

      {error && <p className="text-sm">// the store is unavailable right now: {error}</p>}
      {!error && !rows.length && <p className="text-sm">// nothing matches{q ? ` "${q}"` : ""}.</p>}

      <ul className="space-y-6">
        {rows.map((p) => (
          <li key={p.id} className="border-t border-[var(--color-rule)] pt-4 space-y-2">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <a href={p.url.replace(siteUrl(), "")} className="text-lg font-bold accent">
                {p.name}
              </a>
              {p.version && <span className="text-sm text-[var(--color-dim)]">{p.version}</span>}
              {p.trusted === "first-party" && <span className="text-xs px-2 !border border-[var(--color-accent)] accent">first-party</span>}
              {p.trusted === "vetted" && <span className="text-xs px-2 !border border-[var(--color-rule)]">vetted</span>}
              <span className="text-xs px-2 !border border-[var(--color-rule)]">{p.category}</span>
              <span className="text-xs">{VERDICT[p.verdict] ?? p.verdict}</span>
            </div>
            <p className="text-sm leading-6">{p.description}</p>
            <p className="text-xs text-[var(--color-dim)]">
              ★ {k(p.stars)} · forks {k(p.forks)} · contributors {k(p.contributors)} · {p.license ?? "license ?"} · last commit {p.last_commit?.slice(0, 10) ?? "?"} · needs{" "}
              {[p.requires.bins.join(", "), p.requires.network ? "network" : "", p.requires.env.length ? `env ${p.requires.env.join(", ")}` : ""].filter(Boolean).join("; ") || "nothing"}
              {" · "}
              {p.repo && <a href={p.repo}>source</a>} · <a href={`${p.url.replace(siteUrl(), "")}#scan`}>scan report</a>
            </p>
            {p.install_command && <code className="text-sm">{p.install_command}</code>}
          </li>
        ))}
      </ul>
    </div>
  );
}
