---
dip: 0059
title: "Slab chunk store: packed files, an index and synced writes inside one ordinary directory"
status: Draft
authors:
  - riotcoder
created: 2026-12-21
updated: 2026-12-21
discussion:
implementation: node/crates/c0mpute-store/src/slab.rs (phase 1)
supersedes:
superseded-by:
---

## Summary

A node keeps every byte it stores in one struct, `ChunkStore`: one file per
chunk under `<root>/shards/`, named by its blake3 hash. That already needs no
formatted disk and no partition. What it lacks is everything a storage engine
adds: nothing is ever synced, there is no index (listing walks folders),
nothing re-checks stored bytes, a multi-TiB node holds millions of small
files, and leftover `.tmp` files are never cleaned up.

This DIP adds a second engine behind the same struct, the slab store. It
packs chunks into a few large files with an index and synced writes, and it
stays a guest on the machine: one ordinary directory, no format, no
partition, no mount, no root, no kernel module, no raw device. Deleting
`<root>/slab/` removes it completely.

It is opt-in (`C0MPUTE_STORAGE_ENGINE=slab`). The one-file-per-chunk engine
stays the default, and its chunks stay readable after a switch.

## Where the ideas come from

The structure follows published descriptions of datacentre chunk engines,
DeepSeek's 3FS in particular: slab files per size class, slot bitmaps, an
index that is the single commit point, "write the bytes first, record them
second". It was built clean room: one agent read the 3FS documentation and
paper (no source code) and wrote a brief of ideas in its own words; the
implementation was written from that brief alone. No code, identifiers, file
formats or constants come from 3FS.

What was deliberately left out, because it assumes a trusted low-latency
cluster: chain replication, heartbeat leases, a central manager, direct I/O,
preallocation, and running the disk nearly full. Placement and replication
stay with c0mpute's own signed records and replica maps.

## Design

Layout under `<root>/slab/`:

| Path | What it is |
|---|---|
| `c<class>-<file>.slab` | Slots of one size class, back to back |
| `big/<hash>` | A chunk larger than the biggest class, as its own file |
| `index.log` | Append-only journal of "stored" and "deleted" records |
| `LOCK` | Held by the one process that may write |

- **Size classes.** Quarter steps between powers of two from 1 KiB to 4 MiB
  (49 classes), so a chunk wastes at most a fifth of its slot. The 1 MiB and
  4 MiB pieces c0mpute cuts files into fit exactly.
- **Slab files.** About 64 MiB of slots each. A file grows as slots are used;
  it is never preallocated. When its last slots are freed it is cut back, and
  an empty file is removed, so freed space returns to the owner's disk.
- **Commit point.** A write puts the bytes in a free slot and syncs the file,
  then appends one 64-byte checksummed record to the journal and syncs that.
  The chunk exists once the record does. A crash before the record leaves a
  slot nothing refers to, which is simply free.
- **Deletes.** The "deleted" record is written before the slot can be handed
  out again. Readers hold a shared gate and a delete takes it alone, so a
  read never sees a reused slot.
- **Recovery.** Opening replays the journal. A torn last record is cut off.
  A record whose slab file is too short to hold its bytes is dropped and the
  drop is written down. Files nothing refers to are removed.
- **Journal compaction.** When dead records outnumber live ones the journal
  is rewritten as one record per chunk and renamed into place.
- **Scrub.** `SlabStore::scrub` re-hashes every chunk and drops the ones that
  fail, so they read as missing and the existing repair paths fetch them
  again.
- **Cap.** `C0MPUTE_SLAB_CAP_GB` refuses writes over a size on disk. The
  store-wide free-disk floor in `ChunkStore` applies as before.
- **Two processes.** The first process to open a root writes. Another (the
  CLI beside a running worker) reads the slab as a follower that re-reads the
  journal when it changes, and writes one file per chunk under `shards/`,
  which the worker reads too.

`ChunkStore` keeps its API. With the slab on, new chunks go to the slab and
every read, presence check, stat and delete looks in the slab first and
`shards/` second. Nothing is migrated and switching back loses nothing that
was written as files.

## Costs and limits (phase 1)

- The index is in memory: roughly 100 bytes per chunk, so about 100 MB per
  TiB of 1 MiB chunks.
- Two syncs per write. `C0MPUTE_SLAB_SYNC=0` turns them off; a power cut can
  then lose the last writes, never older data.
- No compaction of sparse slab files yet: space comes back when the tail of a
  file or a whole file is freed.
- A follower process cannot delete from the slab.
- Nothing calls `scrub` on a schedule yet.

## Later phases

1. A `[storage] engine` config key and `c0mpute storage scrub` / `migrate`.
2. A background scrub and a compactor that empties sparse slab files.
3. Group commit, so many writes share one sync.
4. An on-disk index for nodes holding many TiB.
5. Hosting's own JSON side files (catalog, records) on the same journal.
