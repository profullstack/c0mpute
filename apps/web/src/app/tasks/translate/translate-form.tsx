"use client";

import { useState } from "react";
import { LANGUAGES, MAX_TRANSLATE_CHARS, translateBody } from "@/lib/models/translate";

const BTN = "inline-block text-sm font-bold px-4 py-2 min-w-28 cursor-pointer bg-[var(--color-accent)] text-[var(--color-bg)] hover:opacity-80 disabled:opacity-50";
const INPUT = "block w-full border border-[var(--color-rule)] bg-transparent px-3 py-2 text-sm";

export function TranslateForm() {
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState("");
  const [err, setErr] = useState("");
  const [signIn, setSignIn] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setOut("");
    setErr("");
    setSignIn(false);
    try {
      const r = await fetch("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(translateBody(String(form.get("text")), String(form.get("language")))) });
      const j = (await r.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } | string };
      if (r.status === 401) setSignIn(true);
      else if (!r.ok) setErr((typeof j.error === "object" ? j.error?.message : j.error) || `the network answered ${r.status}; try again`);
      else setOut(j.choices?.[0]?.message?.content?.trim() || "The model sent nothing back; try again.");
    } catch {
      setErr("could not reach c0mpute; try again");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4" aria-label="Translate">
      <form onSubmit={submit} className="space-y-4">
        <label className="block space-y-1 text-sm">
          <span>Text, in any language</span>
          <textarea name="text" rows={6} maxLength={MAX_TRANSLATE_CHARS} required className={INPUT} />
        </label>
        <label className="block space-y-1 text-sm">
          <span>Translate into</span>
          <select name="language" defaultValue="Spanish" className={`${INPUT} max-w-md`}>
            {LANGUAGES.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
        </label>
        <button type="submit" className={BTN} disabled={busy}>
          {busy ? "Translating…" : "Translate"}
        </button>
      </form>
      <div aria-live="polite" className="text-sm space-y-2">
        {out && (
          <p dir="auto" className="whitespace-pre-wrap border border-[var(--color-rule)] p-4">
            {out}
          </p>
        )}
        {signIn && (
          <p>
            <a href={`/signin?next=${encodeURIComponent("/tasks/translate")}`}>Sign in</a> to translate.
          </p>
        )}
        {err && <p role="alert">{err}</p>}
      </div>
    </section>
  );
}
