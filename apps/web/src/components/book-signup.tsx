"use client";

import { useEffect, useState } from "react";

// The one email box every capture point uses (landing page, inline callouts,
// the strip above the footer). Same consented lead store, same gated download
// flow; `source` records which page it was on.

const SLUG = "run-a-c0mpute-node";

export function useFormToken() {
  const [token, setToken] = useState("");
  useEffect(() => {
    let live = true;
    fetch("/api/v1/books/form-token", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => live && setToken(String(j.token ?? "")))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return token;
}

const UPDATES_LABEL = "Also send me the occasional update about new editions and c0mpute operator news (optional).";

export function BookSignup({
  source,
  variant = "card",
  slug = SLUG,
  updatesLabel = UPDATES_LABEL,
}: {
  source: string;
  variant?: "card" | "inline" | "strip";
  slug?: string;
  updatesLabel?: string;
}) {
  const token = useFormToken();
  const [email, setEmail] = useState("");
  const [consent, setConsent] = useState(false);
  const [updates, setUpdates] = useState(false);
  const [trap, setTrap] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [msg, setMsg] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!consent) {
      setState("error");
      setMsg("Tick the box so we can email you the link.");
      return;
    }
    setState("sending");
    try {
      const r = await fetch(`/api/v1/books/${slug}/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, consent, updates, source, form_token: token, company_website: trap }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      setState("sent");
      setMsg(j.message || "Check your inbox for the download link.");
    } catch (err) {
      setState("error");
      setMsg(err instanceof Error ? err.message : "Something went wrong.");
    }
  }

  if (state === "sent")
    return (
      <p className={variant === "strip" ? "text-xs" : "text-sm"} role="status">
        <span className="accent">Sent.</span> {msg} The link works for 7 days and also confirms your address.
      </p>
    );

  const compact = variant !== "card";
  return (
    <form onSubmit={submit} className={compact ? "space-y-2" : "space-y-3"} aria-label="Get the free book by email">
      <div className="flex flex-wrap gap-2 items-stretch">
        <label className="sr-only" htmlFor={`book-email-${source}`}>Email</label>
        <input
          id={`book-email-${source}`}
          type="email"
          required
          autoComplete="email"
          placeholder="you@company.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="flex-1 min-w-[12rem] bg-[var(--color-panel)] border border-[var(--color-rule)] rounded px-3 py-2 text-sm"
        />
        <button type="submit" disabled={state === "sending"} className="px-4 py-2 rounded text-sm font-semibold bg-[var(--color-accent)] text-black disabled:opacity-60">
          {state === "sending" ? "sending..." : "email me the book"}
        </button>
      </div>
      {/* Honeypot: people never see it; form-filling bots do. */}
      <input type="text" name="company_website" tabIndex={-1} autoComplete="off" value={trap} onChange={(e) => setTrap(e.target.value)} className="hidden" aria-hidden="true" />
      <label className={`flex gap-2 items-start ${compact ? "text-xs" : "text-xs"} text-[var(--color-dim)] leading-5`}>
        <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1" />
        <span>
          Email me the download link. c0mpute keeps this address and where I signed up, and nothing else (<a href="/privacy">privacy</a>). Every email has an unsubscribe link.
        </span>
      </label>
      {variant === "card" && (
        <label className="flex gap-2 items-start text-xs text-[var(--color-dim)] leading-5">
          <input type="checkbox" checked={updates} onChange={(e) => setUpdates(e.target.checked)} className="mt-1" />
          <span>{updatesLabel}</span>
        </label>
      )}
      {state === "error" && (
        <p className="text-xs text-[var(--color-warn)]" role="alert">
          {msg}
        </p>
      )}
    </form>
  );
}
