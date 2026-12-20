import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { DashboardTabs } from "@/components/dashboard-tabs";
import { currentUser, siteUrl } from "@/lib/chat/server";
import { EarningsPnl } from "./earnings-pnl";

export const metadata = {
  title: "earnings: cost, revenue, profit or loss | c0mpute",
  description: "What your nodes cost, what other buyers paid them, what you bought yourself, and the profit or loss that leaves.",
  robots: { index: false },
};

export const dynamic = "force-dynamic";

/** The signed-in person, read on the server from the session cookie only (same as /checkout). */
async function signedIn() {
  const h = await headers();
  return currentUser(new Request(`${siteUrl()}/dashboard/earnings`, { headers: { cookie: h.get("cookie") ?? "" } }));
}

export default async function EarningsPage() {
  if (!(await signedIn())) redirect(`/signin?next=${encodeURIComponent("/dashboard/earnings")}`);
  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-12 space-y-8">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">earnings</h1>
        <p className="comment">// cost, revenue and profit or loss, for your nodes and for what you buy</p>
        <DashboardTabs active="/dashboard/earnings" />
      </header>
      <EarningsPnl />
    </div>
  );
}
