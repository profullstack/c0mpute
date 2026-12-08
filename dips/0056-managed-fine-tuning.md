---
dip: 0056
title: "Managed fine-tuning: POST a dataset, get a LoRA adapter trained on a rented GPU"
status: Review
authors:
  - riotcoder
created: 2026-12-07
updated: 2026-12-07
discussion:
implementation: apps/web/src/lib/train, apps/web/src/app/api/v1/train
supersedes:
superseded-by:
---

## Summary

`POST /api/v1/train` takes a base model, a JSONL dataset and a spending cap.
c0mpute rents a GPU for the job **as the customer's own rent-a-GPU rental**
(billed hourly to their balance, capped by `max_cost_usd`), runs the same
Infernet peft trainer a c0mpute worker runs (`infernet model train`, DIP
0027), has the box seal the finished adapter into the customer's c0mpute
private storage, and deletes the GPU. The adapter gets a model id
`ft:<base>:<job id>`. MCP: `train_create`, `train_status`, `train_list`,
`train_cancel`.

## Motivation

`c0mpute train lora` (DIP 0036) needs a CLI, a machine that stays online and a
worker advertising `infernet:text:train`. Most buyers want a hosted button:
"here is my data, here is my budget". gpu-cloud (rent-a-GPU on Vast) already
gives us paid, capped, automatically deleted GPU boxes; this DIP drives one
of them end to end.

## Detailed design

### API

| Route | What |
|---|---|
| `POST /api/v1/train` | create (JSON, or multipart with a `dataset` file part; `lora`/`gpu`/`options` as JSON strings) |
| `GET /api/v1/train` | the caller's jobs |
| `GET /api/v1/train/<id>` | status, progress, logs (last 200), checkpoints, artifacts, cost, adapter ref |
| `POST /api/v1/train/<id>/cancel` | stop now, delete the GPU |

Body:

```json
{ "base_model": "Qwen/Qwen2.5-0.5B-Instruct",
  "dataset": {"jsonl": "..."} | {"url": "https://..."} | {"storage_ref": "c0p1:..."},
  "max_cost_usd": 5,
  "lora": {"rank": 8, "epochs": 1, "lr": 0.0002, "seq_len": 256, "batch_size": 4, "max_steps": null, "system_prompt": null},
  "gpu": {"name": "RTX 4090", "min_gpu_ram_gb": 24, "max_usd_per_hour": 1},
  "name": "my-adapter",
  "dry_run": false }
```

Validation (all 400 with a message naming the field, before any network
call): base model is a Hugging Face `org/name` (same rule as `train.rs
valid_base_model`, then a Hugging Face lookup: unknown -> 400); unknown
fields refused; exactly one dataset source; LoRA bounds identical to
`LoraOptions::validate`; `max_cost_usd` positive and under
`C0MPUTE_TRAIN_MAX_COST_USD`. The dataset goes through a TypeScript port of
`normalize_dataset` (same shapes, same per-line messages, at least 2 records);
over `C0MPUTE_TRAIN_MAX_DATASET_BYTES` is 413. URLs are fetched through the
tools SSRF guard (https only, public addresses, capped). Unauthenticated is
401. `storage_ref` datasets answer 501: storage is sealed to the owner's key,
so the site cannot read them (see open questions).

`dry_run: true` (or `C0MPUTE_TRAIN_DRY_RUN=1` site-wide) validates, picks the
GPU, quotes (hourly price, hour cap, a rough estimate), lists blockers
(balance, storage link) and returns the exact job config. Nothing is rented.

### Money

The GPU is ordered with `gpuService().create(customer, {offer_id, hours:
max_hours, image: pytorch}, {boot})`, i.e. exactly rent-a-GPU: nothing is
charged while it boots, a box that never comes up is deleted free, then each
hour is an Infernet usage charge on the customer (`kind: rent.gpu`, idem
`gpu:<rental>:h<n>`) with the house spend guard behind it.
`max_hours = min(floor((max_cost_usd - setup_fee) / hourly_price), C0MPUTE_TRAIN_MAX_HOURS)`,
so the customer can never be charged more than `max_cost_usd`. A cap below
one hour is a 400; a balance below the first hour (+ fee) is a 402 with
`top_up_url`; no CoinPay account is a 402. The house never rents for itself.

Pricing is Anthony's decision: the hourly price is gpu-cloud's
(`C0MPUTE_GPU_MARGIN`, default 25% over provider cost), plus an optional
one-off `C0MPUTE_TRAIN_SETUP_FEE_USD` (default 0) charged when the trainer
first reports.

### On the box

The provider's onstart gets the throwaway SSH key line (nobody keeps the
private half) and a few lines that fetch `run.sh` from
`/api/v1/train/<id>/agent/script` with a per-job token (`c0t_...`, stored
hashed, dead when the job ends). `run.sh` installs Node 22, the Infernet CLI,
`infernet model runtime setup --peft --yes` and `@profullstack/c0mpute-sealed`,
downloads `job.json` and the normalized corpus, runs `infernet model train
--job job.json --json`, and relays each training-protocol v1 event to
`/agent/events` (plus a heartbeat). Checkpoint events that name a directory
are sealed and uploaded as they happen. At the end the box seals
`adapter_model.safetensors`, `adapter_config.json`, `manifest.json` (and the
OpenModel record when present) **on the box** to the owner's linked storage
identity, using `/agent/api/v1/storage/*` as the storage:write API scoped to
the job owner, then posts the refs (and each file's data key, kept sealed for
serving; see Serving) to `/agent/finish`. Plaintext weights are never uploaded
through c0mpute.com; the site opens them in memory only to serve chats. A job
therefore needs a linked storage identity
(409 `storage_not_linked` otherwise).

### State machine

`queued -> renting -> booting -> training -> uploading -> done`, and any active
state -> `failed` | `cancelled`. A ticker (instrumentation, every minute,
`C0MPUTE_TRAIN=0` off) reads the rental: running -> booting; failed ->
failed; expired (cap reached) -> failed, naming the checkpoints kept;
stopped -> failed. A box silent 45 minutes after boot, or 20 minutes while
training, is failed. Every terminal state stops the rental (gpu-cloud deletes
the box and keeps retrying a failed delete), drops the stored corpus, and the
ticker re-stops rentals of jobs that ended in the last 6 hours if any is still
live.

### Serving

`model: "ft:<base>:<id>"` on `/v1/chat/completions` (and `/v1/messages`,
which maps into it) resolves the job: not the caller's (or unknown) -> 404
`model_not_found`, not done -> 409, done -> an answer from the adapter on a
c0mpute worker (`lib/train/serving.ts`).

Keys. At `/agent/finish` the box also reports each adapter file's storage
data key (the c0mpute-private-v1 object key `uploadSealed` returns). The site
keeps them in `train_serving`, sealed (AES-256-GCM, job id as associated
data) under `C0MPUTE_TRAIN_KEY`, else a key derived from
`C0MPUTE_STORAGE_TICKET_KEY`; they are never part of a job view. Jobs that
finished before this answer 409 `adapter_key_missing` until the owner grants
them: `POST /api/v1/train/<id>/serving-key` with
`{"keys": {"adapter_model.safetensors": "<link>", "adapter_config.json": "<link>"}}`,
each link what `c0mpute storage link <ref>` prints; each key must open its
object before it is kept.

Path. The site reads the sealed objects back from the storage gateway and
opens them in memory, server side only. It hands the files to the speech
gateway (`c0mpute speech serve`, `POST /v1/text/infer`) once, naming the
adapter by its digest (`text.rs adapter_cache_key`); later chats send the
digest only, and a gateway that forgot it answers 409 `adapter_unknown`, so
the site resends. The gateway stores the files as pieces sealed under a
fresh key (DIP 0032) and auctions `infernet.text.infer` with the key inside
the spec sealed to the winner (the offer shows only `base_model` and
`max_new_tokens`), preferring the worker that served the adapter last. With
`adapter_cache: true` the worker keeps the opened adapter under sha256(manifest
hash, key), so only a buyer that holds the key hits the entry, and repeat
chats move no weights; idle entries go after 7 days. No other peer sees the
adapter or the prompt.

Workers. Any node running `c0mpute infernet text serve` with Infernet >=
0.1.80 (`infernet model runtime setup --peft --yes`) and the base model in
`[text] base_models` serves it. When none bids the caller gets 503
`no_adapter_worker` naming what is missing. A fine-tune never falls back to
a paid model.

Streaming. With `stream: true` (on /v1/chat/completions, and as Anthropic
stream events on /v1/messages) the answer is token-streamed: the site asks
the gateway for NDJSON (`Accept: application/x-ndjson`), the gateway puts a
fresh `stream_token` in the sealed spec, and the worker runs `infernet model
generate --stream` (Infernet >= 0.1.116; `TextIteratorStreamer`) and sends
each piece of text to the buyer peer on the libp2p protocol
`/c0mpute/text-infer-stream/1` (node `text_stream.rs`) as it is written. The
site sends every piece on as a chat.completion.chunk, then a stop chunk (usage
when `stream_options.include_usage`, and always `x_c0mpute` with the cost)
and `[DONE]`; the bill is settled on the gateway's final `done` line, which
carries the sealed answer of record (anything the deltas missed is sent
before it). A failure after some text ends in an error chunk, unbilled. A
gateway, worker or Infernet without streaming answers whole and the caller
gets it as one chunk (`x-c0mpute-stream: whole`; streamed answers say
`tokens`).

Grid keys. An `ft:` model goes through the Grid gate like any model (DIP
0054): a key's allowed models must match it (`ft:*` or the exact id) or it is
403 `model_not_allowed`; a spent key or team cap is 429; each answer is
metered at what it was charged (`x_c0mpute.cost_usd`). Owner-only resolution
and no paid fallback still hold.

Money. Serving is billed as normal inference: prompt and completion tokens
at the network's posted price for the base model (Infernet
`/api/v1/pricing`: the model's row, else the default price), one Infernet
usage charge per answer on the owner's balance (`kind: chat.adapter`,
provider `c0mpute:<serving node>` so the node earns it minus the house fee
like any chat, idem `ft:<job>:<network job>`; the kind needs Infernet
PR #296). A request whose balance
cannot cover prompt + `max_tokens` is 402 before anything runs. Training
keeps its terms: no setup fee by default, the GPU at the 25% rental margin.

## Alternatives considered

- **SSH from the web server into the box.** Needs a house private key and a
  long-lived SSH session per job in the web process. The box pulling its work
  and pushing events is simpler and survives web restarts.
- **Auction the job to a network worker (`c0mpute train lora`).** Already
  exists; buyers asking for a hosted product want a dedicated GPU and a fixed
  cap, and worker supply for CUDA training is thin today.
- **Seal on the server.** Would put plaintext weights and the data key on
  c0mpute.com, against the storage promise.

## Migration & rollout

Web-only: new tables `train_jobs`, `train_datasets` (created on first use).
gpu-cloud gains an internal `boot` option (never read from a request body) and
a `bootScript` provider capability (Vast). Ship with `C0MPUTE_TRAIN_DRY_RUN=1`
if a staged start is wanted; remove it to take paid jobs.

## Open questions

- Pricing: margin and setup fee (Anthony).
- Adapter serving: a long answer on a CPU worker can take minutes (now
  streamed token by token, so the first words show in seconds).
- `storage_ref` datasets: the owner would have to share the object key with
  the job (or the box) for it to be readable.
- The box-side script is exercised only with fakes in CI; the first live job
  verifies the Infernet install path on the Vast pytorch image.

## Out of scope

Full fine-tunes, multi-GPU, RLHF/DPO, evaluation suites, and a web UI page.
