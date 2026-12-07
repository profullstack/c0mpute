import { describe, expect, test } from "bun:test";
import { XK_SHIFT_L, keyFor, keysymFor, typeChar } from "./desktop-keys";

describe("keyFor", () => {
  test("lowercase, uppercase and digits map to their US key", () => {
    expect(keyFor("b")).toEqual({ keysym: 0x62, code: "KeyB", shift: false });
    expect(keyFor("N")).toEqual({ keysym: 0x4e, code: "KeyN", shift: true });
    expect(keyFor("8")).toEqual({ keysym: 0x38, code: "Digit8", shift: false });
  });

  test("shifted symbols hold Shift on the right key", () => {
    expect(keyFor("_")).toEqual({ keysym: 0x5f, code: "Minus", shift: true });
    expect(keyFor("-")).toEqual({ keysym: 0x2d, code: "Minus", shift: false });
    expect(keyFor("@")).toEqual({ keysym: 0x40, code: "Digit2", shift: true });
    expect(keyFor('"')).toEqual({ keysym: 0x22, code: "Quote", shift: true });
    expect(keyFor("?")).toEqual({ keysym: 0x3f, code: "Slash", shift: true });
  });

  test("whitespace", () => {
    expect(keyFor(" ").code).toBe("Space");
    expect(keyFor("\n")).toEqual({ keysym: 0xff0d, code: "Enter", shift: false });
    expect(keyFor("\t")).toEqual({ keysym: 0xff09, code: "Tab", shift: false });
  });

  test("characters outside the US layout send the keysym alone", () => {
    expect(keyFor("é")).toEqual({ keysym: 0xe9, code: null, shift: false });
    expect(keyFor("€")).toEqual({ keysym: 0x01000000 + 0x20ac, code: null, shift: false });
    expect(keysymFor("€")).toBe(0x010020ac);
  });
});

describe("typeChar", () => {
  test("wraps shifted characters in Shift down/up, plain ones not", () => {
    const sent: [number, string | null, boolean | undefined][] = [];
    const rfb = { sendKey: (k: number, c: string | null, d?: boolean) => void sent.push([k, c, d]) };
    for (const ch of "aS_") typeChar(rfb, ch);
    expect(sent).toEqual([
      [0x61, "KeyA", undefined],
      [XK_SHIFT_L, "ShiftLeft", true],
      [0x53, "KeyS", undefined],
      [XK_SHIFT_L, "ShiftLeft", false],
      [XK_SHIFT_L, "ShiftLeft", true],
      [0x5f, "Minus", undefined],
      [XK_SHIFT_L, "ShiftLeft", false],
    ]);
  });
});
