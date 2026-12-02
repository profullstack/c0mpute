"use client";

import { useMemo, useState } from "react";
import { useFormToken } from "./book-signup";
import { domainOf, INVITE_CAPS, isFreemail, parseEmailList } from "@/lib/books/invites";

type Result = { sent: string[]; skipped: { email: string; why: string }[]; invited_total: number };

/** "+ invite your whole team": paste many addresses on your own domain; each gets one plain invite. */
export function BookInvite({ slug, token, inviter, invitedBefore }: { slug: string; token: string; inviter: string; invitedBefore: number }) {
  const formToken = useFormToken();
  const domain = domainOf(inviter);
  const freemail = isFreemail(domain);
  const [raw, setRaw] = useState("");
  const [removed, setRemoved] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [total, setTotal] = useState(invitedBefore);

  const parsed = useMemo(() => parseEmailList(raw).filter((e) => !removed.includes(e)), [raw, removed]);
  const local = (e: string) => (e === inviter ? "that is you" : domainOf(e) !== domain ? `not @${domain}` : "");

  async function send() {
    setBusy(true);
    setErr("");
    try {
      const r = await fetch(`/api/v1/books/${slug}/invite`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ t: token, emails: parsed, form_token: formToken, company_website: "" }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      setResult(j as Result);
      setTotal((j as Result).invited_total);
      setRaw("");
      setRemoved([]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not send.");
    } finally {
      setBusy(false);
    }
  }

  if (freemail)
    return (
      <p className="text-xs text-[var(--color-dim)] leading-5">
        Team invites work from a company address, so colleagues know who sent them. {domain} is a personal mailbox domain: forward them the page instead,{" "}
        <a href={`/books/${slug}`}>c0mpute.com/books/{slug}</a>.
      </p>
    );

  return (
    <div className="space-y-3">
      <p className="text-sm">
        <span className="accent font-semibold">+ invite your whole team</span>{" "}
        <span className="text-[var(--color-dim)]">(e.g. everyone@{domain})</span>
      </p>
      {total > 0 && <p className="text-sm" role="status">You invited {total} {total === 1 ? "teammate" : "teammates"}. Thank you.</p>}
      <textarea
        value={raw}
        onChange={(e) => setRaw(e.target.value)}
        rows={3}
        placeholder={`bob@${domain}, everyone@${domain}\n(paste a list: commas, spaces or new lines)`}
        className="w-full bg-[var(--color-panel)] border border-[var(--color-rule)] rounded px-3 py-2 text-sm font-mono"
        aria-label="Teammates' email addresses"
      />
      {parsed.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label="Addresses to invite">
          {parsed.map((e) => (
            <li key={e} className={`text-xs border rounded px-2 py-1 flex items-center gap-2 ${local(e) ? "border-[var(--color-warn)]" : "border-[var(--color-rule)]"}`}>
              <span className="font-mono">{e}</span>
              {local(e) && <span className="text-[var(--color-warn)]">{local(e)}</span>}
              <button type="button" onClick={() => setRemoved([...removed, e])} aria-label={`remove ${e}`} className="text-[var(--color-dim)] hover:text-[var(--color-fg)]">
                x
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={send} disabled={busy || !parsed.length || !formToken} className="px-4 py-2 rounded text-sm font-semibold bg-[var(--color-accent)] text-black disabled:opacity-60">
          {busy ? "sending..." : `send ${parsed.length || ""} invite${parsed.length === 1 ? "" : "s"}`}
        </button>
        <span className="text-xs text-[var(--color-dim)]">
          @{domain} only · up to {INVITE_CAPS.perInviterPerDay} a day · one plain email each, naming you · never added to a list
        </span>
      </div>
      {err && <p className="text-xs text-[var(--color-warn)]" role="alert">{err}</p>}
      {result && (
        <div className="text-xs space-y-1" role="status">
          {result.sent.length > 0 && <p className="accent">Sent to {result.sent.join(", ")}.</p>}
          {result.skipped.length > 0 && (
            <ul className="text-[var(--color-dim)]">
              {result.skipped.map((s) => (
                <li key={s.email}>
                  skipped {s.email}: {s.why}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
