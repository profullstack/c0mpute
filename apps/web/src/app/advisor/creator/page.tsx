import type { Metadata } from "next";
import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";
import { pageOg } from "@/lib/og";
import { installLine, sanitizeRef } from "@/lib/nodes";
import { advisorLink, DEFAULT_REF, referralLink } from "@/lib/advisor";
import { COMMANDS, commandUsage, CREATOR_NOTE } from "@/lib/chat/command-registry";

// Agentic Advisor: Creator — the creator pack of prompt commands
// (commands/*.md, pack: creator) on c0mpute chat, its CLI, API and MCP:
// /shorts, /carousel, /article, /siteaudit, /aicheck, /replies.
// ?ref=<handle> carries a referral handle from the person who shared the link
// (the existing /r/<code> program).

const TITLE = "Agentic Advisor: Creator";
const DESC =
  "Vertical shorts picked from a long video's transcript, photo carousels, SEO articles scored out of 100, site audits for search and AI answers, AI-tell checks and replies in your own voice. Slash commands in c0mpute chat, the CLI, the API and MCP.";

export const metadata: Metadata = {
  title: `${TITLE} — c0mpute`,
  description: DESC,
  alternates: { canonical: "https://c0mpute.com/advisor/creator" },
  ...pageOg(TITLE, DESC, "/advisor/creator"),
};

type Props = { searchParams: Promise<{ ref?: string }> };

export default async function AdvisorCreatorPage({ searchParams }: Props) {
  const ref = sanitizeRef((await searchParams).ref);
  const handle = ref ?? DEFAULT_REF;
  const pack = COMMANDS.filter((c) => c.pack === "creator");

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-16 space-y-10 text-sm leading-7">
      <header className="space-y-3">
        {ref ? <p className="comment">// shared by {ref}</p> : null}
        <h1 className="text-2xl font-bold accent">{TITLE}</h1>
        <p className="leading-relaxed">
          The jobs people pay a monthly content-tool bill for, as slash commands. Paste a podcast transcript and get
          the clips worth cutting, with the exact timestamps and the ffmpeg commands to render them. Describe a post
          and get a photo carousel slide by slide. Give it a keyword and get an article scored out of 100, or a URL
          and get a ranked audit of what to fix. It runs on open-weight models on the c0mpute peer-to-peer network,
          and it never posts or publishes for you.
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
          Example: <code>/shorts</code> followed by a pasted SRT, <code>/carousel 5 mistakes first-time renters make</code>,{" "}
          <code>/article self-hosted git for small teams</code> or <code>/siteaudit https://example.com</code>. Follow-up
          questions keep the command&apos;s instructions, so you can say &quot;make clip 2 shorter&quot; or &quot;render
          the slides as HTML&quot;.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="font-semibold">[ what it works from ]</h2>
        <ul className="list-disc pl-5 space-y-1">
          <li>
            What you type or paste: a transcript with timestamps, your draft, a few of your own posts for your voice,
            the posts you might reply to. <code>/shorts</code> needs real timestamps and asks for them rather than
            guessing.
          </li>
          <li>
            c0mpute tools and your chat plugins. <code>/siteaudit</code> reads pages with the fetch tools when the model
            has them; a publishing plugin (WordPress, Ghost, Notion, Shopify, HubSpot) lets <code>/article</code> save
            a draft; a posting plugin such as myna lets <code>/replies</code> save drafts. Add any remote MCP server
            with <code>/plugin add &lt;url&gt;</code> in <Link href="/chat">chat</Link>.
          </li>
          <li>
            The network for the heavy part: render <code>/shorts</code> clips locally with the ffmpeg commands it
            writes or with <code>c0mpute transcode submit</code>, and publish a rendered <code>/carousel</code> page
            with <code>/push</code>.
          </li>
          <li>
            It does not post, publish or follow anyone. Any plugin tool that would is held for your yes on the exact
            text. It has no ranking, traffic or backlink data unless a plugin supplies it.
          </li>
        </ul>
      </section>

      <section id="install" className="space-y-3">
        <h2 className="font-semibold">[ everywhere you work ]</h2>
        <p className="comment">// web: type / in the chat box for the list</p>
        <p className="comment">// CLI</p>
        <CodeBlock>{`$ c0mpute chat login\n$ c0mpute chat "/carousel 5 mistakes first-time renters make"\n$ c0mpute chat "/aicheck $(cat draft.md)"`}</CodeBlock>
        <p className="comment">// OpenAI-compatible API: the server expands the command</p>
        <CodeBlock>{`$ curl https://c0mpute.com/v1/chat/completions \\\n    -H "authorization: Bearer $C0MPUTE_API_KEY" -H "content-type: application/json" \\\n    -d '{"model":"auto","messages":[{"role":"user","content":"/article self-hosted git for small teams"}]}'`}</CodeBlock>
        <p className="comment">// MCP: the chat tool accepts the commands; list them at /api/v1/chat/commands</p>
        <CodeBlock>{`$ claude mcp add --transport http c0mpute https://c0mpute.com/api/mcp`}</CodeBlock>
      </section>

      <section className="space-y-3">
        <h2 className="font-semibold">[ more help ]</h2>
        <ul className="list-disc pl-5 space-y-1">
          <li>
            <Link href="/advisor/marketing">Agentic Advisor: Marketing</Link>: positioning, campaign plans, launch posts
            and keyword advice for a page.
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
        <CodeBlock>{advisorLink(handle, "creator")}</CodeBlock>
        <p className="text-[var(--color-dim)]">
          Run a node from this link (same referral): <code>{installLine(handle)}</code> · <a href={referralLink(handle)}>{referralLink(handle)}</a>
        </p>
      </section>

      <p className="text-xs text-[var(--color-dim)] border-t border-[var(--color-rule)] pt-4">
        {CREATOR_NOTE} Answers are written by AI models on peer nodes and can be wrong. The AI-tell score is a style
        check, not proof of who wrote a text. Clip only video you have the rights to, and credit stock photographers
        as their licence asks.
      </p>
    </div>
  );
}
