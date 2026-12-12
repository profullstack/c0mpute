# 10. Common failures and fixes

| Symptom | Likely cause | Fix |
|---|---|---|
| Node not on c0mpute.com/nodes | Worker not running, or still starting | `c0mpute worker status`; `journalctl --user -u c0mpute-worker -n 100` |
| Node marked *duplicate identity* | Same `identity.key` on two machines | Delete `identity.key` on the copy, restart it (it gets a new id) |
| Worker exits with code 90 or 91 | A second worker for the same identity replaced it | `c0mpute doctor`, then `c0mpute doctor --fix` to disable the extra unit |
| Worker dies at logout | No lingering | `loginctl enable-linger "$USER"` |
| No inference role | Not enough RAM or disk, or an incompatible runtime | `c0mpute status` says why; free disk, or point `C0MPUTE_INFERENCE_URL` at your own runtime |
| GPU not used | Driver or CUDA missing; card under 4 GiB (AMD) | Check `nvidia-smi`; start with `--gpu`; the worker falls back to CPU and retries the GPU runtime every 6 hours |
| No TTS role | Kokoro needs Python 3.10 to 3.13 | Install `python3.13-venv` or `uv`; the worker retries every 6 hours |
| Jobs die with no error on a small box | Out-of-memory killer | Drop music/video/diffusion with an explicit `--roles` list |
| Node online but never wins | Slow answers, one slot, or a crowded model | `c0mpute chat --debug` from another machine; serve a model fewer nodes serve; check concurrency |
| Apps role idle | Egress guard missing or attestation stale | `c0mpute apps guard status` must print `ok`; install the guard service |
| Earnings show $0 after many jobs | They were free-tier jobs | Free jobs credit nothing; check `infernet payout list` for paid credits |
| Payout not arrived | Above auto-approve, or wrong network | `infernet payout list` shows the request status; check the address and network |
| Rented box stopped by itself | Provider prepaid balance ran out | Check the provider balance first (Chapter 16); autoscale's `[billing]` guard warns before this |
| Rented box will not start again | The host's GPU went to another renter while yours was stopped | Use `[node.replace]` so autoscale rents a matching replacement (Chapter 15) |
| Disk full | Models, shards, caches | `infernet house-models cap <gb>`; `c0mpute worker status` shows what uses what |
| Over the disk cap, copies piling up | Share larger than the box can spare | `c0mpute storage status`; `c0mpute disk share <size>`; `c0mpute hosting release --keep-gib N` |
| Small box has no inference or speech roles | Default roles are tiered by RAM (4 and 8 GiB) | Expected; force a role with an explicit `--roles` list only if the box really keeps up |
| Rentals or apps stop after an upgrade | Root guard is an older version than the worker | Re-run the operator script, or check `c0mpute-guard-sync.path` is enabled |
| Node missing from `fleet ls` | Archived after 48 hours offline | `c0mpute fleet ls --archived`; it returns when it reconnects |
| Worker gone after an unexplained SIGTERM | An older unit that does not restart | `c0mpute doctor --fix` writes the restart drop-in |
| "banned by network operator" in the log | An admin banned the node | Contact the network through c0mpute.com/contact |
| Status warns about open files | File-descriptor leak or a low limit | `c0mpute update`; check `c0mpute doctor` |

When none of these fit, run the failing command with `--debug`, and open an issue on the c0mpute repository with the output (secrets are redacted).
