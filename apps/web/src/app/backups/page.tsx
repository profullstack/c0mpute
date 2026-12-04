import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";
import {
  B2_TRACKING_REPORT_NOTE,
  B2_TRACKING_REPORT_URL,
  CEO_UPDATE_NOTE,
  CEO_UPDATE_URL,
  COMPARE,
  MIGRATE,
  POLICY_CHECKED,
  POLICY_QUOTE,
  POLICY_SCOPE_NOTE,
  POLICY_URL,
} from "./content";

// "Your backups, your keys": encrypted backups on c0mpute private storage, plus
// LogicSRC for the keys and secrets. Backblaze claims are attributed and link to
// its policy, its CEO's update, and the separately reported B2 browser test.

export const metadata = {
  title: "your backups, your keys: encrypted backups on c0mpute",
  description:
    "Back up to the c0mpute network encrypted on your own machine: node operators hold only ciphertext, three self-healing copies. Keep the keys in LogicSRC vaults with post-quantum grants.",
  alternates: { canonical: "https://c0mpute.com/backups" },
};

const REPO = "https://github.com/profullstack/c0mpute/blob/master";

export default function BackupsPage() {
  return (
    <div className="max-w-3xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">your backups, your keys</h1>
        <p className="comment">// a privacy policy can change. ciphertext cannot be read.</p>
        <p className="text-sm leading-7 pt-2">
          Your backup provider can read its privacy policy to you. It cannot read your files if it never had the key.
          c0mpute private storage encrypts everything on your machine before it leaves, so the nodes that store,
          repair and serve it hold opaque bytes and no key. The code that does it is{" "}
          <a href="https://github.com/profullstack/c0mpute" target="_blank" rel="noopener noreferrer">
            open source
          </a>
          , so you can check that instead of trusting it.
        </p>
      </header>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ the policy and the reporting ]</h2>
        <p>
          Backblaze&apos;s privacy policy, effective December 1, 2026, says:
        </p>
        <blockquote className="border-l-2 border-[var(--color-rule)] pl-4 text-[var(--color-dim)]">
          &ldquo;{POLICY_QUOTE}&rdquo;
        </blockquote>
        <p>
          Customers can opt out with the &ldquo;Your Privacy Choices&rdquo; link on that site or a Global Privacy
          Control signal, as the same policy explains.{" "}
          <a href={POLICY_URL} target="_blank" rel="noopener noreferrer">
            Read the policy
          </a>{" "}
          (checked {POLICY_CHECKED}).
        </p>
        <p>
          {POLICY_SCOPE_NOTE} {CEO_UPDATE_NOTE}{" "}
          <a href={CEO_UPDATE_URL} target="_blank" rel="noopener noreferrer">
            Read Backblaze&apos;s December 3 update
          </a>
          .
        </p>
        <p>
          {B2_TRACKING_REPORT_NOTE}{" "}
          <a href={B2_TRACKING_REPORT_URL} target="_blank" rel="noopener noreferrer">
            Read the report
          </a>
          .
        </p>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ the comparison that matters ]</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="text-[var(--color-dim)]">
              <tr>
                <th className="py-2 pr-3">question</th>
                <th className="py-2 pr-3">a provider-held-key cloud</th>
                <th className="py-2">c0mpute private storage + LogicSRC</th>
              </tr>
            </thead>
            <tbody>
              {COMPARE.map((row) => (
                <tr key={row.q} className="border-t border-[var(--color-rule)] align-top">
                  <td className="py-2 pr-3">{row.q}</td>
                  <td className="py-2 pr-3 text-[var(--color-dim)]">{row.them}</td>
                  <td className="py-2">{row.us}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ move a backup over ]</h2>
        {MIGRATE.map((step) => (
          <div key={step.title} className="space-y-2">
            <p>
              <strong>{step.title}.</strong> {step.text}
            </p>
            <CodeBlock>{step.code}</CodeBlock>
          </div>
        ))}
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ honest limits ]</h2>
        <ul className="list-disc pl-6 space-y-1">
          <li>
            File key wrapping in c0mpute private storage is X25519 today. A hybrid ML-KEM wrap is next; the primitives
            already ship in <code>c0mpute dm</code>. LogicSRC team vault grants are already hybrid X25519 + ML-KEM-768.
          </li>
          <li>
            The encrypted volume (<code>storage mount</code>) is Linux only and whole-file: right for backup archives,
            documents and photos, not for a live database.
          </li>
          <li>
            There is no S3 endpoint yet, so tools that only speak S3 (rclone to B2, for example) point at the mounted
            folder instead of a bucket.
          </li>
          <li>Lose your identity and its backup and nobody, including us, can open your files. Save the backup.</li>
        </ul>
      </section>

      <section className="space-y-3 text-sm leading-7">
        <h2 className="font-semibold text-[var(--color-fg)]">[ next ]</h2>
        <ul className="list-disc pl-6 space-y-1">
          <li>
            <a href={`${REPO}/docs/private-storage.md`} target="_blank" rel="noopener noreferrer">
              private storage docs
            </a>{" "}
            (format, threat model, what nodes can and cannot see)
          </li>
          <li>
            <Link href="/pricing#storage">storage pricing</Link>, per GiB, no tiers
          </li>
          <li>
            <a href="https://logicsrc.com/opencreds" target="_blank" rel="noopener noreferrer">
              LogicSRC vaults
            </a>{" "}
            for the keys, passwords and secrets your backups depend on
          </li>
          <li>
            <Link href="/solutions/hosting">c0mpute hosting</Link>, including private sites
          </li>
        </ul>
        <p>
          The hosting path keeps three copies of a site, replaces a copy when a node disappears, and can reuse matching
          1 MiB BLAKE3 chunks across eligible unstriped sites of at least 64 MiB. Private backup storage is separate:
          its objects are encrypted on your machine before upload.{" "}
          <a href={`${REPO}/docs/hosting.md`} target="_blank" rel="noopener noreferrer">
            Read how hosting works
          </a>
          .
        </p>
      </section>
    </div>
  );
}
