import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { DashboardTabs } from "@/components/dashboard-tabs";
import { currentUser, siteUrl } from "@/lib/chat/server";
import { AutoEarnDashboard } from "./auto-earn-dashboard";

export const metadata = {
  title: "Auto Earn: budget, routes and earnings | c0mpute",
  description: "What Auto Earn may spend, which market routes you approved, what your nodes decided and what they earned.",
  robots: { index: false },
};

export const dynamic = "force-dynamic";

/** The signed-in person, read on the server from the session cookie only (same as /dashboard/earnings). */
async function signedIn() {
  const h = await headers();
  return currentUser(new Request(`${siteUrl()}/dashboard/auto-earn`, { headers: { cookie: h.get("cookie") ?? "" } }));
}

export default async function AutoEarnPage() {
  if (!(await signedIn())) redirect(`/signin?next=${encodeURIComponent("/dashboard/auto-earn")}`);
  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-12 space-y-8">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">Auto Earn</h1>
        <p className="comment">// rent capacity from other markets when it pays, sell your idle capacity to them, inside a budget you set</p>
        <DashboardTabs active="/dashboard/auto-earn" />
      </header>
      <AutoEarnDashboard />
    </div>
  );
}
