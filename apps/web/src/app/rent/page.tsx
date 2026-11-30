import { PRICE_USD_PER_DAY } from "@/lib/rentals/service";
import { RentPanel } from "./rent-panel";
import { Aup, KindCard, OtherWays } from "./rent-info";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "rent a shell or a desktop by the day — c0mpute",
  description: `Rent a Linux shell (SSH with your key) or a Linux desktop in your browser for $${PRICE_USD_PER_DAY} a day, paid from your c0mpute balance with CoinPay. Up in a minute or two, from the web, the CLI, the API or MCP.`,
  alternates: { canonical: "https://c0mpute.com/rent" },
};

export default function RentPage() {
  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-10">
      <header className="space-y-3 max-w-3xl">
        <h1 className="text-2xl font-bold accent">rent</h1>
        <p className="comment">// a Linux box by the day: a shell you SSH into, or a desktop in your browser</p>
        <p className="text-sm leading-7">
          <strong className="accent">${PRICE_USD_PER_DAY} a day</strong>, 1 to 30 days, paid from your c0mpute balance (top it up with CoinPay; no subscription, nothing renews by
          itself). You are charged when the box is up, never for one that did not start.
        </p>
      </header>
      <ul className="gallery-grid subgrid-cards" style={{ ["--card-rows" as string]: 4 }}>
        <KindCard kind="shell" />
        <KindCard kind="desktop" />
      </ul>
      <div className="max-w-3xl">
        <RentPanel price={PRICE_USD_PER_DAY} next="/rent" />
      </div>
      <OtherWays />
      <Aup />
    </div>
  );
}
