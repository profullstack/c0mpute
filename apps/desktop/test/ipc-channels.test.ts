// The renderer reaches the main process only through the preload bridge, which
// refuses any channel or event name it does not know. A handler added in the
// main process without its prefix in the preload is refused at run time, and
// the view that calls it just renders empty (the first fleet card shipped that
// way). These read the three source files and check that they agree.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = (p: string) => readFileSync(join(import.meta.dir, "..", "src", p), "utf8");
const main = src("main/index.ts");
const preload = src("preload/index.ts");
const renderer = src("renderer/app.ts");

const invokeRe = new RegExp(/const INVOKE = \/(.+)\/;/.exec(preload)![1]);
const events = new Set([...(/const EVENTS = new Set\(\[([^\]]+)\]\)/.exec(preload)![1].matchAll(/"([^"]+)"/g))].map((m) => m[1]));
const handlers = new Set([...main.matchAll(/^  "([a-z]+:[A-Za-z]+)":/gm)].map((m) => m[1]));
const uniq = (re: RegExp, text: string) => [...new Set([...text.matchAll(re)].map((m) => m[1]))];

describe("preload bridge", () => {
  test("the source was read", () => {
    expect(handlers.size).toBeGreaterThan(40);
    expect(events.size).toBeGreaterThan(4);
    expect(handlers.has("fleet:list")).toBe(true);
  });

  test("every main handler passes the preload's channel check", () => {
    expect([...handlers].filter((h) => !invokeRe.test(h))).toEqual([]);
  });

  test("every channel the renderer invokes has a handler", () => {
    const called = uniq(/(?:call|c0\.invoke)(?:<[^>]*>)?\(\s*"([a-z]+:[A-Za-z]+)"/g, renderer);
    expect(called.length).toBeGreaterThan(40);
    expect(called.filter((c) => !handlers.has(c))).toEqual([]);
  });

  test("every event the renderer listens for, and every event main sends, is allowed", () => {
    const listened = uniq(/c0\.on\(\s*"([a-z]+:[A-Za-z]+)"/g, renderer);
    const sent = uniq(/\bsend\(\s*"([a-z]+:[A-Za-z]+)"/g, main);
    expect(listened.length).toBeGreaterThan(4);
    expect(listened.filter((e) => !events.has(e))).toEqual([]);
    expect(sent.filter((e) => !events.has(e))).toEqual([]);
  });
});
