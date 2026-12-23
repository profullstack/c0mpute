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

## Auto Earn

Needs c0mpute v0.3.216 or later.

Part two of this book is about renting hardware in one place and selling it in another. Auto Earn is the start of c0mpute doing that for you. It is a broker inside the worker that can work in three directions, each with its own switch:

- **Export.** Sell your idle hardware on an outside marketplace.
- **Import.** Rent capacity from an outside marketplace for a c0mpute buyer.
- **Cross-market.** Rent on one outside marketplace and sell on another.

Jobs between c0mpute operators and c0mpute buyers are not brokered. They run as they always have, whether Auto Earn is on or off.

**What it does today: nothing with money.** As shipped it is off, and when you turn it on it runs in shadow mode: it works out what it would list, buy and charge, writes each decision down, and sends nothing to any marketplace. The seven adapters (Vast.ai, Akash, Golem, Livepeer, Storj, Render, Salad) were written from the providers' documentation and none has been run against a real account yet. Treat this section as a preview you can try safely.

See what it would do without touching your node's settings:

```sh
c0mpute markets routes                      # all 56 routes and why each is blocked or a candidate
c0mpute markets simulate --hours 840 --daily 25 --weekly 100 --monthly 300
```

A route is written supplier first, as in `c0mpute->vast`. Of the 56, 48 are blocked, most of them by the marketplace's own terms (no resale, owned hardware only, no spending cap we can enforce), and 8 are candidates. `markets routes` prints the reason for every one.

Turn it on in shadow mode. Give it your real costs, because the price floor is worked out from them:

```sh
c0mpute markets setup --enable --enable-export \
  --approve 'c0mpute->vast' --resource gpu:0=vast \
  --power-usd-per-kwh 0.31 --idle-watts 60 --load-watts 320 \
  --wear-usd-per-hour 0.01 --bandwidth-usd-per-gb 0
c0mpute markets budget set --daily 25 --weekly 100 --monthly 300
c0mpute worker start --auto-earn
c0mpute markets status
```

What to know:

- **The budget is a hard cap.** Daily, weekly and monthly limits are all checked before anything is bought. A daily reset never lifts the weekly or monthly limit, and money held for a purchase stays held if the marketplace stops answering.
- **It will not sell below cost.** The floor comes from your power price, the watts you gave it, wear and bandwidth. It never lists below that floor.
- **Approval is one way.** Approving `c0mpute->vast` does not approve `vast->c0mpute`.
- **It explains itself.** `c0mpute markets explain --resource gpu:0` says why a resource is or is not offered, and `c0mpute markets earnings --period 30d` reports by market.
- **Off is one command.** `c0mpute markets disable --all --drain` ends any commitments and stops it.

Not there yet: a run against a live marketplace account, the worker asking the site for budget approval before a purchase, buyer checkout on the import path, outside offers in c0mpute search, and exchange rates for marketplaces that pay in ETH, GLM or AKT. Until those are done no route can go live. The operator guide is `docs/auto-earn.md` in the c0mpute repository and the design is DIP-0060 (`dips/0060-auto-earn.md`).
