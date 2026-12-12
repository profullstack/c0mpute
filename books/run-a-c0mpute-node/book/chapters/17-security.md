# 9. Security and the egress guard

A node runs work for strangers on your machine. You should know exactly what you are trusting.

## What the worker runs

- Jobs are the workload types your node advertises, run by the installed, signed binaries. A buyer sends data and parameters, not code to execute.
- Video and game-server workloads start only pinned, well-known images, and only when Docker or Podman already works on the box. Apps are different: they run their owners' own images, which is why they are opt-in, fenced by the egress guard and, where the host supports it, each run in its own Kata VM.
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

The operator script (Chapter 4) installs a root copy of the guard under `/usr/local/libexec/c0mpute-guard/` and a `c0mpute-guard-sync.path` unit that refreshes it after each upgrade; the worker trusts only a guard of its own version. If the attestation goes stale, the worker stops taking new apps and hands the ones it runs to another holder. Honest limits: being in the `docker` group is root-equivalent on the host, so the guard protects your network from other people's containers, not your host from your own user; and the guard is IPv4 only, so treat IPv6 exposure as unverified.

**Never set `require_egress_guard = false` on a machine that has anything on its network you care about**, and never on a rented VM.

## Renders

Blender scenes can name files by path and ask Blender to write files. The node always sanitises scenes (no Python, paths outside the job directory emptied, file outputs removed), and on Linux it renders inside bubblewrap when that works: no network, read-only system, the job directory as the only writable place. `sudo apt install bubblewrap`, and `[render] sandbox = "require"` if you want no renders without it.

## Content policy

Every image and video job passes a child-safety guard on the gateway and again on your worker, with no setting to turn it off. Since release 0.3.38 every worker can take adult image and video jobs: they are end-to-end encrypted, prompted by text only, refused when they point at a real, identifiable person, and there is no per-node switch for them. Adult crawl and screenshot jobs are a separate opt-in (`c0mpute crawl adult on`). Screenshot jobs run Chromium with its own sandbox behind a per-job proxy that refuses private addresses.

The network can remove a node that misbehaves: admin accounts can kick or ban a node, and every node polls the public ban list every 30 seconds (`C0MPUTE_NETWORK_BANS=0` opts out). A banned node logs "banned by network operator".

## Keys you hold

| File | What it is | Protect it |
|---|---|---|
| `~/.config/c0mpute/identity.key` | Your node's identity and reputation | Back it up; never copy it to a second running machine |
| `~/.c0mpute/chat.json` | Your account key for the CLI | Mode 0600; `c0mpute logout` to remove |
| Provider API keys (Vast, Salad) | Can rent and destroy machines on your card | Keep on an always-on machine you own, mode 0600, never on a rented box |
| Your payout wallet's seed | Your money | Never on any node |

## Network exposure

A plain node needs outbound connections only, but it does more on the network than the job roles:

- **Scallion relaying is on by default.** Every worker offers itself as a guard and middle relay for Scallion, the experimental private-routing layer. Since release 0.3.193 relays earn on paid traffic (Chapter 3), exits double, but the layer is still experimental and has had no external security review. Turn it off with `c0mpute scallion relay off` (or `C0MPUTE_SCALLION=0`). Exit relaying, the part that sends traffic to the internet from your IP, is opt-in (`c0mpute scallion exit on`).
- **Some roles make outbound requests from your IP** on a buyer's behalf (`crawl.fetch`, `workflow-step` HTTP calls); both are limited to public addresses and capped in size and time. If your connection's terms or your ISP forbid that, drop those roles with an explicit `--roles` list.
- **Some features listen on ports**, all off unless you turn them on: seeding (TCP 4241), rtc-relay (UDP/TCP 3478, TLS 5349, UDP 49160 to 49359), rent shells (28000 to 28199), and game servers. A reachable node with the `gateway` role announces its public `:7777`; set `[gateway] auto_announce = false` or `C0MPUTE_GATEWAY_AUTO=0` to stop that.
