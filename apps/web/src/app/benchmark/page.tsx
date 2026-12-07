import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";
import {
  BENCH_METHOD,
  BENCH_RUNS,
  C0MPUTE,
  C0MPUTE_COPIES,
  C0MPUTE_FLOOR_USD_PER_GIB_MONTH,
  PRICES_CHECKED,
  PROVIDERS,
  summarize,
  type Provider,
} from "@/lib/benchmark-data";

export const metadata = {
  title: "storage benchmark: c0mpute vs S3, Dropbox, MEGA, iCloud | c0mpute",
  description:
    "c0mpute private storage next to AWS S3, Cloudflare R2, Backblaze B2, Storj, MEGA, Dropbox, Google Drive, iCloud and Box: price per TB, egress, end-to-end encryption, copies, plus our own measured upload and download times.",
  alternates: { canonical: "https://c0mpute.com/benchmark" },
};

const usd = (n: number) => `$${n.toFixed(2)}`;

function formatBytes(bytes: number): string {
  if (bytes >= 2 ** 30) return `${bytes / 2 ** 30} GiB`;
  return `${bytes / 2 ** 20} MiB`;
}

const secs = (s: number | null) => (s == null ? "not measured" : s >= 100 ? `${s.toFixed(0)} s` : `${s.toFixed(1)} s`);
const rate = (r: number | null) => (r == null ? "not measured" : r >= 1 ? `${r.toFixed(1)} MiB/s` : `${(r * 1024).toFixed(0)} KiB/s`);

function E2E({ p }: { p: Provider }) {
  const label = { yes: "yes", no: "no", "opt-in": "opt-in", "plan-dependent": "not on this plan" }[p.e2e];
  return (
    <span>
      <span className={p.e2e === "yes" ? "accent" : undefined}>{label}</span>
      <span className="block text-[var(--color-dim)]">{p.e2eNote}</span>
    </span>
  );
}

function ProviderRow({ p, us = false }: { p: Provider; us?: boolean }) {
  return (
    <tr className={us ? "bg-[var(--color-card)]" : undefined}>
      <td className="p-3 align-top">
        <span className={us ? "accent font-bold" : "font-semibold"}>{p.name}</span>
        <span className="block text-[var(--color-dim)]">{p.plan}</span>
      </td>
      <td className="p-3 align-top">
        <span className={us ? "accent" : undefined}>{p.usdPerTbMonth == null ? "see note" : usd(p.usdPerTbMonth)}</span>
        <span className="block text-[var(--color-dim)]">{p.priceNote}</span>
      </td>
      <td className="p-3 align-top">{p.egress}</td>
      <td className="p-3 align-top">
        <E2E p={p} />
      </td>
      <td className="p-3 align-top">{p.redundancy}</td>
      <td className="p-3 align-top">
        {p.decentralized ? <span className="accent">decentralized</span> : "single company"}
        <span className="block text-[var(--color-dim)]">{p.openness}</span>
      </td>
      <td className="p-3 align-top">{p.freeTier}</td>
      <td className="p-3 align-top">{p.maxFile}</td>
    </tr>
  );
}

export default function StorageBenchmarkPage() {
  const results = BENCH_RUNS.map(summarize);
  const all = [C0MPUTE, ...PROVIDERS];

  return (
    <main className="max-w-6xl mx-auto px-6 py-16 space-y-12">
      <header className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h1 className="text-2xl font-bold accent">storage benchmark</h1>
          <Link href="/benchmark/nodes" className="text-xs">
            node CPU benchmarks →
          </Link>
        </div>
        <p className="comment">// c0mpute storage next to S3, R2, B2, Storj, MEGA, Dropbox, Google Drive, iCloud and Box</p>
      </header>

      <section className="space-y-3 text-sm leading-7 max-w-3xl">
        <p>
          c0mpute storage encrypts every file on your own machine, then keeps{" "}
          <strong>{C0MPUTE_COPIES} copies on {C0MPUTE_COPIES} separate nodes</strong> run by different people. The nodes
          hold ciphertext and never the key. This page puts that next to the services people already use, with two kinds
          of number kept apart: <strong>prices and specs</strong> are what each company publishes (with a link and the
          date we read it), and <strong>speed</strong> is what we measured on c0mpute ourselves. We did not measure any
          competitor&apos;s speed.
        </p>
      </section>

      <section className="space-y-3" id="compare">
        <h2 className="text-sm font-semibold">[ price, egress, encryption, copies ]</h2>
        <div className="overflow-x-auto border border-[var(--color-rule)] rounded">
          <table className="w-full min-w-[1100px] text-left border-collapse text-xs">
            <thead className="text-[var(--color-dim)] bg-[var(--color-card)]">
              <tr>
                <th className="p-3">service</th>
                <th className="p-3">per TB a month</th>
                <th className="p-3">egress (downloads)</th>
                <th className="p-3">end-to-end encryption</th>
                <th className="p-3">copies / durability</th>
                <th className="p-3">open / decentralized</th>
                <th className="p-3">free tier</th>
                <th className="p-3">max file</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-rule)]">
              {all.map((p) => (
                <ProviderRow key={p.name} p={p} us={p === C0MPUTE} />
              ))}
            </tbody>
          </table>
        </div>
        <div className="text-xs text-[var(--color-dim)] leading-6 space-y-2">
          <p>
            TB means 1,000 GB. List prices, monthly billing, US dollars unless marked, read on {PRICES_CHECKED}. Drive
            plans (Dropbox, Google, iCloud, MEGA) are a flat price for a fixed size, so their per-TB figure assumes the
            plan is full; c0mpute and the object stores charge for what you store. &quot;Not published&quot; means the
            company states no number of copies, not that it keeps one. &quot;Not checked&quot; means we did not find
            the figure on the pages we read.
          </p>
          <p>
            c0mpute&apos;s paid price is {usd(C0MPUTE.usdPerTbMonth ?? 0)} per TB because each of the {C0MPUTE_COPIES}{" "}
            holders is paid ${C0MPUTE_FLOOR_USD_PER_GIB_MONTH} per GiB-month (the network floor); a TB is 931 GiB.
          </p>
          <p>Sources:</p>
          <ul className="list-disc pl-5 space-y-1">
            {all.map((p) => (
              <li key={p.name}>
                {p.name}:{" "}
                {p.sources.map((s, i) => (
                  <span key={s.href}>
                    {i > 0 && ", "}
                    <a href={s.href}>{s.label}</a>
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="space-y-3" id="measured">
        <h2 className="text-sm font-semibold">[ measured: c0mpute put and get ]</h2>
        {results.length === 0 ? (
          <p className="text-sm text-[var(--color-dim)]">No measurements published yet.</p>
        ) : (
          <div className="overflow-x-auto border border-[var(--color-rule)] rounded">
            <table className="w-full min-w-[760px] text-left border-collapse text-xs">
              <thead className="text-[var(--color-dim)] bg-[var(--color-card)]">
                <tr>
                  <th className="p-3">file</th>
                  <th className="p-3">runs ok</th>
                  <th className="p-3">put to 3 copies (median)</th>
                  <th className="p-3">put throughput</th>
                  <th className="p-3">get (median)</th>
                  <th className="p-3">get throughput</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-rule)]">
                {results.map((r) => (
                  <tr key={r.label}>
                    <td className="p-3">
                      {formatBytes(r.bytes)}
                      {r.note && <span className="block text-[var(--color-dim)]">{r.note}</span>}
                    </td>
                    <td className="p-3">
                      {r.okRuns} of {r.totalRuns}
                    </td>
                    <td className="p-3 accent">{secs(r.putMedianS)}</td>
                    <td className="p-3">{rate(r.putMiBs)}</td>
                    <td className="p-3 accent">{secs(r.getMedianS)}</td>
                    <td className="p-3">{rate(r.getMiBs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {BENCH_METHOD.pending.map((line) => (
          <p key={line} className="text-xs leading-6 border-l-2 border-[var(--color-rule)] pl-3">
            {line}
          </p>
        ))}
        <div className="border border-[var(--color-rule)] rounded p-4 text-xs leading-6 space-y-2">
          <h3 className="font-semibold text-[var(--color-fg)]">methodology</h3>
          <ul className="list-disc pl-5 space-y-1">
            <li>Date: {BENCH_METHOD.date}</li>
            <li>Client: {BENCH_METHOD.version}</li>
            <li>Machine: {BENCH_METHOD.machine}</li>
            {BENCH_METHOD.uplink && <li>Uplink: {BENCH_METHOD.uplink}</li>}
            <li>Network: the live c0mpute network, default gateway, standard settings</li>
          </ul>
          <ol className="list-decimal pl-5 space-y-1">
            {BENCH_METHOD.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <p className="text-[var(--color-dim)]">
            Throughput is file size divided by the median time. A put is not done when the bytes leave your machine; it is
            done when three other nodes hold a copy, so its time includes the network finding holders and each of them
            fetching the ciphertext.
          </p>
        </div>
      </section>

      <section className="space-y-3 text-sm leading-7 max-w-3xl" id="weaker">
        <h2 className="text-sm font-semibold">[ where c0mpute is weaker ]</h2>
        <ul className="list-disc pl-5 space-y-2">
          <li>
            <strong>Slow to durable.</strong> A put waits until three independent nodes have pulled a copy. A 1 MiB file
            took 39 to 77 seconds in our runs, most of it spent finding holders and connecting to them (encrypting and
            publishing took 6 to 8 seconds). A 100 MiB file reached three copies at well under 1 MiB/s, on a link that
            uploads at about 52 Mbit/s. S3, R2 and B2 acknowledge an upload once their own data centers hold it. We did not
            time them, but if you write many files and need each one acknowledged fast, expect an object store to feel
            faster.
          </li>
          <li>
            <strong>No CDN, and uneven reads.</strong> Reads come from whichever nodes hold the copies, through a
            gateway. There is no edge cache next to your users. Our three 100 MiB reads took 25, 65 and 161 seconds
            depending on which holders answered, so do not expect the steady download speed of a CDN-backed service.
          </li>
          <li>
            <strong>No published durability figure.</strong> S3, R2, B2 and Storj publish eleven nines. c0mpute keeps
            three copies on separate operators, rebuilds lost ones and challenges holders, but it has no fleet-wide
            durability number to publish yet.
          </li>
          <li>
            <strong>Not a drive app.</strong> No photo library, phone backup or shared folders with comments. It is a
            command line, an API and a Linux FUSE mount.
          </li>
          <li>
            <strong>Big flat plans can be cheaper per TB when full.</strong> A full 2 TB Dropbox, Google or iCloud plan
            works out cheaper than paying three c0mpute holders, as do B2 and Storj, which keep one erasure-coded copy.
          </li>
        </ul>
      </section>

      <section className="space-y-3 text-sm leading-7 max-w-3xl" id="try">
        <h2 className="text-sm font-semibold">[ try it ]</h2>
        <CodeBlock>{`$ curl -fsSL https://c0mpute.com/install.sh | sh
$ c0mpute storage key init --backup-to /media/usb/c0mpute-identity.json
$ c0mpute storage put taxes-2026.pdf
#   c0p1:3f0c9a1e5b7d2c4a8e6f
$ c0mpute storage get c0p1:3f0c9a1e5b7d2c4a8e6f -o taxes-2026.pdf`}</CodeBlock>
        <p className="text-xs text-[var(--color-dim)] leading-6">
          The first <code>put</code> creates your identity and makes you save its encrypted backup: lose both and your
          private files are gone for good. More in <Link href="/backups">your backups, your keys</Link>,{" "}
          <Link href="/pricing#storage">pricing</Link> and <Link href="/benchmark/nodes">node CPU benchmarks</Link>.
        </p>
      </section>
    </main>
  );
}
