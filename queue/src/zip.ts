/**
 * A deliberately small ZIP: every entry stored (no compression), no extra fields, no comment,
 * no ZIP64, entries laid out back to back in directory order. A worker writes it; the
 * coordinator refuses anything else. Because entries are stored and contiguous, one file of a
 * published bundle is a plain byte range of the object, so a preview needs no unpacking.
 */
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
const LOCAL_LEN = 30;
const CENTRAL_LEN = 46;
const END_LEN = 22;

/** Without ZIP64 every size and offset is a 32-bit field and 0xffffffff is reserved. */
export const ZIP_MAX_BYTES = 0xffff_fffe;
export const ZIP_MAX_ENTRIES = 0xfffe;

export interface ZipEntry {
  name: string;
  size: number;
  crc: number;
  /** Offset of the entry's local header. */
  offset: number;
}

export class ZipError extends Error {}

/** Where an entry's bytes are in the archive: [start, end). */
export const entryRange = (e: ZipEntry) => {
  const start = e.offset + LOCAL_LEN + e.name.length;
  return { start, end: start + e.size };
};

const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

function localHeader(name: string, size: number, crc: number): Uint8Array {
  const b = new Uint8Array(LOCAL_LEN + name.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, LOCAL_SIG, true);
  v.setUint16(4, 10, true); // version needed: 1.0, stored
  v.setUint16(6, 0, true); // flags
  v.setUint16(8, 0, true); // method: stored
  v.setUint16(10, 0, true); // time: fixed, so the same files give the same archive
  v.setUint16(12, 0x21, true); // date: 1980-01-01
  v.setUint32(14, crc, true);
  v.setUint32(18, size, true);
  v.setUint32(22, size, true);
  v.setUint16(26, name.length, true);
  v.setUint16(28, 0, true);
  b.set(new TextEncoder().encode(name), LOCAL_LEN);
  return b;
}

function centralHeader(e: ZipEntry): Uint8Array {
  const b = new Uint8Array(CENTRAL_LEN + e.name.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, CENTRAL_SIG, true);
  v.setUint16(4, 20, true); // version made by
  v.setUint16(6, 10, true); // version needed
  v.setUint16(8, 0, true);
  v.setUint16(10, 0, true);
  v.setUint16(12, 0, true);
  v.setUint16(14, 0x21, true);
  v.setUint32(16, e.crc, true);
  v.setUint32(20, e.size, true);
  v.setUint32(24, e.size, true);
  v.setUint16(28, e.name.length, true);
  // extra, comment, disk, internal attributes: all zero
  v.setUint32(38, 0, true); // external attributes
  v.setUint32(42, e.offset, true);
  b.set(new TextEncoder().encode(e.name), CENTRAL_LEN);
  return b;
}

/** Write `files` (flat names) into a stored ZIP at `dst`. Each file is read whole: keep them small. */
export async function writeStoredZip(dst: string, files: { name: string; path: string }[]): Promise<{ size: number; entries: ZipEntry[] }> {
  if (files.length > ZIP_MAX_ENTRIES) throw new ZipError('too many files for one bundle');
  const seen = new Set<string>();
  const writer = Bun.file(dst).writer();
  const entries: ZipEntry[] = [];
  let offset = 0;
  try {
    for (const f of files) {
      if (!NAME_RE.test(f.name) || seen.has(f.name)) throw new ZipError(`bad or repeated file name ${f.name}`);
      seen.add(f.name);
      const data = await Bun.file(f.path).bytes();
      if (offset + LOCAL_LEN + f.name.length + data.byteLength > ZIP_MAX_BYTES) throw new ZipError('bundle is larger than 4 GiB');
      const e: ZipEntry = { name: f.name, size: data.byteLength, crc: Bun.hash.crc32(data) >>> 0, offset };
      writer.write(localHeader(e.name, e.size, e.crc));
      writer.write(data);
      await writer.flush();
      offset += LOCAL_LEN + e.name.length + e.size;
      entries.push(e);
    }
    const cdOffset = offset;
    for (const e of entries) {
      writer.write(centralHeader(e));
      offset += CENTRAL_LEN + e.name.length;
    }
    if (offset + END_LEN > ZIP_MAX_BYTES) throw new ZipError('bundle is larger than 4 GiB');
    const end = new Uint8Array(END_LEN);
    const v = new DataView(end.buffer);
    v.setUint32(0, END_SIG, true);
    v.setUint16(8, entries.length, true);
    v.setUint16(10, entries.length, true);
    v.setUint32(12, offset - cdOffset, true);
    v.setUint32(16, cdOffset, true);
    writer.write(end);
    await writer.end();
    return { size: offset + END_LEN, entries };
  } catch (e) {
    try {
      await writer.end();
    } catch {}
    throw e;
  }
}

/** Read `[start, end)` of the archive. */
export type RangeReader = (start: number, end: number) => Promise<Uint8Array>;

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const ascii = (b: Uint8Array) => {
  let s = '';
  for (const c of b) {
    if (c < 0x20 || c > 0x7e) throw new ZipError('file name is not plain ASCII');
    s += String.fromCharCode(c);
  }
  return s;
};

/**
 * Read and check the directory of an archive of `size` bytes. Anything this module would not
 * have written is refused: compression, encryption, data descriptors, extra fields, comments,
 * ZIP64, multi-disk, gaps, overlaps and repeated or unsafe names.
 */
export async function readZipDirectory(size: number, read: RangeReader, maxEntries = ZIP_MAX_ENTRIES): Promise<ZipEntry[]> {
  if (!Number.isSafeInteger(size) || size < END_LEN || size > ZIP_MAX_BYTES) throw new ZipError('not a bundle this queue accepts (size)');
  const end = await read(size - END_LEN, size);
  if (end.byteLength !== END_LEN) throw new ZipError('short read');
  const ev = view(end);
  if (ev.getUint32(0, true) !== END_SIG) throw new ZipError('no ZIP end record where one must be');
  const count = ev.getUint16(10, true);
  const cdSize = ev.getUint32(12, true);
  const cdOffset = ev.getUint32(16, true);
  if (ev.getUint16(4, true) !== 0 || ev.getUint16(6, true) !== 0 || ev.getUint16(8, true) !== count || ev.getUint16(20, true) !== 0) {
    throw new ZipError('multi-disk archives and comments are not accepted');
  }
  if (count === 0 || count > maxEntries) throw new ZipError('bundle holds no files or too many');
  if (cdOffset + cdSize !== size - END_LEN) throw new ZipError('directory is not where the end record says');
  const cd = await read(cdOffset, cdOffset + cdSize);
  if (cd.byteLength !== cdSize) throw new ZipError('short read');
  const cv = view(cd);
  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  let at = 0;
  let expect = 0;
  for (let i = 0; i < count; i++) {
    if (at + CENTRAL_LEN > cdSize || cv.getUint32(at, true) !== CENTRAL_SIG) throw new ZipError('bad directory entry');
    const flags = cv.getUint16(at + 8, true);
    const method = cv.getUint16(at + 10, true);
    const crc = cv.getUint32(at + 16, true);
    const packed = cv.getUint32(at + 20, true);
    const plain = cv.getUint32(at + 24, true);
    const nameLen = cv.getUint16(at + 28, true);
    const offset = cv.getUint32(at + 42, true);
    if (flags !== 0 || method !== 0) throw new ZipError('only stored, unencrypted entries are accepted');
    if (packed !== plain) throw new ZipError('stored entry sizes disagree');
    if (cv.getUint16(at + 30, true) !== 0 || cv.getUint16(at + 32, true) !== 0 || cv.getUint16(at + 34, true) !== 0) {
      throw new ZipError('extra fields, entry comments and multi-disk entries are not accepted');
    }
    if (at + CENTRAL_LEN + nameLen > cdSize) throw new ZipError('bad directory entry');
    const name = ascii(cd.subarray(at + CENTRAL_LEN, at + CENTRAL_LEN + nameLen));
    if (!NAME_RE.test(name) || names.has(name)) throw new ZipError(`bad or repeated file name ${name.slice(0, 60)}`);
    if (offset !== expect) throw new ZipError('entries are not laid out back to back');
    names.add(name);
    entries.push({ name, size: plain, crc, offset });
    expect = offset + LOCAL_LEN + nameLen + plain;
    at += CENTRAL_LEN + nameLen;
  }
  if (at !== cdSize || expect !== cdOffset) throw new ZipError('directory does not account for the whole archive');
  return entries;
}

/** Check that an entry's local header says what the directory says (streaming unpackers read it). */
export async function checkLocalHeader(e: ZipEntry, read: RangeReader): Promise<void> {
  const want = localHeader(e.name, e.size, e.crc);
  const got = await read(e.offset, e.offset + want.byteLength);
  if (got.byteLength !== want.byteLength) throw new ZipError('short read');
  for (let i = 0; i < want.byteLength; i++) {
    // Bytes 10..13 are the timestamp: any value is harmless.
    if (i >= 10 && i < 14) continue;
    if (got[i] !== want[i]) throw new ZipError(`local header of ${e.name} disagrees with the directory`);
  }
}
