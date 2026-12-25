import { MAC_HOST_USD_PER_DAY_DEFAULT, macPriceUsdPerDay } from "@/lib/rentals/service";
import { rentalsService } from "@/lib/rentals/server";
import { RentPanel } from "../rent-panel";
import { Aup } from "../rent-info";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "rent-a-mac: a macOS VM on a real Mac for builds and testing, by the day | c0mpute",
  description:
    "Rent a macOS VM on a real Apple silicon Mac by the day for software development, building and testing: on your phone or in any browser over the c0mpute network, paid from your c0mpute balance at 2x our cost.",
  alternates: { canonical: "https://c0mpute.com/rent/mac" },
};

async function status() {
  try {
    return await rentalsService().macStatus();
  } catch {
    // The database is unreachable: say no Mac is free rather than fail the page.
    const price = macPriceUsdPerDay(undefined);
    return { leasing: false, hosts: 0, free: 0, available: false, price_usd_per_day: price, host_usd_per_day: price / 2 };
  }
}

export default async function RentMacPage() {
  const s = await status();
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">rent-a-mac</h1>
        <p className="comment">// a macOS VM on a real Apple silicon Mac, by the day</p>
        <p className="text-sm leading-7">
          Build and test for Apple platforms without buying a Mac: Xcode builds, signing, simulators, CI runs, checking your app on macOS. You get a fresh macOS VM of your own on an Apple silicon Mac
          (one renter per Mac), signed in as <code>c0</code> (an administrator of your own VM). Open it from the link on your phone or in any browser (the{" "}
          <a href="/desktop">c0mpute desktop</a> app), or with any VNC client or macOS Screen Sharing through <code>c0mpute rent connect</code>. Its Screen Sharing port is never on the
          internet: you reach it over the c0mpute network, and the VM is wiped when the rental ends.
        </p>
        <p className="text-sm leading-7">
          <strong className="accent">${s.price_usd_per_day}/day</strong>, which is 2x what the Mac costs us (${s.host_usd_per_day}/day), 1 to 30 days, extendable while it runs. Charged from
          your c0mpute balance once the Mac is up, never for one that did not start. No refund for days left if you stop early.
        </p>
        <p className={s.available ? "text-sm accent" : "text-sm"} role="status">
          {s.available ? `A Mac is free now.` : s.leasing ? "No Mac is free right now: every Mac we have is leased." : "No Mac is available yet: we are setting up our first Mac hosts."}
        </p>
      </header>
      <RentPanel kind="mac" price={s.price_usd_per_day} next="/rent/mac" available={s.available} />
      <section className="text-xs leading-6 text-[var(--color-dim)] space-y-2" aria-label="Apple license">
        <h2 className="font-bold text-sm text-[var(--color-fg)]">Apple&apos;s license, and what you get</h2>
        <p>
          Apple&apos;s macOS Software License Agreement (section 3, leasing) lets a Mac be leased only for developer services (continuous integration, software development, building from
          source, automated testing and the developer tools that support them), for at least 24 consecutive hours, to one lessee with sole and exclusive use of the Mac while the lease runs, and
          only on Apple-branded hardware. Here is what we do:
        </p>
        <ul className="list-disc pl-5 space-y-1">
          <li>Rentals are whole days, at least one. If you stop early the Mac stays reserved for you until your paid time runs out; it is never leased to anyone else in between.</li>
          <li>
            One renter per Mac, and the macOS VM is yours alone. The Mac under it may also run other c0mpute network jobs while you rent, outside your VM, so it is not a Mac reserved
            for you only. If you need one that runs nothing else, do not rent this one.
          </li>
          <li>Hosts are Apple silicon Macs; the c0mpute node offers Macs only when it runs on Apple hardware.</li>
          <li>You agree to Apple&apos;s license and to use the Mac for development work before you rent.</li>
        </ul>
        <p>
          This is what the license says as we read it, not legal advice. Our price is 2x our cost: today a Mac host costs us ${s.host_usd_per_day} a day (default ${MAC_HOST_USD_PER_DAY_DEFAULT},
          about what a Mac mini M4 costs to rent by the hour).
        </p>
      </section>
      <section className="text-sm leading-7 space-y-2">
        <h2 className="font-bold">from the terminal, an agent or the API</h2>
        <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">{`c0mpute login                                   # CoinPay sign-in
c0mpute rent mac --days 1 --accept-apple-sla    # prints the link to open
c0mpute rent connect <id>                       # VNC / Screen Sharing on 127.0.0.1:5901
c0mpute rent list | extend <id> --days 2 | stop <id>`}</pre>
        <p>
          API: <code>GET /api/v1/rentals/mac</code> (is one free, and the price), then <code>{`POST /api/v1/rentals {kind: "mac", days, accept_apple_sla: true}`}</code>. MCP (
          <code>https://c0mpute.com/api/mcp</code>): <code>rent_box</code> with kind <code>mac</code>.
        </p>
      </section>
      <section id="host" className="text-sm leading-7 space-y-2">
        <h2 className="font-bold">rent out your Mac</h2>
        <p>
          Any Apple silicon Mac (M1 or later) can host. A renter gets a throwaway macOS VM (Apple&apos;s Virtualization.framework, through Lume), never an account on your
          Mac, behind a network guard that keeps it off your Mac and your home network; it is deleted when the lease ends. Apple&apos;s license allows one leased VM per Mac,
          for whole days, and gives the renter sole use of the Mac while they have it, so by default the node runs nothing else for the network while hosting. You earn the day price minus the
          house fee for every day it is leased, credited to your c0mpute account like any node earnings.
        </p>
        <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">{`# 1. the c0mpute node, linked to your account (earnings go there)
curl -fsSL https://c0mpute.com/install.sh | sh
c0mpute login
c0mpute node link

# 2. host mode: Apple silicon check, roles = ["rent"], kinds = ["mac"],
#    and Lume (MIT, the macOS VM tool) installed if it is missing
c0mpute rent host enable mac

#    the base VM every lease is cloned from
lume create c0mpute-mac-base --os macos --ipsw latest
#    in the VM: an admin account "admin" with passwordless sudo
#    (/etc/sudoers.d/admin), Remote Login on with this Mac's key,
#    Screen Sharing allowed for all users, nothing personal. Shut it down.
c0mpute rent host status           # prints the ssh-keygen line for this Mac's guest key
#    run it, and put the .pub in ~admin/.ssh/authorized_keys in the VM

# 3. the VM network guard (pf): VMs reach the internet, not this Mac or your LAN
#    load the pf anchor from DIP 0044, then in config.toml:
#    [rent.mac]
#    isolated = true
c0mpute rent host status           # must say "ready to lease"

# 4. start hosting
c0mpute worker start`}</pre>
        <p>
          Keep the Mac awake and on power while it hosts (System Settings, Energy). <code>c0mpute rent host disable</code> stops offering it; a Mac that is leased stays held until
          the renter&apos;s paid time ends. The full host guide, including the pf rules, is{" "}
          <a href="https://github.com/profullstack/c0mpute/blob/master/dips/0044-rent-mac.md">DIP 0044</a>.
        </p>
      </section>
      <Aup />
    </div>
  );
}
