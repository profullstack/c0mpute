// Rent-a-dbadmin (DIP 0045): an AI database administrator for a Postgres
// database. On a daily or weekly cadence (or on demand) it runs a read-only
// health probe against the renter's database from a network-guarded exec host
// (lib/dbadmin/probe.ts), turns what it found into ranked findings with the
// exact SQL that fixes each one, and has a model on the c0mpute network write
// the report. It never changes the database: every fix is for the renter to run.
//
// Money, per run (the market rule: usage at posted prices + a 5% house fee):
//   inference_usd = tokens at the network's posted price; Infernet bills these
//                   to the renter as ordinary chat usage (its own 5% fee inside).
//   exec_usd      = the probe's exec time at the exec price (DIP 0040):
//                   BASE + PER_SECOND x started seconds.
//   fallback_usd  = when the network does not answer in time and OpenAI or
//                   Anthropic writes the review (lib/ai/fallback.ts): its tokens
//                   at that provider's list price. We pay that bill, so it is
//                   usage like the probe time and carries the same 5% fee.
//   fee_usd       = (exec_usd + fallback_usd) x (1 + HOUSE_FEE), charged as
//                   Infernet usage kind "exec.run" (house), idempotent per run.
// A run whose probe never reached the database charges nothing and pauses the
// dbadmin with the connection error. The spend cap stops it before a run that
// could cross it.
//
// Pure: storage, billing, inference and exec are passed in (server.ts wires them).

import { randomBytes } from "node:crypto";
import { OutOfBalance } from "../marketer/service";
import { checkDbUrl, findings as ruleFindings, probeDigest, probeJob, readProbe, redactUrl, type Finding } from "./probe";
import type { Cadence, Dbadmin, DbadminStatus, DbadminStore, Run } from "./store";

export const HOUSE_FEE = 0.05;
export const KIND = "exec.run";
export const PRODUCT = "rent.dbadmin";
export const MIN_BALANCE_USD = 0.05;
export const DEFAULT_CAP_USD = 2;
export const MIN_CAP_USD = 0.25;
export const MAX_CAP_USD = 200;
export const MAX_ACTIVE_PER_USER = 5;
export const MANUAL_GAP_MS = 10 * 60_000;
export const CADENCE_MS: Record<Cadence, number> = { daily: 86_400_000, weekly: 7 * 86_400_000 };
export const MAX_TOKENS = 1400;
export const MAX_INPUT_TOKENS = 9_000;

export class DbadminError extends Error {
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
export type Charger = (subject: string, body: { idem_key: string; kind: string; cost_usd: number; meta: Record<string, unknown> }) => Promise<ChargeResult>;
export type Price = { input_per_m_usd: number; output_per_m_usd: number };
export type LlmMessage = { role: "system" | "user"; content: string };
export type LlmResult = { text: string; model: string; prompt_tokens: number; completion_tokens: number; provider?: string; cost_usd?: number; cost_line?: string | null };
/** Thrown by `llm` when the renter's balance cannot pay for inference (the marketer's class, so renterLlm's throw matches). */
export { OutOfBalance };
export type Sealer = { seal: (plain: string, aad: string) => string; open: (sealed: string, aad: string) => string | null };
export type ExecOutcome = { started: boolean; exit_code: number | null; stdout: string; stderr: string; duration_ms: number; error: string | null };
/** A house exec job for `ownerId` (the renter's user id), ref "dbadmin:<run id>". */
export type ExecRunner = (ownerId: string, ref: string, job: ReturnType<typeof probeJob>) => Promise<ExecOutcome>;

export type DbadminDeps = {
  store: DbadminStore;
  charge: Charger;
  balance: (subject: string) => Promise<number | null>;
  isAdmin?: (subject: string) => Promise<boolean>;
  llm: (subject: string, messages: LlmMessage[], maxTokens: number) => Promise<LlmResult>;
  price: (model: string) => Promise<Price | null>;
  models: string[];
  exec: ExecRunner;
  execPrice: { base_usd: number; per_second_usd: number };
  sealer: Sealer | null;
  topUpUrl: string;
  now?: () => Date;
};

export const DBADMIN_ID = /^dba_[A-Za-z0-9_-]{6,34}$/;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const usd = (n: number) => `$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`;

/** Exec time at the posted exec price, and the house charge on it. */
export function runMoney(o: { seconds: number; inference_usd: number; base_usd: number; per_second_usd: number; ran: boolean; fallback_usd?: number }) {
  const exec = o.ran ? o.base_usd + Math.ceil(Math.max(0, o.seconds)) * o.per_second_usd : 0;
  const fallback = Math.max(0, o.fallback_usd ?? 0);
  const fee = (exec + fallback) * (1 + HOUSE_FEE);
  return { exec_usd: round6(exec), fallback_usd: round6(fallback), fee_usd: round6(fee), usage_usd: round6(exec + fallback + o.inference_usd), total_usd: round6(fee + o.inference_usd) };
}

/** The most one run could cost the renter, for the spend cap. */
export function maxRunUsd(price: Price | null, execPrice: { base_usd: number; per_second_usd: number }): number {
  const p = price ?? { input_per_m_usd: 2, output_per_m_usd: 2 };
  const inference = (MAX_INPUT_TOKENS * p.input_per_m_usd + MAX_TOKENS * p.output_per_m_usd) / 1e6;
  return runMoney({ seconds: 330, inference_usd: inference, ...execPrice, ran: true }).total_usd;
}

export function cleanText(s: string): string {
  return s
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*?<\/think>/i, "")
    .replace(/\s*—\s*/g, ", ")
    .replace(/–/g, "-")
    .trim();
}

export function view(d: Dbadmin, runs: Run[] = []) {
  return {
    id: d.id,
    name: d.name,
    status: d.status,
    database: d.url_display,
    goals: d.goals,
    cadence: d.cadence,
    cap_usd: d.cap_usd,
    spent_usd: round6(d.spent_usd),
    house_fee: HOUSE_FEE,
    next_run_at: d.status === "active" ? d.next_run_at : null,
    last_run_at: runs[0]?.started_at ?? null,
    error: d.error,
    created_at: d.created_at,
    runs: runs.map((r) => ({
      id: r.id,
      status: r.status,
      started_at: r.started_at,
      ended_at: r.ended_at,
      model: r.model,
      tokens: { prompt: r.prompt_tokens, completion: r.completion_tokens },
      inference_usd: r.inference_usd,
      exec_seconds: r.exec_seconds,
      exec_usd: r.exec_usd,
      fee_usd: r.fee_usd,
      paid_usd: round6(r.inference_usd + (r.charged ? r.fee_usd : 0)),
      charged: r.charged,
      charge_error: r.charge_error,
      findings: r.findings,
      report: r.report,
      error: r.error,
    })),
  };
}
export type DbadminView = ReturnType<typeof view>;

const nameFor = (url: string) => {
  try {
    const u = new URL(url);
    return `${u.pathname.replace(/^\//, "") || "postgres"} on ${u.hostname}`.slice(0, 80);
  } catch {
    return "database";
  }
};

const SYSTEM = `You are a senior PostgreSQL DBA reviewing a production database from a read-only health probe. Write the report for the database owner in plain text:
1. Summary: three sentences on the overall health.
2. Top issues, most important first (at most 8): what, why it matters, and the exact SQL or setting change that fixes it. Prefer CREATE INDEX CONCURRENTLY and DROP INDEX CONCURRENTLY; warn before anything that locks or loses data.
3. Settings worth changing, if any, with the value and why.
4. Scale and availability, from the replication, standbys, replication_slots, workload and tables sections. Recommend only the next step this database needs, in this order, and say plainly when no step is needed:
   a. Fix queries, indexes and vacuum first; a pooler (PgBouncer, transaction mode) when connections run high.
   b. Availability: one read/write primary with two hot standbys on streaming replication (pg_basebackup -R, a replication slot each). Asynchronous by default; synchronous_standby_names = 'ANY 1 (a, b)' only when an acknowledged commit must never be lost. WAL archiving and base backups for point-in-time recovery; a standby is not a backup.
   c. Read scaling: send read-only queries to the standbys and keep writes and read-your-own-write paths on the primary. Report replica lag and inactive slots holding WAL.
   d. Big tables: declarative partitioning (by time for append-mostly data, by tenant otherwise) before any sharding.
   e. Sharding last, and only when one primary cannot take the write volume or hold the data after a to d: hash-distribute by a tenant or account key (Citus), co-locate related tables, keep small lookup tables as reference tables. Replicas never add write capacity. For a database under about 100 GB with modest writes, say that sharding would add cost and failure modes for no gain.
Use only what the probe shows; say so when data is missing (for example pg_stat_statements off). No em dashes. At most 700 words.`;

export function createDbadminService(d: DbadminDeps) {
  const now = () => d.now?.() ?? new Date();
  const iso = (t: Date | number) => new Date(t).toISOString();
  const admin = async (sub: string) => (d.isAdmin ? await d.isAdmin(sub).catch(() => false) : false);

  async function owned(user: Buyer, id: string): Promise<Dbadmin> {
    const x = DBADMIN_ID.test(id) ? await d.store.get(id) : null;
    if (!x || x.user_id !== user.id) throw new DbadminError(404, "not_found", `no dbadmin ${id} on this account`);
    return x;
  }

  async function capEstimate(): Promise<number> {
    const p = d.models[0] ? await d.price(d.models[0]).catch(() => null) : null;
    return maxRunUsd(p, d.execPrice);
  }

  const full = async (x: Dbadmin) => view(x, await d.store.runs(x.id, 20));

  /** One run of `x` (already claimed). Never throws. */
  async function runOnce(x: Dbadmin): Promise<Run> {
    const t0 = now();
    const run = await d.store.insertRun({
      id: `dbr_${randomBytes(9).toString("base64url")}`,
      dbadmin_id: x.id,
      status: "running",
      started_at: iso(t0),
      ended_at: null,
      model: null,
      prompt_tokens: 0,
      completion_tokens: 0,
      inference_usd: 0,
      exec_seconds: 0,
      exec_usd: 0,
      fee_usd: 0,
      charged: false,
      charge_error: null,
      findings: [],
      report: null,
      error: null,
    });
    let prompt = 0;
    let completion = 0;
    let model: string | null = null;
    let inference = 0;
    let fallback = 0;
    let fallbackLine: string | null = null;
    let error: string | null = null;
    let pause: string | null = null;
    let ran = false;
    let seconds = 0;
    let found: Finding[] = [];
    let report: string | null = null;

    try {
      const url = x.url_sealed && d.sealer ? d.sealer.open(x.url_sealed, x.id) : null;
      if (!url) throw new Error("the saved connection URL cannot be read; stop this dbadmin and add the database again");
      const out = await d.exec(x.user_id, `dbadmin:${run.id}`, probeJob(url));
      seconds = out.duration_ms / 1000;
      if (!out.started) throw new Error(`the probe did not start: ${out.error ?? "no exec host"}; it tries again next run`);
      const p = readProbe(out.stdout);
      if (!p.ok) {
        pause = `paused: could not read the database (${(p.error ?? out.stderr ?? "").slice(0, 300)}). Check the URL, that the host accepts connections from the internet, and the user's password; then resume.`;
        throw new Error(p.error ?? "the probe returned nothing");
      }
      ran = true;
      found = ruleFindings(p);
      try {
        const r = await d.llm(
          x.coinpay_sub,
          [
            { role: "system", content: SYSTEM },
            {
              role: "user",
              content: `Owner's goals: ${x.goals || "(none given)"}\n\nRule-based findings:\n${found.map((f) => `- [${f.severity}] ${f.title}: ${f.detail}${f.fix ? ` Fix: ${f.fix}` : ""}`).join("\n") || "(none)"}\n\nProbe:\n${probeDigest(p)}`,
            },
          ],
          MAX_TOKENS,
        );
        if (r.provider && r.provider !== "c0mpute") {
          // OpenAI/Anthropic wrote it: we pay that bill, so it is usage on the fee, not network tokens.
          model = `${r.provider}:${r.model}`;
          fallback += Math.max(0, r.cost_usd ?? 0);
          fallbackLine = r.cost_line ?? `fallback: ${r.provider} ${r.model}, ${usd(r.cost_usd ?? 0)}`;
        } else {
          prompt += r.prompt_tokens;
          completion += r.completion_tokens;
          model = r.model;
          const pr = await d.price(r.model).catch(() => null);
          if (pr) inference += (r.prompt_tokens * pr.input_per_m_usd + r.completion_tokens * pr.output_per_m_usd) / 1e6;
        }
        report = cleanText(r.text) || null;
      } catch (e) {
        if (e instanceof OutOfBalance) pause = `paused: ${e.message}`;
        // The rule-based findings still stand without the model's write-up.
        report = null;
      }
    } catch (e) {
      error = e instanceof Error ? e.message.slice(0, 500) : String(e);
    }

    // Money: exec time only when the probe reached the database.
    const t1 = now();
    const money = runMoney({ seconds, inference_usd: inference, ...d.execPrice, ran, fallback_usd: fallback });
    let charged = false;
    let chargeError: string | null = null;
    if (ran && money.fee_usd >= 0.000001) {
      if (await admin(x.coinpay_sub)) chargeError = "house account: not charged";
      else {
        const c = await d.charge(x.coinpay_sub, {
          idem_key: `dba:${x.id}:run:${run.id}`,
          kind: KIND,
          cost_usd: money.fee_usd,
          meta: { product: PRODUCT, dbadmin: x.id, run: run.id, c0mpute_user: x.user_id, exec_usd: money.exec_usd, fallback_usd: money.fallback_usd, house_fee: HOUSE_FEE },
        });
        if ("error" in c) chargeError = c.error;
        else if (!c.charged) chargeError = c.reason;
        else charged = true;
        if (!charged) pause = `paused: the run could not be charged (${chargeError}); top up and resume`;
      }
    }
    const paid = round6(inference + (charged ? money.fee_usd : 0));

    const sev = (s: Finding["severity"]) => found.filter((f) => f.severity === s).length;
    const lines = [
      `${x.name}, ${x.cadence} check ${iso(t0).slice(0, 16).replace("T", " ")} UTC`,
      error ? `Problem: ${error}` : `${found.length} finding(s): ${sev("high")} high, ${sev("medium")} medium, ${sev("low")} low.`,
      report ?? (ran ? "(The written review was not available this run; the findings below stand on their own.)" : ""),
      ran
        ? `This run: ${Math.round(seconds)} s of probe time (${usd(money.exec_usd)}) + ${fallbackLine ? `${fallbackLine} (the c0mpute network did not answer in time)` : `${prompt + completion} tokens on ${model ?? "-"} (${usd(round6(inference))} network price)`}. You paid ${usd(paid)}: usage plus a ${HOUSE_FEE * 100}% fee on the probe time${fallbackLine ? " and the fallback" : ""}${charged ? "" : chargeError ? `; not charged: ${chargeError}` : ""}.`
        : "Nothing reached the database, nothing charged.",
      `Total so far: ${usd(x.spent_usd + paid)} of your ${usd(x.cap_usd)} cap.`,
    ].filter(Boolean);

    const done = await d.store.updateRun(run.id, {
      status: error ? (ran ? "failed" : "skipped") : "done",
      ended_at: iso(t1),
      model,
      prompt_tokens: prompt,
      completion_tokens: completion,
      inference_usd: round6(inference),
      exec_seconds: Math.round(seconds),
      exec_usd: money.exec_usd,
      fee_usd: money.fee_usd,
      charged,
      charge_error: chargeError,
      findings: found,
      report: lines.join("\n\n"),
      error,
    });

    const fresh = (await d.store.get(x.id))!;
    const spent = round6(fresh.spent_usd + paid);
    let status: DbadminStatus = fresh.status;
    let note: string | null = error && !pause ? `last run: ${error}` : null;
    if (pause && status === "active") {
      status = "paused";
      note = pause;
    } else if (status === "active" && spent + (await capEstimate()) > fresh.cap_usd) {
      status = "capped";
      note = `stopped at the spend cap (${usd(spent)} of ${usd(fresh.cap_usd)}); raise the cap to resume`;
    }
    await d.store.update(x.id, { spent_usd: spent, cost_usd: round6(fresh.cost_usd + money.usage_usd), running_at: null, status, error: note });
    return done!;
  }

  return {
    runOnce,

    async create(user: Buyer, body: unknown): Promise<DbadminView> {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      if (!user.coinpay_sub) throw new DbadminError(402, "no_account", "a dbadmin is paid from your c0mpute balance: sign in with CoinPay first", { top_up_url: d.topUpUrl });
      const url = checkDbUrl(b.url ?? b.database_url);
      if (!url) throw new DbadminError(400, "bad_request", "url: a postgres:// connection URL with a user, to a host reachable from the internet (no private or local addresses). Use a read-only role.");
      if (!d.sealer) throw new DbadminError(503, "unavailable", "saving connection URLs is not configured on this server");
      const goals = typeof b.goals === "string" ? b.goals.trim().slice(0, 1000) : "";
      const cadence = (b.cadence ?? "weekly") as Cadence;
      if (cadence !== "daily" && cadence !== "weekly") throw new DbadminError(400, "bad_request", "cadence: daily or weekly");
      const cap = b.cap_usd === undefined ? DEFAULT_CAP_USD : Number(b.cap_usd);
      if (!Number.isFinite(cap) || cap < MIN_CAP_USD || cap > MAX_CAP_USD) throw new DbadminError(400, "bad_request", `cap_usd: your total spend cap, ${MIN_CAP_USD} to ${MAX_CAP_USD}`);
      const mine = await d.store.forUser(user.id, 100);
      const isAdmin = await admin(user.coinpay_sub);
      if (!isAdmin && mine.filter((m) => m.status !== "stopped").length >= MAX_ACTIVE_PER_USER) throw new DbadminError(429, "too_many", `at most ${MAX_ACTIVE_PER_USER} dbadmins at once; stop one first`);
      const bal = isAdmin ? null : await d.balance(user.coinpay_sub);
      if (bal !== null && bal < MIN_BALANCE_USD) throw new DbadminError(402, "insufficient_balance", `a dbadmin needs at least ${usd(MIN_BALANCE_USD)} on your balance (you have ${usd(bal)})`, { balance_usd: bal, top_up_url: d.topUpUrl });
      const id = `dba_${randomBytes(12).toString("base64url")}`;
      const t = iso(now());
      return full(
        await d.store.insert({
          id,
          user_id: user.id,
          coinpay_sub: user.coinpay_sub,
          status: "active",
          name: typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 80) : nameFor(url),
          url_sealed: d.sealer.seal(url, id),
          url_display: redactUrl(url),
          goals,
          cadence,
          cap_usd: cap,
          spent_usd: 0,
          cost_usd: 0,
          next_run_at: t,
          running_at: null,
          error: null,
          created_at: t,
          updated_at: t,
        }),
      );
    },

    async list(user: Buyer): Promise<DbadminView[]> {
      const out: DbadminView[] = [];
      for (const x of await d.store.forUser(user.id)) out.push(view(x, await d.store.runs(x.id, 1)));
      return out;
    },

    async get(user: Buyer, id: string): Promise<DbadminView> {
      return full(await owned(user, id));
    },

    /** pause | resume | stop (deletes the URL) | run | cap {cap_usd} | url {url} */
    async control(user: Buyer, id: string, body: unknown): Promise<DbadminView> {
      const x = await owned(user, id);
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const t = now();
      switch (b.action) {
        case "pause":
          if (x.status !== "active") throw new DbadminError(409, "not_active", `dbadmin is ${x.status}`);
          return full((await d.store.update(x.id, { status: "paused", error: null }))!);
        case "resume": {
          if (x.status !== "paused" && x.status !== "capped") throw new DbadminError(409, "not_paused", `dbadmin is ${x.status}`);
          if (x.spent_usd + (await capEstimate()) > x.cap_usd) throw new DbadminError(409, "at_cap", `the next run could pass your ${usd(x.cap_usd)} cap (spent ${usd(x.spent_usd)}); raise the cap first`);
          return full((await d.store.update(x.id, { status: "active", error: null, next_run_at: iso(t) }))!);
        }
        case "stop":
          return full((await d.store.update(x.id, { status: "stopped", url_sealed: null, next_run_at: null, error: null }))!);
        case "run": {
          if (x.status !== "active") throw new DbadminError(409, "not_active", `dbadmin is ${x.status}; resume it first`);
          if (x.running_at) throw new DbadminError(409, "running", "a check is in progress");
          const last = (await d.store.runs(x.id, 1))[0];
          if (last && t.getTime() - Date.parse(last.started_at) < MANUAL_GAP_MS) throw new DbadminError(429, "slow_down", "one check every 10 minutes at most");
          return full((await d.store.update(x.id, { next_run_at: iso(t) }))!);
        }
        case "cap": {
          const cap = Number(b.cap_usd);
          if (!Number.isFinite(cap) || cap < MIN_CAP_USD || cap > MAX_CAP_USD) throw new DbadminError(400, "bad_request", `cap_usd: ${MIN_CAP_USD} to ${MAX_CAP_USD}`);
          const patch: Partial<Dbadmin> = { cap_usd: cap };
          if (x.status === "capped" && x.spent_usd + (await capEstimate()) <= cap) Object.assign(patch, { status: "active", error: null });
          return full((await d.store.update(x.id, patch))!);
        }
        case "url": {
          if (x.status === "stopped") throw new DbadminError(409, "stopped", "this dbadmin is stopped; add the database again");
          const url = checkDbUrl(b.url);
          if (!url || !d.sealer) throw new DbadminError(400, "bad_request", "url: a postgres:// connection URL to a public host");
          return full((await d.store.update(x.id, { url_sealed: d.sealer.seal(url, x.id), url_display: redactUrl(url), error: null }))!);
        }
      }
      throw new DbadminError(400, "bad_request", "action: pause, resume, stop, run, cap or url");
    },

    /** Claim and run every due dbadmin, one at a time. Returns how many ran. */
    async tick(limit = 10): Promise<number> {
      const t = now();
      let n = 0;
      for (const x of await d.store.due(iso(t), limit)) {
        const mine = iso(t);
        const next = iso(t.getTime() + CADENCE_MS[x.cadence]);
        const got = await d.store.update(x.id, { next_run_at: next, running_at: mine }, { status: "active", next_run_at: x.next_run_at });
        if (!got || got.running_at !== mine || got.next_run_at !== next) continue;
        if (got.spent_usd + (await capEstimate()) > got.cap_usd) {
          await d.store.update(x.id, { status: "capped", running_at: null, error: `stopped at the spend cap (${usd(got.spent_usd)} of ${usd(got.cap_usd)}); raise the cap to resume` });
          continue;
        }
        if (!(await admin(got.coinpay_sub))) {
          const bal = await d.balance(got.coinpay_sub);
          if (bal !== null && bal < MIN_BALANCE_USD) {
            await d.store.update(x.id, { status: "paused", running_at: null, error: `paused: your balance is ${usd(bal)}; top up and resume` });
            continue;
          }
        }
        await runOnce(got);
        n++;
      }
      return n;
    },
  };
}

export type DbadminService = ReturnType<typeof createDbadminService>;
