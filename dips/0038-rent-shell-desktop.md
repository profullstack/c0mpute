# DIP 0038: rent-a-shell and rent-a-desktop

Status: live (2026-11-30)

## What

c0mpute.com sells three boxes by the day, 1 to 30 days:

- **shell** ($5/day): Alpine Linux + OpenSSH, log in as a user of their own (named from the buyer's account; `c0` on hosts from before own user names) with the buyer's public key. 1 vCPU, 1 GiB.
- **desktop** (since DIP 0048: 120 minutes free a day, then by the 5 minutes at the host's hourly rate; was $5/day): Debian + Xfce with VNC, reached over the c0mpute network (see "Desktop access" below). 2 vCPU, 4 GiB.
- **w3bs** ($1/day, added 2026-12-02): a W3BS OS box. See "W3BS OS boxes" below.

Surfaces: web `/rent`, `/rent/shell`, `/rent/desktop`, `/rent/w3bs`; API `/api/v1/rentals` (+ `/<id>`, `/<id>/extend`, `/<id>/stop`);
CLI `c0mpute rent shell|desktop|w3bs|list|show|extend|stop|ssh|ssh-proxy`; MCP `rent_box`, `list_rentals`, `rental_status`, `extend_rental`, `stop_rental`.

## Money

A desktop no longer follows this section: see [DIP 0048](0048-desktop-free-then-metered.md) (free minutes, block metering and price matching). What follows is for shells and W3BS OS boxes.

Paid from the buyer's compute balance, bound to their CoinPay sub (never an email), through Infernet's
`usage-charge` with house kinds `rent.shell` / `rent.desktop` / `rent.w3bs` (provider `house`: our hardware, house revenue).

- Nothing is charged until the host reports the box running. A box that never starts costs nothing.
- The days are then charged in chunks of at most 10 ($50 is Infernet's cap for one charge), each with an
  idempotency key `rent:<id>:start:<n>`, so a repeated poll never charges twice. If the balance covers only some
  chunks, the rental runs for the days paid.
- Extensions are charged at once (`rent:<id>:x<days_paid>:<n>`). Stopping early refunds nothing.
- Creating a rental needs one day's price on the balance ($5; $1 for a W3BS OS box). No subscriptions or auto-renewals (CoinPay is crypto top-ups).

## Dispatch: why not the gameserver auction

Game servers are sold by sealed-bid auction between any workers, with secrets sealed to the winner. Rentals
are a fixed price paid on c0mpute.com, and the buyer's SSH key and desktop password go to the host, so only
our own nodes host them. The smallest existing path is the signed node poll that fleet commands already use:

- Hosts are nodes with the opt-in `rent` role whose peer ids are in c0mpute.com's `C0MPUTE_RENT_HOSTS`
  (default: our vienna node, compiled in; peer ids are not secret).
- Every 30 s a host calls `POST /api/v1/nodes/rentals` with its readiness and every box's state, signed with its
  identity key (the state's SHA-256 is inside the signed text, as for fleet polls). The answer is the list of
  rentals it should run or stop. c0mpute.com assigns pending rentals to hosts with room and the right kind.

## Containers (node side, `c0mpute-core/src/rent.rs`)

From the gameserver machinery: argv-only `docker create`, memory/CPU/pids limits, `--restart no`, labels,
an expiry sweep, a public address from `[rent] public_host` / the gateway announce, a port range
(`[rent] port_min..port_max`, default 28000-28199, TCP). A host with no public address still hosts shells: they
publish sshd on loopback and are reached over the c0mpute network (see "Shell access over the c0mpute network").

Hardening on top:

- `--cap-drop ALL` and back only CHOWN, SETUID, SETGID, DAC_OVERRIDE, FOWNER, KILL (s6-overlay init) and
  SYS_CHROOT, AUDIT_WRITE (sshd privilege separation); `no-new-privileges`; no host mounts; no sudo.
- The `c0mpute-apps` bridge (no inter-container traffic) behind the apps egress guard: no private ranges, no
  link-local metadata, nothing to the host but replies, and (new with this DIP, for apps too) no outbound
  25/465/587. A root worker applies it; a non-root worker (our rule) trusts the root `c0mpute-apps-guard`
  service's fresh attestation. The role hosts nothing while the guard is not in.
- Images pinned by multi-arch index digest (linuxserver openssh-server; ConSol debian-xfce-vnc for desktops,
  which runs as uid 1000 and keeps no capabilities).

Expiry: s6-overlay must be PID 1, so the gameserver `timeout` entrypoint does not work (tested: "s6-overlay-suexec:
fatal: can only run as pid 1"). The container's CMD instead waits while `now < /etc/c0mpute-expires`; s6 stops
the container when it ends. The node writes that root-owned file with `docker cp`, which is also how an
extension lands, so a box ends at its expiry even with the node offline. The sweep removes anything past it.

## W3BS OS boxes

Kind `w3bs` (`Kind::W3bs`) is a shell on a different image: `w3bs.org/os:shell` (`rent::W3BS_IMAGE`), which is
linuxserver's openssh-server at the same digest the shell uses plus W3BS OS (zsh login shell, the w3bs CLI, node,
git, `/etc/w3bs-os-release`). It takes the shell's exact contract: PUID/PGID 1000, `USER_NAME=c0`, `PUBLIC_KEY`,
no password login, no sudo, sshd on 2222 published on a public port, the same eight capabilities, pids 512, 1 vCPU,
1 GiB and the same expiry CMD. So it needs an SSH key, reports a public `host:port`, and is offered by default
wherever shells are (`[rent] kinds` default). A host that cannot pull the image simply does not report the kind.

Price: $1/day (`W3BS_PRICE_USD_PER_DAY`), stored on the rental as `price_usd_per_day` like a Mac's, so charges and
extensions use it (each charge chunk stays within the $50 cap). Charged as `rent.w3bs`.

## Not done

- No read-only root (s6 images write /etc and /config) and no per-box disk quota (overlayfs on our hosts has no
  project quotas); a box is limited by RAM, CPU, pids and its lifetime.
- No egress bandwidth cap.
- A browser session is relayed by a gateway, which could read the VNC bytes; `c0mpute rent connect` is end to end.

## Desktop access over the c0mpute network

A desktop publishes VNC on its host's loopback only (`127.0.0.1:<port>`); it has no public address and the
host reports none. The way in is the libp2p protocol `/c0mpute/desktop/1` (`c0mpute-core/src/desktop.rs`):

- The client opens a stream to the host's peer id and sends one line `{"v":1,"id":"<rental id>","token":"<hex>"}`.
  The host answers `ok` and pipes the stream into the desktop's VNC port, or `err <reason>` and closes.
- The token is derived, not stored: `sha256("c0mpute-desktop-access:" + id + ":" + password)` in hex. The host
  already gets the id and password in the signed poll, so it checks tokens with no new field; the rent agent
  refreshes the admitted set after every poll, so a stopped rental stops admitting at once.
- `c0mpute rent connect <id>` forwards a local port end to end (Noise to the host's key).
- Browsers use the c0mpute.com/desktop app (installable PWA, noVNC, mobile-first). It opens a TLS WebSocket to a
  gateway (`/desktop/v1/ws`), sends the same hello as its first text message (plus the host peer id), and the
  gateway opens the stream. The token never goes in a URL; the app link keeps it after `#`.
- c0mpute.com shows the renter the link (`https://c0mpute.com/desktop#d=<base64url JSON>`: id, host, token,
  password, expiry) once the box is running. Anyone with the link can use the desktop until it ends.

## Shell access over the c0mpute network

Added 2026-12-07 (issue #725). Before it, a shell or W3BS OS box needed a host with a public address and open ports,
so home machines behind a router (wiley, bonita) could rent out desktops only. Now SSH is carried over the network
the same way a desktop's VNC is:

- **Node** (`c0mpute-core/src/shell.rs`): the libp2p protocol `/c0mpute/shell/1`, with the desktop's handshake (one
  line `{"v":1,"id":"<rental id>","token":"<hex>"}`, answered `ok` or `err <reason>`). The host pipes an admitted
  stream into the box's sshd on 127.0.0.1. A host with no public address publishes sshd on loopback only
  (`-p 127.0.0.1:<port>:2222`) and reports no address; a host with one publishes as before and admits streams too.
- **Who gets in**: c0mpute.com makes a secret for every new shell and W3BS OS order (the rental's `password`, 24
  random bytes, never shown to the renter) and sends it to the host in the signed poll. The token is
  `sha256("c0mpute-shell-access:" + id + ":" + secret)` in hex (its own prefix, so a desktop token never opens a
  shell), shown only to the rental's owner (`GET /api/v1/rentals/<id>` field `ssh.token`). The rent agent refreshes
  the admitted set after every poll: a stopped or ended shell is refused at once, and an open stream is cut within
  30 s of its rental ending. Streams are bounded (8 per shell, 64 per host) and closed after an hour with no bytes
  either way (`ServerAliveInterval` keeps an idle login open).
- **Bytes only**: the stream (and the gateway bridge) carries the SSH protocol. The renter's `ssh` runs its own
  handshake with the box's sshd and logs in with the renter's own key; no node or gateway ever holds the key or the
  session's plaintext.
- **CLI**: `c0mpute rent ssh <id> [-i key] [-- ssh args]` runs `ssh` with `ProxyCommand` set to
  `c0mpute rent ssh-proxy <id>` (and `HostKeyAlias=<id>`). `ssh-proxy` fetches the host's peer id and token from
  c0mpute.com, opens the stream straight to the host, and if that fails goes through a gateway
  (`--gateway <url>` to choose one, `--direct` for the network only). Plain `ssh` works too:
  `ssh -o ProxyCommand='c0mpute rent ssh-proxy <id>' c0@<id>`, or in `~/.ssh/config`
  `Host <id>` / `User c0` / `ProxyCommand c0mpute rent ssh-proxy <id>`.
- **Gateway**: `GET /shell/v1/ws` is the desktop's WebSocket bridge reused with the shell protocol: same hello
  (`{"v":1,"w":"<host peer id>","id":..,"token":..}` as the first text message), same checks, binary frames after
  `ok`, one shared pool of 64 bridge sessions. A reverse proxy in front of a gateway must pass the `Upgrade` header
  on this path as it does for `/desktop/v1/ws`.
- **Site**: a new node's poll carries `"ssh_net": true`. A host that reports the `shell` (or `w3bs`) kind with no
  public address gets only orders that carry a secret. The renter sees `connect` as the `ProxyCommand` ssh line
  when there is no public address (the `ssh -p` line otherwise) and an `ssh` object
  (`host`, `token`, `proxy_command`, `command`) whenever the network way is open.

Old and new together:

- Old node, new site: an old node never reports a shell kind without a public address (it refused to), and a shell
  assigned to a node that does not report `ssh_net` loses its secret at assignment, so the renter gets no `ssh`
  object and its shell keeps working at `ssh -p` as before; `c0mpute rent ssh` uses the address when there is no
  `ssh` object, and `--public` forces it.
- Old gateway: has no `/shell/v1/ws`; `ssh-proxy` goes straight to the host first and only falls back to a gateway.
- Orders made before the secret existed: never sent to a host with no public address; reached at the address only.
- Old CLI: `c0mpute rent show` prints `connect`, which is a working `ssh -o ProxyCommand=...` line once the new
  CLI is installed.

Straight to the host is end to end over libp2p (Noise). Two machines that are both behind NAT may only reach each
other through a relay, whose circuits end after 10 minutes or 32 MiB; the gateway path has no such limit.
