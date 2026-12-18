# Serve a model you already run (vLLM, llama-server)

A c0mpute worker can answer chat jobs from a model server you already run. It
sends that server ordinary `/v1/chat/completions` requests. It never loads,
swaps, restarts or stops your model, so other marketplaces can keep using the
same server.

Needs c0mpute v0.3.195 or later.

## Configure

`~/.config/c0mpute/config.toml`:

```toml
roles = ["inference"]
roles_only = true                     # no other role may use this GPU

[inference]
url = "http://127.0.0.1:8000"         # your server; a trailing /v1 is fine
max_concurrent = 1                    # at most one c0mpute request at a time
# api_key_file = "/home/you/.config/c0mpute/vllm.key"   # only with vLLM --api-key
```

Top-level keys go above the first `[section]`. Then restart the worker:

```sh
systemctl --user restart c0mpute-worker   # or: c0mpute worker stop; c0mpute worker start -d
c0mpute status
```

`c0mpute status` should show `worker: running` and
`inference: serving <your model's id>`. If it does not, it says why (nothing at
that address, or the API key was refused). Before v0.3.198 it said
`worker: not running` for a worker started by systemd, and had no inference
line; there, read `worker_process` and `role_states` in
`c0mpute worker status --json`.

## What each setting does

- **`roles_only`**: without it a worker on an NVIDIA card also takes speech,
  image, music and video jobs, which load their own models into VRAM. It also
  turns off storage, hosting and live relay on this node.
- **`max_concurrent = 1`**: the worker bids only while it has no c0mpute
  request running. The limit covers c0mpute only; requests your other
  marketplaces send to the same server are not counted.
- **`api_key_file`**: the key is sent only to `url`.

The environment variables `C0MPUTE_INFERENCE_URL`,
`C0MPUTE_INFERENCE_CONCURRENCY` and `C0MPUTE_INFERENCE_API_KEY` override the
file, but the installed service does not see variables set in your shell.

## How your node is ranked

Buyers' chats go first to a node that answers at GPU speed, before every CPU
node. A node serving from your own runtime has no graphics card on the machine
the worker runs on, so the worker does not go by the card: it times its own
answers. Once at least 3 of its last 16 answers (of 32 tokens or more) come
back, and their median is 50 output tokens a second or faster, counted over the
whole answer, its bids say GPU. Until then, and after a restart, it bids as a
CPU node and still wins chats whenever no GPU node is free, which is how it
gets its first measurements. A CPU decodes a 4B model at 10 to 30 tokens a
second; a GPU does several times 50.

## Model name

Buyers ask for the id your server lists at `/v1/models`, exactly. With vLLM
that is `--served-model-name`. Check it with:

```sh
curl -s http://127.0.0.1:8000/v1/models
```

Qwen3-family models on vLLM are asked to answer without thinking first
(`enable_thinking: false`), because a thinking model can use up the whole
token limit before it writes an answer.

## Do not also run the Infernet daemon here

`c0mpute worker start` with `roles_only` does not start it. If an earlier
install did, it takes jobs separately and pulls Infernet's house models:

```sh
infernet house-models off
infernet stop
```

## Test it

From any machine, with no sign-in and no balance:

```sh
c0mpute chat --p2p --debug -m Qwen3.6-35B-A3B "Say hi"
```

The `p2p.done` line names the worker that answered. Through c0mpute.com
instead, from a machine signed in with `c0mpute chat login` (this spends your
free queries or balance):

```sh
c0mpute chat --debug -m Qwen3.6-35B-A3B "Say hi"
```

There the `served_by` line names the worker. The last 8 characters of
its id are the node's id on [c0mpute.com/nodes](https://c0mpute.com/nodes).
