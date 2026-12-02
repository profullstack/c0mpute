"use client";

import { useEffect, useState } from "react";

/** Set env vars for one installed plugin (names only come back; values are never shown again). */
export function EnvForm({ name, required, optional }: { name: string; required: string[]; optional: string[] }) {
  const [state, setState] = useState<"loading" | "signed-out" | "not-installed" | "ready">("loading");
  const [set, setSet] = useState<string[]>([]);
  const [msg, setMsg] = useState("");
  const keys = [...required, ...optional];

  useEffect(() => {
    fetch(`/api/v1/store/installed/${encodeURIComponent(name)}/env`, { credentials: "same-origin" })
      .then(async (r) => {
        if (r.status === 401) return setState("signed-out");
        if (r.status === 404) return setState("not-installed");
        const j = (await r.json()) as { set?: string[] };
        setSet(j.set ?? []);
        setState("ready");
      })
      .catch(() => setState("signed-out"));
  }, [name]);

  async function save(key: string, value: string | null) {
    setMsg("");
    const r = await fetch(`/api/v1/store/installed/${encodeURIComponent(name)}/env`, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ env: { [key]: value } }),
    });
    const j = (await r.json().catch(() => ({}))) as { set?: string[]; error?: { message?: string } };
    if (!r.ok) return setMsg(j.error?.message ?? `HTTP ${r.status}`);
    setSet(j.set ?? []);
    setMsg(value === null ? `${key} removed` : `${key} saved`);
  }

  if (state === "loading") return <p className="text-[var(--color-dim)]">…</p>;
  if (state === "signed-out") return <p>// <a href={`/chat?next=/store/${name}`}>sign in</a> to set them.</p>;
  if (state === "not-installed")
    return (
      <p>
        // install it first: <code>/plugin install {name}</code>
      </p>
    );
  return (
    <div className="space-y-2">
      {keys.map((k) => (
        <form
          key={k}
          className="flex flex-wrap gap-2 items-center"
          onSubmit={(e) => {
            e.preventDefault();
            const input = e.currentTarget.elements.namedItem("v") as HTMLInputElement;
            if (input.value) void save(k, input.value).then(() => (input.value = ""));
          }}
        >
          <code className="w-64">{k}</code>
          <span className="w-20 text-xs">{required.includes(k) ? "required" : "optional"}</span>
          <input name="v" type="password" autoComplete="off" placeholder={set.includes(k) ? "set (enter to replace)" : "not set"} className="flex-1 min-w-[10rem] px-2 py-1 bg-transparent !border border-[var(--color-rule)]" />
          <button className="px-3 py-1 !border border-[var(--color-accent)] accent">save</button>
          {set.includes(k) && (
            <button type="button" className="px-3 py-1 !border border-[var(--color-rule)]" onClick={() => void save(k, null)}>
              remove
            </button>
          )}
        </form>
      ))}
      {msg && <p className="text-xs">// {msg}</p>}
    </div>
  );
}
