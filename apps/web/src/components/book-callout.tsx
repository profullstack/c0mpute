import Link from "next/link";
import { BookSignup } from "./book-signup";
import { bookCover, bookPath, DEFAULT_BOOK } from "@/lib/books/catalog";

/** The inline "free book" box for content pages (/nodes, /estimates, /status, /rent, /solutions, home). */
export function BookCallout({ source }: { source: string }) {
  const b = DEFAULT_BOOK;
  return (
    <aside className="border border-[var(--color-rule)] rounded-lg p-4 sm:p-5 bg-[var(--color-panel)] flex gap-4 items-start" aria-label="Free book">
      <Link href={bookPath(b)} className="!border-0 shrink-0 hidden sm:block">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={bookCover(b)} alt={`Cover: ${b.title}`} width={84} height={126} className="rounded" loading="lazy" />
      </Link>
      <div className="space-y-2 min-w-0 flex-1">
        <p className="text-xs uppercase tracking-widest accent">free book</p>
        <p className="text-sm font-semibold text-[var(--color-fg)]">
          <Link href={bookPath(b)}>
            {b.title}: {b.subtitle}
          </Link>
        </p>
        <p className="text-xs text-[var(--color-dim)] leading-5">
          Part One: install, price, secure and get paid for a node (operators keep 95% of every paid job). Part Two: rent GPUs and resell the capacity only when
          the payback math works, and when not to. {b.pages} pages, PDF, EPUB and HTML.
        </p>
        <BookSignup source={source} variant="inline" />
      </div>
    </aside>
  );
}
