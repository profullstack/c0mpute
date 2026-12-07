// Keys for sandboxes v2 (DIP 0055): the server-held master key, sealing small
// secrets (a snapshot's data key) to one sandbox, chunked AES-256-GCM for
// snapshot bytes, and the HMAC behind the short-lived snapshot URLs a
// container fetches and uploads through.
//
// Only c0mpute.com holds the master key. A snapshot's data key is fresh for
// every save and is stored sealed under the master key with the sandbox id as
// associated data, so a sealed key copied onto another sandbox's row does not
// open.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

const SEAL_PREFIX = "s1.";
/** Plaintext bytes per encrypted chunk of a stored snapshot. */
export const CHUNK_BYTES = 1024 * 1024;

const b64u = (b: Buffer) => b.toString("base64url");

/**
 * The 32-byte master key: C0MPUTE_SANDBOX_KEY (64 hex), else derived from the
 * storage ticket key (C0MPUTE_STORAGE_TICKET_KEY) under its own HKDF label,
 * else null (encrypted snapshot storage off: snapshots stay inline on the row
 * under the old 560,000-byte cap).
 */
export function masterKey(sandboxKeyHex: string, ticketSeedHex: string): Buffer | null {
  const own = sandboxKeyHex.trim();
  if (/^[0-9a-fA-F]{64}$/.test(own)) return Buffer.from(own, "hex");
  const seed = ticketSeedHex.trim();
  if (/^[0-9a-fA-F]{64}$/.test(seed)) return Buffer.from(hkdfSync("sha256", Buffer.from(seed, "hex"), "c0mpute-sandbox", "c0mpute-sandbox-master-v1", 32));
  return null;
}

/** A purpose-bound subkey (seal, url) so one key never does two jobs. */
export function subkey(master: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, "c0mpute-sandbox", `c0mpute-sandbox-${purpose}-v1`, 32));
}

function gcm(key: Buffer, plain: Buffer, aad: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]);
}

function ungcm(key: Buffer, box: Buffer, aad: string): Buffer {
  if (box.length < 28) throw new Error("sealed value too short");
  const d = createDecipheriv("aes-256-gcm", key, box.subarray(0, 12));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(box.subarray(box.length - 16));
  return Buffer.concat([d.update(box.subarray(12, box.length - 16)), d.final()]);
}

/** Seal a small secret (JSON) to one sandbox under the master key. */
export function sealFor(master: Buffer, sandboxId: string, value: unknown): string {
  return SEAL_PREFIX + b64u(gcm(subkey(master, "seal"), Buffer.from(JSON.stringify(value), "utf8"), `c0sbx-key-v1\n${sandboxId}`));
}

export function openFor<T = Record<string, unknown>>(master: Buffer, sandboxId: string, sealed: string): T {
  if (!sealed.startsWith(SEAL_PREFIX)) throw new Error("not a sealed sandbox key");
  const plain = ungcm(subkey(master, "seal"), Buffer.from(sealed.slice(SEAL_PREFIX.length), "base64url"), `c0sbx-key-v1\n${sandboxId}`);
  return JSON.parse(plain.toString("utf8")) as T;
}

const chunkAad = (ref: string, i: number, last: boolean) => `c0sbx-chunk-v1\n${ref}\n${i}\n${last ? 1 : 0}`;

/**
 * Encrypt bytes as AES-256-GCM chunks. Each chunk's associated data names the
 * blob, its index and whether it is the last, so chunks cannot be reordered,
 * swapped between blobs, or cut off at the end without failing to open.
 */
export function encryptChunks(key: Buffer, ref: string, data: Buffer, chunk = CHUNK_BYTES): Buffer[] {
  const n = Math.max(1, Math.ceil(data.length / chunk));
  const out: Buffer[] = [];
  for (let i = 0; i < n; i++) out.push(gcm(key, data.subarray(i * chunk, (i + 1) * chunk), chunkAad(ref, i, i === n - 1)));
  return out;
}

export function decryptChunks(key: Buffer, ref: string, chunks: Buffer[]): Buffer {
  return Buffer.concat(chunks.map((c, i) => ungcm(key, c, chunkAad(ref, i, i === chunks.length - 1))));
}

/** The message a snapshot URL signs: which sandbox, which transfer, get or put, until when. */
const urlMessage = (sandboxId: string, xfer: string, op: string, exp: number) => `c0sbx-url-v1\n${sandboxId}\n${xfer}\n${op}\n${exp}`;

export function signUrl(master: Buffer, sandboxId: string, xfer: string, op: "get" | "put", exp: number): string {
  return b64u(createHmac("sha256", subkey(master, "url")).update(urlMessage(sandboxId, xfer, op, exp)).digest());
}

export function verifyUrl(master: Buffer, sandboxId: string, xfer: string, op: string, exp: number, sig: string, nowMs: number): "ok" | "expired" | "bad" {
  if (op !== "get" && op !== "put") return "bad";
  const want = Buffer.from(signUrl(master, sandboxId, xfer, op, exp), "base64url");
  const got = Buffer.from(sig, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return "bad";
  return exp * 1000 < nowMs ? "expired" : "ok";
}
