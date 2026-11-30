// dbml on the c0mpute network (DIP 0046): the dbml.db engine (validate,
// parse, summary, review, format, DBML <-> SQL, clean-room scaffold) served
// by network nodes, sold here per call.
//
// Every node runs the `dbml` role by default and long-polls
// POST /api/v1/nodes/dbml (signed with its identity key, answers inside the
// signed state). A call is queued here, handed to the first node that polls,
// and answered with the node's result. Any node may serve: the engine is
// deterministic, so this site re-runs every answer from a node it has not
// checked 20 times yet, and 1 in 10 after that; a wrong answer bans the node
// for a day and the caller gets our own answer, uncharged.
//
// Price: $0.001 per successful call (HTTP 200), the first 10 a day per
// account free. Paid calls are charged once through Infernet's usage-charge
// (kind dbml.call) with the node as provider, so the node keeps 95% and the
// house 5%, like every market job. Nothing is charged when the schema does
// not parse, the input is bad, or no node answered (we answer ourselves then).
//
// The queue is in memory: a call lives for seconds and this site is one
// process. The service is a per-process singleton (server.ts).

import { randomBytes } from "node:crypto";

export const PRICE_USD = 0.001;
export const FREE_PER_DAY = 10;
export const KIND = "dbml.call";
/** Engine version nodes must report (the same as packages/dbml-engine ENGINE_VERSION). */
export const ENGINE = "1";
export const WORK_OPS = ["validate", "parse", "summary", "review", "format", "dbml-to-sql", "sql-to-dbml", "scaffold"] as const;
export type WorkOp = (typeof WORK_OPS)[number];
export const MAX_BODY_BYTES = 1024 * 1024;

/** A queued call nobody took in this long is answered here instead. */
export const QUEUE_TIMEOUT_MS = 8_000;
/** A taken call with no answer in this long is answered here instead. */
export const RUN_TIMEOUT_MS = 25_000;
/** A node counts as online this long after its last poll. */
export const HOST_FRESH_MS = 60_000;
/** Every answer from a node is re-run until it has passed this many checks. */
export const CHECK_FIRST = 20;
/** After that, this share of its answers. */
export const CHECK_RATE = 0.1;
/** A node that answered wrong gets no calls for this long. */
export const BAN_MS = 24 * 3_600_000;
/** Calls handed to one node per poll. */
export const MAX_JOBS_PER_POLL = 16;
export const MAX_QUEUE = 500;

export const DBML_ID = /^dbml_[A-Za-z0-9_-]{6,40}$/;

export class DbmlError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type Buyer = { id: string; coinpay_sub: string | null };
export type ChargeResult = { charged: true; balance_usd: number | null } | { charged: false; reason: string; balance_usd: number | null } | { error: string };
export type Charger = (
  subject: string,
  body: { idem_key: string; kind: string; cost_usd: number; provider: string; meta: Record<string, unknown> },
) => Promise<ChargeResult>;

/** Free calls per account per UTC day. take() counts one and returns the new count. */
export type FreeStore = {
  take(userId: string, day: string): Promise<number>;
  untake(userId: string, day: string): Promise<void>;
  used(userId: string, day: string): Promise<number>;
};

/** The engine run here: op + body -> {status, body} (packages/dbml-engine runOp). */
export type LocalRun = (op: string, body: unknown) => { status: number; body: unknown };

export type DbmlDeps = {
  charge: Charger;
  balance: (subject: string) => Promise<number | null>;
  isAdmin?: (subject: string) => Promise<boolean>;
  free: FreeStore;
  local: LocalRun;
  topUpUrl: string;
  now?: () => number;
  random?: () => number;
  log?: (msg: string, meta?: Record<string, unknown>) => void;
};

export type NodeResult = { id: string; ran: boolean; status: number; body_json: string; ms: number; error: string | null };
export type NodeState = { ready: boolean; reason: string | null; engine: string | null; runtime: string | null; free: number; version: string | null; results: NodeResult[] };
export type HostJob = { id: string; op: string; body: Record<string, unknown> };

/** What every answer carries under `c0mpute`. */
export type CallMeta = {
  id: string;
  op: string;
  served_by: string;
  node_version: string | null;
  verified: boolean;
  cost_usd: number;
  free: boolean;
  free_left: number | null;
  balance_usd: number | null;
  price_usd: number;
  note?: string;
};

export type CallAnswer = { status: number; body: unknown; meta: CallMeta };

type Job = {
  id: string;
  op: WorkOp;
  body: Record<string, unknown>;
  created: number;
  peer: string | null;
  assigned: number | null;
  done: (r: { peer: string; result: NodeResult } | null) => void;
  settled: boolean;
};

type Seen = { at: number; ready: boolean; engine: string | null; runtime: string | null; free: number; version: string | null };
type Trust = { checked: number; served: number; banned_until: number };

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Public price card (GET /api/v1/dbml/price). */
export function priceCard() {
  return {
    price_usd_per_call: PRICE_USD,
    free_calls_per_day: FREE_PER_DAY,
    node_share: 0.95,
    house_fee: 0.05,
    charged_when: "the call succeeds (HTTP 200); bad input, a schema that does not parse, and calls no node answered are free",
    ops: [...WORK_OPS],
    free_ops: ["rules", "syntax"],
    max_body_bytes: MAX_BODY_BYTES,
  };
}

/** Check an op and body before anything is queued. */
export function parseCall(op: string, body: unknown): { ok: true; op: WorkOp; body: Record<string, unknown> } | { ok: false; status: number; error: string } {
  if (!(WORK_OPS as readonly string[]).includes(op)) return { ok: false, status: 404, error: `unknown op "${op}". One of: ${WORK_OPS.join(", ")}, rules, syntax` };
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, status: 400, error: "body must be a JSON object, e.g. {\"dbml\": \"Table users { id int [pk] }\"}" };
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_BODY_BYTES) return { ok: false, status: 413, error: `body is larger than ${MAX_BODY_BYTES / 1024} KiB` };
  return { ok: true, op: op as WorkOp, body: body as Record<string, unknown> };
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : null);

/** A node's signed poll state. */
export function parseNodeState(raw: unknown): NodeState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const results = Array.isArray(o.results) ? o.results : [];
  return {
    ready: o.ready === true,
    reason: str(o.reason, 300),
    engine: str(o.engine, 20),
    runtime: str(o.runtime, 60),
    free: Math.max(0, Math.min(MAX_JOBS_PER_POLL, Math.floor(Number(o.free) || 0))),
    version: str(o.version, 40),
    results: results
      .slice(0, 64)
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as Record<string, unknown>).id === "string")
      .map((x) => ({
        id: String(x.id).slice(0, 64),
        ran: x.ran === true,
        status: Math.max(0, Math.min(999, Math.floor(Number(x.status) || 0))),
        body_json: typeof x.body_json === "string" ? x.body_json : "",
        ms: Math.max(0, Math.floor(Number(x.ms) || 0)),
        error: str(x.error, 500),
      })),
  };
}

export function createDbmlService(d: DbmlDeps) {
  const now = () => d.now?.() ?? Date.now();
  const rand = () => d.random?.() ?? Math.random();
  const log = d.log ?? ((m: string, meta?: Record<string, unknown>) => console.warn(`dbml: ${m}`, meta ?? ""));
  const queue: Job[] = [];
  const running = new Map<string, Job>();
  const seen = new Map<string, Seen>();
  const trust = new Map<string, Trust>();
  const stats = { calls: 0, by_node: 0, local: 0, mismatches: 0 };

  // Held polls wait here; a new call wakes them.
  const waiters = new Set<() => void>();
  const wakeAll = () => {
    for (const w of [...waiters]) w();
  };
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        waiters.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      waiters.add(done);
    });

  const trustOf = (peer: string) => {
    let t = trust.get(peer);
    if (!t) trust.set(peer, (t = { checked: 0, served: 0, banned_until: 0 }));
    return t;
  };

  function online(t: number) {
    return [...seen.entries()].filter(([peer, s]) => s.ready && s.engine === ENGINE && t - s.at < HOST_FRESH_MS && trustOf(peer).banned_until <= t);
  }

  const admin = async (sub: string | null) => (sub && d.isAdmin ? await d.isAdmin(sub).catch(() => false) : false);

  /** Hand the call to a node and wait for its answer, or null (answer it here). */
  function dispatch(op: WorkOp, body: Record<string, unknown>): { id: string; wait: Promise<{ peer: string; result: NodeResult } | null> } {
    const id = `dbml_${randomBytes(12).toString("base64url")}`;
    if (!online(now()).length || queue.length >= MAX_QUEUE) return { id, wait: Promise.resolve(null) };
    let resolve!: (r: { peer: string; result: NodeResult } | null) => void;
    const wait = new Promise<{ peer: string; result: NodeResult } | null>((r) => (resolve = r));
    const job: Job = { id, op, body, created: now(), peer: null, assigned: null, settled: false, done: () => {} };
    job.done = (r) => {
      if (job.settled) return;
      job.settled = true;
      clearInterval(timer);
      const i = queue.indexOf(job);
      if (i >= 0) queue.splice(i, 1);
      running.delete(id);
      resolve(r);
    };
    // Give up on a call nobody took, or a node that never answered.
    const timer = setInterval(() => {
      const t = now();
      if (job.peer === null && t - job.created > QUEUE_TIMEOUT_MS) job.done(null);
      else if (job.assigned !== null && t - job.assigned > RUN_TIMEOUT_MS) {
        log("a node took a call and never answered", { peer: job.peer, id });
        job.done(null);
      }
    }, 250);
    timer.unref?.();
    queue.push(job);
    wakeAll();
    return { id, wait };
  }

  /** Is a node's answer the engine's answer? Checked on a share of calls. */
  function check(peer: string, job: { op: string; body: unknown }, r: NodeResult): { ok: boolean; verified: boolean; mine?: { status: number; body: unknown } } {
    const t = trustOf(peer);
    if (t.checked >= CHECK_FIRST && rand() >= CHECK_RATE) return { ok: true, verified: false };
    const mine = d.local(job.op, job.body);
    const same = mine.status === r.status && JSON.stringify(mine.body) === r.body_json;
    if (same) {
      t.checked++;
      return { ok: true, verified: true };
    }
    // An error message can be worded by the JavaScript engine itself (node's
    // V8 vs bun's JSC): same status and both answers reporting errors is not
    // a lie. Use ours, uncharged, and keep the node.
    const reportsErrors = (b: unknown) => {
      const o = b && typeof b === "object" ? (b as Record<string, unknown>) : {};
      return (Array.isArray(o.errors) && o.errors.length > 0) || typeof o.error === "string";
    };
    let theirs: unknown = null;
    try {
      theirs = JSON.parse(r.body_json);
    } catch {}
    if (mine.status === r.status && reportsErrors(mine.body) && reportsErrors(theirs)) return { ok: false, verified: true, mine };
    stats.mismatches++;
    t.banned_until = now() + BAN_MS;
    log("a node answered differently from the engine: banned for a day", { peer, op: job.op, status: r.status, want: mine.status });
    return { ok: false, verified: true, mine };
  }

  return {
    /**
     * Run one call for a signed-in person. Answers {status, body, meta}: the
     * body is exactly what dbml.db answers; 402 when a paid call is not covered.
     */
    async call(user: Buyer, opRaw: string, bodyRaw: unknown): Promise<CallAnswer> {
      const p = parseCall(opRaw, bodyRaw);
      if (!p.ok) throw new DbmlError(p.status, p.status === 404 ? "unknown_op" : "bad_request", p.error);
      const { op, body } = p;
      const t = now();
      const today = day(t);
      stats.calls++;

      // Who pays: our own accounts nothing, then the free calls, then the balance.
      const isAdmin = await admin(user.coinpay_sub);
      let mode: "admin" | "free" | "paid" = isAdmin ? "admin" : "paid";
      let used: number | null = null;
      if (!isAdmin) {
        used = await d.free.take(user.id, today);
        if (used <= FREE_PER_DAY) mode = "free";
        else await d.free.untake(user.id, today);
      }
      let balance: number | null = null;
      if (mode === "paid") {
        if (!user.coinpay_sub) {
          throw new DbmlError(402, "no_account", `the ${FREE_PER_DAY} free calls for today are used; paid calls ($${PRICE_USD} each) come from your c0mpute balance: sign in with CoinPay`, { top_up_url: d.topUpUrl });
        }
        balance = await d.balance(user.coinpay_sub);
        if (balance !== null && balance < PRICE_USD) {
          throw new DbmlError(402, "insufficient_balance", `the ${FREE_PER_DAY} free calls for today are used, a call is $${PRICE_USD} and your balance is $${balance.toFixed(4)}`, { balance_usd: balance, top_up_url: d.topUpUrl });
        }
      }
      const freeLeft = () => (mode === "free" && used !== null ? Math.max(0, FREE_PER_DAY - used) : mode === "paid" ? 0 : null);

      const { id, wait } = dispatch(op, body);
      const got = await wait;
      let status: number;
      let out: unknown;
      let servedBy = "c0mpute.com";
      let verified = false;
      let nodeVersion: string | null = null;
      let note: string | undefined;
      if (got && got.result.ran) {
        const c = check(got.peer, { op, body }, got.result);
        if (c.ok) {
          status = got.result.status;
          try {
            out = JSON.parse(got.result.body_json);
          } catch {
            out = null;
          }
          servedBy = got.peer;
          verified = c.verified;
          nodeVersion = seen.get(got.peer)?.version ?? null;
          trustOf(got.peer).served++;
          stats.by_node++;
        } else {
          ({ status, body: out } = c.mine!);
          note = "the node's answer differed from c0mpute.com's own run; this answer is ours and is not charged";
        }
      } else {
        const mine = d.local(op, body);
        status = mine.status;
        out = mine.body;
        stats.local++;
        note = got ? `the node could not run it (${got.result.error ?? "no reason"}); answered by c0mpute.com, not charged` : "no node was free; answered by c0mpute.com, not charged";
      }

      const meta: CallMeta = { id, op, served_by: servedBy, node_version: nodeVersion, verified, cost_usd: 0, free: mode === "free", free_left: freeLeft(), balance_usd: balance, price_usd: PRICE_USD, ...(note ? { note } : {}) };
      const success = status === 200;
      const byNode = servedBy !== "c0mpute.com";
      // Free calls count only when they succeeded on a node; anything else gives the slot back.
      if (mode === "free" && (!success || !byNode)) {
        await d.free.untake(user.id, today).catch(() => {});
        meta.free_left = used !== null ? Math.max(0, FREE_PER_DAY - used + 1) : null;
      }
      if (mode === "paid") meta.free_left = 0;
      if (mode === "paid" && success && byNode) {
        const res = await d.charge(user.coinpay_sub!, {
          idem_key: `dbml:${id}`,
          kind: KIND,
          cost_usd: PRICE_USD,
          provider: `c0mpute:${servedBy}`,
          meta: { dbml: id, op, node: servedBy, c0mpute_user: user.id },
        });
        if ("error" in res) {
          // Billing did not answer: the answer is still yours, uncharged.
          log("charge failed; served uncharged", { id, error: res.error });
          meta.note = "billing did not answer; this call was not charged";
        } else if (!res.charged) {
          throw new DbmlError(402, "insufficient_balance", `a call is $${PRICE_USD} and your balance does not cover it (${res.reason})`, { balance_usd: res.balance_usd, top_up_url: d.topUpUrl });
        } else {
          meta.cost_usd = PRICE_USD;
          meta.balance_usd = res.balance_usd !== null ? round6(res.balance_usd) : meta.balance_usd;
        }
      }
      return { status, body: out, meta };
    },

    /**
     * One node poll: take its answers, hand it queued calls it has room for,
     * and when there is nothing to say hold the poll up to `holdMs`.
     */
    async nodePoll(peer: string, state: NodeState, opts: { holdMs?: number } = {}): Promise<{ jobs: HostJob[]; ack: string[] }> {
      let t = now();
      seen.set(peer, { at: t, ready: state.ready, engine: state.engine, runtime: state.runtime, free: state.free, version: state.version });
      const ack: string[] = [];
      for (const r of state.results) {
        ack.push(r.id);
        const job = running.get(r.id);
        if (job && job.peer === peer) job.done({ peer, result: r });
      }
      const take = (): HostJob[] => {
        const s = seen.get(peer)!;
        const tr = trustOf(peer);
        if (!s.ready || s.engine !== ENGINE || tr.banned_until > now()) return [];
        const out: HostJob[] = [];
        for (const job of [...queue]) {
          if (out.length >= Math.min(s.free, MAX_JOBS_PER_POLL)) break;
          if (job.peer !== null || job.settled) continue;
          job.peer = peer;
          job.assigned = now();
          queue.splice(queue.indexOf(job), 1);
          running.set(job.id, job);
          out.push({ id: job.id, op: job.op, body: job.body });
        }
        return out;
      };
      let jobs = take();
      const until = Date.now() + (opts.holdMs ?? 0);
      while (!jobs.length && !ack.length && state.ready && Date.now() < until) {
        await sleep(Math.min(1000, until - Date.now()));
        t = now();
        seen.set(peer, { ...seen.get(peer)!, at: t });
        jobs = take();
      }
      return { jobs, ack };
    },

    /** For the price card, status pages and tests. */
    status() {
      const t = now();
      const nodes = online(t);
      return {
        nodes_online: nodes.length,
        runtimes: [...new Set(nodes.map(([, s]) => s.runtime).filter(Boolean))],
        queued: queue.length,
        running: running.size,
        ...stats,
      };
    },
  };
}

export type DbmlService = ReturnType<typeof createDbmlService>;
