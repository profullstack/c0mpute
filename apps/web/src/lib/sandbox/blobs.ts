// Where sandbox snapshots live (DIP 0055). A snapshot (the gzipped tar of a
// sandbox's /work) is stored encrypted, and the sandbox row keeps only a
// reference and the snapshot's data key sealed under the server's master key.
//
// Two stores, picked by the reference's prefix:
//
// - "c0p1:<site>": c0mpute private storage. The snapshot is sealed in the
//   c0mpute-private-v1 format (@profullstack/c0mpute-sealed) with a fresh data
//   key and published through the storage gateway's sealed ingest, with an
//   upload ticket this server signs for itself. Storage nodes hold ciphertext
//   only. Reads fetch the ciphertext from the gateway and open it here.
// - "db:<id>": AES-256-GCM chunks in the site database (sandbox_blobs), with a
//   fresh key per snapshot. Used when no storage gateway is configured, and as
//   the fallback when publishing to the network fails, so a save never fails
//   because a gateway is down.

import { randomBytes } from "node:crypto";
import { openSealed, planSealed, streamObject, tombstoneRecord } from "@profullstack/c0mpute-sealed";
import { deleteAtGateway, IDENTITY_PREFIX, signTicket, type TombstoneRecord } from "../chat/storage";
import type { Sql } from "../chat/store";
import { decryptChunks, encryptChunks, openFor, sealFor } from "./crypto";

export const BLOB_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sandbox_blobs (
     ref   TEXT NOT NULL,
     idx   INTEGER NOT NULL,
     data  TEXT NOT NULL,
     PRIMARY KEY (ref, idx)
   )`,
];

/** What a save leaves on the sandbox row. */
export type StoredSnapshot = { ref: string; key: string; bytes: number };

export interface SnapshotStore {
  /** Store a gzipped tar for a sandbox; returns the reference and its sealed key. */
  put(sandboxId: string, gz: Buffer): Promise<StoredSnapshot>;
  get(sandboxId: string, ref: string, sealedKey: string): Promise<Buffer>;
  /** Best effort: drop a snapshot nobody points at any more. */
  remove(sandboxId: string, ref: string, sealedKey: string): Promise<void>;
}

/** Encrypted chunks in the site database. */
export function dbSnapshotStore(sql: Sql, master: Buffer): SnapshotStore {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of BLOB_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  return {
    async put(sandboxId, gz) {
      await ensure();
      const ref = `db:${randomBytes(15).toString("base64url")}`;
      const k = randomBytes(32);
      const chunks = encryptChunks(k, ref, gz);
      for (const [i, c] of chunks.entries()) await sql.run(`INSERT INTO sandbox_blobs (ref, idx, data) VALUES (?, ?, ?)`, [ref, i, c.toString("base64")]);
      return { ref, key: sealFor(master, sandboxId, { v: 1, k: k.toString("base64") }), bytes: gz.length };
    },
    async get(sandboxId, ref, sealedKey) {
      await ensure();
      const { k } = openFor<{ k: string }>(master, sandboxId, sealedKey);
      const rows = await sql.all(`SELECT idx, data FROM sandbox_blobs WHERE ref = ? ORDER BY idx`, [ref]);
      if (!rows.length) throw new Error(`snapshot ${ref} is missing`);
      rows.forEach((r, i) => {
        if (Number(r.idx) !== i) throw new Error(`snapshot ${ref} is missing chunk ${i}`);
      });
      return decryptChunks(Buffer.from(k, "base64"), ref, rows.map((r) => Buffer.from(String(r.data), "base64")));
    },
    async remove(_sandboxId, ref) {
      await ensure();
      await sql.run(`DELETE FROM sandbox_blobs WHERE ref = ?`, [ref]);
    },
  };
}

type DeleteKey = { site_id: string; name: string; seed: string };
type NetworkKey = { v: 1; k: string; del: DeleteKey[] };

export type NetworkStoreOpts = {
  /** The gateway that takes sealed uploads (C0MPUTE_STORAGE_INGEST_URL). */
  ingest: string;
  /** Where ciphertext is read back (defaults to the ingest gateway, which holds every object it published). */
  gateway?: string;
  /** C0MPUTE_STORAGE_TICKET_KEY: the ed25519 seed the gateway trusts as ticket issuer. */
  ticketSeed: string;
  master: Buffer;
  fetch?: typeof fetch;
  now?: () => number;
};

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** c0mpute private storage through the gateway's sealed ingest. */
export function networkSnapshotStore(o: NetworkStoreOpts): SnapshotStore {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const ingest = o.ingest.replace(/\/$/, "");
  const gateway = (o.gateway || o.ingest).replace(/\/$/, "");

  async function fetchObject(siteId: string): Promise<Uint8Array> {
    const r = await f(`${gateway}/s/${siteId}/o`, { cache: "no-store", signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`storage gateway answered ${r.status} for snapshot ${siteId}`);
    return new Uint8Array(await r.arrayBuffer());
  }

  return {
    async put(sandboxId, gz) {
      // Every object is wrapped to a throwaway identity: nobody can open it
      // through slots, only with the data key sealed on the sandbox row.
      const identity = IDENTITY_PREFIX + randomBytes(32).toString("base64url");
      const plan = await planSealed(new Uint8Array(gz.buffer, gz.byteOffset, gz.length), { identity, fileName: "work.tar.gz", contentType: "application/gzip" });
      const ticket = signTicket(o.ticketSeed, {
        v: 1,
        upload: `sbx-${randomBytes(12).toString("base64url")}`,
        sub: "c0mpute-sandboxes",
        max_bytes: plan.totalBytes,
        max_objects: plan.objects.length,
        exp: Math.floor(now() / 1000) + 3600,
      });
      const auth = { authorization: `Bearer ${ticket}` };
      for (const p of plan.objects) {
        const url = `${ingest}/storage/v1/sealed/${p.siteId}`;
        const record = await streamObject(p, async (piece, offset) => {
          const r = await f(`${url}?offset=${offset}`, { method: "PUT", headers: { ...auth, "content-type": "application/octet-stream" }, body: piece as BodyInit, signal: AbortSignal.timeout(120_000) });
          if (!r.ok) throw new Error(`storage gateway refused a piece (${r.status}): ${(await r.text().catch(() => "")).slice(0, 200)}`);
        });
        const fin = await f(`${url}/finish`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ record }), signal: AbortSignal.timeout(120_000) });
        if (!fin.ok) throw new Error(`storage gateway did not publish the snapshot (${fin.status}): ${(await fin.text().catch(() => "")).slice(0, 200)}`);
      }
      const key: NetworkKey = { v: 1, k: plan.key, del: plan.objects.map((p) => ({ site_id: p.siteId, name: p.name, seed: hex((p as typeof p & { seed: Uint8Array }).seed) })) };
      return { ref: plan.ref, key: sealFor(o.master, sandboxId, key), bytes: gz.length };
    },
    async get(sandboxId, ref, sealedKey) {
      const siteId = ref.replace(/^c0p1:/, "");
      const { k } = openFor<NetworkKey>(o.master, sandboxId, sealedKey);
      const root = await openSealed(await fetchObject(siteId), k, siteId);
      const parts = Array.isArray(root.meta.parts) ? (root.meta.parts as { site_id: string; key: string }[]) : [];
      if (!parts.length) return Buffer.from(root.content);
      const out: Buffer[] = [];
      for (const p of parts) out.push(Buffer.from((await openSealed(await fetchObject(p.site_id), p.key, p.site_id)).content));
      return Buffer.concat(out);
    },
    async remove(sandboxId, _ref, sealedKey) {
      const { del } = openFor<NetworkKey>(o.master, sandboxId, sealedKey);
      const records = del.map((d) => tombstoneRecord(d) as unknown as TombstoneRecord);
      await deleteAtGateway(ingest, records, f);
    },
  };
}

/**
 * The store a sandbox uses: new snapshots go to `primary` (falling back to
 * `fallback` when it fails); reads and deletes go by the reference's prefix.
 */
export function routedSnapshotStore(stores: { db: SnapshotStore; network?: SnapshotStore | null }, log: (msg: string) => void = (m) => console.warn(m)): SnapshotStore & { backend: "c0mpute" | "db" } {
  const pick = (ref: string) => {
    if (ref.startsWith("db:")) return stores.db;
    if (ref.startsWith("c0p1:") && stores.network) return stores.network;
    throw new Error(`no store for snapshot reference ${ref.slice(0, 12)}`);
  };
  return {
    backend: stores.network ? "c0mpute" : "db",
    async put(sandboxId, gz) {
      if (stores.network) {
        try {
          return await stores.network.put(sandboxId, gz);
        } catch (e) {
          log(`sandbox ${sandboxId}: c0mpute storage refused the snapshot, keeping it in the database: ${(e as Error).message}`);
        }
      }
      return stores.db.put(sandboxId, gz);
    },
    get: (sandboxId, ref, key) => pick(ref).get(sandboxId, ref, key),
    async remove(sandboxId, ref, key) {
      try {
        await pick(ref).remove(sandboxId, ref, key);
      } catch (e) {
        log(`sandbox ${sandboxId}: could not drop old snapshot ${ref}: ${(e as Error).message}`);
      }
    },
  };
}
