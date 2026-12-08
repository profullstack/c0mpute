// Server wiring for agent sandboxes (DIP 0052, v2 DIP 0055): the site's
// SQLite Cloud database, the network exec service (each command is an exec
// job), encrypted snapshot storage, scoped sandbox tokens and long-running
// processes.

import { cloudSql, currentUser, bearer, env, json, sameOrigin, siteUrl, storageIngestUrl, store as chatStore, unauthorized } from "../chat/server";
import { execErrorResponse, execService } from "../exec/server";
import { charge } from "../rentals/charge";
import { dbSnapshotStore, networkSnapshotStore, routedSnapshotStore, type SnapshotStore } from "./blobs";
import { masterKey } from "./crypto";
import { createHostBackend, type HostBackend, type HostDesired } from "./host";
import { createProcessService, PROCESS_USD_PER_MINUTE_DEFAULT, type ProcessBackend, type ProcessService } from "./processes";
import { createStorageBilling, type StorageBilling } from "./storage-billing";
import { createSandboxService, DEFAULT_FILES_MAX_BYTES, DEFAULT_MAX_BYTES, type SandboxService } from "./service";
import { checkGrant, createTokenStore, isSandboxToken, type TokenScope, type TokenStore } from "./tokens";

const G = globalThis as typeof globalThis & {
  __c0SandboxService?: SandboxService;
  __c0SandboxTokens?: TokenStore;
  __c0SandboxProcesses?: ProcessService;
  __c0SandboxProcessBackend?: ProcessBackend;
  __c0SandboxHostBackend?: HostBackend;
  __c0SandboxStorageBilling?: StorageBilling;
  __c0SandboxTicker?: ReturnType<typeof setInterval>;
  __c0SandboxLastTick?: number;
};

const num = (name: string, dflt: number) => {
  const n = Number(env(name));
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

/**
 * Where snapshots are stored (C0MPUTE_SANDBOX_STORE): "c0mpute" (private
 * storage through the sealed ingest; the default when the storage ticket key
 * is set), "db" (encrypted chunks in the site database), or "off" (v1: inline
 * on the row). Without a master key it is always off.
 */
function snapshotStore(master: Buffer | null): SnapshotStore | null {
  if (!master) return null;
  const want = env("C0MPUTE_SANDBOX_STORE").trim().toLowerCase();
  if (want === "off") return null;
  const db = dbSnapshotStore(cloudSql, master);
  const ticketSeed = env("C0MPUTE_STORAGE_TICKET_KEY");
  const networkOk = /^[0-9a-fA-F]{64}$/.test(ticketSeed.trim()) && want !== "db";
  const network = networkOk ? networkSnapshotStore({ ingest: storageIngestUrl(), gateway: env("C0MPUTE_SANDBOX_STORAGE_GATEWAY") || undefined, ticketSeed, master }) : null;
  return routedSnapshotStore({ db, network });
}

export const sandboxTokens = () => (G.__c0SandboxTokens ??= createTokenStore(cloudSql));

export const sandboxService = (): SandboxService => {
  if (G.__c0SandboxService) return G.__c0SandboxService;
  const master = masterKey(env("C0MPUTE_SANDBOX_KEY"), env("C0MPUTE_STORAGE_TICKET_KEY"));
  G.__c0SandboxService = createSandboxService({
    sql: cloudSql,
    exec: execService(),
    store: snapshotStore(master),
    master,
    siteUrl: siteUrl(),
    maxBytes: num("C0MPUTE_SANDBOX_MAX_BYTES", DEFAULT_MAX_BYTES),
    filesMaxBytes: num("C0MPUTE_SANDBOX_FILES_MAX_BYTES", DEFAULT_FILES_MAX_BYTES),
    onRemove: async (id) => {
      await sandboxProcesses().stopAll(id);
      await sandboxTokens().removeAll(id);
    },
  });
  return G.__c0SandboxService;
};

const previewGateway = () => env("C0MPUTE_SANDBOX_PREVIEW_GATEWAY") || "https://gateway.c0mpute.com";

/** Our rent hosts that offer the `sandbox` kind (DIP 0055): processes ride their signed rentals poll. */
export const hostBackend = (): HostBackend => (G.__c0SandboxHostBackend ??= createHostBackend({ sql: cloudSql, previewGateway: previewGateway() }));

/**
 * The host side of long-running processes: our rent hosts. A start with no
 * host offering the sandbox kind in the last two minutes is a clear 501.
 */
export const processBackend = (): ProcessBackend => G.__c0SandboxProcessBackend ?? hostBackend();

/** Bill and refresh live processes at most this often from host polls. */
const TICK_EVERY_MS = 20_000;

async function tickProcesses(force = false) {
  const t = Date.now();
  if (!force && t - (G.__c0SandboxLastTick ?? 0) < TICK_EVERY_MS) return;
  G.__c0SandboxLastTick = t;
  await sandboxProcesses().tick();
}

/**
 * The sandbox part of one rental host poll (POST /api/v1/nodes/rentals):
 * apply the host's process reports, bill what is running, and answer the
 * processes it should run (merged into its `rentals`). Never throws: a
 * problem here must not break the host's rentals.
 */
export async function sandboxHostPoll(peer: string, rawState: unknown, house: boolean): Promise<HostDesired[]> {
  try {
    const offers = await hostBackend().applyPoll(peer, rawState, house);
    // Bill before answering, so an extended paid_until goes out in this answer.
    await tickProcesses().catch((e) => console.error("sandbox processes: tick failed", e));
    return offers ? await hostBackend().desiredFor(peer) : [];
  } catch (e) {
    console.error("sandbox processes: host poll failed", e);
    return [];
  }
}

/** Snapshot storage over the free GiB, charged daily (DIP 0055). */
export const sandboxStorageBilling = () =>
  (G.__c0SandboxStorageBilling ??= createStorageBilling({
    sql: cloudSql,
    charge,
    subFor: async (userId) => (await chatStore().userById(userId))?.coinpay_sub ?? null,
  }));

/** Hourly: bill live processes (also when no host polls) and charge the day's snapshot storage. */
export function startSandboxTicker() {
  if (G.__c0SandboxTicker) return;
  const run = async () => {
    await tickProcesses(true).catch((e) => console.error("sandbox processes: tick failed", e));
    await sandboxStorageBilling()
      .run()
      .catch((e) => console.error("sandbox storage billing failed", e));
  };
  G.__c0SandboxTicker = setInterval(run, 60 * 60_000);
  G.__c0SandboxTicker.unref?.();
  setTimeout(run, 60_000).unref?.();
}

export const sandboxProcesses = () =>
  (G.__c0SandboxProcesses ??= createProcessService({
    sql: cloudSql,
    backend: processBackend(),
    charge,
    usdPerMinute: num("C0MPUTE_SANDBOX_PROCESS_USD_PER_MINUTE", PROCESS_USD_PER_MINUTE_DEFAULT),
    previewGateway: previewGateway(),
    previewOwner: env("C0MPUTE_SANDBOX_APPS_OWNER") || "0757886f2033d8037a8ff7d99641727c0f0bd9f4ef5da174f59039dbc4f4346c",
    // An hour: the host may pull the image before it fetches /work.
    snapshotUrl: async (s) => sandboxService().readUrl(s, 3600),
  }));

/** Same errors as exec (SandboxError extends ExecError). */
export const sandboxErrorResponse = execErrorResponse;

export type SandboxCaller = { id: string; coinpay_sub: string | null; via: "account" | "token" };

/**
 * The caller as a buyer, or a Response to return.
 *
 * - A browser session or a full API key: any sandbox the account owns.
 *   OAuth app keys are refused (commands spend the person's balance). Writes
 *   from a browser session must be same-origin.
 * - A sandbox token (Bearer c0sbt_...): only when the route names its
 *   sandbox (`sandbox`) and needs a scope the token has (`scope`). Routes a
 *   token may never use pass `scope: null` (list, create, delete, tokens).
 *   401 when the token is unknown or expired, 403 when it is for another
 *   sandbox or lacks the scope.
 */
export async function sandboxCaller(req: Request, opts: { write?: boolean; sandbox?: string | null; scope?: TokenScope | "any" | null } = {}): Promise<SandboxCaller | Response> {
  const tok = bearer(req);
  if (isSandboxToken(tok)) {
    const r = await sandboxTokens().lookup(tok);
    if (!r.ok) return json({ error: { message: r.reason, code: "unauthorized", status: 401 } }, 401);
    const c = checkGrant(r.grant, opts.sandbox ?? null, opts.scope === undefined ? null : opts.scope);
    if (!c.ok) return json({ error: { message: c.reason, code: "forbidden", status: 403 } }, 403);
    return { id: r.grant.id, coinpay_sub: r.grant.coinpay_sub, via: "token" };
  }
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (opts.write && user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  return { id: user.id, coinpay_sub: user.coinpay_sub ?? null, via: "account" };
}
