import { DashboardTabs } from "@/components/dashboard-tabs";
import { ScallionDashboard } from "./scallion-dashboard";

export const metadata = {
  title: "scallion — c0mpute",
  description: "Your Scallion bandwidth: free gigabytes left this month, what heavy use cost, and what your relays earned.",
  robots: { index: false },
};

export const dynamic = "force-dynamic";

export default function ScallionDashboardPage() {
  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-12 space-y-8">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">scallion</h1>
        <p className="comment">// free for normal use, pay per GB for heavy use; the relays that carry your traffic earn it</p>
        <DashboardTabs active="/dashboard/scallion" />
      </header>
      <ScallionDashboard />
    </div>
  );
}
