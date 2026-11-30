import { PRICE_USD_PER_DAY } from "@/lib/rentals/service";
import { RentPanel } from "../rent-panel";
import { Aup, OtherWays } from "../rent-info";

export const dynamic = "force-dynamic";

export const metadata = {
  title: `rent-a-desktop: a Linux desktop in your browser for $${PRICE_USD_PER_DAY}/day — c0mpute`,
  description: `A full Linux desktop (Debian + Xfce) on your phone or in any browser, reached over the c0mpute network, $${PRICE_USD_PER_DAY} a day from your c0mpute balance (CoinPay). 2 vCPU, 4 GiB RAM, up in a minute or two.`,
  alternates: { canonical: "https://c0mpute.com/rent/desktop" },
};

export default function RentDesktopPage() {
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">rent-a-desktop</h1>
        <p className="comment">// a Linux desktop in a browser tab, by the day</p>
        <p className="text-sm leading-7">
          Debian with Xfce, a browser and a terminal. Open it from the link on your phone or in any browser (the <a href="/desktop">c0mpute desktop</a> app, installable), or with any VNC client through <code>c0mpute rent connect</code>. Its VNC port is never on the internet: you reach it over the c0mpute network.
          2 vCPU, 4 GiB RAM. <strong className="accent">${PRICE_USD_PER_DAY}/day</strong>, 1 to 30 days, extendable while it runs. Good for a clean browser
          somewhere else, testing a site from another IP, or a desktop you can reach from any machine.
        </p>
      </header>
      <RentPanel kind="desktop" price={PRICE_USD_PER_DAY} next="/rent/desktop" />
      <OtherWays kind="desktop" />
      <Aup />
    </div>
  );
}
