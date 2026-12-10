"use client";

// c0mpute.com/browse: watch and drive a remote browser (DIP 0041).
// A WebSocket to a gateway's /browse/v1/ws bridge carries Chrome DevTools
// Protocol JSON to a TronBrowser session on a c0mpute node. The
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
  keyAction,
  SELECTION_EXPRESSION,
  type KeyLike,
  modifiers,
  parseBrowseLink,
  parseSelectMenu,
  SELECT_HOOK,
  SELECT_OPEN_EXPRESSION,
  selectChooseExpression,
  type SelectMenu,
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

type RentalView = {
  id: string;
  kind: string;
  status: string;
  error: string | null;
  expires_at: string | null;
  minutes?: number;
  max_cost_usd?: number;
  browser?: { link: string };
};
type ApiError = { message?: string; code?: string; top_up_url?: string };
type Phase =
  | { k: "idle" }
  | { k: "confirm"; url: string }
  | { k: "creating"; url: string }
  | { k: "waiting"; url: string; id: string; status: string; since: number }
  | { k: "error"; url: string | null; message: string; topUp?: string; signIn?: boolean };

/** Session minutes started from the address bar, and what that can cost at most. */
export const QUICK_MINUTES = 30;
const PER_MINUTE = 0.005;
const QUICK_MAX_USD = Math.round(QUICK_MINUTES * PER_MINUTE * 100) / 100;
/** Give up waiting for a host after this (the rental is stopped, nothing charged). */
const WAIT_MS = 4 * 60_000;

const STATUS_TEXT: Record<string, string> = {
  pending: "waiting for a free host on the c0mpute network...",
  starting: "a host took it: starting the browser...",
  running: "connected, opening the page...",
};

function signInUrl(url: string | null) {
  // The sign-in route keeps `next` only up to 512 characters.
  const withUrl = url ? `/browse?u=${encodeURIComponent(url)}` : "/browse";
  const next = withUrl.length <= 500 ? withUrl : "/browse";
  return `/api/auth/coinpay/login?next=${encodeURIComponent(next)}`;
}

export default function BrowseApp() {
  const [session, setSession] = useState<BrowseSession | null>(null);
  const [startUrl, setStartUrl] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState<BrowseSession[]>([]);
  const [gateway, setGateway] = useState(DEFAULT_BROWSE_GATEWAY);
  const [address, setAddress] = useState("");
  const [paste, setPaste] = useState("");
  const [bad, setBad] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  // undefined: checking; null: signed out; array: signed in.
  const [rentals, setRentals] = useState<RentalView[] | null | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>({ k: "idle" });

  const loadRentals = useCallback(async () => {
    try {
      const r = await fetch("/api/v1/rentals", { cache: "no-store" });
      if (r.status === 401) return setRentals(null), null;
      if (!r.ok) return setRentals([]), [];
      const list = ((await r.json()) as { data: RentalView[] }).data;
      setRentals(list);
      return list;
    } catch {
      setRentals([]);
      return [];
    }
  }, []);

  const open = useCallback((s: BrowseSession, url?: string) => {
    window.history.replaceState(null, "", `/browse#b=${btoa(JSON.stringify({ v: 1, ...s })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`);
    const list = load<BrowseSession[]>(BROWSE_STORE_NAME, []).filter((x) => x.id !== s.id || x.m !== s.m);
    list.unshift(s);
    save(BROWSE_STORE_NAME, list.slice(0, 20));
    setStartUrl(url);
    setSession(s);
  }, []);

  useEffect(() => {
    setSaved(load<BrowseSession[]>(BROWSE_STORE_NAME, []));
    setGateway(load<string>(BROWSE_GATEWAY_PREF, DEFAULT_BROWSE_GATEWAY));
    const s = parseBrowseLink(window.location.hash);
    if (s) return open(s);
    // Back from sign-in with the address the person typed.
    const u = new URLSearchParams(window.location.search).get("u");
    const url = u ? urlFromBar(u) : null;
    if (url) {
      setAddress(url);
      window.history.replaceState(null, "", "/browse");
    }
    loadRentals().then((list) => {
      if (url && list) setPhase({ k: "confirm", url });
    });
  }, [open, loadRentals]);

  const running = (rentals ?? []).find((r) => r.kind === "browser" && r.status === "running" && r.browser?.link);

  const go = (raw: string) => {
    const url = urlFromBar(raw);
    if (!url) return setPhase({ k: "error", url: null, message: "Type a web address (example.com) or something to search for." });
    if (rentals === null) {
      window.location.href = signInUrl(url);
      return;
    }
    if (running) {
      const s = parseBrowseLink(running.browser!.link);
      if (s) return open(s, url);
    }
    setPhase({ k: "confirm", url });
  };

  const start = async (url: string) => {
    setPhase({ k: "creating", url });
    let r: Response;
    try {
      r = await fetch("/api/v1/rentals", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "browser", minutes: QUICK_MINUTES }) });
    } catch {
      return setPhase({ k: "error", url, message: "Could not reach c0mpute.com. Check your connection and try again." });
    }
    const j = (await r.json().catch(() => ({}))) as { rental?: RentalView; error?: ApiError };
    if (r.status === 401) return setPhase({ k: "error", url, message: "You are signed out.", signIn: true });
    if (!r.ok || !j.rental) {
      const e = j.error ?? {};
      if (e.code === "no_account") return setPhase({ k: "error", url, message: "Sessions are paid from your c0mpute balance: connect CoinPay first.", signIn: true });
      return setPhase({ k: "error", url, message: e.message ?? `c0mpute.com answered ${r.status}`, topUp: e.top_up_url });
    }
    setPhase({ k: "waiting", url, id: j.rental.id, status: j.rental.status, since: Date.now() });
  };

  // Follow a starting session until it runs, fails or takes too long.
  useEffect(() => {
    if (phase.k !== "waiting") return;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      if (Date.now() - phase.since > WAIT_MS) {
        await fetch(`/api/v1/rentals/${phase.id}/stop`, { method: "POST" }).catch(() => {});
        return setPhase({ k: "error", url: phase.url, message: "No host started the browser within 4 minutes, so it was cancelled. Nothing was charged. Try again in a minute." });
      }
      try {
        const r = await fetch(`/api/v1/rentals/${phase.id}`, { cache: "no-store" });
        const j = (await r.json().catch(() => ({}))) as { rental?: RentalView; error?: ApiError };
        const v = j.rental;
        if (!r.ok || !v) {
          if (r.status >= 500) return void setTimeout(tick, 3000);
          return setPhase({ k: "error", url: phase.url, message: j.error?.message ?? `c0mpute.com answered ${r.status}` });
        }
        if (v.status === "running" && v.browser?.link) {
          const s = parseBrowseLink(v.browser.link);
          if (s) return open(s, phase.url);
        }
        if (v.status === "failed" || v.status === "stopped" || v.status === "expired") {
          return setPhase({ k: "error", url: phase.url, message: v.error ?? `The session ${v.status} before it started. Nothing was charged.` });
        }
        if (v.status !== phase.status) setPhase({ ...phase, status: v.status });
      } catch {
        /* a blip: try again */
      }
      setTimeout(tick, 2000);
    };
    const t = setTimeout(tick, 1500);
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [phase, open]);

  if (session)
    return (
      <Viewer
        session={session}
        gateway={gateway}
        initialUrl={startUrl}
        onClose={() => {
          window.history.replaceState(null, "", "/browse");
          setSession(null);
          setStartUrl(undefined);
          setPhase({ k: "idle" });
          loadRentals();
        }}
      />
    );

  const busy = phase.k === "creating" || phase.k === "waiting";
  return (
    <main className="bw-home">
      <header className="bw-section bw-hero">
        <h1 className="accent">c0mpute browse</h1>
        <p className="bw-dim">A real browser on a c0mpute node, on your screen. Type an address to start.</p>
        <form
          className="bw-go"
          onSubmit={(e) => {
            e.preventDefault();
            go(address);
          }}
        >
          <input
            className="bw-input bw-big"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="search or type a URL"
            aria-label="address"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            disabled={busy}
          />
          <button className="bw-btn" type="submit" disabled={busy}>
            go
          </button>
        </form>
        {rentals === undefined && <p className="bw-dim">checking your account...</p>}
        {rentals === null && phase.k === "idle" && (
          <p className="bw-dim">
            You will sign in with CoinPay first (sessions are paid from your c0mpute balance), then come straight back here with your address.
          </p>
        )}
        {running && phase.k === "idle" && (
          <p className="bw-dim">
            Your session {running.id} is running until {running.expires_at?.slice(11, 16)} UTC: the address opens there, at no extra start cost.
          </p>
        )}
        {phase.k === "confirm" && (
          <div className="bw-panel" role="dialog" aria-label="start a session">
            <p>
              Open <strong>{phase.url}</strong> in a new remote browser session: up to {QUICK_MINUTES} minutes, at most <strong className="accent">${QUICK_MAX_USD.toFixed(2)}</strong> from your c0mpute balance
              ($0.005 a minute, billed in 5-minute blocks only once it is up; stop it sooner and pay less).
            </p>
            <p className="bw-row">
              <button className="bw-btn" onClick={() => start(phase.url)} autoFocus>
                start for up to ${QUICK_MAX_USD.toFixed(2)}
              </button>
              <button className="bw-btn bw-quiet" onClick={() => setPhase({ k: "idle" })}>
                cancel
              </button>
            </p>
          </div>
        )}
        {busy && (
          <div className="bw-panel" aria-live="polite">
            <ol className="bw-steps">
              <li className="bw-done">session requested</li>
              <li className={phase.k === "waiting" && phase.status !== "pending" ? "bw-done" : "bw-now"}>{phase.k === "creating" ? "asking c0mpute.com..." : STATUS_TEXT.pending}</li>
              <li className={phase.k === "waiting" && phase.status === "starting" ? "bw-now" : ""}>{STATUS_TEXT.starting}</li>
              <li>connect and open {phase.url}</li>
            </ol>
            <p className="bw-dim">Usually under a minute. Nothing is charged until the browser is up.</p>
          </div>
        )}
        {phase.k === "error" && (
          <div className="bw-panel bw-err" role="alert">
            <p>{phase.message}</p>
            <p className="bw-row">
              {phase.topUp && (
                <a className="bw-btn" href={phase.topUp}>
                  top up your balance
                </a>
              )}
              {phase.signIn && (
                <a className="bw-btn" href={signInUrl(phase.url)}>
                  sign in with CoinPay
                </a>
              )}
              {phase.url && !phase.signIn && (
                <button className="bw-btn bw-quiet" onClick={() => go(phase.url!)}>
                  try again
                </button>
              )}
            </p>
          </div>
        )}
      </header>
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
      <Plugins signedIn={rentals === undefined ? undefined : rentals !== null} />
      <section className="bw-section">
        <button className="bw-link bw-dim" onClick={() => setShowPaste((v) => !v)} aria-expanded={showPaste}>
          have a session link someone shared? open it
        </button>
        {showPaste && (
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
        )}
        {bad && <p className="bw-warn">That is not a c0mpute browse link (it should contain #b=).</p>}
      </section>
      <section className="bw-section bw-dim">
        <h2>how it works</h2>
        <p>
          The browser runs on a c0mpute node and streams to this page over the Chrome DevTools Protocol; your clicks and keys go back the same way. This page talks TLS to a gateway, and the gateway
          reaches the node over an encrypted libp2p stream (the gateway relays the messages, so it could read them; <code>c0mpute rent cdp &lt;id&gt;</code> is end to end). A watch-only link cannot
          click, type or navigate: the node itself refuses everything but the screencast. More: <a href="/rent/browser">sessions, pricing, CLI and API</a>.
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

type StoreExt = { slug: string; name: string; summary: string; version: string | null; icon_url: string | null; store_url: string; bundled: boolean };
type Prefs = { on: string[]; off: string[]; enabled: string[] };

/**
 * The plugins a session starts with: TronBrowser store extensions
 * (tronbrowser.dev/store). MarkSyncr and CoinPay Wallet are built in and on
 * unless switched off; saved on the account, used from the next session.
 */
function Plugins({ signedIn }: { signedIn: boolean | undefined }) {
  const [store, setStore] = useState<StoreExt[] | null>(null);
  const [storeErr, setStoreErr] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [max, setMax] = useState(12);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/v1/rentals/extensions", { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { store?: StoreExt[]; store_error?: string | null; mine?: Prefs | null; max?: number }) => {
        setStore(j.store ?? []);
        setStoreErr(j.store_error ?? null);
        if (j.mine) setPrefs(j.mine);
        if (j.max) setMax(j.max);
      })
      .catch(() => setStoreErr("could not load the TronBrowser store"));
  }, [signedIn]);

  const isOn = (x: StoreExt) => (x.bundled ? !(prefs?.off ?? []).includes(x.slug) : (prefs?.on ?? []).includes(x.slug));
  const toggle = async (x: StoreExt) => {
    if (!signedIn) {
      window.location.href = "/api/auth/coinpay/login?next=%2Fbrowse";
      return;
    }
    const cur = prefs ?? { on: [], off: [], enabled: [] };
    const on = x.bundled ? cur.on : isOn(x) ? cur.on.filter((s) => s !== x.slug) : [...cur.on, x.slug];
    const off = !x.bundled ? cur.off : isOn(x) ? [...cur.off, x.slug] : cur.off.filter((s) => s !== x.slug);
    if (on.length > max) return setMsg(`at most ${max} store plugins`);
    setBusy(true);
    setMsg("");
    try {
      const r = await fetch("/api/v1/rentals/extensions", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ on, off }) });
      const j = (await r.json().catch(() => ({}))) as { mine?: Prefs; error?: { message?: string } };
      if (!r.ok || !j.mine) return setMsg(j.error?.message ?? `c0mpute.com answered ${r.status}`);
      setPrefs(j.mine);
      setMsg("saved: your next session starts with these");
    } catch {
      setMsg("could not save; try again");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="bw-section" aria-labelledby="bw-plugins">
      <h2 id="bw-agent">for your AI agent</h2>
      <p className="bw-dim">
        Let an agent drive a session while you watch here. Tell it: <code>Set up a c0mpute remote browser for yourself by reading https://c0mpute.com/browser.md</code>
      </p>
      <h2 id="bw-plugins">plugins</h2>
      <p className="bw-dim">
        Extensions from the <a href="https://tronbrowser.dev/store/">TronBrowser store</a> your sessions start with. MarkSyncr (bookmark sync) and CoinPay Wallet are built in. Changes apply to your next session
        {signedIn === false ? "; sign in to choose" : ""}.
      </p>
      {storeErr && <p className="bw-warn">{storeErr}</p>}
      {store === null && !storeErr && <p className="bw-dim">loading the store...</p>}
      {store && (
        <ul className="bw-list bw-plugins">
          {store.map((x) => (
            <li key={x.slug} className="bw-card bw-plugin">
              {x.icon_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img className="bw-plugin-icon" src={x.icon_url} alt="" width={28} height={28} />
              ) : (
                <span className="bw-plugin-icon" aria-hidden="true" />
              )}
              <span className="bw-plugin-text">
                <a href={x.store_url}>{x.name}</a> {x.bundled && <span className="bw-dim">(built in)</span>}
                <br />
                <span className="bw-dim">{x.summary}</span>
              </span>
              <label className="bw-switch">
                <input type="checkbox" checked={signedIn ? isOn(x) : x.bundled} disabled={busy || signedIn === undefined} onChange={() => toggle(x)} aria-label={`${x.name} in new sessions`} />
                {(signedIn ? isOn(x) : x.bundled) ? "on" : "off"}
              </label>
            </li>
          ))}
        </ul>
      )}
      {msg && (
        <p className="bw-dim" role="status">
          {msg}
        </p>
      )}
    </section>
  );
}

// Sign-in inside the session is c0mpute's own (CoinPay, passkey or password), done by the
// person in the remote tab. We never plant their c0mpute session in it: the node that
// hosts the browser can read everything in it.
const C0MPUTE_SIGN_IN = "https://c0mpute.com/signin?next=%2Faccount";

// Screencast JPEG quality, and the lower one a slow link drops to.
const CAST_QUALITY = 50;
const CAST_QUALITY_SLOW = 40;
// How much staler than the best frame the typical frame may arrive before the link counts as slow.
const SLOW_LAG_MS = 250;
// Pointer moves are coalesced: at most one per MOVE_MS, always the latest position.
const MOVE_MS = 16;

/** The parts of a pointer event a mouse event to the remote page needs. */
type MouseLike = { clientX: number; clientY: number; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; button?: number };

function Viewer({ session, gateway, initialUrl, onClose }: { session: BrowseSession; gateway: string; initialUrl?: string; onClose: () => void }) {
  const control = session.m === "control";
  const ws = useRef<WebSocket | null>(null);
  const nextId = useRef(1);
  const pending = useRef(new Map<number, (r: Record<string, unknown>) => void>());
  const sessionId = useRef<string | null>(null);
  const meta = useRef<Meta>({ deviceWidth: 1280, deviceHeight: 800 });
  const img = useRef<HTMLImageElement | null>(null);
  const castSize = useRef({ maxWidth: 1280, maxHeight: 800 });
  const castQuality = useRef(CAST_QUALITY);
  const frameAges = useRef<number[]>([]);
  const bestAge = useRef(Infinity);
  const keys = useRef<HTMLInputElement | null>(null);
  const openedInitial = useRef(false);
  const retries = useRef(0);
  const [status, setStatus] = useState("reaching the gateway...");
  const [live, setLive] = useState(false);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [bar, setBar] = useState("");
  const [editing, setEditing] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [copied, setCopied] = useState("");
  // A remote <select> that was clicked: its options, drawn here (see SELECT_HOOK).
  const [menu, setMenu] = useState<(SelectMenu & { left: number; top: number; maxHeight: number }) | null>(null);
  // The hidden input that carries keys to the remote page has focus.
  const [typing, setTyping] = useState(false);
  // Extensions loaded in the remote browser (its toolbar is not in the screencast, so they are listed here).
  const [exts, setExts] = useState<{ id: string; name: string; popup: string | null }[] | null>(null);
  const [extOpen, setExtOpen] = useState(false);

  // onPage: true sends to the attached tab, false to the browser, a string to that CDP session.
  const send = useCallback((method: string, params: Record<string, unknown> = {}, onPage: boolean | string = true) => {
    const s = ws.current;
    if (!s || s.readyState !== WebSocket.OPEN) return Promise.resolve({} as Record<string, unknown>);
    const id = nextId.current++;
    return new Promise<Record<string, unknown>>((res) => {
      pending.current.set(id, res);
      const sid = typeof onPage === "string" ? onPage : onPage ? sessionId.current : null;
      s.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
    });
  }, []);

  // The remote page's selected text, re-read after every pointer release and key
  // release. The local copy/cut event has to set the clipboard synchronously, so
  // it uses this cache; a fresh read follows and overwrites it when it differs.
  const remoteSelection = useRef("");
  const readSelection = useCallback(async (): Promise<string> => {
    const r = (await send("Runtime.evaluate", { expression: SELECTION_EXPRESSION, returnByValue: true }).catch(() => ({}))) as {
      result?: { value?: unknown };
    };
    const v = typeof r.result?.value === "string" ? r.result.value : "";
    remoteSelection.current = v;
    return v;
  }, [send]);
  const selectionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshSelection = useCallback(() => {
    if (selectionTimer.current) clearTimeout(selectionTimer.current);
    selectionTimer.current = setTimeout(() => void readSelection(), 120);
  }, [readSelection]);
  const flash = useCallback((what: string) => {
    setCopied(what);
    setTimeout(() => setCopied(""), 2500);
  }, []);
  /** Copy (or cut) the remote selection to this device's clipboard, from a fresh read. */
  const copyRemote = useCallback(
    async (label: "copied" | "cut") => {
      const v = await readSelection();
      if (!v) return false;
      try {
        await navigator.clipboard.writeText(v);
        flash("selection");
        return true;
      } catch {
        return false;
      }
    },
    [readSelection, flash],
  );
  /** Paste this device's clipboard into the remote page. */
  const pasteLocal = useCallback(
    (text: string) => {
      if (text) send("Input.insertText", { text });
    },
    [send],
  );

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
      const answered = await Promise.race([send("Page.enable").then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 8000))]);
      if (!answered) {
        setStatus(control ? "this tab is not answering: open a new tab (+) to continue" : "this tab is not answering");
        return;
      }
      setStatus("");
      if (control) {
        // <select> menus are drawn here, not by the remote browser (see SELECT_HOOK).
        send("Page.addScriptToEvaluateOnNewDocument", { source: SELECT_HOOK }).catch(() => {});
        send("Runtime.evaluate", { expression: SELECT_HOOK }).catch(() => {});
      }
      const box = img.current?.parentElement?.getBoundingClientRect();
      // Frames at CSS size (never 2x) and quality 50: roughly a third of the bytes of 2x/70,
      // which is most of what a frame costs to cross the network.
      const dpr = Math.min(1, window.devicePixelRatio || 1);
      castSize.current = { maxWidth: Math.round((box?.width ?? 1280) * dpr), maxHeight: Math.round((box?.height ?? 800) * dpr) };
      castQuality.current = CAST_QUALITY;
      frameAges.current = [];
      bestAge.current = Infinity;
      await send("Page.startScreencast", { format: "jpeg", quality: CAST_QUALITY, ...castSize.current, everyNthFrame: 1 });
    },
    [send, control],
  );

  // A slow link restarts the screencast at a lower quality so frames get smaller. Slow
  // means frames arrive stale: how long after capture (metadata.timestamp) a frame shows
  // up, minus the best seen so far (that cancels clock skew and the fixed path delay).
  // Staleness, not the gap between frames, because a quiet page sends few frames anyway.
  const noteFrame = useCallback((captured?: number) => {
    if (castQuality.current <= CAST_QUALITY_SLOW || typeof captured !== "number") return;
    const age = Date.now() - captured * 1000;
    const f = frameAges.current;
    f.push(age);
    if (f.length > 9) f.shift();
    if (f.length < 9) return;
    const best = Math.min(...f, bestAge.current);
    bestAge.current = best;
    const lags = f.map((a) => a - best).sort((a, b) => a - b);
    if (lags[4] <= SLOW_LAG_MS) return;
    castQuality.current = CAST_QUALITY_SLOW;
    send("Page.stopScreencast").catch(() => {});
    send("Page.startScreencast", { format: "jpeg", quality: CAST_QUALITY_SLOW, ...castSize.current, everyNthFrame: 1 }).catch(() => {});
  }, [send]);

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
      if (closedByUs) return;
      // A browser that is still starting (or a host that is briefly busy):
      // retry a few times on its own before asking the person to.
      if (!greeted && retries.current < 6 && /not answering yet|stream closed|timed out|could not reach|gateway busy/i.test(e.reason || "")) {
        retries.current += 1;
        setStatus(`the browser is still starting, retrying (${retries.current} of 6)...`);
        setTimeout(() => setAttempt((a) => a + 1), 3000);
        return;
      }
      setStatus(e.reason || "the session closed (it may have ended)");
    };
    s.onmessage = async (ev) => {
      const data = typeof ev.data === "string" ? ev.data : "";
      if (!greeted) {
        greeted = true;
        if (!data.startsWith("ok ")) return setStatus(`unexpected answer: ${data.slice(0, 80)}`);
        setStatus("");
        setLive(true);
        retries.current = 0;
        await send("Target.setDiscoverTargets", { discover: true }, false);
        const t = (await send("Target.getTargets", {}, false)) as { targetInfos?: { targetId: string; type: string; title: string; url: string }[] };
        const pages = (t.targetInfos ?? []).filter((x) => x.type === "page").map((x) => ({ targetId: x.targetId, title: x.title, url: x.url }));
        // Opened with an address (from the /browse address bar): a fresh tab
        // straight to it; blank tabs are closed (the first one can be wedged).
        if (control && initialUrl && !openedInitial.current) {
          openedInitial.current = true;
          const c = (await send("Target.createTarget", { url: initialUrl }, false)) as { targetId?: string };
          for (const p of pages) if (p.url === "about:blank") send("Target.closeTarget", { targetId: p.targetId }, false);
          if (c.targetId) {
            setTabs([...pages.filter((p) => p.url !== "about:blank"), { targetId: c.targetId, title: "", url: initialUrl }]);
            attach(c.targetId);
          } else setStatus("the browser did not open the page");
          return;
        }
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
          noteFrame((md as { timestamp?: number } | undefined)?.timestamp);
          // Newer hosts ack every frame themselves and drop this ack; older hosts
          // need it before Chrome sends the next frame.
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
  }, [gateway, session, attempt, send, attach, control, initialUrl, noteFrame]);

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

  /** After a click: if it hit a remote <select>, open its options here, under the pointer. */
  const openSelect = async (clientX: number, clientY: number) => {
    const r = (await send("Runtime.evaluate", { expression: SELECT_OPEN_EXPRESSION, returnByValue: true }).catch(() => ({}))) as {
      result?: { value?: unknown };
    };
    const m = parseSelectMenu(r?.result?.value);
    const screen = img.current?.parentElement?.getBoundingClientRect();
    if (!m || !screen) return;
    const left = Math.max(4, Math.min(clientX - screen.left, screen.width - 220));
    const below = screen.bottom - clientY - 8;
    const above = clientY - screen.top - 8;
    const down = below >= 160 || below >= above;
    const maxHeight = Math.max(120, Math.min(360, down ? below : above));
    const top = down ? clientY - screen.top + 4 : Math.max(4, clientY - screen.top - maxHeight - 4);
    setMenu({ ...m, left, top, maxHeight });
  };

  const mouse = (type: string, e: MouseLike, extra: Record<string, unknown> = {}) => {
    if (!control) return;
    const pt = point(e);
    if (!pt) return;
    const button = "button" in e && e.button === 2 ? "right" : "left";
    send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, modifiers: modifiers(e), button: type === "mouseMoved" ? "none" : button, clickCount: type === "mouseMoved" ? 0 : 1, ...extra });
  };

  // Pointer moves: at most one per MOVE_MS, always the newest position (a move
  // that comes early waits, and any later one replaces it).
  const lastMove = useRef(0);
  const pendingMove = useRef<MouseLike | null>(null);
  const moveTimer = useRef<number | null>(null);
  const flushMove = () => {
    if (moveTimer.current !== null) window.clearTimeout(moveTimer.current);
    moveTimer.current = null;
    const m = pendingMove.current;
    pendingMove.current = null;
    if (!m) return;
    lastMove.current = performance.now();
    mouse("mouseMoved", m);
  };
  const queueMove = (e: React.PointerEvent) => {
    pendingMove.current = { clientX: e.clientX, clientY: e.clientY, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey };
    if (moveTimer.current !== null) return;
    const wait = lastMove.current + MOVE_MS - performance.now();
    if (wait <= 0) flushMove();
    else moveTimer.current = window.setTimeout(flushMove, wait);
  };
  const mac = useRef(false);
  useEffect(() => {
    mac.current = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  }, []);
  /** Send one key to the remote page. True when it was taken (the local default should not run). */
  const sendKey = useCallback(
    (e: KeyLike, down: boolean) => {
      if (!control) return false;
      const a = keyAction(e, down, mac.current);
      if (a === "input" || a === "paste") return false;
      for (const p of a.send) send("Input.dispatchKeyEvent", p);
      if (!down) refreshSelection();
      if (a.clip) {
        // Not prevented: the browser's own copy/cut event fires next and puts the
        // cached selection on the clipboard; a fresh read then makes sure of it.
        void copyRemote(a.clip === "cut" ? "cut" : "copied");
        return false;
      }
      return true;
    },
    [control, send, refreshSelection, copyRemote],
  );
  const onKey = (e: React.KeyboardEvent, down: boolean) => {
    if (sendKey(e.nativeEvent, down)) e.preventDefault();
  };
  const focusKeys = () => {
    if (control) keys.current?.focus({ preventScroll: true });
  };

  // Keys typed while nothing on this page has focus (after a click on the
  // frame's margin, a closed menu, a returning tab) still go to the remote
  // page: take focus back and send them.
  useEffect(() => {
    if (!control || !live) return;
    const onDoc = (e: KeyboardEvent) => {
      const a = document.activeElement;
      if (a && a !== document.body && a !== img.current?.parentElement) return;
      if (e.type === "keydown") focusKeys();
      if (sendKey(e, e.type === "keydown")) e.preventDefault();
    };
    document.addEventListener("keydown", onDoc);
    document.addEventListener("keyup", onDoc);
    return () => {
      document.removeEventListener("keydown", onDoc);
      document.removeEventListener("keyup", onDoc);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [control, live, sendKey]);

  // Copy, cut and paste between this device and the remote page. Only while the
  // remote page has the keyboard (the hidden input, the frame or nothing focused):
  // the address bar keeps its own clipboard.
  useEffect(() => {
    if (!control || !live) return;
    const driving = () => {
      const a = document.activeElement;
      return !a || a === document.body || a === keys.current || a === img.current?.parentElement;
    };
    const onCopy = (e: ClipboardEvent) => {
      if (!driving() || !remoteSelection.current) return;
      e.clipboardData?.setData("text/plain", remoteSelection.current);
      e.preventDefault();
    };
    const onPaste = (e: ClipboardEvent) => {
      if (!driving() || e.target === keys.current) return; // the hidden input handles its own
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (text) {
        e.preventDefault();
        pasteLocal(text);
      }
    };
    document.addEventListener("copy", onCopy);
    document.addEventListener("cut", onCopy);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("cut", onCopy);
      document.removeEventListener("paste", onPaste);
    };
  }, [control, live, pasteLocal]);

  const within = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
  /** Find the extensions running in the remote browser: attach to each extension worker and read its manifest. */
  const loadExtensions = async () => {
    setExtOpen(true);
    setExts(null);
    const t = (await send("Target.getTargets", {}, false)) as { targetInfos?: { targetId: string; type: string; url: string }[] };
    const cands = (t.targetInfos ?? []).filter((x) => /worker|background_page/.test(x.type) && (!x.url || x.url.startsWith("chrome-extension://")));
    const found = new Map<string, { id: string; name: string; popup: string | null }>();
    await Promise.all(
      cands.map(async (c) => {
        const a = (await within(send("Target.attachToTarget", { targetId: c.targetId, flatten: true }, false), 4000)) as { sessionId?: string } | null;
        if (!a?.sessionId) return;
        const r = (await within(
          send(
            "Runtime.evaluate",
            {
              expression:
                "(() => { const m = globalThis.chrome?.runtime?.getManifest?.(); return m ? JSON.stringify({ id: chrome.runtime.id, name: m.name, popup: (m.action || m.browser_action || {}).default_popup || null }) : null })()",
              returnByValue: true,
            },
            a.sessionId,
          ),
          4000,
        )) as { result?: { value?: string | null } } | null;
        send("Target.detachFromTarget", { sessionId: a.sessionId }, false);
        try {
          const v = r?.result?.value ? (JSON.parse(r.result.value) as { id: string; name: string; popup: string | null }) : null;
          if (v?.id) found.set(v.id, v);
        } catch {
          /* not an extension */
        }
      }),
    );
    setExts([...found.values()].sort((x, y) => x.name.localeCompare(y.name)));
  };
  const openTab = async (url: string) => {
    setExtOpen(false);
    const c = (await send("Target.createTarget", { url }, false)) as { targetId?: string };
    if (c.targetId) attach(c.targetId);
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
          <button
            type="button"
            className="bw-nav"
            aria-label="sign in with c0mpute"
            title="sign in with your c0mpute account in this browser"
            onClick={() => openTab(C0MPUTE_SIGN_IN)}
          >
            ⚿
          </button>
        )}
        {control && (
          <button
            type="button"
            className="bw-nav"
            aria-label="plugin store"
            title="TronBrowser plugin store (install into this session)"
            onClick={() => openTab("https://tronbrowser.dev/store/")}
          >
            ⧉
          </button>
        )}
        {control && (
          <button type="button" className="bw-nav" aria-label="extensions" title="extensions in this browser" aria-expanded={extOpen} onClick={() => (extOpen ? setExtOpen(false) : loadExtensions())}>
            🧩
          </button>
        )}
        {control && (
          <button type="button" className="bw-nav" aria-label="keyboard" onClick={() => keys.current?.focus()}>
            ⌨
          </button>
        )}
        {control && (
          <button
            type="button"
            className="bw-nav"
            aria-label="copy the remote selection to this device"
            title="copy the selection (Ctrl/Cmd+C)"
            onClick={async () => {
              await copyRemote("copied");
            }}
          >
            ⧉
          </button>
        )}
        {control && (
          <button
            type="button"
            className="bw-nav"
            aria-label="paste from this device into the remote page"
            title="paste (Ctrl/Cmd+V)"
            onClick={async () => {
              try {
                pasteLocal(await navigator.clipboard.readText());
              } catch {
                // Clipboard read refused (no permission): Ctrl/Cmd+V into the focused keys input still works.
                keys.current?.focus();
              }
            }}
          >
            📋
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
      {extOpen && (
        <div className="bw-ext" role="menu" aria-label="extensions">
          {exts === null && <p className="bw-dim">looking for extensions...</p>}
          {exts?.length === 0 && <p className="bw-dim">no extensions are running in this browser</p>}
          {exts?.map((x) => (
            <div key={x.id} className="bw-ext-row">
              <span>{x.name}</span>
              {x.popup ? (
                <button className="bw-btn" role="menuitem" onClick={() => openTab(`chrome-extension://${x.id}/${x.popup!.replace(/^\//, "")}`)}>
                  open
                </button>
              ) : (
                <span className="bw-dim">runs in the background</span>
              )}
            </div>
          ))}
          <p className="bw-row">
            <button className="bw-btn bw-quiet" role="menuitem" onClick={() => openTab("chrome://extensions/")}>
              manage extensions
            </button>
            <button className="bw-btn bw-quiet" role="menuitem" onClick={() => openTab("https://tronbrowser.dev/store/")}>
              plugin store
            </button>
          </p>
        </div>
      )}
      {!control && <p className="bw-banner">watching only: this link cannot click, type or navigate</p>}
      {copied && <p className="bw-banner">{copied} copied</p>}
      <div
        className={`bw-screen${control && live ? (typing ? " bw-typing" : " bw-idle") : ""}`}
        onContextMenu={(e) => e.preventDefault()}
        // A press on the frame must not take focus from the hidden input that
        // carries keys (an <img> is not focusable, so the browser's default
        // would blur it right after we focused it, and typing went nowhere).
        onMouseDown={(e) => {
          if (control) e.preventDefault();
        }}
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
            if (menu) {
              // A press outside the open menu closes it, like a native one.
              setMenu(null);
              send("Runtime.evaluate", { expression: selectChooseExpression(-1) }).catch(() => {});
              return;
            }
            (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
            flushMove();
            mouse("mousePressed", e);
            focusKeys();
          }}
          onPointerUp={(e) => {
            flushMove();
            mouse("mouseReleased", e);
            if (control) refreshSelection();
            // iOS opens the keyboard only for a focus inside the gesture's end.
            focusKeys();
            if (control && e.button === 0) void openSelect(e.clientX, e.clientY);
          }}
          onPointerMove={queueMove}
        />
        {menu && (
          <div
            className="bw-select"
            role="listbox"
            aria-label="choose an option"
            style={{ left: menu.left, top: menu.top, maxHeight: menu.maxHeight }}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setMenu(null);
                send("Runtime.evaluate", { expression: selectChooseExpression(-1) }).catch(() => {});
                focusKeys();
              }
            }}
          >
            {menu.options.map((o, n) => (
              <div key={o.i}>
                {o.group && o.group !== menu.options[n - 1]?.group && <div className="bw-select-group">{o.group}</div>}
                <button
                  type="button"
                  role="option"
                  aria-selected={o.i === menu.selected}
                  disabled={o.disabled}
                  autoFocus={o.i === menu.selected}
                  className={`bw-select-opt${o.i === menu.selected ? " bw-select-on" : ""}${o.group ? " bw-select-in" : ""}`}
                  onClick={() => {
                    setMenu(null);
                    send("Runtime.evaluate", { expression: selectChooseExpression(o.i) }).catch(() => {});
                    focusKeys();
                  }}
                >
                  {o.label || " "}
                </button>
              </div>
            ))}
          </div>
        )}
        {control && live && !typing && (
          <p className="bw-hint" aria-hidden="true">
            click the page to type
          </p>
        )}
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
        onFocus={() => setTyping(true)}
        onBlur={() => setTyping(false)}
        onKeyDown={(e) => onKey(e, true)}
        onKeyUp={(e) => onKey(e, false)}
        onPaste={(e) => {
          e.preventDefault();
          const text = e.clipboardData.getData("text/plain");
          if (control && text) send("Input.insertText", { text });
        }}
        onCompositionEnd={(e) => {
          const el = e.currentTarget;
          if (control && el.value) send("Input.insertText", { text: el.value });
          el.value = "";
        }}
        onInput={(e) => {
          // Phone keyboards and IME (their keydown carries no usable key).
          const el = e.currentTarget;
          if ((e.nativeEvent as InputEvent).isComposing) return;
          if (control && el.value) send("Input.insertText", { text: el.value });
          el.value = "";
        }}
      />
      {status && live && <p className="bw-status">{status}</p>}
    </div>
  );
}
