# Call relays (`rtc-relay`)

A node with a public address can relay WebRTC calls that cannot connect peer to peer: it runs coturn
(TURN/STUN) under the worker, and c0mpute.com hands callers short-lived credentials for it. Off by default.
Design, trust model and abuse limits: [DIP 0053](../dips/0053-rtc-relay.md).

## Run a relay

You need a public IP (or a DNS name for one) and these ports open to the internet:

| Port | Protocol | What |
|------|----------|------|
| 3478 (`[rtc_relay] port`) | UDP and TCP | STUN and TURN |
| 49160-49359 (`min_port`-`max_port`) | UDP | relayed media |
| 5349 (`tls_port`) | TCP | TURN over TLS, only with `tls_cert` + `tls_key` |

```sh
c0mpute rtc-relay on --public-host turn.example.com --region eu
c0mpute rtc-relay doctor
c0mpute rtc-relay setup        # installs coturn if missing (root or passwordless sudo)
sudo systemctl restart c0mpute-worker   # or: c0mpute worker start
c0mpute rtc-relay status
```

`on` fetches c0mpute.com's relay key (`GET /api/v1/rtc/relay-key`), pins it in `[rtc_relay] site_key` and adds
the `rtc-relay` role. The worker installs coturn itself when it can (root or `sudo -n`; the distro's own coturn
service is disabled so only c0mpute runs it), writes `<data dir>/rtc-relay/turnserver.conf`, starts it, and
advertises the relay once it answers STUN on its port. `off` removes the role.

If you skip `--public-host`, the relay uses `[gameserver] public_host`, then `[gateway] announce`, then
`C0MPUTE_P2P_EXTERNAL`.

### Settings

```toml
roles = ["...", "rtc-relay"]

[rtc_relay]
public_host = "turn.example.com"
port = 3478
min_port = 49160
max_port = 49359
max_allocations = 100        # allocations at once
user_quota = 4               # allocations per account (max 8)
max_kbps_per_session = 4000  # each way (max 20000)
capacity_mbps = 100          # whole relay
region = "eu"
generation = 1               # bump to rotate the relay secret
# tls_cert = "/etc/ssl/turn.pem"
# tls_key = "/etc/ssl/turn.key"
# binary = "/usr/bin/turnserver"
# auto_install = true        # C0MPUTE_RTC_RELAY_AUTO=0 turns it off
```

### Check it from outside

```sh
c0mpute rtc-relay credential    # on the relay: a test credential from its own secret
# on another machine with coturn's test tools:
turnutils_stunclient -p 3478 turn.example.com
turnutils_uclient -y -c -m 1 -n 20 -u '<username>' -w '<password>' -p 3478 turn.example.com
turnutils_uclient -c -m 1 -e 127.0.0.1 -n 1 -u '<username>' -w '<password>' -p 3478 turn.example.com   # must be refused (403)
```

Keep `-c -m 1`: one account may hold `user_quota` (4) allocations, and `turnutils_uclient` by default opens
5 clients with an RTCP allocation each. Past the quota the relay answers `486 Allocation Quota Reached`, and
the allocations made before that stay held until their lifetime ends (about 13 minutes for the test
client), so every run for the same account is refused until then. Another account name
(`c0mpute rtc-relay credential --account test2`) has its own quota.

## Use relays from an app

`POST https://c0mpute.com/api/v1/rtc/credentials` with `Authorization: Bearer <key>`: a full API key, or an
OAuth key with the `call` scope (`inference` also works). Body (all optional): `{"ttl": 600, "region": "eu",
"limit": 2}`.

```js
const r = await fetch("https://c0mpute.com/api/v1/rtc/credentials", {
  method: "POST",
  headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
  body: JSON.stringify({ ttl: 900 }),
}).then((r) => r.json());
const pc = new RTCPeerConnection({ iceServers: r.ice_servers });
```

Each relay has its own secret, so each TURN entry in `ice_servers` has its own `credential`. Ask again
before `expires_at`. When no relay is healthy the list is empty and `note` says so.

Relay minutes are free today. Relays gossip signed `call.relay` receipts per account per minute (accounts
appear only as a tag), credited at $0 on `/jobs`; `call.relay` is in `BILLING_KINDS` for apps that charge
for relay time themselves.

## The site

`RTC_RELAY_SITE_KEY`: 32 random bytes as hex (`openssl rand -hex 32`), in the deployment's secrets. Without
it `/api/v1/rtc/relay-key` and `/api/v1/rtc/credentials` answer 503. Changing it invalidates every relay's
pinned key: operators run `c0mpute rtc-relay on` again.
