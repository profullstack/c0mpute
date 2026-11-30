"use client";

import { useState } from "react";
import { useFormToken } from "./book-signup";

/**
 * "Tell me when it is available": one email box, stored in the lead store
 * (notify_leads) with the page it was on. Same bot gate as the book forms.
 */
export function NotifyMe({ topic, source, what }: { topic: "rent-mac"; source: string; what: string }) {
  const token = useFormToken();
  const [email, setEmail] = useState("");
  const [consent, setConsent] = useState(false);
  const [trap, setTrap] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [msg, setMsg] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!consent) {
      setState("error");
      setMsg("Tick the box so we can email you.");
      return;
    }
    setState("sending");
    try {
      const r = await fetch("/api/v1/notify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, topic, consent, source, form_token: token, company_website: trap }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      setState("sent");
      setMsg(j.message || "Thanks.");
    } catch (err) {
      setState("error");
      setMsg(err instanceof Error ? err.message : "Something went wrong.");
    }
  }

  if (state === "sent")
    return (
      <p className="text-sm" role="status">
        <span className="accent">Got it.</span> {msg}
      </p>
    );

  return (
    <form onSubmit={submit} className="space-y-3" aria-label={`Email me when ${what} is available`}>
      <div className="flex flex-wrap gap-2 items-stretch">
        <label className="sr-only" htmlFor={`notify-email-${topic}`}>
          Email
        </label>
        <input
          id={`notify-email-${topic}`}
          type="email"
          required
          autoComplete="email"
          placeholder="you@company.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="flex-1 min-w-[12rem] bg-[var(--color-panel)] border border-[var(--color-rule)] rounded px-3 py-2 text-sm"
        />
        <button type="submit" disabled={state === "sending"} className="px-4 py-2 rounded text-sm font-semibold bg-[var(--color-accent)] text-black disabled:opacity-60">
          {state === "sending" ? "saving..." : "notify me"}
        </button>
      </div>
      {/* Honeypot: people never see it; form-filling bots do. */}
      <input type="text" name="company_website" tabIndex={-1} autoComplete="off" value={trap} onChange={(e) => setTrap(e.target.value)} className="hidden" aria-hidden="true" />
      <label className="flex gap-2 items-start text-xs text-[var(--color-dim)] leading-5">
        <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1" />
        <span>
          Email me once when {what} is available. c0mpute keeps this address and where I signed up, and nothing else (<a href="/privacy">privacy</a>).
        </span>
      </label>
      {state === "error" && (
        <p className="text-xs text-[var(--color-warn)]" role="alert">
          {msg}
        </p>
      )}
    </form>
  );
}
