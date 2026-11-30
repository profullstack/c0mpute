import { PRICE_USD_PER_DAY } from "@/lib/rentals/service";
import { RentPanel } from "../rent-panel";
import { Aup, OtherWays } from "../rent-info";

export const dynamic = "force-dynamic";

export const metadata = {
  title: `rent-a-shell: a Linux shell over SSH for $${PRICE_USD_PER_DAY}/day — c0mpute`,
  description: `A Linux shell you SSH into with your own key, $${PRICE_USD_PER_DAY} a day from your c0mpute balance (CoinPay). 1 vCPU, 1 GiB RAM, up in a minute or two.`,
  alternates: { canonical: "https://c0mpute.com/rent/shell" },
};

export default function RentShellPage() {
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">rent-a-shell</h1>
        <p className="comment">// a Linux shell over SSH, your key, by the day</p>
        <p className="text-sm leading-7">
          An Alpine Linux box with OpenSSH: you log in as <code>c0</code> with the public key you give it (no passwords). 1 vCPU, 1 GiB RAM, a public
          port of its own. <strong className="accent">${PRICE_USD_PER_DAY}/day</strong>, 1 to 30 days, extendable while it runs. You are an unprivileged
          user (no root, no sudo): good for a jump box, IRC, a long build, a bot or trying something away from your own machine.
        </p>
      </header>
      <RentPanel kind="shell" price={PRICE_USD_PER_DAY} next="/rent/shell" />
      <OtherWays kind="shell" />
      <Aup />
    </div>
  );
}
