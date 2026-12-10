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
  {"op": "extract", "id", "texts", "labels", "threshold"?, "multi_label"?}
                                                        -> {"ok": true, "kind", "results", "tokens"}

Families: dense (SentenceTransformer), sparse (SparseEncoder), rerank
(CrossEncoder), colbert (late interaction, scores by MaxSim), gliner (finds
spans of the given labels), zero-shot (scores the given labels against each
text). A dense model asked to score ranks by cosine similarity.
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


def tokenizer_of(path):
    from transformers import AutoTokenizer, PreTrainedTokenizerFast

    try:
        return AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False)
    except ValueError:  # a tokenizer class only transformers 5 knows
        cfg = json.load(open(os.path.join(path, "tokenizer_config.json")))
        special = {k: v for k, v in cfg.items() if k.endswith("_token") and isinstance(v, str)}
        return PreTrainedTokenizerFast(tokenizer_file=os.path.join(path, "tokenizer.json"), **special)


class Colbert:
    """A late-interaction model: one vector per token, scored by MaxSim.

    Two published layouts. Stanford's: a BERT plus a `linear.weight` in the
    same file, settings in artifact.metadata. PyLate's: a sentence-transformers
    folder whose modules are the encoder and one or more Dense layers.
    """

    MAX_DOC = 512  # read at least this much of a document, when the model can
    CAP = 2048

    def __init__(self, path):
        import string

        import torch
        from transformers import AutoConfig, AutoModel

        self.torch = torch
        self.tokenizer = tok = tokenizer_of(path)
        config = AutoConfig.from_pretrained(path, local_files_only=True, trust_remote_code=False)
        # Saved by transformers 5: the sliding layers' rope is named another way.
        rope = getattr(config, "rope_parameters", None) or {}
        for key, attr in (("full_attention", "global_rope_theta"), ("sliding_attention", "local_rope_theta")):
            theta = (rope.get(key) or {}).get("rope_theta") if isinstance(rope.get(key), dict) else None
            if theta:
                setattr(config, attr, float(theta))
        kw = {"config": config, "local_files_only": True, "trust_remote_code": False}
        self.encoder = AutoModel.from_pretrained(path, **kw).float().eval()
        read = lambda name: json.load(open(os.path.join(path, name)))  # noqa: E731
        punct = list(string.punctuation)
        if os.path.exists(os.path.join(path, "artifact.metadata")):
            meta = read("artifact.metadata")
            w = self.tensors(path)["linear.weight"]
            self.layers = [(w, None, None)]
            self.q_mark = tok.convert_tokens_to_ids(meta.get("query_token_id") or "[unused0]")
            self.d_mark = tok.convert_tokens_to_ids(meta.get("doc_token_id") or "[unused1]")
            self.q_len = int(meta.get("query_maxlen") or 32)
            self.d_len = max(int(meta.get("doc_maxlen") or 180), self.MAX_DOC)
            self.expand, self.attend = True, bool(meta.get("attend_to_mask_tokens"))
            words = punct if meta.get("mask_punctuation", True) else []
        else:
            cfg = read("config_sentence_transformers.json")
            self.layers = []
            for mod in read("modules.json"):
                if not mod["type"].endswith(".Dense"):
                    continue
                c = read(os.path.join(mod["path"], "config.json"))
                act = c.get("activation_function", "Identity")
                if not act.endswith("Identity"):
                    raise ValueError(f"unsupported activation {act}")
                t = self.tensors(os.path.join(path, mod["path"]))
                self.layers.append((t["linear.weight"], t.get("linear.bias"), self.residual(t, c)))
            self.q_mark = tok.convert_tokens_to_ids(cfg.get("query_prefix") or "[Q] ")
            self.d_mark = tok.convert_tokens_to_ids(cfg.get("document_prefix") or "[D] ")
            self.q_len = min(int(cfg.get("query_length") or 32), self.CAP)
            self.d_len = min(max(int(cfg.get("document_length") or 180), self.MAX_DOC), self.CAP)
            self.expand, self.attend = cfg.get("do_query_expansion", True), bool(cfg.get("attend_to_expansion_tokens"))
            words = cfg.get("skiplist_words") or []
        if None in (self.q_mark, self.d_mark) or tok.unk_token_id in (self.q_mark, self.d_mark):
            raise ValueError("the tokenizer lacks the query and document markers")
        self.skip = {tok.convert_tokens_to_ids(w) for w in words} - {tok.unk_token_id, None}

    @staticmethod
    def tensors(path):
        f = os.path.join(path, "model.safetensors")
        if os.path.exists(f):
            from safetensors.torch import load_file

            return {k: v.float() for k, v in load_file(f).items() if "linear" in k or "residual" in k}
        import torch

        sd = torch.load(os.path.join(path, "pytorch_model.bin"), map_location="cpu", weights_only=True)
        return {k: v.float() for k, v in sd.items() if "linear" in k or "residual" in k}

    @staticmethod
    def residual(t, cfg):
        """None: no residual. "identity": add the input. A matrix: add it projected."""
        if not cfg.get("use_residual"):
            return None
        return t.get("residual.weight", "identity")

    def vectors(self, texts, query):
        torch, tok = self.torch, self.tokenizer
        limit = self.q_len if query else self.d_len
        pos = getattr(self.encoder.config, "max_position_embeddings", None)
        if pos:
            limit = min(limit, pos)
        # One place is kept for the marker that goes after the first token.
        ids = tok(list(texts), truncation=True, max_length=limit - 1)["input_ids"]
        mark = self.q_mark if query else self.d_mark
        ids = [[r[0], mark, *r[1:]] for r in ids]
        self.seen = sum(len(r) for r in ids)
        out = []
        step = 4 if max(len(r) for r in ids) > self.MAX_DOC else 16
        for a in range(0, len(ids), step):
            rows = ids[a : a + step]
            expand = query and self.expand
            width = limit if expand else max(len(r) for r in rows)
            fill = tok.mask_token_id if expand else (tok.pad_token_id or 0)
            x = torch.tensor([r + [fill] * (width - len(r)) for r in rows])
            on = 1 if expand and self.attend else 0
            m = torch.tensor([[1] * len(r) + [on] * (width - len(r)) for r in rows])
            with torch.no_grad():
                h = self.encoder(input_ids=x, attention_mask=m).last_hidden_state
                for w, b, res in self.layers:
                    y = torch.nn.functional.linear(h, w, b)
                    if isinstance(res, str):
                        y = y + h
                    elif res is not None:
                        y = y + torch.nn.functional.linear(h, res)
                    h = y
                h = torch.nn.functional.normalize(h, dim=-1)
            for k, r in enumerate(rows):
                n = width if expand else len(r)
                keep = range(n) if query else [j for j in range(n) if r[j] not in self.skip]
                out.append(h[k, list(keep)])
        return out

    def score(self, query, docs):
        q = self.vectors([query], True)[0]
        tokens = self.seen
        ds = self.vectors(docs, False)
        tokens += self.seen
        return [float((q @ d.T).max(dim=1).values.sum()) for d in ds], tokens


def load_gliner(path):
    """GLiNER. Its config names the public encoder it was trained from; the
    node downloaded that encoder's config and tokenizer into backbone/."""
    kept, cfg_path = os.path.join(path, "gliner_config.orig.json"), os.path.join(path, "gliner_config.json")
    if not os.path.exists(cfg_path):
        from gliner2 import GLiNER2

        return GLiNER2.from_pretrained(path), "gliner2"
    from gliner import GLiNER

    if not os.path.exists(kept):
        os.replace(cfg_path, kept)
    cfg = json.load(open(kept))
    for key in ("model_name", "labels_encoder"):
        local = os.path.join(path, "backbone", str(cfg.get(key)))
        if cfg.get(key) and os.path.isdir(local):
            cfg[key] = local
    with open(cfg_path, "w") as f:
        json.dump(cfg, f)
    model = GLiNER.from_pretrained(path, local_files_only=True, load_tokenizer=True, map_location="cpu")
    return model.eval(), "gliner"


def load_zero_shot(path):
    kind = json.load(open(os.path.join(path, "config.json"))).get("model_type")
    from transformers import AutoTokenizer

    tok = AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False)
    if kind == "GLiClass":
        from gliclass import GLiClassModel

        return GLiClassModel.from_pretrained(path, local_files_only=True).float().eval(), tok, "gliclass"
    from transformers import pipeline

    return pipeline("zero-shot-classification", model=path, tokenizer=tok, device=-1, torch_dtype="float32", trust_remote_code=False), tok, "nli"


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
    elif family == "colbert":
        model = Colbert(path)
        dims = None
    elif family == "gliner":
        model, variant = load_gliner(path)
        MODELS[mid] = {"model": model, "family": family, "dims": None, "variant": variant}
        return {"dims": None, "rss_mb": rss_mb()}
    elif family == "zero-shot":
        model, tok, variant = load_zero_shot(path)
        MODELS[mid] = {"model": model, "family": family, "dims": None, "variant": variant, "tokenizer": tok}
        return {"dims": None, "rss_mb": rss_mb()}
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
    if family == "colbert":
        scores, tokens = model.score(query, docs)
        return {"scores": [round(s, 6) for s in scores], "tokens": tokens}
    raise BadRequest(f"{req['id']} is a {family} model; it does not score")


WINDOW, OVERLAP = 200, 40  # words: a span finder only reads so much at once


def windows(text):
    """(start offset, piece) over `text`, in overlapping runs of words."""
    import re

    words = list(re.finditer(r"\S+", text))
    if len(words) <= WINDOW:
        return [(0, text)]
    out = []
    for a in range(0, len(words), WINDOW - OVERLAP):
        run = words[a : a + WINDOW]
        out.append((run[0].start(), text[run[0].start() : run[-1].end()]))
        if a + WINDOW >= len(words):
            break
    return out


def spans(entry, name, text, labels, threshold):
    model = entry["model"]
    # NuNER wants lower-case labels and leaves one entity in adjacent pieces.
    nuner = "NuNER" in name
    asked = {(lab.lower() if nuner else lab): lab for lab in labels}
    found = {}
    for at, piece in windows(text):
        if entry["variant"] == "gliner2":
            r = model.extract_entities(piece, list(asked), threshold=threshold, include_confidence=True, include_spans=True)
            got = [
                {"start": e["start"], "end": e["end"], "label": lab, "score": e["confidence"]}
                for lab, es in r["entities"].items()
                for e in es
            ]
        else:
            got = predict(model, piece, list(asked), threshold)
        got = [g for g in got if g["label"] in asked]
        got.sort(key=lambda g: (g["start"], g["end"]))
        if nuner:
            merged = []
            for g in got:
                last = merged[-1] if merged else None
                if last and last["label"] == g["label"] and g["start"] - last["end"] in (0, 1):
                    last["end"], last["score"] = g["end"], min(last["score"], g["score"])
                else:
                    merged.append(dict(g))
            got = merged
        for g in got:
            key = (g["start"] + at, g["end"] + at, asked[g["label"]])
            found[key] = max(found.get(key, 0.0), float(g["score"]))
    return [
        {"text": text[a:b], "label": lab, "start": a, "end": b, "score": round(sc, 6)}
        for (a, b, lab), sc in sorted(found.items())
    ]


def predict(model, text, labels, threshold):
    if hasattr(model, "inference"):
        out = model.inference([text], labels, threshold=threshold)
        if isinstance(out, tuple):  # an entity and relation model: entities first
            out = out[0]
        return out[0]
    return model.predict_entities(text, labels, threshold=threshold)


def extract(req):
    entry = get(req["id"])
    family = entry["family"]
    texts = texts_of(req.get("texts"), "texts")
    labels = list(dict.fromkeys(texts_of(req.get("labels"), "labels")))
    tokens = None
    if family == "gliner":
        th = req.get("threshold")
        th = 0.5 if th is None else float(th)
        results = [{"entities": spans(entry, req["id"], t, labels, th)} for t in texts]
        tokens = sum(max(1, len(t) // 4) for t in texts) + len(texts) * sum(max(1, len(x) // 4) for x in labels)
        return {"kind": "entities", "results": results, "tokens": tokens}
    if family != "zero-shot":
        raise BadRequest(f"{req['id']} is a {family} model; it does not extract")
    th = float(req.get("threshold") or 0.0)
    multi = bool(req.get("multi_label"))
    if entry["variant"] == "gliclass":
        from gliclass import ZeroShotClassificationPipeline

        # Scored label by label; for one answer the raw scores go through a softmax.
        pipe = ZeroShotClassificationPipeline(
            entry["model"], entry["tokenizer"], classification_type="multi-label", device="cpu", progress_bar=False
        )
        rows = []
        for r in pipe(texts, labels, threshold=0.0, batch_size=8):
            got = {x["label"]: float(x["score"]) for x in r}
            rows.append({lab: got.get(lab, 0.0) for lab in labels})
        if not multi:
            import math

            for r in rows:
                odds = {k: v / max(1e-9, 1 - v) for k, v in r.items()}  # e^logit
                total = sum(odds.values()) or 1.0
                r.update({k: (v / total if math.isfinite(v / total) else 0.0) for k, v in odds.items()})
    else:
        out = entry["model"](texts, candidate_labels=labels, multi_label=multi, batch_size=8)
        rows = [dict(zip(o["labels"], map(float, o["scores"]), strict=True)) for o in (out if isinstance(out, list) else [out])]
    results = [
        {"labels": [{"label": k, "score": round(v, 6)} for k, v in sorted(r.items(), key=lambda x: -x[1]) if v >= th]}
        for r in rows
    ]
    tokens = len(labels) * sum(len(i) for i in entry["tokenizer"](texts, truncation=True)["input_ids"])
    return {"kind": "labels", "results": results, "tokens": tokens}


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


OPS = {"ping": ping, "load": load, "unload": unload, "encode": encode, "score": score, "extract": extract}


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
