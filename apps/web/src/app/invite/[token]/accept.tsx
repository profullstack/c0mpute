"use client";

import { useEffect, useState } from "react";

const cta = "border border-[var(--color-accent)] px-3 py-2 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";

export function AcceptInvite({ token }: { token: string }) {
  const [me, setMe] = useState<{ name: string | null } | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetch("/api/v1/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { name: string | null } | null) => setMe(j))
      .catch(() => setMe(null));
  }, []);
  if (me === undefined) return <p className="comment">checking your sign-in…</p>;
  if (!me)
    return (
      <p>
        <a className={cta} href={`/signin?next=${encodeURIComponent(`/invite/${token}`)}`}>
          sign in or create an account to accept
        </a>
      </p>
    );
  return (
    <div className="space-y-3">
      <p>You are signed in{me.name ? ` as ${me.name}` : ""}.</p>
      <button
        className={cta}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            const res = await fetch(`/api/v1/invites/${encodeURIComponent(token)}`, { method: "POST" });
            const j = (await res.json().catch(() => ({}))) as { room_id?: string | null; error?: { message?: string } };
            if (!res.ok) throw new Error(j.error?.message ?? `could not accept (${res.status})`);
            window.location.assign(j.room_id ? `/chat/rooms?room=${j.room_id}` : "/chat/rooms");
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
            setBusy(false);
          }
        }}
      >
        {busy ? "joining…" : "accept and join"}
      </button>
      {error && (
        <p role="alert" className="text-[var(--color-warn)]">
          {error}
        </p>
      )}
    </div>
  );
}
