"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { DEFAULT_BOOK } from "@/lib/books/catalog";

// A small, dismissible toast announcing the current edition of the free book.
// Shown once per edition: dismissing it (or opening the book) stores the
// edition in localStorage, so the next edition shows it again. Not an ad unit.
const HIDE = ["/book", "/books", "/desktop", "/chat", "/signin", "/oauth", "/checkout", "/dashboard", "/account"];
const KEY = "c0:book-toast";
const DELAY_MS = 6000;

export function BookToast() {
  const path = usePathname() || "/";
  const [show, setShow] = useState(false);
  const edition = DEFAULT_BOOK.edition;
  const hidden = HIDE.some((p) => path === p || path.startsWith(p + "/"));

  useEffect(() => {
    if (hidden) return;
    let seen: string | null = null;
    try {
      seen = localStorage.getItem(KEY);
    } catch {}
    if (seen === edition) return;
    const t = setTimeout(() => setShow(true), DELAY_MS);
    return () => clearTimeout(t);
  }, [hidden, edition]);

  const dismiss = () => {
    try {
      localStorage.setItem(KEY, edition);
    } catch {}
    setShow(false);
  };

  if (!show || hidden) return null;
  return (
    <aside
      role="status"
      aria-label="New edition of the free book"
      className="fixed bottom-4 right-4 left-4 sm:left-auto z-40 sm:max-w-sm border border-[var(--color-accent-dim)] rounded-lg bg-[var(--color-panel)] shadow-lg p-4 text-xs leading-5"
    >
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss"
        className="absolute top-2 right-3 text-[var(--color-dim)] hover:text-[var(--color-fg)] !border-0"
      >
        ×
      </button>
      <p className="accent font-semibold pr-4">
        New edition ({edition}): {DEFAULT_BOOK.title}
      </p>
      <p className="mt-1 text-[var(--color-dim)]">{TOAST_LINE}</p>
      <p className="mt-2">
        <Link href="/book" onClick={dismiss}>
          Get the free book at c0mpute.com/book
        </Link>
      </p>
    </aside>
  );
}

/** One line on what changed in this edition. */
const TOAST_LINE = "The free operator handbook, updated: one-command setup with operator.sh, RAM-tiered roles, the disk share, paid live relays, and every lane that pays.";
