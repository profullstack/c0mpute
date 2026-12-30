# Set up a node as an operator, in one command

`bin/c0mpute-node-operator.sh` (served at <https://c0mpute.com/operator.sh>) turns a Linux machine or a Mac
into a c0mpute node. On Linux the node stores, hosts sites and rents out desktops: the script asks for the
sudo password once, at the start, and then runs to the end without another question. On a Mac the node
stores and hosts sites, and nothing needs root, so it asks for no password ([On a Mac](#on-a-mac)).

On a machine where you are signed in to c0mpute, make a one-time enrollment token:

```sh
c0mpute fleet token create --name work-laptop --expires 30m --max-uses 1
```

On the new machine, as the user the node should run as:

```sh
curl -fsSL https://c0mpute.com/operator.sh | bash -s -- --enroll c0e_...
```

## Preview inference maintenance

Before updating a rack, check which models depend on it. Run
`c0mpute fleet plan --tag rack-a` or use the Fleet tab's **preview maintenance**
button. The [maintenance guide](fleet-maintenance.md) covers how to read the
batches and run the check locally with an older CLI.

## It turns on everything the machine can do

With no flags it offers all of this, and each part only runs where the hardware fits:

| service | what it is | needs |
|---|---|---|
| `ai` | the network's standard jobs: chat inference, speech, images, music, embeddings, crawl and the rest | nothing; a job type installs itself only when the RAM, disk or GPU is there |
| `storage` | keep other people's encrypted data | disk |
| `hosting` | keep and serve copies of sites | disk |
| `rent` | rent out desktops (a container each) | Linux, Docker (installed for you) |
| `vm` | rent out VM desktops too: GNOME, KDE or Xfce, with root for the renter ([DIP 0049](../dips/0049-desktop-vm.md), node 0.3.170 and later) | Linux, `/dev/kvm`, 40 GiB free, 12 GB of RAM |
| `apps` | run app backends for the network in containers | Linux, Docker |
| `exec` | run sandboxed commands for the network in containers | Linux, Docker |
| `radio` | a [nixamp](https://nixamp.com) server to broadcast your music from ([below](#nixamp-on-your-node)) | ffmpeg (installed for you); port 4321 reachable from outside |

Run in a terminal, it lists what the machine supports and asks `Turn on all of these? [Y/n]`; answering `n`
asks about each one. `--yes` skips the question. `--services storage,hosting` names them yourself, and a
service the machine cannot do is refused before anything is installed. A Mac does `ai`, `storage`,
`hosting` and `radio` (there it installs the player, with no service).

### nixamp on your node

Every node gets nixamp installed, set to start once you sign in, and not before: until then nothing runs and
nothing listens.

```sh
nixamp login --device      # approve it in a browser you are signed in to; the server then starts by itself
```

It gets a name and an https certificate from nixamp.com, comes back after a reboot, is listed on nixamp.com, and is
a server you can send music to from bittorrented.com (Broadcast with Nixamp). Listeners connect to port 4321, so a
node behind a home router needs that port forwarded. It runs at low priority with at most 2 GB of memory.

Leave it out with `--services`, turn it off with `systemctl --user disable --now nixamp nixamp-signin.path`, or
keep it off the public list with `NIXAMP_NODE_PUBLISH=0 c0mpute plugin install nixamp`. A nixamp you already run on
the machine is left as it is.

The standard jobs come from the node's own default list, read from the installed binary, so a new machine
gets every job type the release knows. (Before 2026-12-04 this script wrote `roles = ["storage", "hosting",
"rent"]` on a machine with no roles set, which switched the standard jobs off.)

**It always leaves 20 GiB of the disk free.** Storage and hosting are capped at the size above, the node
refuses any write that would leave less than 20 GiB free (a tenth of the disk on a small one), and from node
0.3.174 it also gives copies back when something else fills the disk: the ones other nodes hold too, never
the last copy of anything. `C0MPUTE_STORAGE_MIN_FREE_GB` changes the number.

**To make a node hold less later**, lower `[hosting] max_bytes` in the config and restart the worker, or
run `c0mpute hosting release --keep-gib N` (no restart; `--cancel` takes it back). In releases after 0.3.176 a node
over its budget gives copies back down to it, only copies two other nodes prove they hold, and sweeps the
leftovers of sites it does not hold every 6 hours. `c0mpute storage status` shows what is held against both
limits and what the node is doing about it. A plain `install.sh` (without this script) now writes limits
into a new config too, and a node with no `[storage] cap_bytes` sets its own from the disk.
See [hosting.md](hosting.md#what-a-node-holds-and-how-it-gives-it-back).

**It also turns sleep off** (`systemctl mask sleep.target suspend.target hibernate.target
hybrid-sleep.target`), so closing a laptop's lid or leaving it idle does not take the node offline and end
its rentals. `--allow-sleep` leaves suspend alone; the line it prints says how to undo it.

Useful flags (all optional; `--help` lists every one):

| flag | what it does |
|---|---|
| `--name work.losgatos.example.com` | the node's name |
| `--rate 0.06` | your price for a desktop per hour (default: the site's rate) |
| `--max-rentals 4` | rentals at once (default: by RAM, 1 to 4) |
| `--disk-gib 500` | the most disk the network may use on this machine, everything together (default: all of it but 20 GiB; see [How much disk you share](#how-much-disk-you-share)) |
| `--hosting-gib 100` | cap site hosting, and storage, at this each (default: no cap of their own) |
| `--kinds desktop,shell` | what to rent out. `shell` and `w3bs` work behind a home router: renters reach them over the c0mpute network (`c0mpute rent ssh`, nodes released after 0.3.176, see [DIP 0038](../dips/0038-rent-shell-desktop.md#shell-access-over-the-c0mpute-network)); with a public address and ports 28000-28199 open they are also reachable at it |
| `--desktops xfce,kde,gnome` | also rent out VM desktops ([DIP 0049](../dips/0049-desktop-vm.md)): the renter picks one and gets a VM of their own with sudo. Needs `/dev/kvm` and 1 to 3 GiB of disk per image |
| `--services ai,storage,hosting` | exactly these, in place of everything supported |
| `--yes` | do not ask |
| `--allow-sleep` | leave suspend alone |
| `--no-rent` | nothing in containers: no rentals, apps or exec, no Docker, no guard |
| `--tailscale-authkey tskey-...` | join your tailnet |
| `--w3bs-token fj_...` | join your fleet on w3bs.org/fleet |
| `--authorize-key "ssh-ed25519 ..."` | let that key SSH in as you, and turn the SSH server on (`--no-ssh` to leave it; `--ssh` to turn it on with no key) |

## What it sets up

1. Docker if it is missing, and your user in the `docker` group.
2. c0mpute itself (`install.sh`), linked to your account with the token.
3. Roles `storage`, `hosting` and `rent` in `config.toml` (a backup is written beside it).
4. The root egress guard (`c0mpute-apps-guard` service and timer), which keeps rented boxes off your LAN,
   off the machine itself and off cloud metadata addresses. Its binary is a root-owned copy in
   `/usr/local/libexec/c0mpute-guard/`.
5. `c0mpute-guard-sync.path`, which copies a new c0mpute binary into that directory when c0mpute upgrades
   itself. The worker trusts only a guard of its own version, so without this, rentals stop quietly after
   every upgrade. Your user is already root-equivalent on the machine (docker group, sudo), so this gives
   it no new power; `--no-guard-sync` leaves it out.
   Where AppArmor restricts user namespaces (Ubuntu 24.04 and newer), it also writes
   `/etc/apparmor.d/c0mpute-chromium`, which lets the Playwright Chromium in your home directory start its
   sandbox: without it the browser aborts at start and the node takes no page screenshots
   ([node safety](node-safety.md#web-page-screenshots)).
6. The worker as a service that survives reboots, restarted so it starts renting.
7. Checks: linked, guard trusted, worker hosting. It exits non-zero and names the line if one fails.

It is safe to run again: every step checks what is already there.

## How much disk you share

By default a node shares its whole disk except 20 GiB, which it always keeps free, so every node
offers what it has with nothing to size. The node re-reads the disk at every start and before taking
each copy, and gives copies back when something else on the machine eats into the 20 GiB.

To share less, set one number for everything the network keeps here: storage shards, copies of
hosted sites (they sit with the shards) and seeded torrents, all together. Set it at setup with
`--disk-gib` (or `C0MPUTE_DISK_GIB=N` for `install.sh`), or any time after:

```sh
c0mpute disk                 # the share, where it comes from, what is held, the disk
c0mpute disk share 500GiB    # share at most 500 GiB (also 2TiB, 750G)
c0mpute disk share auto      # back to the default: everything but 20 GiB
```

It is `[disk] share_bytes` in `config.toml`. From c0mpute.com/dashboard/nodes, select nodes and press
**disk share** to set it on many at once (`c0mpute fleet` and the fleet MCP `disk` action do the same);
the newest choice wins, from either side.

The worker reads it when it starts, so restart it after a change (a fleet change restarts the node by
itself once its running jobs finish). Inside the share, seeding (when on) gets its own cap but at most a
quarter, and the rest is for storage and hosted sites; a smaller `[storage] cap_bytes`, `[hosting]
max_bytes` or `[seeding] max_bytes` you set still wins, and the node always keeps its free-disk reserve,
whatever the share. A node holding more than a new, smaller share gives copies back, never leaving the
network with fewer than two.

## A large attached volume is used by itself

Needs c0mpute v0.3.196 or later.

Servers often have a small system disk and a big data volume (`/mnt/vdb`, `/data`, a second NVMe).
A node finds it and keeps storage shards, hosted sites and seeded torrents there instead of under
`$HOME`, with nothing to configure:

- A volume counts when it is a real local filesystem (ext4, xfs, btrfs, zfs, apfs, ...) of at least
  100 GiB, on another device than the data dir, not removable, and not a system mount (`/`, `/boot`,
  `/home`, `/snap`, Docker's directories).
- When a worker starts and holds nothing yet, it takes the volume with the most free space, if that is
  more than the data dir's own disk has, makes `<mount>/c0mpute` and records the choice in
  `<data dir>/storage-volume.json`. The choice stays put after that, whatever the free space does.
- Mount points usually belong to root. The operator script makes `<mount>/c0mpute` for your user with
  its one sudo; by hand it is `sudo install -d -o "$USER" -m 0750 /mnt/vdb/c0mpute`. A worker that
  cannot write there says so in its log and stays on the data dir.
- A node that already holds data is never moved by itself. `c0mpute disk volume` shows the volumes
  found and the exact commands to move.
- If the chosen volume is not mounted at start, the node stores on the data dir until it is back
  (it never writes into the empty mount point, which is the system disk).

```sh
c0mpute disk volume               # volumes found, the root in use, what the next start does
c0mpute disk volume use /mnt/vdb  # store there (or `auto`: the roomiest one)
c0mpute disk volume use off       # stay on the data dir
```

A `[storage] root` you set to any other path is used as written and turns this off, as do
`[storage] auto_volume = false` and `C0MPUTE_VOLUMES=0`. App containers are not covered: their images
and volumes live where Docker keeps its data (`data-root` in `/etc/docker/daemon.json`).

## On a Mac

The same command. What differs:

- **SSH.** `--authorize-key "ssh-ed25519 ..."` adds the key and turns Remote Login (the SSH server) on, so the
  key can be used; that is the one thing on a Mac that asks for your sudo password. `--ssh` turns it on
  without a key and `--no-ssh` leaves it alone. On Linux the same flags install and start the SSH server.
- **No sudo otherwise.** c0mpute installs under your home folder and the worker runs as a launchd agent in your
  login session (`~/Library/LaunchAgents/com.c0mpute.worker.plist`, log in
  `~/Library/Logs/c0mpute-worker.log`). It runs under `caffeinate -s`, so the Mac does not go to sleep
  while it serves on power. It starts when you log in: turn on automatic login if the Mac should come
  back by itself after a restart. Run the script at the Mac itself or in a session where you are logged
  in at its screen; launchd will not load an agent for a user who is only connected over SSH.
- **Storage and hosting by default.** Linux desktops, shells and browsers are containers behind a Linux
  firewall guard, so a Mac cannot offer them, and `--kinds desktop` is refused there.
- **`--kinds mac`** makes it a dedicated rent-a-mac host instead ([DIP 0044](../dips/0044-rent-mac.md)):
  the script runs `c0mpute rent host enable mac`, which installs the VM tool and sets the node to the
  rent role alone, because Apple's license gives the lessee sole use of the Mac. `[rent.mac] shared = true` keeps the
  other roles running next to a rental; that is the operator's own decision under that license. Apple silicon only. The
  check at the end prints `c0mpute rent host status`; a Mac is leased only once that says ready and once
  c0mpute.com has opened rent-a-mac.
- **python3** is needed for the config. A Mac without Apple's command line tools has only a stub that
  opens an install dialog, so the script stops and says to run `xcode-select --install` first.
- `--tailscale-authkey` uses a Tailscale that is already installed (it is an app on a Mac).

Config and data live in `~/Library/Application Support/com.c0mpute.c0mpute/`.

## Tests

`apps/web/src/lib/operator-sh.test.ts` runs the whole script on a made-up Linux machine and a made-up Mac:
every system command is a stub that records what it was asked to do. It covers a first run, a second run
(nothing doubled), `--no-rent`, the Mac default, `--kinds mac`, the refused kinds and `--help`. It cannot
prove a real machine: the first run on each new kind of machine is still worth reading line by line.

## Which nodes may rent

c0mpute.com gives Linux rentals only to its own nodes: the ones in `C0MPUTE_RENT_HOSTS`, and any node
linked to one of the site's own (admin) accounts. So a machine set up with a token from such an account
starts taking desktop orders within about five minutes, with nothing to change on the site.

## What you are agreeing to

A rented desktop is a container on your machine. The guard blocks it from your LAN and from the host, but
its internet traffic leaves from that machine's connection. Do not run this where that is not acceptable.

## Experimental features

Off unless you turn them on, run on few machines so far, and may change between releases.

### The slab chunk store

Needs c0mpute v0.3.207 or later.

By default a node keeps each stored chunk as its own file under `shards/` in its storage root. The slab
store keeps new chunks in a few large files with an index instead, under `slab/` beside it. It is still one
ordinary folder: no formatting, no partition, no mount, no root. Delete the folder and it is gone.

```sh
C0MPUTE_STORAGE_ENGINE=slab        # use the slab store for new chunks
C0MPUTE_SLAB_CAP_GB=200            # optional: never let slab/ grow past this
C0MPUTE_SLAB_SYNC=0                # optional: skip the syncs (faster, less safe)
```

Set the variable for the worker and restart it.

- Every write is synced before it counts, and a start after a crash cuts off a torn index record, drops
  records whose bytes never reached the disk and removes leftover files.
- Chunks already under `shards/` stay there and are still served; nothing is moved.
- Once a storage root has a `slab/` index the node keeps using it, with or without the variable. To go
  back, stop the worker and delete `slab/`: what was in it is fetched again like any lost copy.
- The free-disk reserve and `c0mpute disk share` apply as before.
- The index is in memory, about 100 MB per TiB of 1 MiB chunks. Two syncs per chunk are slow on a
  hard disk; `C0MPUTE_SLAB_SYNC=0` skips them, and a power cut can then lose the newest chunks.

Not there yet: a `config.toml` key, a scheduled scrub, and repacking of sparse slab files. Design:
[DIP-0059](../dips/0059-slab-chunk-store.md).

### Auto Earn

Needs c0mpute v0.3.216 or later.

A broker inside the worker that can sell idle hardware on outside marketplaces (export), rent from them
for c0mpute buyers (import) and resell between them (cross-market), inside daily, weekly and monthly
spending caps. Native c0mpute jobs are never brokered and run the same with it on or off.

It ships off and, once enabled, in shadow mode: every decision is recorded and nothing is sent to a
marketplace. No adapter has been run against a live account, so no route can go live yet.

```sh
c0mpute markets routes                      # 56 routes: 48 blocked, 8 candidates, with reasons
c0mpute markets simulate --hours 840 --daily 25 --weekly 100 --monthly 300
c0mpute markets setup --enable --enable-export --approve 'c0mpute->vast' --resource gpu:0=vast \
  --power-usd-per-kwh 0.31 --idle-watts 60 --load-watts 320 --wear-usd-per-hour 0.01 --bandwidth-usd-per-gb 0
c0mpute worker start --auto-earn
c0mpute markets status
c0mpute markets disable --all --drain       # roll back
```

- The budget is a hard cap checked before any purchase; a daily reset never lifts the weekly or monthly cap.
- The price floor comes from the power, wear and bandwidth costs given at setup, and it never lists below it.
- Approving a route never approves its reverse.

Full guide: [auto-earn.md](auto-earn.md). Per-market capability: [auto-earn-providers.md](auto-earn-providers.md).
Site API: [auto-earn-api.md](auto-earn-api.md). Design: [DIP-0060](../dips/0060-auto-earn.md).
