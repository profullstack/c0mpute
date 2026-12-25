// Task models: one job each, on a file or a list of numbers, run by c0mpute
// nodes (models.run, node/crates/c0mpute-core/src/task_worker.py).
//
//   POST /v1/tasks/{slug}   { model?, ...input } -> { ...output, x_c0mpute }
//
// Files travel as base64 (a data: URL is fine). Priced per unit; the node
// reports how many units a run took. Pure: shared by the route and the pages.

import { CATALOG, pickModel, type RunCall, type TaskFamily } from "./api";

export const FREE_TASK_RUNS = 5;

export type TaskField = { name: string; type: "image" | "audio" | "numbers" | "number" | "choice" | "color" | "boolean"; label: string; required?: boolean; options?: string[]; min?: number; max?: number; step?: number; placeholder?: string };
export type TaskDef = {
  slug: string;
  family: TaskFamily;
  label: string;
  title: string;
  /** Page description, also for search engines. */
  description: string;
  /** Default first. */
  models: string[];
  priceUsd: number;
  unit: string;
  fields: TaskField[];
  /** The rest of the curl example's JSON body, after the file. */
  example: string;
  output: string;
  notes: string[];
};

const modelsOf = (f: TaskFamily) => CATALOG.models.filter((m) => m.family === f && !m.refused).map((m) => m.id);
const IMAGE: TaskField = { name: "image", type: "image", label: "Image (JPEG, PNG or WebP)", required: true };

export const TASKS: TaskDef[] = [
  {
    slug: "cutout",
    family: "cutout",
    label: "background removal",
    title: "Remove an image background",
    description: "Cut the subject out of a photo and get a transparent PNG, or put it on any color. A web page and a simple API, on open models.",
    models: modelsOf("cutout"),
    priceUsd: 0.01,
    unit: "image",
    fields: [IMAGE, { name: "background", type: "color", label: "New background (empty: transparent)", placeholder: "#ffffff" }],
    example: `"background": "#ffffff"`,
    output: "image (base64), mime, width, height",
    notes: ["Hair, fur and thin edges keep soft transparency.", "format: png (default), webp, or jpeg with a background."],
  },
  {
    slug: "upscale",
    family: "upscale",
    label: "upscaling",
    title: "Upscale an image 2x or 4x",
    description: "Make a small photo 2 or 4 times larger with real detail instead of blur. A web page and a simple API, on open models.",
    models: modelsOf("upscale"),
    priceUsd: 0.02,
    unit: "tile",
    fields: [IMAGE],
    example: `"format": "webp"`,
    output: "image (base64), mime, width, height, scale",
    notes: ["Takes images up to 420,000 pixels, such as 768x512.", "A tile is 262,144 pixels (512x512) of the image you send.", "The x2 model stays closest to the original; the x4 model also cleans up noisy photos.", "A full-size image takes a few minutes."],
  },
  {
    slug: "3d",
    family: "mesh",
    label: "photo to 3D",
    title: "Turn a photo into a 3D model",
    description: "One photo of an object in, a colored 3D model (GLB) out, ready for Blender, a game engine or a web page. On open models, by API or in the browser.",
    models: modelsOf("mesh"),
    priceUsd: 0.05,
    unit: "model",
    fields: [{ ...IMAGE, label: "Photo of one object" }, { name: "resolution", type: "number", label: "Detail (64 to 256)", min: 64, max: 256, step: 32, placeholder: "192" }],
    example: `"resolution": 192`,
    output: "glb (the file, base64), mime, vertices, faces",
    notes: ["Send an image with a transparent background, or cut it out first with /v1/tasks/cutout. This page does that for you.", "One clear object works best. The side you cannot see is a guess."],
  },
  {
    slug: "detect",
    family: "detect",
    label: "object detection",
    title: "Find objects in an image",
    description: "Boxes, names and scores for the people, animals, vehicles and everyday things in a picture. Fast, on open models, by API or in the browser.",
    models: modelsOf("detect"),
    priceUsd: 0.002,
    unit: "image",
    fields: [IMAGE, { name: "threshold", type: "number", label: "Lowest score (0 to 1)", min: 0, max: 1, step: 0.05, placeholder: "0.5" }],
    example: `"threshold": 0.5`,
    output: "objects [{ label, score, box [x0, y0, x1, y1] }], width, height",
    notes: ["Knows the 80 COCO classes, such as person, car, dog and chair."],
  },
  {
    slug: "speakers",
    family: "diarize",
    label: "speaker labels",
    title: "Find out who speaks when",
    description: "Split a meeting, interview or podcast by speaker: start, end and speaker for every turn. Pair it with a transcript to name who said what.",
    models: modelsOf("diarize"),
    priceUsd: 0.005,
    unit: "minute",
    fields: [{ name: "audio", type: "audio", label: "Recording (mp3, ogg, opus, webm, flac, wav)", required: true }, { name: "speakers", type: "number", label: "Number of speakers, if you know it", min: 1, max: 20, step: 1 }],
    example: `"speakers": 2`,
    output: "segments [{ start, end, speaker }], speakers, duration",
    notes: ["Files up to about 740 KB: roughly 4 minutes of mp3 at 24 kbps, or more as opus.", "Giving the number of speakers makes the answer better."],
  },
  {
    slug: "forecast",
    family: "forecast",
    label: "forecasting",
    title: "Forecast sales, demand or any series",
    description: "Send past numbers, get the likely next ones with a low and a high. No training and no setup, on Amazon's open Chronos-2 model.",
    models: modelsOf("forecast"),
    priceUsd: 0.002,
    unit: "series",
    fields: [{ name: "series", type: "numbers", label: "Past values, oldest first", required: true, placeholder: "112, 118, 132, 129, 121, 135, 148, 148, 136, 119, 104, 118" }, { name: "horizon", type: "number", label: "How many values to forecast", required: true, min: 1, max: 1024, step: 1, placeholder: "6" }],
    example: `"horizon": 6`,
    output: "forecasts [{ median, quantiles: { \"0.1\", \"0.9\" } }], horizon",
    notes: ["Up to 64 series of 8,192 values in one call; null where a value is missing.", "Two full seasons of history make a much better forecast.", "A forecast is a likely range, not a promise."],
  },
];

export const taskBySlug = (slug: string) => TASKS.find((t) => t.slug === slug) ?? null;
export const taskOfFamily = (family: string) => TASKS.find((t) => t.family === family) ?? null;

type Parsed<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

/** `data:image/png;base64,AAAA` or plain base64 -> plain base64. */
export const plainBase64 = (v: string) => (v.startsWith("data:") ? v.slice(v.indexOf(",") + 1) : v).replace(/\s+/g, "");

/** A POST /v1/tasks/{slug} body -> the call. The node checks each value. */
export function parseTask(def: TaskDef, body: unknown): Parsed<RunCall> {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : null) as Record<string, unknown> | null;
  if (!b) return { ok: false, status: 400, error: "a JSON object is required" };
  const { model: asked, ...input } = b;
  const model = pickModel(asked ?? def.models[0], "run");
  if (!model.ok) return model;
  if (model.value.family !== def.family) return { ok: false, status: 400, error: `${model.value.id} does not do ${def.label}; use one of: ${def.models.join(", ")}` };
  for (const f of def.fields) {
    const v = input[f.name];
    if (f.required && (v === undefined || v === null || v === "")) return { ok: false, status: 400, error: `${f.name} is required` };
    if (v != null && (f.type === "image" || f.type === "audio")) {
      if (typeof v !== "string") return { ok: false, status: 400, error: `${f.name} must be base64 or a data: URL` };
      input[f.name] = plainBase64(v);
    }
  }
  const series = input.series;
  const units = def.family === "forecast" && Array.isArray(series) && Array.isArray(series[0]) ? series.length : 1;
  return { ok: true, value: { task: "run", model: model.value, spec: { v: 1, model: model.value.id, input }, priceUsd: def.priceUsd, units } };
}

/** A node's result -> the response body, less the billing block. */
export function toTask(call: RunCall, result: Record<string, unknown>) {
  return { model: call.model.id, ...((result.output ?? {}) as Record<string, unknown>), usage: result.usage };
}
