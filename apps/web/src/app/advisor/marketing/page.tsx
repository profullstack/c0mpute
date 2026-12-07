import type { Metadata } from "next";
import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";
import { pageOg } from "@/lib/og";
import { installLine, sanitizeRef } from "@/lib/nodes";
import { advisorLink, DEFAULT_REF, referralLink } from "@/lib/advisor";
import { COMMANDS, commandUsage, MARKETING_NOTE } from "@/lib/chat/command-registry";

// Agentic Advisor: Marketing — the marketing pack of prompt commands
// (commands/*.md, pack: marketing) on c0mpute chat, its CLI, API and MCP.
// ?ref=<handle> carries a referral handle from the person who shared the link
// (the existing /r/<code> program).

const TITLE = "Agentic Advisor: Marketing";
const DESC =
  "Positioning, campaign plans, social posts, search advice, email sequences, funnel numbers and competitor comparisons for your product, drafted by open models on the c0mpute network. Slash commands in c0mpute chat, the CLI, the API and MCP.";

export const metadata: Metadata = {
  title: `${TITLE} — c0mpute`,
  description: DESC,
  alternates: { canonical: "https://c0mpute.com/advisor/marketing" },
  ...pageOg(TITLE, DESC, "/advisor/marketing"),
};

type Props = { searchParams: Promise<{ ref?: string }> };

export default async function AdvisorMarketingPage({ searchParams }: Props) {
  const ref = sanitizeRef((await searchParams).ref);
  const handle = ref ?? DEFAULT_REF;
  const pack = COMMANDS.filter((c) => c.pack === "marketing");

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-16 space-y-10 text-sm leading-7">
      <header className="space-y-3">
        {ref ? <p className="comment">// shared by {ref}</p> : null}
        <h1 className="text-2xl font-bold accent">{TITLE}</h1>
        <p className="leading-relaxed">
          Tell it what you sell and who buys it. The advisor writes the positioning, plans a campaign week by week,
          drafts the posts and emails, and reads your funnel numbers to find where people drop off. It works from what
          you give it and marks what it does not know, so a draft never arrives with made-up customers or statistics.
          It runs on open-weight models on the c0mpute peer-to-peer network.
        </p>
        <div className="flex flex-wrap gap-3 pt-2">
          <Link href="/chat" className="border border-[var(--color-accent)] px-4 py-2 accent no-underline hover:bg-[var(--color-accent-dim)]">
            open c0mpute chat and type /
          </Link>
          <a href="#install" className="border border-[var(--color-rule)] px-4 py-2 no-underline">
            CLI, API, MCP
          </a>
        </div>
      </header>

      <section className="space-y-3">
        <h2 className="font-semibold">[ commands ]</h2>
        <div className="overflow-x-auto">
          <table className="border-collapse w-full">
            <tbody>
              {pack.map((c) => (
                <tr key={c.name} className="border-b border-[var(--color-rule)] align-top">
                  <td className="py-2 pr-4 whitespace-nowrap accent">
                    <code>{commandUsage(c)}</code>
                  </td>
                  <td className="py-2">{c.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-[var(--color-dim)]">
          Example: <code>/positioning invoicing app for freelance designers</code>,{" "}
          <code>/campaign 200 trial signups by the end of next month</code>, or <code>/funnel</code> followed by a
          pasted CSV of visits, signups and paid accounts. Follow-up questions keep the command&apos;s instructions, so
          you can say &quot;shorter&quot; or &quot;now for LinkedIn only&quot;.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="font-semibold">[ what it works from ]</h2>
        <ul className="list-disc pl-5 space-y-1">
          <li>
            What you type or paste: a product description, the text of a page, last month&apos;s numbers, a CSV. For a
            page on the web, paste its text; the advisor says so when it was given a link it could not read.
          </li>
          <li>
            Your chat plugins. Any remote MCP server can be a plugin (<code>/plugin add &lt;url&gt;</code> in{" "}
            <Link href="/chat">chat</Link>): an analytics or database server for <code>/funnel</code>, a social
            posting tool for <code>/posts</code>. Find scanned plugins in the <Link href="/store">plugin store</Link>.
          </li>
          <li>
            It does not publish. Posts and emails come back as drafts for you to copy; any plugin tool that would send
            or post something is held for your explicit approval.
          </li>
          <li>
            It does not have search volumes, ad prices or your competitors&apos; current pricing unless a plugin or
            you supply them. Where a figure is missing you get a marked placeholder, not a guess.
          </li>
        </ul>
      </section>

      <section id="install" className="space-y-3">
        <h2 className="font-semibold">[ everywhere you work ]</h2>
        <p className="comment">// web: type / in the chat box for the list</p>
        <p className="comment">// CLI</p>
        <CodeBlock>{`$ c0mpute chat login\n$ c0mpute chat "/positioning invoicing app for freelance designers"\n$ c0mpute chat "/emails welcome sequence for new trial accounts"`}</CodeBlock>
        <p className="comment">// OpenAI-compatible API: the server expands the command</p>
        <CodeBlock>{`$ curl https://c0mpute.com/v1/chat/completions \\\n    -H "authorization: Bearer $C0MPUTE_API_KEY" -H "content-type: application/json" \\\n    -d '{"model":"auto","messages":[{"role":"user","content":"/funnel\\nstep,count\\nvisits,4200\\nsignups,310\\npaid,22"}]}'`}</CodeBlock>
        <p className="comment">// MCP: the chat tool accepts the commands; list them at /api/v1/chat/commands</p>
        <CodeBlock>{`$ claude mcp add --transport http c0mpute https://c0mpute.com/api/mcp`}</CodeBlock>
      </section>

      <section className="space-y-3">
        <h2 className="font-semibold">[ more help ]</h2>
        <ul className="list-disc pl-5 space-y-1">
          <li>
            <Link href="/advisor/finance">Agentic Advisor: Finance</Link>: cash flow, runway and P&amp;L from your own
            accounts, for the budget side of a campaign.
          </li>
          <li>
            <Link href="/rent/marketer">Rent-a-marketer</Link>: an AI marketer that does the work over days, not one
            answer at a time.
          </li>
          <li>
            <Link href="/advisors">All advisors</Link>.
          </li>
        </ul>
      </section>

      <section className="space-y-3">
        <h2 className="font-semibold">[ earn by sharing ]</h2>
        <p>
          Every link to the advisor carries a referral handle. Shared answers end with &quot;Drafted on c0mpute&quot; and
          the link. With a referral code from <Link href="/dashboard/refer">dashboard/refer</Link>, you earn 50% of our
          5% fee on what the people you refer spend (2.5% of their spend), and 5% of our fee on paid jobs served by
          nodes you refer. It comes out of our cut: the people you refer pay the normal price and operators keep their
          share. A person counts as referred when they create their account from your link. This is a share of fees
          actually collected, not a promise of any income.
        </p>
        <CodeBlock>{advisorLink(handle, "marketing")}</CodeBlock>
        <p className="text-[var(--color-dim)]">
          Run a node from this link (same referral): <code>{installLine(handle)}</code> · <a href={referralLink(handle)}>{referralLink(handle)}</a>
        </p>
      </section>

      <p className="text-xs text-[var(--color-dim)] border-t border-[var(--color-rule)] pt-4">
        {MARKETING_NOTE} Answers are written by AI models on peer nodes and can be wrong. Marketing email needs the
        recipient&apos;s consent and a working unsubscribe link, and comparisons with named competitors should be
        checked against their current pages before you publish.
      </p>
    </div>
  );
}
