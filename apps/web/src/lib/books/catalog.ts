// The free books c0mpute.com gives away behind a confirmed email. The files
// live in apps/web/content/books/ (not public/), built from books/<slug>/ in
// the repo with `bash books/<slug>/scripts/build.sh --publish`. Only the cover
// is public (public/books/<slug>-cover.jpg).
//
// One lead store for every book, whichever site the reader signed up on: a
// brand site (moshscript.com) posts its form to this app (see cors.ts) and the
// source it reports is recorded with the lead.

export const BOOK_FORMATS = {
  pdf: { label: "PDF", type: "application/pdf", note: "6x9 pages, best for reading on a laptop or printing" },
  epub: { label: "EPUB", type: "application/epub+zip", note: "Kobo, Apple Books, Kindle (send to Kindle)" },
  html: { label: "HTML", type: "text/html; charset=utf-8", note: "one self-contained page for any browser" },
  md: { label: "Markdown", type: "text/markdown; charset=utf-8", note: "one file, renders on GitHub or any editor" },
  zip: { label: "Markdown, per chapter", type: "application/zip", note: "one .md per chapter" },
  txt: { label: "Plain text", type: "text/plain; charset=utf-8", note: "for a terminal, a pager or grep" },
} as const;
export type BookFormat = keyof typeof BOOK_FORMATS;
export const isBookFormat = (f: string): f is BookFormat => Object.hasOwn(BOOK_FORMATS, f);

export type BookPart = { title: string; chapters: string[] };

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
  /** Formats on offer (default pdf, epub, html). */
  formats?: BookFormat[];
  /** The canonical landing page when it lives on a brand site (e.g. https://moshscript.com/book). */
  home?: string;
  /** The product the book is about, when it is not c0mpute itself. */
  brand?: string;
  toc?: BookPart[];
  /** "Start here" lines for the welcome email and the download page. */
  start?: string[];
  /** A line added to every email footer, when set. */
  disclaimer?: string;
  /** The optional "also send me updates" checkbox wording. */
  updatesLabel?: string;
};

const DEFAULT_FORMATS: BookFormat[] = ["pdf", "epub", "html"];
export const bookFormats = (b: Book): BookFormat[] => b.formats ?? DEFAULT_FORMATS;
export const bookHasFormat = (b: Book, f: string): f is BookFormat => isBookFormat(f) && bookFormats(b).includes(f);

export const BOOKS: Book[] = [
  {
    slug: "run-a-c0mpute-node",
    title: "Run a c0mpute Node",
    subtitle: "Hardware rental arbitrage, with the math left in",
    pitch: "Free book: run a c0mpute node + hardware rental arbitrage",
    description:
      "An operator handbook in two parts. Part One: install (one command with the operator script), configure, get paid for and secure a c0mpute node, with every paid lane and who gets paid. Part Two: rent GPUs and servers and resell the capacity on c0mpute only when the payback math works, with formulas, worked examples and a chapter on when not to.",
    pages: 110,
    words: 15500,
    edition: "December 2026",
    source: "https://github.com/profullstack/c0mpute/tree/master/books/run-a-c0mpute-node",
    disclaimer: "Not financial advice.",
    toc: [
      {
        title: "Part One: run a c0mpute node",
        chapters: [
          "What a node sells: RAM-tiered roles, every lane and who gets paid",
          "Install: the one-liner, the one-command operator script, Docker and app stores",
          "Roles, disk share, models, concurrency and pricing your bids",
          "Your account, the dashboards and the fleet CLI",
          "Getting paid: payouts in crypto through CoinPay, the 5% house fee",
          "Keeping it healthy: updates, alerts, disk, one identity per machine",
          "Security, the egress guard, Scallion relaying and open ports",
          "Common failures and fixes",
        ],
      },
      {
        title: "Part Two: hardware rental arbitrage",
        chapters: [
          "The arbitrage, plainly: owned vs bought vs rented",
          "Your all-in cost, idle hours included",
          "Pricing at about 2x, and turning it into a token price",
          "The payback math: break-even utilisation, worked examples, buy vs rent",
          "Where to rent, and autoscaling rented nodes",
          "Prepaid balances, the billing guard, growing only from profit",
          "Risks, and when not to do this",
          "A 30-day plan and a worksheet",
        ],
      },
      {
        title: "Experimental features",
        chapters: [
          "The slab chunk store: stored chunks packed into a few large files, with synced writes",
          "Auto Earn: a broker for outside marketplaces, inside a spending cap, in shadow mode",
        ],
      },
    ],
  },
  {
    slug: "moshscript",
    title: "moshscript",
    subtitle: "The definitive guide to the first programming language with a built-in distributed AI engine",
    pitch: "Free book: moshscript, shell scripts with the c0mpute network built in",
    description:
      "For developers and ops people who write shell scripts and want agents and distributed compute in them. moshscript is JavaScript with moshcode's command vocabulary: $(cmd) runs a command on the c0mpute network, ai() asks the network's models, and the herd verbs drive coding agents. The book covers install, the language, every global, backends and dry runs, quoting, exit codes, pricing, the security model and a cookbook of real scripts, each one run against the live network with its real output printed.",
    pages: 145,
    words: 19600,
    edition: "Edition 1.1, December 2026",
    source: "https://github.com/profullstack/c0mpute/tree/master/books/moshscript",
    formats: ["pdf", "epub", "html", "md", "zip", "txt"],
    home: "https://moshscript.com/book",
    brand: "moshscript",
    updatesLabel: "Also send me the occasional update about new editions of this book and moshscript releases (optional).",
    toc: [
      {
        title: "Chapters",
        chapters: [
          "What moshscript is",
          "Install and your first script",
          "The language: secretly all JavaScript",
          "The command globals",
          "$(cmd) on the c0mpute network",
          "Backends, dry runs and quoting",
          "Exit codes, stderr and errors",
          "ai(): the network's models",
          "Pricing and your balance",
          "The security model",
          "Agent herds",
          "Cookbook: real scripts",
          "Troubleshooting",
          "Reference",
        ],
      },
    ],
    start: [
      "Install moshcode, which ships moshscript: npm i -g moshcode (or curl -fsSL https://moshcoding.com/install.sh | sh)",
      "Sign in so $(cmd) and ai() run on the network: c0mpute login",
      "Read the sample chapter online: https://moshscript.com/book/sample",
      "Copy a working script from the examples: https://moshscript.com/#examples",
    ],
  },
];

export const DEFAULT_BOOK = BOOKS[0];
export const bookBySlug = (slug: string) => BOOKS.find((b) => b.slug === slug);
/** The node handbook is the c0mpute.com book: it lives at /book. Others stay at /books/<slug>. */
export const BOOK_HOME_SLUG = "run-a-c0mpute-node";
export const bookPath = (b: Pick<Book, "slug">) => (b.slug === BOOK_HOME_SLUG ? "/book" : `/books/${b.slug}`);
export const bookCover = (b: Book) => `/books/${b.slug}-cover.jpg`;
