"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { BookSignup } from "./book-signup";

// A slim signup strip just above the site footer (not inside it): our own
// free-book signup, not an ad unit. Hidden where it would repeat or get in the way.
const HIDE = ["/books", "/desktop", "/chat", "/signin", "/oauth", "/checkout", "/dashboard", "/account"];

export function BookStrip() {
  const path = usePathname() || "/";
  if (HIDE.some((p) => path === p || path.startsWith(p + "/"))) return null;
  return (
    <section className="border-t border-[var(--color-rule)] bg-[var(--color-panel)]" aria-label="Free book signup">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-4 grid gap-3 sm:grid-cols-[1fr_minmax(0,1.3fr)] items-start">
        <p className="text-xs leading-5 text-[var(--color-dim)]">
          <span className="accent font-semibold">Free book:</span> run a c0mpute node + hardware rental arbitrage.{" "}
          <Link href="/books/run-a-c0mpute-node">What is in it</Link>
        </p>
        <BookSignup source={`strip:${path.split("/")[1] || "home"}`.slice(0, 48)} variant="strip" />
      </div>
    </section>
  );
}
