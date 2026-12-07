# Storage on every node, listed on OpenDisk

Every node is a disk provider by default: `storage` and `hosting` are on even when
`roles` in config.toml (or `--roles`) lists other roles, until the operator turns them
off (below). A node with the gateway role serves two things on `0.0.0.0:7777`:

| Path | What |
|---|---|
| `/storage/v1/objects/{hash}`, `/shards/{hash}`, `/manifests/{hash}`, `/status` | The CIP-002 storage API. Reads are open: a blake3 hash is the capability, and private-tier objects are ciphertext. Writes need an `x-coinpay-auth` envelope signed by the node's own ed25519 key or a key in `storage.trusted_writers`, so a stranger cannot fill the disk. |
| `/.well-known/opendisk.json` | The node's [OpenDisk 0.1](https://d1sks.pwa.pit.world/docs) descriptor: `key` (`ed25519:` + the node's identity key), live `capacity.free_gib` / `total_gib`, `price.per_gib_month`, and a `c0mpute` block with the peer id and storage API URL. |

A node with the `hosting` role also says so: `accepts.hosting: true`, `c0mpute.roles`, and
`c0mpute.hosting { price_per_gib_month, max_gib }`. d1sks lists those at `?hosting=1`, and
`c0mpute hosting publish --disks auto` picks paid hosts from them (see [hosting](hosting.md)).

## Listing on d1sks

A node lists itself; nothing central does it for the node. Every storage node, NAT'd or
not, pushes a **signed listing** to the OpenDisk marketplace (`storage.d1sks_url`,
default `https://d1sks.pwa.pit.world`) 20 seconds after start and then every 5 minutes:

```
POST /api/v1/disks/announce
{ "payload": "<JSON text>", "signature": "<hex ed25519 signature over the text>" }
```

The payload is `{ type: "c0mpute.disk.announce/1", marketplace, peer_id, key, ts,
expires_in, origin, descriptor }`. It is signed with the node's libp2p identity, so d1sks
checks that `key` is the key inside `peer_id` and that the signature holds; no origin
fetch is needed. `marketplace` (the d1sks host) and `ts` stop replays. The descriptor is the
same OpenDisk document the gateway serves, plus `c0mpute.addrs` (up to 8 multiaddrs, public
first) and `c0mpute.reachable`:

| `reachable` | Meaning |
|---|---|
| `https` | the gateway announces a public https origin (`gateway.announce`); d1sks shows its URL |
| `direct` | a public IP multiaddr; dialable over libp2p |
| `c0mpute` | behind NAT; reached through c0mpute over connections the node opens. Still a full holder: storage and hosting move over libp2p |

A listing expires 20 minutes after the last heartbeat, so a node that goes quiet drops off
by itself. `c0mpute hosting publish --disks auto` ranks disks seen live on the hosting
gossip first, then fresh publicly reachable ones, then fresh NAT'd ones, then stale ones
(price, standing and free space break ties); `c0mpute hosting disks --live` shows the same.

Origin-based listings still work for any OpenDisk server: `POST /api/v1/disks {"url": ...}`
and d1sks fetches `/.well-known/opendisk.json` hourly.

```toml
# ~/.config/c0mpute/config.toml
[gateway]
bind     = "0.0.0.0:7777"
announce = "https://disk.example.net"   # optional: TLS in front of :7777

[storage]
enabled                 = true             # false: not a disk provider at all
list_on_d1sks           = true             # false: store for the network, stay off d1sks
country                 = "DE"             # optional, shown and filterable on d1sks
cap_bytes               = 500_000_000_000  # offer 500 GB; unset: the node sets its own, see below
price_usd_per_gib_month = 0.004            # the default
trusted_writers         = []               # extra ed25519 keys (64 hex) allowed to write
opendisk                = true             # false: no descriptor, no listing

[hosting]
enabled = true                             # false: hold no sites for the network
```

**The cap.** `cap_bytes` is the most the node keeps under `shards/` before its storage
API refuses new objects (`507`). The site copies of the hosting role are in the same
directory and count toward it; their own limit is `[hosting] max_bytes`
([hosting.md](hosting.md#what-a-node-holds-and-how-it-gives-it-back)).

With no `cap_bytes` the node used to take objects until the disk was at the 20 GiB write
floor. In releases after 0.3.176 it sets a cap itself each time the worker starts:

```
reserve = a fifth of the disk, at least 20 GiB, at most 200 GiB
cap     = what is under shards/ now + (free space - reserve) / 4, at most 100 GiB more
```

and never less than `[hosting] max_bytes` when you set one (you said the node may hold
that much for the network, and the directory is shared). So however often it restarts,
what a node accepts on its own never takes the disk under the reserve. The worker logs
the number at start, writes it to `storage-cap.json` in the data folder, and the d1sks
listing offers what is left of it instead of the whole disk. A fresh install also gets
both limits written into a new `config.toml` by `install.sh` (half of the free space
above the reserve, at most 100 GiB, for storage, and half of that for hosting); a config
file that already exists is never edited.

`c0mpute storage status` says where things stand, and says so plainly when the node is
over the cap:

```
used      117.3 GiB of 2.0 GiB ([storage] cap_bytes)
          OVER the cap by 115.3 GiB: the storage API takes no new objects
          (stored objects are never deleted to get under it; site copies and leftovers are, see below)
disk      11.0 GiB free of 460.4 GiB
hosting   holds 2.1 GiB of a 2.0 GiB budget ([hosting] max_bytes); reported 30 s ago
          OVER the budget by 100.0 MiB: taking no new copies and giving copies back
          ...
sweep     last ran 2 h ago: deleted 128344 chunks (115.0 GiB) of sites not held here
```

Lowering `cap_bytes` deletes nothing: objects stored here belong to their owners. What
shrinks a node is `[hosting] max_bytes` or `c0mpute hosting release` (site copies are
given back) and the sweep (leftovers of sites it does not hold).

| Opt-out | Config | CLI | Environment |
|---|---|---|---|
| no storage, not listed | `[storage] enabled = false` | `worker start --no-storage` | `C0MPUTE_STORAGE=0` |
| no hosting | `[hosting] enabled = false` | `worker start --no-hosting` | `C0MPUTE_HOSTING=0` |
| store, but stay off d1sks | `[storage] list_on_d1sks = false` | | `C0MPUTE_D1SKS=0` |

Private mode never lists and never adds roles the node did not ask for.

## On the node board

The capability ad carries `storage: { free_bytes, total_bytes, per_gib_month }`, and
`c0mpute.com/api/nodes` shows it per node (numbers only, re-validated by the aggregator).
