import { DashboardTabs } from "@/components/dashboard-tabs";
import { FleetLive } from "./fleet-live";

export const metadata = {
  title: "fleet, live — c0mpute",
  description: "Your c0mpute machines right now: who is working, every job as it finishes, who it was for and what it was worth.",
  robots: { index: false },
};

export const dynamic = "force-dynamic";

export default function FleetPage() {
  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-12 space-y-8">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">fleet, live</h1>
        <p className="comment">// every job your machines finish, as it happens</p>
        <DashboardTabs active="/fleet" />
      </header>
      <FleetLive />
    </div>
  );
}
