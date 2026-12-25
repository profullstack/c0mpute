---
dip: 0058
title: "Model hosting: c0mpute runs the catalog's open models itself, weights on c0mpute storage"
status: Draft
authors:
  - riotcoder
created: 2026-12-09
updated: 2026-12-09
discussion: https://github.com/profullstack/c0mpute/pull/840
implementation: node/crates/c0mpute-core/src/model_host.rs, model_worker.py (phase 1)
supersedes:
superseded-by:
---

## Summary

c0mpute.com/models lists about a hundred open models beyond chat: embedders,
rerankers, sparse encoders, ColBERT, CLIP/SigLIP, GLiNER, zero-shot
classifiers, OCR, detection and speech. c0mpute hosts every one of them
itself: its own runtime on its own nodes, and the weights on c0mpute storage.
Hugging Face is where a model's weights are taken from once, and a fallback
while a model has no mirror yet; it is not where nodes normally load from.

Phase 1 (this DIP's first implementation) serves dense text embeddings,
rerankers and sparse (SPLADE) encoders on CPU. Phase 2 adds GLiNER,
CLIP/SigLIP and ColBERT; phase 3 adds detection, Florence-style OCR and
Whisper.

## Decision

On 2026-12-09 c0mpute decided not to integrate Superlinked's SIE (the
Superlinked Inference Engine): no SIE code, no SIE container image, no
`superlinked` dependency. A first attempt (PR #840) ran the SIE container on
every node; it is replaced by this design. Only the list of models was kept.

Why:

- **Control of the runtime.** A third-party server container on every node is
  a large, opaque dependency (GBs, its own telemetry defaults, its own
  release cadence, linux/amd64 only). c0mpute already runs Python model
  workers (speech, embed, OCR, music); one more, small and pinned, fits the
  way nodes are built and operated.
- **Weights we hold.** Loading from Hugging Face on every node makes every
  install depend on a third party's availability, rate limits and repository
  changes. A mirror on c0mpute storage, checked by hash, is the network's own
  copy: reproducible, verifiable, and served by the nodes that hold it.
- **No repository code.** A node never runs a model repository's own Python
  (`trust_remote_code`). Models that need it are listed but not hosted.

## Phase 1: the runtime

A new role, `model-host` (workloads `models.encode`, `models.score`,
`models.load`):

- **Who runs it.** The >= 8 GiB RAM tier of default roles. Opt out with
  `C0MPUTE_MODELS=0` or `[models] enabled = false`. Gates at start: RAM, free
  disk, a Python 3.10 to 3.13 (or uv, which fetches 3.12; torch 2.9 refuses
  `torch.compile` on 3.14 and transformers' ModernBERT needs it at import).
- **What it runs.** One per-user virtualenv under `<data_dir>/models/venv`
  with pinned packages (CPU torch 2.9.1 from the PyTorch CPU index,
  sentence-transformers 5.1.2, transformers 4.57.1, safetensors 0.6.2) and
  one long-lived worker process (`model_worker.py`, compiled into the
  binary) that the node speaks JSON lines to. Three families:
  `SentenceTransformer` (dense), `CrossEncoder` (rerank), `SparseEncoder`
  (sparse). A dense model asked to score ranks by cosine similarity.
  `trust_remote_code` is always off; the worker runs with the Hub offline.
- **Model states.** Per model: cold, cached (weights on disk), loading (with
  phase, source, bytes done / total, percent, ETA) and warm (in memory). A
  small default warm set, one small embedder
  (`sentence-transformers/all-MiniLM-L6-v2`) and one small reranker
  (`Alibaba-NLP/gte-reranker-modernbert-base`), is loaded when it fits.
- **RAM.** Warm models live under a cap (default 40% of the box, at most
  24 GB; `[models] ram_cap_gb`). A model's RAM is estimated from its
  download size (1.3x plus 200 MiB, which covers every phase-1 model
  trialled on CPU). Loading one unloads the least recently used warm models
  until it fits; a model bigger than the cap is refused with the reason, and
  so is a load when the box itself is short of free RAM.
- **Disk.** Weights live under `<data_dir>/models/weights`, capped
  (`cache_max_gb`, default 30), least recently used first out, and never
  below a free-disk margin.
- **Calls.** `models.encode` `{v, model, texts, input_type?}` answers dense
  vectors (normalised) or sparse rows `{indices, values}`, with the input
  token count from the model's own tokenizer, which is what is billed.
  `models.score` `{v, model, query, documents}` answers one score per
  document, in order.

## Phase 1: weights on c0mpute storage

`c0mpute models mirror <id>` (maintainers) downloads a model's snapshot from
Hugging Face once at a pinned commit, keeping one weight format
(safetensors when present), configs, tokenizer and sentence-transformers
module folders, and none of the ONNX/OpenVINO/TF/GGUF exports. It publishes
the folder as a hosting site (`c0mpute hosting publish`; the network keeps
three copies and every gateway serves it at `/s/<site>/<path>`) and writes
the entry into `models_mirrors.json`, committed in the repository and
compiled into the node:

```json
"sentence-transformers/all-MiniLM-L6-v2": {
  "revision": "<Hugging Face commit>",
  "site": "<20-hex hosting site id>",
  "hash": "<blake3 of the sorted file list>",
  "files": [{"path": "model.safetensors", "size": 90868376, "blake3": "<hex>"}, ...]
}
```

A node downloads each file from a gateway (`[models] gateways`, default
`https://gateway.c0mpute.com`; `C0MPUTE_MODELS_GATEWAYS`), checks its size
and blake3 against the committed entry, and only then moves the snapshot into
place. The site id says where to look; the committed hashes say what is
accepted, so a gateway or a site owner cannot swap weights. If no gateway
serves a mirrored model, or a model has no mirror yet, the node falls back to
Hugging Face at the pinned revision (LFS files checked against Hugging
Face's sha256), and the model's status says so: `source: "Hugging Face (no
c0mpute mirror yet)"`. `[models] hf_fallback = false` turns the fallback off.

## Phase 1: install with a click, the node picked for you

Every model-host node gossips its state on `c0mpute/models/state/1`: each
non-cold model with its state and progress, its RAM cap and use, free RAM,
free disk, and calls in flight. The jobs bridge keeps a board of it.

- `POST /v1/models/{id}/load` (c0mpute.com; the Install button on /models;
  `c0mpute models load <id>`) asks the bridge to install a model. The user
  never picks the node. `select_node` (pure, unit tested) picks: a node that
  has it warm; else a node loading it now (a second request follows the
  same install instead of starting another); else among nodes it fits on
  (RAM cap holds it, free RAM plus what unloading warm models frees covers
  it with a margin, free disk holds the download unless it is cached there)
  the one with the weights already cached, then one that fits without
  unloading anything, then the least busy, then the most free RAM. If
  nothing fits it says so in plain words ("no node with 3.4 GB free RAM and
  4.2 GB free disk is online right now ...") instead of queueing.
- The bridge runs `models.load` pinned to that node and reports progress on
  `GET /v1/models/status/{id}`; c0mpute.com streams it as server-sent events
  (`/v1/models/{id}/load/events`) into the progress bar: bytes downloaded
  out of the total and where from, then "loading into memory", then "ready
  on <node>". A failed install is shown with its reason for two minutes.
- Calls (`POST /v1/embeddings`, `POST /v1/rerank`) go to the nodes that
  hold the model warm. A call for a model nobody holds installs it first
  (waits up to 120 s, or `Prefer: respond-async` for an immediate 503 with
  Retry-After).

## Pricing

Billed to the caller's compute balance per call, by the input tokens the
model read: embeddings (dense and sparse) $0.02 / 1M tokens, rerank $0.03 /
1M tokens (env overrides `C0MPUTE_MODELS_ENCODE_PER_M`,
`C0MPUTE_MODELS_SCORE_PER_M`). Installs are free and rate limited (10 an hour
per account). The serving node is the provider on the usage charge, so it
earns.

## Phase 1 refusals

Hosted families with models that are listed but not hosted, because their
repository needs `trust_remote_code` (custom model code): see `refused` in
`models_catalog.json`. A refused model can come back when its architecture
lands in `transformers` itself, or with a reviewed port into the runtime.

## Phase 2

GLiNER and GLiNER2 (entities, PII, relations) and the zero-shot classifiers;
CLIP / SigLIP image + text embeddings (images in requests); ColBERT
late-interaction encode and score (PyLate-style multi-vector outputs). Same
runtime, more families, each with its own pinned package set.

## Phase 3

Open-vocabulary detection (Grounding DINO, OWLv2), Florence-2 / Donut OCR and
document parsing, visual document retrieval (ColQwen) and Whisper speech to
text (joined with the existing `stt` role where it already serves it).
Larger models here want GPUs; the RAM-aware selector extends to VRAM.

## Task models (phase 4)

Models that do one job on a file or a list of numbers: background removal
(BiRefNet), upscaling (Swin2SR), detection (RT-DETR), one photo to a 3D model
(TripoSR), who speaks when (pyannote segmentation and a 3D-Speaker embedding)
and forecasts (Chronos-2). One workload, `models.run` `{v, model, input}`;
the answer holds `output` and `usage {units, unit}`, and the units are billed.

- **Its own process and virtualenv.** `task_worker.py` runs beside
  `model_worker.py`, so an image that takes a minute does not hold up
  embeddings. The virtualenv (`venv-tasks`, Python 3.12 or 3.13, about 2 GB)
  is built in the background after the text one works. A node says in its
  gossiped state (`tasks`) when it is ready and is not picked before that, so
  no caller waits for a build on a slow link.
- **Named files.** A task model lists its files in the catalog (`files`), each
  pinned to a commit, and may take one from a second repository.
- **RAM.** Estimates are the measured peak of a call. Background removal needs
  about 7 GB whatever the picture's size.
- **Size.** Input travels inside the 1 MiB job spec, so a file is at most about
  740 KB; a result is at most 6 MB before base64.
- **No repository code.** TripoSR has no package; the inference part of its
  MIT-licensed code is ported into the worker and loads the published
  checkpoint strictly, with `weights_only`.

c0mpute.com sells them at `POST /v1/tasks/{task}` and on /tasks, with a few
free runs a day per account.

## Live numbers

Every 15 seconds a model-host node gossips what it measures, not what it was
configured with: download speed over the last hour of its own downloads (slow
ones included), load average over its CPUs, free RAM and disk, calls running,
and how long each model's calls take there. From those the bridge estimates
when a node would be done (`finish_ms`) and:

- installs a model where it would be ready soonest;
- offers a call first to the warm node that would finish first;
- when no warm node takes a call, offers it to every node that could load the
  model within a minute.

The numbers are a node's own word, so they are bounded and only rank nodes; a
node that never measured its link is taken for a slow one.

## Risks

- **Disk and first-install time.** A 2 GB reranker is a 2 GB download per
  node that installs it. Mirrors on c0mpute storage keep this inside the
  network; the cache cap and LRU keep a node's disk bounded.
- **RAM.** CPU torch takes several hundred MB before any model; the default
  warm set adds about 1 GB. Nodes in the 8 GiB tier with other big roles may
  refuse larger models; the selector routes around them.
- **Mirror durability.** A mirror is a free hosting site (three copies).
  Paid hosting (`--disks`) can pin popular models; nodes fall back to
  Hugging Face if every copy is gone.
- **Pinned runtime.** Upgrading sentence-transformers or torch changes the
  venv marker and rebuilds the venv on every node: a planned release, not a
  silent drift.
