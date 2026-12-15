# 5. Roles and configuration

## Choosing roles

With no `--roles`, the worker serves the roles in your config plus a default set sized to the machine's RAM (Chapter 3): storage, hosting, live-stream, workflow-step, crawl, mailbox and dbml everywhere; speech, ocr, embed and captcha from 4 GiB; inference, model-host and the media roles from 8 GiB. Disk provider work and the live relay stay on unless you turn them off.

Pick roles explicitly when you want a machine to do one thing well:

```sh
c0mpute worker start --roles tts,stt                 # speech only
c0mpute worker start --roles storage --no-live       # a disk box
c0mpute worker start --roles storage,tts,stt,apps    # add opt-in app hosting
c0mpute worker start --gpu                           # advertise the GPU
c0mpute worker start --no-storage --no-hosting       # no disk provider work
```

A running worker picks up config changes on restart: `systemctl --user restart c0mpute-worker`.

## The config file

`~/.config/c0mpute/config.toml` holds everything. A few sections you will touch:

```toml
roles = ["storage", "gateway", "verifier", "tts", "stt", "live-stream"]
update_auto = true                 # self-update (signature-checked)

[pricing]
mode = "dynamic"                   # or "fixed"
min_usd = 0.001                    # never bid under this per job

[storage]
enabled = true
price_usd_per_gib_month = 0.004

[inference]
auto_install = true                # provision Ollama / llama.cpp by itself
min_ram_gb = 8
min_free_disk_gb = 5
# max_concurrent = 2               # override the detected parallel slots

[private]
enabled = false
buyers = []

[apps]
egress_guard = true
require_egress_guard = true
```

## Disk share

Every node shares disk for storage and hosting. By default that is the whole disk minus 20 GiB kept free; pick a fixed amount instead:

```sh
c0mpute disk                       # what is shared and what uses it
c0mpute disk share 500GiB          # or: auto
c0mpute storage status             # copies held, and whether you are over the cap
c0mpute hosting release --keep-gib 200   # hand hosted copies back down to this size
c0mpute hosting money              # what hosting earned and spent
```

The setting lives in `[disk] share_bytes`. Seeding gets at most a quarter of the share. `c0mpute fleet disk --share 500GiB` sets it across your fleet.

## Opt-in roles and settings

```sh
c0mpute rtc-relay on --public-host relay.example.com   # TURN relay; needs a public IP
c0mpute crawl adult on                # adult crawl and screenshot jobs (off by default)
c0mpute crack on                      # authorised password audits only, no network
c0mpute scallion relay off            # stop relaying Scallion traffic (on by default)
```

Apps run each owner's container in a Kata VM where the host supports it: `[apps] isolation = "auto"`, `"vm"` or `"container"`, and `sudo sh scripts/install-kata.sh` to add Kata. `[moderation]` can point at labelers so your node refuses labelled sites (off by default).

## Models

**House models** are on by default: the node pulls the models Infernet publishes at `infernetprotocol.com/house-models.json` that fit its RAM and leave 10% of the disk free. Uncensored house models are served only if you opt in.

```sh
infernet house-models off             # stop serving house models
infernet house-models cap 40          # cap their disk use in GB
infernet house-models uncensored on   # opt in to the uncensored ones
c0mpute pool                          # live nodes per model
c0mpute pool qwen                     # just the qwen models
```

Models you pulled yourself are never removed. If an Ollama or another OpenAI-compatible runtime already answers on `127.0.0.1:11434`, or `[inference] url` in config.toml (or `C0MPUTE_INFERENCE_URL`) points at one, the worker serves its models instead of installing its own. Add `roles_only = true` with `roles = ["inference"]` so no other role uses that GPU.

**Which model to serve is a business decision.** A node earns only on models buyers ask for and pay for. Look at `/api/v1/pricing` on infernetprotocol.com: every model's current price, how many providers serve it, how busy they are, and why the price is what it is. A model with many idle providers is priced down; a scarce one gets a boost.

## Concurrency

A node bids only while it has a free slot. The worker reads how many requests your runtime really runs in parallel (llama-server's slots, Ollama's `OLLAMA_NUM_PARALLEL`, or 1) and logs `inference: concurrent answers`. The house GPU Ollama runs 2 at once, 4 on cards with 20 GiB or more. CPU-only boxes answer one at a time. Override with `C0MPUTE_INFERENCE_CONCURRENCY=N` or `[inference] max_concurrent = N`, but only if the hardware really keeps up: a slow answer loses the next auction.

## Pricing your bids

```sh
c0mpute pricing                    # your listing on c0mpute.com/market
c0mpute pricing set --dynamic --min 0.002
c0mpute pricing set --fixed 0.01   # always ask this per job
```

Dynamic (the default) learns the price that has been winning, undercuts it while your node is idle, and asks more as its queue fills; it never goes under `--min`. New nodes default to a $0.001 minimum per job. Because the auction now weighs price among near-best bids (Chapter 3), a lower ask raises your odds; it does not rescue a slow node.

Paid inference has its own per-model price, set through Infernet, in USD per million output tokens:

```sh
infernet price list                          # every model you serve, its price, and the allowed band
infernet price set qwen3:4b --out 0.20       # input defaults to a quarter of output
infernet price unset qwen3:4b                # back to the network price
```

Your price wins over the network's as long as it sits inside the allowed band (in November 2026, $0.005 to $2 per million tokens for operator prices). Part Two (Chapter 13) is about what number to put there.

## Private mode

If you want your machines to work only for you:

```sh
c0mpute private on
c0mpute private allow 12D3KooW...    # let another of your machines hire this one
c0mpute private off
```

A private node bids only on jobs signed by an identity on the same machine or a peer you allowed, stops advertising on the public board, and does not register with Infernet as a public provider. Job offers still travel the gossip network, so keep secrets out of job specs.
