import { describe, expect, test } from "bun:test";
import { keyAction, parseSelectMenu, SELECT_HOOK, SELECT_OPEN_EXPRESSION, selectChooseExpression, SELECTION_EXPRESSION, type KeyLike } from "./browse-link";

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

  test("copy and cut go to the page and are flagged for this device's clipboard", () => {
    const copy = keyAction(k("c", { ctrlKey: true, code: "KeyC" }), true);
    expect(copy).toEqual({ send: [expect.objectContaining({ type: "rawKeyDown", key: "c", modifiers: 2 })], clip: "copy" });
    expect(keyAction(k("x", { ctrlKey: true }), true)).toMatchObject({ clip: "cut" });
    // Cmd on a Mac is the same shortcut; it is sent to the Linux browser as Control.
    expect(keyAction(k("c", { metaKey: true }), true, true)).toMatchObject({ clip: "copy", send: [expect.objectContaining({ modifiers: 2 })] });
  });

  test("other Ctrl/Cmd shortcuts, key releases and Ctrl+Shift+C are not clipboard actions", () => {
    expect(keyAction(k("a", { ctrlKey: true }), true)).not.toHaveProperty("clip");
    expect(keyAction(k("c", { ctrlKey: true }), false)).not.toHaveProperty("clip");
    expect(keyAction(k("C", { ctrlKey: true, shiftKey: true }), true)).not.toHaveProperty("clip");
    expect(keyAction(k("c"), true)).toEqual({ send: [expect.objectContaining({ type: "keyDown", text: "c" })] });
  });
});

describe("SELECTION_EXPRESSION", () => {
  test("is one expression that returns a string", () => {
    expect(SELECTION_EXPRESSION.trim().startsWith("(() =>")).toBe(true);
    expect(SELECTION_EXPRESSION.trim().endsWith("})()")).toBe(true);
    // Text fields first: window.getSelection() does not see their selection.
    expect(SELECTION_EXPRESSION.indexOf("selectionStart")).toBeLessThan(SELECTION_EXPRESSION.indexOf("getSelection()"));
  });
});

describe("remote <select> menus", () => {
  test("the hook and expressions are valid scripts", () => {
    for (const src of [SELECT_HOOK, SELECT_OPEN_EXPRESSION, selectChooseExpression(3), selectChooseExpression(-1)]) expect(() => new Function(src)).not.toThrow();
  });
  test("choose picks the option and fires input + change once", () => {
    const fired: string[] = [];
    const s = { isConnected: true, selectedIndex: 0, options: [{ disabled: false }, { disabled: false }, { disabled: true }], dispatchEvent: (e: { type: string }) => fired.push(e.type), focus: () => {} };
    class Ev {
      constructor(public type: string) {}
    }
    const run = (i: number) => new Function("window", "Event", `return ${selectChooseExpression(i)}`)({ __c0SelectOpen: s }, Ev);
    expect(run(1)).toBe(true);
    expect(s.selectedIndex).toBe(1);
    expect(fired).toEqual(["input", "change"]);
    expect(run(2)).toBe(false); // disabled option
    expect(run(-1)).toBe(false); // closed without a choice
  });
  test("parseSelectMenu accepts the open result and rejects junk", () => {
    const ok = JSON.stringify({ selected: 0, rect: { x: 1, y: 2, width: 3, height: 4 }, options: [{ i: 0, label: "CA", disabled: false, group: null }] });
    expect(parseSelectMenu(ok)?.options[0]?.label).toBe("CA");
    expect(parseSelectMenu(null)).toBeNull();
    expect(parseSelectMenu("not json")).toBeNull();
    expect(parseSelectMenu(JSON.stringify({ selected: 0, rect: {}, options: [] }))).toBeNull();
  });
});
