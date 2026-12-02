import { W3BS_PRICE_USD_PER_DAY } from "@/lib/rentals/service";
import { RentPanel } from "../rent-panel";
import { Aup, OtherWays } from "../rent-info";

export const dynamic = "force-dynamic";

export const metadata = {
  title: `rent a W3BS OS box over SSH for $${W3BS_PRICE_USD_PER_DAY}/day — c0mpute`,
  description: `A W3BS OS box you SSH into with your own key: zsh, the w3bs CLI, node and git, ready for any package from w3bs.org/packages. $${W3BS_PRICE_USD_PER_DAY} a day from your c0mpute balance (CoinPay). 1 vCPU, 1 GiB RAM, up in a minute or two.`,
  alternates: { canonical: "https://c0mpute.com/rent/w3bs" },
};

export default function RentW3bsPage() {
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">rent a W3BS OS box</h1>
        <p className="comment">// W3BS OS over SSH, your key, by the day</p>
        <p className="text-sm leading-7">
          A box running <a href="https://w3bs.org/os">W3BS OS</a>: you log in as <code>c0</code> with the public key you give it (no passwords) and land in
          zsh with the w3bs CLI, node and git ready. Install any package from <a href="https://w3bs.org/packages">w3bs.org/packages</a>. 1 vCPU, 1 GiB
          RAM, a public port of its own. <strong className="accent">${W3BS_PRICE_USD_PER_DAY}/day</strong>, 1 to 30 days, extendable while it runs.
          You are an unprivileged user (no root, no sudo).
        </p>
      </header>
      <RentPanel kind="w3bs" price={W3BS_PRICE_USD_PER_DAY} next="/rent/w3bs" />
      <OtherWays kind="w3bs" />
      <Aup />
    </div>
  );
}
