import Link from "next/link";
import { notFound } from "next/navigation";
import { BookInvite } from "@/components/book-invite";
import { BOOK_FORMATS, bookBySlug, bookFormats, bookPath } from "@/lib/books/catalog";
import { welcomeMail } from "@/lib/books/mail";
import { bookMailer, bookSite, bookStore } from "@/lib/books/server";

export const dynamic = "force-dynamic";
export const metadata = { title: "your free book — c0mpute", robots: { index: false, follow: false }, referrer: "no-referrer" };

/** /books/<slug>/download?t=c0b_...: the emailed link. Opening it confirms the address and unlocks the files. */
export default async function DownloadPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<{ t?: string }> }) {
  const { slug } = await params;
  const { t = "" } = await searchParams;
  const b = bookBySlug(slug);
  if (!b) return notFound();
  const store = bookStore();
  const lead = await store.openLink(b.slug, t).catch(() => null);

  if (!lead)
    return (
      <div className="max-w-2xl mx-auto px-4 sm:px-6 py-16 space-y-4">
        <h1 className="text-2xl font-bold accent">This link has expired</h1>
        <p className="text-sm leading-7">
          Download links work for 7 days, and a newer request replaces an older link. Enter your email again on the{" "}
          <Link href={`${bookPath(b)}?link=expired`}>book page</Link> for a fresh one.
        </p>
      </div>
    );

  // The welcome note (with the network cross-promo block), once, after the address is confirmed.
  if (!lead.unsubscribed_at) {
    store
      .claimWelcome(lead.email, b.slug)
      .then(async (u) => {
        if (u) await bookMailer()(await welcomeMail({ to: lead.email, book: b, site: bookSite(), unsubToken: u }));
      })
      .catch((e) => console.error("books: welcome failed", e));
  }
  const invited = await store.invitedCount(lead.email).catch(() => 0);
  const file = (f: string) => `/api/v1/books/${b.slug}/file/${f}?t=${encodeURIComponent(t)}`;

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-10">
      <header className="space-y-2">
        <p className="text-xs uppercase tracking-widest accent">confirmed · thank you</p>
        <h1 className="text-2xl sm:text-3xl font-bold text-[var(--color-fg)]">
          {b.title}: <span className="accent">{b.subtitle}</span>
        </h1>
        <p className="text-sm text-[var(--color-dim)]">Sent to {lead.email}. This page works for 7 days from the email; ask again any time for a fresh link.</p>
      </header>

      <section className="grid gap-3 sm:grid-cols-3">
        {bookFormats(b).map((f) => (
          <a key={f} href={file(f)} rel="nofollow noreferrer" className="!border border-[var(--color-rule)] rounded-lg p-4 hover:border-[var(--color-accent)] block">
            <span className="font-semibold accent">Download {BOOK_FORMATS[f].label}</span>
            <span className="block text-xs text-[var(--color-dim)] mt-1">{BOOK_FORMATS[f].note}</span>
          </a>
        ))}
      </section>

      <section className="border border-[var(--color-rule)] rounded-lg p-4 sm:p-5 bg-[var(--color-panel)]">
        <BookInvite slug={b.slug} token={t} inviter={lead.email} invitedBefore={invited} />
      </section>

      {b.start ? (
        <section className="text-sm leading-7 space-y-2">
          <h2 className="font-semibold text-[var(--color-fg)]">Start here</h2>
          <ul className="list-disc pl-5 text-xs leading-6 break-words">
            {b.start.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
      ) : (
        <section className="text-sm leading-7 space-y-2">
          <h2 className="font-semibold text-[var(--color-fg)]">Start with Chapter 4</h2>
          <pre className="text-xs bg-[var(--color-panel)] border border-[var(--color-rule)] rounded p-3 overflow-x-auto">curl -fsSL https://c0mpute.com/install.sh | sh</pre>
          <p className="text-xs text-[var(--color-dim)]">
            Then <Link href="/estimates">check the live numbers</Link> before you rent anything. Not financial advice.
          </p>
        </section>
      )}
    </div>
  );
}
