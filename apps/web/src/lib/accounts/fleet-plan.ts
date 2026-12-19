// Simulate taking a selection offline. Only signed, recent runtime reports on
// this account count. A board heartbeat alone says nothing about model readiness.
import { MAX_BULK, MAX_MODELS, ONLINE_S, selectNodes, type FleetNode } from "./fleet";

function exclusion(n: FleetNode, now: number): string | null {
  if (!n.verified) return "unverified";
  if (!n.online || n.archived) return "offline";
  if (n.pending_commands) return "commands pending";
  const age = now - Date.parse(n.state_at ?? "");
  if (!n.node_state || !(age >= 0 && age <= ONLINE_S * 1000)) return "missing or stale report";
  if (n.node_state.paused !== false || n.paused !== false) return "paused or pause state unknown";
  if (!n.node_state.effective.served_models.length) return "no models reported";
  return null;
}

type Selection = { nodes?: unknown; tag?: unknown; all?: unknown };
type Hold = { node: string; reason: string; models?: string[] };
export type FleetPlan = {
  as_of: string;
  selected: string[];
  models: { model: string; before: number; after: number }[];
  gaps: string[];
  batches: string[][];
  held: Hold[];
  excluded: { node: string; reason: string }[];
  summary: string;
};

export function fleetPlan(nodes: FleetNode[], sel: Selection, now = Date.now()): FleetPlan | { error: string } {
  if (!sel || [sel.nodes != null, sel.tag != null, sel.all === true].filter(Boolean).length !== 1) {
    return { error: "choose exactly one of nodes, tag or all: true" };
  }
  const targets = selectNodes(nodes, sel);
  if (typeof targets === "string") return { error: targets };
  if (!targets.length) return { error: "no nodes matched" };
  if (targets.length > MAX_BULK) return { error: `select at most ${MAX_BULK} nodes` };

  const selected = targets.map((n) => n.node).sort();
  const eligible = new Map<string, string[]>();
  const capped = new Set<string>();
  const skipped = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const n of nodes) {
    const why = exclusion(n, now);
    if (why) {
      if (!n.archived || selected.includes(n.node)) skipped.set(n.node, why);
      continue;
    }
    const reported = n.node_state!.effective.served_models;
    if (reported.length >= MAX_MODELS) capped.add(n.node);
    const models = [...new Set(reported)].sort();
    eligible.set(n.node, models);
    for (const m of models) counts.set(m, (counts.get(m) ?? 0) + 1);
  }

  // "After" models the entire selection down together, including sole
  // providers. Batches are a separate proposal and never include those nodes.
  const removed = new Map<string, number>();
  const held: Hold[] = [];
  const waves: { nodes: string[]; down: Map<string, number> }[] = [];
  for (const node of selected) {
    const models = eligible.get(node);
    if (!models) {
      held.push({ node, reason: skipped.get(node)! });
      continue;
    }
    for (const m of models) removed.set(m, (removed.get(m) ?? 0) + 1);
    const sole = models.filter((m) => counts.get(m) === 1);
    if (sole.length) {
      held.push({ node, reason: "only provider", models: sole });
      continue;
    }
    // The worker truncates its list. These models are known backups, but
    // taking this node down could also remove an unreported model.
    if (capped.has(node)) {
      held.push({ node, reason: "model list may be truncated" });
      continue;
    }
    // First fit in stable id order. Every batch leaves at least one other
    // provider for every model, assuming all previous batches have recovered.
    let wave = waves.find((w) => models.every((m) => (w.down.get(m) ?? 0) + 1 < counts.get(m)!));
    if (!wave) {
      wave = { nodes: [], down: new Map() };
      waves.push(wave);
    }
    wave.nodes.push(node);
    for (const m of models) wave.down.set(m, (wave.down.get(m) ?? 0) + 1);
  }
  const models = [...removed.keys()].sort().map((model) => {
    const before = counts.get(model)!;
    return { model, before, after: before - removed.get(model)! };
  });
  const gaps = models.filter((m) => !m.after).map((m) => m.model);
  const batches = waves.map((w) => w.nodes);
  const as_of = new Date(now).toISOString();
  const excluded = [...skipped].map(([node, reason]) => ({ node, reason })).sort((a, b) => a.node.localeCompare(b.node));
  const summary = [
    `Fleet model coverage at ${as_of} · ${selected.length} selected · ${eligible.size} reporting providers`,
    models.length ? `If taken offline together, ${gaps.length} of ${models.length} affected models lose all reported providers.` : "No eligible models to assess for this selection.",
    ...gaps.map((m) => `No provider left for ${m}`),
    ...held.map((h) => `Hold ${h.node} · ${h.reason}${h.models ? " for " + h.models.join(", ") : ""}`),
    ...batches.map((ids, i) => `Batch ${i + 1} · ${ids.join(", ")}`),
    `${excluded.length} fleet nodes excluded from provider counts. Check recovery and rerun before each batch.`,
    "Read only. Model reports cannot confirm spare capacity, running jobs, hosting or storage readiness.",
  ].join("\n");
  return { as_of, selected, models, gaps, batches, held, excluded, summary };
}
