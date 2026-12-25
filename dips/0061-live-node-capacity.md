---
dip: 0061
title: "Live node capacity: every node publishes what it has free now"
status: Draft
authors:
  - riotcoder
created: 2026-12-25
updated: 2026-12-25
discussion:
implementation: node/crates/c0mpute-core/src/capacity.rs
supersedes:
superseded-by:
---

## Summary

A capability ad said what a box is: cores, RAM, a benchmark. It did not say
what the box could take on now. Every node now measures itself and publishes it
in the ad as `hardware.live`, every 30 seconds and whenever a job slot frees.

```json
"live": {
  "load": 0.31,
  "ram_free_bytes": 57123456789,
  "disk_free_bytes": 310987654321,
  "jobs": 2,
  "down_bytes_per_s": 11800000,
  "gpu": { "vram_total_bytes": 25769803776, "vram_free_bytes": 21474836480, "busy_pct": 12 }
}
```

- `load`: 1-minute load average over logical CPUs. 1.0 means every core has work.
- `ram_free_bytes`: memory the OS says is available.
- `disk_free_bytes`: on the disk the node stores to.
- `jobs`: jobs running.
- `down_bytes_per_s`: the median rate of the node's own downloads in the last
  hour, slow ones included; else the best of the last day; absent when it has
  not downloaded anything. No probe traffic is sent.
- `gpu`: NVIDIA cards added up, from `nvidia-smi`; absent without one.

## Use

- **Bids.** A bid on any CPU job states the box's load, and its ETA is stretched
  by it once the cores are oversubscribed. Before, only chat bids looked at the
  host. A full box ranks last; it can still win when nothing else bids.
- **Models.** Model placement uses the same measurements (DIP 0058).
- **The board.** c0mpute.com/nodes shows what each node has free and the
  network's total; `GET /api/nodes` has it as data.

## Cost

A background task samples every 10 seconds. Ads and bids read the last sample
and never measure, so nothing that serves a job waits for a number.

## Trust

The numbers are the node's own word. A consumer keeps known fields and sane
values only, uses them to rank and never as proof, and a node that lies wins
jobs it then runs slowly, which its measured job times show.

## Verified by real jobs

A buyer already knows what a node promised (the ETA it bid), when its receipt
came and how fast its result downloaded. `track_record.rs` writes those down
per node and kind of job, and uses them:

- After three finished jobs, a node's bids are read as its promise times its
  record: one that says 10 s and takes 40 is ranked as 40 s. One that is too
  modest gains the same way. The newest job weighs a quarter, so a node that
  got faster or slower is seen soon.
- Failing a job, or taking it and going silent, is counted.
- Result downloads give an upload speed, which no node reports itself.

No test job is run and no message is sent. A job pays one map update when it is
awarded and one when it ends, in memory. The record is each buyer's own and
starts empty when its process restarts. c0mpute.com shows what its bridge saw
on /nodes ("proven by jobs") and in `/api/nodes` (`verified`).

## Privacy

It adds load, free space and link speed to an ad that is already public. The
CPU model and disk paths stay off the public board.

## Not yet

AMD, Intel and Apple GPUs report no `gpu` block, and records
are not shared between buyers.
