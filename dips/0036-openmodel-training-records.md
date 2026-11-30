---
dip: 0036
title: "OpenModel v1: every trained model carries how it was trained and how to train it again"
status: Accepted
authors:
  - riotcoder
created: 2026-11-30
updated: 2026-11-30
discussion:
implementation: node/crates/c0mpute-core/src/openmodel.rs, node/crates/c0mpute-cli/src/train.rs, node/crates/c0mpute-cli/src/text.rs, apps/web/public/schemas/openmodel/v1.json
supersedes:
superseded-by:
---

## Summary

`c0mpute train lora` and `c0mpute infernet text train` write `openmodel.json` and
`TRAINING.md` beside every adapter they keep. The record pins what the result depends on (base
model and Hub revision, runner method, corpus sha256, the exact job with every hyperparameter
and the seed written in, worker, receipt, evals) and lists the steps that train it again.
`c0mpute train lora --from openmodel.json` (and `--job openmodel.json` on `infernet text train`)
replays it and refuses a corpus whose hash differs. The format is
[docs/openmodel.md](../docs/openmodel.md); the schema is served at
`https://c0mpute.com/schemas/openmodel/v1.json`.

## Motivation

Before this, the facts about a trained model were spread over a job file (with paths that only
made sense on one machine), the buyer's NDJSON log, the worker's `manifest.json` and a model card
written by `publish.py`. None of them said which revision of the base model was used, the runner
defaults the job left out, or how to run it again. The legal and tax agents' records had to be
reassembled by hand from Hugging Face manifests and a scratch directory.

There was also a live bug: the documented recipe's job files carried model-card fields
(`example_question`, `disclaimer`, `tags`) and `hyperparams.dtype`, which `validate_job` refuses,
so `c0mpute infernet text train --job job-legal.json` failed before sending anything. Card
fields now have a home (the record), the client lifts them out of a job file before sending,
and `dtype` (which the network runner never honoured; it trains in float32) is gone from the
example jobs.

## Design

- **One writer, two front doors.** `openmodel::build` takes the job as sent (now returned by
  `text::train` as `result.job`), the corpus hashes, the live training events (a `Recorder`
  watches `meta`, `eval`, `done`, `replicas`) and the receipt. Both CLIs call it after the
  adapter's hash has been checked against the receipt, so a record exists only for a kept
  adapter. Failing to write it warns; it never fails the run.
- **Pin, don't reference.** Runner defaults (`lr`, `batch_size`, `epochs`, `seq_len`, `lora_r`,
  `seed`) are written into the job, so a replay does not depend on a later runner's defaults.
  The base model's Hub commit is resolved when the run finishes (5 s, best effort; only the
  public model id is sent).
- **The corpus is the anchor.** `dataset.sha256` is the hash of the bytes the worker received
  (the same one the offer and the runner's `meta` event carry). `c0mpute train lora` normalizes
  the file first, so `input_sha256` records the file as given; a replay accepts either.
- **Replays are ordinary jobs.** `read_job_file` turns a record back into its job; the job still
  goes through `validate_job`, the auction and the receipt check. The replay writes its own
  record with `reproduces` pointing at the original.
- **Same result is a tolerance.** Adapters are not bit-identical across machines, so `accept`
  uses DIP 0027's replica test: same revision, same steps, perplexity within 10%, weight-delta
  distance at most 0.30.

## Not done

- **Revision pinning in the worker.** The peft runner loads `base_model`'s current revision; the
  record notes the revision and the replay warns on drift. Pinning needs a `base_revision` job
  key in Infernet's runner and in `JOB_KEYS`.
- **Comparing a replay to the original automatically.** `train_verify` already computes the
  distance between two adapters; a `c0mpute train verify --record openmodel.json --adapter dir`
  would apply `accept` end to end.
- **Signing.** A record is plain JSON. The receipt hash in it ties the adapter to a worker's
  signed receipt, but the record itself is not signed.
