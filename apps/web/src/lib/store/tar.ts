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
