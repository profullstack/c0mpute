# c0mpute cloud desktop

Rent a Linux desktop (Debian + Xfce) on a c0mpute worker by the day, $5/day by
default, and reach it with VNC over the c0mpute network. Open it on a phone or
in any browser with the c0mpute.com/desktop app, or end to end with any VNC
client through `c0mpute desktop connect`.

## Rent one

```sh
curl -fsSL https://c0mpute.com/install.sh | sh
c0mpute desktop rent --days 1                       # 4 GB RAM, 2 CPUs, 1280x800
c0mpute desktop rent --days 3 --resolution 430x932  # portrait, sized for a phone
```

`rent` prints:

- a link, `https://c0mpute.com/desktop#d=...`. Open it on any device and tap
  connect. The app is a PWA: "Add to Home Screen" installs it as its own app.
- the VNC password, and the `connect` and `stop` commands.

Other commands:

| command | what it does |
| --- | --- |
| `c0mpute desktop ls` | desktops rented from this machine, with time left |
| `c0mpute desktop link <id>` | print the app link again |
| `c0mpute desktop connect <id> [--listen 127.0.0.1:5901]` | forward a local port, then `vnc://127.0.0.1:5901` |
| `c0mpute desktop stop <id>` | end it early; its files are wiped |

Flags for `rent`: `--days` (1-30; a worker sets its own limit, 7 by default),
`--ram 4g`, `--cpus 2`, `--resolution WxH`, `--max-price` (default $5 x days)
and `--worker <peer id>` (repeatable).

## How it travels

```
VNC client --TCP--> c0mpute desktop connect ==libp2p (Noise)==> worker --127.0.0.1--> desktop
browser ==wss==> gateway /desktop/v1/ws ==libp2p (Noise)==> worker --127.0.0.1--> desktop
```

- The desktop's VNC port is published on the worker's loopback only. Nothing
  about a desktop is reachable from the internet, and the worker needs no
  public address and no open port.
- The way in is the libp2p protocol `/c0mpute/desktop/1`. The client sends one
  hello line (desktop id + access token). The worker checks `sha256(token)`
  against the access hash in the start spec, then pipes the stream into VNC.
- `connect` is end to end: the stream is Noise-encrypted to the worker's key.
- The browser app cannot speak libp2p, so it uses a gateway. The connection is
  TLS to the gateway, then Noise from the gateway to the worker. The gateway
  relays the VNC bytes, so it could read them. The token is sent inside the
  WebSocket, never in a URL.

## Secrets

- **Access token.** The link carries it. Anyone with the link can use the
  desktop until it ends, so keep it private. The link's secrets sit after
  `#`, which browsers never send to a server.
- **VNC password.** Sealed to the winning worker after the auction
  (X25519 -> HKDF -> AES-GCM). It is never in the public offer.
- **Stop token.** Stays on the machine you rented from. It is never in a link.

## When it ends

The desktop runs under `timeout <rental>` with `--init` and `--rm`, so it
stops at the end even if the worker is offline then. The worker's sweep
removes the container and its home volume. Nothing is kept.

## Run desktops on your node

```sh
c0mpute worker start --roles inference,desktop
```

The role is opt-in and needs docker. The worker pulls the pinned image
(`consol/debian-xfce-vnc`, multi-arch index digest) at start.

```toml
[desktop]
max_desktops = 2         # at once
max_total_ram_gb = 0     # 0 = half the box
max_days = 7             # longest rental taken
usd_per_day = 5.0        # offers capped below days x this are skipped
port_min = 25900         # loopback ports for the desktops' VNC servers
port_max = 25999
```

Each desktop gets `--memory`/`--memory-swap` equal to its RAM, `--cpus`,
`--pids-limit 2048`, `--cap-drop ALL` and `no-new-privileges`. The desktop
itself runs as uid 1000 inside the container. `c0mpute status` shows the role
as serving once docker works and the image is pulled.

## Limits

- Payment is the auction price, as with game servers: workers refuse offers
  below their per-day floor. Renting from the website with a c0mpute balance
  is not built yet; today you rent from the CLI.
- A desktop lives on one worker. If that worker goes down, the desktop is
  gone. There is no failover and no backup.
- A gateway carries up to 64 browser sessions at once, and a desktop takes up
  to 8 sessions.
