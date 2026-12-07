# DIP 0053: `rtc-relay`, a TURN/STUN relay role for calls

Status: review (2026-12-07)

## What

A node role, `rtc-relay`, that runs a TURN/STUN server (coturn) for WebRTC calls, and an API on c0mpute.com
that hands a signed-in account or an app short-lived TURN credentials for healthy relays. It is what
Pit Call (#753, item 4) needs so two people behind NAT can still talk. Off by default; an operator turns it
on per box.

## Why

About one call in five cannot connect peer to peer (symmetric NAT, strict firewalls, mobile carriers). Those
calls need a relay with a public address. Apps on c0mpute cannot listen on UDP, and nothing on the network
spoke TURN, so Pit Call would have had to rent a TURN service from a vendor.

## What the node runs

- `turnserver` (coturn) as a child of the worker, restarted with backoff when it exits. The worker writes
  its config at every start (`<data dir>/rtc-relay/turnserver.conf`, mode 600). coturn is installed with the
  system package manager when it is missing and the worker is root or has passwordless sudo (the distro unit
  is then disabled so only c0mpute runs it); otherwise `c0mpute rtc-relay doctor` says exactly what to run.
- It listens on `[rtc_relay] port` (3478) over UDP and TCP, and relays on a bounded UDP range
  (`min_port`..`max_port`, 49160-49359 by default). TURN over TLS (`turns:`) runs on `tls_port` (5349) only
  when the operator sets `tls_cert` and `tls_key`.
- The public address comes from the same chain the game-server role uses: `[rtc_relay] public_host`, then
  `[gameserver] public_host`, then the gateway's announce host, then `C0MPUTE_P2P_EXTERNAL`. Private,
  loopback and `.local` names never count. coturn gets `external-ip=<public>/<local>` when the box is behind
  1:1 NAT.

## Credentials, and why the secret never leaves the node

coturn's TURN REST scheme (`use-auth-secret`) checks `username = <expiry>:<account>` and
`password = base64(HMAC-SHA1(secret, username))`. Whoever mints credentials needs the secret; the brief was
that the relay's secret must never travel to the site in plaintext.

We chose a key agreement, so it never travels at all, sealed or not:

1. The node keeps its own X25519 key (`rtc-relay/node.key`, mode 600) and advertises the public half in the
   `rtc_relay` field of its capability ad.
2. c0mpute.com keeps one X25519 key (`RTC_RELAY_SITE_KEY`) and publishes the public half at
   `GET /api/v1/rtc/relay-key`. `c0mpute rtc-relay on` fetches it once and pins it in `[rtc_relay] site_key`.
3. Both sides compute
   `secret = hex(HKDF-SHA256(X25519(node, site), salt "c0mpute-rtc-relay-v1",
   info "turn-secret|<node pub hex>|<site pub hex>|<generation>"))`.
   The node gives it to coturn as `static-auth-secret`; the site uses it to mint credentials.

Why this over the alternatives:

- **A per-relay secret sealed to the site at enrollment** works, but the site then stores one secret per
  relay, enrollment needs a round trip and a place to keep the blobs, and a lost blob means re-enrolling. The
  key agreement gives the same result with nothing stored and nothing sent.
- **The relay signing credentials on request over p2p** keeps the secret on the node too, but puts a p2p
  round trip in front of every call and makes the site a libp2p peer. Credential minting would fail exactly
  when the network is having a bad minute.

Rotation: bump `[rtc_relay] generation` on the node (the generation rides in the ad, and the site derives
for it). A leaked node key affects that relay only. A leaked site key lets the holder mint credentials for
every relay that pinned it, which is the same blast radius as any central credential issuer; rotating it
means publishing a new key and operators re-running `c0mpute rtc-relay on`.

Credentials last 600 s by default (60 to 3600). Each relay has its own secret, so a caller gets one
credential per relay.

## How clients get credentials

`POST /api/v1/rtc/credentials` (or `GET` with query parameters), with a browser session, a full API key, or
an OAuth key with the new `call` scope (`inference` is also accepted, since Pit Call already holds it).
Body: `ttl` (seconds), `region` (prefer relays with that label), `limit` (1-4, default 2). Answer:

```json
{
  "ice_servers": [
    { "urls": ["stun:turn1.example.com:3478"] },
    { "urls": ["turn:turn1.example.com:3478?transport=udp", "turn:turn1.example.com:3478?transport=tcp"],
      "username": "1765100000:acct_123", "credential": "..." }
  ],
  "relays": [{ "node": "ab12cd34", "host": "turn1.example.com", "port": 3478, "load": 0.04, "username": "...", "credential": "..." }],
  "ttl": 600,
  "expires_at": 1765100000
}
```

`ice_servers` goes straight into `new RTCPeerConnection({ iceServers })`. With no healthy relay the lists are
empty and `note` says so; the call can still try a direct path. 240 mints per account per hour.

## Discovery, health and capacity

The node advertises `c0mpute:role:rtc-relay`, and an `rtc_relay` object in its capability ad, only while
coturn is running and answered a STUN Binding request on its port within the last three minutes (checked a
few seconds after start, then every minute). The object carries `host`, `port`, `tls_port`, `key`, `gen`,
`realm`, `region`, `allocations`, `max_allocations`, `bps` (last minute), `capacity_bps` and
`session_kbps`. Allocations are counted from coturn's log (`ALLOCATE processed, success` / `closed`),
bandwidth from its usage lines.

Status aggregators re-validate the object (public host, valid ports, 64-hex key, numbers only) and pass it
on `GET /nodes` rows as `rtc_relay`. The site reads every aggregator, keeps relays heard within three
minutes, skips any at 90% of allocations or bandwidth, and orders the caller's region first, then the least
loaded. "Near the caller" is the region label today; there is no geolocation.

## Receipts and billing

coturn logs `session <id>: usage: realm=<r>, username=<u>, rp=, rb=, sp=, sb=` with the counts since that
session's previous usage line (coturn resets its counters after each one; it prints one every 4096 packets
and when the session closes, and only with `verbose` on, which the generated config sets). The node sums `rb + sb` per account (the client side covers every relayed
byte once; `peer usage` lines are not counted), and once a minute signs one receipt per account it relayed
for, like `live.relay` does per stream:

```json
{ "t": "call_relay", "v": 1, "peer": "<relay peer id>", "acct": "<32 hex>", "bytes": 1234567,
  "epoch": 29416666, "generation": 1, "sig": "<ed25519 over the fields>" }
```

It is gossiped on `c0mpute/jobs/call.relay`. `acct` is `HMAC-SHA256(secret, "acct|<account>")` cut to 32 hex,
so the gossip does not say who called: only the relay and the site, which both hold the secret, can link it.
Bytes are cut on the node to what its caps allow in a minute, and on aggregators to the protocol ceiling
(20 Mbit/s per session, both ways, 8 sessions per account). Aggregators check the signature against the
sending peer, drop replays and receipts older than ten minutes, and file each as a credited `call.relay` job
(`call:<acct>:<node>:<epoch>`) at `paid_usd = 0`. Market settlement (DIP 0050) never charges `call.relay`.

`call.relay` is already a `BILLING_KINDS` kind (#780), so an app can charge its users for relay minutes it
tracks itself through `POST /api/v1/billing/charge`. Charging per account from receipts, and paying relays,
is the next step and needs its own price; nothing charges or pays relay minutes yet.

## Abuse limits

- **No open relay.** Every allocation needs a credential minted from the relay's secret, and credentials
  come only from the site, to an authenticated account or app key. No anonymous TURN, no `no-auth`, no
  static users.
- **Nowhere private.** `denied-peer-ip` covers `0.0.0.0/8`, `10/8`, `100.64/10` (CGNAT), `127/8`,
  `169.254/16` (link-local, including 169.254.169.254 cloud metadata), `172.16/12`, `192.0.0/24`,
  `192.0.2/24`, `192.88.99/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224/3`
  (multicast and reserved), `::1`, `64:ff9b::/96`, IPv4-mapped IPv6, `100::/64`, `2001::/23`,
  `2002::/16` (6to4), `fc00::/7` (ULA, including `fd00:ec2::254`), `fe80::/10` and `ff00::/8`. Also
  `no-multicast-peers`, `no-loopback-peers` and `no-tcp-relay` (no RFC 6062 TCP to arbitrary hosts). coturn refuses the unspecified address `::` as a peer by itself; a `denied-peer-ip=::` line would deny every peer, because coturn reads an all-zero range bound as open. The
  relay's own public address is not denied: when both callers relay through the same server, each one's
  peer is the other's relayed address on this host. With no TCP relay, only UDP reaches it, exactly as from
  anywhere on the internet; an operator should not run UDP services on that address they would not expose.
- **Bandwidth and quotas.** `max-bps` per session (`max_kbps_per_session`, 4 Mbit/s, capped at 20),
  `bps-capacity` for the whole relay (`capacity_mbps`, 100), `user-quota` allocations per account (4,
  capped at 8), `total-quota` (`max_allocations`, 100), `max-allocate-lifetime=3600`.
- **Short credentials.** 10 minutes by default, an hour at most, and 240 mints per account per hour.
- **Quiet.** `no-cli`, `no-rfc5780`, `no-stun-backward-compatibility`, `no-software-attribute`; logs go to
  the worker, not to disk.

## What it does not do

- It does not carry anything but TURN/STUN: no TCP relay, no TURN to private addresses, no relay for
  anything other than calls with a credential.
- It does not see call content. WebRTC media is DTLS-SRTP end to end; the relay forwards ciphertext.
- It does not geolocate callers, charge accounts, or pay relays yet (see Receipts and billing).
- It does not get a TLS certificate for `turns:` by itself; the operator supplies one.
- It does not run on any box unless its operator turns it on.

## Operating it

```sh
c0mpute rtc-relay on --public-host turn.example.com --region eu   # pins the site key, adds the role
c0mpute rtc-relay doctor                                          # what is missing
c0mpute rtc-relay setup                                           # install coturn (root or sudo -n)
# open UDP+TCP 3478 and UDP 49160-49359, then restart the worker
c0mpute rtc-relay status
c0mpute rtc-relay credential            # a test credential minted with this relay's own secret
# from another machine (coturn's test client):
turnutils_uclient -y -c -m 1 -n 20 -u '<username>' -w '<password>' -p 3478 turn.example.com   # two allocations relay to each other
turnutils_uclient -c -m 1 -e 127.0.0.1 -n 1 -u '<username>' -w '<password>' -p 3478 turn.example.com  # must fail: 403 Forbidden IP
```

The site needs `RTC_RELAY_SITE_KEY` (32 random bytes, hex): `openssl rand -hex 32`.
