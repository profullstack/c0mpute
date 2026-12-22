import Link from "next/link";
import { notFound } from "next/navigation";
import { BookSignup } from "@/components/book-signup";
import { BOOK_FORMATS, bookBySlug, bookCover, bookFormats, bookPath, type Book } from "@/lib/books/catalog";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const b = bookBySlug(slug);
  if (!b) return {};
  return {
    title: `${b.title}: ${b.subtitle} (free book) — c0mpute`,
    description: b.description,
    alternates: { canonical: b.home ?? `https://c0mpute.com${bookPath(b)}` },
    openGraph: { title: `${b.title}: ${b.subtitle}`, description: b.description, images: [{ url: `https://c0mpute.com${bookCover(b)}`, width: 1024, height: 1536 }] },
  };
}

export default async function BookPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<{ link?: string }> }) {
  const { slug } = await params;
  const { link } = await searchParams;
  const b = bookBySlug(slug);
  if (!b) return notFound();
  if (b.slug !== "run-a-c0mpute-node") return <GenericBook b={b} expired={link === "expired"} />;
  const [PART_ONE, PART_TWO] = (b.toc ?? []).map((p) => p.chapters);
  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-12">
      <section className="grid gap-8 md:grid-cols-[minmax(0,15rem)_1fr] items-start">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={bookCover(b)} alt={`Cover: ${b.title}`} width={240} height={360} className="rounded-lg w-48 md:w-full mx-auto shadow-lg" />
        <div className="space-y-4">
          <p className="text-xs uppercase tracking-widest accent">free book · {b.edition}</p>
          <h1 className="text-3xl sm:text-4xl font-bold text-[var(--color-fg)] leading-tight">
            {b.title}: <span className="accent">{b.subtitle}</span>
          </h1>
          <p className="text-sm leading-7">{b.description}</p>
          <p className="text-xs text-[var(--color-dim)]">
            {b.pages} pages, about {Math.round(b.words / 1000)}k words · PDF, EPUB and HTML · CC BY-SA 4.0 · free, by email
          </p>
          {link === "expired" && (
            <p className="text-sm text-[var(--color-warn)]" role="alert">
              That download link has expired or was replaced by a newer one. Enter your email again for a fresh link.
            </p>
          )}
          <div className="border border-[var(--color-rule)] rounded-lg p-4 bg-[var(--color-panel)]">
            <BookSignup source={`book:${b.slug}`.slice(0, 48)} variant="card" slug={b.slug} />
          </div>
          <p className="text-xs text-[var(--color-dim)]">
            Got it already? <span className="accent">+ invite your whole team</span> (e.g. everyone@yourcompany.com) from the download page: one plain email each,
            same company domain only, never added to a list.
          </p>
        </div>
      </section>

      <section className="grid gap-4 sm:grid-cols-3">
        <div className="border border-[var(--color-rule)] rounded-lg p-4">
          <p className="font-semibold accent">Keep 95% of every job</p>
          <p className="text-xs leading-5 mt-2">
            On paid jobs your node serves, you keep 95% of the price the buyer pays; the house fee is 5%, and referral commissions come out of the house&apos;s
            5%. (Rent-a-shell, desktop and marketer are house sales on our own hosts, not marketplace jobs.)
          </p>
        </div>
        <div className="border border-[var(--color-rule)] rounded-lg p-4">
          <p className="font-semibold accent">Infrastructure you own</p>
          <p className="text-xs leading-5 mt-2">
            Peer to peer with no central host, sealed end-to-end jobs, Scallion routing, self-hosted sites and apps, and every charge and payout on a public ledger.
            Running a node is how people replace capturable, opaque systems with infrastructure they own.
          </p>
        </div>
        <div className="border border-[var(--color-rule)] rounded-lg p-4">
          <p className="font-semibold accent">The math left in</p>
          <p className="text-xs leading-5 mt-2">
            No &quot;typical earnings&quot;, no ROI promise. Formulas you fill in with your own numbers, worked examples with every assumption labelled, and a
            chapter on when not to rent hardware at all.
          </p>
        </div>
      </section>

      <section className="space-y-3 max-w-3xl">
        <blockquote className="border-l-4 border-[var(--color-accent)] pl-4 text-lg italic text-[var(--color-fg)]">
          &quot;I earn about 2x my cost, I can always raise/lower that later... consistently.&quot;
        </blockquote>
        <p className="text-sm">
          Anthony Ettinger, <a href="mailto:anthony@profullstack.com">anthony@profullstack.com</a>
        </p>
        <p className="text-xs text-[var(--color-dim)] leading-5">
          Disclosure: Anthony is the operator, founder and developer of c0mpute. The book uses his rule as a pricing target (price your capacity at about twice your
          all-in cost, then adjust as demand shows), not as an earnings result: outside paid demand on the network was close to zero when it was written, and the
          book shows those numbers. Not financial advice.
        </p>
      </section>

      <section className="grid gap-8 md:grid-cols-2">
        <div className="space-y-2">
          <h2 className="font-semibold text-[var(--color-fg)]">Part One: run a c0mpute node</h2>
          <ol className="list-decimal pl-5 text-sm leading-7">
            {(PART_ONE ?? []).map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ol>
        </div>
        <div className="space-y-2">
          <h2 className="font-semibold text-[var(--color-fg)]">Part Two: hardware rental arbitrage</h2>
          <ol className="list-decimal pl-5 text-sm leading-7">
            {(PART_TWO ?? []).map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ol>
        </div>
        {(b.toc ?? []).slice(2).map((part) => (
          <div key={part.title} className="space-y-2">
            <h2 className="font-semibold text-[var(--color-fg)]">{part.title}</h2>
            <ul className="list-disc pl-5 text-sm leading-7">
              {part.chapters.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </div>
        ))}
      </section>

      <section className="text-xs text-[var(--color-dim)] leading-6 max-w-3xl space-y-2">
        <p>
          Every number in the book is a published rate (with its source and date), a figure from a public ledger (with its URL), or an assumption labelled as one.
          Check the live numbers any time: <Link href="/estimates">earnings estimates</Link> · <Link href="/status">what operators earned</Link> ·{" "}
          <Link href="/nodes">nodes online</Link> · <Link href="/providers">run a node</Link>.
        </p>
        <p>
          Published by Profullstack, Inc., which builds c0mpute and earns the house fee on paid jobs. The source is open:{" "}
          <a href={b.source} rel="noopener noreferrer">
            github.com/profullstack/c0mpute
          </a>
          . We email you the download link; that is all you sign up for unless you tick the optional updates box.
        </p>
      </section>
    </div>
  );
}

/** Any book other than the node handbook: cover, pitch, formats, the same email gate, contents. */
function GenericBook({ b, expired }: { b: Book; expired: boolean }) {
  const formats = bookFormats(b).map((f) => BOOK_FORMATS[f].label);
  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-12">
      <section className="grid gap-8 md:grid-cols-[minmax(0,15rem)_1fr] items-start">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={bookCover(b)} alt={`Cover: ${b.title}`} width={240} height={360} className="rounded-lg w-48 md:w-full mx-auto shadow-lg" />
        <div className="space-y-4">
          <p className="text-xs uppercase tracking-widest accent">free book · {b.edition}</p>
          <h1 className="text-3xl sm:text-4xl font-bold text-[var(--color-fg)] leading-tight">
            {b.title}: <span className="accent">{b.subtitle}</span>
          </h1>
          <p className="text-sm leading-7">{b.description}</p>
          <p className="text-xs text-[var(--color-dim)]">
            {b.pages > 0 ? `${b.pages} pages, about ${Math.round(b.words / 1000)}k words · ` : ""}
            {formats.join(", ")} · CC BY-SA 4.0 · free, by email
          </p>
          {expired && (
            <p className="text-sm text-[var(--color-warn)]" role="alert">
              That download link has expired or was replaced by a newer one. Enter your email again for a fresh link.
            </p>
          )}
          <div className="border border-[var(--color-rule)] rounded-lg p-4 bg-[var(--color-panel)]">
            <BookSignup source={`book:${b.slug}`.slice(0, 48)} variant="card" slug={b.slug} updatesLabel={b.updatesLabel} />
          </div>
          <p className="text-xs text-[var(--color-dim)]">
            Got it already? <span className="accent">+ invite your whole team</span> from the download page: one plain email each, same company domain only, never
            added to a list.
          </p>
          {b.home && (
            <p className="text-xs text-[var(--color-dim)]">
              Read the free preview and sample chapter on <a href={b.home}>{new URL(b.home).host}</a>.
            </p>
          )}
        </div>
      </section>

      {b.toc?.length ? (
        <section className="grid gap-8 md:grid-cols-2">
          {b.toc.map((part) => (
            <div key={part.title} className="space-y-2">
              <h2 className="font-semibold text-[var(--color-fg)]">{part.title}</h2>
              <ol className="list-decimal pl-5 text-sm leading-7">
                {part.chapters.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ol>
            </div>
          ))}
        </section>
      ) : null}

      <section className="text-xs text-[var(--color-dim)] leading-6 max-w-3xl space-y-2">
        <p>
          Published by Profullstack, Inc., which builds c0mpute{b.brand ? ` and ${b.brand}` : ""}. The source is open:{" "}
          <a href={b.source} rel="noopener noreferrer">
            {b.source.replace(/^https:\/\//, "")}
          </a>
          . We email you the download link; that is all you sign up for unless you tick the optional updates box. <Link href="/books">All free books</Link>.
        </p>
      </section>
    </div>
  );
}
