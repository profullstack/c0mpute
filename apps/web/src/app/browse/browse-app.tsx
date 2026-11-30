"use client";

// c0mpute.com/browse: watch and drive a remote browser (DIP 0041).
// A WebSocket to a gateway's /browse/v1/ws bridge carries Chrome DevTools
// Protocol JSON to a TronBrowser headless session on a c0mpute node. The
// page is a CDP screencast (Page.startScreencast) drawn into an <img>; input
// goes back as Input.dispatchMouseEvent / dispatchKeyEvent / insertText.
// The link (after #) holds the session and its token and never reaches a server.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  BROWSE_GATEWAY_PREF,
  BROWSE_STORE_NAME,
  type BrowseSession,
  bridgeWsUrl,
  DEFAULT_BROWSE_GATEWAY,
  modifiers,
  parseBrowseLink,
  toPage,
  urlFromBar,
  viewLinkFor,
} from "@/lib/browse-link";

type Tab = { targetId: string; title: string; url: string };
type Meta = { deviceWidth: number; deviceHeight: number };

function load<T>(key: string, fallback: T): T {
  try {
    const v = window.localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode */
  }
}

export default function BrowseApp() {
  const [session, setSession] = useState<BrowseSession | null>(null);
  const [saved, setSaved] = useState<BrowseSession[]>([]);
  const [gateway, setGateway] = useState(DEFAULT_BROWSE_GATEWAY);
  const [paste, setPaste] = useState("");
  const [bad, setBad] = useState(false);

  useEffect(() => {
    setSaved(load<BrowseSession[]>(BROWSE_STORE_NAME, []));
    setGateway(load<string>(BROWSE_GATEWAY_PREF, DEFAULT_BROWSE_GATEWAY));
    const s = parseBrowseLink(window.location.hash);
    if (s) {
      setSession(s);
      const list = load<BrowseSession[]>(BROWSE_STORE_NAME, []).filter((x) => x.id !== s.id || x.m !== s.m);
      list.unshift(s);
      save(BROWSE_STORE_NAME, list.slice(0, 20));
    }
  }, []);

  const open = (s: BrowseSession) => {
    window.history.replaceState(null, "", `#b=${btoa(JSON.stringify({ v: 1, ...s })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`);
    setSession(s);
  };

  if (session) return <Viewer session={session} gateway={gateway} onClose={() => (window.history.replaceState(null, "", "/browse"), setSession(null))} />;

  return (
    <main className="bw-home">
      <header className="bw-section">
        <h1 className="accent">c0mpute browse</h1>
        <p>Watch and drive a remote browser running on the c0mpute network: TronBrowser headless on a c0mpute node, streamed to this page over the Chrome DevTools Protocol. Works on a phone.</p>
        <p>
          <a href="/rent/browser">Start a session →</a> <span className="bw-dim">($0.005 a minute from your c0mpute balance, billed in 5-minute blocks, nothing if it never starts)</span>
        </p>
      </header>
      <section className="bw-section">
        <h2>open a link</h2>
        <form
          className="bw-row"
          onSubmit={(e) => {
            e.preventDefault();
            const s = parseBrowseLink(paste);
            setBad(!s);
            if (s) open(s);
          }}
        >
          <input className="bw-input" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder="https://c0mpute.com/browse#b=..." aria-label="session link" />
          <button className="bw-btn" type="submit">
            open
          </button>
        </form>
        {bad && <p className="bw-warn">That is not a c0mpute browse link.</p>}
      </section>
      {saved.length > 0 && (
        <section className="bw-section">
          <h2>recent on this device</h2>
          <ul className="bw-list">
            {saved.map((s) => (
              <li key={`${s.id}-${s.m}`} className="bw-card">
                <button className="bw-link" onClick={() => open(s)}>
                  {s.id} <span className="bw-dim">({s.m === "view" ? "watch only" : "drive"})</span>
                </button>
                <button
                  className="bw-btn bw-quiet"
                  onClick={() => {
                    const list = saved.filter((x) => x !== s);
                    setSaved(list);
                    save(BROWSE_STORE_NAME, list);
                  }}
                >
                  forget
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="bw-section bw-dim">
        <h2>how it travels</h2>
        <p>
          This page talks TLS to a gateway, and the gateway reaches the node over an encrypted libp2p stream. The gateway relays the CDP messages (so it could read them); for an end-to-end path from code, use <code>c0mpute rent cdp &lt;id&gt;</code>. A watch-only link cannot click, type or
          navigate: the node itself refuses everything but the screencast.
        </p>
        <label className="bw-row">
          gateway{" "}
          <input
            className="bw-input"
            value={gateway}
            onChange={(e) => {
              setGateway(e.target.value);
              save(BROWSE_GATEWAY_PREF, e.target.value);
            }}
          />
        </label>
      </section>
    </main>
  );
}

function Viewer({ session, gateway, onClose }: { session: BrowseSession; gateway: string; onClose: () => void }) {
  const control = session.m === "control";
  const ws = useRef<WebSocket | null>(null);
  const nextId = useRef(1);
  const pending = useRef(new Map<number, (r: Record<string, unknown>) => void>());
  const sessionId = useRef<string | null>(null);
  const meta = useRef<Meta>({ deviceWidth: 1280, deviceHeight: 800 });
  const img = useRef<HTMLImageElement | null>(null);
  const keys = useRef<HTMLInputElement | null>(null);
  const [status, setStatus] = useState("reaching the gateway...");
  const [live, setLive] = useState(false);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [bar, setBar] = useState("");
  const [editing, setEditing] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [copied, setCopied] = useState("");

  const send = useCallback((method: string, params: Record<string, unknown> = {}, onPage = true) => {
    const s = ws.current;
    if (!s || s.readyState !== WebSocket.OPEN) return Promise.resolve({} as Record<string, unknown>);
    const id = nextId.current++;
    return new Promise<Record<string, unknown>>((res) => {
      pending.current.set(id, res);
      s.send(JSON.stringify({ id, method, params, ...(onPage && sessionId.current ? { sessionId: sessionId.current } : {}) }));
    });
  }, []);

  const attach = useCallback(
    async (targetId: string) => {
      if (sessionId.current) {
        send("Page.stopScreencast").catch(() => {});
        send("Target.detachFromTarget", { sessionId: sessionId.current }, false).catch(() => {});
      }
      sessionId.current = null;
      const r = (await send("Target.attachToTarget", { targetId, flatten: true }, false)) as { sessionId?: string };
      if (!r.sessionId) return;
      sessionId.current = r.sessionId;
      setCurrent(targetId);
      if (control) send("Target.activateTarget", { targetId }, false);
      await send("Page.enable");
      const box = img.current?.parentElement?.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      await send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: Math.round((box?.width ?? 1280) * dpr), maxHeight: Math.round((box?.height ?? 800) * dpr), everyNthFrame: 1 });
    },
    [send, control],
  );

  useEffect(() => {
    let closedByUs = false;
    let s: WebSocket;
    try {
      s = new WebSocket(bridgeWsUrl(gateway));
    } catch {
      setStatus("that gateway address is not valid");
      return;
    }
    ws.current = s;
    let greeted = false;
    s.onopen = () => {
      setStatus("reaching the node over the c0mpute network...");
      s.send(JSON.stringify({ v: 1, w: session.w, id: session.id, token: session.a }));
    };
    s.onclose = (e) => {
      setLive(false);
      if (!closedByUs) setStatus(e.reason || "the session closed (it may have ended)");
    };
    s.onmessage = async (ev) => {
      const data = typeof ev.data === "string" ? ev.data : "";
      if (!greeted) {
        greeted = true;
        if (!data.startsWith("ok ")) return setStatus(`unexpected answer: ${data.slice(0, 80)}`);
        setStatus("");
        setLive(true);
        await send("Target.setDiscoverTargets", { discover: true }, false);
        const t = (await send("Target.getTargets", {}, false)) as { targetInfos?: { targetId: string; type: string; title: string; url: string }[] };
        const pages = (t.targetInfos ?? []).filter((x) => x.type === "page").map((x) => ({ targetId: x.targetId, title: x.title, url: x.url }));
        const used = pages.find((p) => p.url !== "about:blank");
        if (used || !control) {
          setTabs(pages);
          if (used ?? pages[0]) attach((used ?? pages[0])!.targetId);
          return;
        }
        // Only blank tabs: the browser's first about:blank tab can come up
        // wedged (it never answers Page.* commands), so start on a fresh tab
        // and close the blank ones.
        const c = (await send("Target.createTarget", { url: "about:blank" }, false)) as { targetId?: string };
        for (const p of pages) send("Target.closeTarget", { targetId: p.targetId }, false);
        if (c.targetId) {
          setTabs([{ targetId: c.targetId, title: "", url: "about:blank" }]);
          attach(c.targetId);
        }
        return;
      }
      let m: { id?: number; result?: Record<string, unknown>; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
      try {
        m = JSON.parse(data);
      } catch {
        return;
      }
      if (typeof m.id === "number") {
        const cb = pending.current.get(m.id);
        pending.current.delete(m.id);
        if (m.error && m.error.message) setStatus(m.error.message);
        cb?.(m.result ?? {});
        return;
      }
      const p = m.params ?? {};
      switch (m.method) {
        case "Page.screencastFrame": {
          if (m.sessionId !== sessionId.current) return;
          const md = p.metadata as Meta | undefined;
          if (md) meta.current = { deviceWidth: md.deviceWidth, deviceHeight: md.deviceHeight };
          if (img.current) img.current.src = `data:image/jpeg;base64,${p.data}`;
          s.send(JSON.stringify({ id: nextId.current++, method: "Page.screencastFrameAck", params: { sessionId: p.sessionId }, sessionId: m.sessionId }));
          break;
        }
        case "Target.targetCreated":
        case "Target.targetInfoChanged": {
          const ti = p.targetInfo as { targetId: string; type: string; title: string; url: string };
          if (ti?.type !== "page") return;
          setTabs((old) => {
            const i = old.findIndex((x) => x.targetId === ti.targetId);
            const tab = { targetId: ti.targetId, title: ti.title, url: ti.url };
            if (i < 0) return [...old, tab];
            const out = old.slice();
            out[i] = tab;
            return out;
          });
          break;
        }
        case "Target.targetDestroyed":
          setTabs((old) => old.filter((x) => x.targetId !== p.targetId));
          break;
      }
    };
    return () => {
      closedByUs = true;
      s.close();
      ws.current = null;
      sessionId.current = null;
      pending.current.clear();
    };
  }, [gateway, session, attempt, send, attach, control]);

  // A tab closed under us: move to another.
  useEffect(() => {
    if (!live || !current || tabs.some((t) => t.targetId === current)) return;
    if (tabs[0]) attach(tabs[0].targetId);
  }, [tabs, current, live, attach]);

  const tab = tabs.find((t) => t.targetId === current);
  useEffect(() => {
    if (!editing) setBar(tab?.url && tab.url !== "about:blank" ? tab.url : "");
  }, [tab?.url, editing]);

  const point = (e: { clientX: number; clientY: number }) => {
    const el = img.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return toPage(e.clientX - r.left, e.clientY - r.top, r, { width: el.naturalWidth, height: el.naturalHeight }, meta.current);
  };

  const mouse = (type: string, e: React.PointerEvent | React.MouseEvent, extra: Record<string, unknown> = {}) => {
    if (!control) return;
    const pt = point(e);
    if (!pt) return;
    const button = "button" in e && e.button === 2 ? "right" : "left";
    send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, modifiers: modifiers(e), button: type === "mouseMoved" ? "none" : button, clickCount: type === "mouseMoved" ? 0 : 1, ...extra });
  };

  const lastMove = useRef(0);
  const onKey = (e: React.KeyboardEvent, down: boolean) => {
    if (!control) return;
    // Printable characters go through insertText (on the input event) so phone keyboards work too.
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return;
    e.preventDefault();
    send("Input.dispatchKeyEvent", {
      type: down ? "rawKeyDown" : "keyUp",
      key: e.key,
      code: e.code,
      windowsVirtualKeyCode: e.keyCode,
      nativeVirtualKeyCode: e.keyCode,
      modifiers: modifiers(e),
      ...(down && e.key === "Enter" ? { text: "\r" } : {}),
    });
    if (down && e.key === "Enter") send("Input.dispatchKeyEvent", { type: "char", key: "Enter", text: "\r" });
  };

  const navigate = async (to: string) => {
    const url = urlFromBar(to);
    if (!url) return;
    setEditing(false);
    await send("Page.navigate", { url });
  };
  const history = async (delta: number) => {
    const h = (await send("Page.getNavigationHistory")) as { currentIndex?: number; entries?: { id: number }[] };
    const e = h.entries?.[(h.currentIndex ?? 0) + delta];
    if (e) send("Page.navigateToHistoryEntry", { entryId: e.id });
  };
  const share = async (link: string, what: string) => {
    try {
      if (navigator.share) await navigator.share({ title: "c0mpute browse", url: link });
      else await navigator.clipboard.writeText(link);
      setCopied(what);
      setTimeout(() => setCopied(""), 2500);
    } catch {
      /* cancelled */
    }
  };
  const viewLink = viewLinkFor(session);

  return (
    <div className="bw-app">
      <div className="bw-tabs" role="tablist" aria-label="tabs">
        {tabs.map((t) => (
          <div key={t.targetId} className={`bw-tab${t.targetId === current ? " bw-tab-on" : ""}`} role="tab" aria-selected={t.targetId === current}>
            <button className="bw-tab-title" onClick={() => attach(t.targetId)} title={t.url}>
              {t.title || t.url || "new tab"}
            </button>
            {control && tabs.length > 1 && (
              <button className="bw-tab-x" aria-label="close tab" onClick={() => send("Target.closeTarget", { targetId: t.targetId }, false)}>
                ×
              </button>
            )}
          </div>
        ))}
        {control && (
          <button
            className="bw-tab-new"
            aria-label="new tab"
            onClick={async () => {
              const c = (await send("Target.createTarget", { url: "about:blank" }, false)) as { targetId?: string };
              if (c.targetId) attach(c.targetId);
            }}
          >
            +
          </button>
        )}
      </div>
      <form
        className="bw-bar"
        onSubmit={(e) => {
          e.preventDefault();
          navigate(bar);
        }}
      >
        {control && (
          <>
            <button type="button" className="bw-nav" aria-label="back" onClick={() => history(-1)}>
              ‹
            </button>
            <button type="button" className="bw-nav" aria-label="forward" onClick={() => history(1)}>
              ›
            </button>
            <button type="button" className="bw-nav" aria-label="reload" onClick={() => send("Page.reload")}>
              ↻
            </button>
          </>
        )}
        <input
          className="bw-url"
          value={bar}
          readOnly={!control}
          onFocus={() => setEditing(true)}
          onBlur={() => setEditing(false)}
          onChange={(e) => setBar(e.target.value)}
          placeholder={control ? "search or type a URL" : ""}
          aria-label="address"
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        {control && (
          <button type="button" className="bw-nav" aria-label="keyboard" onClick={() => keys.current?.focus()}>
            ⌨
          </button>
        )}
        {viewLink && (
          <button type="button" className="bw-nav" aria-label="share a watch-only link" title="share a watch-only link" onClick={() => share(viewLink, "watch-only link")}>
            ⇪
          </button>
        )}
        <button type="button" className="bw-nav" aria-label="close" onClick={onClose}>
          ✕
        </button>
      </form>
      {!control && <p className="bw-banner">watching only: this link cannot click, type or navigate</p>}
      {copied && <p className="bw-banner">{copied} copied</p>}
      <div
        className="bw-screen"
        onContextMenu={(e) => e.preventDefault()}
        onWheel={(e) => {
          if (!control) return;
          const pt = point(e);
          if (pt) send("Input.dispatchMouseEvent", { type: "mouseWheel", x: pt.x, y: pt.y, deltaX: e.deltaX, deltaY: e.deltaY, modifiers: modifiers(e) });
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          ref={img}
          className="bw-frame"
          alt={tab?.title ? `remote page: ${tab.title}` : "remote browser"}
          draggable={false}
          onPointerDown={(e) => {
            (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
            mouse("mousePressed", e);
            keys.current?.focus({ preventScroll: true });
          }}
          onPointerUp={(e) => mouse("mouseReleased", e)}
          onPointerMove={(e) => {
            const now = performance.now();
            if (now - lastMove.current < 40) return;
            lastMove.current = now;
            mouse("mouseMoved", e);
          }}
        />
        {!live && (
          <div className="bw-overlay">
            <p>{status || "connecting..."}</p>
            <button className="bw-btn" onClick={() => setAttempt((a) => a + 1)}>
              reconnect
            </button>
          </div>
        )}
      </div>
      <input
        ref={keys}
        className="bw-keys"
        aria-label="type into the remote page"
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        onKeyDown={(e) => onKey(e, true)}
        onKeyUp={(e) => onKey(e, false)}
        onInput={(e) => {
          const el = e.currentTarget;
          if (control && el.value) send("Input.insertText", { text: el.value });
          el.value = "";
        }}
      />
      {status && live && <p className="bw-status">{status}</p>}
    </div>
  );
}
