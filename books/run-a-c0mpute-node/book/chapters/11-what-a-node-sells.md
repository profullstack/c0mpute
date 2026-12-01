# 3. What a node sells

A c0mpute node does not sell "compute" in the abstract. It advertises **roles**, each a kind of job it will bid on, and buyers' jobs are auctioned to nodes that advertise the right role. Knowing which roles exist, which are on by default, and which actually pay today is the difference between a node that earns and a node that only runs.

## The roles

| Role | What the node does | On by default? |
|---|---|---|
| inference (`infernet.inference`) | Chat completions from a local Ollama or llama.cpp runtime it installs and sizes to your RAM or GPU | yes, on capable machines |
| tts, stt | Speech synthesis (Kokoro, Piper, Pocket) and transcription (faster-whisper), on CPU | yes |
| workflow-step | JMESPath transforms and guarded outbound HTTP calls for automation tools such as meshhook | yes |
| crawl (`crawl.fetch`) | Fetch one public web page from your connection for a buyer (static GET, robots.txt honoured, private addresses refused) | yes |
| diffusion | Image generation | yes, where it fits |
| music | Song generation (ACE-Step) | yes, where it fits |
| video | Video generation (Wan 2.2) in a runner container | on NVIDIA nodes that can run it |
| storage, hosting | Hold encrypted shards and other people's static sites (three copies, self-healing) | yes (opt out with `--no-storage`, `--no-hosting`) |
| live-stream relay | Relay HLS live segments | yes (opt out with `--no-live`) |
| transcode | FFmpeg video and audio transcodes | when configured |
| render | Blender frames on CPU or GPU | when `blender` is installed |
| gateway, verifier | Serve the network's HTTP surfaces; check other nodes' work | when configured |
| apps | Run other people's backend containers (three copies, one primary) | **opt-in**, needs Docker and the egress guard |
| containers | Build and run containers for trusted buyers | **opt-in** |
| text train | LoRA fine-tunes for buyers | **opt-in** |
| gameserver | Minecraft, Factorio, Valheim servers sold by sealed-bid auction | when configured |

`c0mpute worker status` (or `c0mpute status`) lists exactly what your node advertises and, for anything it does not, why.

## What pays today

Be precise about this, because it decides whether renting hardware can ever make sense:

- **Paid inference pays.** Buyers on c0mpute.com and Infernet pay per token from a prepaid balance. The operator keeps 95% and the payout goes through CoinPay to the address you set (Chapter 7).
- **Free and anonymous inference pays nothing.** The free tier is still open to users, and your node may serve those jobs, but since 2026-11-05 a free job credits the node $0.
- **Storage payouts are not paying yet.** Hosting and ads settlement is built but off by default while it is tested.
- **Market settlement for other job types is not live yet.** When it is, market jobs pay the operator 95%.
- **Rent-a-shell, rent-a-desktop and rent-a-marketer are house sales** on Profullstack's own hosts. They do not pay community operators.

So for Part Two, the only lane where a rented machine can earn outside money in November 2026 is **paid inference**, and its size is whatever outside buyers spend. Everything else your node does is useful work for the network, not income.

## The sealed-bid auction

When a buyer submits a job, nodes that serve it send bids (price, estimated time, load, benchmark, GPU, model). The buyer's client ranks them: not overloaded first, the requested model before smaller alternatives, GPU before CPU, then by expected time, then the least recent winner, then benchmark. The award is a weighted draw among the near-best bids, those within 1.5x of the top bid's time, so comparable nodes share the work and a clearly faster node still wins every time.

Three consequences for an operator:

1. **Speed wins more than price.** A cheap slow bid loses to a fast one inside the buyer's cap.
2. **Capacity matters.** A node bids only while it has a free slot. More concurrent slots (Chapter 5) means more bids.
3. **Being a "recent winner" costs you a little weight**, so many similar nodes split demand instead of one taking it all. More nodes serving the same model means less each.

Paid inference routed through Infernet uses a similar idea: candidates are ranked by expected finish time, then a score-weighted draw among the top group.
