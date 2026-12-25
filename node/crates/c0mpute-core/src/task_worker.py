"""c0mpute task model worker, embedded into the c0mpute binary (model_host.rs).

The second process of the model host: models that take or make an image, a
sound, a 3D mesh or a series of numbers. It is apart from model_worker.py, with
its own virtualenv, so a slow image never holds up embeddings.

It never touches the network: the node hands it a local directory of checked
weights. Repository code is never run (trust_remote_code is always False).

Protocol: one JSON object per line on stdin, one JSON answer per line on
stdout, in order.

  {"op": "ping"}                          -> {"ok": true, "versions": {...}}
  {"op": "load", "id", "path", "family"}  -> {"ok": true, "rss_mb"}
  {"op": "unload", "id"}                  -> {"ok": true}
  {"op": "run", "id", "input": {...}}     -> {"ok": true, "output": {...}, "units", "unit"}

  family    input                                              output
  cutout    image, format?, background?                        image (transparent), mime, width, height
  upscale   image, format?                                     image, mime, width, height, scale
  detect    image, threshold?                                  objects [{label, score, box}], width, height
  mesh      image, resolution?, remove_background?             model (GLB), mime, vertices, faces
  diarize   audio, speakers?                                   segments [{start, end, speaker}], speakers, duration
  forecast  series, horizon, quantiles?                        forecasts [{median, quantiles}]

Images, sounds and files travel as base64. A failed request answers
{"ok": false, "error", "status"}: 400 for a bad request, 500 for anything else.
"""
import base64
import gc
import io
import json
import math
import os
import subprocess
import sys
import traceback

_out = sys.stdout
sys.stdout = sys.stderr  # libraries print; only answers go to the real stdout

MODELS = {}
MAX_PIXELS = 24_000_000
MAX_FILE = 6 * 1024 * 1024  # base64 of it fits the network's 10 MiB blob
MAX_AUDIO_S = 2 * 60 * 60
RATE = 16000


class BadRequest(Exception):
    pass


def threads():
    return max(1, int(os.environ.get("C0MPUTE_JOB_CPU_THREADS") or 0) or (os.cpu_count() or 1))


def rss_mb():
    try:
        with open("/proc/self/status") as f:
            for line in f:
                if line.startswith("VmRSS"):
                    return int(line.split()[1]) // 1024
    except OSError:
        pass
    return None


def number(inp, key, default, low, high, whole=False):
    v = inp.get(key)
    if v is None:
        return default
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or not low <= v <= high:
        raise BadRequest(f"{key} must be a number from {low} to {high}")
    if whole and int(v) != v:
        raise BadRequest(f"{key} must be a whole number")
    return int(v) if whole else float(v)


def blob(inp, key):
    v = inp.get(key)
    if not isinstance(v, str) or not v:
        raise BadRequest(f"{key} must be base64")
    try:
        return base64.b64decode(v, validate=True)
    except ValueError:
        raise BadRequest(f"{key} is not valid base64") from None


# ── images ────────────────────────────────────────────────────────────────


def open_image(raw):
    from PIL import Image, ImageOps

    try:
        im = Image.open(io.BytesIO(raw), formats=["JPEG", "PNG", "WEBP"])
        if im.width * im.height > MAX_PIXELS:
            raise BadRequest(f"the image is over {MAX_PIXELS // 1_000_000} megapixels")
        im.load()
    except BadRequest:
        raise
    except Exception:
        raise BadRequest("the image must be a JPEG, PNG or WebP") from None
    if min(im.size) < 16:
        raise BadRequest("the image must be at least 16 pixels on each side")
    return ImageOps.exif_transpose(im)


def rgb(im):
    """RGB, with any transparency laid on white."""
    from PIL import Image

    if im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info:
        im = im.convert("RGBA")
        flat = Image.new("RGBA", im.size, (255, 255, 255, 255))
        return Image.alpha_composite(flat, im).convert("RGB")
    return im.convert("RGB")


def image_out(im, fmt):
    """`im` encoded as asked. One too big for the network comes back as WebP."""
    if fmt not in (None, "png", "webp", "jpeg"):
        raise BadRequest('format must be "png", "webp" or "jpeg"')
    if fmt == "jpeg" and im.mode == "RGBA":
        raise BadRequest("a transparent image cannot be a JPEG; use png or webp, or give a background")
    fmt = fmt or "png"
    tries = {"png": [("PNG", {})], "webp": [("WEBP", {"quality": 95})], "jpeg": [("JPEG", {"quality": 95})]}[fmt]
    for enc, kw in [*tries, ("WEBP", {"quality": 90}), ("WEBP", {"quality": 75})]:
        buf = io.BytesIO()
        im.save(buf, enc, **kw)
        if buf.tell() <= MAX_FILE:
            return {
                "image": base64.b64encode(buf.getvalue()).decode(),
                "mime": f"image/{enc.lower()}",
                "width": im.width,
                "height": im.height,
            }
    raise BadRequest("the result is too large to send back; use a smaller image")


def color(v):
    from PIL import ImageColor

    try:
        return ImageColor.getrgb(v)[:3]
    except (ValueError, AttributeError, TypeError):
        raise BadRequest('background must be a color such as "#ffffff" or "white"') from None


class Cutout:
    """BiRefNet, as ONNX: one 1024x1024 picture in, a foreground mask out."""

    def __init__(self, path):
        import onnxruntime as ort

        o = ort.SessionOptions()
        o.intra_op_num_threads = threads()
        # Give the memory back between images, and hold less of it during one.
        o.enable_cpu_mem_arena = False
        o.enable_mem_pattern = False
        self.s = ort.InferenceSession(os.path.join(path, "onnx", "model.onnx"), o, providers=["CPUExecutionProvider"])
        self.name = self.s.get_inputs()[0].name

    def mask(self, im):
        import numpy as np
        from PIL import Image

        x = np.asarray(im.resize((1024, 1024), Image.BILINEAR), dtype=np.float32) / 255
        x = (x - np.array([0.485, 0.456, 0.406], np.float32)) / np.array([0.229, 0.224, 0.225], np.float32)
        y = self.s.run(None, {self.name: x.transpose(2, 0, 1)[None]})[-1][0, 0].astype(np.float32)
        y = 1 / (1 + np.exp(-np.clip(y, -30, 30)))
        return Image.fromarray((y * 255).round().astype("uint8")).resize(im.size, Image.BILINEAR)

    def run(self, inp):
        from PIL import Image

        fmt, back = inp.get("format"), inp.get("background")
        back = None if back is None else color(back)
        if fmt == "jpeg" and back is None:
            raise BadRequest("a transparent image cannot be a JPEG; use png or webp, or give a background")
        im = rgb(open_image(blob(inp, "image")))
        mask = self.mask(im)
        if back is None:
            out = im.convert("RGBA")
            out.putalpha(mask)
        else:
            out = Image.composite(im, Image.new("RGB", im.size, back), mask)
        return image_out(out, fmt), 1, "image"


class Upscale:
    """Swin2SR, in overlapping tiles so memory does not grow with the image."""

    TILE, PAD = 192, 16
    MAX_IN = 420_000  # 768x512: a few minutes on a small CPU

    def __init__(self, path):
        import torch
        from transformers import Swin2SRForImageSuperResolution

        torch.set_num_threads(threads())
        self.torch = torch
        self.m = Swin2SRForImageSuperResolution.from_pretrained(path, local_files_only=True).eval()
        self.scale = int(self.m.config.upscale)

    def run(self, inp):
        import numpy as np
        from PIL import Image

        torch, s, pad = self.torch, self.scale, self.PAD
        im = rgb(open_image(blob(inp, "image")))
        w, h = im.size
        if w * h > self.MAX_IN:
            raise BadRequest(f"the image is {w}x{h}; upscaling takes up to {self.MAX_IN} pixels, such as 768x512")
        x = torch.from_numpy(np.asarray(im).astype("float32") / 255).permute(2, 0, 1)[None]
        out = np.empty((h * s, w * s, 3), dtype="uint8")
        for top in range(0, h, self.TILE):
            for left in range(0, w, self.TILE):
                bottom, right = min(h, top + self.TILE), min(w, left + self.TILE)
                t0, l0, b0, r0 = max(0, top - pad), max(0, left - pad), min(h, bottom + pad), min(w, right + pad)
                piece = x[:, :, t0:b0, l0:r0]
                ph, pw = piece.shape[2:]
                # The model works in 8 pixel windows; fill up to one by repeating the edge.
                fill = torch.nn.functional.pad(piece, (0, -pw % 8, 0, -ph % 8), mode="replicate")
                with torch.inference_mode():
                    y = self.m(pixel_values=fill).reconstruction[0]
                y = y[:, (top - t0) * s : (bottom - t0) * s, (left - l0) * s : (right - l0) * s]
                out[top * s : bottom * s, left * s : right * s] = (
                    (y.clamp(0, 1) * 255).round().byte().permute(1, 2, 0).numpy()
                )
        got = image_out(Image.fromarray(out), inp.get("format"))
        return {**got, "scale": s}, max(1, math.ceil(w * h / 262_144)), "tile"


class Detect:
    """RT-DETR: boxes around the 80 everyday COCO classes."""

    def __init__(self, path):
        import torch
        from transformers import AutoImageProcessor, AutoModelForObjectDetection

        torch.set_num_threads(threads())
        self.torch = torch
        self.p = AutoImageProcessor.from_pretrained(path, local_files_only=True, trust_remote_code=False)
        self.m = AutoModelForObjectDetection.from_pretrained(path, local_files_only=True, trust_remote_code=False).eval()

    def run(self, inp):
        th = number(inp, "threshold", 0.5, 0, 1)
        im = rgb(open_image(blob(inp, "image")))
        with self.torch.inference_mode():
            out = self.m(**self.p(images=im, return_tensors="pt"))
        r = self.p.post_process_object_detection(out, target_sizes=[(im.height, im.width)], threshold=th)[0]
        objects = []
        for score, label, box in zip(r["scores"].tolist(), r["labels"].tolist(), r["boxes"].tolist(), strict=True):
            x0, y0, x1, y1 = box
            box = [max(0.0, x0), max(0.0, y0), min(float(im.width), x1), min(float(im.height), y1)]
            objects.append(
                {"label": self.m.config.id2label[label], "score": round(score, 4), "box": [round(v, 1) for v in box]}
            )
        objects.sort(key=lambda o: -o["score"])
        return {"objects": objects, "width": im.width, "height": im.height}, 1, "image"


# ── image to 3D ───────────────────────────────────────────────────────────
#
# TripoSR, inference only: https://github.com/VAST-AI-Research/TripoSR
# MIT License, Copyright (c) 2024 Tripo AI & Stability AI. The layer names are
# the original's, so its checkpoint loads as published.


def triposr():
    import torch
    import torch.nn.functional as F
    from torch import nn
    from transformers import ViTConfig, ViTModel

    class Attention(nn.Module):
        def __init__(self, dim, context, heads):
            super().__init__()
            self.heads = heads
            self.to_q = nn.Linear(dim, dim, bias=False)
            self.to_k = nn.Linear(context, dim, bias=False)
            self.to_v = nn.Linear(context, dim, bias=False)
            self.to_out = nn.ModuleList([nn.Linear(dim, dim), nn.Identity()])

        def forward(self, x, context):
            split = lambda t: t.unflatten(-1, (self.heads, -1)).transpose(1, 2)  # noqa: E731
            y = F.scaled_dot_product_attention(split(self.to_q(x)), split(self.to_k(context)), split(self.to_v(context)))
            return self.to_out[0](y.transpose(1, 2).flatten(2))

    class GEGLU(nn.Module):
        def __init__(self, dim, inner):
            super().__init__()
            self.proj = nn.Linear(dim, inner * 2)

        def forward(self, x):
            a, gate = self.proj(x).chunk(2, dim=-1)
            return a * F.gelu(gate)

    class FeedForward(nn.Module):
        def __init__(self, dim):
            super().__init__()
            self.net = nn.ModuleList([GEGLU(dim, dim * 4), nn.Identity(), nn.Linear(dim * 4, dim)])

        def forward(self, x):
            return self.net[2](self.net[0](x))

    class Block(nn.Module):
        def __init__(self, dim, context, heads):
            super().__init__()
            self.norm1, self.attn1 = nn.LayerNorm(dim), Attention(dim, dim, heads)
            self.norm2, self.attn2 = nn.LayerNorm(dim), Attention(dim, context, heads)
            self.norm3, self.ff = nn.LayerNorm(dim), FeedForward(dim)

        def forward(self, x, context):
            y = self.norm1(x)
            x = x + self.attn1(y, y)
            x = x + self.attn2(self.norm2(x), context)
            return x + self.ff(self.norm3(x))

    class Backbone(nn.Module):
        def __init__(self, dim=1024, context=768, heads=16, layers=16):
            super().__init__()
            self.norm = nn.GroupNorm(32, dim, eps=1e-6)
            self.proj_in = nn.Linear(dim, dim)
            self.transformer_blocks = nn.ModuleList([Block(dim, context, heads) for _ in range(layers)])
            self.proj_out = nn.Linear(dim, dim)

        def forward(self, x, context):
            y = self.proj_in(self.norm(x).transpose(1, 2))
            for b in self.transformer_blocks:
                y = b(y, context)
            return x + self.proj_out(y).transpose(1, 2)

    class Holder(nn.Module):
        """A named place for parts, so their names match the checkpoint's."""

    class TSR(nn.Module):
        RADIUS = 0.87

        def __init__(self):
            super().__init__()
            self.image_tokenizer = Holder()
            self.image_tokenizer.model = ViTModel(ViTConfig())  # facebook/dino-vitb16's shape
            self.tokenizer = Holder()
            self.tokenizer.embeddings = nn.Parameter(torch.zeros(3, 1024, 32, 32))
            self.backbone = Backbone()
            self.post_processor = Holder()
            self.post_processor.upsample = nn.ConvTranspose2d(1024, 40, kernel_size=2, stride=2)
            layers = [nn.Linear(120, 64), nn.SiLU()]
            for _ in range(8):
                layers += [nn.Linear(64, 64), nn.SiLU()]
            self.decoder = Holder()
            self.decoder.layers = nn.Sequential(*layers, nn.Linear(64, 4))

        def scene(self, x):
            """(1, 3, 512, 512) in 0..1 -> the triplane, (3, 40, 64, 64)."""
            mean = torch.tensor([0.485, 0.456, 0.406]).view(1, 3, 1, 1)
            std = torch.tensor([0.229, 0.224, 0.225]).view(1, 3, 1, 1)
            seen = self.image_tokenizer.model((x - mean) / std, interpolate_pos_encoding=True).last_hidden_state
            tokens = self.tokenizer.embeddings.permute(1, 0, 2, 3).flatten(1)[None]
            planes = self.backbone(tokens, seen)[0].unflatten(1, (3, 32, 32)).transpose(0, 1)
            return self.post_processor.upsample(planes)

        def query(self, planes, points):
            """Points in -RADIUS..RADIUS -> (density, color), a slice at a time."""
            dens, cols = [], []
            for p in (points / self.RADIUS).split(200_000):
                at = torch.stack([p[:, [0, 1]], p[:, [0, 2]], p[:, [1, 2]]])[:, None]
                f = F.grid_sample(planes, at, align_corners=False, mode="bilinear")
                y = self.decoder.layers(f[:, :, 0].permute(2, 0, 1).flatten(1))
                dens.append(torch.exp(y[:, 0] - 1.0))
                cols.append(torch.sigmoid(y[:, 1:]))
            return torch.cat(dens), torch.cat(cols)

    return TSR()


class Mesh:
    def __init__(self, path):
        import torch

        torch.set_num_threads(threads())
        self.torch = torch
        self.m = triposr().eval()
        sd = torch.load(os.path.join(path, "model.ckpt"), map_location="cpu", weights_only=True, mmap=True)
        self.m.load_state_dict(sd, strict=True)

    def framed(self, im, keep):
        """The object alone, centered, on the grey the model was trained with."""
        import numpy as np
        from PIL import Image

        im = im.convert("RGBA")
        if not keep and im.getextrema()[3][0] == 255:
            raise BadRequest(
                "the image has a background; cut the object out first (/v1/tasks/cutout), "
                "or send remove_background: false to use the image as it is"
            )
        if not keep:
            box = im.getchannel("A").point(lambda a: 255 if a > 10 else 0).getbbox()
            if box is None:
                raise BadRequest("the image is empty")
            im = im.crop(box)
            side = round(max(im.size) / 0.85)
        else:
            side = max(im.size)
        square = Image.new("RGBA", (side, side), (0, 0, 0, 0))
        square.paste(im, ((side - im.width) // 2, (side - im.height) // 2))
        a = np.asarray(square.resize((512, 512), Image.LANCZOS), dtype=np.float32) / 255
        return a[:, :, :3] * a[:, :, 3:] + 0.5 * (1 - a[:, :, 3:])

    def run(self, inp):
        import mcubes
        import numpy as np
        import trimesh

        torch, m = self.torch, self.m
        n = number(inp, "resolution", 192, 64, 256, whole=True)
        keep = inp.get("remove_background") is False
        x = self.framed(open_image(blob(inp, "image")), keep)
        with torch.inference_mode():
            planes = m.scene(torch.from_numpy(x).permute(2, 0, 1)[None])
            line = torch.linspace(-m.RADIUS, m.RADIUS, n)
            grid = torch.stack(torch.meshgrid(line, line, line, indexing="ij"), dim=-1).reshape(-1, 3)
            density, _ = m.query(planes, grid)
            verts, faces = mcubes.marching_cubes(density.view(n, n, n).numpy().astype("float64"), 25.0)
            if len(faces) == 0:
                raise BadRequest("no object was found in the image")
            verts = (verts / (n - 1) * 2 - 1) * m.RADIUS
            _, colors = m.query(planes, torch.from_numpy(verts.astype("float32")))
        # TripoSR is z up with the front along x; GLB viewers are y up, front along z.
        verts = np.stack([verts[:, 1], verts[:, 2], verts[:, 0]], axis=1).astype("float32")
        mesh = trimesh.Trimesh(vertices=verts, faces=faces, vertex_colors=(colors.numpy() * 255).round().astype("uint8"), process=False)
        if mesh.volume < 0:
            mesh.invert()
        glb = mesh.export(file_type="glb")
        if len(glb) > MAX_FILE:
            raise BadRequest("the 3D model is too large to send back; use a lower resolution")
        out = {
            "model": base64.b64encode(glb).decode(),
            "mime": "model/gltf-binary",
            "vertices": len(mesh.vertices),
            "faces": len(mesh.faces),
        }
        return out, 1, "model"


# ── sound ─────────────────────────────────────────────────────────────────


def decode_audio(raw):
    """Any common sound file -> mono float32 at 16 kHz."""
    import imageio_ffmpeg
    import numpy as np

    cmd = [
        imageio_ffmpeg.get_ffmpeg_exe(), "-v", "error", "-nostdin", "-protocol_whitelist", "pipe",
        "-i", "pipe:0", "-vn", "-t", str(MAX_AUDIO_S + 1), "-ac", "1", "-ar", str(RATE), "-f", "f32le", "pipe:1",
    ]  # fmt: skip
    p = subprocess.run(cmd, input=raw, capture_output=True, timeout=300, check=False)
    x = np.frombuffer(p.stdout[: len(p.stdout) // 4 * 4], dtype=np.float32)
    if p.returncode != 0 or len(x) == 0:
        raise BadRequest("the audio could not be read; send mp3, ogg, opus, webm, flac or wav (m4a needs faststart)")
    if len(x) > MAX_AUDIO_S * RATE:
        raise BadRequest(f"the audio is over {MAX_AUDIO_S // 3600} hours")
    return x


class Diarize:
    """Who speaks when: pyannote's segmentation plus a speaker embedding."""

    # How unlike two voices must be. 0.7 and 0.8 both count the speakers right
    # in sherpa-onnx's four test recordings; 0.5 hears people who are not there.
    APART = 0.75

    def __init__(self, path):
        self.path = path
        self.build(-1)  # a bad file fails the load, not the first call

    def build(self, speakers):
        import sherpa_onnx as so

        cfg = so.OfflineSpeakerDiarizationConfig(
            segmentation=so.OfflineSpeakerSegmentationModelConfig(
                pyannote=so.OfflineSpeakerSegmentationPyannoteModelConfig(model=os.path.join(self.path, "model.onnx")),
                num_threads=threads(),
            ),
            embedding=so.SpeakerEmbeddingExtractorConfig(
                model=os.path.join(self.path, "embedding.onnx"), num_threads=threads()
            ),
            clustering=so.FastClusteringConfig(num_clusters=speakers, threshold=self.APART),
            min_duration_on=0.3,
            min_duration_off=0.5,
        )
        if not cfg.validate():
            raise ValueError("the speaker models did not load")
        return so.OfflineSpeakerDiarization(cfg)

    def run(self, inp):
        speakers = number(inp, "speakers", -1, 1, 20, whole=True)
        x = decode_audio(blob(inp, "audio"))
        got = self.build(speakers).process(x).sort_by_start_time()
        names = {}
        segments = []
        for r in got:
            who = names.setdefault(r.speaker, f"speaker_{len(names) + 1}")
            segments.append({"start": round(r.start, 2), "end": round(r.end, 2), "speaker": who})
        seconds = len(x) / RATE
        out = {"segments": segments, "speakers": len(names), "duration": round(seconds, 2)}
        return out, max(1, math.ceil(seconds / 60)), "minute"


# ── numbers ───────────────────────────────────────────────────────────────


class Forecast:
    """Chronos-2: the likely next values of a series, with a range."""

    MAX_SERIES, MAX_POINTS, MAX_HORIZON = 64, 8192, 1024

    def __init__(self, path):
        import torch
        from chronos import BaseChronosPipeline

        torch.set_num_threads(threads())
        self.torch = torch
        self.p = BaseChronosPipeline.from_pretrained(path, device_map="cpu", local_files_only=True)

    def run(self, inp):
        rows = inp.get("series")
        if isinstance(rows, list) and rows and not isinstance(rows[0], list):
            rows = [rows]
        if not isinstance(rows, list) or not 1 <= len(rows) <= self.MAX_SERIES:
            raise BadRequest(f"series must be a list of numbers, or 1 to {self.MAX_SERIES} such lists")
        data = []
        for r in rows:
            if not isinstance(r, list) or not 3 <= len(r) <= self.MAX_POINTS:
                raise BadRequest(f"each series must hold 3 to {self.MAX_POINTS} numbers")
            if any(v is not None and (isinstance(v, bool) or not isinstance(v, (int, float))) for v in r):
                raise BadRequest("each value must be a number, or null where it is missing")
            if all(v is None for v in r):
                raise BadRequest("a series cannot be all null")
            data.append(self.torch.tensor([math.nan if v is None else float(v) for v in r]))
        horizon = number(inp, "horizon", None, 1, self.MAX_HORIZON, whole=True)
        if horizon is None:
            raise BadRequest("horizon is required: how many future values to forecast")
        levels = inp.get("quantiles")
        levels = [0.1, 0.9] if levels is None else levels
        if (
            not isinstance(levels, list)
            or len(levels) > 9
            or not all(isinstance(q, float) and 0.01 <= q <= 0.99 for q in levels)
        ):
            raise BadRequest("quantiles must be up to 9 numbers from 0.01 to 0.99")
        asked = sorted({0.5, *levels})
        quantiles, _ = self.p.predict_quantiles(data, prediction_length=horizon, quantile_levels=asked)
        forecasts = []
        for q in quantiles:
            q = q.reshape(-1, horizon, len(asked))[0]
            rows = {lev: [round(v, 6) for v in q[:, k].tolist()] for k, lev in enumerate(asked)}
            forecasts.append({"median": rows[0.5], "quantiles": {str(lev): rows[lev] for lev in sorted(set(levels))}})
        return {"horizon": horizon, "forecasts": forecasts}, len(data), "series"


# ── the loop ──────────────────────────────────────────────────────────────

FAMILIES = {
    "cutout": Cutout,
    "upscale": Upscale,
    "detect": Detect,
    "mesh": Mesh,
    "diarize": Diarize,
    "forecast": Forecast,
}


def load(req):
    make = FAMILIES.get(req["family"])
    if make is None:
        raise BadRequest(f"family {req['family']!r} is not served by this runtime")
    if req["id"] not in MODELS:
        MODELS[req["id"]] = make(req["path"])
    return {"rss_mb": rss_mb()}


def run(req):
    m = MODELS.get(req["id"])
    if m is None:
        raise BadRequest(f"{req['id']} is not loaded")
    inp = req.get("input")
    if not isinstance(inp, dict):
        raise BadRequest("input must be an object")
    output, units, unit = m.run(inp)
    return {"output": output, "units": units, "unit": unit}


def unload(req):
    MODELS.pop(req["id"], None)
    gc.collect()
    return {"rss_mb": rss_mb()}


def ping(_req):
    from importlib.metadata import version

    names = ["torch", "transformers", "onnxruntime", "sherpa-onnx", "chronos-forecasting"]
    return {"versions": {n: version(n) for n in names}, "loaded": sorted(MODELS), "rss_mb": rss_mb()}


OPS = {"ping": ping, "load": load, "unload": unload, "run": run}


def main():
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


if __name__ == "__main__":
    main()
