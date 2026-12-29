# Running a node: what it can touch

A c0mpute node runs work for strangers on your machine. That deserves a plain
answer to "what am I trusting?", so here it is. If anything below is wrong,
open an issue; this page is meant to be checkable against the code.

## What the installer does

`curl -fsSL https://c0mpute.com/install.sh | sh` (source: [`scripts/install.sh`](../scripts/install.sh)):

- Downloads the `c0mpute`, `infernet` and `coinpay` release binaries and
  **verifies each one's minisign signature** against the public key in
  [`minisign.pub`](../minisign.pub) before installing it. A missing or bad signature aborts the
  install. Without minisign installed, it downloads a pinned minisign build (checked by sha256)
  to do the check; on Intel Macs, which upstream does not build for, it asks you to
  `brew install minisign` first.
- Installs everything under your home directory: binaries in `~/.c0mpute/bin`,
  data in `~/.local/share/c0mpute` (or a bigger volume it symlinks, unless
  `NO_STORAGE_RELOCATE=1`).
- Starts the worker as **your user, not root**: a systemd *user* service
  (`~/.config/systemd/user/c0mpute-worker.service`), with systemd lingering so
  it starts at boot. Without systemd it runs as a background daemon.
- Uses `sudo` only if it is already configured, and only for conveniences:
  a `/usr/local/bin` symlink and a `/etc/profile.d` PATH hook, plus the
  system service if you ask for one with `--system-service`. It never runs the
  worker as root. Skip all of it by running the installer without sudo.

## What the worker runs

- Jobs are the workload types your node advertises (`c0mpute worker status`
  lists them): inference through Infernet, FFmpeg transcodes, storage shards,
  LoRA training, speech, music and image generation. They are run by the
  installed, signed binaries; a buyer sends data and parameters, not code to execute.
  Container workloads (video, game servers) start only pinned, well-known images, and only
  when Docker or Podman already works on the box.
- Jobs run as child processes of the worker with CPU-thread and GPU limits.
  **This is not a sandbox** (Blender renders are the exception, below). A job
  runs with your user's permissions, so a bug in a workload runtime could read
  files your user can read. If that is not acceptable for your main machine,
  run the node in a VM, a container or on a spare box. It earns the same there.
- The node keeps itself up to date (`C0MPUTE_NO_AUTO_UPDATE=1` turns that
  off). From v0.2.91 on, updates are verified against the same minisign key before
  the binary is swapped; a node on an older version checks only the sha256 until it
  is on v0.2.91 or later.
- `c0mpute plugin install` still runs the plugin's own install script without a
  signature check. Only install plugins you trust.

## Blender renders

`render` is a default role on any machine with `blender` installed. A buyer
sends a `.blend` scene, and a scene is more than pixels: it names files by
path (textures, movie clips, fonts, linked libraries, caches) and can ask
Blender to write files. The node does two things about that
(source: [`render.rs`](../node/crates/c0mpute-core/src/render.rs)).

**Scene sanitisation, always, on every OS.** Blender starts with
`--disable-autoexec`, so no Python in the scene runs. After the file loads and
before the render, the node runs its own fixed script (`SANITIZE_EXPR`; nothing
from the job is written into it) that:

- empties every file path that is absolute or leaves the job directory: images,
  movie clips, sounds, fonts, volumes, Alembic/USD cache files, sequencer
  strips and their proxies, point caches, shader nodes that read a file;
- deletes everything that came from a linked library outside the job directory;
- removes compositor File Output nodes, turns Open Shading Language off (a
  compiled shader can open any image by name), and points fluid caches and
  every scene's output at the job directory;
- turns off the render stamps that would write this machine's hostname or the
  scene's path on your disk into the image.

Data **packed** into the `.blend` is untouched, and an honest scene renders the
same pixels as before. A scene that needed a file it did not pack renders with
Blender's pink "missing" texture (or the built-in font, or without that strip):
buyers must pack their assets. If the script cannot finish, the frame is not
rendered at all.

**A sandbox, on Linux, where bubblewrap works.** At start the node tries to run
Blender inside [bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`)
and, if that works, renders that way: no network, its own process and hostname
namespaces, a read-only view of the system directories and of Blender's own
install directory, an empty private `/tmp` and home directory, and the job
directory as the only thing it can write. GPU device nodes (`/dev/dri`,
`/dev/nvidia*`) and driver libraries stay visible so GPU renders keep working;
a GPU job the sandbox cannot serve (the probe checks) runs outside it.
`c0mpute` logs which one it is at start. Install it with
`sudo apt install bubblewrap`.

| | sanitisation only | with bubblewrap |
|---|---|---|
| Read a file the scene names by path into a frame | blocked by the script, for every kind of path listed above | blocked twice (the file is not there) |
| Write outside the job directory when rendering | blocked by the script, for the ways listed above (output path, File Output nodes, fluid caches) | not possible |
| What Blender does while **opening** the file, before the script runs: open a linked library by path (its data is deleted before rendering), create an empty cache directory where the scene says | **not confined** | confined |
| A bug in Blender's file readers turned into code execution | **not confined**: runs as your user | no network, no home directory, read-only system; it can still read world-readable system files and use the GPU |
| CPU, RAM and disk the render uses | thread limit and timeout only | the same |
| macOS, Windows | this column | not available |

The sandbox is not used when `bwrap` is missing, when unprivileged user
namespaces are switched off (Ubuntu 24.04 does this with AppArmor unless
bubblewrap's profile is installed), or when Blender is a snap or sits behind a
wrapper script the sandbox cannot follow. Choose with:

```toml
[render]
sandbox = "auto"     # default: bubblewrap when it works, else sanitisation only
# sandbox = "require"  # serve no render (and advertise none) without the sandbox
# sandbox = "off"      # never use bubblewrap
```

`C0MPUTE_RENDER_SANDBOX` overrides the file.

## Web page screenshots

`crawl.screenshot` (part of the default `crawl` role) runs **your own**
headless Chromium; the node installs none. At start it looks for one
(`C0MPUTE_CHROMIUM`, then `chrome-headless-shell`, `chromium`,
`chromium-browser`, `google-chrome` on PATH, then a Playwright download under
`~/.cache/ms-playwright`) and launches it once on `about:blank`. Only if that
works **with Chromium's own sandbox** does the node advertise
`c0mpute:crawl:screenshot`; `c0mpute worker` logs `screenshot: serving` or the
reason it is not (source: [`screenshot.rs`](../node/crates/c0mpute-core/src/screenshot.rs)).

For every job:

- a fresh, empty profile directory (deleted afterwards) and a cleared
  environment: the page never sees your cookies, logins, cache or the
  worker's environment variables;
- DevTools over `--remote-debugging-pipe`, not a TCP port another local user
  could connect to;
- every request (page, redirects, images, scripts, websockets) goes through a
  per-job proxy on loopback that resolves the host itself and connects only to
  public addresses, on ports 80, 443 or 1024 and up. Chromium's own DNS is
  switched off, and WebRTC may not use UDP outside the proxy, so the page cannot
  reach your LAN, loopback services or a cloud metadata endpoint;
- `file:`, `data:` and other non-http(s) URLs are refused; downloads are denied;
  JavaScript dialogs are dismissed;
- robots.txt `Disallow` is honoured for the page's path, unless the buyer says
  it owns the site;
- hard limits: 60 s per job (the browser's whole process group is killed), 64
  MiB transferred, an 8 MiB image, 16384 px tall full-page captures.

**Containers.** Docker's default seccomp profile does not let Chromium start
its sandbox. Inside a container (`/.dockerenv`, `/run/.containerenv` or
`$container` set) and only there, the node falls back to `--no-sandbox`, logs
it, and relies on the container as the boundary. The official worker image
does not include Chromium (it would add ~300 MB); build it with
`--build-arg WITH_CHROMIUM=1` to add Debian's `chromium`.

**Ubuntu 24.04 and newer (AppArmor).** There a program may make a user
namespace only if an AppArmor profile grants it
(`kernel.apparmor_restrict_unprivileged_userns=1`), and Chromium builds its
sandbox from one. Ubuntu ships profiles for `/opt/google/chrome/chrome` and
`/usr/lib/chromium/chromium`; a Playwright download in a home directory has
none, so it aborts at start with `No usable sandbox!`, and the worker logs
`screenshot: not serving` with that cause. The start-up probe runs with a core
limit of zero and tries one browser of a refused Playwright directory, not
every revision in it, so a node in this state does not leave a core dump per
browser at every start. The [node operator script](node-operator.md) installs
the profile for the user the worker runs as. By hand, as root, with that
user's home directory in the path:

```
# /etc/apparmor.d/c0mpute-chromium
abi <abi/4.0>,
include <tunables/global>

profile c0mpute-chromium /home/YOU/.cache/ms-playwright/chromium{,_headless_shell}-[0-9]*/chrome-*/{chrome,chrome-headless-shell,headless_shell} flags=(unconfined) {
  userns,
  @{exec_path} mr,

  include if exists <local/c0mpute-chromium>
}
```

then `sudo apparmor_parser -r -W /etc/apparmor.d/c0mpute-chromium` and restart
the worker. The profile confines nothing and grants only `userns`, the same
shape as Ubuntu's own profile for Chrome. It does mean that user can make user
namespaces again by putting a program at that path, so use the account the
worker runs as, not a shared one.

Turn screenshots off with `C0MPUTE_SCREENSHOT=0`.

## Models it serves

- **House models** (on by default): the models Infernet lists at
  [infernetprotocol.com/house-models.json](https://infernetprotocol.com/house-models.json)
  that fit your RAM and leave 10% of the disk free. Turn them off with
  `infernet house-models off`, or `--no-house-models` at install.
- **Uncensored house models are off unless you opt in** (`--uncensored-models`
  at install, or `infernet house-models uncensored on`).
- **Text fine-tunes** (`c0mpute infernet text serve`, opt-in) download the
  buyer's base model from Hugging Face and load it. A worker does that only
  for the models you list; a job naming another gets no bid:

  ```toml
  [text]
  # The default: the two small models c0mpute's own commands and docs use.
  base_models = ["HuggingFaceTB/SmolLM2-135M-Instruct", "Qwen/Qwen2.5-0.5B-Instruct"]
  # "org/*" allows every model of one organisation, "*" any model.
  min_free_gb = 0      # free disk kept; 0 = the smaller of 20 GiB and 10% of the disk
  ```

  A job config may set only the keys c0mpute's clients send (`name`, `kind`,
  `base_model`, `system_prompt`, `limits.timeout_s` and the hyperparameters
  `lr`, `batch_size`, `epochs`, `seq_len`, `lora_r`, `max_steps`, `seed`, each
  within a fixed range); anything else is refused before the trainer sees it.
  The downloaded models live in Infernet's Hugging Face cache, which c0mpute
  does not size or clean.

## Content policy (images and video)

Every image and video job passes a child-safety guard on the gateway that
auctions it and again on your worker before it runs: sexual or nudity terms
combined with any minor indicator are refused, always, with no setting to turn
it off. Without adult mode your worker also refuses explicit prompts, adds NSFW
terms to the negative prompt, and checks every output with a small CPU NSFW
classifier (AdamCodd/vit-base-nsfw-detector, Apache-2.0, int8 ONNX pinned by
SHA-256, installed under `~/.local/share/c0mpute/nsfw`); an explicit output is
discarded and the job fails with a policy reason.

**Adult image/video generation stays available network-wide; crawl jobs have a
separate operator opt-in.** Since v0.3.38 every worker takes adult (18+) image
and video jobs and advertises
`c0mpute:adult`. Jobs are end-to-end encrypted between buyer and worker. The
child-safety guard runs on every job and cannot be turned off.

A gateway accepts adult requests only with `[adult] buyer = true` (or
`C0MPUTE_ADULT_BUYER=1`) and awards them only to nodes whose own capability ad
carries that tag. Adult jobs are text only (no image inputs) and requests that
point at a real, identifiable person are refused; that check is a word-list
heuristic, documented in `node/crates/c0mpute-core/src/content_policy.rs`.
Refusals are counted by reason (`GET /v1/policy` on a gateway) and logged with a
hashed requester id, never the prompt.

Adult webpage fetch and screenshot jobs use the separate capability
`c0mpute:crawl:adult`. It is not advertised by default. A crawl operator opts
in on one node with `c0mpute crawl adult on` (or sets `[adult] crawl = true` in
that node's config), then restarts the worker; `c0mpute crawl adult off`
withdraws the capability after restart. Buyers must label 18+ pages with
`adult: true` in the `crawl.fetch` or `crawl.screenshot` job spec. Those jobs
can only be auctioned to nodes advertising the opt-in capability, and adult
image/video availability is unchanged.

## Network

Outbound connections only; no port forwarding needed. Some workloads make
outbound HTTP requests on a buyer's behalf from your IP (`crawl.fetch`,
`crawl.screenshot`, `workflow.step` http calls). Those are limited to public addresses, capped in size and
time, and are listed in `c0mpute worker status` like every other workload. The node joins the
libp2p mesh and advertises its capabilities, benchmark score and (if you set
them) a nickname and referral handle, which appear on the public
[node board](https://c0mpute.com/nodes).

Seeding is the one feature that listens on a port of its own (TCP 4241 by
default), and it is off unless you turn it on (`c0mpute seeding on`). It seeds
only torrents from a list c0mpute signs with the release key, plus `.torrent`
files you list yourself; nothing from the network can add one, and it uses at
most the disk and upload you allow. See [seeding.md](seeding.md).

## Money: what pays today

- **Paid inference** through Infernet pays out via CoinPay to the address you
  set with `infernet payout set <coin> <address>`.
- **Hosting and ads** settlement through CoinPay is built (PRs #162, #163,
  #166) but **off by default** while it is tested.
- **Storage payouts** ([CIP-006](prds/006-challenges-metering-payouts.md)) are
  not paying yet.

The network is small and paid demand is early. Expect small, irregular
earnings for now, and budget for the electricity and wear your hardware takes.

## Removing it

```sh
systemctl --user disable --now c0mpute-worker   # or: c0mpute worker stop
rm -rf ~/.c0mpute ~/.local/share/c0mpute ~/.config/systemd/user/c0mpute-worker.service
loginctl disable-linger "$USER"                 # if nothing else of yours needs it
```

With a system service, also run
`sudo systemctl disable --now c0mpute-worker && sudo rm /etc/systemd/system/c0mpute-worker.service`.
Remove Infernet with `infernet uninstall`.
