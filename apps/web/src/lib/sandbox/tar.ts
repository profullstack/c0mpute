// A small tar reader/writer for sandbox snapshots (DIP 0052): the snapshot is
// the gzipped tar of a sandbox's /work that the sandbox itself produced, so
// listing, reading and writing files happen here, free and instant, without
// running anything on a node. Reads ustar, GNU long names (L/K) and pax path
// records; writes ustar with GNU long names. Entries we do not change are
// written back byte for byte.

import { gunzipSync, gzipSync } from "node:zlib";

export type TarEntry = {
  /** Path relative to /work, no leading "./" or "/"; directories without a trailing slash. */
  path: string;
  /** "file" | "dir" | "symlink" | "other" (hard links, fifos, devices: kept, not readable). */
  kind: "file" | "dir" | "symlink" | "other";
  mode: number;
  size: number;
  mtime: number;
  linkname: string;
  data: Buffer | null;
  /** The entry's original bytes (extension headers, header, data, padding), when unchanged. */
  raw: Buffer | null;
};

const BLOCK = 512;

function str(b: Buffer, off: number, len: number): string {
  const s = b.subarray(off, off + len);
  const z = s.indexOf(0);
  return (z === -1 ? s : s.subarray(0, z)).toString("utf8");
}

function octal(b: Buffer, off: number, len: number): number {
  // GNU base-256 for big numbers: high bit set on the first byte.
  if (b[off]! & 0x80) {
    let n = 0;
    for (let i = off + 1; i < off + len; i++) n = n * 256 + b[i]!;
    return n;
  }
  const s = str(b, off, len).trim();
  return s ? parseInt(s, 8) || 0 : 0;
}

/** "./a/b/" -> "a/b"; refuses nothing (validation is cleanPath's job). */
export function normName(name: string): string {
  let n = name.replace(/\\/g, "/");
  while (n.startsWith("./")) n = n.slice(2);
  n = n.replace(/^\/+/, "").replace(/\/+$/, "");
  return n === "." ? "" : n;
}

/** Parse pax records ("<len> key=value\n"...). */
function pax(b: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < b.length) {
    const sp = b.indexOf(0x20, i);
    if (sp === -1) break;
    const len = parseInt(b.subarray(i, sp).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0 || i + len > b.length) break;
    const rec = b.subarray(sp + 1, i + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** Entries of an uncompressed tar. Throws on a malformed archive. */
export function parseTar(buf: Buffer): TarEntry[] {
  const out: TarEntry[] = [];
  let off = 0;
  let longName: string | null = null;
  let longLink: string | null = null;
  let paxRec: Record<string, string> = {};
  let start = 0;
  while (off + BLOCK <= buf.length) {
    const h = buf.subarray(off, off + BLOCK);
    if (h.every((x) => x === 0)) break;
    // Header checksum: the sum of the header with the checksum field as spaces.
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    if (sum !== octal(h, 148, 8)) throw new Error("snapshot is not a valid tar (bad header checksum)");
    const type = String.fromCharCode(h[156] || 0x30);
    const size = octal(h, 124, 12);
    const dataStart = off + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) throw new Error("snapshot is truncated");
    const next = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    const data = buf.subarray(dataStart, dataEnd);
    if (type === "L") {
      longName = str(data, 0, data.length);
    } else if (type === "K") {
      longLink = str(data, 0, data.length);
    } else if (type === "x") {
      paxRec = { ...paxRec, ...pax(data) };
    } else if (type === "g") {
      // global pax header: nothing we need
    } else {
      const prefix = str(h, 345, 155);
      const base = str(h, 0, 100);
      const name = paxRec.path ?? longName ?? (prefix ? `${prefix}/${base}` : base);
      const linkname = paxRec.linkpath ?? longLink ?? str(h, 157, 100);
      const kind = type === "0" || type === "\0" || type === "7" ? "file" : type === "5" ? "dir" : type === "2" ? "symlink" : "other";
      out.push({
        path: normName(name),
        kind,
        mode: octal(h, 100, 8) & 0o7777,
        size: kind === "file" ? size : 0,
        mtime: octal(h, 136, 12),
        linkname,
        data: kind === "file" ? Buffer.from(data) : null,
        raw: Buffer.from(buf.subarray(start, next)),
      });
      longName = null;
      longLink = null;
      paxRec = {};
      start = next;
      off = next;
      continue;
    }
    off = next;
  }
  return out;
}

function header(name: string, o: { mode: number; size: number; mtime: number; type: string; linkname?: string }): Buffer {
  const h = Buffer.alloc(BLOCK);
  const put = (s: string, off: number, len: number) => h.write(s, off, Math.min(len, Buffer.byteLength(s)), "utf8");
  const oct = (n: number, off: number, len: number) => put(n.toString(8).padStart(len - 1, "0") + "\0", off, len);
  put(name, 0, 100);
  oct(o.mode, 100, 8);
  oct(0, 108, 8);
  oct(0, 116, 8);
  oct(o.size, 124, 12);
  oct(Math.max(0, Math.floor(o.mtime)), 136, 12);
  h.fill(0x20, 148, 156);
  h.write(o.type, 156, 1, "ascii");
  if (o.linkname) put(o.linkname, 157, 100);
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  put("root", 265, 32);
  put("root", 297, 32);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i]!;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}

const pad = (n: number) => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);

function encode(e: TarEntry): Buffer {
  if (e.raw) return e.raw;
  const name = e.kind === "dir" ? `./${e.path}/` : `./${e.path}`;
  const type = e.kind === "dir" ? "5" : e.kind === "symlink" ? "2" : "0";
  const data = e.kind === "file" ? (e.data ?? Buffer.alloc(0)) : Buffer.alloc(0);
  const parts: Buffer[] = [];
  if (Buffer.byteLength(name) > 100) {
    const ln = Buffer.from(name + "\0");
    parts.push(header("././@LongLink", { mode: 0, size: ln.length, mtime: 0, type: "L" }), ln, pad(ln.length));
  }
  parts.push(header(name, { mode: e.mode, size: data.length, mtime: e.mtime, type, linkname: e.linkname }), data, pad(data.length));
  return Buffer.concat(parts);
}

/** An uncompressed tar of the entries (ending in two zero blocks). */
export function writeTar(entries: TarEntry[]): Buffer {
  return Buffer.concat([...entries.map(encode), Buffer.alloc(BLOCK * 2)]);
}

/** Entries of a base64 tar.gz snapshot ("" is an empty sandbox). */
export function readSnapshot(b64: string): TarEntry[] {
  if (!b64) return [];
  return parseTar(gunzipSync(Buffer.from(b64, "base64")));
}

/** The entries as a base64 tar.gz snapshot ("" when there are none). */
export function writeSnapshot(entries: TarEntry[]): string {
  if (!entries.length) return "";
  return gzipSync(writeTar(entries), { level: 9 }).toString("base64");
}

/**
 * A caller's path as a /work-relative path, or null when it leaves /work.
 * Accepts "a/b", "./a/b", "/work/a/b"; refuses "..", absolute paths elsewhere,
 * NUL bytes and empty names.
 */
export function cleanPath(p: unknown): string | null {
  if (typeof p !== "string" || !p || p.includes("\0") || Buffer.byteLength(p) > 1024) return null;
  let s = p.replace(/\\/g, "/");
  if (s === "/work" || s.startsWith("/work/")) s = s.slice(5);
  else if (s.startsWith("/")) return null;
  const parts = s.split("/").filter((x) => x && x !== ".");
  if (!parts.length || parts.some((x) => x === "..")) return null;
  return parts.join("/");
}

/**
 * Write files into the entries: replaces a file at the same path, adds the
 * missing parent directories, refuses to write over a directory or through a
 * symlink.
 */
export function putFiles(entries: TarEntry[], files: { path: string; data: Buffer; mode?: number }[], mtime: number): TarEntry[] {
  const out = [...entries];
  const at = new Map(out.map((e, i) => [e.path, i]));
  for (const f of files) {
    const parts = f.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const k = at.get(dir);
      if (k === undefined) {
        at.set(dir, out.length);
        out.push({ path: dir, kind: "dir", mode: 0o755, size: 0, mtime, linkname: "", data: null, raw: null });
      } else if (out[k]!.kind !== "dir") {
        throw new Error(`${dir} is not a directory`);
      }
    }
    const e: TarEntry = { path: f.path, kind: "file", mode: f.mode ?? 0o644, size: f.data.length, mtime, linkname: "", data: f.data, raw: null };
    const k = at.get(f.path);
    if (k === undefined) {
      at.set(f.path, out.length);
      out.push(e);
    } else if (out[k]!.kind === "dir" || out[k]!.kind === "symlink") {
      throw new Error(`${f.path} is a ${out[k]!.kind}`);
    } else {
      out[k] = e;
    }
  }
  return out;
}

/** Remove a path (and everything under it). */
export function removePath(entries: TarEntry[], path: string): { entries: TarEntry[]; removed: number } {
  const keep = entries.filter((e) => !(e.path === path || e.path.startsWith(`${path}/`)));
  return { entries: keep, removed: entries.length - keep.length };
}
