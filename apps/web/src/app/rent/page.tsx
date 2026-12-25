import Link from "next/link";
import { BookCallout } from "@/components/book-callout";
import { macPriceUsdPerDay, PRICE_USD_PER_DAY, W3BS_PRICE_USD_PER_DAY } from "@/lib/rentals/service";
import { rentalsService } from "@/lib/rentals/server";
import { RentPanel } from "./rent-panel";
import { Aup, KindCard, OtherWays } from "./rent-info";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "rent a shell by the day or a desktop by the minute — c0mpute",
  description: `Rent a Linux shell (SSH with your key) for $${PRICE_USD_PER_DAY} a day, a Linux desktop in your browser that is free for 2 hours every day and then from $0.20 an hour, or a W3BS OS box for $${W3BS_PRICE_USD_PER_DAY} a day, paid from your c0mpute balance with CoinPay. Up in a minute or two, from the web, the CLI, the API or MCP.`,
  alternates: { canonical: "https://c0mpute.com/rent" },
};

export default async function RentPage() {
  const mac = await rentalsService()
    .macStatus()
    .catch(() => ({ available: false, price_usd_per_day: macPriceUsdPerDay(undefined) }));
  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-10">
      <header className="space-y-3 max-w-3xl">
        <h1 className="text-2xl font-bold accent">rent</h1>
        <p className="comment">// a shell you SSH into by the day, or a desktop in your browser that is free for 2 hours a day</p>
        <p className="text-sm leading-7">
          A shell is <strong className="accent">${PRICE_USD_PER_DAY} a day</strong>, 1 to 30 days, paid from your c0mpute balance (top it up with CoinPay; no subscription, nothing renews by
          itself). You are charged when the box is up, never for one that did not start. A desktop is <strong className="accent">free for 2 hours every day</strong>, then from $0.20 an hour, billed by the 5 minutes.
        </p>
        <p className="text-sm leading-7">
          Or a <a href="/rent/w3bs">W3BS OS box</a> for <strong className="accent">${W3BS_PRICE_USD_PER_DAY} a day</strong>: SSH into{" "}
          <a href="https://w3bs.org/os">W3BS OS</a> (zsh, the w3bs CLI, node, git) and install any package from w3bs.org/packages.
        </p>
        <p className="text-sm leading-7">
          Need a GPU? <a href="/rent/gpu">Rent a cloud GPU box by the hour</a> (RTX, A100, H100) and SSH in with your own key.
        </p>
        <p className="text-sm leading-7">
          Need just a browser? <a href="/rent/browser">A remote TronBrowser by the minute</a>: watch and drive it from any device, share a live view, or script it over CDP.
        </p>
        <p className="text-sm leading-7">
          See <Link href="/rent/active">what is rented right now</Link>.
        </p>
      </header>
      <ul className="gallery-grid subgrid-cards" style={{ ["--card-rows" as string]: 4 }}>
        <KindCard kind="shell" />
        <KindCard kind="desktop" />
        <KindCard kind="w3bs" price={W3BS_PRICE_USD_PER_DAY} />
        <KindCard kind="mac" price={mac.price_usd_per_day} note={mac.available ? "2x cost · a Mac is free" : "2x cost · waitlist"} />
        <li className="gallery-card subgrid-card squircle">
          <h2 className="font-bold text-base">
            <Link href="/rent/marketer" className="!border-0 text-[var(--color-fg)] hover:text-[var(--color-accent)]">
              Rent-a-marketer
            </Link>
          </h2>
          <p className="text-sm leading-6">An AI marketer that reads your site, posts to Bluesky and Mastodon on a schedule, and reports every run.</p>
          <p className="text-xs text-[var(--color-dim)]">Runs on the c0mpute network, hand-off cards for X, LinkedIn, Reddit, HN</p>
          <p className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>
              <strong className="accent">2x cost</strong> · your spend cap
            </span>
            <Link href="/rent/marketer">
              <span aria-hidden="true">→ </span>rent a marketer
            </Link>
          </p>
        </li>
        <li className="gallery-card subgrid-card squircle">
          <h2 className="font-bold text-base">
            <Link href="/rent/builder" className="!border-0 text-[var(--color-fg)] hover:text-[var(--color-accent)]">
              Rent-a-builder
            </Link>
          </h2>
          <p className="text-sm leading-6">An AI developer that plans your web app, writes and tests it in a sandbox, deploys it and hands you the source.</p>
          <p className="text-xs text-[var(--color-dim)]">Models on the c0mpute network, checks on our exec hosts, c0mpute hosting</p>
          <p className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>
              <strong className="accent">2x cost</strong> · your spend cap
            </span>
            <Link href="/rent/builder">
              <span aria-hidden="true">→ </span>rent a builder
            </Link>
          </p>
        </li>
        <li className="gallery-card subgrid-card squircle">
          <h2 className="font-bold text-base">
            <Link href="/doofbox" className="!border-0 text-[var(--color-fg)] hover:text-[var(--color-accent)]">
              Doofbox
            </Link>
          </h2>
          <p className="text-sm leading-6">Own the hardware instead: a refurbished GPU box we build and deploy as a c0mpute node on your account.</p>
          <p className="text-xs text-[var(--color-dim)]">Pick a budget or the parts; eBay, Amazon Renewed, Newegg refurbished</p>
          <p className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>
              <strong className="accent">2x parts</strong> · you keep 95%
            </span>
            <Link href="/doofbox">
              <span aria-hidden="true">→ </span>build a doofbox
            </Link>
          </p>
        </li>
        <li className="gallery-card subgrid-card squircle">
          <h2 className="font-bold text-base">
            <Link href="/rent/dbadmin" className="!border-0 text-[var(--color-fg)] hover:text-[var(--color-accent)]">
              Rent-a-dbadmin
            </Link>
          </h2>
          <p className="text-sm leading-6">An AI Postgres DBA: a read-only health check on a schedule, ranked findings, the exact SQL to fix each one.</p>
          <p className="text-xs text-[var(--color-dim)]">Probe on a sandboxed exec host, review by a model on the network</p>
          <p className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>
              <strong className="accent">usage + 5%</strong> · about a cent a check
            </span>
            <Link href="/rent/dbadmin">
              <span aria-hidden="true">→ </span>rent a dbadmin
            </Link>
          </p>
        </li>
      </ul>
      <div className="max-w-3xl">
        <RentPanel price={PRICE_USD_PER_DAY} prices={{ w3bs: W3BS_PRICE_USD_PER_DAY }} next="/rent" />
      </div>
      <BookCallout source="rent" />
      <OtherWays />
      <Aup />
    </div>
  );
}
