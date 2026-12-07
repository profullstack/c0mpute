"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_GATEWAY,
  GATEWAY_KEY,
  STORE_KEY,
  type SavedDesktop,
  bridgeHello,
  bridgeUrl,
  parseLink,
  shareLink,
  timeLeft,
  upsert,
} from "@/lib/desktop-link";
import { typeChar } from "@/lib/desktop-keys";

// The few keysyms the toolbar sends (X11 keysymdef.h). noVNC's own table is
// not exported from the package entry point.
const XK = {
  Control_L: 0xffe3,
  Alt_L: 0xffe9,
  Super_L: 0xffeb,
  Escape: 0xff1b,
  Tab: 0xff09,
  BackSpace: 0xff08,
  Return: 0xff0d,
  Left: 0xff51,
  Up: 0xff52,
  Right: 0xff53,
  Down: 0xff54,
} as const;

// Minimal surface of noVNC's RFB we use.
type Rfb = EventTarget & {
  scaleViewport: boolean;
  resizeSession: boolean;
  clipViewport: boolean;
  showDotCursor: boolean;
  focusOnClick: boolean;
  viewOnly: boolean;
  sendKey(keysym: number, code: string | null, down?: boolean): void;
  sendCtrlAltDel(): void;
  clipboardPasteFrom(text: string): void;
  disconnect(): void;
  focus(): void;
};
type RfbCtor = new (target: HTMLElement, channel: WebSocket, opts: { credentials: { password: string; username?: string }; shared?: boolean }) => Rfb;

/** A mouse or trackpad is attached (a laptop, even one with a touch screen). */
function hasFinePointer() {
  return typeof window !== "undefined" && window.matchMedia?.("(any-pointer: fine)").matches === true;
}

/** How long the VNC handshake may take after the gateway's "ok" before we call it stuck. */
const HANDSHAKE_MS = 30_000;

function nowSecs() {
  return Math.floor(Date.now() / 1000);
}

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
    /* private mode or storage blocked: the page still works for this visit */
  }
}

type Phase = "idle" | "connecting" | "connected" | "dropped";

export default function DesktopApp() {
  const [desktops, setDesktops] = useState<SavedDesktop[]>([]);
  const [gateway, setGateway] = useState(DEFAULT_GATEWAY);
  const [paste, setPaste] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [active, setActive] = useState<SavedDesktop | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [status, setStatus] = useState("");
  const [now, setNow] = useState(nowSecs());

  const RFBRef = useRef<RfbCtor | null>(null);

  // Saved desktops + a link in the fragment (stripped right away so it does
  // not linger in history or get bookmarked).
  useEffect(() => {
    let list = load<SavedDesktop[]>(STORE_KEY, []).filter((x) => x && typeof x.id === "string");
    setGateway(load<string>(GATEWAY_KEY, DEFAULT_GATEWAY));
    const hash = window.location.hash;
    if (hash.startsWith("#d=")) {
      const d = parseLink(hash);
      history.replaceState(null, "", window.location.pathname + window.location.search);
      if (d) {
        list = upsert(list, d, nowSecs());
        save(STORE_KEY, list);
        setNotice(`added ${d.id}`);
      } else {
        setNotice("that link is not a c0mpute desktop link");
      }
    }
    setDesktops(list);
    const t = window.setInterval(() => setNow(nowSecs()), 30_000);
    // Load noVNC early so connect is instant (client only, never on the server).
    import("@novnc/novnc")
      .then((m) => {
        RFBRef.current = (m as unknown as { default: RfbCtor }).default;
      })
      .catch(() => setNotice("could not load the VNC client; reload the page"));
    return () => window.clearInterval(t);
  }, []);

  const persist = useCallback((list: SavedDesktop[]) => {
    setDesktops(list);
    save(STORE_KEY, list);
  }, []);

  const addPasted = () => {
    const d = parseLink(paste);
    if (!d) {
      setNotice("paste the whole desktop link (it has #d= in it)");
      return;
    }
    persist(upsert(desktops, d, nowSecs()));
    setPaste("");
    setNotice(`added ${d.id}`);
  };

  const forget = (id: string) => persist(desktops.filter((d) => d.id !== id));

  const rename = (id: string) => {
    const name = window.prompt("name this desktop")?.trim();
    if (name === undefined) return;
    persist(desktops.map((d) => (d.id === id ? { ...d, name: name || undefined } : d)));
  };

  const copyLink = async (d: SavedDesktop) => {
    try {
      await navigator.clipboard.writeText(shareLink(d, `${window.location.origin}/desktop`));
      setNotice("link copied: open it on your phone (anyone with it can use the desktop)");
    } catch {
      setNotice("could not copy; long-press the address bar instead");
    }
  };

  const saveGateway = (g: string) => {
    setGateway(g);
    save(GATEWAY_KEY, g);
  };

  if (active) {
    return (
      <Viewer
        desktop={active}
        gateway={gateway}
        RFB={RFBRef}
        phase={phase}
        setPhase={setPhase}
        status={status}
        setStatus={setStatus}
        onClose={() => {
          setActive(null);
          setPhase("idle");
          setStatus("");
        }}
      />
    );
  }

  return (
    <div className="dk-home">
      <header className="space-y-2">
        <p className="text-xs text-[var(--color-dim)]">
          <a href="/solutions/desktop">solutions / desktop</a>
        </p>
        <h1 className="text-2xl font-bold accent">c0mpute desktop</h1>
        <p className="comment">{"// a Linux desktop on the network, 2 hours free a day, in your pocket"}</p>
      </header>

      {notice && (
        <p className="dk-notice" role="status" onClick={() => setNotice(null)}>
          {notice}
        </p>
      )}

      <section className="dk-section">
        <h2>[ your desktops ]</h2>
        {desktops.length === 0 ? (
          <p className="text-[var(--color-dim)]">
            none on this device yet. Rent one below, or paste a link you opened on another device.
          </p>
        ) : (
          <ul className="dk-list">
            {desktops.map((d) => {
              const left = timeLeft(d.e, now);
              const ended = left === "ended";
              return (
                <li key={d.id} className="dk-card">
                  <div className="dk-card-head">
                    <span className="accent">{d.name ?? d.id}</span>
                    <span className={ended ? "dk-ended" : "dk-left"}>{left}</span>
                  </div>
                  <p className="dk-meta">
                    {d.u ? `macOS, sign in as ${d.u}` : d.r} on host {d.w.slice(0, 8)}...{d.w.slice(-6)}
                  </p>
                  <div className="dk-actions">
                    <button
                      className="dk-btn dk-primary"
                      disabled={ended}
                      onClick={() => {
                        setActive(d);
                        setPhase("connecting");
                      }}
                    >
                      connect
                    </button>
                    <button className="dk-btn" onClick={() => copyLink(d)}>
                      share link
                    </button>
                    <button className="dk-btn" onClick={() => rename(d.id)}>
                      name
                    </button>
                    <button className="dk-btn" onClick={() => forget(d.id)}>
                      forget
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="dk-section">
        <h2>[ add from a link ]</h2>
        <div className="dk-row">
          <input
            className="dk-input"
            placeholder="https://c0mpute.com/desktop#d=..."
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
          <button className="dk-btn dk-primary" onClick={addPasted}>
            add
          </button>
        </div>
      </section>

      <section className="dk-section">
        <h2>[ rent one ]</h2>
        <p>
          2 hours free every day per account, then pay as you go from $0.20 an hour, billed by the 5 minutes from your c0mpute balance (Debian + Xfce, 4 GB RAM, 2 CPUs). Rent one on{" "}
          <a href="/rent/desktop">c0mpute.com/rent/desktop</a> and tap <strong>open desktop</strong> when it is up, or
          from any machine with the CLI:
        </p>
        <pre className="dk-code">{`curl -fsSL https://c0mpute.com/install.sh | sh
c0mpute rent desktop --minutes 120`}</pre>
        <p>It prints a link: open it here (or on your phone) and tap connect.</p>
        <p>
          Prefer a desktop VNC client? <code>c0mpute rent connect &lt;id&gt;</code> forwards{" "}
          <code>127.0.0.1:5901</code> to it.
        </p>
      </section>

      <section className="dk-section">
        <h2>[ how it travels ]</h2>
        <ul className="dk-bullets">
          <li>
            The desktop runs in a container on a c0mpute rent host. Its VNC port is bound to the host&apos;s loopback:
            nothing is open to the internet.
          </li>
          <li>
            In a browser, your session goes over TLS to a gateway, and from the gateway to the host over a
            Noise-encrypted libp2p stream. The gateway relays the VNC bytes.
          </li>
          <li>
            <code>c0mpute rent connect</code> skips the gateway: your machine talks to the host directly, end to
            end.
          </li>
          <li>Anyone with the link can use the desktop until it ends. Keep it private.</li>
          <li>When the rental ends the desktop and its files are wiped. Copy out anything you want to keep.</li>
        </ul>
      </section>

      <section className="dk-section">
        <h2>[ settings ]</h2>
        <label className="dk-label" htmlFor="dk-gw">
          gateway
        </label>
        <input
          id="dk-gw"
          className="dk-input"
          value={gateway}
          onChange={(e) => saveGateway(e.target.value)}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <p className="dk-meta">Any c0mpute gateway works; it only needs to reach the host.</p>
      </section>
    </div>
  );
}

function Viewer({
  desktop,
  gateway,
  RFB,
  phase,
  setPhase,
  status,
  setStatus,
  onClose,
}: {
  desktop: SavedDesktop;
  gateway: string;
  RFB: React.RefObject<RfbCtor | null>;
  phase: Phase;
  setPhase: (p: Phase) => void;
  status: string;
  setStatus: (s: string) => void;
  onClose: () => void;
}) {
  const screenRef = useRef<HTMLDivElement>(null);
  const kbRef = useRef<HTMLTextAreaElement>(null);
  const rfbRef = useRef<Rfb | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [kbOpen, setKbOpen] = useState(false);
  const [ctrl, setCtrl] = useState(false);
  const [alt, setAlt] = useState(false);
  const [rightClick, setRightClick] = useState(false);
  const [more, setMore] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const latched = useRef({ ctrl: false, alt: false });
  latched.current = { ctrl, alt };

  const flash = useCallback((t: string) => {
    setToast(t);
    window.setTimeout(() => setToast((x) => (x === t ? null : x)), 2500);
  }, []);

  // Connect: our own WebSocket, the hello, wait for "ok", then hand the open
  // socket to noVNC. The token never goes in the URL.
  useEffect(() => {
    const target = screenRef.current;
    if (!target) return;
    let cancelled = false;
    let closeReason = "";
    let wakeLock: { release(): Promise<void> } | null = null;
    let handshake: number | undefined;
    let sizer: ResizeObserver | null = null;
    setPhase("connecting");
    setStatus("reaching the gateway...");

    const start = async () => {
      let Ctor = RFB.current;
      if (!Ctor) {
        try {
          const m = await import("@novnc/novnc");
          Ctor = (m as unknown as { default: RfbCtor }).default;
          RFB.current = Ctor;
        } catch {
          setPhase("dropped");
          setStatus("could not load the VNC client");
          return;
        }
      }
      if (cancelled) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(bridgeUrl(gateway), ["binary"]);
      } catch {
        setPhase("dropped");
        setStatus("that gateway address is not valid (settings)");
        return;
      }
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;
      ws.addEventListener("close", (e) => {
        if (e.reason) closeReason = e.reason;
      });
      ws.onopen = () => {
        setStatus("opening a session on the host...");
        ws.send(bridgeHello(desktop));
      };
      ws.onerror = () => {
        if (!closeReason) closeReason = "could not reach the gateway";
      };
      ws.onclose = (e) => {
        if (cancelled) return;
        setPhase("dropped");
        setStatus(e.reason || closeReason || "the gateway closed the connection");
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== "string") return;
        if (ev.data !== "ok") return;
        // Hand over synchronously: queued RFB frames are dispatched to the
        // handlers noVNC installs here.
        setStatus("signing in to the desktop...");
        // A rented Mac answers with Apple Remote Desktop auth: user + password.
        const rfb = new Ctor!(target, ws, { credentials: desktop.u ? { username: desktop.u, password: desktop.p } : { password: desktop.p }, shared: true });
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.clipViewport = false;
        rfb.showDotCursor = true;
        // With a mouse or trackpad the keyboard goes where the pointer clicks:
        // noVNC only takes keys while its canvas has focus. Touch-only devices
        // type through the soft-keyboard textarea, which a focusing tap would
        // close, so they keep focus where it is.
        const fine = hasFinePointer();
        rfb.focusOnClick = fine;
        rfbRef.current = rfb;
        // A relayed host can accept the stream and then never finish the VNC
        // handshake: say so instead of spinning forever.
        handshake = window.setTimeout(() => {
          closeReason = "the host did not answer in time: tap reconnect";
          try {
            rfb.disconnect();
          } catch {
            /* already closed */
          }
        }, HANDSHAKE_MS);
        rfb.addEventListener("connect", async () => {
          window.clearTimeout(handshake);
          setPhase("connected");
          setStatus("");
          if (fine) rfb.focus();
          // On touch devices noVNC draws the remote pointer as its own canvas on
          // <body> at the desktop's pixel size, while the desktop is scaled to
          // fit: scale the pointer the same way (desktop.css reads the factor).
          const screen = target.querySelector("canvas");
          if (screen) {
            const fit = () => {
              const s = screen.width > 0 ? screen.clientWidth / screen.width : 1;
              document.documentElement.style.setProperty("--dk-cursor-scale", String(Math.min(2, Math.max(0.5, s))));
            };
            fit();
            sizer = new ResizeObserver(fit);
            sizer.observe(screen);
          }
          try {
            const nav = navigator as Navigator & { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> } };
            wakeLock = (await nav.wakeLock?.request("screen")) ?? null;
          } catch {
            /* no wake lock: the screen may sleep */
          }
        });
        rfb.addEventListener("securityfailure", (e) => {
          closeReason = `sign-in failed: ${(e as CustomEvent).detail?.reason ?? "wrong password"}`;
        });
        rfb.addEventListener("clipboard", (e) => {
          const text = (e as CustomEvent).detail?.text;
          if (typeof text === "string") navigator.clipboard?.writeText(text).catch(() => {});
        });
        rfb.addEventListener("disconnect", (e) => {
          window.clearTimeout(handshake);
          rfbRef.current = null;
          if (cancelled) return;
          setPhase("dropped");
          const clean = (e as CustomEvent).detail?.clean;
          setStatus(closeReason || (clean ? "disconnected" : "the connection dropped"));
        });
      };
    };
    start();

    return () => {
      cancelled = true;
      window.clearTimeout(handshake);
      sizer?.disconnect();
      document.documentElement.style.removeProperty("--dk-cursor-scale");
      wakeLock?.release().catch(() => {});
      try {
        rfbRef.current?.disconnect();
      } catch {
        /* already closed */
      }
      rfbRef.current = null;
      try {
        wsRef.current?.close();
      } catch {
        /* already closed */
      }
      wsRef.current = null;
      target.replaceChildren();
    };
  }, [attempt, desktop, gateway, RFB, setPhase, setStatus]);

  // Right-click mode: the next tap on the desktop is a right click.
  useEffect(() => {
    const el = screenRef.current;
    if (!el || !rightClick) return;
    let start: { x: number; y: number } | null = null;
    const down = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      e.stopPropagation();
      e.preventDefault();
      start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    };
    const up = (e: TouchEvent) => {
      if (!start) return;
      e.stopPropagation();
      e.preventDefault();
      const canvas = el.querySelector("canvas");
      if (canvas) {
        const opts = { bubbles: true, cancelable: true, clientX: start.x, clientY: start.y, button: 2, buttons: 2 };
        canvas.dispatchEvent(new MouseEvent("mousemove", { ...opts, button: 0, buttons: 0 }));
        canvas.dispatchEvent(new MouseEvent("mousedown", opts));
        canvas.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));
      }
      start = null;
      setRightClick(false);
    };
    el.addEventListener("touchstart", down, { capture: true, passive: false });
    el.addEventListener("touchend", up, { capture: true, passive: false });
    return () => {
      el.removeEventListener("touchstart", down, { capture: true });
      el.removeEventListener("touchend", up, { capture: true });
    };
  }, [rightClick]);

  const releaseLatched = () => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    if (latched.current.ctrl) {
      rfb.sendKey(XK.Control_L, "ControlLeft", false);
      setCtrl(false);
    }
    if (latched.current.alt) {
      rfb.sendKey(XK.Alt_L, "AltLeft", false);
      setAlt(false);
    }
  };

  // Toolbar buttons must not take focus from the desktop on mousedown, or the
  // physical keyboard stops reaching it after the first toolbar click.
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  const tap = (keysym: number, code: string | null = null) => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.sendKey(keysym, code);
    releaseLatched();
  };

  /** Type text as a US keyboard would (Shift held where needed), then release latched ctrl/alt. */
  const typeText = (text: string) => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    for (const ch of text) typeChar(rfb, ch);
    releaseLatched();
  };

  const toggleMod = (which: "ctrl" | "alt") => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    const on = which === "ctrl" ? !ctrl : !alt;
    const [ks, code] = which === "ctrl" ? [XK.Control_L, "ControlLeft"] : [XK.Alt_L, "AltLeft"];
    rfb.sendKey(ks, code, on);
    if (which === "ctrl") setCtrl(on);
    else setAlt(on);
  };

  // Soft keyboard: a hidden textarea. beforeinput gives the text and the
  // edit kind on every mobile keyboard (keydown there is often keyCode 229).
  const onBeforeInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
    const ev = e.nativeEvent as InputEvent;
    e.preventDefault();
    const rfb = rfbRef.current;
    if (!rfb) return;
    switch (ev.inputType) {
      case "deleteContentBackward":
        tap(XK.BackSpace, "Backspace");
        return;
      case "insertLineBreak":
      case "insertParagraph":
        tap(XK.Return, "Enter");
        return;
      default:
        typeText(ev.data ?? "");
    }
  };

  const onKbKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Hardware keyboards (and arrows on some soft ones) arrive as keydown.
    const map: Record<string, [number, string]> = {
      Backspace: [XK.BackSpace, "Backspace"],
      Enter: [XK.Return, "Enter"],
      Tab: [XK.Tab, "Tab"],
      Escape: [XK.Escape, "Escape"],
      ArrowLeft: [XK.Left, "ArrowLeft"],
      ArrowRight: [XK.Right, "ArrowRight"],
      ArrowUp: [XK.Up, "ArrowUp"],
      ArrowDown: [XK.Down, "ArrowDown"],
    };
    const k = map[e.key];
    if (k) {
      e.preventDefault();
      tap(k[0], k[1]);
    }
  };

  const toggleKeyboard = () => {
    const kb = kbRef.current;
    if (!kb) return;
    if (kbOpen) {
      kb.blur();
      setKbOpen(false);
    } else {
      kb.focus({ preventScroll: true });
      setKbOpen(true);
    }
  };

  const pasteClipboard = async () => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return flash("clipboard is empty");
      rfb.clipboardPasteFrom(text);
      flash("sent to the desktop's clipboard: paste there with Ctrl+V");
    } catch {
      const text = window.prompt("paste text to send to the desktop's clipboard");
      if (text) {
        rfb.clipboardPasteFrom(text);
        flash("sent: paste in the desktop with Ctrl+V");
      }
    }
  };

  const typeClipboard = async () => {
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      text = window.prompt("text to type into the desktop") ?? "";
    }
    typeText(text.slice(0, 2000));
  };

  const fullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen({ navigationUI: "hide" });
    } catch {
      flash("full screen is not available here: add the app to your home screen instead");
    }
  };

  return (
    <div className="dk-viewer">
      <div className="dk-topbar">
        <span className="accent dk-title">{desktop.name ?? desktop.id}</span>
        <span className="dk-meta">{timeLeft(desktop.e, nowSecs())}</span>
        <button className="dk-tbtn" onClick={onClose} aria-label="disconnect">
          ✕
        </button>
      </div>

      <div ref={screenRef} className="dk-screen" />

      {phase !== "connected" && (
        <div className="dk-overlay" role="status">
          {phase === "connecting" ? (
            <>
              <div className="dk-spinner" aria-hidden />
              <p>{status}</p>
            </>
          ) : (
            <>
              <p className="dk-warn">{status || "disconnected"}</p>
              <div className="dk-actions">
                <button className="dk-btn dk-primary" onClick={() => setAttempt((n) => n + 1)}>
                  reconnect
                </button>
                <button className="dk-btn" onClick={onClose}>
                  back
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {toast && <div className="dk-toast">{toast}</div>}

      <textarea
        ref={kbRef}
        className="dk-kb"
        aria-label="keyboard input"
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        onBeforeInput={onBeforeInput}
        onKeyDown={onKbKeyDown}
        onBlur={() => setKbOpen(false)}
        value=""
        onChange={() => {}}
      />

      {more && (
        <div className="dk-more" onMouseDown={keepFocus}>
          <button className="dk-key" onClick={() => tap(XK.Super_L, "MetaLeft")}>
            super
          </button>
          <button className="dk-key" onClick={() => tap(XK.Left, "ArrowLeft")}>
            ←
          </button>
          <button className="dk-key" onClick={() => tap(XK.Up, "ArrowUp")}>
            ↑
          </button>
          <button className="dk-key" onClick={() => tap(XK.Down, "ArrowDown")}>
            ↓
          </button>
          <button className="dk-key" onClick={() => tap(XK.Right, "ArrowRight")}>
            →
          </button>
          <button className="dk-key" onClick={() => rfbRef.current?.sendCtrlAltDel()}>
            ctrl+alt+del
          </button>
          {/* The rental password is also the desktop user's login password:
              the lock screen and sudo ask for it, and the renter never saw it. */}
          <button className="dk-key" onClick={() => typeText(desktop.p)} title="types your rental password (lock screen, sudo)">
            type password
          </button>
          <button className="dk-key" onClick={typeClipboard}>
            type clip
          </button>
          <button className="dk-key" onClick={fullscreen}>
            full screen
          </button>
        </div>
      )}

      <nav className="dk-toolbar" aria-label="desktop controls" onMouseDown={keepFocus}>
        <button className={`dk-key ${kbOpen ? "on" : ""}`} onClick={toggleKeyboard} aria-pressed={kbOpen}>
          ⌨
        </button>
        <button className={`dk-key ${ctrl ? "on" : ""}`} onClick={() => toggleMod("ctrl")} aria-pressed={ctrl}>
          ctrl
        </button>
        <button className={`dk-key ${alt ? "on" : ""}`} onClick={() => toggleMod("alt")} aria-pressed={alt}>
          alt
        </button>
        <button className="dk-key" onClick={() => tap(XK.Escape, "Escape")}>
          esc
        </button>
        <button className="dk-key" onClick={() => tap(XK.Tab, "Tab")}>
          tab
        </button>
        <button
          className={`dk-key ${rightClick ? "on" : ""}`}
          onClick={() => {
            setRightClick((v) => !v);
            if (!rightClick) flash("tap where you want to right-click (two-finger tap works too)");
          }}
          aria-pressed={rightClick}
        >
          r-click
        </button>
        <button className="dk-key" onClick={pasteClipboard}>
          paste
        </button>
        <button className={`dk-key ${more ? "on" : ""}`} onClick={() => setMore((v) => !v)} aria-expanded={more}>
          ⋯
        </button>
      </nav>
    </div>
  );
}
