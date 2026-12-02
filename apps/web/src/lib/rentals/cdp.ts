// A small Chrome DevTools Protocol client for the MCP browser_* tools (DIP 0041).
// It reaches a remote browser the same way the c0mpute.com/browse viewer does:
// a WebSocket to a gateway's /browse/v1/ws bridge, a hello naming the host,
// rental and token, then CDP JSON both ways. Each tool call is one short
// session: attach to the first tab, do one thing, close.

export type BrowserRef = { gateway: string; host: string; id: string; token: string };
export type Send = (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
export type Page = { send: Send; waitFor: (event: string, ms: number) => Promise<boolean>; targetId: string };

export function bridgeUrl(gateway: string): string {
  const u = new URL(gateway);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  u.pathname = "/browse/v1/ws";
  u.search = "";
  u.hash = "";
  return u.toString();
}

/** Open a session, attach to the first page (making one if there is none), run `fn`. */
export async function withPage<T>(ref: BrowserRef, fn: (page: Page) => Promise<T>, timeoutMs = 45_000, Ws: typeof WebSocket = WebSocket): Promise<T> {
  const ws = new Ws(bridgeUrl(ref.gateway));
  let next = 1;
  const pending = new Map<number, { ok: (v: Record<string, unknown>) => void; fail: (e: Error) => void }>();
  const waiters: { event: string; sessionId?: string; done: () => void }[] = [];
  let ready: ((access: string) => void) | null = null;
  let closed: ((e: Error) => void) | null = null;
  const opened = new Promise<string>((res, rej) => {
    ready = res;
    closed = rej;
  });
  const failAll = (e: Error) => {
    closed?.(e);
    for (const p of pending.values()) p.fail(e);
    pending.clear();
  };
  ws.onopen = () => ws.send(JSON.stringify({ v: 1, w: ref.host, id: ref.id, token: ref.token }));
  ws.onclose = (ev) => failAll(new Error(ev.reason || "the gateway closed the session"));
  ws.onerror = () => failAll(new Error("could not reach the gateway"));
  ws.onmessage = (ev) => {
    const data = typeof ev.data === "string" ? ev.data : "";
    if (ready) {
      const r = ready;
      ready = null;
      if (data.startsWith("ok ")) r(data.slice(3));
      else failAll(new Error(`unexpected gateway answer: ${data.slice(0, 80)}`));
      return;
    }
    let m: { id?: number; result?: Record<string, unknown>; error?: { message?: string }; method?: string; sessionId?: string };
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof m.id === "number") {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p?.fail(new Error(m.error.message ?? "CDP error"));
      else p?.ok(m.result ?? {});
      return;
    }
    if (m.method) {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]!;
        if (w.event === m.method && (!w.sessionId || w.sessionId === m.sessionId)) {
          waiters.splice(i, 1);
          w.done();
        }
      }
    }
  };
  const raw = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<Record<string, unknown>>((ok, fail) => {
      const id = next++;
      pending.set(id, { ok, fail });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`the browser did not answer in ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
  });
  try {
    return await Promise.race([
      (async () => {
        await opened;
        const { targetInfos } = (await raw("Target.getTargets")) as { targetInfos?: { targetId: string; type: string; url: string }[] };
        const pages = (targetInfos ?? []).filter((t) => t.type === "page");
        // The browser's first about:blank tab can come up wedged (it never
        // answers Page.* commands), so a session that has only blank tabs
        // gets a fresh one and the blank ones are closed.
        let targetId = pages.find((t) => t.url !== "about:blank")?.targetId;
        if (!targetId) {
          targetId = String((await raw("Target.createTarget", { url: "about:blank" })).targetId);
          for (const p of pages) raw("Target.closeTarget", { targetId: p.targetId }).catch(() => {});
        }
        const { sessionId } = (await raw("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
        const send: Send = (method, params) => raw(method, params ?? {}, sessionId);
        const waitFor = (event: string, ms: number) =>
          new Promise<boolean>((res) => {
            const t = setTimeout(() => res(false), ms);
            waiters.push({ event, sessionId, done: () => (clearTimeout(t), res(true)) });
          });
        return await fn({ send, waitFor, targetId });
      })(),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
}

/** Only http(s) pages; the host's egress guard keeps private networks out either way. */
export function navigableUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 4000) return null;
  try {
    const u = new URL(raw.includes("://") ? raw : `https://${raw}`);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}
