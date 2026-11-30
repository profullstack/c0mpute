# DIP 0038: rent-a-shell and rent-a-desktop

Status: live (2026-11-30)

## What

c0mpute.com sells two boxes by the day, $5/day each, 1 to 30 days:

- **shell**: Alpine Linux + OpenSSH, log in as `c0` with the buyer's public key. 1 vCPU, 1 GiB.
- **desktop**: Ubuntu XFCE streamed by KasmVNC over https, user `c0` and a generated password. 2 vCPU, 4 GiB.

Surfaces: web `/rent`, `/rent/shell`, `/rent/desktop`; API `/api/v1/rentals` (+ `/<id>`, `/<id>/extend`, `/<id>/stop`);
CLI `c0mpute rent shell|desktop|list|show|extend|stop`; MCP `rent_box`, `list_rentals`, `rental_status`, `extend_rental`, `stop_rental`.

## Money

Paid from the buyer's compute balance, bound to their CoinPay sub (never an email), through Infernet's
`usage-charge` with house kinds `rent.shell` / `rent.desktop` (provider `house`: our hardware, house revenue).

- Nothing is charged until the host reports the box running. A box that never starts costs nothing.
- The days are then charged in chunks of at most 10 ($50 is Infernet's cap for one charge), each with an
  idempotency key `rent:<id>:start:<n>`, so a repeated poll never charges twice. If the balance covers only some
  chunks, the rental runs for the days paid.
- Extensions are charged at once (`rent:<id>:x<days_paid>:<n>`). Stopping early refunds nothing.
- Creating a rental needs at least $5 on the balance. No subscriptions or auto-renewals (CoinPay is crypto top-ups).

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
(`[rent] port_min..port_max`, default 28000-28199, TCP).

Hardening on top:

- `--cap-drop ALL` and back only CHOWN, SETUID, SETGID, DAC_OVERRIDE, FOWNER, KILL (s6-overlay init) and
  SYS_CHROOT, AUDIT_WRITE (sshd privilege separation); `no-new-privileges`; no host mounts; no sudo.
- The `c0mpute-apps` bridge (no inter-container traffic) behind the apps egress guard: no private ranges, no
  link-local metadata, nothing to the host but replies, and (new with this DIP, for apps too) no outbound
  25/465/587. A root worker applies it; a non-root worker (our rule) trusts the root `c0mpute-apps-guard`
  service's fresh attestation. The role hosts nothing while the guard is not in.
- Images pinned by multi-arch index digest (linuxserver openssh-server and webtop:ubuntu-xfce).

Expiry: s6-overlay must be PID 1, so the gameserver `timeout` entrypoint does not work (tested: "s6-overlay-suexec:
fatal: can only run as pid 1"). The container's CMD instead waits while `now < /etc/c0mpute-expires`; s6 stops
the container when it ends. The node writes that root-owned file with `docker cp`, which is also how an
extension lands, so a box ends at its expiry even with the node offline. The sweep removes anything past it.

## Not done

- No read-only root (s6 images write /etc and /config) and no per-box disk quota (overlayfs on our hosts has no
  project quotas); a box is limited by RAM, CPU, pids and its lifetime.
- No egress bandwidth cap.
- The desktop uses KasmVNC's self-signed certificate (the browser asks once).
