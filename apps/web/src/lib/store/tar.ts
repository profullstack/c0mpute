// Tarballs without a tar binary: read the .tar.gz GitHub serves for a commit
// (ustar + pax headers), and write the .tar.gz bundle a plugin run unpacks on
// an exec host. Regular files only: links, devices and anything with a path
// that climbs out are dropped, never followed.

import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

export const MAX_TARBALL_BYTES = 80 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 400 * 1024 * 1024;
export const MAX_ENTRIES = 50_000;

const dec = new TextDecoder();

function cstr(b: Uint8Array, off: number, len: number): string {
  let end = off;
  while (end < off + len && b[end] !== 0) end++;
  return dec.decode(b.subarray(off, end));
}

function octal(b: Uint8Array, off: number, len: number): number {
  const s = cstr(b, off, len).trim();
  return s ? parseInt(s, 8) || 0 : 0;
}

function paxRecords(b: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const s = dec.decode(b);
  let i = 0;
  while (i < s.length) {
    const sp = s.indexOf(" ", i);
    if (sp < 0) break;
    const n = parseInt(s.slice(i, sp), 10);
    if (!n || n <= 0) break;
    const rec = s.slice(sp + 1, i + n - 1);
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += n;
  }
  return out;
}

/** Clean a path from an archive; null when it is absolute or climbs out. */
export function safePath(p: string): string | null {
  if (!p || p.includes("\0") || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return null;
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.length ? parts.join("/") : null;
}

/**
 * The regular files in a .tar.gz, by path. `stripTop` drops the first path
 * segment (GitHub wraps everything in `<owner>-<repo>-<sha>/`).
 */
export function readTarGz(gz: Uint8Array, opts: { stripTop?: boolean } = {}): Map<string, Uint8Array> {
  if (gz.length > MAX_TARBALL_BYTES) throw new Error(`archive over ${MAX_TARBALL_BYTES / 1024 / 1024} MB`);
  const tar = new Uint8Array(gunzipSync(gz, { maxOutputLength: MAX_UNPACKED_BYTES }));
  return readTar(tar, opts);
}

export function readTar(tar: Uint8Array, opts: { stripTop?: boolean } = {}): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  let off = 0;
  let pax: Record<string, string> = {};
  let longName: string | null = null;
  let n = 0;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    if (++n > MAX_ENTRIES) throw new Error("archive has too many entries");
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156] || 48);
    const magic = cstr(h, 257, 6);
    let name = cstr(h, 0, 100);
    const prefix = magic.startsWith("ustar") ? cstr(h, 345, 155) : "";
    if (prefix) name = `${prefix}/${name}`;
    const dataStart = off + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === "x") {
      pax = paxRecords(data);
      continue;
    }
    if (type === "g") continue; // global pax header (GitHub puts the commit id here)
    if (type === "L") {
      longName = cstr(data, 0, data.length);
      continue;
    }
    const path0 = pax.path ?? longName ?? name;
    pax = {};
    longName = null;
    if (type !== "0" && type !== "\0" && type !== "7") continue; // regular files only
    let p = path0;
    if (opts.stripTop) {
      const i = p.indexOf("/");
      p = i >= 0 ? p.slice(i + 1) : "";
    }
    const clean = safePath(p);
    if (!clean) continue;
    out.set(clean, new Uint8Array(data));
  }
  return out;
}

function header(name: string, size: number, type = "0", mode = 0o644): Uint8Array {
  const h = new Uint8Array(512);
  const enc = new TextEncoder();
  const put = (s: string, off: number, len: number) => h.set(enc.encode(s).subarray(0, len), off);
  const oct = (v: number, off: number, len: number) => put(`${v.toString(8).padStart(len - 1, "0")}\0`, off, len);
  put(name, 0, 100);
  oct(mode, 100, 8);
  oct(0, 108, 8);
  oct(0, 116, 8);
  oct(size, 124, 12);
  oct(0, 136, 12); // mtime 0: the same files always make the same bundle
  h.fill(32, 148, 156);
  put(type, 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const x of h) sum += x;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return h;
}

function paxEntry(path: string): Uint8Array {
  const rec = (k: string, v: string) => {
    const body = ` ${k}=${v}\n`;
    let len = body.length + 1;
    while (`${len}${body}`.length !== len) len = `${len}${body}`.length;
    return `${len}${body}`;
  };
  return new TextEncoder().encode(rec("path", path));
}

/** A deterministic .tar.gz of these files (sorted, mtime 0, mode 644 / 755 for scripts). */
export function writeTarGz(files: Map<string, Uint8Array>): Uint8Array {
  const parts: Uint8Array[] = [];
  const pad = (n: number) => new Uint8Array((512 - (n % 512)) % 512);
  for (const path of [...files.keys()].sort()) {
    const data = files.get(path)!;
    const mode = /\.(sh|py|js|mjs)$/.test(path) || path.startsWith("bin/") || path.includes("/bin/") ? 0o755 : 0o644;
    if (new TextEncoder().encode(path).length > 100) {
      const px = paxEntry(path);
      parts.push(header("././@PaxHeader", px.length, "x"), px, pad(px.length));
    }
    parts.push(header(path.slice(0, 100), data.length, "0", mode), data, pad(data.length));
  }
  parts.push(new Uint8Array(1024));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const tar = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    tar.set(p, o);
    o += p.length;
  }
  return new Uint8Array(gzipSync(tar, { level: 9 }));
}

export const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/**
 * Stream a .tar.gz: decompress and parse as bytes arrive, keeping only the
 * entries `keep` accepts (by path and size). A big repo never sits in memory
 * whole: the 1 GB app container was SIGKILLed when two ingests each unpacked
 * a full repo tarball at once.
 */
export async function readTarGzStream(
  body: AsyncIterable<Uint8Array>,
  opts: { stripTop?: boolean; keep?: (path: string, size: number) => boolean; maxBytes?: number } = {},
): Promise<Map<string, Uint8Array>> {
  const { createGunzip } = await import("node:zlib");
  const { Readable } = await import("node:stream");
  const gunzip = createGunzip();
  Readable.from(body).on("error", (e) => gunzip.destroy(e)).pipe(gunzip);
  const out = new Map<string, Uint8Array>();
  const max = opts.maxBytes ?? MAX_UNPACKED_BYTES;
  let pending = new Uint8Array(0);
  let total = 0;
  let entries = 0;
  // state
  let need = 512; // bytes wanted for the current step
  let mode: "header" | "data" | "pad" = "header";
  let cur: { path: string | null; type: string; size: number; keep: boolean; parts: Uint8Array[]; got: number } | null = null;
  let pax: Record<string, string> = {};
  let longName: string | null = null;
  let done = false;

  const finishEntry = () => {
    if (!cur) return;
    const data = cur.parts.length === 1 ? cur.parts[0] : concat(cur.parts, cur.got);
    if (cur.type === "x") pax = paxRecords(data);
    else if (cur.type === "L") longName = cstr(data, 0, data.length);
    else if (cur.keep && cur.path) out.set(cur.path, data);
    cur = null;
  };

  const step = (buf: Uint8Array): number => {
    // returns bytes consumed from buf
    if (mode === "header") {
      if (buf.length < 512) return 0;
      const h = buf.subarray(0, 512);
      if (h.every((x) => x === 0)) {
        done = true;
        return 512;
      }
      if (++entries > MAX_ENTRIES) throw new Error("archive has too many entries");
      const size = octal(h, 124, 12);
      const type = String.fromCharCode(h[156] || 48);
      const magic = cstr(h, 257, 6);
      let name = cstr(h, 0, 100);
      const prefix = magic.startsWith("ustar") ? cstr(h, 345, 155) : "";
      if (prefix) name = `${prefix}/${name}`;
      let path: string | null = null;
      let keep = false;
      if (type === "x" || type === "L") keep = size <= 1024 * 1024;
      else if (type === "0" || type === "\0" || type === "7") {
        let p = pax.path ?? longName ?? name;
        if (opts.stripTop) {
          const i = p.indexOf("/");
          p = i >= 0 ? p.slice(i + 1) : "";
        }
        path = safePath(p);
        keep = !!path && (opts.keep ? opts.keep(path, size) : true);
      }
      if (type !== "x" && type !== "L" && type !== "g") {
        pax = {};
        longName = null;
      }
      cur = { path, type, size, keep, parts: [], got: 0 };
      mode = size > 0 ? "data" : "header";
      if (size === 0) finishEntry();
      return 512;
    }
    if (mode === "data" && cur) {
      const take = Math.min(buf.length, cur.size - cur.got);
      if (cur.keep) cur.parts.push(buf.slice(0, take));
      cur.got += take;
      if (cur.got === cur.size) {
        const padLen = (512 - (cur.size % 512)) % 512;
        finishEntry();
        mode = padLen ? "pad" : "header";
        need = padLen;
      }
      return take;
    }
    // pad
    const take = Math.min(buf.length, need);
    need -= take;
    if (need === 0) mode = "header";
    return take;
  };

  for await (const chunk of gunzip as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > max) {
      gunzip.destroy();
      throw new Error(`archive unpacks to over ${max / 1024 / 1024} MB`);
    }
    let buf = pending.length ? concat([pending, new Uint8Array(chunk)], pending.length + chunk.length) : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length);
    let off = 0;
    while (!done && off < buf.length) {
      const n = step(buf.subarray(off));
      if (n === 0) break;
      off += n;
    }
    pending = off < buf.length ? buf.slice(off) : new Uint8Array(0);
    buf = pending;
    if (done) {
      gunzip.destroy();
      break;
    }
  }
  return out;
}

function concat(parts: Uint8Array[], len: number): Uint8Array {
  const o = new Uint8Array(len);
  let i = 0;
  for (const p of parts) {
    o.set(p, i);
    i += p.length;
  }
  return o;
}
