"""c0mpute model host worker, embedded into the c0mpute binary (model_host.rs).

One long-lived process per node. It never touches the network: the node
downloads each model's weights (from c0mpute storage, Hugging Face only as a
fallback), checks them, and hands this process a local directory. Repository
code is never run (trust_remote_code is always False).

Protocol: one JSON object per line on stdin, one JSON answer per line on
stdout, in order.

  {"op": "ping"}                                        -> {"ok": true, "versions": {...}}
  {"op": "load", "id", "path", "family"}                -> {"ok": true, "dims", "rss_mb"}
  {"op": "unload", "id"}                                -> {"ok": true}
  {"op": "encode", "id", "texts", "input_type"?}        -> {"ok": true, "kind", "dims", "vectors", "tokens"}
  {"op": "score", "id", "query", "documents"}           -> {"ok": true, "scores", "tokens"}

Families: dense (SentenceTransformer), sparse (SparseEncoder), rerank
(CrossEncoder). A dense model asked to score ranks by cosine similarity.
A failed request answers {"ok": false, "error", "status"}: 400 for a bad
request, 500 for anything else.
"""
import gc
import json
import os
import sys
import traceback

_out = sys.stdout
sys.stdout = sys.stderr  # libraries print; only answers go to the real stdout

MODELS = {}


def rss_mb():
    try:
        with open("/proc/self/status") as f:
            for line in f:
                if line.startswith("VmRSS"):
                    return int(line.split()[1]) // 1024
    except OSError:
        pass
    return None


class BadRequest(Exception):
    pass


def threads():
    n = int(os.environ.get("C0MPUTE_JOB_CPU_THREADS") or 0)
    if n > 0:
        import torch

        torch.set_num_threads(n)


def count_tokens(model, texts):
    tok = getattr(model, "tokenizer", None)
    if tok is None:
        return sum(max(1, len(t) // 4) for t in texts)
    try:
        enc = tok(list(texts), add_special_tokens=True, truncation=True)
        return sum(len(ids) for ids in enc["input_ids"])
    except Exception:
        return sum(max(1, len(t) // 4) for t in texts)


def load(req):
    from sentence_transformers import CrossEncoder, SentenceTransformer, SparseEncoder

    family, path, mid = req["family"], req["path"], req["id"]
    if mid in MODELS:
        return {"dims": MODELS[mid].get("dims"), "rss_mb": rss_mb()}
    kw = {"device": "cpu", "trust_remote_code": False, "local_files_only": True}
    if family == "dense":
        model = SentenceTransformer(path, **kw)
        dims = int(model.get_sentence_embedding_dimension() or 0) or None
    elif family == "sparse":
        model = SparseEncoder(path, **kw)
        dims = None
    elif family == "rerank":
        model = CrossEncoder(path, **kw)
        dims = None
    else:
        raise BadRequest(f"family {family!r} is not served by this runtime yet")
    MODELS[mid] = {"model": model, "family": family, "dims": dims}
    return {"dims": dims, "rss_mb": rss_mb()}


def get(mid):
    entry = MODELS.get(mid)
    if entry is None:
        raise BadRequest(f"{mid} is not loaded")
    return entry


def texts_of(value, name):
    if not isinstance(value, list) or not value or not all(isinstance(t, str) for t in value):
        raise BadRequest(f"{name} must be a non-empty list of strings")
    return value


def prompt_for(model, input_type):
    """`query` / `document` -> the model's own prompt of that name, if it has one."""
    prompts = getattr(model, "prompts", None) or {}
    if input_type and input_type in prompts:
        return input_type
    if input_type == "document" and "passage" in prompts:
        return "passage"
    return None


def encode(req):
    entry = get(req["id"])
    model, family = entry["model"], entry["family"]
    texts = texts_of(req.get("texts"), "texts")
    tokens = count_tokens(model, texts)
    if family == "dense":
        name = prompt_for(model, req.get("input_type"))
        vecs = model.encode(texts, batch_size=32, normalize_embeddings=True, convert_to_numpy=True, prompt_name=name)
        vectors = [[round(float(x), 7) for x in v] for v in vecs]
        return {"kind": "dense", "dims": len(vectors[0]), "vectors": vectors, "tokens": tokens}
    if family == "sparse":
        enc = model.encode_document if req.get("input_type") != "query" else model.encode_query
        sp = enc(texts, batch_size=32, convert_to_tensor=True).coalesce().cpu()
        idx, vals = sp.indices(), sp.values()
        rows = [{"indices": [], "values": []} for _ in texts]
        for k in range(vals.shape[0]):
            r = rows[int(idx[0, k])]
            r["indices"].append(int(idx[1, k]))
            r["values"].append(round(float(vals[k]), 6))
        for r in rows:
            order = sorted(range(len(r["indices"])), key=lambda i: r["indices"][i])
            r["indices"] = [r["indices"][i] for i in order]
            r["values"] = [r["values"][i] for i in order]
        return {"kind": "sparse", "dims": int(sp.shape[1]), "vectors": rows, "tokens": tokens}
    raise BadRequest(f"{req['id']} is a {family} model; it scores, it does not embed")


def score(req):
    entry = get(req["id"])
    model, family = entry["model"], entry["family"]
    query = req.get("query")
    if not isinstance(query, str) or not query:
        raise BadRequest("query must be a non-empty string")
    docs = texts_of(req.get("documents"), "documents")
    if family == "rerank":
        tokens = count_tokens(model, [query + " " + d for d in docs])
        scores = model.predict([(query, d) for d in docs], batch_size=32, convert_to_numpy=True)
        return {"scores": [round(float(s), 6) for s in scores], "tokens": tokens}
    if family == "dense":
        tokens = count_tokens(model, [query] + docs)
        q = model.encode([query], normalize_embeddings=True, prompt_name=prompt_for(model, "query"))
        d = model.encode(docs, batch_size=32, normalize_embeddings=True, prompt_name=prompt_for(model, "document"))
        return {"scores": [round(float(x), 6) for x in (d @ q[0])], "tokens": tokens}
    raise BadRequest(f"{req['id']} is a {family} model; it does not score")


def unload(req):
    MODELS.pop(req["id"], None)
    gc.collect()
    return {"rss_mb": rss_mb()}


def ping(_req):
    import sentence_transformers
    import torch
    import transformers

    return {
        "versions": {
            "sentence_transformers": sentence_transformers.__version__,
            "transformers": transformers.__version__,
            "torch": torch.__version__,
        },
        "loaded": sorted(MODELS),
        "rss_mb": rss_mb(),
    }


OPS = {"ping": ping, "load": load, "unload": unload, "encode": encode, "score": score}


def main():
    threads()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            op = OPS.get(req.get("op"))
            if op is None:
                raise BadRequest(f"unknown op {req.get('op')!r}")
            out = {"ok": True, **op(req)}
        except BadRequest as e:
            out = {"ok": False, "status": 400, "error": str(e)[:500]}
        except Exception as e:  # noqa: BLE001
            traceback.print_exc(file=sys.stderr)
            out = {"ok": False, "status": 500, "error": f"{type(e).__name__}: {e}"[:500]}
        _out.write(json.dumps(out, separators=(",", ":"), allow_nan=False) + "\n")
        _out.flush()


main()
