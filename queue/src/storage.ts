import { mkdir, open, rename, rm, stat as fsStat, readFile, truncate, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Config } from './config.ts';
import { HttpError, hmac, rand, safeEqual } from './util.ts';

export interface ObjectStat {
  size: number;
  /** MD5 of the object, lower-case hex. For S3/R2 this is the ETag of a single-part upload. */
  md5: string;
}

/**
 * Media storage. Clients and workers only ever get time-limited URLs for one object and one
 * method, so a worker can read its claimed input and write its own attempt destination and
 * nothing else.
 */
export interface Storage {
  driver: string;
  /**
   * True when an upload URL also takes the object in parts (`Content-Range`), so an upload that
   * loses its connection continues from the last byte the store kept instead of starting over.
   */
  resumable: boolean;
  /** Bytes of a partial upload kept for this object; always 0 where uploads are not resumable. */
  received(key: string): Promise<number>;
  presignPut(key: string, expiresIn: number): Promise<string>;
  presignGet(key: string, expiresIn: number, filename?: string): Promise<string>;
  stat(key: string): Promise<ObjectStat | null>;
  /** Bytes `[start, end)` of an object. Used to read a bundle's directory and single files of it. */
  read(key: string, start: number, end: number): Promise<Uint8Array>;
  /** Make the object immutable where the driver can enforce it. */
  seal(key: string): Promise<void>;
  delete(key: string): Promise<void>;
}

const KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
function checkKey(key: string) {
  if (!KEY_RE.test(key) || key.includes('..') || key.includes('//')) throw new HttpError(400, 'bad_key', 'bad object key');
}

/** Coordinator-hosted storage: objects on local disk behind HMAC-signed URLs. */
export class LocalStorage implements Storage {
  driver = 'local';
  resumable = true;
  root: string;
  /** Keys with a part being written. One writer per object: a second one is refused. */
  private writing = new Set<string>();
  constructor(private cfg: Pick<Config, 'localDir' | 'publicUrl' | 'blobSecret' | 'maxInputBytes'>) {
    this.root = resolve(cfg.localDir);
  }
  private path(key: string) {
    checkKey(key);
    return join(this.root, key);
  }
  private sign(method: string, key: string, exp: number) {
    return hmac(this.cfg.blobSecret, `${method}\n${key}\n${exp}`);
  }
  private url(method: 'GET' | 'PUT', key: string, expiresIn: number, extra = '') {
    checkKey(key);
    const exp = Math.floor(Date.now() / 1000) + Math.ceil(expiresIn);
    return `${this.cfg.publicUrl}/blob/${key}?m=${method}&e=${exp}&s=${this.sign(method, key, exp)}${extra}`;
  }
  async presignPut(key: string, expiresIn: number) {
    return this.url('PUT', key, expiresIn);
  }
  async presignGet(key: string, expiresIn: number, filename?: string) {
    return this.url('GET', key, expiresIn, filename ? `&f=${encodeURIComponent(filename)}` : '');
  }
  verify(method: string, key: string, q: URLSearchParams) {
    const exp = Number(q.get('e'));
    const sig = q.get('s') ?? '';
    if (q.get('m') !== method || !exp || !safeEqual(sig, this.sign(method, key, exp))) {
      throw new HttpError(403, 'bad_signature', 'bad signature');
    }
    if (exp < Date.now() / 1000) throw new HttpError(403, 'url_expired', 'url expired');
  }
  async stat(key: string): Promise<ObjectStat | null> {
    try {
      return JSON.parse(await readFile(this.path(key) + '.meta', 'utf8'));
    } catch {
      return null;
    }
  }
  async read(key: string, start: number, end: number) {
    return Bun.file(this.path(key)).slice(start, end).bytes();
  }
  async seal(key: string) {
    await writeFile(this.path(key) + '.sealed', '');
  }
  async delete(key: string) {
    const p = this.path(key);
    await Promise.all([
      rm(p, { force: true }), rm(p + '.meta', { force: true }), rm(p + '.sealed', { force: true }), rm(p + '.resume', { force: true }),
    ]);
  }
  private async sealed(p: string) {
    return fsStat(p + '.sealed').then(() => true, () => false);
  }
  /** Bytes of a partial upload the store holds for this object (0 when there is none). */
  async received(key: string): Promise<number> {
    return fsStat(this.path(key) + '.resume').then((s) => s.size, () => 0);
  }
  /**
   * One part of an object sent in pieces: bytes from `start` of an object that will be `total`
   * bytes long. A part is taken only where the bytes already kept end, so parts cannot overlap
   * or leave a hole; a part that starts at 0 starts the upload again. What arrives before a
   * connection drops is kept, and the sender asks `received` where to continue. The object
   * exists, with its size and MD5, only once every byte is here.
   */
  async putPart(
    key: string, body: ReadableStream<Uint8Array> | null, start: number, end: number, total: number, maxBytes: number,
  ): Promise<{ complete: false; offset: number } | ({ complete: true } & ObjectStat)> {
    const p = this.path(key);
    if (await this.sealed(p)) throw new HttpError(409, 'object_sealed', 'object is immutable');
    if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= total) {
      throw new HttpError(400, 'bad_range', 'bad Content-Range');
    }
    if (total > maxBytes) throw new HttpError(413, 'too_large', 'object exceeds the size limit');
    if (!body) throw new HttpError(400, 'empty_body', 'empty body');
    if (this.writing.has(key)) throw new HttpError(409, 'upload_in_progress', 'another part of this object is being written');
    this.writing.add(key);
    const part = p + '.resume';
    try {
      await mkdir(dirname(p), { recursive: true });
      const have = await this.received(key);
      if (start === 0 && have > 0) await truncate(part, 0);
      else if (start !== have) {
        throw new HttpError(409, 'offset_mismatch', `this object continues at byte ${have}`, { offset: have });
      }
      let size = start;
      const fh = await open(part, 'a');
      try {
        for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
          if (size + chunk.byteLength > end + 1) {
            throw new HttpError(400, 'part_too_long', 'more bytes were sent than the part declared');
          }
          await fh.write(chunk);
          size += chunk.byteLength;
        }
      } catch (e) {
        // A part longer than it said is dropped whole. A part cut short by a lost connection
        // keeps what arrived: that is what the sender continues from.
        if (e instanceof HttpError) {
          await fh.close();
          await truncate(part, start);
        }
        throw e;
      } finally {
        await fh.close().catch(() => {});
      }
      if (size < total) return { complete: false, offset: size };
      const hasher = new Bun.CryptoHasher('md5');
      for await (const chunk of Bun.file(part).stream() as unknown as AsyncIterable<Uint8Array>) hasher.update(chunk);
      const meta = { size, md5: hasher.digest('hex') };
      await rename(part, p);
      await writeFile(p + '.meta', JSON.stringify(meta));
      return { complete: true, ...meta };
    } finally {
      this.writing.delete(key);
    }
  }
  /** Stream an upload to disk, hashing as it goes. */
  async put(key: string, body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<ObjectStat> {
    const p = this.path(key);
    if (await this.sealed(p)) throw new HttpError(409, 'object_sealed', 'object is immutable');
    if (!body) throw new HttpError(400, 'empty_body', 'empty body');
    if (this.writing.has(key)) throw new HttpError(409, 'upload_in_progress', 'another part of this object is being written');
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.part-${rand(8)}`;
    const writer = Bun.file(tmp).writer();
    const hasher = new Bun.CryptoHasher('md5');
    let size = 0;
    try {
      for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new HttpError(413, 'too_large', 'object exceeds the size limit');
        hasher.update(chunk);
        writer.write(chunk);
        await writer.flush();
      }
      await writer.end();
      const meta = { size, md5: hasher.digest('hex') };
      await rename(tmp, p);
      await writeFile(p + '.meta', JSON.stringify(meta));
      // A whole object replaces whatever parts of an earlier attempt were kept.
      await rm(p + '.resume', { force: true });
      return meta;
    } catch (e) {
      try {
        await writer.end();
      } catch {}
      await rm(tmp, { force: true });
      throw e;
    }
  }
  file(key: string) {
    return Bun.file(this.path(key));
  }
}

/** Cloudflare R2 (or any S3-compatible store) through Bun's S3 client. Buckets stay private. */
export class S3Storage implements Storage {
  driver = 's3';
  /** A presigned PUT takes the whole object in one request. */
  resumable = false;
  async received() {
    return 0;
  }
  private client: Bun.S3Client;
  constructor(s3: Config['s3']) {
    this.client = new Bun.S3Client({
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      region: s3.region,
    });
  }
  async presignPut(key: string, expiresIn: number) {
    checkKey(key);
    return this.client.presign(key, { method: 'PUT', expiresIn: Math.ceil(expiresIn) });
  }
  async presignGet(key: string, expiresIn: number) {
    checkKey(key);
    return this.client.presign(key, { method: 'GET', expiresIn: Math.ceil(expiresIn) });
  }
  async stat(key: string): Promise<ObjectStat | null> {
    checkKey(key);
    try {
      const s = await this.client.stat(key);
      return { size: s.size, md5: String(s.etag ?? '').replace(/"/g, '').toLowerCase() };
    } catch (e: any) {
      const code = String(e?.code ?? e?.name ?? '');
      if (/NoSuchKey|NotFound|404/i.test(code) || /not ?found|404/i.test(String(e?.message ?? ''))) return null;
      throw e;
    }
  }
  async read(key: string, start: number, end: number) {
    checkKey(key);
    return this.client.file(key).slice(start, end).bytes();
  }
  async seal() {
    // A presigned PUT stays valid until it expires. Readers verify the recorded MD5 instead.
  }
  async delete(key: string) {
    checkKey(key);
    await this.client.delete(key);
  }
}

export function createStorage(cfg: Config): Storage {
  return cfg.storage === 's3' ? new S3Storage(cfg.s3) : new LocalStorage(cfg);
}
