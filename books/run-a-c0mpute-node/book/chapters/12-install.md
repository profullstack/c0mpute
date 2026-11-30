# 4. Install

## What you need

- **OS:** Linux (x86_64 or arm64) or macOS (Intel or Apple Silicon). Windows works inside WSL2.
- **CPU:** any. **GPU:** NVIDIA, AMD and Apple GPUs are detected and advertised. A GPU node gets a model sized to its card: 8 GiB of VRAM or more gets the house 9B model, 6 GiB gets a 4B, smaller cards a 1.5B. CPU-only nodes get a small llama.cpp model sized to RAM (the 4B on 8 GiB and up).
- **Network:** outbound internet. No account, no port forwarding.
- **Disk:** room for models and storage. Models are kept so that at least 10% of the disk stays free.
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

To check a download by hand:

```sh
minisign -Vm c0mpute-linux-x86_64.tar.gz \
  -P RWQqOew3QbWhAWH36TA5roreh18RgRqgozSwhE3yZtdza7eeLKmbDbJM
```

## First five minutes

```sh
c0mpute worker status     # is it running, which roles, which models, why not others
c0mpute bench             # measure this machine; the worker advertises the score
c0mpute name mybox        # public nickname on c0mpute.com/nodes
c0mpute contact you@example.com   # optional, public
c0mpute doctor            # full-stack health check
```

Run `c0mpute bench` once. The score appears on the node board and feeds into how buyers rank your bids.

Then find your node on **c0mpute.com/nodes**. If it is there and online, you are on the network.

::: tip
**Invite people.** `c0mpute referral link` gives you a link (`c0mpute.com/r/<handle>`) and install commands that carry your code. When a node you referred serves paid jobs, you get a share of the house fee on those jobs. It comes out of the house's 5%, never the other operator's 95%.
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
