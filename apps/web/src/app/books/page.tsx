import Link from "next/link";
import { BOOKS, bookCover, bookPath } from "@/lib/books/catalog";

export const metadata = {
  title: "free books — c0mpute",
  description: "Free books from c0mpute: run a c0mpute node and do hardware rental arbitrage with the math left in. PDF, EPUB and HTML, by email.",
  alternates: { canonical: "https://c0mpute.com/books" },
};

export default async function BooksPage({ searchParams }: { searchParams: Promise<{ unsubscribed?: string; no_invites?: string }> }) {
  const { unsubscribed, no_invites } = await searchParams;
  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-2">
        <h1 className="text-2xl font-bold accent">books</h1>
        <p className="comment">// free, by email · PDF, EPUB and HTML</p>
      </header>
      {unsubscribed === "1" && <p className="text-sm accent" role="status">Done: no more email about the book to that address.</p>}
      {no_invites === "1" && <p className="text-sm accent" role="status">Done: nobody can send that address a book invite again.</p>}
      {(unsubscribed && unsubscribed !== "1") || (no_invites && no_invites !== "1") ? (
        <p className="text-sm text-[var(--color-warn)]">That link did not match anything. Reply to any of our emails and we will take you off by hand.</p>
      ) : null}
      <ul className="grid gap-6 sm:grid-cols-2">
        {BOOKS.map((b) => (
          <li key={b.slug} className="flex gap-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={bookCover(b)} alt={`Cover: ${b.title}`} width={100} height={150} className="rounded shrink-0" />
            <div className="space-y-2">
              <h2 className="font-semibold text-[var(--color-fg)]">
                <Link href={bookPath(b)}>
                  {b.title}: {b.subtitle}
                </Link>
              </h2>
              <p className="text-xs leading-5 text-[var(--color-dim)]">{b.description}</p>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
