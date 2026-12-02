import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CodeBlock } from "@/components/CodeBlock";
import { pageOg } from "@/lib/og";
import { siteUrl } from "@/lib/chat/server";
import { publicPlugin } from "@/lib/store/api";
import { storeDb } from "@/lib/store/server";
import { EnvForm } from "./env-form";

export const dynamic = "force-dynamic";

type P = Promise<{ name: string }>;
type SP = Promise<{ m?: string }>;

async function load(name: string, m?: string) {
  const rows = await storeDb().pluginsNamed(decodeURIComponent(name).toLowerCase(), null, m || undefined);
  return rows.length ? { p: rows[0], others: rows.slice(1) } : null;
}

export async function generateMetadata({ params, searchParams }: { params: P; searchParams: SP }): Promise<Metadata> {
  const { name } = await params;
  const { m } = await searchParams;
  const r = await load(name, m).catch(() => null);
  if (!r) return { title: "plugin not found · c0mpute store" };
  const t = `${r.p.name}: c0mpute plugin store`;
  const d = r.p.description ?? `${r.p.name} plugin`;
  return { title: t, description: d, ...pageOg(t, d, `/store/${encodeURIComponent(r.p.name)}`) };
}

const k = (n: number | null) => (n === null ? "?" : n.toLocaleString("en-US"));

export default async function PluginPage({ params, searchParams }: { params: P; searchParams: SP }) {
  const { name } = await params;
  const { m } = await searchParams;
  const r = await load(name, m);
  if (!r) notFound();
  const p = publicPlugin(r.p, siteUrl(), { full: true, unique: r.others.length === 0 });
  const scan = r.p.scan;
  return (
    <div className="max-w-4xl mx-auto px-6 py-16 space-y-8">
      <header className="space-y-2">
        <p className="comment">
          // <a href="/store">c0mpute plugin store</a> / {p.marketplace}
        </p>
        <h1 className="text-2xl font-bold accent">
          {p.name} {p.version && <span className="text-base text-[var(--color-dim)]">{p.version}</span>}
        </h1>
        <p className="text-sm">
          {p.trusted === "first-party" ? "first-party (Profullstack)" : p.trusted === "vetted" ? "vetted by c0mpute" : "user-added marketplace"} · {p.category} · {p.kind}
          {p.author ? ` · by ${p.author}` : ""}
        </p>
        <p className="leading-relaxed">{p.description}</p>
      </header>

      <section className="space-y-2">
        {p.install_command ? <CodeBlock>{`${p.install_command}\n${p.commands.slice(0, 6).join("\n")}`}</CodeBlock> : <p>// blocked by the security scan: not installable</p>}
      </section>

      <section className="space-y-1 text-sm">
        <h2 className="text-lg font-bold accent">signals</h2>
        <p>
          ★ {k(p.stars)} stars · {k(p.forks)} forks · {k(p.contributors)} contributors · license {p.license ?? "?"} · last commit {p.last_commit?.slice(0, 10) ?? "?"}
        </p>
        <p>
          source: {p.repo ? <a href={`${p.repo}/tree/${p.commit_sha}${p.path ? `/${p.path}` : ""}`}>{p.repo.replace("https://", "")}</a> : "?"} pinned at <code>{p.commit_sha.slice(0, 12)}</code> · {p.files}{" "}
          files stored ({Math.round(p.bundle_bytes / 1024)} KB compressed)
        </p>
        {p.rescan_pending && <p>upstream moved to <code>{String(p.rescan_pending.upstream_sha).slice(0, 12)}</code>: a re-scan is pending; installs stay on the pinned commit.</p>}
        <p>
          needs: {p.requires.bins.join(", ") || "no binaries"}
          {p.requires.network ? " · network" : ""}
          {p.requires.env.length ? ` · env ${p.requires.env.join(", ")}` : ""}
          {p.requires.optional_env.length ? ` · optional env ${p.requires.optional_env.join(", ")}` : ""}
        </p>
      </section>

      <section className="space-y-2 text-sm">
        <h2 className="text-lg font-bold accent">what it adds</h2>
        <ul className="list-disc pl-6 space-y-1">
          {p.skills.map((s) => (
            <li key={`s-${s.name}`}>
              skill <code>{s.user_invocable ? `/${s.name}` : s.name}</code>: {s.description} ({s.scripts} scripts, {s.references} references)
            </li>
          ))}
          {p.slash_commands.map((c) => (
            <li key={`c-${c.name}`}>
              command <code>/{c.name}</code>: {c.description}
            </li>
          ))}
          {p.mcp_servers.map((s) => (
            <li key={`m-${s.name}`}>
              MCP server {s.name}: {s.desktop_only ? "local (stdio), desktop only" : s.url}
            </li>
          ))}
          {p.agents.map((a) => (
            <li key={`a-${a.name}`}>agent {a.name} (listed only): {a.description}</li>
          ))}
        </ul>
      </section>

      {(p.requires.env.length > 0 || p.requires.optional_env.length > 0) && (
        <section className="space-y-2 text-sm">
          <h2 className="text-lg font-bold accent">env vars</h2>
          <p>Stored encrypted for your account and injected only into this plugin&apos;s own runs. Signed in and installed? Set them here.</p>
          <EnvForm name={p.name} required={p.requires.env} optional={p.requires.optional_env} />
        </section>
      )}

      <section className="space-y-2 text-sm" id="scan">
        <h2 className="text-lg font-bold accent">security scan: {p.verdict}</h2>
        {scan ? (
          <>
            <p>
              scanned {scan.scanned_at.slice(0, 16).replace("T", " ")} UTC with {scan.engines.join("; ")}. {scan.files.code} code files, {scan.files.instructions} instruction files
              {scan.files.unscanned.length ? `, ${scan.files.unscanned.length} not scanned` : ""}.
            </p>
            {scan.reasons.length > 0 && (
              <ul className="list-disc pl-6">
                {scan.reasons.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            )}
            <p>
              findings: {Object.entries(scan.summary).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(", ") || "none"}
            </p>
            {scan.findings.length > 0 && (
              <table className="w-full text-xs">
                <tbody>
                  {scan.findings.slice(0, 150).map((f, i) => (
                    <tr key={i} className="border-t border-[var(--color-rule)] align-top">
                      <td className="py-1 pr-2 whitespace-nowrap">{f.severity}</td>
                      <td className="py-1 pr-2">{f.source}</td>
                      <td className="py-1 pr-2 break-all">
                        {f.file}
                        {f.line ? `:${f.line}` : ""}
                      </td>
                      <td className="py-1">
                        {f.title || f.rule}
                        {f.message && f.message !== f.title ? `: ${f.message}` : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {scan.hooks.length > 0 && (
              <>
                <p>hooks (never run on c0mpute):</p>
                <CodeBlock>{scan.hooks.map((h) => `${h.event}: ${h.command}`).join("\n")}</CodeBlock>
              </>
            )}
            {scan.files.unscanned.length > 0 && <p className="text-[var(--color-dim)]">not scanned: {scan.files.unscanned.slice(0, 20).map((u) => `${u.file} (${u.reason})`).join(", ")}</p>}
          </>
        ) : (
          <p>no report</p>
        )}
      </section>
      {r.others.length > 0 && <p className="text-sm">also in: {r.others.map((o) => <a key={o.id} href={`/store/${o.name}?m=${o.marketplace}`} className="mr-2">{o.marketplace}</a>)}</p>}
    </div>
  );
}
