import { ConnectionsApp } from "./connections-app";

export const metadata = {
  title: "linked accounts — c0mpute",
  description: "Link GitHub, Slack, Notion, Google or any HTTPS API to c0mpute tools; see your tool calls and the agent firewall.",
  robots: { index: false },
};

export const dynamic = "force-dynamic";

export default async function ConnectionsPage({ searchParams }: { searchParams: Promise<{ connected?: string; error?: string }> }) {
  const sp = await searchParams;
  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-12 space-y-8">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">linked accounts</h1>
        <p className="comment">// credentials for c0mpute tools: sealed on our server, never shown to a model or a client</p>
      </header>
      <ConnectionsApp connected={sp.connected ?? null} error={sp.error ?? null} />
    </div>
  );
}
