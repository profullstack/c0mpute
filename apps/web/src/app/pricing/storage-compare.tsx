import Link from "next/link";

// Storage next to the cloud drives people already pay for. c0mpute's side is
// computed from the network's floor price; the others are published list
// prices, with the date they were read and a link to each provider's own page.

/** The network floor: what each node holding a copy is owed per GiB-month. */
const FLOOR_USD_PER_GIB_MONTH = 0.004;
/** Copies the network keeps of everything it stores. */
const COPIES = 3;
const GIB = 2 ** 30;
/** A month of `gb` decimal gigabytes on c0mpute, all three copies, at the floor price. */
export const c0mputeMonthlyUsd = (gb: number) => ((gb * 1e9) / GIB) * FLOOR_USD_PER_GIB_MONTH * COPIES;
const usd = (n: number) => `$${n.toFixed(2)}`;

const CHECKED = "2026-12-04";
const APPLE_KEYS = "Apple, unless you turn on Advanced Data Protection";

type Plan = { provider: string; plan: string; gb: number; price: string; keys: string; href: string };
const PLANS: Plan[] = [
  { provider: "iCloud+", plan: "50 GB", gb: 50, price: "$0.99", keys: APPLE_KEYS, href: "https://support.apple.com/en-us/108047" },
  { provider: "iCloud+", plan: "200 GB", gb: 200, price: "$2.99", keys: APPLE_KEYS, href: "https://support.apple.com/en-us/108047" },
  { provider: "iCloud+", plan: "2 TB", gb: 2000, price: "$9.99", keys: APPLE_KEYS, href: "https://support.apple.com/en-us/108047" },
  { provider: "Dropbox", plan: "Plus, 2 TB", gb: 2000, price: "$11.99", keys: "Dropbox", href: "https://www.dropbox.com/plans" },
  { provider: "Box", plan: "Personal Pro, 100 GB", gb: 100, price: "$14.00", keys: "Box", href: "https://www.box.com/pricing/individual" },
  { provider: "MEGA", plan: "Pro I, 3 TB", gb: 3000, price: "€9.99", keys: "you", href: "https://mega.io/pricing" },
];

export function StorageCompare() {
  return (
    <section className="space-y-4 text-sm leading-7" id="storage">
      <h2 className="font-semibold text-[var(--color-fg)]">[ storage, next to the cloud drives you know ]</h2>
      <p>
        iCloud, Dropbox, Box and MEGA sell a tier: you pay for the whole plan and trust one company to keep it. c0mpute
        has no tiers. You pay <strong className="accent">${FLOOR_USD_PER_GIB_MONTH} per GiB a month for each copy</strong>,
        the network keeps{" "}
        <strong>
          {COPIES} copies on {COPIES} separate nodes
        </strong>
        , and you pay for what you store.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-xs">
          <thead className="text-[var(--color-dim)]">
            <tr>
              <th className="py-2 pr-3">provider</th>
              <th className="py-2 pr-3">plan</th>
              <th className="py-2 pr-3">a month</th>
              <th className="py-2 pr-3">that much on c0mpute, {COPIES} copies</th>
              <th className="py-2 pr-3">who holds the keys</th>
              <th className="py-2 pr-3">copies kept</th>
              <th className="py-2">runs your app or database</th>
            </tr>
          </thead>
          <tbody>
            {PLANS.map((p) => (
              <tr key={`${p.provider}-${p.plan}`} className="border-t border-[var(--color-rule)]">
                <td className="py-2 pr-3">
                  <a href={p.href}>{p.provider}</a>
                </td>
                <td className="py-2 pr-3">{p.plan}</td>
                <td className="py-2 pr-3">{p.price}</td>
                <td className="py-2 pr-3 accent">{usd(c0mputeMonthlyUsd(p.gb))} if full</td>
                <td className="py-2 pr-3">{p.keys}</td>
                <td className="py-2 pr-3">not published</td>
                <td className="py-2">no</td>
              </tr>
            ))}
            <tr className="border-t border-[var(--color-rule)]">
              <td className="py-2 pr-3 accent font-bold">c0mpute</td>
              <td className="py-2 pr-3">no tiers</td>
              <td className="py-2 pr-3 accent">${(FLOOR_USD_PER_GIB_MONTH * COPIES).toFixed(3)} per GiB</td>
              <td className="py-2 pr-3">what you store, not a plan</td>
              <td className="py-2 pr-3">you: files are encrypted on your machine, nodes hold ciphertext</td>
              <td className="py-2 pr-3">{COPIES}, on separate nodes, repaired and proven</td>
              <td className="py-2">yes</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-xs text-[var(--color-dim)] leading-6">
        Read the table honestly: c0mpute costs less than a flat plan when you store less than the plan holds (50 GB is{" "}
        {usd(c0mputeMonthlyUsd(50))}, 200 GB is {usd(c0mputeMonthlyUsd(200))}), and more when you fill a big one (2 TB is{" "}
        {usd(c0mputeMonthlyUsd(2000))}, because you are paying three independent nodes). List prices are monthly billing,
        read on {CHECKED}: iCloud+ from Apple&apos;s US price list; Dropbox, Box and MEGA from published plan listings.
        Plans change, so follow each link for the current one. &quot;Not published&quot; means the provider does not
        state a number of copies per plan, not that it keeps one.
      </p>

      <h3 className="font-semibold text-[var(--color-fg)]">what you get that a cloud drive does not</h3>
      <ul className="list-disc pl-5 space-y-2">
        <li>
          <strong>Redundancy you can check.</strong> Every file, site, app and database is kept as {COPIES} copies on{" "}
          {COPIES} different operators&apos; machines. A copy that disappears is rebuilt on another node, and nodes are
          challenged to prove they still hold your bytes before they are paid. →{" "}
          <Link href="/solutions/hosting">hosting</Link>
        </li>
        <li>
          <strong>Keys only you hold.</strong> Private files are sealed on your own machine with AES-256-GCM before they
          leave it. The nodes that store, copy and serve them hold ciphertext and no key, and the same file stored twice
          looks unrelated, so nobody can tell what you keep. →{" "}
          <Link href="/backups">your backups, your keys</Link>
        </li>
        <li>
          <strong>Post-quantum, where it is shipped.</strong> Private messages on c0mpute already use a hybrid of X25519
          and ML-KEM-768 (NIST FIPS 203), so reading them means breaking both. Stored files are not there yet: their
          contents are AES-256, but the key wrapping is still X25519. If your secrecy horizon is decades, wait for the
          hybrid wrap before you rely on it.
        </li>
        <li>
          <strong>No single front door.</strong> A site is served by any gateway on the network, which fetches it from
          the fastest node holding it and rotates round robin among equally fast ones. There is no coordinator in the
          path to fail or to be told to take you down.
        </li>
        <li>
          <strong>Your app and your database, not only your files.</strong> An app runs as {COPIES} replicas on separate
          nodes: one serves, its state is snapshotted to the others, and a standby is promoted when the primary goes
          away. PostgreSQL (with pgvector) runs the same way, one primary and two standbys, with automatic failover. →{" "}
          <Link href="/solutions/apps">apps</Link>
        </li>
      </ul>
      <p className="text-xs text-[var(--color-dim)] leading-6">
        What a cloud drive does better today: photo libraries, phone backup, shared folders with comments, and a flat
        price at 2 TB and up. c0mpute storage is a command line and an API (<code>c0mpute storage put</code>), paid from
        your c0mpute balance.
      </p>
    </section>
  );
}
