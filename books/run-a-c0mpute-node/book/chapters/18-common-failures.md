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

When none of these fit, run the failing command with `--debug`, and open an issue on the c0mpute repository with the output (secrets are redacted).
