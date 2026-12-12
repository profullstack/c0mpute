# 3. What a node sells

A c0mpute node does not sell "compute" in the abstract. It advertises **roles**, each a kind of job it will bid on, and buyers' jobs are auctioned to nodes that advertise the right role. Knowing which roles exist, which are on by default, and which actually pay today is the difference between a node that earns and a node that only runs.

## The roles

Since December 2026 the default role set depends on the machine's total RAM, so a small box no longer tries to run work it cannot finish:

- **Every machine:** storage, hosting, live-stream relay, workflow-step, crawl, mailbox and dbml.
- **4 GiB of RAM and up:** adds tts, stt, ocr, embed and captcha.
- **8 GiB and up:** adds inference, model-host, diffusion, music, video and render, plus transcode when `ffmpeg` is installed.

A machine whose RAM cannot be read gets everything. An explicit `--roles` list always wins.

| Role | What the node does | On by default? |
|---|---|---|
| inference (`infernet.inference`) | Chat completions from a local Ollama or llama.cpp runtime it installs and sizes to your RAM or GPU | 8 GiB and up |
| model-host | Embeddings, reranking and extraction models for the `/models` API | 8 GiB and up |
| tts, stt | Speech synthesis (Kokoro, Piper, Pocket) and transcription (faster-whisper), on CPU | 4 GiB and up |
| ocr, embed, captcha | Text from images, embeddings, captcha work | 4 GiB and up |
| workflow-step | JMESPath transforms and guarded outbound HTTP calls for automation tools such as meshhook | yes |
| crawl (`crawl.fetch`) | Fetch one public web page from your connection for a buyer (static GET, robots.txt honoured, private addresses refused) | yes |
| mailbox, dbml | Mailbox relay work; DBML schema validation and conversion calls | yes |
| diffusion | Image generation | 8 GiB and up, where it fits |
| music | Song generation (ACE-Step) | 8 GiB and up, where it fits |
| video | Video generation (Wan 2.2) in a runner container | 8 GiB and up, on NVIDIA nodes that can run it |
| storage, hosting | Hold encrypted shards and other people's static sites (three copies, self-healing) | yes (opt out with `--no-storage`, `--no-hosting`) |
| live-stream relay | Relay HLS live segments | yes (opt out with `--no-live`) |
| transcode | FFmpeg video and audio transcodes | 8 GiB and up, with `ffmpeg` |
| render | Blender frames on CPU or GPU | 8 GiB and up, when `blender` is installed |
| gateway, verifier | Serve the network's HTTP surfaces; check other nodes' work | when configured |
| apps | Run other people's backend containers and account databases (three copies, one primary) | **opt-in**, needs Docker and the egress guard |
| containers | Build and run containers for trusted buyers | **opt-in** |
| text train | LoRA fine-tunes for buyers | **opt-in** |
| rtc-relay | TURN relay for calls and screen shares | **opt-in**, needs a public IP |
| crack | Authorised password-audit jobs, no network | **opt-in**, needs a signed authorisation |
| exec, rent | Shells, sandboxes and desktops | house hosts only (see below) |
| gameserver | Minecraft, Factorio, Valheim servers sold by sealed-bid auction | when configured |

`c0mpute worker status` (or `c0mpute status`) lists exactly what your node advertises and, for anything it does not, why.

## What pays today

Be precise about this, because it decides whether renting hardware can ever make sense:

- **Paid inference pays.** Buyers on c0mpute.com and Infernet pay per token from a prepaid balance. The operator keeps 95% and the payout goes through CoinPay to the address you set (Chapter 7). Answers from a buyer's fine-tuned adapter (`ft:<base>:<job>`) are billed the same way, at the base model's price.
- **Live relays pay.** $0.01 per GB carried, metered every 60 seconds, 95% to the relay. Free-tier streams pay nothing.
- **A few small lanes pay.** dbml calls ($0.001 per successful call after the buyer's first 10 a day), model-host calls (embeddings $0.02, rerank $0.03, extraction $0.05 per million input tokens) and account databases on `apps` holders (billed hourly from 2026-12-04; only holders listed on a gateway are paid). Each pays the serving node 95%.
- **Free and anonymous inference pays nothing.** The free tier is still open to users, and your node may serve those jobs, but since 2026-11-05 a free job credits the node $0.
- **Market settlement is built but gated.** Market jobs pay 95% when the network has it switched on, capped at $25 a job and $50 per buyer-hour; the buyer must be a linked node with a balance, and house-account buyers close unpaid.
- **Scallion relays pay** since release 0.3.193. Scallion users get 10 GB a month free, then pay $0.05 per GB. Each paid GB is split over the circuit's hops by share (guard 1, middle 1, exit 2), so on a three-hop circuit the guard and the middle each earn $0.0125 per paid GB and the exit $0.025, less the 5% house fee. Free gigabytes pay nobody.
- **Not paying yet:** storage payouts, hosting settlement, other apps, rtc-relay minutes and mining.
- **Rentals are house sales** on Profullstack's own hosts. They do not pay community operators.

So for Part Two, the lanes where a rented machine can earn outside money in December 2026 are **paid inference** and, much smaller, live relays, Scallion relays and the per-call lanes. Their size is whatever outside buyers spend. Everything else your node does is useful work for the network, not income.

## Every lane, and who gets paid (December 2026)

| Lane | Price | Who is paid | Status |
|---|---|---|---|
| Chat inference, adapter answers | posted per-token price | serving node 95% | live |
| Live-stream relay | $0.01 per GB | relay 95% | live |
| dbml calls | $0.001 per call (10 a day free) | serving node 95% | live |
| Model hosting (embed, rerank, extract) | $0.02 / $0.03 / $0.05 per 1M input tokens | serving node 95% | live |
| Account databases on `apps` | $0.01 CPU-h, $0.002 RAM GiB-h, $0.004 disk GiB-month, $0.01 egress GiB | holder 95% | live |
| Market jobs, LoRA training | the job's price | node 95% | built, switched on by the network |
| Other apps, storage, hosting settlement, rtc-relay | | | not paid yet |
| Mining (`c0mpute mine on`) | | | no earnings credited yet |
| Scallion relaying | $0.05 per paid GB, split guard 1 : middle 1 : exit 2 | each relay hop, 95% of its share | live since 0.3.193, experimental |
| Shell, desktop, VM desktop, browser, W3BS box, exec, sandboxes, builder, marketer, dbadmin, rent-a-GPU, managed fine-tuning, house lane | | Profullstack | house hosts only |
| Rent-a-mac on a peer Mac | 2x host cost a day (default $12) | Mac owner, minus the house fee | waitlist only, nothing sold yet |
| x402 fees from AI and SEO crawlers on sites you host | `price_cents`, default $2 day pass | your own CoinPay wallet | opt-in, `[x402] enabled = true` |

Linux rentals and exec go only to hosts on the network's allowlist or nodes linked to Profullstack admin accounts. If you are a community operator, the operator script's rent, vm and exec services will not bring you orders; install it with `--services ai,storage,hosting` (Chapter 4).

## The sealed-bid auction

When a buyer submits a job, nodes that serve it send bids (price, estimated time, load, benchmark, GPU, model). The buyer's client ranks them: not overloaded first, the requested model before smaller alternatives, GPU before CPU, then by expected time, then the least recent winner, then benchmark. The award is a weighted draw among the near-best bids. For chat, near-best means within 1.5x of the top bid's time. For patient work (everything that is not chat) it means within 6x. Since December 2026 the draw also weighs price: each bid's weight is the cheapest bid's price divided by its own, floored at 0.25, so a bid at twice the cheapest price has half the odds and nobody drops below a quarter.

Three consequences for an operator:

1. **Speed gets you into the draw; price sets your odds inside it.** A slow chat bid never reaches the draw, however cheap. Among near-best bids, the cheaper one wins more often.
2. **Capacity matters.** A node bids only while it has a free slot. More concurrent slots (Chapter 5) means more bids.
3. **Being a "recent winner" costs you a little weight**, so many similar nodes split demand instead of one taking it all. More nodes serving the same model means less each.

Paid inference routed through Infernet uses a similar idea: candidates are ranked by expected finish time, then a score-weighted draw among the top group.
