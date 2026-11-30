// The free books c0mpute.com gives away behind a confirmed email. The files
// live in apps/web/content/books/ (not public/), built from books/<slug>/ in
// the repo with `bash books/<slug>/scripts/build.sh --publish`. Only the cover
// is public (public/books/<slug>-cover.jpg).

export const BOOK_FORMATS = {
  pdf: { label: "PDF", type: "application/pdf", note: "6x9 pages, best for reading on a laptop or printing" },
  epub: { label: "EPUB", type: "application/epub+zip", note: "Kobo, Apple Books, Kindle (send to Kindle)" },
  html: { label: "HTML", type: "text/html; charset=utf-8", note: "one self-contained page for any browser" },
} as const;
export type BookFormat = keyof typeof BOOK_FORMATS;
export const isBookFormat = (f: string): f is BookFormat => Object.hasOwn(BOOK_FORMATS, f);

export type Book = {
  slug: string;
  title: string;
  subtitle: string;
  /** One line for cards and the signup strip. */
  pitch: string;
  description: string;
  pages: number;
  words: number;
  edition: string;
  source: string;
};

export const BOOKS: Book[] = [
  {
    slug: "run-a-c0mpute-node",
    title: "Run a c0mpute Node",
    subtitle: "Hardware rental arbitrage, with the math left in",
    pitch: "Free book: run a c0mpute node + hardware rental arbitrage",
    description:
      "An operator handbook in two parts. Part One: install, configure, get paid for and secure a c0mpute node. Part Two: rent GPUs and servers and resell the capacity on c0mpute only when the payback math works, with formulas, worked examples and a chapter on when not to.",
    pages: 96,
    words: 12800,
    edition: "November 2026",
    source: "https://github.com/profullstack/c0mpute/tree/master/books/run-a-c0mpute-node",
  },
];

export const DEFAULT_BOOK = BOOKS[0];
export const bookBySlug = (slug: string) => BOOKS.find((b) => b.slug === slug);
export const bookPath = (b: Book) => `/books/${b.slug}`;
export const bookCover = (b: Book) => `/books/${b.slug}-cover.jpg`;
