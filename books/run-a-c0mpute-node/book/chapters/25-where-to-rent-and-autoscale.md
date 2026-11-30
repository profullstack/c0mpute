# 15. Where to rent, and autoscaling rented nodes

## Comparing offers

Use **r4ck.dev**, a search engine over server and GPU offers across providers ("rtx 3090 under $0.15/h", "4 vcpu 8gb under $10 in germany"). It shows each offer's price, provider and price history, and can rank the cheapest matches. c0mpute's `/estimates` page reads its rents from the same source.

What to look for beyond the price:

- **VRAM for the model you will serve.** 12 GB is the floor for the house 9B model; 24 GB gives room for more concurrency and bigger models.
- **Reliability.** A cheap host that drops your box mid-job loses you the job and the buyer's trust. Vast shows a reliability score; set a floor (0.98 is a sensible start).
- **Disk billing while stopped.** On Vast a stopped instance still bills its disk, and its GPU can be rented by someone else while stopped, so a restart can fail.
- **How you pay.** Several providers take crypto only as **prepaid** credit, with no automatic billing. When the credit runs out, every box stops.

## Providers c0mpute's autoscaler knows (November 2026)

| Provider | Stop and start | Notes |
|---|---|---|
| Vast.ai | yes | Prepaid credit (crypto via BitPay or Crypto.com). Stopped boxes bill disk. `[node.replace]` and `[[pool]]` rent new boxes automatically |
| SaladCloud | yes | Container group stop and start |
| Thunder Compute | status only | No native stop (only snapshot and delete) |

Other providers you can rent from by hand and run a node on: RunPod, Lium (a Bittensor-based GPU market that was rolling out USDC top-ups over x402 in late 2026), Clore.ai, and any VPS. The autoscaler does not manage those; you stop them yourself.

## Setting up a rented node

On the rented box, install the node exactly as in Part One, with your enrollment token so it joins your fleet, a name that says it is rented, and a tag:

```sh
curl -fsSL https://c0mpute.com/install.sh | sh -s -- --enroll c0e_... --name vast-3090-a
c0mpute fleet tag <node> --set vast,rented
```

Keep the node's `identity.key` somewhere safe off the box. If the box is replaced, the new one can carry the same identity (and reputation) instead of starting over.

## Autoscale: stop paying for idle hours

`c0mpute autoscale` stops a rented node when the network has no work for it and starts it again when jobs for its models are waiting. Run it on an always-on machine **you own**, never on the rented box (something awake has to start it). Your provider API key stays on that machine in a 0600 file and is never sent to c0mpute.com.

```sh
c0mpute autoscale init      # writes ~/.config/c0mpute/autoscale.toml (0600)
c0mpute autoscale once      # one decision per node, then exit
c0mpute autoscale status    # each node: state, idle time, demand, what stopping saved
c0mpute autoscale run       # keep deciding, every minute
```

A node entry:

```toml
report = true                # show state on c0mpute.com/dashboard/nodes (needs C0MPUTE_API_KEY)

[[node]]
name = "vast-3090-a"
provider = "vast"
instance = "12345678"
node = "abcd1234"            # board id or peer id
models = ["eriktonon/qwen3.8-uncensored:9b"]
api_key_file = "~/.config/c0mpute/vast.key"
idle_minutes = 20
min_run_minutes = 15
boot_timeout_minutes = 8
dry_run = true               # watch first: log what it would do, never act

[node.replace]               # Vast: rent a replacement if a start never comes up
max_usd_per_hour = 0.12
gpus = ["RTX 3060", "RTX 3070", "RTX 4060 Ti"]
min_gpu_ram_gb = 12
min_reliability = 0.98
identity_file = "~/.config/c0mpute/node-identity.key"   # keep the node id across replacements
onstart_file = "~/.config/c0mpute/vast-onstart.sh"
```

It **stops** a node only when it has had no job for `idle_minutes`, nothing is in flight, the network has no waiting or recent demand for its models, and it has run at least `min_run_minutes`. It **starts** a stopped node as soon as the network has offers for its models. A start that has not come up within `boot_timeout_minutes` is an error; with `[node.replace]` it rents the cheapest matching offer at or below your price cap, boots it, and destroys the old one only after the new one serves. Nothing above your cap is ever rented.

The demand signal is public: `GET https://c0mpute.com/api/v1/autoscale/signal?node=<id>&models=a,b`. It merges every status aggregator's view of offers, accepts and receipts on the network, so it covers buyers everywhere, not only c0mpute.com.

::: rule
**Rule: run every new autoscale entry with `dry_run = true` for at least a day.** Read the log. Make sure it would have done what you expect before you let it touch your card.
:::

## Pools: rent extra boxes only while jobs wait

A `[[node]]` is a box you already rent. A `[[pool]]` rents **extra** Vast boxes for its models only while jobs keep waiting, and **destroys** them when they go idle (a stopped Vast box still bills disk, a destroyed one does not):

```toml
[[pool]]
name = "9b-burst"
models = ["eriktonon/qwen3.8-uncensored:9b"]
api_key_file = "~/.config/c0mpute/vast.key"
max_nodes = 2              # never more than this many pool boxes at once
max_usd_per_day = 3        # hard cap per UTC day for the whole pool
scale_out_waiting = 2      # jobs waiting with no taker...
scale_out_minutes = 3      # ...for this long, then rent one
idle_minutes = 15
min_run_minutes = 15
boot_timeout_minutes = 15
payback_multiple = 5       # rent only while 7d outside earnings >= 5x (7d rent + a week of the new box)
dry_run = true

[pool.rent]
max_usd_per_hour = 0.12
gpus = ["RTX 3060", "RTX 3070", "RTX 4060 Ti"]
min_gpu_ram_gb = 12
image = "nvidia/cuda:12.4.1-runtime-ubuntu22.04"
onstart_file = "~/.config/c0mpute/vast-onstart.sh"
```

One box boots at a time, the next only after it serves. Each pool slot keeps its own node identity across rentals. When the day's spend reaches the cap, every pool box is destroyed until the next UTC day.

`payback_multiple` is the most important line in the file. It ties renting to **earnings from other buyers** (not your own traffic) over the trailing 7 days. Set it, and the pool simply does not rent while outside demand is not there.

## Run it as a service

```ini
# ~/.config/systemd/user/c0mpute-autoscale.service
[Unit]
Description=c0mpute autoscale
After=network-online.target

[Service]
EnvironmentFile=-%h/.config/c0mpute/autoscale.env   # C0MPUTE_API_KEY=... (0600)
ExecStart=%h/.c0mpute/bin/c0mpute autoscale run
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
```

```sh
systemctl --user enable --now c0mpute-autoscale
loginctl enable-linger $USER
journalctl --user -u c0mpute-autoscale -f
```
