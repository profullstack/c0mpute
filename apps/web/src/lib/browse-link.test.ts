import { describe, expect, test } from "bun:test";
import { keyAction, type KeyLike } from "./browse-link";

const k = (key: string, more: Partial<KeyLike> = {}): KeyLike => ({
  key,
  code: more.code ?? "",
  keyCode: more.keyCode ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0),
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...more,
});

describe("keyAction", () => {
  test("a printable key is a keyDown with text, so the page sees keydown and input", () => {
    const a = keyAction(k("a", { code: "KeyA" }), true);
    expect(a).toEqual({ send: [expect.objectContaining({ type: "keyDown", key: "a", text: "a", modifiers: 0 })] });
    expect(keyAction(k("a"), false)).toEqual({ send: [expect.objectContaining({ type: "keyUp", key: "a" })] });
  });

  test("Enter carries a carriage return; Backspace and arrows are raw keys", () => {
    expect(keyAction(k("Enter", { keyCode: 13 }), true)).toEqual({ send: [expect.objectContaining({ type: "keyDown", text: "\r" })] });
    expect(keyAction(k("Backspace", { keyCode: 8 }), true)).toEqual({ send: [expect.objectContaining({ type: "rawKeyDown", key: "Backspace" })] });
    expect(keyAction(k("ArrowLeft", { keyCode: 37 }), true)).toEqual({ send: [expect.objectContaining({ type: "rawKeyDown", key: "ArrowLeft" })] });
  });

  test("phone keyboards and IME go to the input path", () => {
    expect(keyAction(k("Unidentified", { keyCode: 229 }), true)).toBe("input");
    expect(keyAction(k("a", { isComposing: true }), true)).toBe("input");
  });

  test("paste stays local so the person's own clipboard is used", () => {
    expect(keyAction(k("v", { ctrlKey: true }), true)).toBe("paste");
    expect(keyAction(k("v", { metaKey: true }), true, true)).toBe("paste");
  });

  test("Cmd on a Mac is sent as Ctrl to the Linux browser, with no text", () => {
    const a = keyAction(k("a", { metaKey: true }), true, true);
    expect(a).toEqual({ send: [expect.objectContaining({ type: "rawKeyDown", key: "a", modifiers: 2 })] });
    const off = keyAction(k("a", { metaKey: true }), true, false);
    expect(off).toEqual({ send: [expect.objectContaining({ type: "rawKeyDown", modifiers: 4 })] });
  });

  test("AltGr characters are typed", () => {
    expect(keyAction(k("@", { ctrlKey: true, altKey: true }), true)).toEqual({ send: [expect.objectContaining({ type: "keyDown", text: "@" })] });
  });

  test("shifted characters keep their text", () => {
    expect(keyAction(k("A", { shiftKey: true }), true)).toEqual({ send: [expect.objectContaining({ type: "keyDown", text: "A", modifiers: 8 })] });
  });
});
