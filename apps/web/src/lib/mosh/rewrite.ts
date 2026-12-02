// moshscript's `$(cmd)` rewrite and shell quoting, vendored from moshcode
// (github.com/moshcoder/moshcode src/net-exec.mjs, MIT, v0.131.1) so chat
// parses a script exactly as `moshscript file.mosh` does. Keep in step with it.
/* eslint-disable */
// @ts-nocheck

/** POSIX shell single-quoting: the value comes out as exactly one word. */
export function shellQuote(v) {
  if (Array.isArray(v)) return v.map(shellQuote).join(" ");
  const s = v === null || v === undefined ? "" : String(v);
  if (s !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command a `$` tagged template stands for: literal parts as written, values quoted. */
export function templateCommand(strings, values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += shellQuote(values[i]) + strings[i + 1];
  return out;
}

const ID_CHAR = /[A-Za-z0-9_$\u0080-￿]/;
const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof"]);

/** Read shell text after `$(` up to its matching `)`. Returns the index of that `)` or -1. */
function shellEnd(src, i) {
  let depth = 1;
  while (i < src.length) {
    const c = src[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "'") { const j = src.indexOf("'", i + 1); if (j < 0) return -1; i = j + 1; continue; }
    if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') i += src[i] === "\\" ? 2 : 1;
      i++;
      continue;
    }
    if (c === "`") {
      i++;
      while (i < src.length && src[i] !== "`") i += src[i] === "\\" ? 2 : 1;
      i++;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") { depth--; if (depth === 0) return i; }
    i++;
  }
  return -1;
}

/** A lone JS string literal inside the parens: `$("uname -m")` is already a call. */
function isStringLiteralCall(text) {
  const t = text.trim();
  if (t.length < 2) return false;
  const q = t[0];
  if (q !== "'" && q !== '"' && q !== "`") return false;
  let i = 1;
  while (i < t.length && t[i] !== q) i += t[i] === "\\" ? 2 : 1;
  return i === t.length - 1 && !(q === "`" && t.includes("${"));
}

/**
 * Rewrite shell-style `$(cmd)` in moshscript source into `$("cmd")`, a call
 * to the network-exec global with the command as a JSON string. Only real
 * code positions are rewritten: string literals, template text, comments and
 * regex literals are copied as they are (template `${...}` expressions are
 * code, so `${$(date)}` works). `foo$(`, `x.$(` and `$("literal")` are
 * left alone. Newlines inside a command are kept inside the call's parens, so
 * error line numbers still match the file.
 */
/**
 * Rewrite shell-style `$(cmd)` in moshscript source into `$("cmd")`, a call
 * to the network-exec global with the command as a JSON string. Only real
 * code positions are rewritten: string literals, template text, comments and
 * regex literals are copied as they are (template `${...}` expressions are
 * code, so `${$(date)}` works). `foo$(`, `x.$(` and `$("literal")` are
 * left alone. Newlines inside a command are kept inside the call's parens, so
 * error line numbers still match the file.
 */
export function rewriteSubstitutions(src) {
  let out = "";
  let i = 0;
  let lastSig = ""; // last significant code character, for regex-vs-divide
  let lastWord = "";
  const stack = []; // open template literals: brace depth at their `${`
  let braces = 0;

  const copyString = (q) => {
    let j = i + 1;
    while (j < src.length && src[j] !== q) {
      if (src[j] === "\\") j++;
      else if (src[j] === "\n") break;
      j++;
    }
    out += src.slice(i, j + 1);
    i = j + 1;
    lastSig = q;
    lastWord = "";
  };

  // Template text up to the closing backtick or a `${`; returns true when it stopped at `${`.
  const copyTemplateText = () => {
    let j = i;
    while (j < src.length) {
      if (src[j] === "\\") { j += 2; continue; }
      if (src[j] === "`") { out += src.slice(i, j + 1); i = j + 1; lastSig = "`"; lastWord = ""; return false; }
      if (src[j] === "$" && src[j + 1] === "{") { out += src.slice(i, j + 2); i = j + 2; return true; }
      j++;
    }
    out += src.slice(i);
    i = src.length;
    return false;
  };

  while (i < src.length) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      const j = src.indexOf("\n", i);
      const end = j < 0 ? src.length : j;
      out += src.slice(i, end);
      i = end;
      continue;
    }
    if (c === "/" && d === "*") {
      const j = src.indexOf("*/", i + 2);
      const end = j < 0 ? src.length : j + 2;
      out += src.slice(i, end);
      i = end;
      continue;
    }
    if (c === "'" || c === '"') { copyString(c); continue; }
    if (c === "`") {
      out += c;
      i++;
      if (copyTemplateText()) { stack.push(braces); braces++; lastSig = "{"; lastWord = ""; }
      continue;
    }
    if (c === "/") {
      const regexOk = lastSig === "" || "(,=:[!&|?{};+-*%<>~^".includes(lastSig) || REGEX_AFTER_WORD.has(lastWord);
      if (regexOk) {
        let j = i + 1;
        let cls = false;
        while (j < src.length && src[j] !== "\n") {
          if (src[j] === "\\") { j += 2; continue; }
          if (src[j] === "[") cls = true;
          else if (src[j] === "]") cls = false;
          else if (src[j] === "/" && !cls) break;
          j++;
        }
        j++;
        while (j < src.length && /[a-z]/i.test(src[j])) j++;
        out += src.slice(i, j);
        i = j;
        lastSig = ")";
        lastWord = "";
        continue;
      }
    }
    if (c === "{") { braces++; out += c; i++; lastSig = c; lastWord = ""; continue; }
    if (c === "}") {
      if (stack.length && braces - 1 === stack[stack.length - 1]) {
        // closes a template `${ … }`: back to template text
        braces--;
        stack.pop();
        out += c;
        i++;
        if (copyTemplateText()) { stack.push(braces); braces++; lastSig = "{"; lastWord = ""; }
        continue;
      }
      braces--;
      out += c;
      i++;
      lastSig = c;
      lastWord = "";
      continue;
    }
    if (c === "$" && d === "(") {
      const prev = out.length ? out[out.length - 1] : "";
      if (!(prev && ID_CHAR.test(prev)) && lastSig !== ".") {
        const end = shellEnd(src, i + 2);
        if (end > 0) {
          const text = src.slice(i + 2, end);
          if (isStringLiteralCall(text)) {
            out += "$(";
            i += 2;
            lastSig = "(";
            lastWord = "";
            continue;
          }
          const lines = (text.match(/\n/g) || []).length;
          out += `$(${JSON.stringify(text.trim())}${"\n".repeat(lines)})`;
          i = end + 1;
          lastSig = ")";
          lastWord = "";
          continue;
        }
      }
    }
    if (ID_CHAR.test(c)) {
      let j = i;
      while (j < src.length && ID_CHAR.test(src[j])) j++;
      lastWord = src.slice(i, j);
      out += lastWord;
      i = j;
      lastSig = "a";
      continue;
    }
    out += c;
    i++;
    if (!/\s/.test(c)) { lastSig = c; lastWord = ""; }
  }
  return out;
}
