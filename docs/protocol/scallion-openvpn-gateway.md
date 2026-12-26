# Scallion OpenVPN entry gateway (experimental)

**Status:** EXPERIMENTAL, off by default, Linux only, not production-ready.
It has had no independent security review and has not been tested with
OpenVPN Connect on phones or among independent operators. It is **not a VPN product** and
makes **no anonymity claim**. `c0mpute scallion doctor --mode openvpn`
keeps reporting the OpenVPN mode as not ready, and will until the
multi-host leak tests and the independent security assessment in #386 are
done. Tracks #389.

## What it is for

OpenVPN Connect (and OpenVPN 2.x) speaks the OpenVPN protocol, not
Scallion. The gateway lets an operator connect their own devices with a
stock OpenVPN client and have each device's TCP traffic leave through
Scallion three-hop circuits.

**The gateway sees each client's IP address** and every destination the
client connects to (it terminates the client's TCP connections before
handing them to a circuit). Whoever runs the gateway can log both. Treat
it as a convenience for your own devices, not as protection from the
gateway's operator. Each device's traffic rides circuits of its own (see
"Per-device circuits" below); that keeps devices apart at the exit, not
from the gateway.

## Turning it on (operator)

```sh
c0mpute scallion openvpn on [--port 1194] [--proto udp|tcp]
c0mpute scallion openvpn serve          # foreground; Ctrl-C or `openvpn stop`
c0mpute scallion openvpn profile --host gw.example.org --name phone
c0mpute scallion openvpn devices [--json]   # issued profiles: name, serial, expiry, revoked or not
c0mpute scallion openvpn revoke --name phone   # cut one device off: no new connection, live session ended
c0mpute scallion openvpn status [--json]
c0mpute scallion openvpn stop
c0mpute scallion openvpn reset --yes    # new CA: every issued profile stops working
c0mpute scallion openvpn off
```

Opt-in: `[scallion] openvpn_gateway = true` (what `openvpn on` writes) or
`C0MPUTE_SCALLION_OPENVPN=1`. `C0MPUTE_SCALLION_OPENVPN=0` forces it off;
any other value leaves it off. Private mode never runs it. `serve` refuses
to start without the opt-in. Settings: `openvpn_port` (default 1194) and
`openvpn_proto` (`udp`, default, or `tcp`).

Prerequisites, checked by `doctor --mode openvpn` and `openvpn status`:

- **A stock `openvpn` binary, 2.5 or newer**, in `PATH`, `/usr/sbin`,
  `/sbin` or `/usr/local/sbin` (or `--openvpn PATH`). The gateway
  supervises it and **never installs it**.
- **Network namespaces and `/dev/net/tun`.** Run as an ordinary user the
  gateway uses a rootless user + network namespace. Ubuntu 23.10 and newer
  block those by default (`kernel.apparmor_restrict_unprivileged_userns=1`);
  either allow them for this binary only with an AppArmor profile:

  ```
  abi <abi/4.0>,
  include <tunables/global>
  profile c0mpute /path/to/c0mpute flags=(unconfined) {
    userns,
  }
  ```

  or run the gateway as root, which uses a plain network namespace.

**In a container** the gateway needs `--device /dev/net/tun`, the
capabilities `NET_ADMIN` and `SYS_ADMIN`, `--security-opt
seccomp=unconfined --security-opt apparmor=unconfined`, and its port
published (`-p 1194:1194/udp`). These are wide rights: give them to this
container only. Docker mounts `/proc/sys` read-only; that is accepted when
the host already forwards IPv4, as Docker hosts do.

The gateway also needs Scallion relays to build circuits through, like
`c0mpute scallion start`: by default it starts its own SOCKS5 client (a
fresh libp2p identity, its own guard set in
`<data dir>/scallion-openvpn/client`); `--socks 127.0.0.1:9150` uses an
already running `c0mpute scallion start` instead (loopback only).

## Design

```
device (OpenVPN Connect)
   |  OpenVPN over UDP/TCP, tls-crypt, TLS with a per-device certificate
   v
serve: public port relay (host network namespace)
   |  sockets opened inside the namespace by the helper
   v
openvpn server  (new network namespace: lo, tun0, scshim0, nothing else)
   |  kernel forwards client packets, default route via scshim0;
   |  FIB rule: iif tun0 to 10.89.0.0/24 prohibit (no client to client)
   v
scshim0 fd -> userspace TCP/IP stack (ipstack) in serve
   |-- TCP           -> SOCKS5 CONNECT on loopback -> Scallion SOCKS5 client
   |                     -> three-hop circuit -> exit (exit policy applies)
   |-- DNS (UDP/TCP 53, any address) -> answered by the gateway
   |-- other UDP, ICMP -> dropped
   '-- IPv6          -> blocked (block-ipv6 on server and client)
```

**Userspace, not a host TUN.** The only TUN devices are inside a network
namespace created for the gateway. That namespace has no interface to the
outside world: no physical interface, no veth, no route to the host. The
host's routing table, firewall and resolver are never touched. If anything
inside the namespace (OpenVPN included) tried to reach the internet
directly, there is no interface to do it with. The namespace's only route
to the outside is `scshim0`, whose packets are read by the gateway process.

**Clients cannot reach each other.** The namespace forwards IPv4, and the
tunnel subnet (`10.89.0.0/24`, `topology subnet`) is a connected route on
OpenVPN's `tun0`, so without a guard the kernel would send a packet from
one client to another straight back out `tun0` (OpenVPN's
`client-to-client` is off, but that only covers OpenVPN's own internal
routing). The helper therefore adds, over rtnetlink, the equivalent of
`ip rule add pref 100 iif tun0 to 10.89.0.0/24 prohibit`: anything a client
sends to another tunnel address is refused with ICMP "administratively
prohibited". The rule sits after the local table's rule, so the
namespace's own addresses are unaffected; it is in place before `openvpn`
starts.

**TCP: three-hop circuits, fail closed.** Every TCP flow becomes a SOCKS5
`CONNECT` to the loopback Scallion SOCKS5 client. The gateway's traffic
code only ever opens sockets to that loopback address (checked when it
starts). When no circuit can be built (no relays, no exit for the port, a
refused stream, a timeout) the flow is closed. There is no direct fallback.
TCP to private, loopback, link-local, CGNAT, multicast or reserved
addresses is refused before a circuit is used. If the gateway's own SOCKS5
client, the namespace helper or `openvpn` dies, `serve` stops. With
`--socks`, flows fail closed while the external client is down.

**Per-device circuits.** The gateway presents each device's tunnel address
to the SOCKS5 client as the SOCKS username (RFC 1929, with a fixed
password). The SOCKS5 client treats the pair as a stream isolation key,
the way Tor does: streams with different keys never share a circuit (see
[scallion-link.md](scallion-link.md), "Stream isolation"). So two devices
behind one gateway are never on the same circuit, and all flows of one
device share that device's circuits. The gateway offers the SOCKS5 client
no other method: a SOCKS5 client that cannot isolate (an older one given
with `--socks`) refuses the flow and it is closed, never carried on a
shared circuit. The tunnel address stays on the gateway host. It is hashed
into the key and is not logged, shown in `status` or sent to a relay.

What this does and does not give:

- An exit, or anyone watching one circuit, cannot tell from the circuit
  that two devices of one gateway belong together. All circuits of one
  gateway still start at the same pinned guards (guard pinning is shared
  on purpose, as in Tor), come from one libp2p peer id, and may use the
  same middle and exit: relays can see that they come from one client.
- The key is the tunnel address, not the certificate. A device that
  connects and is handed an address another device just gave up can be
  put on circuits that address still holds, until they rotate.
- It is not isolation by application or by destination inside one device:
  all of a device's flows share its circuits.

Circuit limits for the gateway's own SOCKS5 client (`gateway_socks_limits`
in `c0mpute_net::scallion_openvpn`): 16 circuits in total, which is what
one relay lets one previous hop hold, and each device may hold
`16 / max-clients` of them, at least 1 and at most 4. With the default of
8 devices that is 2 circuits (16 streams) a device, and no device can take
a circuit another device is entitled to. With more than 16 devices the
total stays 16 and each device may hold 1, so when every circuit is busy a
further device is refused until one is idle. A device at its limit gives
up one of its own idle circuits or is refused. A refused flow is closed:
it is never put on another device's circuit and never connected directly.
Only one circuit is built at a time, for all devices together, so one
slow build delays the others. With `--socks`, the external client's own
limits apply instead (by default 4 circuits in total for all devices; a
circuit still belongs to one device only).

**DNS: resolved at the exit, never by the host.** The server pushes
`dhcp-option DNS 198.18.0.1` (and the profile sets it). Any DNS query a
client sends, to that address or to any other resolver on port 53 (UDP or
TCP), arrives at the gateway's userspace stack and is answered there:

- An `A` query gets a synthetic address from `198.18.0.0/15` (reserved for
  benchmarking), TTL 60 seconds, one address per name.
- **Each client has its own table**, keyed by its tunnel address: at most
  4,096 names per client (that client's oldest forgotten first), addresses
  picked at random from the pool. A client cannot resolve, connect to or
  evict another client's synthetic addresses, and the addresses say nothing
  about how many lookups others made. Sources outside the tunnel subnet get
  no answer.
- A TCP connection to a synthetic address is sent to the SOCKS5 client by
  **name**, so the exit resolves it. The gateway never resolves a name and
  never asks the host resolver.
- `AAAA`, `HTTPS`, `SVCB`, `MX`, `TXT` and every other type get an empty
  answer (`NOERROR`, no records). Single-label names, numeric names and
  local or reverse suffixes (`localhost`, `local`, `internal`, `lan`,
  `home`, `test`, `invalid`, `onion`, `arpa`, `localdomain`, `corp`) get
  `NXDOMAIN`. Malformed queries get `FORMERR`.
- A synthetic address the gateway does not hold for that client is
  refused, never guessed: the app looks the name up again.

Consequence: apps see `198.18.x.y` addresses. An app that ignores the
system resolver and uses DNS over HTTPS reaches its DoH server by TCP
through a circuit like any other TCP connection.

**UDP other than DNS is dropped and counted.** Scallion circuits carry TCP
streams only. QUIC (HTTP/3) is dropped, so browsers fall back to TCP;
voice, games, NTP and other UDP apps do not work through the gateway.
ICMP (ping) is dropped.

**IPv6 is blocked.** The profile has `redirect-gateway def1 ipv6` and
`block-ipv6`, and the server pushes the same and runs `block-ipv6`: IPv6
packets are answered with "no route" instead of leaving the device outside
the tunnel. IPv6 forwarding is off in the namespace and the userspace stack
drops IPv6.

**Authentication: per-device certificates, tls-crypt, no scripts.** The
gateway keeps its own CA (ECDSA P-256, `<data dir>/scallion-openvpn/pki`,
directory mode 0700, files 0600). The server requires a client certificate
from that CA (`verify-client-cert require`, `remote-cert-tls client`), uses
TLS 1.2 or newer, ECDHE only (`dh none`), AEAD data ciphers, runs with
`script-security 1` (no scripts) and checks no passwords. `profile` issues
a certificate for one device (default 30 days, at most 397), puts the
device's private key in the profile file only (mode 0600, refuses to
overwrite without `--force`) and records only the device name, serial and
expiry. No private key is printed to the terminal or written to logs.

**Revocation: cutting one device off.**
`c0mpute scallion openvpn revoke --name <device>` revokes every
certificate issued under that device name and has the gateway CA sign a
new certificate revocation list (`pki/crl.pem`; the record of who is
revoked is `pki/revoked.json`). The server configuration has `crl-verify`
pointing at a staged copy of the list, so `openvpn` refuses a revoked
certificate. Other devices are not affected. `devices` lists every issued
certificate with its serial, expiry and state (active, revoked or
expired), and `status --json` carries the same list.

- **No restart.** `revoke` is a separate process and only writes the PKI
  directory. A running `serve` compares the PKI's list with the staged
  copy once a second and, when they differ, replaces the staged copy by
  writing a temporary file and renaming it, so `openvpn` reads the old
  list or the new one, never part of a file. `openvpn` reads the file
  again for each new connection. `revoke` waits until the running
  gateway's status reports the hash of the new list (up to 5 seconds) and
  exits with an error if it does not. If `serve` cannot stage the list, it
  stops (fail closed).
- **A session that is already connected is ended.** The list alone does
  not do that: OpenVPN checks it when a TLS handshake starts, and an
  established session keeps its last key (measured on 2026-12-22: still
  carrying traffic 3 min 36 s after the revocation). So once the running
  gateway reports the new list, `revoke` tells `openvpn` to end that
  device's sessions, through OpenVPN's management interface: the command
  `kill scallion-device-<name>`, which matches on the certificate's common
  name and nothing else. Other devices are not touched and nothing
  restarts. A client that reconnects by itself meets the new list and is
  refused. `revoke` then prints exactly one of:
  - `revoked; 1 live session ended` (or the number there were),
  - `revoked; no live session`,
  - `revoked; could not end the live session: <reason>, restart the
    gateway`, and exits with an error. The certificate is revoked all the
    same; only the session that was already open may still be up, and
    `stop` then `serve` ends it.
- **The management interface is a Unix socket, never a port.**
  `openvpn-mgmt.sock` in the gateway's own directory (mode 0700), the file
  set to 0600, and `management-client-user root` in the server
  configuration, so `openvpn` itself refuses any other user. As root,
  `openvpn` opens the socket before it switches to `nobody`, so the socket
  belongs to root; rootless, the operator is root inside the gateway's
  user namespace and owns it. Nothing listens on TCP for management, there
  is no management password, and the gateway only ever sends `kill` with a
  checked device name. Whoever can use that socket can do to `openvpn`
  what its owner can (end sessions, stop it): it is the owner's.
  A gateway started by an older version has no such socket; `revoke`
  there reports that it could not end the session.
- **There is always a list.** A new PKI gets an empty signed list, a PKI
  made before revocation existed gets one on the next `serve`, `profile`
  or `revoke`, and `serve` signs the list again at every start from the
  record, so `crl-verify` never points at a missing or stale file. The
  list's "next update" date is ten years out; nothing but this gateway
  ever reads it. A damaged `revoked.json` stops `serve` and `revoke` with
  an error instead of being read as "nobody is revoked".
- **Issuing again works.** A profile issued for a revoked name gets a new
  serial, which the list does not name, so it connects. Revoking the name
  again revokes that one too.
- Run `revoke` as the user who runs the gateway. It refuses to run when
  the PKI directory belongs to someone else, because the gateway could
  then no longer read what `revoke` wrote.
- `reset` still exists and still replaces the CA, which disconnects every
  device for good.

Revocation has been run against a real `openvpn` server and stock clients
(see the runs below). The unit tests check the list itself (signed by the stored CA, names the
revoked serial, accepted and refused certificates verified with a TLS
library's CRL check), the server configuration, the staging and its file
modes.

The PKI also holds a 2048-bit `tls-crypt` key (`pki/tls-crypt.key`, 0600).
The server runs `tls-crypt` with it and every profile carries it in a
`<tls-crypt>` block, so every control-channel packet is authenticated and
encrypted: `openvpn` sends nothing back to a sender without a profile, and
scanners cannot fingerprint it. The key is shared by all of one gateway's
profiles (it is OpenVPN's `tls-crypt`, not `tls-crypt-v2`): it keeps out
the internet, not a device that already holds a profile. It is written only
into profile files at the path `profile` is given, never served or printed.
A PKI made before `tls-crypt` existed gets a key on the next `serve` or
`profile`; profiles issued before that must be issued again.

**What `openvpn` can read.** `serve` copies only `ca.crt`, `server.crt`,
`server.key`, `tls-crypt.key` and the revocation list `crl.pem` into
`<data dir>/scallion-openvpn/openvpn` (mode 0700, files 0600) and points
the server configuration there. The CA key (`pki/ca.key`, 0600) is never
copied and the configuration never names the PKI directory. Run as root,
the revocation list is staged somewhere else, because `openvpn` reads it
again for every new connection, by then as `nobody`, which cannot enter
the gateway directory: it goes to
`/run/c0mpute-scallion-openvpn/<hash of the gateway directory>/crl.pem`
(directories 0755, file 0644, owned by root, removed when `serve` stops).
The list holds serial numbers and the CA's name, nothing secret, and it is
the only file staged there. `serve` refuses to start if that directory is
a symlink or belongs to another user. The root case has unit tests for the
paths and modes but has not been run with a real `openvpn`. Run as root, the configuration adds `user nobody` and
`group nogroup` (or `group nobody` where there is no `nogroup` group,
chosen at run time): `openvpn` reads its keys and opens `tun0` as root,
then drops to `nobody`; `persist-key` and `persist-tun` keep it from
needing either again. Run as an ordinary user, `openvpn` is uid 0 in a user
namespace that maps only the operator's own uid, so there is no other user
to switch to: it keeps the operator's rights, and a compromised `openvpn`
could read anything the operator can (the CA key included). Run the gateway
as root, or as a dedicated user that owns nothing else, if that matters.

**Bounds.** `max-clients` (default 8, at most 256). Public relay sessions,
keyed by source address: at most 4 x `max-clients` for UDP and 2 x
`max-clients` for TCP, at most 4 per source IP. A session `openvpn` has not
answered within 5 seconds is closed, and when a limit is reached the oldest
unanswered session is pushed out before a newcomer is refused, so junk
from many source addresses cannot lock real clients out (with `tls-crypt`,
`openvpn` answers only senders holding a profile). Answered UDP sessions
end after 120 s of silence. In the userspace stack: 512 TCP flows and 128
DNS flows at once, and at most 128 TCP flows and 16 DNS flows per client
tunnel address, so one device cannot take every slot. The SOCKS5 client's
own stream and circuit limits apply on top: for the gateway's own client,
16 circuits of 8 streams in total and the per-device share described under
"Per-device circuits".

## The profile

`c0mpute scallion openvpn profile` writes a `.ovpn` that starts with a
comment block saying, in plain words, that this is experimental, not a VPN
product, makes no anonymity claim, that **the entry gateway sees the
device's IP address**, what happens to TCP, DNS, UDP and IPv6, how the kill
switch works, and that the file holds the device's private key. Then:

```
client
dev tun
proto udp
remote gw.example.org 1194
resolv-retry infinite
nobind
persist-key
persist-tun
remote-cert-tls server
verify-x509-name scallion-gw-XXXXXXXX name
tls-version-min 1.2
data-ciphers AES-256-GCM:CHACHA20-POLY1305:AES-128-GCM
redirect-gateway def1 ipv6 bypass-dhcp
block-ipv6
dhcp-option DNS 198.18.0.1
auth-nocache
verb 3
<ca> ... </ca>
<cert> ... </cert>
<key> ... </key>
<tls-crypt> ... </tls-crypt>
```

No `auth-user-pass`, no `setenv CLIENT_CERT 0` (that is for password-only
profiles), no scripts. The host must be a public DNS name or public IPv4
address.

## Leaks and the kill switch

What the gateway guarantees for traffic that reaches it: TCP only through a
circuit or not at all, DNS answered by the gateway and resolved at the
exit, everything else dropped. What it cannot guarantee: traffic the device
sends **outside** the tunnel.

- While connected, the profile routes all IPv4 into the tunnel and blocks
  IPv6. LAN traffic still goes to the LAN (`bypass-dhcp` keeps DHCP
  working; more specific local routes stay).
- While the app is reconnecting, `persist-tun` keeps the tunnel and its
  routes up on clients that honour it, so traffic waits instead of going
  direct.
- While the app is disconnected, or if it crashes, the OS sends traffic
  directly unless the platform blocks it: turn on Android's "Always-on VPN"
  and "Block connections without VPN", the OpenVPN Connect "Seamless
  tunnel" setting on iOS and Android, or a host firewall on desktops. The
  gateway cannot do this for you.
- Windows: the server pushes `block-outside-dns` so Windows clients do not
  also query their other resolvers.

Leak checks to run before trusting a setup (on the device, connected): an
IP check site shows the circuit's exit, not the device or the gateway; a
DNS leak test shows no resolver of the device's network; `ping` fails
(ICMP dropped); an IPv6 test site reports no IPv6; with the gateway's
SOCKS5 client stopped, pages fail to load instead of loading directly. The
multi-host leak procedure in [scallion-link.md](scallion-link.md) applies
to the circuits themselves.

## Run against a real openvpn (2026-12-22)

**Read this first.** One host, one operator (the project), run by the
people who wrote the code. The gateway and the client were in two network
namespaces on inference.vienna joined by a veth pair, not on two machines
and not over the internet, and nothing was listening on the gateway's
SOCKS5 side, so no traffic left through Scallion in this run. It shows how
this build behaves with a stock OpenVPN server and client on one Linux
host. It says nothing about OpenVPN Connect on a phone, about real
networks, or about anonymity, and it is not a security review.

Setup: `c0mpute` built by CI from this branch (static Linux x86_64), stock
OpenVPN 2.6.14 from Debian 13 (OpenSSL 3.5) as both server and client, the
gateway run as root (so `openvpn` drops to `nobody` in a plain network
namespace), UDP, `--socks` pointed at a loopback port with nothing on it.
Profiles were issued for a public-style name; the copies given to the
client had only their `remote` line changed to the veth address.

| Check | Result |
|---|---|
| The gateway starts a stock `openvpn` server in its namespace, as `nobody` | yes; the server read its revocation list from the directory staged under `/run` after dropping privileges |
| A stock client connects with an issued profile | yes, in 1 to 2 s: TLS 1.3, `tls-crypt`, the server name pinned by the profile verified, AES-256-GCM data channel, address 10.89.0.2 |
| Routes and DNS pushed | `0.0.0.0/1` and `128.0.0.0/1` through the tunnel, DNS 198.18.0.1, IPv6 blocked |
| DNS through the tunnel | answered by the gateway with a synthetic address (198.19.x.x) |
| TCP with no Scallion client behind the gateway | closed at once, to the synthetic address and to a public address; `status`: 2 with no circuit (closed), direct fallback never |
| UDP other than DNS, ICMP to the internet | no answer (dropped) |
| `revoke` while the device is connected | the running server used the new list within a second (`status`: list #4, 2 revoked) |
| The revoked device's live session | **kept working.** Each renegotiation (the client was set to renegotiate every 30 s) was refused by the server with `VERIFY ERROR ... certificate revoked`, three in a row, and the tunnel still answered pings 3 min 36 s after the revocation, on the key from before it |
| The revoked device, new connection | refused: `VERIFY ERROR: depth=0, error=certificate revoked`, fatal alert, no tunnel after 20 s of retries |
| Another device of the same gateway, after the revocation | connected in 1 s |
| A new profile for the revoked name | new serial, connected in 1 s |

Two faults the run found, both fixed in the same change:

1. **`openvpn` outlived the gateway.** After `openvpn stop`, the `openvpn`
   server was still running, adopted by init. As root, `openvpn` switches to
   `nobody`, and Linux clears a process's parent-death signal when its user
   changes; the namespace helper died on the stop signal without stopping
   its child. The orphan was in a namespace with no route out, so it could
   carry nothing, but it kept running until killed by hand. The helper now
   takes stop signals itself and stops `openvpn` first (SIGTERM, SIGKILL
   after 3 s). Rootless mode was not affected (`openvpn` keeps its user
   there). Run again with the fixed build, as root, on the same host: no
   `openvpn` process was left after `openvpn stop`, after the gateway was
   killed with SIGKILL, or after SIGTERM sent straight to the helper (the
   gateway then stops too, as it does whenever `openvpn` or the helper
   exits). If the helper itself is killed with SIGKILL as root, `openvpn`
   can still be left behind; that was not tried.
2. **A refused profile still issued a certificate.** `profile --host` with
   a private address is refused (profiles are for public names), but the
   device certificate had already been issued and recorded, so `devices`
   listed a device nobody held a profile for. The host and port are now
   checked first.

Also seen, not changed: `status` counted 3 connections with one client
connected (earlier sessions are counted until they time out), and the host
firewall on the test machine (default deny) dropped the client's packets
until gateway and client were both put in namespaces: an operator has to
open the gateway's port themselves, as the doc says for any service.

Not covered by this run: two machines, the internet, OpenVPN Connect on
iOS or Android, TCP mode, captive portals, roaming, UDP-blocked networks,
traffic through real Scallion circuits behind a real `openvpn` (tested in
one process only, without `openvpn`), rootless mode with a real `openvpn`,
and leak tests on the device side.

## Run of `revoke` ending a live session (2026-12-22, second run)

**Read this first.** As the run above: one host (inference.vienna), one
operator, run by the people who wrote the code. The gateway and two
clients were in three network namespaces joined by veth pairs, not on
separate machines and not over the internet; the gateway ran as root;
nothing was behind its SOCKS5 side. Rootless mode was not run. Not a
security review.

Setup: `c0mpute` built by CI at commit `c08a531a` (static Linux x86_64),
stock OpenVPN 2.6.14 as server and as both clients, UDP. Two devices,
`phone` and `laptop`, each connected from its own namespace and pinged
the gateway's tunnel address five times a second while `phone` was
revoked.

| Check | Result |
|---|---|
| The management interface | `management "<gateway dir>/openvpn-mgmt.sock" unix` and `management-client-user root` in the server configuration; the socket `root:root`, mode 0600, in the gateway's directory (0700); `openvpn` running as `nobody` |
| Listeners | the tunnel port and, inside `openvpn`'s namespace, its own UDP port and the Unix socket. No TCP listener anywhere |
| Another user (`nobody`) connecting to the socket | permission denied |
| `revoke --name phone` with both devices connected | printed `revoked; 1 live session ended`, exit code 0, in 1.06 s |
| The revoked device's tunnel | **last reply 1.05 s after `revoke` started; none after it returned** (28 pings lost from then on) |
| The other device | **50 of 50 replies, none lost**; one connection in its log, no restart |
| Server log | `MANAGEMENT: CMD 'kill scallion-device-phone'`, then that client instance exiting; nothing about any other client |
| The cut client reconnecting | refused: `certificate revoked: CN=scallion-device-phone`; no tunnel |
| `revoke --name phone` again | `revoked; no live session` |
| After `stop` | no `openvpn` process, the socket file removed |

One thing to know: `openvpn` ends the session on the server and does not
tell the client. The device finds out when its own keepalive runs out (up
to two minutes with the pushed settings) or when it next tries to send,
then reconnects and is refused. Its traffic stops at once all the same:
the server no longer has the session.

Not covered: rootless mode, two machines, OpenVPN Connect on a phone, TCP
mode, the "could not end the live session" answer against a real
`openvpn` (unit tested with a stand-in on a Unix socket), and a gateway
with many devices.

## Run over the internet with real circuits (2026-12-25)

**Read this first.** Three hosts, one operator (the project), run by the
people who wrote the code. Not a security review, not a phone, and no
statement about anonymity. Most relays that carried the traffic are the
project's own.

Setup: the gateway in a Docker container on dev2 (USA), as root, with its own
Scallion client; stock OpenVPN 2.6.14 clients in containers on seed.vienna
and inference.vienna (Austria), about 113 ms away. The client's real
interface was captured during each run. Rootless mode was run on
inference.vienna with client and server on that host and no circuits.

| Check | Result |
|---|---|
| UDP, across the internet | connected in 0.6 to 0.9 s |
| TCP mode, from a host whose network drops inbound UDP | connected in 1.1 s; pages loaded |
| Traffic through real circuits | HTTPS and HTTP pages by name; an IP check site showed the exit's address, not the client's or the gateway's (once the exit was the relay on the client's own host, confirmed from the circuit's path) |
| DNS | synthetic answers from the gateway, also for queries sent to 8.8.8.8; `AAAA` empty |
| ICMP, other UDP, IPv6, private and metadata addresses | no answer, or refused |
| Packets the client sent to the internet outside the tunnel | none in the captures |
| `revoke` while connected | `1 live session ended`, last reply before the command returned; the other device lost 0 of 75 pings |
| Gateway killed | the client's requests failed; nothing was sent directly |
| Rootless gateway with a real `openvpn` | started, a stock client connected, DNS answered, `revoke` ended the live session, `stop` left nothing running |

Three faults it found, all fixed in the same change:

1. One failed circuit build, or one exit that refused, failed the app's
   connection. It is now tried on another circuit first.
2. When every pinned guard was waiting after a failure, all requests were
   refused for up to 10 minutes. The longest-rested guard is now tried.
3. The gateway did not start in a container (read-only `/proc/sys`).

Measured on the Scallion client alone, release 0.3.231 against the fixed
build: same host, same time, same pinned guards, a new circuit for every
request, 55 requests each over five sites. **30 of 55 succeeded before, 50 of
55 after.** Median time of the successful ones 5.4 s and 6.1 s, 90th
percentile 26 s and 25 s. New circuits are slow and 5 in 55 still failed.

**Still poor:** a 10 MB download was cut both times it was tried (after 7.5
and 6.1 MB), because a circuit ended mid-stream; open streams are never
moved. Speed was about 100 to 115 KB/s down and 25 to 32 KB/s up. Tracked in
#1008.

Not covered: OpenVPN Connect on iOS or Android, captive portals, roaming
between networks, many devices at once.

## Not done, and why it is not claimed

- No independent security review (#386 item 6) and no tests among
  independent operators: the OpenVPN mode stays **not ready** in `doctor`.
- Tested with stock OpenVPN 2.6 clients across the project's own hosts only
  (above). Not yet tested with OpenVPN Connect on phones; captive portals
  and roaming are untested.
- Sessions are ended by device name, so two profiles issued under one name
  are ended together.
- Circuits are isolated per device (tunnel address), not per application
  or destination, and all devices share the gateway's guards and peer id.
  No traffic-analysis defence.
- The gateway's traffic side is tested in one process against the real
  Scallion SOCKS5 client over three-hop circuits built through three
  in-process relays (`scallion_openvpn::circuit_tests` in `c0mpute-net`):
  TCP by name to an echo server, separate circuits for two tunnel
  addresses, refusal with no eligible exit. That test has no `openvpn`,
  no namespace, no TUN device and no userspace TCP/IP stack in it, and
  runs on loopback only.
- `tls-crypt` uses one key per gateway, not per device (`tls-crypt-v2`).
- Rootless `openvpn` cannot drop privileges (see above).
- TCP connections are cut when the circuit they use fails; they are not
  moved to a new circuit.
- macOS and Windows hosts cannot run the gateway (clients on any platform
  can connect to it).

See [scallion-clients.md](scallion-clients.md),
[scallion-link.md](scallion-link.md) and
[scallion-threat-model.md](scallion-threat-model.md).
