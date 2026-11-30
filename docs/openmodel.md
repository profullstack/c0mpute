# OpenModel v1: how a model was trained, and how to train it again

`openmodel.json` is a small, open record that travels with a trained model. It says exactly
how the model was made (base model and revision, method, data, every hyperparameter, the
machine and the receipt, the evals) and gives the steps that train it again. `TRAINING.md`
is the same record written for people.

c0mpute writes both beside every adapter it trains, and reads `openmodel.json` back to re-run
the training:

```sh
c0mpute train lora --base Qwen/Qwen2.5-0.5B-Instruct --dataset corpus.jsonl --out my-agent --yes
# ... my-agent/adapter_model.safetensors, my-agent/openmodel.json, my-agent/TRAINING.md

c0mpute train lora --from my-agent/openmodel.json --dataset corpus.jsonl --out my-agent-again --yes
```

- JSON Schema: <https://c0mpute.com/schemas/openmodel/v1.json>
  (source: `apps/web/public/schemas/openmodel/v1.json`)
- Writer and reader: `node/crates/c0mpute-core/src/openmodel.rs`
- Design notes: [DIP 0036](../dips/0036-openmodel-training-records.md)
- Filled-in records: [`examples/business-strategist-agent/openmodel/`](../examples/business-strategist-agent/openmodel/)

## Who reads it

| surface | what it does with the record |
| --- | --- |
| `c0mpute train lora` | writes it after a verified run; `--from openmodel.json` replays it |
| `c0mpute infernet text train` | writes it after a verified run; `--job openmodel.json` replays it |
| Hugging Face repos (`publish.py`) | uploads `openmodel.json` and `TRAINING.md` beside the adapter / GGUF |
| c0mpute.com `/train`, chat, TUI, MCP | link and show it; anything that lists a model can show where it came from |
| people | `TRAINING.md` |

## Example

The record of `not-a-lawyer-agent` (trimmed; the full file is in
`examples/business-strategist-agent/openmodel/not-a-lawyer-agent.openmodel.json`):

```json
{
  "openmodel": "1",
  "$schema": "https://c0mpute.com/schemas/openmodel/v1.json",
  "name": "not-a-lawyer-agent",
  "disclaimer": "Not a lawyer. Not legal advice. ...",
  "tags": ["legal", "law", "legal-research"],
  "created_at": "2026-11-02T19:53:52Z",
  "base_model": { "hub": "huggingface", "id": "Qwen/Qwen2.5-0.5B-Instruct", "revision": "7ae557604adf67be50417f59c2c2f167def9a775" },
  "method": { "kind": "lora", "runtime": "peft", "adapter_format": "peft-lora", "precision": "float32",
              "lora_alpha": "2 x lora_r", "lora_dropout": 0.05, "target_modules": ["q_proj", "k_proj", "v_proj", "o_proj"],
              "gradient_checkpointing": true },
  "dataset": { "format": "jsonl", "sha256": "sha256:932ac669...", "records": 5963, "bytes": 20353777,
               "sources": ["https://rssamplifier.com/topics/law", "..."],
               "build": ["node harvest.mjs https://rssamplifier.com/topics/law,... --full --out corpus.jsonl"] },
  "job": { "name": "not-a-lawyer-agent", "kind": "lora", "base_model": "Qwen/Qwen2.5-0.5B-Instruct",
           "system_prompt": "You are not-a-lawyer-agent, ...",
           "hyperparams": { "lr": 0.0002, "batch_size": 2, "epochs": 1, "max_steps": 400, "seq_len": 256, "lora_r": 8, "seed": 0 },
           "dataset": { "url": "corpus.jsonl", "format": "jsonl" },
           "output": { "destination_url": "adapter", "format": "peft-lora" } },
  "run": { "network": "c0mpute", "workload": "infernet.text.train", "client": "c0mpute/0.2.57",
           "command": "c0mpute infernet text train", "job_id": "3088dff7-...", "worker_peer_id": "12D3KooWSB7L...",
           "device": "cpu", "total_steps": 400, "final_step": 400, "finished_at": "2026-11-02T19:53:52Z" },
  "eval": { "metric": "perplexity", "split": "held-out", "before": 35.36, "after": 20.61 },
  "artifacts": { "adapter": { "files": ["adapter_model.safetensors", "adapter_config.json", "manifest.json"],
                              "sha256": "sha256:88140d7f...", "receipt_output_hash": "sha256:88140d7f..." } },
  "reproduce": { "steps": [ { "title": "Install c0mpute", "run": "curl -fsSL https://c0mpute.com/install.sh | sh" },
                            { "title": "Build the corpus", "run": "node harvest.mjs ...", "note": "..." },
                            { "title": "Check the corpus", "run": "sha256sum corpus.jsonl", "expect": "932ac669..." },
                            { "title": "Train", "run": "c0mpute train lora --from openmodel.json --dataset corpus.jsonl --out not-a-lawyer-agent --yes" } ],
                 "accept": { "same_base_revision": "7ae5576...", "same_steps": 400, "perplexity_after": 20.61,
                             "perplexity_within": 0.1, "adapter_distance_at_most": 0.3 } }
}
```

## Fields

Required: `openmodel`, `name`, `base_model`, `method`, `dataset`, `job`, `artifacts`, `reproduce`.
Everything else is optional. Unknown top-level fields are allowed (readers ignore them), so a
publisher can add its own; names starting with `x-` are reserved for that.

### `openmodel` (string, `"1"`)

The format version. A reader refuses a version it does not know rather than guessing.
Additive changes (new optional fields) keep `"1"`; anything that changes the meaning of an
existing field is `"2"`.

### Card fields (optional)

`description`, `example_question`, `disclaimer`, `tags` (array of strings), `license`,
`homepage`. These describe the model; no trainer reads them. In a hand-written c0mpute job
file they may sit beside the job keys: c0mpute lifts them out before sending the job (the
trainer refuses unknown keys) and puts them here.

### `created_at` (RFC 3339, UTC)

When training finished (the trainer's `done` event), else when the record was written.

### `base_model`

| key | |
| --- | --- |
| `hub` | `"huggingface"` |
| `id` | repo id, `org/name` (never a path or URL) |
| `revision` | 40-hex commit the id resolved to when the run finished, or `null` if it could not be looked up |

The peft runner loads the **current** revision of `id`. c0mpute records the revision it
resolved from the Hub when the run finished, and warns on replay when the Hub has moved on.
(Pinning the revision in the worker is a planned runner change; until then a replay after an
upstream re-upload trains on the new weights.)

### `method`

What the runner does that no job key controls. For c0mpute's peft runner (Infernet 0.1.79+):
LoRA in float32, `lora_alpha` = 2 x `lora_r`, dropout 0.05, on `q_proj`/`k_proj`/`v_proj`/`o_proj`,
gradient checkpointing on. A different runner writes its own values here.

### `dataset`

| key | |
| --- | --- |
| `format` | `"jsonl"` |
| `sha256` | `sha256:<hex>` of the corpus bytes the worker received. The worker's receipt and the runner's `meta` event carry the same hash |
| `input_sha256` | `sha256:<hex>` of the file as given, when the client rewrote it first (`c0mpute train lora` normalizes `{text}` / `{prompt,completion}` / `{messages}` records) |
| `records`, `bytes` | of the corpus sent |
| `shape` | record counts by shape: `text`, `prompt_completion`, `messages` |
| `sources` | where the documents came from (URLs or `topic:`/`pit:` labels) |
| `build` | shell commands that build a corpus like it (optional; see below) |
| `url` | where the exact corpus can be downloaded (optional; only if you have the right to publish it) |
| `license` | the corpus's terms (optional) |

`sha256` is the anchor of the whole record: a replay refuses any corpus that matches neither
`sha256` nor `input_sha256`. `build` usually does **not** reproduce the same bytes (feeds and
search results change), so a record without `url` replays exactly only for whoever holds the
original file; `build` then makes new data with the same recipe.

### `job`

The exact job the worker ran, in the `@infernetprotocol/training` shape, with every
hyperparameter the runner would otherwise default written in (`lr` 2e-4, `batch_size` 4,
`epochs` 1, `seq_len` 256, `lora_r` 8, `seed` 0), so a replay does not depend on a later
runner keeping the same defaults. `dataset.url` is `corpus.jsonl` and `output.destination_url`
is `adapter`: paths relative to the record, which the worker replaces with its own anyway.
Allowed keys are c0mpute's (`text::JOB_KEYS`): `name`, `kind`, `base_model`, `system_prompt`,
`hyperparams` (`lr`, `batch_size`, `epochs`, `seq_len`, `lora_r`, `max_steps`, `seed`),
`limits`, `dataset`, `output`.

`jq .job openmodel.json > job.json` gives a plain job file: the same recipe for other data.

### `run` (optional)

Where and how this run happened: `network` (`"c0mpute"`), `workload` (`"infernet.text.train"`),
`client` (`c0mpute/<version>`), `command`, `job_id`, `worker_peer_id`, `device` (`cpu` / `cuda`),
`total_steps`, `final_step`, `price_usd`, `started_at`, `finished_at`, and with `--replicas`:
`replicas.{requested, workers, agreeing, tolerance, distances, price_usd_total}`.

### `eval` (optional)

`{metric: "perplexity", split: "held-out", before, after}`: the runner's evals at step 0 and at
the end, on the documents it holds out (rounded to 2 places). `null` when the run reported none.

### `artifacts.adapter`

`files` (what makes up the adapter), `sha256` (`sha256:` of `adapter_model.safetensors`) and
`receipt_output_hash` (what the worker's signed receipt claimed; c0mpute keeps an adapter only
when the two match). Publishers may add more artifacts, for example
`artifacts.gguf = {file, sha256, repo}` and `artifacts.adapter.repo`.

### `reproduces` (optional)

On a replay: `{name, adapter_sha256}` of the record that was replayed.

### `reproduce`

`steps`: an ordered list of `{title, run?, expect?, note?}`. `run` is a shell command (lines
separated by `\n`), `expect` is what it should print (for the corpus check, the hex digest).
`accept`: what counts as the same result. `note`: why the adapter hash is not the test.

c0mpute writes these steps from the record:

1. Install c0mpute.
2. Get the corpus: download `dataset.url`, else run `dataset.build`, else ask the owner.
3. Check it: `sha256sum corpus.jsonl` must print `dataset.input_sha256` (else `dataset.sha256`).
4. Train: `c0mpute train lora --from openmodel.json --dataset corpus.jsonl --out <name> --yes`
   (plus `--replicas N` if the original used them).

## What "reproduced" means

Training is not bit-for-bit deterministic across machines: CPU and CUDA draw different dropout
masks from the same seed, and BLAS libraries reduce in different orders. So a reproduction is
judged the way c0mpute's replicated verification (DIP 0027) judges replicas:

- the same base revision (`accept.same_base_revision`),
- the same step count (`accept.same_steps`),
- held-out perplexity within 10% of `accept.perplexity_after`,
- LoRA weight-delta distance `||dW_a - dW_b||_F / max(||dW_a||, ||dW_b||)` at most
  `accept.adapter_distance_at_most` (0.30) from the published adapter. An untrained adapter is
  1.0 away; an unrelated one about 1.4.

Same corpus, same job, same seed on the same kind of device is the closest you get, and on one
machine it usually lands well under the tolerance.

## Replaying

```sh
# with c0mpute train lora (normalizes the corpus, accepts the raw or the normalized hash)
c0mpute train lora --from openmodel.json --dataset corpus.jsonl --out again --yes

# with the job-file front door (corpus.jsonl beside the record is the default)
c0mpute infernet text train --job openmodel.json --output again --yes
```

With `--from`, the record's job replaces `--base`, `--epochs`, `--rank`, `--lr`, `--seq-len`,
`--batch-size`, `--max-steps` and `--system-prompt`; `--name` renames it. Everything about the
auction (`--worker`, `--max-price`, `--gpu`, `--min-ram-gb`, `--replicas`) is yours to set. The
new run writes its own record, with `reproduces` naming the one it replayed.

## Writing one by hand

Any trainer can emit OpenModel v1. The minimum useful record: `openmodel`, `name`,
`base_model.{id,revision}`, `method`, `dataset.sha256`, `job` (with `hyperparams.seed`),
`artifacts.adapter.sha256` and `reproduce.steps`. Validate it against the schema:

```sh
curl -fsSL -o openmodel.schema.json https://c0mpute.com/schemas/openmodel/v1.json
npx -y ajv-cli validate --spec=draft2020 -c ajv-formats -s openmodel.schema.json -d openmodel.json
```
