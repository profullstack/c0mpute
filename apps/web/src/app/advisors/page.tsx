import type { Metadata } from "next";
import Link from "next/link";
import { pageOg } from "@/lib/og";
import { ADVISORS } from "@/lib/advisor";
import { COMMANDS, commandUsage } from "@/lib/chat/command-registry";

// The advisors index: one card per pack of prompt commands (lib/advisor.ts
// ADVISORS), each with its commands from commands/*.md.

const TITLE = "Agentic Advisors";
const DESC =
  "AI advisors for finance, marketing and content creation on the c0mpute network: slash commands in c0mpute chat, the CLI, the API and MCP that work from your own data and show their work.";

export const metadata: Metadata = {
  title: `${TITLE} — c0mpute`,
  description: DESC,
  alternates: { canonical: "https://c0mpute.com/advisors" },
  ...pageOg(TITLE, DESC, "/advisors"),
};

export default function AdvisorsPage() {
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-16 space-y-10 text-sm leading-7">
      <header className="space-y-3">
        <p className="comment">// c0mpute advisors</p>
        <h1 className="text-2xl font-bold accent">{TITLE}</h1>
        <p className="leading-relaxed">
          Each advisor is a set of slash commands in <Link href="/chat">c0mpute chat</Link>. Type the command, add your
          question or paste your data, and an open-weight model on the network answers with the steps it took. The same
          commands work from the CLI, the OpenAI-compatible API and MCP.
        </p>
      </header>

      <div className="space-y-6">
        {ADVISORS.map((a) => {
          const pack = COMMANDS.filter((c) => c.pack === a.pack);
          return (
            <section key={a.pack} className="border border-[var(--color-rule)] rounded-lg p-5 space-y-3 bg-[var(--color-card)]">
              <h2 className="text-lg font-bold">
                <Link href={a.path} className="accent">
                  {a.title}
                </Link>
              </h2>
              <p>{a.desc}</p>
              <p className="text-[var(--color-dim)] break-words">
                {pack.map((c, i) => (
                  <span key={c.name}>
                    {i ? " · " : ""}
                    <code title={c.description}>{commandUsage(c)}</code>
                  </span>
                ))}
              </p>
              <p>
                <Link href={a.path}>
                  <span aria-hidden="true">→ </span>
                  {a.title.replace("Agentic Advisor: ", "")} advisor: commands, data and setup
                </Link>
              </p>
            </section>
          );
        })}
      </div>

      <section className="space-y-2">
        <h2 className="font-semibold">[ also on c0mpute ]</h2>
        <ul className="list-disc pl-5 space-y-1">
          <li>
            <Link href="/experts">Experts</Link>: ask a security analyst, sales coach, automation engineer, or get legal
            and tax information.
          </li>
          <li>
            <Link href="/rent/marketer">Rent-a-marketer</Link>, <Link href="/rent/builder">rent-a-builder</Link> and{" "}
            <Link href="/rent/dbadmin">rent-a-dbadmin</Link>: AI workers that do the job over days.
          </li>
        </ul>
      </section>

      <p className="text-xs text-[var(--color-dim)] border-t border-[var(--color-rule)] pt-4">
        Answers are written by AI models on peer nodes and can be wrong. Finance answers are analysis, not financial,
        tax or legal advice; marketing and creator answers are drafts to check before you publish or post.
      </p>
    </div>
  );
}
