"use client";

import { useEffect, useRef, useState } from "react";
import type { TaskField } from "@/lib/models/tasks";

/** What fits in a request once it is base64. */
const MAX_FILE = 740_000;
const UPSCALE_PIXELS = 512 * 512;
const BTN = "inline-block text-sm font-bold px-4 py-2 min-w-28 cursor-pointer bg-[var(--color-accent)] text-[var(--color-bg)] hover:opacity-80 disabled:opacity-50";
const INPUT = "block w-full max-w-md border border-[var(--color-rule)] bg-transparent px-3 py-2 text-sm";

type Result = Record<string, unknown> & { image?: string; glb?: string; vertices?: number; faces?: number; mime?: string; objects?: { label: string; score: number; box: number[] }[]; segments?: { start: number; end: number; speaker: string }[]; forecasts?: { median: number[]; quantiles: Record<string, number[]> }[]; width?: number; height?: number; x_c0mpute?: { cost_usd: number; free: boolean } };

const toBase64 = (b: Blob) =>
  new Promise<string>((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(",")[1] ?? "");
    r.onerror = () => no(new Error("the file could not be read"));
    r.readAsDataURL(b);
  });

/** Shrink a picture until it fits; keeps transparency (WebP) and small files as they are. */
async function fitImage(file: Blob, maxPixels: number): Promise<Blob> {
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error("this browser cannot read that image; use a JPEG, PNG or WebP");
  const pixels = bmp.width * bmp.height;
  if (file.size <= MAX_FILE && pixels <= maxPixels && /image\/(jpeg|png|webp)/.test(file.type)) return file;
  let scale = Math.min(1, Math.sqrt(maxPixels / pixels));
  for (let i = 0; i < 8; i++, scale *= 0.8) {
    const c = document.createElement("canvas");
    c.width = Math.max(16, Math.floor(bmp.width * scale));
    c.height = Math.max(16, Math.floor(bmp.height * scale));
    c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
    // A browser that cannot write WebP answers with a PNG, which is fine too.
    const out = await new Promise<Blob | null>((ok) => c.toBlob(ok, file.type === "image/jpeg" ? "image/jpeg" : "image/webp", 0.92));
    if (out && out.size <= MAX_FILE) return out;
  }
  throw new Error("the image could not be made small enough");
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

class NeedsSignIn extends Error {}

/** POST a task; while a node installs the model, keep asking. */
async function runTask(slug: string, body: unknown, say: (s: string) => void, alive: () => boolean): Promise<Result> {
  for (let i = 0; i < 40 && alive(); i++) {
    const r = await fetch(`/v1/tasks/${slug}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = (await r.json().catch(() => ({}))) as Result & { error?: { message?: string; code?: string } | string; percent?: number };
    if (r.ok) return j;
    if (r.status === 401) throw new NeedsSignIn();
    const e = typeof j.error === "object" ? j.error : { message: j.error, code: undefined };
    if (e?.code !== "model_loading") throw new Error(e?.message || `the network answered ${r.status}`);
    say(`A node is getting the model ready${j.percent != null ? ` (${Math.round(j.percent)}%)` : ""}. The first run takes a few minutes…`);
    await wait(10_000);
  }
  throw new Error("no node had the model ready in time; try again in a few minutes");
}

const isOpaque = async (b: Blob) => {
  const bmp = await createImageBitmap(b);
  const c = document.createElement("canvas");
  c.width = c.height = 32;
  const g = c.getContext("2d")!;
  g.drawImage(bmp, 0, 0, 32, 32);
  const d = g.getImageData(0, 0, 32, 32).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return false;
  return true;
};

const url = (b64: string, mime: string) => URL.createObjectURL(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: mime }));

export function TaskForm({ slug, fields, models }: { slug: string; fields: TaskField[]; models: string[] }) {
  const [say, setSay] = useState("");
  const [err, setErr] = useState("");
  const [signIn, setSignIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ r: Result; href: string | null; before: string | null } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setErr("");
    setSignIn(false);
    setOut(null);
    setSay("Running…");
    try {
      const body: Record<string, unknown> = {};
      if (models.length > 1) body.model = String(form.get("model"));
      let before: string | null = null;
      for (const f of fields) {
        const v = form.get(f.name);
        if (f.type === "image" || f.type === "audio") {
          let file = v as Blob;
          if (!file?.size) throw new Error("choose a file first");
          if (f.type === "image") {
            file = await fitImage(file, slug === "upscale" ? UPSCALE_PIXELS : 4_000_000);
            before = URL.createObjectURL(file);
          } else if (file.size > MAX_FILE) throw new Error(`the recording is ${Math.round(file.size / 1000)} KB; the limit is ${MAX_FILE / 1000} KB. Export it as a mono mp3 or opus at 24 kbps, or cut it shorter`);
          body[f.name] = await toBase64(file);
          if (slug === "3d" && (await isOpaque(file))) {
            setSay("Cutting the object out first…");
            const cut = await runTask("cutout", { image: body[f.name], format: "webp" }, setSay, () => alive.current);
            body[f.name] = cut.image;
            setSay("Building the 3D model…");
          }
        } else if (typeof v === "string" && v.trim()) {
          body[f.name] = f.type === "number" ? Number(v) : f.type === "numbers" ? v.split(/[\s,;]+/).filter(Boolean).map((x) => (x === "null" ? null : Number(x))) : v.trim();
          if (f.type === "numbers" && (body[f.name] as (number | null)[]).some((x) => x !== null && !Number.isFinite(x))) throw new Error("the values must be numbers separated by commas or spaces");
        }
      }
      const r = await runTask(slug, body, setSay, () => alive.current);
      const data = slug === "3d" ? r.glb : r.image;
      setOut({ r, href: data && r.mime ? url(data, r.mime) : null, before });
      setSay("");
    } catch (x) {
      setSay("");
      if (x instanceof NeedsSignIn) setSignIn(true);
      else setErr(x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-6" aria-label="Try it">
      <form onSubmit={submit} className="space-y-4">
        {fields.map((f) => (
          <label key={f.name} className="block space-y-1 text-sm">
            <span>{f.label}</span>
            {f.type === "image" || f.type === "audio" ? (
              <input type="file" name={f.name} accept={f.type === "image" ? "image/jpeg,image/png,image/webp" : "audio/*,video/webm"} required={f.required} className={INPUT} />
            ) : f.type === "numbers" ? (
              <textarea name={f.name} rows={4} required={f.required} placeholder={f.placeholder} className={INPUT} />
            ) : (
              <input type={f.type === "number" ? "number" : "text"} name={f.name} min={f.min} max={f.max} step={f.step} required={f.required} placeholder={f.placeholder} className={INPUT} />
            )}
          </label>
        ))}
        {models.length > 1 && (
          <label className="block space-y-1 text-sm">
            <span>Model</span>
            <select name="model" className={INPUT} defaultValue={models[0]}>
              {models.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          </label>
        )}
        <button type="submit" className={BTN} disabled={busy}>
          {busy ? "Working…" : "Run"}
        </button>
      </form>
      <p role="status" aria-live="polite" className="text-sm">
        {say}
      </p>
      {signIn && (
        <p className="text-sm">
          <a href={`/signin?next=${encodeURIComponent(`/tasks/${slug}`)}`}>Sign in</a> to run it. The first runs each day are free.
        </p>
      )}
      {err && (
        <p role="alert" className="text-sm">
          {err}
        </p>
      )}
      {out && <Output slug={slug} {...out} />}
    </section>
  );
}

function Output({ slug, r, href, before }: { slug: string; r: Result; href: string | null; before: string | null }) {
  const cost = r.x_c0mpute;
  return (
    <div className="space-y-4">
      {r.image && href && (
        <>
          {/* A checkerboard shows what is transparent. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={href} alt="Result" width={r.width} height={r.height} className="max-w-full h-auto" style={{ background: "repeating-conic-gradient(#bbb 0 25%, #eee 0 50%) 0 0 / 20px 20px" }} />
          <a href={href} download={`${slug}.${(r.mime ?? "image/png").split("/")[1]}`}>
            Download ({r.width}x{r.height})
          </a>
        </>
      )}
      {slug === "3d" && href && (
        <p>
          <a href={href} download="model.glb">
            Download the 3D model (GLB)
          </a>{" "}
          <span className="text-sm">
            {String(r.vertices)} points, {String(r.faces)} faces. Opens in Blender, and in most 3D viewers.
          </span>
        </p>
      )}
      {r.objects && before && r.width && r.height && (
        <>
          <div className="relative inline-block max-w-full">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={before} alt="Your image" className="max-w-full h-auto block" />
            {r.objects.map((o, i) => (
              <span
                key={i}
                aria-hidden="true"
                className="absolute border-2 border-[var(--color-accent)] text-xs"
                style={{ left: `${(o.box[0] / r.width!) * 100}%`, top: `${(o.box[1] / r.height!) * 100}%`, width: `${((o.box[2] - o.box[0]) / r.width!) * 100}%`, height: `${((o.box[3] - o.box[1]) / r.height!) * 100}%` }}
              >
                <span className="bg-[var(--color-accent)] text-[var(--color-bg)] px-1">{o.label}</span>
              </span>
            ))}
          </div>
          <p className="text-sm">{r.objects.length ? r.objects.map((o) => `${o.label} ${Math.round(o.score * 100)}%`).join(", ") : "Nothing found above that score."}</p>
        </>
      )}
      {r.segments && (
        <ol className="text-sm leading-6">
          {r.segments.map((s, i) => (
            <li key={i}>
              {s.start.toFixed(1)} to {s.end.toFixed(1)} s: {s.speaker.replace("_", " ")}
            </li>
          ))}
        </ol>
      )}
      {r.forecasts?.map((f, i) => (
        <table key={i} className="text-sm">
          <thead>
            <tr>
              {["step", "low", "likely", "high"].map((h) => (
                <th key={h} scope="col" className="text-left pr-6">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {f.median.map((m, k) => (
              <tr key={k} className="border-t border-[var(--color-rule)]">
                <td className="pr-6">{k + 1}</td>
                {[f.quantiles["0.1"]?.[k], m, f.quantiles["0.9"]?.[k]].map((v, c) => (
                  <td key={c} className="pr-6">
                    {v === undefined ? "" : Number(v.toPrecision(5))}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ))}
      {cost && <p className="text-sm text-[var(--color-dim)]">{cost.free ? "This run was free." : `This run cost $${cost.cost_usd}.`}</p>}
    </div>
  );
}
