import { PRICE_USD_PER_DAY } from "@/lib/rentals/service";
import { RentPanel } from "../rent-panel";
import { Aup, OtherWays } from "../rent-info";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "rent-a-desktop: a Linux desktop in your browser, 2 hours free a day — c0mpute",
  description: `A full Linux desktop (Debian + Xfce) on your phone or in any browser, reached over the c0mpute network. 2 hours free every day, then pay as you go from $0.20 an hour, billed by the 5 minutes from your c0mpute balance (CoinPay). 2 vCPU, 4 GiB RAM, up in a minute or two.`,
  alternates: { canonical: "https://c0mpute.com/rent/desktop" },
};

export default function RentDesktopPage() {
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">rent-a-desktop</h1>
        <p className="comment">// a Linux desktop in a browser tab: 2 hours free a day, then pay as you go</p>
        <p className="text-sm leading-7">
          Debian with Xfce, a browser and a terminal. Open it from the link on your phone or in any browser (the <a href="/desktop">c0mpute desktop</a> app, installable), or with any VNC client through <code>c0mpute rent connect</code>. Its VNC port is never on the internet: you reach it over the c0mpute network.
          2 vCPU, 4 GiB RAM. <strong className="accent">2 hours free every day</strong>, then from $0.20 an hour, billed by the 5 minutes at the rate of the cheapest host that is ready. You set how long it may run and can raise that while it runs. Good for a clean browser
          somewhere else, testing a site from another IP, or a desktop you can reach from any machine.
        </p>
        <p className="text-sm leading-7" id="vm">
          <strong className="accent">Pick your desktop and get root.</strong> Choose GNOME, KDE Plasma or Xfce and
          you get a whole virtual machine of your own (Debian 13), logged in as a normal user named after your
          account, with passwordless sudo: install anything, run services, break it and start a new one. Same free
          minutes and the same hourly rate. From the terminal: <code>c0mpute rent desktop --desktop kde</code>. A
          VM needs a host with virtualization, so the picker below lists the desktops that are ready right now;
          the standard Xfce desktop (no root) is always there.
        </p>
      </header>
      <RentPanel kind="desktop" price={PRICE_USD_PER_DAY} next="/rent/desktop" />
      <OtherWays kind="desktop" />
      <Aup />
    </div>
  );
}
