# c0mpute desktop

The desktop app (`apps/desktop`, Electron) bundles the c0mpute CLI and adds
chat, the agent with your MCP servers and skills, the node manager, hosting and
tasks. This page covers how it keeps your account key, and the Fleet tab.

## Account key: OS keychain on the desktop, chat.json for the CLI and TUI

Sign-in is the CLI's device flow (`c0mpute login`, the same as
`c0mpute chat login`): the desktop runs it, you approve the code on c0mpute.com,
and the CLI writes the key to `~/.c0mpute/chat.json` (mode 0600).

- **Desktop:** imports that key into its own store,
  `~/.c0mpute/desktop-account.json` (0600, written atomically), encrypted with
  Electron `safeStorage`, which is backed by the OS keychain (macOS Keychain,
  Windows DPAPI, libsecret or KWallet on Linux). The file holds the URL, the
  ciphertext, the mtime of the chat.json it came from and a short sha256
  fingerprint of the key; never the key itself. After the import the desktop
  reads the key from there, so it keeps working if chat.json is removed.
- **CLI and TUI:** keep reading the 0600 `chat.json` unchanged. They have no
  keychain dependency, so headless nodes and static builds keep working.

Lookup order in the desktop: `C0MPUTE_API_KEY` (with `C0MPUTE_URL`), then the
keychain store, then chat.json.

The import runs at app start and on every read. It happens when the keychain
store is empty or unreadable, or when chat.json was rewritten after the last
import with a different key (for example you ran `c0mpute login` again in a
terminal as another account). A rewrite with the same key changes nothing.

No keychain (a headless box, or Linux with no Secret Service or KWallet, where
Chromium would fall back to a fixed password): the desktop keeps reading
chat.json as before, writes nothing, and Settings says that no OS keychain is
available. Settings shows "key from OS keychain" when the keychain is in use.

## Sign out

Sign out in the desktop signs out of this machine: it deletes the keychain
store, runs `c0mpute chat logout`, and if a key is still in chat.json (the CLI
is missing or failed) removes it from the file directly, keeping the URL.
Otherwise the next read would import the key again. The CLI and TUI are signed
out too, since they share chat.json.

## Fleet: every machine on the account

The Fleet tab is the desktop view of `c0mpute fleet` and
c0mpute.com/dashboard/nodes, on the same endpoints with the account key.

- **Set up this machine:** four steps from a fresh install: sign in, start the
  node, link it to the account (`c0mpute node link`), and keep it running.
  The card goes away when all four are done, or with Hide.
- **Machines:** state (sharing, paused, offline and when last seen, not
  verified), version, hardware, jobs in 24 hours, job value (24 hours, 30 days;
  all time in the row's details: the price agreed for each job, your own jobs
  included, not money paid to you), tags and queued commands. Click a row for
  its details, rename, tags and remove. The filter box matches name, id, tag,
  version and class.
- **Download speed** (row details): the fastest the node was seen downloading
  in the last day, over any five seconds of its own transfers (model pulls,
  hosted-site chunks). Nothing is probed, so a node that has not moved much
  shows none. A copy fetched over a local network counts too.
- **Actions on a selection:** pause, resume, update, restart, and Settings
  (hosting, storage, house models, uncensored models, disk to share, models to
  serve). Only what you change is sent. Each machine picks a command up on its
  next poll, about a minute. Recent commands and their outcome are listed at
  the bottom.
- **Profiles:** a saved set of those settings, kept in
  `~/.c0mpute/desktop.json` on this machine. Applying one sends its settings as
  ordinary fleet actions, one after the other, so each is in the audit log.

The tray shows how many machines are online and opens the Fleet tab; when this
machine is linked and running it also has Pause sharing / Resume sharing.

### Notifications

While the app is open (the tray counts) it reads the fleet once a minute and
tells you when a machine goes offline, comes back, or fails an update. More
than three changes in one read become one summary. A read that fails is
ignored: an unreachable site is not a fleet of offline machines. Turn them off
under Fleet > This machine. Email alerts (c0mpute.com/dashboard/nodes) do not
need the app open.

### When this machine shares

Three rules, each off by default, under Fleet > This machine:

- **Only between two times**, on chosen days. A window that ends before it
  starts runs past midnight and belongs to the day it starts on.
- **Only when you have been away** for N minutes (no keyboard or mouse input).
- **Not while on battery.**

When a rule says no, a linked node is paused (it finishes the jobs it has,
keeps hosting, and takes nothing new); a node that is not linked to an account
is stopped, and started again when the rule allows. Rules only hold a node
that is sharing and only release a hold they placed, so a node you stopped or
paused yourself stays that way. They are applied by this app every 30 seconds,
so they need it open (in the tray is enough); a hold is remembered across a
restart of the app.

### Limits

What the node may use of this machine, under Fleet > This machine. An empty
field leaves the node's own choice. Restart the node to apply a change.

- **CPU threads one job may use:** the node's default is half the machine.
  Passed as `C0MPUTE_JOB_CPU_THREADS` when this app starts the node.
- **GPUs it may use:** indexes such as `0` or `0,1`. Passed as
  `CUDA_VISIBLE_DEVICES`.
- **RAM to keep free for you:** `[inference] min_free_ram_gb` in config.toml.
  Chat is served only while that much RAM is free.
- **Chat answers at once:** `[inference] max_concurrent`.

The first two hold for a node this app starts. A node run as a service takes
them from its own environment, so set them in its unit. There is no cap on GPU
memory.

### Keep it running

- **Open c0mpute when I sign in to this computer:** a login item on macOS and
  Windows, `~/.config/autostart/c0mpute-desktop.desktop` on Linux. The app
  starts with `--hidden`: tray only, no window.
- **Start the node when c0mpute opens:** with the option above, a reboot
  brings the node back without anyone opening the app. A node a rule is
  holding is not started.

For a machine nobody signs in to, use Node > Run as a service (systemd, Linux)
instead: it starts at boot with no desktop session.
