# 8. Keeping it healthy

A node that drops off the network for an afternoon loses every auction in that afternoon, and buyers' clients remember slow and failed nodes. Uptime and answer speed are most of what you can control.

## Daily habits

```sh
c0mpute status             # roles, models, auto-update, bench, why anything is gated
c0mpute doctor             # every worker process, unit and identity lock on this machine
journalctl --user -u c0mpute-worker -f
c0mpute tui                # the terminal app: jobs, this node's roles and gates, the network
```

## Updates

The node updates itself by default (`update_auto = true`), checks every minute, and verifies each new binary against the release signing key before swapping it in. Leave it on: buyers' clients and the network move fast, and an old node can quietly stop matching new job types. Since December 2026 a process whose binary was replaced on disk restarts itself, so nothing keeps running an old version in memory. If you must hold a version, `C0MPUTE_NO_AUTO_UPDATE=1`, and update by hand with `c0mpute update` or `c0mpute fleet update`.

## Alerts

Set alerts once and stop watching dashboards:

```sh
c0mpute fleet alerts set --email you@example.com --offline-minutes 15
c0mpute fleet alerts test
c0mpute fleet alerts get
```

Alerts cover a node offline for N minutes, the fleet's earnings dropping (last 24 hours against the trailing 7-day average), a failed update, and a disk running low. The address must be confirmed by a link first. (Text-message alerts are limited to Profullstack's own admin accounts.) A flapping node does not flood your inbox: a new incident within the cooldown after a recovery is held back.

## Disk

Models, storage shards, hosted sites and caches all live under the data directory. The node keeps 20 GiB free on its own and hands copies back when the margin shrinks; if the box does other work, set a fixed share with `c0mpute disk share` (Chapter 5). Cap what can grow:

```sh
infernet house-models cap 40
c0mpute seeding off                    # seeding is opt-in; make sure it is off unless you want it
```

`c0mpute worker status` shows what each feature uses.

## Open files

The worker warns once it passes 70% of its file-descriptor limit, and `c0mpute status` and `c0mpute doctor` show open files. A climbing count usually means a leak; update first, since a connection-leak fix in December 2026 also raised the limit.

## Memory

On small boxes, the heavier roles (music, video, image generation) can push the machine into the kernel's out-of-memory killer. If you see jobs dying with no error, check `journalctl -k | grep -i oom` and drop those roles with an explicit `--roles` list.

## One identity per machine

A node is its identity key (`~/.config/c0mpute/identity.key`). Two workers on one machine, or one key copied to two machines, cause trouble:

- A second `c0mpute worker start` on the same machine replaces the running one: the old worker stops bidding, finishes its jobs and exits with code 90 (91 for a duplicate that stood down). Units c0mpute installs do not restart on those codes, and do restart after any other exit, a stray SIGTERM included. Older units did not; `c0mpute doctor --fix` writes the drop-in that fixes them.
- A key copied to another machine runs as two "twins" under one peer id. The board marks the node *duplicate identity*. When you clone a disk image, delete `identity.key` in the copy before starting it.

`c0mpute doctor --fix` disables an extra unit for you (and prints the `sudo` command for a system unit).

## Debugging a slow or failed job

Add `--debug` (or `C0MPUTE_DEBUG=1`) to any command. You get timing lines for connect, first byte, first token and total, which node served the request and why, every bid in the auction, and the error bodies. Secrets are redacted.

```sh
c0mpute chat --debug -m qwen2.5:0.5b "say hi"
```

Use it from a second machine against your own node to see what buyers see.
