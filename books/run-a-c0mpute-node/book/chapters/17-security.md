# 9. Security and the egress guard

A node runs work for strangers on your machine. You should know exactly what you are trusting.

## What the worker runs

- Jobs are the workload types your node advertises, run by the installed, signed binaries. A buyer sends data and parameters, not code to execute.
- Container workloads (video, game servers, apps) start only pinned, well-known images, and only when Docker or Podman already works on the box.
- Jobs run as child processes of the worker with CPU-thread and GPU limits. **This is not a sandbox.** A job runs with your user's permissions, so a bug in a workload runtime could read files your user can read.

That last point is why the advice is to run a node on a spare machine, in a VM, or under a dedicated user with nothing else in its home directory. It earns the same there.

## Signed releases

The installer and every self-update check the minisign signature against the project's public key before swapping a binary. `c0mpute plugin install` of a third-party plugin runs that plugin's own installer without a signature check: install only plugins you trust.

## The egress guard (apps and rentals)

The `apps` role runs other people's backend containers. Without a fence, a container on Docker's default bridge could reach your LAN, your router, the host itself, and cloud metadata addresses (the link-local address where a rented VM's credentials live). That is the most dangerous thing a hosted container can do to an operator, and on a rented VM it can leak the provider account.

The **egress guard** is a set of iptables rules on c0mpute's own apps bridge (`c0apps0`): containers reach the public internet, but not private, loopback, link-local or CGNAT addresses, not the host, and not outbound mail ports 25, 465 and 587. It is on and required by default:

```toml
[apps]
egress_guard = true
require_egress_guard = true    # run no apps unless the guard is in place
owners = []                    # empty = anyone's apps; list owner keys to restrict
```

Only root can add iptables rules. A root worker does it itself. A worker running as your user (the recommended setup) relies on a small root service that applies the rules every minute and writes a root-owned attestation the worker checks every 30 seconds:

```sh
# as root, once per host (and after each c0mpute upgrade)
sudo install -m 0755 -o root -g root ~/.c0mpute/bin/c0mpute /usr/local/bin/c0mpute
sudo cp scripts/systemd/c0mpute-apps-guard.service scripts/systemd/c0mpute-apps-guard.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable c0mpute-apps-guard.service
sudo systemctl enable --now c0mpute-apps-guard.timer

# as the worker's user
c0mpute apps guard status      # must print "ok"
```

If the attestation goes stale, the worker stops taking new apps and hands the ones it runs to another holder. Honest limits: being in the `docker` group is root-equivalent on the host, so the guard protects your network from other people's containers, not your host from your own user; and the guard is IPv4 only, so treat IPv6 exposure as unverified.

**Never set `require_egress_guard = false` on a machine that has anything on its network you care about**, and never on a rented VM.

## Renders

Blender scenes can name files by path and ask Blender to write files. The node always sanitises scenes (no Python, paths outside the job directory emptied, file outputs removed), and on Linux it renders inside bubblewrap when that works: no network, read-only system, the job directory as the only writable place. `sudo apt install bubblewrap`, and `[render] sandbox = "require"` if you want no renders without it.

## Content policy

Every image and video job passes a child-safety guard on the gateway and again on your worker, with no setting to turn it off. Adult jobs are text-only, end-to-end encrypted, and refused when they point at a real, identifiable person.

## Keys you hold

| File | What it is | Protect it |
|---|---|---|
| `~/.config/c0mpute/identity.key` | Your node's identity and reputation | Back it up; never copy it to a second running machine |
| `~/.c0mpute/chat.json` | Your account key for the CLI | Mode 0600; `c0mpute logout` to remove |
| Provider API keys (Vast, Salad) | Can rent and destroy machines on your card | Keep on an always-on machine you own, mode 0600, never on a rented box |
| Your payout wallet's seed | Your money | Never on any node |

## Network exposure

A node needs outbound connections only. Some roles make outbound requests from your IP on a buyer's behalf (`crawl.fetch`, `workflow-step` HTTP calls); both are limited to public addresses and capped in size and time. If your connection's terms or your ISP forbid that, drop those roles with an explicit `--roles` list. Seeding is the one feature that listens on a port of its own (TCP 4241), and it is off unless you turn it on.
