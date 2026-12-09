// /v1/models/{id}[/load[/events]] where a model id holds a slash (BAAI/bge-m3).

export type ModelPath = { id: string; action: null | "load" | "events" };

export function parseModelPath(segments: string[] | undefined): ModelPath | null {
  const seg = (segments ?? []).map((s) => decodeURIComponent(s)).filter(Boolean);
  if (seg.length === 0) return null;
  if (seg.length >= 3 && seg[seg.length - 2] === "load" && seg[seg.length - 1] === "events") return { id: seg.slice(0, -2).join("/"), action: "events" };
  if (seg.length >= 2 && seg[seg.length - 1] === "load") return { id: seg.slice(0, -1).join("/"), action: "load" };
  return { id: seg.join("/"), action: null };
}
