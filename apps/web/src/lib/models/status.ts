// Model status for installs (pure): the bridge's per-model view
// (GET /v1/models/status/{id} on `c0mpute jobs serve`) turned into what the
// public API, the SSE stream, the CLI and the /models page show:
//
//   { id, status: cold|cached|loading|warm|error, warm_nodes, warm_on,
//     node, phase: starting|downloading|loading, source, bytes_done,
//     bytes_total, percent, eta_s, error }

export type Status = "cold" | "cached" | "loading" | "warm" | "error";

export type BridgeView = {
  id: string;
  status: Status;
  warm_nodes?: number;
  warm_on?: string[];
  cached_nodes?: number;
  error?: string | null;
  loading?: { node: string; peer?: string; phase?: string | null; source?: string | null; bytes_done?: number | null; bytes_total?: number | null; percent?: number | null; eta_s?: number | null }[];
};

export type ModelStatus = {
  id: string;
  status: Status;
  warm_nodes: number;
  warm_on: string[];
  cached_nodes: number;
  node: string | null;
  phase: string | null;
  /** Where the weights come from while downloading: "c0mpute storage" or "Hugging Face (...)". */
  source: string | null;
  bytes_done: number | null;
  bytes_total: number | null;
  percent: number | null;
  eta_s: number | null;
  error?: string;
};

/** The public status object; while loading, the furthest-along node's progress. */
export function statusOf(view: BridgeView): ModelStatus {
  const loads = [...(view.loading ?? [])].sort((a, b) => (b.percent ?? -1) - (a.percent ?? -1));
  const l = loads[0];
  const warmOn = view.warm_on ?? [];
  return {
    id: view.id,
    status: view.status,
    warm_nodes: view.warm_nodes ?? warmOn.length,
    warm_on: warmOn,
    cached_nodes: view.cached_nodes ?? 0,
    node: view.status === "warm" ? (warmOn[0] ?? null) : (l?.node ?? null),
    phase: view.status === "loading" ? (l?.phase ?? null) : null,
    source: view.status === "loading" ? (l?.source ?? null) : null,
    bytes_done: l?.bytes_done ?? null,
    bytes_total: l?.bytes_total ?? null,
    percent: view.status === "warm" ? 100 : (l?.percent ?? null),
    eta_s: l?.eta_s ?? null,
    ...(view.status === "error" ? { error: view.error ?? "the install failed" } : {}),
  };
}

/** `x-c0mpute-model-status: loading; percent=42` for the 503 path. */
export function statusHeader(s: ModelStatus): string {
  return [s.status, s.percent != null ? `percent=${Math.round(s.percent)}` : null, s.phase ? `phase=${s.phase}` : null].filter(Boolean).join("; ");
}

/** The caller asked not to wait for a cold model (`Prefer: respond-async` or `?wait=false`). */
export function wantsAsync(req: Request): boolean {
  const prefer = (req.headers.get("prefer") ?? "").toLowerCase();
  if (/\brespond-async\b/.test(prefer)) return true;
  const w = new URL(req.url).searchParams.get("wait");
  return w === "false" || w === "0";
}

/** One SSE event line for a status object. */
export const sseEvent = (s: unknown, event?: string) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(s)}\n\n`;

/** Wait for a model to be warm: poll `view` every `everyMs` until warm, error or `budgetMs`. Calls `onUpdate` with each status. */
export async function waitWarm(view: () => Promise<ModelStatus | null>, budgetMs: number, opts: { everyMs?: number; onUpdate?: (s: ModelStatus) => void; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<ModelStatus | null> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const end = now() + budgetMs;
  let last: ModelStatus | null = null;
  for (;;) {
    last = await view().catch(() => last);
    if (last) opts.onUpdate?.(last);
    if (last?.status === "warm" || last?.status === "error" || now() >= end) return last;
    await sleep(opts.everyMs ?? 2000);
  }
}
