import { HOUSE_FEE_LABEL_FALLBACK, MAC_PRICE_USD_PER_DAY, MAX_DAYS } from "@/lib/rentals/mac-info";
import { RentPanel } from "../rent-panel";
import { Aup } from "../rent-info";

export const dynamic = "force-dynamic";

export const metadata = {
  title: `rent-a-mac: a macOS VM by the day for $${MAC_PRICE_USD_PER_DAY}/day — c0mpute`,
  description: `A macOS VM on a peer's Apple-silicon Mac: SSH with your key and the screen in any browser, over the c0mpute network. $${MAC_PRICE_USD_PER_DAY} a day from your c0mpute balance (CoinPay), wiped when it ends. Or rent out your own Mac.`,
  alternates: { canonical: "https://c0mpute.com/rent/mac" },
};

const code = "text-xs overflow-x-auto p-3 border border-[var(--color-rule)]";

export default function RentMacPage() {
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">rent-a-mac</h1>
        <p className="comment">// macOS by the day, on a real Mac someone shares</p>
        <p className="text-sm leading-7">
          A fresh macOS Sequoia virtual machine on a peer&apos;s Apple-silicon Mac (Apple&apos;s Virtualization.framework, through Tart). Log in as <code>admin</code>{" "}
          with your SSH key (<code>c0mpute rent ssh &lt;id&gt;</code>), or open its screen on your phone or in any browser. Nothing on the Mac is opened to the
          internet: you reach it over the c0mpute network. The VM is deleted when the rental ends; nothing of it is kept.
        </p>
        <p className="text-sm leading-7">
          <strong className="accent">${MAC_PRICE_USD_PER_DAY}/day</strong>, 1 to {MAX_DAYS} days (24 hours minimum, as Apple&apos;s macOS license requires for leasing a Mac),
          extendable while it runs. Charged from your c0mpute balance once the VM is up; nothing if it does not start. The Mac&apos;s owner earns the charge
          minus the house fee. Good for building and signing iOS and macOS apps with Xcode, testing Safari, or running a Mac-only tool you do not own a Mac for.
          An Apple ID inside the VM (App Store, iMessage, iCloud) is not supported.
        </p>
      </header>

      <RentPanel kind="mac" price={MAC_PRICE_USD_PER_DAY} next="/rent/mac" />

      <section className="text-sm leading-7 space-y-2">
        <h2 className="font-bold">from the terminal, an agent or the API</h2>
        <pre className={code}>{`c0mpute login                          # CoinPay sign-in
c0mpute rent mac --days 1              # uses ~/.ssh/id_ed25519.pub
c0mpute rent ssh <id>                  # a shell on the Mac, over the c0mpute network
c0mpute rent connect <id>              # or any VNC client on 127.0.0.1:5901
c0mpute rent extend <id> --days 2 | stop <id>`}</pre>
        <p>
          API: <code>POST /api/v1/rentals {`{kind: "mac", days, ssh_key}`}</code>. MCP (<code>https://c0mpute.com/api/mcp</code>): <code>rent_box</code> with kind{" "}
          <code>mac</code>.
        </p>
      </section>

      <section id="host" className="text-sm leading-7 space-y-2">
        <h2 className="font-bold">rent out your Mac</h2>
        <p>
          Any Apple-silicon Mac (M1 or later) can host up to two rented VMs at a time (the macOS license limit). Each renter gets a throwaway VM on Tart&apos;s
          softnet, which reaches the internet but not your Mac or your home network; it is never a user account on your Mac, and it is deleted when the rental
          ends. You earn ${MAC_PRICE_USD_PER_DAY}/day per VM minus the house fee ({HOUSE_FEE_LABEL_FALLBACK}), paid to your c0mpute balance like any node earnings.
        </p>
        <pre className={code}>{`# 1. the c0mpute node (darwin-aarch64), signed in to your account
curl -fsSL https://c0mpute.com/install.sh | sh
c0mpute login
c0mpute node link

# 2. Tart and softnet (Cirrus Labs), then the VM role
brew install cirruslabs/cli/tart cirruslabs/cli/softnet
c0mpute rent host enable mac          # checks Apple silicon, Tart and softnet; prints your peer id

# 3. start (the ~25 GB macOS base image downloads the first time)
c0mpute worker start
c0mpute rent host status`}</pre>
        <p>
          Send the peer id <code>rent host enable mac</code> printed to <a href="/contact">us</a>: Macs are sold on a node once it is listed. Leave the Mac awake and
          on power while it hosts (System Settings, Energy: prevent sleep). <code>c0mpute rent host disable</code> stops offering it.
        </p>
      </section>
      <Aup />
    </div>
  );
}
