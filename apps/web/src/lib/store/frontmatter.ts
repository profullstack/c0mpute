// A small YAML subset for SKILL.md / command / agent front matter: block maps
// by indentation, `- item` lists, inline `[a, b]` lists and `{a: b}` maps,
// single/double quoted strings, `|` and `>` block scalars, comments, and
// true/false/null/numbers. That covers every front matter in the plugin
// marketplaces we list; anything it cannot read becomes a string, never a
// throw, because a listing must not fail on a cosmetic field. No anchors,
// tags or multi-document streams (we never need them, and they are where
// YAML parsers get attacked).

export type Yaml = string | number | boolean | null | Yaml[] | { [k: string]: Yaml };

const MAX_DEPTH = 12;
const MAX_LINES = 2000;

/** Split `---\n<yaml>\n---\n<body>`. No front matter: empty data, the whole text as body. */
export function splitFrontMatter(text: string): { data: Record<string, Yaml>; body: string; raw: string } {
  const src = String(text ?? "").replace(/^﻿/, "");
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src);
  if (!m) return { data: {}, body: src, raw: "" };
  const parsed = parseYaml(m[1]);
  const data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  return { data, body: src.slice(m[0].length), raw: m[1] };
}

type Line = { indent: number; text: string; n: number };

function lines(src: string): Line[] {
  const out: Line[] = [];
  const all = src.split(/\r?\n/).slice(0, MAX_LINES);
  for (let i = 0; i < all.length; i++) {
    const raw = all[i].replace(/\t/g, "  ");
    if (!raw.trim() || raw.trim().startsWith("#")) {
      out.push({ indent: -1, text: "", n: i });
      continue;
    }
    out.push({ indent: raw.length - raw.trimStart().length, text: raw.trimStart(), n: i });
  }
  return out;
}

export function parseYaml(src: string): Yaml {
  const ls = lines(String(src ?? ""));
  const st = { i: 0 };
  skipBlank(ls, st);
  if (st.i >= ls.length) return null;
  return parseBlock(ls, st, ls[st.i].indent, 0);
}

function skipBlank(ls: Line[], st: { i: number }) {
  while (st.i < ls.length && ls[st.i].indent < 0) st.i++;
}

function parseBlock(ls: Line[], st: { i: number }, indent: number, depth: number): Yaml {
  if (depth > MAX_DEPTH) return null;
  skipBlank(ls, st);
  if (st.i >= ls.length) return null;
  if (ls[st.i].text.startsWith("- ") || ls[st.i].text === "-") return parseList(ls, st, indent, depth);
  return parseMap(ls, st, indent, depth);
}

function parseList(ls: Line[], st: { i: number }, indent: number, depth: number): Yaml[] {
  const out: Yaml[] = [];
  for (;;) {
    skipBlank(ls, st);
    if (st.i >= ls.length) break;
    const l = ls[st.i];
    if (l.indent !== indent || !(l.text.startsWith("- ") || l.text === "-")) break;
    const rest = l.text === "-" ? "" : l.text.slice(2).trim();
    st.i++;
    if (!rest) {
      skipBlank(ls, st);
      out.push(st.i < ls.length && ls[st.i].indent > indent ? parseBlock(ls, st, ls[st.i].indent, depth + 1) : null);
    } else if (/^[^'"[{][^:]*:(\s|$)/.test(rest) || /^["'][^"']*["']\s*:(\s|$)/.test(rest)) {
      // "- key: value" starts a map whose other keys sit under the first.
      const inner: Line[] = [{ indent: indent + 2, text: rest, n: l.n }];
      while (st.i < ls.length && (ls[st.i].indent < 0 || ls[st.i].indent > indent)) {
        inner.push(ls[st.i]);
        st.i++;
      }
      const sub = { i: 0 };
      out.push(parseMap(inner, sub, indent + 2, depth + 1));
    } else {
      out.push(scalar(rest));
    }
  }
  return out;
}

function splitKey(text: string): { key: string; rest: string } | null {
  let m = /^"((?:[^"\\]|\\.)*)"\s*:(?:\s+|$)(.*)$/.exec(text) ?? /^'((?:[^']|'')*)'\s*:(?:\s+|$)(.*)$/.exec(text);
  if (m) return { key: m[1], rest: m[2] ?? "" };
  m = /^([^:#][^:]*?)\s*:(?:\s+|$)(.*)$/.exec(text);
  return m ? { key: m[1].trim(), rest: m[2] ?? "" } : null;
}

function parseMap(ls: Line[], st: { i: number }, indent: number, depth: number): { [k: string]: Yaml } {
  const out: { [k: string]: Yaml } = Object.create(null);
  for (;;) {
    skipBlank(ls, st);
    if (st.i >= ls.length) break;
    const l = ls[st.i];
    if (l.indent < indent) break;
    if (l.indent > indent) {
      st.i++; // stray deeper line: skip it
      continue;
    }
    const kv = splitKey(l.text);
    if (!kv) {
      st.i++;
      continue;
    }
    st.i++;
    const rest = stripComment(kv.rest).trim();
    if (kv.key === "__proto__" || kv.key === "constructor" || kv.key === "prototype") continue;
    if (rest === "|" || rest === ">" || /^[|>][+-]?\d*$/.test(rest)) {
      out[kv.key] = blockScalar(ls, st, indent, rest);
    } else if (rest === "") {
      skipBlank(ls, st);
      if (st.i < ls.length && ls[st.i].indent > indent) out[kv.key] = parseBlock(ls, st, ls[st.i].indent, depth + 1);
      else if (st.i < ls.length && ls[st.i].indent === indent && ls[st.i].text.startsWith("- ")) out[kv.key] = parseList(ls, st, indent, depth + 1);
      else out[kv.key] = null;
    } else {
      out[kv.key] = scalar(rest);
    }
  }
  return { ...out };
}

function blockScalar(ls: Line[], st: { i: number }, indent: number, style: string): string {
  const collected: { indent: number; text: string }[] = [];
  const all: Line[] = [];
  while (st.i < ls.length && (ls[st.i].indent < 0 || ls[st.i].indent > indent)) {
    all.push(ls[st.i]);
    st.i++;
  }
  // Trailing blank lines belong to the next key, not this scalar.
  while (all.length && all[all.length - 1].indent < 0) {
    all.pop();
  }
  const base = Math.min(...all.filter((x) => x.indent >= 0).map((x) => x.indent), Infinity);
  for (const x of all) collected.push(x.indent < 0 ? { indent: base, text: "" } : { indent: x.indent, text: " ".repeat(x.indent - base) + x.text });
  const textLines = collected.map((c) => c.text);
  let s: string;
  if (style.startsWith("|")) s = textLines.join("\n");
  else {
    s = "";
    for (const t of textLines) {
      if (!t) s += "\n";
      else s += s && !s.endsWith("\n") ? ` ${t}` : t;
    }
  }
  if (style.includes("-")) return s.replace(/\n+$/, "");
  return s.length ? `${s}\n` : s;
}

function stripComment(s: string): string {
  if (/^["']/.test(s.trim())) return s;
  const i = s.search(/\s#/);
  return i >= 0 ? s.slice(0, i) : s;
}

function scalar(raw: string): Yaml {
  const s = stripComment(raw).trim();
  if (!s) return null;
  if (s.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"/.exec(s);
    if (m) {
      try {
        return JSON.parse(`"${m[1].replace(/\\'/g, "'")}"`) as string;
      } catch {
        return m[1];
      }
    }
    return s.slice(1);
  }
  if (s.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'/.exec(s);
    return m ? m[1].replace(/''/g, "'") : s.slice(1);
  }
  if (s.startsWith("[") && s.endsWith("]")) return splitFlow(s.slice(1, -1)).map((x) => scalar(x));
  if (s.startsWith("{") && s.endsWith("}")) {
    const o: { [k: string]: Yaml } = {};
    for (const part of splitFlow(s.slice(1, -1))) {
      const kv = splitKey(part);
      if (kv && kv.key !== "__proto__") o[kv.key] = scalar(kv.rest);
    }
    return o;
  }
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (/^(null|Null|NULL|~)$/.test(s)) return null;
  if (/^-?\d+(\.\d+)?$/.test(s) && s.length < 16) return Number(s);
  return s;
}

function splitFlow(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let q: string | null = null;
  let cur = "";
  for (const ch of s) {
    if (q) {
      cur += ch;
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    if (ch === "[" || ch === "{") depth++;
    if (ch === "]" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** A front matter value as a string (lists joined), or "". */
export function str(v: Yaml | undefined): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map((x) => str(x)).filter(Boolean).join(", ");
  if (typeof v === "object") return "";
  return String(v).trim();
}

/** A front matter value as a list of strings: a YAML list, or "a, b" / "a b" text. */
export function strList(v: Yaml | undefined): string[] {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v.map((x) => str(x)).filter(Boolean);
  if (typeof v === "object") return [];
  return String(v)
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}
