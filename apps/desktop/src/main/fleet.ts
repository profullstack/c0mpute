// The operator's fleet as the desktop sees it (GET /api/v1/fleet): what
// changed between two reads (for notifications), a one-line summary for the
// tray, which node is this machine, and saved setting profiles that are
// pushed to a selection as ordinary fleet actions.

/** The fields of a fleet node this app reads (apps/web/src/lib/accounts/fleet.ts FleetNode). */
export interface FleetNode {
  node: string;
  peer_id: string | null;
  label: string | null;
  tags: string[];
  verified: boolean;
  online: boolean;
  last_seen_s: number | null;
  version: string | null;
  class: string | null;
  cores: number | null;
  ram_bytes: number | null;
  storage: { free_bytes: number; total_bytes: number } | null;
  jobs_24h: number;
  earned_usd: { h24: number; d30: number; all: number };
  cost_usd_per_hour: number | null;
  paused: boolean | null;
  pending_commands: number;
  node_state: {
    settings?: { models: string[] | null; house_models: boolean | null; uncensored: boolean | null; hosting: boolean | null; storage: boolean | null; disk_share_bytes: number | null; disk_all: boolean | null };
    effective?: { served_models: string[]; hosting: boolean | null; storage: boolean | null; disk_share_bytes: number | null };
    disk?: { free_bytes: number; total_bytes: number } | null;
    net?: { down_bytes_per_s: number } | null;
    update_error?: { version: string; error: string; at: number } | null;
  } | null;
}

export interface Fleet {
  nodes: FleetNode[];
  totals: { nodes: number; online: number; verified: number; archived: number; jobs_24h: number; earned_usd: { h24: number; d30: number; all: number } };
  payouts_ready?: boolean;
}

export const nodeTitle = (n: Pick<FleetNode, "label" | "node">) => n.label || n.node;

export interface FleetEvent {
  kind: "offline" | "online" | "update-failed";
  node: string;
  title: string;
  body: string;
}

/**
 * What to tell the operator about, comparing the last read with this one. A
 * node seen for the first time raises nothing (the app just started, or the
 * node was just linked), and neither does a node the operator paused.
 */
export function fleetEvents(prev: Fleet | null, next: Fleet): FleetEvent[] {
  if (!prev) return [];
  const before = new Map(prev.nodes.map((n) => [n.node, n]));
  const out: FleetEvent[] = [];
  for (const n of next.nodes) {
    const was = before.get(n.node);
    if (!was) continue;
    const name = nodeTitle(n);
    if (was.online && !n.online) out.push({ kind: "offline", node: n.node, title: `${name} went offline`, body: "It stopped reporting to the network. Open Fleet to see when it was last seen." });
    else if (!was.online && n.online) out.push({ kind: "online", node: n.node, title: `${name} is back online`, body: n.version ? `Running c0mpute ${n.version}.` : "" });
    const err = n.node_state?.update_error;
    const wasErr = was.node_state?.update_error;
    if (err && (!wasErr || wasErr.at !== err.at)) out.push({ kind: "update-failed", node: n.node, title: `${name}: update to ${err.version || "the latest release"} failed`, body: err.error.slice(0, 200) });
  }
  return out;
}

/** Many nodes changing at once (a network blip, the site restarting) become one notification. */
export function collapseEvents(events: FleetEvent[], max = 3): { title: string; body: string }[] {
  if (events.length <= max) return events.map((e) => ({ title: e.title, body: e.body }));
  const count = (k: FleetEvent["kind"]) => events.filter((e) => e.kind === k).length;
  const parts = [
    [count("offline"), "went offline"],
    [count("online"), "came back"],
    [count("update-failed"), "failed to update"],
  ]
    .filter(([n]) => Number(n) > 0)
    .map(([n, what]) => `${n} ${what}`);
  return [{ title: `Fleet: ${events.length} changes`, body: parts.join(", ") }];
}

/** One line for the tray: "5 of 6 online, 1 paused". */
export function fleetSummary(f: Fleet | null): string {
  if (!f || f.nodes.length === 0) return "no machines linked";
  const paused = f.nodes.filter((n) => n.paused).length;
  return `${f.totals.online} of ${f.totals.nodes} online${paused ? `, ${paused} paused` : ""}`;
}

/** The fleet node that is this machine, by the local node's peer id. */
export function localNode(f: Fleet | null, peerId: string | null | undefined): FleetNode | null {
  if (!f || !peerId) return null;
  return f.nodes.find((n) => n.peer_id === peerId) ?? null;
}

// ── profiles ───────────────────────────────────────────────────────────

/**
 * A saved bundle of node settings. A field left undefined is not touched when
 * the profile is applied; null hands that setting back to the node's own
 * config (the meaning the fleet API gives it).
 */
export interface Profile {
  name: string;
  hosting?: boolean | null;
  storage?: boolean | null;
  houseModels?: boolean | null;
  uncensored?: boolean | null;
  /** Bytes, "all", or null for the node's own config. */
  diskShare?: number | "all" | null;
  /** Model ids to serve; an empty list means every model the node has. */
  models?: string[];
  /** Also pause (true) or resume (false) the nodes. */
  paused?: boolean;
}

export interface FleetActionCall {
  action: string;
  args: Record<string, unknown>;
}

/** The fleet actions that apply a profile, settings first and pause/resume last. */
export function profileActions(p: Profile): FleetActionCall[] {
  const out: FleetActionCall[] = [];
  const toggle = (action: string, v: boolean | null | undefined) => {
    if (v !== undefined) out.push({ action, args: { on: v } });
  };
  if (p.models !== undefined) out.push({ action: "models", args: { models: p.models } });
  toggle("house-models", p.houseModels);
  toggle("uncensored", p.uncensored);
  toggle("hosting", p.hosting);
  toggle("storage", p.storage);
  if (p.diskShare !== undefined) out.push({ action: "disk", args: { share_bytes: p.diskShare } });
  if (p.paused !== undefined) out.push({ action: p.paused ? "pause" : "resume", args: {} });
  return out;
}

const validModelId = (m: string) => m.length > 0 && m.length <= 128 && /^[A-Za-z0-9\-_.:/@]+$/.test(m);

/** A profile as saved or typed in, kept to valid values; null when it has no usable name. */
export function cleanProfile(raw: unknown): Profile | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" ? r.name.trim().slice(0, 40) : "";
  if (!name) return null;
  const p: Profile = { name };
  const tri = (v: unknown): boolean | null | undefined => (v === true || v === false || v === null ? v : undefined);
  for (const k of ["hosting", "storage", "houseModels", "uncensored"] as const) {
    const v = tri(r[k]);
    if (v !== undefined) p[k] = v;
  }
  if (r.diskShare === null || r.diskShare === "all") p.diskShare = r.diskShare;
  else if (typeof r.diskShare === "number" && Number.isSafeInteger(r.diskShare) && r.diskShare >= 2 ** 30) p.diskShare = r.diskShare;
  if (Array.isArray(r.models)) p.models = [...new Set(r.models.filter((m): m is string => typeof m === "string" && validModelId(m.trim())).map((m) => m.trim()))].slice(0, 64);
  if (typeof r.paused === "boolean") p.paused = r.paused;
  return p;
}

/** What a profile will do, for the confirm prompt. */
export function describeProfile(p: Profile): string {
  const onOff = (v: boolean | null) => (v === null ? "node default" : v ? "on" : "off");
  const parts: string[] = [];
  if (p.models !== undefined) parts.push(p.models.length ? `models: ${p.models.join(", ")}` : "models: all");
  if (p.houseModels !== undefined) parts.push(`house models ${onOff(p.houseModels)}`);
  if (p.uncensored !== undefined) parts.push(`uncensored ${onOff(p.uncensored)}`);
  if (p.hosting !== undefined) parts.push(`hosting ${onOff(p.hosting)}`);
  if (p.storage !== undefined) parts.push(`storage ${onOff(p.storage)}`);
  if (p.diskShare !== undefined) parts.push(`disk ${p.diskShare === null ? "node default" : p.diskShare === "all" ? "all" : `${Math.round(p.diskShare / 2 ** 30)} GiB`}`);
  if (p.paused !== undefined) parts.push(p.paused ? "pause" : "resume");
  return parts.join("; ") || "changes nothing";
}

/** "500", "500GiB", "2TiB", "all", "" (node default) to a disk share; undefined when it is none of those. */
export function parseDiskInput(s: string): number | "all" | null | undefined {
  const t = s.trim().toLowerCase();
  if (t === "" || t === "auto" || t === "default") return null;
  if (t === "all") return "all";
  const m = /^(\d+(?:\.\d+)?)\s*(g|gb|gib|t|tb|tib)?$/.exec(t);
  if (!m) return undefined;
  const bytes = Math.floor(Number(m[1]) * 2 ** ((m[2] ?? "g")[0] === "t" ? 40 : 30));
  return Number.isSafeInteger(bytes) && bytes >= 2 ** 30 ? bytes : undefined;
}
