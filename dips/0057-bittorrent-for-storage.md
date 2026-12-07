---
dip: 0057
title: "BitTorrent for c0mpute storage: shared folders, encrypted copies, three seeds"
status: Draft
authors:
  - riotcoder
created: 2026-12-07
updated: 2026-12-07
discussion:
implementation: node/crates/c0mpute-seeding/src/share.rs (phase 1)
supersedes:
superseded-by:
---

## Summary

c0mpute storage and hosting gain a BitTorrent side, in three phases:

1. **Shared folders (shipped).** `c0mpute seeding share ~/Downloads` seeds a
   folder of the operator's own files, plaintext, in place, one torrent per
   entry, found through public trackers. Opt-in, from the operator's own
   machine.
2. **Encrypted copies, by default.** Objects in c0mpute storage are also
   seeded as torrents of their ciphertext, on three nodes, so anyone holding
   a `c0p1:` reference can fetch the ciphertext from any BitTorrent swarm as
   well as from the network. No node can read what it seeds.
3. **Shared folders on three nodes.** A shared folder's torrents are also
   seeded by three c0mpute nodes, so they stay available while the owner's
   machine is off.

## Motivation

Anthony (2026-12-07): "c0mpute hosting or storage as a user should have an
option to seed files to torlink bittorrent too. it should do it automatically
when enabled", then "you could seed the encrypted data too. do that by
default", "opt-in for sharing a specific directory (ie: ~/Downloads)", and
"just seed on 3 nodes".

BitTorrent is the most widely deployed way to move large files between
strangers, and every desktop has a client. Seeding what c0mpute already
stores reaches those clients without a gateway in between, and lets a
holder's upload be shared across many downloaders.

## Phase 1: shared folders (shipped)

`[seeding] share_dirs = ["/home/me/Downloads"]`, set by `c0mpute seeding
share <dir>` (which also turns seeding on). The worker's seeding loop
rescans every five minutes (`c0mpute_seeding::share::scan`):

- one torrent per top-level entry (a file, or a folder and its contents);
  hidden entries, partial downloads and entries changed in the last two
  minutes are left out; at most 500 per folder; symlinks are not followed;
- torrents are made with librqbit's `create_torrent` (v1, default piece
  size), cached as `<seeding dir>/shared/<info hash>.torrent` with an
  `index.json` keyed by path, total size and newest mtime; a changed entry
  gets a new torrent and the old one is dropped;
- the engine seeds them in place (`Origin::Shared { torrent, folder }`:
  `output_folder` is the entry for a folder, its parent for a file), outside
  `max_bytes`, and removes them **without their files**;
- public trackers (the engine has no DHT): opentrackr (udp and http),
  stealth.si, torrent.eu.org.

A shared entry is added only after a scan found it unchanged since its
torrent was made, so every piece verifies and the engine has nothing to
download over the operator's files.

Verified: CI loopback test (engine seeds a folder and a file, a second
librqbit client downloads both, withdrawal leaves the files), and a live test
(vienna seeding, WebTorrent on another machine downloading via the public
trackers only; sha256 of every file matched).

## Phase 2: encrypted copies seeded by default

For each private object (`c0mpute storage put`, the default), the owner's
node builds a torrent over the **ciphertext** exactly as the network stores
it (`c0mpute storage get --raw` bytes), named by the object hash, and puts
its info hash in the object's manifest. Three holder nodes seed it from
their copies.

Open points:

- Holders keep chunks in a content-addressed store, not files. Either the
  engine gets a storage backend that reads pieces from the chunk store
  (librqbit `storage` trait), or holders materialise a file per seeded
  object (doubles disk; rejected).
- Which three: the first three holders by the existing placement order,
  re-picked when one leaves, like hosting's three copies.
- Default on for storage nodes with seeding on; an object owner can opt out
  per object (`--no-torrent`).
- Ciphertext reveals size and timing only, as the network already does.

## Phase 3: shared folders on three nodes

The owner's node announces each shared torrent (info hash, size, owner key,
signed) and three nodes fetch and seed it, counted against their seeding
`max_bytes`, dropping it when the owner unshares.

**Not to be built until Anthony decides it**, because it conflicts with a
standing rule: c0mpute's own seedboxes share only content with positive
evidence it is legal (2026-10-04, after bittorrented). Phase 1 is the owner
seeding their own files from their own machine, like any BitTorrent client.
Phase 2 is ciphertext no node can read. Phase 3 would have our nodes
redistribute arbitrary plaintext from strangers' folders: it needs at least
owner attestation, a takedown path (DMCA contact, delisting by info hash)
and node opt-in, and possibly counsel.

## Security

- Shared folders publish plaintext to anyone with the magnet link; the CLI
  says so on `share`. Private mode never seeds.
- The engine never deletes or writes a shared file (removal keeps files;
  entries are re-scanned before being added).
- Status with paths and magnet links is shown only to the node's own machine
  (the gateway's seeding route already hides details from remote callers).
