// Typing text into a rented desktop key by key.
//
// A VM desktop is served by QEMU's VNC server, which turns each key into a PC
// scancode. Given only a keysym it guesses the key and then "fixes" the shift
// state to match: an uppercase letter is produced by toggling Caps Lock (and it
// stays on), Shift + a lowercase keysym comes out lowercase, and `_` without a
// Shift press comes out as `-`. So for every character we send what a real US
// keyboard would: the physical key (`code`, which noVNC sends as a QEMU extended
// key event, a raw scancode) and the character's own keysym, with Shift held
// around it when the character needs Shift. TigerVNC (the container desktop)
// reads the keysym and is happy with the same sequence.

export const XK_SHIFT_L = 0xffe1;
export const XK_RETURN = 0xff0d;
export const XK_TAB = 0xff09;

export type TypedKey = { keysym: number; code: string | null; shift: boolean };

/** A keysym for one character (X11: Latin-1 direct, else 0x01000000 + code point). */
export function keysymFor(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp === 10 || cp === 13) return XK_RETURN;
  if (cp === 9) return XK_TAB;
  return cp < 0x100 ? cp : 0x01000000 + cp;
}

// US layout: unshifted character, shifted character, physical key.
const PAIRS: [string, string, string][] = [
  ["`", "~", "Backquote"],
  ["1", "!", "Digit1"],
  ["2", "@", "Digit2"],
  ["3", "#", "Digit3"],
  ["4", "$", "Digit4"],
  ["5", "%", "Digit5"],
  ["6", "^", "Digit6"],
  ["7", "&", "Digit7"],
  ["8", "*", "Digit8"],
  ["9", "(", "Digit9"],
  ["0", ")", "Digit0"],
  ["-", "_", "Minus"],
  ["=", "+", "Equal"],
  ["[", "{", "BracketLeft"],
  ["]", "}", "BracketRight"],
  ["\\", "|", "Backslash"],
  [";", ":", "Semicolon"],
  ["'", '"', "Quote"],
  [",", "<", "Comma"],
  [".", ">", "Period"],
  ["/", "?", "Slash"],
];

const US = new Map<string, { code: string; shift: boolean }>();
for (const [plain, shifted, code] of PAIRS) {
  US.set(plain, { code, shift: false });
  US.set(shifted, { code, shift: true });
}
for (let c = 0x61; c <= 0x7a; c++) {
  const lower = String.fromCharCode(c);
  const code = `Key${lower.toUpperCase()}`;
  US.set(lower, { code, shift: false });
  US.set(lower.toUpperCase(), { code, shift: true });
}
US.set(" ", { code: "Space", shift: false });
US.set("\n", { code: "Enter", shift: false });
US.set("\r", { code: "Enter", shift: false });
US.set("\t", { code: "Tab", shift: false });

/** How to type one character: its keysym, the US key that makes it, and whether Shift is held. */
export function keyFor(ch: string): TypedKey {
  const k = US.get(ch);
  // Outside the US layout (é, emoji...): keysym only, the server maps it as best it can.
  return { keysym: keysymFor(ch), code: k?.code ?? null, shift: k?.shift ?? false };
}

type KeySender = { sendKey(keysym: number, code: string | null, down?: boolean): void };

/** Type one character: Shift down if needed, the key, Shift up. */
export function typeChar(rfb: KeySender, ch: string) {
  const k = keyFor(ch);
  if (k.shift) rfb.sendKey(XK_SHIFT_L, "ShiftLeft", true);
  rfb.sendKey(k.keysym, k.code);
  if (k.shift) rfb.sendKey(XK_SHIFT_L, "ShiftLeft", false);
}
