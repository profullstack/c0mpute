/**
 * c0mpute.com/browse links: https://c0mpute.com/browse#b=<base64url JSON>.
 * The fragment never reaches a server. Written by c0mpute.com
 * (lib/rentals/browser.ts) and the Rust node (c0mpute-core browse.rs).
 */

export type BrowseSession = {
  /** Rental id, rent_... (DIP 0041). */
  id: string;
  /** Host peer id. */
  w: string;
  /** The token this link carries (64 hex): control or view. */
  a: string;
  /** "control" drives the browser; "view" only watches. */
  m: "control" | "view";
  /** Control links also carry the view token, to share a watch-only link. */
  vt?: string;
  /** Expiry of the paid time when the link was made, unix seconds (it can run longer). */
  e: number;
};

export const BROWSE_STORE_NAME = "c0mpute.browse.v1";
export const BROWSE_GATEWAY_PREF = "c0mpute.browse.gateway";
export const DEFAULT_BROWSE_GATEWAY = "https://gateway.c0mpute.com";

const HEX64 = /^[0-9a-f]{64}$/;

function b64urlDecode(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function b64urlEncode(s: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function asSession(v: unknown): BrowseSession | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.v !== undefined && o.v !== 1) return null;
  const { id, w, a, m, vt, e } = o;
  if (typeof id !== "string" || !/^rent_[A-Za-z0-9_-]{6,34}$/.test(id)) return null;
  if (typeof w !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{30,80}$/.test(w)) return null;
  if (typeof a !== "string" || !HEX64.test(a)) return null;
  if (m !== "control" && m !== "view") return null;
  if (typeof e !== "number" || !Number.isFinite(e)) return null;
  const out: BrowseSession = { id, w, a, m, e };
  if (m === "control" && typeof vt === "string" && HEX64.test(vt)) out.vt = vt;
  return out;
}

/** Parse a full link, a fragment ("#b=..." / "b=...") or the bare base64. */
export function parseBrowseLink(input: string): BrowseSession | null {
  const s = input.trim();
  const m = /[#&?]?b=([A-Za-z0-9_-]+)/.exec(s);
  const raw = m ? m[1]! : /^[A-Za-z0-9_-]+$/.test(s) ? s : null;
  if (!raw) return null;
  try {
    return asSession(JSON.parse(b64urlDecode(raw)));
  } catch {
    return null;
  }
}

/** The watch-only link a control link can share. */
export function viewLinkFor(s: BrowseSession, base = "https://c0mpute.com/browse"): string | null {
  if (!s.vt) return s.m === "view" ? `${base}#b=${b64urlEncode(JSON.stringify({ v: 1, id: s.id, w: s.w, a: s.a, m: "view", e: s.e }))}` : null;
  return `${base}#b=${b64urlEncode(JSON.stringify({ v: 1, id: s.id, w: s.w, a: s.vt, m: "view", e: s.e }))}`;
}

export function bridgeWsUrl(gateway: string): string {
  const u = new URL(gateway);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  u.pathname = "/browse/v1/ws";
  u.search = "";
  u.hash = "";
  return u.toString();
}

/** CDP modifiers bit field from a keyboard or mouse event. */
export function modifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

export type KeyLike = {
  key: string;
  code: string;
  keyCode: number;
  location?: number;
  isComposing?: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
};

/**
 * What to do with one local key event in the viewer:
 * - `{ send: [...] }`: CDP Input.dispatchKeyEvent params to send, in order
 *   (the viewer prevents the local default);
 * - `"input"`: leave it to the hidden input's input event (IME and phone
 *   keyboards, whose keydown carries no usable key), sent as insertText;
 * - `"paste"`: leave it to the local paste event (the remote clipboard is
 *   the node's, not the person's), sent as insertText.
 *
 * Printable keys go as `keyDown` with text, so the page sees real keydown,
 * keypress and input events (search-as-you-type, shortcuts, games). The
 * remote browser runs on Linux, so on a Mac the Command key is sent as
 * Control (Cmd+A selects all, Cmd+Z undoes).
 */
export function keyAction(
  e: KeyLike,
  down: boolean,
  mac = false,
): { send: Record<string, unknown>[]; clip?: "copy" | "cut" } | "input" | "paste" {
  if (e.isComposing || e.keyCode === 229 || e.key === "Unidentified" || e.key === "Process" || e.key === "Dead") return "input";
  const ctrl = e.ctrlKey || (mac && e.metaKey);
  const meta = e.metaKey && !mac;
  if (down && ctrl && !e.altKey && e.key.toLowerCase() === "v") return "paste";
  // Copy and cut still go to the remote page (cut has to delete there), but the
  // viewer also puts the remote selection on the person's own clipboard: the
  // remote clipboard is the node's, which nobody can paste from.
  const clip = down && ctrl && !e.altKey && !e.shiftKey ? ({ c: "copy", x: "cut" } as const)[e.key.toLowerCase() as "c" | "x"] : undefined;
  const mods = (e.altKey ? 1 : 0) | (ctrl ? 2 : 0) | (meta ? 4 : 0) | (e.shiftKey ? 8 : 0);
  const base = { key: e.key, code: e.code, windowsVirtualKeyCode: e.keyCode, nativeVirtualKeyCode: e.keyCode, modifiers: mods, location: e.location ?? 0 };
  if (!down) return { send: [{ type: "keyUp", ...base }] };
  // AltGr reports Ctrl+Alt with the produced character as the key.
  const altGr = e.ctrlKey && e.altKey && !mac;
  const printable = e.key.length === 1 && (!ctrl || altGr) && !meta;
  const text = printable ? e.key : e.key === "Enter" ? "\r" : undefined;
  if (text) return { send: [{ type: "keyDown", ...base, text, unmodifiedText: text }] };
  return { send: [{ type: "rawKeyDown", ...base }], ...(clip ? { clip } : {}) };
}

/**
 * Runtime.evaluate expression for the remote page's selected text: the
 * selection inside a focused text field (window.getSelection() does not see
 * it), otherwise the document selection. Descends into same-origin iframes
 * that hold focus.
 */
export const SELECTION_EXPRESSION = `(() => {
  let doc = document;
  for (let i = 0; i < 5; i++) {
    const a = doc.activeElement;
    if (a && a.tagName === "IFRAME") { try { if (a.contentDocument) { doc = a.contentDocument; continue; } } catch (e) {} }
    if (a && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && typeof a.selectionStart === "number")) && a.selectionEnd > a.selectionStart) {
      return String(a.value).slice(a.selectionStart, a.selectionEnd);
    }
    break;
  }
  const s = doc.getSelection ? doc.getSelection() : null;
  return s ? String(s) : "";
})()`;

/**
 * Native <select> menus. Headless Chrome draws a <select>'s popup outside the
 * page, so a screencast never shows it: a click opened a menu nobody could see
 * or use. This hook, installed in the remote page (every frame, every new
 * document), stops the native popup for a single-choice <select> in the top
 * frame and parks the element; the viewer then reads it (SELECT_OPEN_EXPRESSION)
 * and draws the options itself. Keyboard use of a focused <select> is untouched.
 */
export const SELECT_HOOK = `(() => {
  if (window.__c0SelectHook || window !== window.top) return;
  window.__c0SelectHook = true;
  addEventListener("mousedown", (e) => {
    const s = e.target && e.target.closest ? e.target.closest("select") : null;
    if (!s || s.multiple || s.size > 1 || s.disabled || e.button !== 0) return;
    e.preventDefault();
    s.focus();
    window.__c0Select = s;
  }, true);
})()`;

/** Runtime.evaluate expression: the <select> just clicked, as JSON (or null), and keeps it for the choice. */
export const SELECT_OPEN_EXPRESSION = `(() => {
  const s = window.__c0Select;
  window.__c0Select = null;
  if (!s || !s.isConnected) return null;
  window.__c0SelectOpen = s;
  const r = s.getBoundingClientRect();
  return JSON.stringify({
    selected: s.selectedIndex,
    rect: { x: r.left, y: r.top, width: r.width, height: r.height },
    options: Array.from(s.options).map((o, i) => ({
      i,
      label: (o.label || o.text || "").trim(),
      disabled: !!(o.disabled || (o.parentElement && o.parentElement.tagName === "OPTGROUP" && o.parentElement.disabled)),
      group: o.parentElement && o.parentElement.tagName === "OPTGROUP" ? o.parentElement.label : null,
    })),
  });
})()`;

/** Runtime.evaluate expression that picks option `index` on the open <select>, firing input and change like a person would. */
export function selectChooseExpression(index: number): string {
  const i = Math.max(-1, Math.floor(Number(index) || 0));
  return `(() => {
  const s = window.__c0SelectOpen;
  window.__c0SelectOpen = null;
  if (!s || !s.isConnected || ${i} < 0 || ${i} >= s.options.length || s.options[${i}].disabled) return false;
  if (s.selectedIndex !== ${i}) {
    s.selectedIndex = ${i};
    s.dispatchEvent(new Event("input", { bubbles: true }));
    s.dispatchEvent(new Event("change", { bubbles: true }));
  }
  s.focus();
  return true;
})()`;
}

export type SelectMenu = {
  selected: number;
  rect: { x: number; y: number; width: number; height: number };
  options: { i: number; label: string; disabled: boolean; group: string | null }[];
};

/** The SELECT_OPEN_EXPRESSION result, checked; null for anything else. */
export function parseSelectMenu(value: unknown): SelectMenu | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const m = JSON.parse(value) as SelectMenu;
    if (!m || !Array.isArray(m.options) || !m.options.length || typeof m.selected !== "number" || !m.rect) return null;
    return { selected: m.selected, rect: m.rect, options: m.options.slice(0, 2000) };
  } catch {
    return null;
  }
}

/**
 * Map a point on the displayed frame to page CSS pixels. The frame is drawn
 * with object-fit: contain, so letterboxing is taken out.
 */
export function toPage(
  px: number,
  py: number,
  box: { width: number; height: number },
  frame: { width: number; height: number },
  meta: { deviceWidth: number; deviceHeight: number },
): { x: number; y: number } | null {
  if (!box.width || !box.height || !frame.width || !frame.height) return null;
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const ox = (box.width - frame.width * scale) / 2;
  const oy = (box.height - frame.height * scale) / 2;
  const fx = (px - ox) / scale;
  const fy = (py - oy) / scale;
  if (fx < 0 || fy < 0 || fx > frame.width || fy > frame.height) return null;
  return { x: (fx * meta.deviceWidth) / frame.width, y: (fy * meta.deviceHeight) / frame.height };
}

/** What the URL bar sends: a URL as typed, a bare host as https, anything else as a pit.world search. */
export function urlFromBar(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  if (/^(https?:\/\/|about:)/i.test(s)) return s;
  if (/^[^\s/]+\.[^\s]{2,}(\/.*)?$/.test(s)) return `https://${s}`;
  return `https://pit.world/search?q=${encodeURIComponent(s)}`;
}
