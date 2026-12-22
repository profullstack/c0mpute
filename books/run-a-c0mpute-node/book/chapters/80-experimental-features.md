# Experimental features {.unnumbered}

Everything in this chapter is off unless you turn it on, has run on few machines, and may change between releases. Try it on a node you can afford to set up again, and tell us what breaks.

## The slab chunk store

Needs c0mpute v0.3.207 or later.

By default a node keeps each stored chunk as its own file under `shards/` in its storage folder. That is simple and it works, but a node holding a lot ends up with millions of small files, nothing is synced to disk before a write is acknowledged, and stored bytes are only checked when somebody reads them.

The slab store is a second way to keep the same chunks. It packs them into a few large files with an index:

- **Still a guest on your machine.** It is one ordinary folder, `slab/`, next to `shards/`. No formatting, no partition, no mount, no root, no kernel module. Delete the folder and it is gone.
- **Far fewer files.** Chunks sit in slots inside slab files of about 64 MiB. Anything over 4 MiB is kept as a file of its own.
- **Synced writes.** A chunk's bytes are written and synced, then one record is added to an index journal and synced. The chunk counts as stored only once that record is down, so a power cut cannot leave a half-written chunk that looks whole.
- **Cleans up after a crash.** On start it cuts off a torn last record, drops records whose bytes never reached the disk, and removes leftover files.
- **Gives space back.** Slab files are never reserved ahead of time. When chunks are deleted, a file is cut back or removed.

Turn it on by setting one variable for the worker and restarting it:

```sh
C0MPUTE_STORAGE_ENGINE=slab        # use the slab store for new chunks
C0MPUTE_SLAB_CAP_GB=200            # optional: never let slab/ grow past this
C0MPUTE_SLAB_SYNC=0                # optional: skip the syncs (faster, less safe)
```

What to expect:

- **Nothing is moved.** Chunks already under `shards/` stay there and are still served. Only new chunks go into `slab/`.
- **It sticks.** Once a storage folder has a `slab/` index, the node keeps using it even with the variable unset. To go back, stop the worker and delete `slab/`; the chunks that were in it are fetched again from other holders, like any lost copy.
- **Your disk share still rules.** The 20 GiB kept free and `c0mpute disk share` apply exactly as before.
- **Memory.** The index is held in memory: about 100 MB for every TiB of 1 MiB chunks.
- **Slower on spinning disks.** Two syncs per chunk cost little on an SSD and a lot on a hard disk. `C0MPUTE_SLAB_SYNC=0` trades that back: after a power cut the newest chunks may be lost, never older ones.

Not there yet: a config-file setting, a scheduled integrity check, and repacking of half-empty slab files. The design is DIP-0059 in the c0mpute repository (`dips/0059-slab-chunk-store.md`).
