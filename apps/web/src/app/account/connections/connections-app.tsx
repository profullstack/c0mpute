"use client";

import { useCallback, useEffect, useState } from "react";
import { SignInOptions } from "@/components/sign-in-options";

type Field = { key: string; label: string; placeholder: string | null; secret: boolean; optional: boolean };
type Provider = { id: string; name: string; blurb: string | null; token: { label: string; hint: string; docs: string } | null; fields: Field[]; oauth: "enabled" | "coming soon" | null; connectable: boolean };
type Conn = { id: string; provider: string; label: string; auth_kind: string; account: string | null; base_url: string | null; header: string | null; fields: Record<string, string> | null; status: string; created_at: string; last_used_at: string | null };
type Call = { id: string; tool: string; via: string; status: string; cost_usd: number; free: boolean; duration_ms: number; verdict: string | null; created_at: string; error: string | null };
type Settings = { firewall: boolean; has_key: boolean; fail_reads: "open" | "closed"; fail_writes: "open" | "closed" };

const card = "border border-[var(--color-rule)] bg-[var(--color-card)] rounded-lg p-4 sm:p-5 space-y-3";
const btn = "border border-[var(--color-accent)] px-3 py-1.5 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";
const quiet = "border border-[var(--color-rule)] px-3 py-1.5 text-[var(--color-dim)] hover:text-[var(--color-fg)] disabled:opacity-50";
const input = "border border-[var(--color-rule)] bg-transparent px-2 py-1 w-full";
const day = (s: string | null) => (s ? s.slice(0, 16).replace("T", " ") : "never");

async function call(path: string, method: string, body?: unknown) {
  const r = await fetch(path, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message || `HTTP ${r.status}`);
  return j;
}

export function ConnectionsApp({ connected, error }: { connected: string | null; error: string | null }) {
  const [state, setState] = useState<{ conns: Conn[]; providers: Provider[] } | null | undefined>(undefined);
  const [calls, setCalls] = useState<{ data: Call[]; spent_usd: number } | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [msg, setMsg] = useState<string | null>(connected ? `${connected} connected.` : null);
  const [err, setErr] = useState<string | null>(error ? `Sign-in did not finish: ${error}` : null);
  const [form, setForm] = useState({ provider: "github", token: "", label: "", base_url: "", header: "" });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [tcKey, setTcKey] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await fetch("/api/v1/connections");
    if (r.status === 401) return setState(null);
    if (!r.ok) return setErr("Could not load your linked accounts. Try again in a moment.");
    const j = await r.json();
    setState({ conns: j.data, providers: j.providers });
    fetch("/api/v1/tools/usage?limit=25")
      .then((x) => (x.ok ? x.json() : null))
      .then(setCalls)
      .catch(() => {});
    fetch("/api/v1/tools/settings")
      .then((x) => (x.ok ? x.json() : null))
      .then(setSettings)
      .catch(() => {});
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setErr(null);
    setMsg(null);
    setBusy(true);
    try {
      await fn();
      if (ok) setMsg(ok);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (state === undefined) return <p className="text-[var(--color-dim)] text-sm">loading…</p>;
  if (state === null)
    return (
      <div className="space-y-4 text-sm">
        <p>Sign in to link accounts.</p>
        <SignInOptions next="/account/connections" />
      </div>
    );

  const sel = state.providers.find((p) => p.id === form.provider);
  const byName = (a: Provider, b: Provider) => (a.id === "http" ? 1 : b.id === "http" ? -1 : a.name.localeCompare(b.name));
  const withToken = state.providers.filter((p) => p.token).sort(byName);
  const signInOnly = state.providers.filter((p) => !p.token).sort(byName);
  const docsHost = (u: string) => {
    try {
      return new URL(u).host;
    } catch {
      return u;
    }
  };
  return (
    <div className="space-y-6 text-sm leading-6">
      {msg && <p className="border border-[var(--color-accent-dim)] p-3 accent">{msg}</p>}
      {err && (
        <p role="alert" className="border border-[var(--color-warn)] p-3 text-[var(--color-warn)]">
          {err}
        </p>
      )}

      <section className={card}>
        <h2 className="font-bold">Your linked accounts</h2>
        {state.conns.length === 0 ? (
          <p className="text-[var(--color-dim)]">None yet. Instant tools (NicheDB, ThreatCrush reputation, r4ck, readm3) work without one. Link GitHub, GitLab, Slack, Discord, Telegram, Notion, Linear, Jira, Confluence, Asana, Trello, ClickUp, Airtable, HubSpot, Shopify, Zendesk, Intercom, Cloudflare, Vercel, Sentry, PagerDuty, Mailchimp, Supabase, Todoist, Figma or any HTTPS API below.</p>
        ) : (
          <ul className="space-y-2">
            {state.conns.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-2 justify-between border-t border-[var(--color-rule)] pt-2">
                <span>
                  <b>{c.label}</b> <span className="text-[var(--color-dim)]">{c.provider}{c.account ? ` · ${c.account}` : ""}{c.fields?.site ? ` · ${c.fields.site}.atlassian.net` : c.fields?.shop ? ` · ${c.fields.shop}.myshopify.com` : c.fields?.subdomain ? ` · ${c.fields.subdomain}.zendesk.com` : ""}{c.base_url ? ` · ${c.base_url}` : ""} · {c.auth_kind} · {c.status} · used {day(c.last_used_at)}</span>
                  <br />
                  <code className="text-xs">{c.id}</code>
                </span>
                <button className={quiet} disabled={busy} onClick={() => confirm(`Remove ${c.label}? Its credential is erased.`) && act(() => call(`/api/v1/connections/${c.id}`, "DELETE"), `${c.label} removed.`)}>
                  remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={card}>
        <h2 className="font-bold">Link an account</h2>
        <label className="block">
          provider{" "}
          <select
            className={input}
            value={form.provider}
            onChange={(e) => {
              setForm({ ...form, provider: e.target.value });
              setFields({});
            }}
          >
            <optgroup label="Paste a token">
              {withToken.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </optgroup>
            <optgroup label="Sign in">
              {signInOnly.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {!p.connectable ? " (coming soon)" : ""}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        {sel?.blurb && <p className="text-[var(--color-dim)]">{sel.blurb}</p>}
        {sel?.oauth === "enabled" && (
          <p>
            <a className={btn} href={`/api/v1/connections/oauth/start?provider=${sel.id}`}>
              sign in with {sel.name}
            </a>
          </p>
        )}
        {sel?.oauth === "coming soon" && <p className="text-[var(--color-dim)]">Sign-in with {sel.name} is coming soon.{sel.token ? " Use a token below meanwhile." : ""}</p>}
        {sel?.token && (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              act(async () => {
                await call("/api/v1/connections", "POST", {
                  provider: form.provider,
                  token: form.token,
                  label: form.label || undefined,
                  ...(form.provider === "http" ? { base_url: form.base_url, header: form.header || undefined } : {}),
                  ...(sel?.fields?.length ? { fields } : {}),
                });
                setForm({ ...form, token: "", label: "" });
                setFields({});
              }, "Linked. The token was checked and sealed; it will not be shown again.");
            }}
          >
            <p className="text-[var(--color-dim)]">
              {sel.token.hint}{" "}
              <a href={sel.token.docs} target="_blank" rel="noreferrer">
                create one at {docsHost(sel.token.docs)}
              </a>
            </p>
            {sel.fields.map((f) => (
              <input
                key={f.key}
                className={input}
                type={f.secret ? "password" : "text"}
                autoComplete="off"
                placeholder={`${f.label}${f.placeholder ? `: ${f.placeholder}` : ""}`}
                value={fields[f.key] ?? ""}
                onChange={(e) => setFields({ ...fields, [f.key]: e.target.value })}
                required={!f.optional}
              />
            ))}
            {form.provider === "http" && (
              <>
                <input className={input} placeholder="https://api.example.com/v1" value={form.base_url} onChange={(e) => setForm({ ...form, base_url: e.target.value })} required />
                <input className={input} placeholder="header (default: Authorization: Bearer)" value={form.header} onChange={(e) => setForm({ ...form, header: e.target.value })} />
              </>
            )}
            <input className={input} type="password" autoComplete="off" placeholder={sel.token.label} value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} required />
            <input className={input} placeholder="label (optional)" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />
            <button className={btn} disabled={busy || !form.token}>
              link
            </button>
          </form>
        )}
      </section>

      {settings && (
        <section className={card}>
          <h2 className="font-bold">Agent firewall (ThreatCrush)</h2>
          <p className="text-[var(--color-dim)]">
            Checks each tool call before it runs and its result before it is returned. Off by default.
          </p>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={settings.firewall} disabled={busy} onChange={(e) => act(() => call("/api/v1/tools/settings", "PUT", { firewall: e.target.checked }), e.target.checked ? "Firewall on." : "Firewall off.")} />
            firewall on
          </label>
          <div className="flex flex-wrap gap-4">
            <label>
              if ThreatCrush cannot answer, read tools:{" "}
              <select value={settings.fail_reads} onChange={(e) => act(() => call("/api/v1/tools/settings", "PUT", { fail_reads: e.target.value }))}>
                <option value="open">go through</option>
                <option value="closed">are blocked</option>
              </select>
            </label>
            <label>
              mutating tools:{" "}
              <select value={settings.fail_writes} onChange={(e) => act(() => call("/api/v1/tools/settings", "PUT", { fail_writes: e.target.value }))}>
                <option value="closed">are blocked</option>
                <option value="open">go through</option>
              </select>
            </label>
          </div>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              act(async () => {
                await call("/api/v1/tools/settings", "PUT", { threatcrush_key: tcKey || null });
                setTcKey("");
              }, tcKey ? "ThreatCrush key saved." : "ThreatCrush key removed.");
            }}
          >
            <input className={input} type="password" autoComplete="off" placeholder={settings.has_key ? "ThreatCrush key set (enter a new one to replace)" : "your ThreatCrush API key (optional)"} value={tcKey} onChange={(e) => setTcKey(e.target.value)} />
            <button className={quiet} disabled={busy}>
              {tcKey ? "save" : settings.has_key ? "remove" : "save"}
            </button>
          </form>
        </section>
      )}

      {calls && (
        <section className={card}>
          <h2 className="font-bold">Recent tool calls</h2>
          <p className="text-[var(--color-dim)]">Spent in the list below: ${calls.spent_usd.toFixed(4)}</p>
          {calls.data.length === 0 ? (
            <p className="text-[var(--color-dim)]">No calls yet.</p>
          ) : (
            <table className="w-full text-xs">
              <tbody>
                {calls.data.map((c) => (
                  <tr key={c.id} className="border-t border-[var(--color-rule)]">
                    <td className="py-1 pr-2 whitespace-nowrap">{day(c.created_at)}</td>
                    <td className="py-1 pr-2">
                      <code>{c.tool}</code>
                    </td>
                    <td className="py-1 pr-2">{c.via}</td>
                    <td className="py-1 pr-2">{c.status}</td>
                    <td className="py-1 pr-2">{c.free ? "free" : `$${c.cost_usd}`}</td>
                    <td className="py-1 pr-2">{c.verdict ?? ""}</td>
                    <td className="py-1">{c.duration_ms} ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      <p>
        <a href="/tools">tool catalog and pricing</a> · MCP URL for your account: <code>https://c0mpute.com/api/mcp/tools</code>
      </p>
    </div>
  );
}
