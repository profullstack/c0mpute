#!/usr/bin/env python3
"""Run the task model worker (task_worker.py) on real weights and real files.

  python scripts/task-models-test.py [family ...]      # default: all

Needs the pinned packages of TASK_TORCH / TASK_PACKAGES (model_host.rs).
Downloads what models_catalog.json lists, talks to the worker over its JSON
lines, checks each answer and leaves the outputs in ./task-models-out.
"""
import base64
import io
import json
import math
import pathlib
import subprocess
import sys
import time
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
CORE = ROOT / "node/crates/c0mpute-core/src"
OUT = pathlib.Path("task-models-out")
OUT.mkdir(exist_ok=True)
FAMILIES = ["cutout", "upscale", "detect", "mesh", "diarize", "forecast"]


def get(url):
    req = urllib.request.Request(url, headers={"user-agent": "c0mpute-test"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def hf(repo, rev, path):
    return f"https://huggingface.co/{repo}/resolve/{rev}/{path}"


def b64(raw):
    return base64.b64encode(raw).decode()


class Worker:
    def __init__(self):
        self.p = subprocess.Popen(
            [sys.executable, "-u", str(CORE / "task_worker.py")], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
        )

    def ask(self, **req):
        t = time.time()
        self.p.stdin.write(json.dumps(req) + "\n")
        self.p.stdin.flush()
        line = self.p.stdout.readline()
        if not line:
            sys.exit(f"the worker died (exit {self.p.wait()})")
        return json.loads(line), time.time() - t


def fetch(m):
    d = pathlib.Path("task-models-weights") / m["id"].replace("/", "--")
    for f in m["files"]:
        at = d / f.get("as", f["path"])
        if not at.exists():
            at.parent.mkdir(parents=True, exist_ok=True)
            urllib.request.urlretrieve(hf(f.get("hf", m["hf"]), f["revision"], f["path"]), at)
    return d


def main():
    from PIL import Image

    want = sys.argv[1:] or FAMILIES
    cats = get("http://images.cocodataset.org/val2017/000000039769.jpg")
    chair = get("https://raw.githubusercontent.com/VAST-AI-Research/TripoSR/main/examples/chair.png")
    talk = get(hf("csukuangfj/speaker-embedding-models", "main", "2-two-speakers-en.wav"))
    opened = lambda s: Image.open(io.BytesIO(base64.b64decode(s)))  # noqa: E731
    for m in json.loads((CORE / "models_catalog.json").read_text())["models"]:
        fam = m["family"]
        if fam not in want or fam not in FAMILIES:
            continue
        d = fetch(m)
        w = Worker()  # its own, so the peak is this model's
        pong, _ = w.ask(op="ping")
        assert pong["ok"], pong
        got, took = w.ask(op="load", id=m["id"], path=str(d), family=fam)
        assert got["ok"], got
        print(f"\n{m['id']} ({fam}): loaded in {took:.1f}s, rss {got['rss_mb']} MB")
        name = m["id"].split("/")[1]

        def run(want_ok=True, **inp):
            r, t = w.ask(op="run", id=m["id"], input=inp)  # noqa: B023
            assert r["ok"] == want_ok, str(r)[:600]
            return (r, t) if want_ok else (r["status"], r["error"])

        if fam == "cutout":
            r, t = run(image=b64(cats))
            im = opened(r["output"]["image"])
            assert im.mode == "RGBA" and im.size == (640, 480)
            a = im.getchannel("A")
            corner, cat = a.getpixel((320, 10)), a.getpixel((480, 200))
            im.save(OUT / f"{name}.png")
            white, _ = run(image=b64(cats), background="#ffffff", format="jpeg")
            opened(white["output"]["image"]).save(OUT / f"{name}-white.jpg")
            print(f"  {t:.1f}s, alpha on the sofa {corner}, on the cat {cat}")
            assert cat > 200 and corner < 60
            print(" ", run(False, image=b64(b"nope")), run(False, image=b64(cats), format="jpeg"))
        elif fam == "upscale":
            small = Image.open(io.BytesIO(cats)).crop((300, 0, 620, 243))
            buf = io.BytesIO()
            small.save(buf, "PNG")
            r, t = run(image=b64(buf.getvalue()))
            o = r["output"]
            im = opened(o["image"]).convert("RGB")
            assert im.size == (320 * o["scale"], 243 * o["scale"]), im.size
            im.save(OUT / f"{name}.png")
            # Shrunk again it must be the picture we sent.
            back = im.resize(small.size, Image.LANCZOS)
            diff = sum(abs(p - q) for x, y in zip(back.getdata(), small.getdata(), strict=True) for p, q in zip(x, y, strict=True))
            diff /= 3 * 320 * 243
            print(f"  320x243 -> {im.size} in {t:.1f}s, units {r['units']}, mean difference {diff:.1f}/255")
            assert diff < 12
            buf = io.BytesIO()
            Image.open(io.BytesIO(cats)).resize((768, 512)).save(buf, "JPEG", quality=92)
            r, t = run(image=b64(buf.getvalue()))
            print(f"  768x512 in {t:.1f}s, units {r['units']}, {r['output']['mime']}")
        elif fam == "detect":
            r, t = run(image=b64(cats))
            objs = r["output"]["objects"]
            print(f"  {t:.1f}s", objs)
            assert [o["label"] for o in objs].count("cat") == 2
        elif fam == "mesh":
            for res in (128, 192, 256):
                r, t = run(image=b64(chair), resolution=res)
                o = r["output"]
                glb = base64.b64decode(o["model"])
                print(f"  resolution {res}: {t:.1f}s, {o['vertices']} vertices, {o['faces']} faces, {len(glb)} bytes")
                assert glb[:4] == b"glTF" and o["faces"] > 1000
                (OUT / f"{name}-{res}.glb").write_bytes(glb)
            import matplotlib
            import trimesh

            matplotlib.use("Agg")
            import matplotlib.pyplot as plt

            me = trimesh.load(OUT / f"{name}-128.glb", force="mesh")
            print("  bounds", me.bounds.round(2).tolist(), "watertight", me.is_watertight, "volume", round(me.volume, 3))
            fig = plt.figure(figsize=(12, 4))
            v = me.vertices
            c = me.visual.vertex_colors[me.faces[:, 0]] / 255
            for i, (el, az) in enumerate([(15, -90), (15, -45), (15, 0)]):
                ax = fig.add_subplot(1, 3, i + 1, projection="3d")
                ax.plot_trisurf(v[:, 0], -v[:, 2], v[:, 1], triangles=me.faces).set_facecolor(c)
                ax.view_init(el, az)
                ax.set_box_aspect((1, 1, 1))
            fig.savefig(OUT / f"{name}.png")
            print(" ", run(False, image=b64(cats)))
        elif fam == "diarize":
            r, t = run(audio=b64(talk))
            o = r["output"]
            print(f"  {t:.1f}s for {o['duration']}s of audio, units {r['units']}", json.dumps(o)[:700])
            assert o["speakers"] == 2
            r, _ = run(audio=b64(talk), speakers=2)
            assert r["output"]["speakers"] == 2
            print(" ", run(False, audio=b64(b"nope")))
        elif fam == "forecast":
            # Two years of months with a trend and a summer peak; the third is held out.
            f = lambda i: 100 + 2 * i + 20 * math.sin(2 * math.pi * i / 12)  # noqa: E731
            past, real = [f(i) for i in range(48)], [f(i) for i in range(48, 60)]
            r, t = run(series=past, horizon=12)
            mid = r["output"]["forecasts"][0]["median"]
            err = sum(abs(a - b) / b for a, b in zip(mid, real, strict=True)) / 12
            print(f"  {t:.2f}s, mean error {err:.1%}")
            assert err < 0.08
            r, _ = run(series=[past, [None, *past[1:20]]], horizon=5, quantiles=[0.05, 0.5, 0.95])
            assert len(r["output"]["forecasts"]) == 2 and r["units"] == 2
            print(" ", run(False, series=past), run(False, series=[1, "x", 3], horizon=2))
        r, _ = w.ask(op="unload", id=m["id"])
        print(f"  unloaded, rss {r['rss_mb']} MB, peak", next(x for x in open(f"/proc/{w.p.pid}/status") if x.startswith("VmHWM")).split()[1:])
        w.p.stdin.close()
        w.p.wait()
    print("\nall good")


main()
