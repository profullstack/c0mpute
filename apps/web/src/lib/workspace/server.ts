// Server wiring for workspaces: one service over the site database, and the
// shared steps every surface (chat, API, CLI, MCP) takes to start a request,
// read one, and build `/connect list`.
import "server-only";
import { accountStore, fleetFor, fleetService } from "../accounts/server";
import { cloudSql, pushStore, rateLimit } from "../chat/server";
import { diskStore } from "../disk/recorder";
import { buildConnectList, createWorkspaceService, resolveNode, type WorkspaceService } from "./service";
import { RUNS_PER_HOUR, validateOp } from "./shared";

let _ws: WorkspaceService | null = null;
export const workspaceService = () => (_ws ??= createWorkspaceService({ sql: cloudSql, accounts: accountStore(), fleet: fleetService() }));

/** Start a request on one of the account's nodes: {node, op, ...}. */
export async function startRun(userId: string, body: Record<string, unknown>, actor: string): Promise<{ status: number; body: unknown }> {
  const op = validateOp(body.op === "run" ? { ...body, op: "exec" } : body);
  if (typeof op === "string") return { status: 400, body: { error: { message: op, code: 400 } } };
  const node = typeof body.node === "string" ? body.node : "";
  const f = await fleetFor(userId);
  const n = resolveNode(f.nodes, node);
  if (typeof n === "string") return { status: 404, body: { error: { message: n, code: 404 } } };
  const rl = rateLimit(`workspace:${userId}`, RUNS_PER_HOUR);
  if (!rl.ok) return { status: 429, body: { error: { message: `slow down: ${RUNS_PER_HOUR} workspace requests an hour (retry in ${rl.retryAfter}s)`, code: 429 } } };
  const r = await workspaceService().start(userId, n, op, actor);
  if ("error" in r) return { status: r.code, body: { error: { message: r.error, code: r.code } } };
  const v = await workspaceService().view(userId, r.id, 0);
  return { status: 202, body: { run: v?.run ?? { id: r.id }, node: { node: n.node, label: n.label } } };
}

/** `/connect list`: the account's nodes with status and workspace, apps on them, hosting sites. */
export async function connectList(userId: string) {
  const ps = pushStore();
  const [f, states, pushes, hostNodes, claims] = await Promise.all([
    fleetFor(userId),
    workspaceService().nodeStates(userId),
    ps.pushes(userId, "hosting").catch(() => []),
    ps.nodes(userId).catch(() => []),
    diskStore().claims(userId).catch(() => []),
  ]);
  const names = new Map(hostNodes.map((n) => [n.id, n.name]));
  return buildConnectList({
    nodes: f.nodes,
    states,
    sites: pushes.map((p) => ({ name: p.name, status: p.status, url: p.url, node: names.get(p.node_id) ?? null })),
    claims: claims.map((c) => ({ kind: c.kind, value: c.value, label: c.label })),
  });
}
