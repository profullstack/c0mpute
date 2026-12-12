// c0mpute.com/book: the node handbook ("Run a c0mpute Node"). Same page as
// /books/[slug], fixed to that slug; /books/run-a-c0mpute-node 301s here
// (next.config). The emailed download links stay at /books/<slug>/download.
import BookPage, { generateMetadata as bookMetadata } from "../books/[slug]/page";
import { BOOK_HOME_SLUG } from "@/lib/books/catalog";

const params = Promise.resolve({ slug: BOOK_HOME_SLUG });

export const generateMetadata = () => bookMetadata({ params });

export default function Book({ searchParams }: { searchParams: Promise<{ link?: string }> }) {
  return BookPage({ params, searchParams });
}
