# Scallion OpenVPN entry gateway (experimental)

**Status:** EXPERIMENTAL, off by default, Linux only, not production-ready.
It has had no independent security review and has not been tested with
stock clients across independent hosts. It is **not a VPN product** and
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
gateway's operator. All clients of one gateway share its circuits.

## Turning it on (operator)

```sh
c0mpute scallion openvpn on [--port 1194] [--proto udp|tcp]
c0mpute scallion openvpn serve          # foreground; Ctrl-C or `openvpn stop`
c0mpute scallion openvpn profile --host gw.example.org --name phone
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
There is no revocation list yet: certificates expire, and `reset` replaces
the CA, which disconnects every device for good.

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
`server.key` and `tls-crypt.key` into `<data dir>/scallion-openvpn/openvpn`
(mode 0700, files 0600) and points the server configuration there. The CA
key (`pki/ca.key`, 0600) is never copied and the configuration never names
the PKI directory. Run as root, the configuration adds `user nobody` and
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
own stream and circuit limits apply on top.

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

## Not done, and why it is not claimed

- No independent security review (#386 item 6) and no multi-host leak or
  chaos tests (#386 item 5): the OpenVPN mode stays **not ready** in
  `doctor`.
- Not yet tested end to end with stock OpenVPN Connect on phones across
  independent hosts; captive portals, roaming and UDP-blocked networks are
  untested.
- No certificate revocation list; no per-client circuit isolation (all
  devices share the gateway's circuits); no traffic-analysis defence.
- `tls-crypt` uses one key per gateway, not per device (`tls-crypt-v2`).
- Rootless `openvpn` cannot drop privileges (see above).
- TCP connections are cut when the circuit they use fails; they are not
  moved to a new circuit.
- macOS and Windows hosts cannot run the gateway (clients on any platform
  can connect to it).

See [scallion-clients.md](scallion-clients.md),
[scallion-link.md](scallion-link.md) and
[scallion-threat-model.md](scallion-threat-model.md).
