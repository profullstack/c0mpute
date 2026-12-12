# 4. Install

## What you need

- **OS:** Linux (x86_64 or arm64) or macOS (Intel or Apple Silicon). Windows works inside WSL2.
- **CPU:** any. **GPU:** NVIDIA, AMD and Apple GPUs are detected and advertised. A GPU node gets a model sized to its card: 8 GiB of VRAM or more gets the house 9B model, 6 GiB gets a 4B, smaller cards a 1.5B. CPU-only nodes get a small llama.cpp model sized to RAM (the 4B on 8 GiB and up).
- **Network:** outbound internet. No account, no port forwarding.
- **Disk:** room for models and storage. A node shares its whole disk except 20 GiB it always keeps free (`C0MPUTE_STORAGE_MIN_FREE_GB`), and gives copies back when something else eats into that margin. Model downloads keep 20 GB free too. Set a smaller share with `C0MPUTE_DISK_GIB=N` at install or `c0mpute disk share` later (Chapter 5).
- **A user account that is not root.** The worker runs as you.

If you would rather not trust a new project with your main machine, use a VM or a spare box. It earns the same there (Chapter 9 explains why this matters).

## The one-line install

```sh
curl -fsSL https://c0mpute.com/install.sh | sh
```

The installer:

- downloads `c0mpute`, `infernet` and `coinpay` into `~/.c0mpute/bin` and **checks each binary's minisign signature** before installing it (it aborts on a missing or bad signature);
- puts data in `~/.local/share/c0mpute`, or on a bigger volume it links to (`NO_STORAGE_RELOCATE=1` stops that);
- starts the worker **as your user**: a systemd user service with lingering where systemd exists, a background daemon otherwise;
- uses `sudo` only if it is already configured, and only for conveniences (a `/usr/local/bin` symlink and a PATH hook).

Useful flags (pass them after `sh -s --`, for example `curl -fsSL https://c0mpute.com/install.sh | sh -s -- --name mybox`):

| Flag | Effect |
|---|---|
| `--name <handle>` | Your node's public nickname on c0mpute.com/nodes |
| `--contact <email>` | A public contact address shown next to your node |
| `--ref <handle>` | Credit the person who referred you |
| `--enroll <token>` | Link the node to your account headlessly (a token from `c0mpute fleet token create`) |
| `--no-house-models` | Do not pull the network's house models |
| `--uncensored-models` | Also serve the uncensored house models (off unless you opt in) |
| `--system-service` | A root-managed system service instead of a user service (the worker still runs as you) |
| `--no-start` | Install without starting the worker |
| `--minimal` | Only the `c0mpute` binary |
| `--threatcrush` / `--no-threatcrush` | Install (or skip) the ThreatCrush security daemon. With neither flag, the first install asks once; Enter means yes, and it needs sudo |
| `--no-devvm` | Skip the dev VM tooling, installed by default where VMs work |
| `--no-tui`, `--desktop` | Skip the terminal app; add the desktop app |

To check a download by hand:

```sh
minisign -Vm c0mpute-linux-x86_64.tar.gz \
  -P RWQqOew3QbWhAWH36TA5roreh18RgRqgozSwhE3yZtdza7eeLKmbDbJM
```

## The operator script: one command for a whole box

For a machine you are handing to the network, `operator.sh` does the install, the enrollment, the services and the root pieces in one go:

```sh
curl -fsSL https://c0mpute.com/operator.sh | bash -s -- --enroll c0e_...
```

It asks for `sudo` once on Linux (none on a Mac), installs the worker, links it to your account with the token, keeps the machine awake (it masks sleep targets unless you pass `--allow-sleep`) and, where needed, installs the root guard under `/usr/local/libexec/c0mpute-guard/` with a `c0mpute-guard-sync.path` unit that keeps the guard in step with each upgrade.

| Flag | Effect |
|---|---|
| `--services ai,storage,hosting,...` | Which services to set up: `ai`, `storage`, `hosting`, `rent`, `vm`, `apps`, `exec` |
| `--no-rent` | Skip the rental services (and Docker and the guard they need) |
| `--disk-gib N`, `--hosting-gib N` | How much disk to share, and how much of it for hosting |
| `--rate`, `--max-rentals`, `--kinds`, `--desktops` | Rental settings, for house hosts |
| `--allow-sleep` | Leave sleep alone |
| `--authorize-key`, `--tailscale-authkey` | Remote access for your own administration |
| `--yes` | No prompts |

The `vm` service needs `/dev/kvm`, 40 GiB free and 12 GB of RAM.

::: rule
**Rule: community operators, install with `--services ai,storage,hosting`.** Rentals and exec are routed only to Profullstack's own hosts (Chapter 3). The rent, vm and exec services bring a community node no orders, and skipping them skips Docker and the root guard.
:::

Make a single-use token for one box: `c0mpute fleet token create --name mybox --expires 30m --max-uses 1`.

## Other ways in

- **Docker:** `docker run -d --restart unless-stopped -v c0mpute-data:/data -p 8080:8080 -e C0MPUTE_NAME=mybox ghcr.io/profullstack/c0mpute-worker:latest`
- **Home-server app stores:** Umbrel, CasaOS and Unraid list c0mpute as an app.

## First five minutes

```sh
c0mpute worker status     # is it running, which roles, which models, why not others
c0mpute bench             # measure this machine; the worker advertises the score
c0mpute name mybox        # public nickname on c0mpute.com/nodes (DNS-style names like gpu.home.example.com work too)
c0mpute contact you@example.com   # optional, public
c0mpute doctor            # full-stack health check
```

Run `c0mpute bench` once. The score appears on the node board and feeds into how buyers rank your bids.

Then find your node on **c0mpute.com/nodes**. If it is there and online, you are on the network.

::: tip
**Invite people.** `c0mpute referral link` gives you a link (`c0mpute.com/r/<handle>`) and install commands that carry your code. Two kinds of referral pay. A **node referral** pays you 5% of the house fee on paid jobs the referred node serves, fixed when that node registers. A **spend referral** pays 50% of the house fee (2.5% of what they spend) on what people you referred spend, with a 30-day first-touch cookie. Both come out of the house's 5%, never the other operator's 95%.
:::

## Running it as a service

The installer already sets up a systemd user unit. If you installed another way:

```sh
c0mpute worker install                # writes the user unit (--system for a root-managed one)
systemctl --user enable --now c0mpute-worker
loginctl enable-linger "$USER"        # survive logout and reboot
journalctl --user -u c0mpute-worker -f
```

Without systemd: `c0mpute worker start -d` runs a background daemon (`worker status`, `worker stop`), and `c0mpute worker start -a` starts it and streams the log until you press Ctrl-D.

## Removing it

```sh
systemctl --user disable --now c0mpute-worker   # or: c0mpute worker stop
rm -rf ~/.c0mpute ~/.local/share/c0mpute ~/.config/systemd/user/c0mpute-worker.service
loginctl disable-linger "$USER"                 # if nothing else of yours needs it
infernet uninstall
```
