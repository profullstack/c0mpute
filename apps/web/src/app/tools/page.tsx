import type { Metadata } from "next";
import { CodeBlock } from "@/components/CodeBlock";
import { pageOg } from "@/lib/og";
import { env } from "@/lib/chat/server";
import { CONNECTION_PRICE_USD, FREE_CALLS_PER_DAY, publicTool, TOOLS } from "@/lib/tools/catalog";
import { TWOCAPTCHA_MARKUP } from "@/lib/tools/twocaptcha";
import { PROVIDERS, PROVIDER_IDS, providerStatus } from "@/lib/tools/providers";
import { TOOLKITS } from "@/lib/tools/toolkits/specs";

const title = "c0mpute tools: real tools your agent can use, run on our server";
const description =
  "GitHub, GitLab, Slack, Discord, Telegram, Notion, Linear, Jira, Confluence, Asana, Trello, ClickUp, Airtable, HubSpot, Shopify, Zendesk, Intercom, Cloudflare, Vercel, Sentry, PagerDuty, Mailchimp, Supabase, Todoist, Figma and any HTTPS API with your linked accounts, plus keyless instant tools (NicheDB, ThreatCrush reputation, r4ck, readm3). The credential never reaches the model. From chat completions, a REST call, the CLI or a per-account MCP URL. Pay per call.";

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical: "https://c0mpute.com/tools" },
  ...pageOg(title, description, "/tools"),
};

export const dynamic = "force-dynamic";

const usd = (n: number) => `$${n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
const priceOf = (t: { free: boolean; price_usd: number; tags: string[] }) => (t.free ? "free" : t.tags.includes("billed-as-chat") ? "as chat" : t.tags.includes("pass-through") ? `${TWOCAPTCHA_MARKUP}x cost, max ${usd(t.price_usd)}` : usd(t.price_usd));
const NETWORK = new Set<string>(TOOLKITS.map((k) => k.id));

export default function ToolsPage() {
  const tools = TOOLS.map((t) => publicTool(t, env));
  const providers = PROVIDER_IDS.map((id) => providerStatus(PROVIDERS[id], env));
  const groups = [...new Set(tools.map((t) => t.provider))].filter((g) => !NETWORK.has(g));
  return (
    <div className="max-w-4xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-3">
        <p className="comment">// c0mpute tools</p>
        <h1 className="text-2xl font-bold accent">Tools your agent can actually use</h1>
        <p className="leading-relaxed">
          Link GitHub, GitLab, Slack, Discord, Jira, Linear, Shopify, HubSpot, Cloudflare, Supabase (and 15 more) or any HTTPS API once. c0mpute keeps the credential encrypted and runs each tool call on
          its own server, so neither the model nor your client ever sees it. Keyless <em>instant</em> tools over our public services
          work with no linked account at all. Use them from <code>/v1/chat/completions</code> (the server runs the tool loop), a
          direct REST call, the CLI, or a per-account MCP URL.
        </p>
        <p>
          <a href="/account/connections" className="inline-block !border border-[var(--color-accent)] px-4 py-2 accent">
            link an account
          </a>{" "}
          <a href="/v1/tools" className="ml-2 text-sm">
            catalog as JSON
          </a>
        </p>
      </header>

      {TOOLKITS.map((k) => (
        <section key={k.id} className="space-y-3" id={k.id}>
          <h2 className="text-lg font-bold accent">{k.title}</h2>
          <p className="text-sm leading-6">{k.description}</p>
          <table className="w-full text-sm">
            <tbody>
              {tools
                .filter((t) => t.provider === k.id)
                .map((t) => (
                  <tr key={t.name} className="border-t border-[var(--color-rule)] align-top">
                    <td className="py-1 pr-3 whitespace-nowrap">
                      <code>{t.name}</code>
                    </td>
                    <td className="py-1 pr-3">{t.description}</td>
                    <td className="py-1 whitespace-nowrap accent">{priceOf(t)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
          {k.id === "profullstack" && (
            <>
              <p className="comment">// no key needed</p>
              <CodeBlock>{`curl https://c0mpute.com/v1/tools/execute -H "content-type: application/json" \\
  -d '{"tool":"profullstack.latest","args":{"product":"ThreatCrush","limit":5}}'
# in c0mpute chat these are on by default: ask "what's new on the ThreatCrush blog?"`}</CodeBlock>
            </>
          )}
        </section>
      ))}

      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">quickstart</h2>
        <p className="comment">// CLI</p>
        <CodeBlock>{`c0mpute chat login
c0mpute connections add github --token github_pat_...
c0mpute tools run nichedb.search '{"q":"bun"}'
c0mpute tools run github.list_repos`}</CodeBlock>
        <p className="comment">// chat completions: the server runs the tool loop</p>
        <CodeBlock>{`curl https://c0mpute.com/v1/chat/completions \\
  -H "Authorization: Bearer $C0MPUTE_API_KEY" -H "content-type: application/json" \\
  -d '{"model":"auto","messages":[{"role":"user","content":"Is 1.2.3.4 on any blocklist?"}],
       "c0mpute_tools":["threatcrush.*","nichedb.search"]}'
# -> choices[0].message.content + x_c0mpute_tools {steps, stopped, cost_usd, trace}`}</CodeBlock>
        <p className="comment">// one call, no model</p>
        <CodeBlock>{`curl https://c0mpute.com/v1/tools/execute \\
  -H "Authorization: Bearer $C0MPUTE_API_KEY" -H "content-type: application/json" \\
  -d '{"tool":"github.create_issue","args":{"owner":"me","repo":"app","title":"Bug"}}'`}</CodeBlock>
        <p className="comment">// MCP: exactly the tools your account can run</p>
        <CodeBlock>{`claude mcp add --transport http c0mpute-tools https://c0mpute.com/api/mcp/tools \\
  --header "Authorization: Bearer $C0MPUTE_API_KEY"
# narrow it: https://c0mpute.com/api/mcp/tools?tools=github.*,nichedb.search&tag=read`}</CodeBlock>
        <p className="text-sm text-[var(--color-dim)]">
          Get a <code>c0k_</code> key at <a href="/account">/account</a>. MCP clients that sign in with OAuth can use the URL without a key.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">pricing</h2>
        <ul className="list-disc pl-6 text-sm leading-6">
          <li>The c0mpute and Profullstack network tools are free (c0mpute.ask is billed like a chat turn) and do not count against the daily free calls.</li>
          <li>captcha-buster.solve (reCAPTCHA, hCaptcha, Turnstile and hard image captchas) uses 2Captcha unless you say otherwise: three times what 2Captcha charges for that solve, no free calls. It is not included by <code>c0mpute_tools: true</code>; name it to use it.</li>
          <li>To solve on your own CapSolver or NopeCHA account, link your key at <a href="/account/connections">/account/connections</a> and pass <code>provider: &quot;capsolver&quot;</code> or <code>&quot;nopecha&quot;</code>. They bill you for the solve; we charge the linked-account price. For an app, make a key that only solves captchas: <code>POST /api/v1/keys</code> with <code>{'{"tool":"captcha-buster"}'}</code>.</li>
          <li>The first {FREE_CALLS_PER_DAY} successful tool calls each UTC day are free per c0mpute account, shared across that account&apos;s API keys and MCP sessions.</li>
          <li>A linked-account call (any linked provider, or http.request): {usd(CONNECTION_PRICE_USD)}.</li>
          <li>Instant tools: our cost plus 20% (prices below).</li>
          <li>Billed to your c0mpute balance only when a call succeeds. Add credit at <a href="/checkout">/checkout</a> (CoinPay).</li>
          <li>
            No account? Instant tools take x402 per call: <code>POST /v1/tools/execute</code> answers 402 with the offer; pay it with
            USDC through CoinPay and retry with <code>X-PAYMENT</code>.
          </li>
        </ul>
      </section>

      <section className="space-y-3" id="catalog">
        <h2 className="text-lg font-bold accent">providers</h2>
        {groups.map((g) => (
          <div key={g} className="space-y-1">
            <h3 className="font-bold">{g}</h3>
            <table className="w-full text-sm">
              <tbody>
                {tools
                  .filter((t) => t.provider === g)
                  .map((t) => (
                    <tr key={t.name} className="border-t border-[var(--color-rule)] align-top">
                      <td className="py-1 pr-3 whitespace-nowrap">
                        <code>{t.name}</code>
                      </td>
                      <td className="py-1 pr-3">
                        {t.description}
                        {t.status !== "available" && <span className="text-[var(--color-dim)]"> (coming soon)</span>}
                      </td>
                      <td className="py-1 pr-3 whitespace-nowrap text-[var(--color-dim)]">{t.needs_connection ? "linked account" : "instant"}</td>
                      <td className="py-1 whitespace-nowrap">{priceOf(t)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        ))}
      </section>

      <section className="space-y-3" id="http">
        <h2 className="text-lg font-bold accent">linked accounts</h2>
        <ul className="text-sm leading-6 space-y-1">
          {providers.map((p) => (
            <li key={p.id}>
              <b>{p.name}</b>: {p.token ? `${p.token.label}` : "no token option"}
              {p.oauth ? `; sign-in with OAuth ${p.oauth === "enabled" ? "available" : "coming soon"}` : ""}
            </li>
          ))}
        </ul>
        <p className="text-sm leading-6">
          Generic http connections take a base URL (https, a public host) and a credential (bearer, or any header such as{" "}
          <code>x-api-key</code>). <code>http.request</code> can only reach paths under that base, private addresses are refused, and the
          credential never follows a redirect off it. Up to 10 connections per provider.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">agent firewall</h2>
        <p className="text-sm leading-6">
          Turn on the ThreatCrush agent firewall in <a href="/account/connections">your connections</a> and every call is checked before it
          runs and its result before it comes back: blocked calls return <code>blocked by policy: …</code> to the model, redacted results
          replace the original. If the firewall cannot answer, read tools go through and mutating tools are blocked, unless you choose
          otherwise. Every call is in your audit log (<code>GET /api/v1/tools/usage</code>), with secrets stripped.
        </p>
      </section>
    </div>
  );
}
