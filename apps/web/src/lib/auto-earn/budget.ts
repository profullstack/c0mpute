// The Auto Earn budget authority: the ONE ledger that decides whether a node
// may spend an account's money renting upstream capacity. Every node of an
// account asks this store, so a daily, weekly or monthly cap holds across all
// of them, across retries and across concurrent bids.
//
// It mirrors node/crates/c0mpute-auto-earn/src/budget.rs (same rules, same
// reason codes), written against the two-method `Sql` so tests run it on
// bun:sqlite. The rules, in the order they are checked:
//
//   * No policy, no purchases. A missing policy, all three caps omitted, an
//     unknown time zone or an unknown cash balance refuses every reservation.
//     An omitted period adds no limit; an explicit zero forbids new spend.
//   * Fenced per node scope. A holder is "scope#instance"; a reservation
//     carries a fence (holder and epoch) checked against its scope's lease.
//     It excludes a partitioned or superseded daemon OF THE SAME NODE; nodes
//     of one account never block each other (the ledger is what is shared).
//   * Worst case first. For each period an order touches,
//     posted + reserved + requested <= cap, or the WHOLE order is refused.
//   * Holds outlive uncertainty. A hold stays until evidence releases it.
//   * Posted is fact. A charge is posted in the bucket its hold line was
//     allocated to, so a late invoice does not land in a fresh period.
//
// ATOMICITY. `Sql` has no transactions and `run` reports no change count, so
// (like billing/house-spend.ts) the decision is ONE SQL statement:
//
//   1. INSERT OR IGNORE the hold header in state 'pending'. A pending hold is
//      counted NOWHERE: not as reserved spend, not as locked collateral.
//   2. INSERT its lines (one statement, json_each). They belong to a pending
//      hold, so they are still not counted.
//   3. UPDATE ae_holds SET state = 'reserved' WHERE state = 'pending' AND
//      <every guard>. This single-row UPDATE is the commit point. Its WHERE
//      reads, in the same statement, the live sums of ae_posted and of the
//      lines of every counted hold, the hold's own lines grouped by bucket,
//      the caps and version of the policy row, the collateral locked, the
//      cash supplied and the fence's scope row (epoch, holder, lease). SQLite runs
//      one statement at a time against one database, so of two nodes (or two
//      processes) racing for the last of a cap, the second UPDATE sees the
//      first one's lines as reserved and matches no row.
//   4. Read the header back: 'reserved' means it landed. Otherwise the pending
//      rows are deleted and the precise refusal is worked out from a re-read.
//
// A crash between 1 and 3 leaves a pending hold that counts for nothing and
// that no caller was ever told it holds; it is dropped when its op_id is tried
// again. Nothing is ever counted before the guarded UPDATE, and nothing the
// UPDATE counted can be missing from what the next UPDATE reads.
//
// Every write is safe to run twice (the site's driver retries a statement
// whose socket dropped): values are set absolutely or guarded, never `x = x + ?`.

import type { Row, Sql } from "../chat/store";
import { bucketsAt, isWeekday, PERIODS, validTimeZone, type Period, type Weekday } from "./calendar";
import { formatUsd, isMicros } from "./money";

/** A clock this far behind the highest one seen is not trusted for new spend. */
export const MAX_CLOCK_ROLLBACK_SECS = 300;
export const MAX_LEASE_SECS = 30 * 86_400;
const MAX_LINES = 400;
const ATTEMPTS = 8;

export const AUTO_EARN_BUDGET_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ae_budget_policy (
     account               TEXT PRIMARY KEY,
     version               INTEGER NOT NULL,
     currency              TEXT NOT NULL,
     timezone              TEXT NOT NULL,
     week_starts           TEXT NOT NULL,
     daily                 INTEGER,
     weekly                INTEGER,
     monthly               INTEGER,
     max_locked_collateral INTEGER NOT NULL DEFAULT 0,
     updated_by            TEXT NOT NULL,
     updated_at            INTEGER NOT NULL,
     rekey_pending         INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS ae_budget_policy_history (
     account               TEXT NOT NULL,
     version               INTEGER NOT NULL,
     currency              TEXT NOT NULL,
     timezone              TEXT NOT NULL,
     week_starts           TEXT NOT NULL,
     daily                 INTEGER,
     weekly                INTEGER,
     monthly               INTEGER,
     max_locked_collateral INTEGER NOT NULL DEFAULT 0,
     updated_by            TEXT NOT NULL,
     updated_at            INTEGER NOT NULL,
     PRIMARY KEY (account, version)
   )`,
  // One lease per (account, scope): the scope is the node, the holder one daemon of it.
  // (ae_authority, one row per account, was the first draft; it is no longer read.)
  `CREATE TABLE IF NOT EXISTS ae_authority_scopes (
     account     TEXT NOT NULL,
     scope       TEXT NOT NULL,
     epoch       INTEGER NOT NULL DEFAULT 0,
     holder      TEXT NOT NULL DEFAULT '',
     lease_until INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (account, scope)
   )`,
  // The highest clock seen, account-wide.
  `CREATE TABLE IF NOT EXISTS ae_clock (
     account          TEXT PRIMARY KEY,
     clock_high_water INTEGER NOT NULL DEFAULT 0
   )`,
  // state: pending (not counted, see the header) | reserved | uncertain | confirmed | closed
  `CREATE TABLE IF NOT EXISTS ae_holds (
     op_id          TEXT PRIMARY KEY,
     account        TEXT NOT NULL,
     trade_id       TEXT NOT NULL,
     route          TEXT NOT NULL,
     node           TEXT NOT NULL,
     state          TEXT NOT NULL,
     collateral     INTEGER NOT NULL DEFAULT 0,
     posted         INTEGER NOT NULL DEFAULT 0,
     released       INTEGER NOT NULL DEFAULT 0,
     request_total  INTEGER NOT NULL DEFAULT 0,
     policy_version INTEGER NOT NULL DEFAULT 0,
     fence_epoch    INTEGER NOT NULL DEFAULT 0,
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_ae_holds_account ON ae_holds(account, state)`,
  `CREATE TABLE IF NOT EXISTS ae_hold_lines (
     op_id     TEXT NOT NULL,
     idx       INTEGER NOT NULL,
     account   TEXT NOT NULL,
     at_utc    INTEGER NOT NULL,
     kind      TEXT NOT NULL,
     reserved  INTEGER NOT NULL,
     remaining INTEGER NOT NULL,
     day_key   TEXT NOT NULL,
     week_key  TEXT NOT NULL,
     month_key TEXT NOT NULL,
     PRIMARY KEY (op_id, idx)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_ae_hold_lines_day ON ae_hold_lines(account, day_key)`,
  `CREATE INDEX IF NOT EXISTS idx_ae_hold_lines_week ON ae_hold_lines(account, week_key)`,
  `CREATE INDEX IF NOT EXISTS idx_ae_hold_lines_month ON ae_hold_lines(account, month_key)`,
  // The primary key is (account, id): a charge id is the caller's, and one
  // account must not be able to make another account's charge a "duplicate".
  // line_idx: the hold line this row consumed (NULL for an overrun or for
  // spend with no hold); a line's remaining is derived from it.
  `CREATE TABLE IF NOT EXISTS ae_posted (
     account     TEXT NOT NULL,
     id          TEXT NOT NULL,
     op_id       TEXT,
     line_idx    INTEGER,
     at_utc      INTEGER NOT NULL,
     amount      INTEGER NOT NULL,
     day_key     TEXT NOT NULL,
     week_key    TEXT NOT NULL,
     month_key   TEXT NOT NULL,
     recorded_at INTEGER NOT NULL,
     note        TEXT NOT NULL DEFAULT '',
     PRIMARY KEY (account, id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_ae_posted_day ON ae_posted(account, day_key)`,
  `CREATE INDEX IF NOT EXISTS idx_ae_posted_week ON ae_posted(account, week_key)`,
  `CREATE INDEX IF NOT EXISTS idx_ae_posted_month ON ae_posted(account, month_key)`,
  `CREATE INDEX IF NOT EXISTS idx_ae_posted_op ON ae_posted(account, op_id)`,
  `CREATE TABLE IF NOT EXISTS ae_budget_journal (
     seq     INTEGER PRIMARY KEY AUTOINCREMENT,
     account TEXT NOT NULL,
     at      INTEGER NOT NULL,
     kind    TEXT NOT NULL,
     op_id   TEXT NOT NULL DEFAULT '',
     amount  INTEGER NOT NULL DEFAULT 0,
     detail  TEXT NOT NULL DEFAULT ''
   )`,
  `CREATE INDEX IF NOT EXISTS idx_ae_budget_journal_account ON ae_budget_journal(account, seq)`,
];

// ── types ────────────────────────────────────────────────────────────────────

export type PolicyAuthor = "operator" | "optimizer";
export type ChargeKind = "prepaid" | "metered" | "fee" | "tail";
export const CHARGE_KINDS: readonly ChargeKind[] = ["prepaid", "metered", "fee", "tail"];
export type HoldState = "reserved" | "uncertain" | "confirmed" | "closed";
export type ReleaseEvidence = "confirmed_not_created" | "confirmed_cancelled" | "confirmed_final" | "never_sent";
export const RELEASE_EVIDENCE: readonly ReleaseEvidence[] = ["confirmed_not_created", "confirmed_cancelled", "confirmed_final", "never_sent"];

export type BudgetPolicy = {
  funding_account: string;
  version: number;
  currency: string;
  timezone: string;
  week_starts: Weekday;
  daily: number | null;
  weekly: number | null;
  monthly: number | null;
  max_locked_collateral: number;
  updated_by: string;
  updated_at: number;
};

/** What a caller sends to set a policy. Amounts are micro-USD; null or omitted means "no limit on this period". */
export type BudgetPolicyInput = {
  currency?: string;
  timezone: string;
  week_starts: Weekday;
  daily?: number | null;
  weekly?: number | null;
  monthly?: number | null;
  max_locked_collateral?: number;
  carry_forward?: boolean;
  reinvest_revenue?: boolean;
};

export type Fence = { holder: string; epoch: number };
export type Authority = { scope: string; epoch: number; holder: string; lease_until: number };
/** The scope a holder belongs to: the part before `#`. A holder with no `#` is its own scope. */
export const scopeOf = (holder: string): string => holder.split("#")[0];
export type ChargeLine = { at_utc: number; amount: number; kind: ChargeKind };
export type ReserveRequest = {
  op_id: string;
  trade_id: string;
  route: string;
  node: string;
  lines: ChargeLine[];
  collateral: number;
  /** Cash known to be available on the funding account right now; null or undefined refuses. */
  available_cash?: number | null;
};
export type HoldLine = { idx: number; at_utc: number; kind: ChargeKind; reserved: number; remaining: number };
export type Hold = {
  op_id: string;
  trade_id: string;
  route: string;
  node: string;
  state: HoldState;
  lines: HoldLine[];
  collateral: number;
  posted: number;
  released: number;
  policy_version: number;
  fence_epoch: number;
  created_at: number;
  updated_at: number;
  request_total: number;
};

/** Why something was refused. `code` is the stable reason code; the rest are its details. */
export type Refusal = { code: string; message: string; [detail: string]: unknown };
export type Refused = { ok: false; refusal: Refusal };

export type PeriodStatus = { period: Period; key: string; cap: number | null; posted: number; reserved: number; remaining: number | null; next_reset_utc: number };
export type BudgetStatus = {
  funding_account: string;
  policy_version: number;
  purchases_enabled: boolean;
  disabled_reason: string | null;
  periods: PeriodStatus[];
  remaining_authority: number | null;
  open_holds: number;
  uncertain_holds: number;
  reserved_total: number;
  locked_collateral: number;
  worst_case_liability: number;
  /** Every node scope that ever acquired, sorted by scope. */
  authorities: Authority[];
  clock_high_water: number;
};

export type BudgetDeps = { sql: Sql; now?: () => number };

// ── helpers ──────────────────────────────────────────────────────────────────

/** Holds that count: against the caps, the collateral limit and cash. Never 'pending', never 'closed'. */
const OPEN = `('reserved','uncertain','confirmed')`;
const PERIOD_COL: Record<Period, { key: "day_key" | "week_key" | "month_key"; cap: Period }> = {
  daily: { key: "day_key", cap: "daily" },
  weekly: { key: "week_key", cap: "weekly" },
  monthly: { key: "month_key", cap: "monthly" },
};

const refused = (code: string, message: string, details: Record<string, unknown> = {}): Refused => ({ ok: false, refusal: { code, ...details, message } });
const num = (v: unknown) => Number(v ?? 0) || 0;
const capOf = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const text = (v: unknown, max: number) => typeof v === "string" && v.length <= max;

function toPolicy(r: Row): BudgetPolicy & { rekey_pending: boolean } {
  return {
    funding_account: String(r.account),
    version: num(r.version),
    currency: String(r.currency),
    timezone: String(r.timezone),
    week_starts: String(r.week_starts) as Weekday,
    daily: capOf(r.daily),
    weekly: capOf(r.weekly),
    monthly: capOf(r.monthly),
    max_locked_collateral: num(r.max_locked_collateral),
    updated_by: String(r.updated_by),
    updated_at: num(r.updated_at),
    rekey_pending: num(r.rekey_pending) === 1,
  };
}

type Keys = { day_key: string; week_key: string; month_key: string };
const NO_KEYS: Keys = { day_key: "", week_key: "", month_key: "" };
/** The three bucket keys of an instant under a policy; empty strings when there is no usable calendar. */
function keysAt(policy: { timezone: string; week_starts: Weekday } | null, atUtc: number): Keys {
  if (!policy || !validTimeZone(policy.timezone) || !isWeekday(policy.week_starts)) return NO_KEYS;
  const b = bucketsAt(policy.timezone, policy.week_starts, atUtc);
  return { day_key: b.daily.key, week_key: b.weekly.key, month_key: b.monthly.key };
}

/** Why a policy input is not acceptable, or null. */
export function invalidPolicy(p: BudgetPolicyInput | null | undefined): { code: string; message: string } | null {
  if (!p || typeof p !== "object") return { code: "invalid_policy", message: "policy must be an object" };
  if (p.carry_forward === true) return { code: "unsupported", message: "carry_forward is not supported: an unused budget does not roll into the next period" };
  if (p.reinvest_revenue === true) return { code: "unsupported", message: "reinvest_revenue is not supported: revenue never adds spending authority" };
  if ((p.currency ?? "USD") !== "USD") return { code: "invalid_policy", message: 'currency: only "USD" is supported' };
  if (!validTimeZone(p.timezone)) return { code: "invalid_policy", message: "timezone: an IANA zone name such as America/Los_Angeles" };
  if (!isWeekday(p.week_starts)) return { code: "invalid_policy", message: "week_starts: sunday, monday, tuesday, wednesday, thursday, friday or saturday" };
  for (const period of PERIODS) {
    const v = p[period];
    if (v !== null && v !== undefined && !isMicros(v)) return { code: "invalid_policy", message: `${period}: a whole number of micro-USD, 0 or more, or null for no limit` };
  }
  if (p.max_locked_collateral !== undefined && !isMicros(p.max_locked_collateral)) return { code: "invalid_policy", message: "max_locked_collateral: a whole number of micro-USD, 0 or more" };
  return null;
}

function invalidReserve(r: ReserveRequest | null | undefined): string | null {
  if (!r || typeof r !== "object") return "request must be an object";
  if (typeof r.op_id !== "string" || r.op_id.length > 200) return "op_id: a string (at most 200 chars)";
  if (!text(r.trade_id, 200)) return "trade_id: a string (at most 200 chars)";
  if (!text(r.route, 100)) return "route: a string (at most 100 chars)";
  if (!text(r.node, 128)) return "node: a string (at most 128 chars)";
  if (!Array.isArray(r.lines) || r.lines.length > MAX_LINES) return `lines: an array of at most ${MAX_LINES} charge lines`;
  let total = 0;
  for (const l of r.lines) {
    if (!l || typeof l !== "object") return "lines: each line is {at_utc, amount, kind}";
    if (!Number.isSafeInteger(l.at_utc) || l.at_utc < 0) return "lines[].at_utc: unix seconds";
    if (!isMicros(l.amount)) return "lines[].amount: a whole number of micro-USD, 0 or more";
    if (!CHARGE_KINDS.includes(l.kind)) return "lines[].kind: prepaid, metered, fee or tail";
    total += l.amount;
    if (!Number.isSafeInteger(total)) return "lines: the total is too large";
  }
  if (!isMicros(r.collateral)) return "collateral: a whole number of micro-USD, 0 or more";
  if (r.available_cash !== null && r.available_cash !== undefined && !isMicros(r.available_cash)) return "available_cash: a whole number of micro-USD, or null when unknown";
  return null;
}

const requestTotal = (r: ReserveRequest) => r.lines.reduce((s, l) => s + l.amount, 0);

// ── the authority ────────────────────────────────────────────────────────────

export function createBudgetAuthority(deps: BudgetDeps) {
  const { sql } = deps;
  const clock = deps.now ?? (() => Math.floor(Date.now() / 1000));
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of AUTO_EARN_BUDGET_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  const log = (account: string, at: number, kind: string, opId: string, amount: number, detail: string) =>
    sql.run(`INSERT INTO ae_budget_journal (account, at, kind, op_id, amount, detail) VALUES (?,?,?,?,?,?)`, [account, at, kind, opId, amount, detail.slice(0, 500)]);

  // ---- clock and authority --------------------------------------------------

  /** The lease row of one scope, or null when that scope never acquired. */
  async function authority(account: string, scope: string): Promise<Authority | null> {
    const r = (await sql.all(`SELECT scope, epoch, holder, lease_until FROM ae_authority_scopes WHERE account = ? AND scope = ?`, [account, scope]))[0];
    return r ? { scope: String(r.scope), epoch: num(r.epoch), holder: String(r.holder), lease_until: num(r.lease_until) } : null;
  }
  const highWater = async (account: string) => num((await sql.all(`SELECT clock_high_water FROM ae_clock WHERE account = ?`, [account]))[0]?.clock_high_water);

  /** Raise the highest clock seen; never lowers it. */
  const raiseClock = (account: string, now: number) =>
    sql.run(
      `INSERT INTO ae_clock (account, clock_high_water) VALUES (?, ?)
       ON CONFLICT(account) DO UPDATE SET clock_high_water = excluded.clock_high_water WHERE excluded.clock_high_water > ae_clock.clock_high_water`,
      [account, now],
    );

  /** The time new spend is bucketed by: never behind the highest clock seen, and refused when the clock went far back. */
  async function trustedNow(account: string): Promise<{ ok: true; now: number } | Refused> {
    const now = clock();
    const high = await highWater(account);
    if (now + MAX_CLOCK_ROLLBACK_SECS < high) {
      return refused("clock_untrusted", `clock ${now} is behind the last trusted time ${high}`, { now, high_water: high });
    }
    if (now > high) await raiseClock(account, now);
    return { ok: true, now: Math.max(now, high) };
  }

  /** The time a fact is stamped with. A fact is never refused for clock reasons. */
  async function factNow(account: string): Promise<number> {
    const now = clock();
    const high = await highWater(account);
    if (now > high) await raiseClock(account, now);
    return Math.max(now, high);
  }

  function fenceRefusal(a: Authority | null, fence: Fence, now: number): Refused | null {
    if (!a) return refused("authority_superseded", `authority epoch ${fence.epoch} was superseded by 0`, { have: fence.epoch, current: 0 });
    if (fence.epoch !== a.epoch) return refused("authority_superseded", `authority epoch ${fence.epoch} was superseded by ${a.epoch}`, { have: fence.epoch, current: a.epoch });
    if (fence.holder !== a.holder) return refused("authority_not_holder", `budget authority is held by ${a.holder}`, { holder: a.holder });
    if (now > a.lease_until) return refused("authority_lease_expired", `authority lease ended at ${a.lease_until} (now ${now})`, { lease_until: a.lease_until, now });
    return null;
  }

  const validFence = (f: Fence | null | undefined): f is Fence => !!f && typeof f.holder === "string" && f.holder.length <= 128 && Number.isSafeInteger(f.epoch) && f.epoch >= 0;

  /**
   * Take or renew the right to create obligations for an account. The same
   * holder renews (same epoch) while its lease runs; another holder is refused
   * until the lease has run out, then takes over with epoch + 1, which
   * invalidates every fence the old holder still has. One statement decides.
   */
  async function acquire(account: string, holder: string, leaseSecs: number): Promise<({ ok: true; lease_until: number } & Fence) | Refused> {
    await init();
    if (typeof holder !== "string" || !holder.trim() || holder.length > 128) return refused("invalid_request", "holder: a non-empty string (at most 128 chars)");
    if (!Number.isSafeInteger(leaseSecs) || leaseSecs < 1 || leaseSecs > MAX_LEASE_SECS) return refused("invalid_request", `lease_secs: whole seconds from 1 to ${MAX_LEASE_SECS}`);
    const t = await trustedNow(account);
    if (!t.ok) return t;
    const scope = scopeOf(holder);
    const before = await authority(account, scope);
    await sql.run(
      `INSERT INTO ae_authority_scopes (account, scope, epoch, holder, lease_until) VALUES (?, ?, 1, ?, ?)
       ON CONFLICT(account, scope) DO UPDATE SET
         epoch = CASE WHEN ae_authority_scopes.holder = excluded.holder AND ae_authority_scopes.epoch > 0 AND ae_authority_scopes.lease_until >= ?
                      THEN ae_authority_scopes.epoch ELSE ae_authority_scopes.epoch + 1 END,
         holder = excluded.holder,
         lease_until = excluded.lease_until
       WHERE ae_authority_scopes.epoch = 0
          OR ae_authority_scopes.holder = excluded.holder
          OR ae_authority_scopes.lease_until < ?`,
      [account, scope, holder, t.now + leaseSecs, t.now, t.now],
    );
    const after = await authority(account, scope);
    if (!after || after.holder !== holder || after.epoch === 0) return refused("authority_not_holder", `budget authority is held by ${after?.holder ?? ""}`, { holder: after?.holder ?? "" });
    if (after.epoch !== (before?.epoch ?? 0)) await log(account, t.now, "authority_acquired", "", 0, `holder ${holder} epoch ${after.epoch}`);
    return { ok: true, holder, epoch: after.epoch, lease_until: after.lease_until };
  }

  // ---- policy ---------------------------------------------------------------

  /** Recompute the three keys of every line and posted row of an account from its allocation instant. Safe to run again. */
  async function rekey(account: string, policy: BudgetPolicy) {
    const instants = await sql.all(`SELECT at_utc FROM ae_hold_lines WHERE account = ? UNION SELECT at_utc FROM ae_posted WHERE account = ?`, [account, account]);
    for (const r of instants) {
      const at = num(r.at_utc);
      const k = keysAt(policy, at);
      await sql.run(`UPDATE ae_hold_lines SET day_key = ?, week_key = ?, month_key = ? WHERE account = ? AND at_utc = ?`, [k.day_key, k.week_key, k.month_key, account, at]);
      await sql.run(`UPDATE ae_posted SET day_key = ?, week_key = ?, month_key = ? WHERE account = ? AND at_utc = ?`, [k.day_key, k.week_key, k.month_key, account, at]);
    }
    await sql.run(`UPDATE ae_budget_policy SET rekey_pending = 0 WHERE account = ? AND version = ?`, [account, policy.version]);
  }

  /**
   * The stored policy. While a calendar change is being applied
   * (rekey_pending) nothing is reserved; a reader that finds one unfinished
   * (a crash mid-way) finishes it first.
   */
  async function livePolicy(account: string): Promise<BudgetPolicy | null> {
    for (let i = 0; i < 3; i++) {
      const r = (await sql.all(`SELECT * FROM ae_budget_policy WHERE account = ?`, [account]))[0];
      if (!r) return null;
      const p = toPolicy(r);
      const { rekey_pending, ...policy } = p;
      if (!rekey_pending) return policy;
      await rekey(account, policy);
    }
    throw new Error("auto-earn budget: the calendar change did not settle, try again");
  }

  /** The would-be policy for an input, or why it is refused. Writes nothing. */
  async function planPolicy(account: string, input: BudgetPolicyInput, author: PolicyAuthor): Promise<{ ok: true; old: BudgetPolicy | null; next: BudgetPolicy; rekey: boolean } | Refused> {
    const bad = invalidPolicy(input);
    if (bad) return refused(bad.code, bad.message);
    if (author !== "operator" && author !== "optimizer") return refused("not_authorized", "not authorized: unknown policy author");
    const old = await livePolicy(account);
    const next: BudgetPolicy = {
      funding_account: account,
      version: (old?.version ?? 0) + 1,
      currency: "USD",
      timezone: input.timezone,
      week_starts: input.week_starts,
      daily: input.daily ?? null,
      weekly: input.weekly ?? null,
      monthly: input.monthly ?? null,
      max_locked_collateral: input.max_locked_collateral ?? old?.max_locked_collateral ?? 0,
      updated_by: author,
      updated_at: clock(),
    };
    if (author === "optimizer") {
      const no = (what: string) => refused("not_authorized", `not authorized: ${what}`);
      if (!old) return no("only the operator can create a budget policy");
      for (const period of PERIODS) {
        const o = old[period];
        const n = next[period];
        // No limit -> a limit is lowering. A limit -> no limit, or a bigger one, is raising.
        if (o !== null && (n === null || n > o)) return no(`raising the ${period} limit`);
      }
      if (next.max_locked_collateral > old.max_locked_collateral) return no("raising the collateral limit");
      if (next.timezone !== old.timezone || next.week_starts !== old.week_starts) return no("changing the calendar");
    }
    return { ok: true, old, next, rekey: !old || old.timezone !== next.timezone || old.week_starts !== next.week_starts };
  }

  /**
   * Replace an account's policy: version + 1 and a history row. The optimizer
   * may only keep or lower limits. A change never resets what was posted or
   * reserved; a calendar change re-buckets every line and posted row from its
   * allocation instant.
   */
  async function setPolicy(account: string, input: BudgetPolicyInput, author: PolicyAuthor): Promise<{ ok: true; version: number; policy: BudgetPolicy } | Refused> {
    await init();
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const plan = await planPolicy(account, input, author);
      if (!plan.ok) return plan;
      const now = await factNow(account);
      const n = { ...plan.next, updated_at: now };
      // Compare-and-set on the version: of two edits racing, one lands and the other re-plans against it.
      await sql.run(
        `INSERT INTO ae_budget_policy (account, version, currency, timezone, week_starts, daily, weekly, monthly, max_locked_collateral, updated_by, updated_at, rekey_pending)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(account) DO UPDATE SET
           version = excluded.version, currency = excluded.currency, timezone = excluded.timezone, week_starts = excluded.week_starts,
           daily = excluded.daily, weekly = excluded.weekly, monthly = excluded.monthly, max_locked_collateral = excluded.max_locked_collateral,
           updated_by = excluded.updated_by, updated_at = excluded.updated_at, rekey_pending = excluded.rekey_pending
         WHERE ae_budget_policy.version = excluded.version - 1`,
        [account, n.version, n.currency, n.timezone, n.week_starts, n.daily, n.weekly, n.monthly, n.max_locked_collateral, n.updated_by, n.updated_at, plan.rekey ? 1 : 0],
      );
      const row = (await sql.all(`SELECT * FROM ae_budget_policy WHERE account = ?`, [account]))[0];
      const got = row ? toPolicy(row) : null;
      const mine =
        got &&
        got.version === n.version &&
        got.timezone === n.timezone &&
        got.week_starts === n.week_starts &&
        got.daily === n.daily &&
        got.weekly === n.weekly &&
        got.monthly === n.monthly &&
        got.max_locked_collateral === n.max_locked_collateral &&
        got.updated_by === n.updated_by;
      if (!mine) continue;
      await sql.run(
        `INSERT OR IGNORE INTO ae_budget_policy_history (account, version, currency, timezone, week_starts, daily, weekly, monthly, max_locked_collateral, updated_by, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [account, n.version, n.currency, n.timezone, n.week_starts, n.daily, n.weekly, n.monthly, n.max_locked_collateral, n.updated_by, n.updated_at],
      );
      await log(account, now, "policy_set", "", 0, `daily ${n.daily} weekly ${n.weekly} monthly ${n.monthly} tz ${n.timezone} week ${n.week_starts} by ${author}`);
      if (plan.rekey) await rekey(account, n);
      return { ok: true, version: n.version, policy: n };
    }
    throw new Error("auto-earn budget: the policy is being changed by someone else, try again");
  }

  async function policyHistory(account: string, limit = 50): Promise<BudgetPolicy[]> {
    await init();
    const rows = await sql.all(`SELECT * FROM ae_budget_policy_history WHERE account = ? ORDER BY version DESC LIMIT ?`, [account, Math.max(1, Math.min(500, limit))]);
    return rows.map((r) => {
      const { rekey_pending: _unused, ...p } = toPolicy(r);
      return p;
    });
  }

  // ---- usage ----------------------------------------------------------------

  async function usage(account: string, period: Period, key: string): Promise<{ posted: number; reserved: number }> {
    const col = PERIOD_COL[period].key;
    const p = (await sql.all(`SELECT COALESCE(SUM(amount), 0) AS s FROM ae_posted WHERE account = ? AND ${col} = ?`, [account, key]))[0];
    const r = (
      await sql.all(
        `SELECT COALESCE(SUM(l.remaining), 0) AS s FROM ae_hold_lines l JOIN ae_holds h ON h.op_id = l.op_id
          WHERE l.account = ? AND l.${col} = ? AND h.state IN ${OPEN}`,
        [account, key],
      )
    )[0];
    return { posted: num(p?.s), reserved: num(r?.s) };
  }

  /** The same sums by instant instead of by key: for previewing a policy with another calendar. */
  async function usageBetween(account: string, start: number, end: number): Promise<{ posted: number; reserved: number }> {
    const p = (await sql.all(`SELECT COALESCE(SUM(amount), 0) AS s FROM ae_posted WHERE account = ? AND at_utc >= ? AND at_utc < ?`, [account, start, end]))[0];
    const r = (
      await sql.all(
        `SELECT COALESCE(SUM(l.remaining), 0) AS s FROM ae_hold_lines l JOIN ae_holds h ON h.op_id = l.op_id
          WHERE l.account = ? AND l.at_utc >= ? AND l.at_utc < ? AND h.state IN ${OPEN}`,
        [account, start, end],
      )
    )[0];
    return { posted: num(p?.s), reserved: num(r?.s) };
  }

  async function totals(account: string) {
    const r = (
      await sql.all(
        `SELECT COALESCE(SUM(l.remaining), 0) AS s FROM ae_hold_lines l JOIN ae_holds h ON h.op_id = l.op_id WHERE l.account = ? AND h.state IN ${OPEN}`,
        [account],
      )
    )[0];
    const h = (
      await sql.all(
        `SELECT COUNT(*) AS n, COALESCE(SUM(collateral), 0) AS c, COALESCE(SUM(CASE WHEN state = 'uncertain' THEN 1 ELSE 0 END), 0) AS u
           FROM ae_holds WHERE account = ? AND state IN ${OPEN}`,
        [account],
      )
    )[0];
    return { reserved_total: num(r?.s), locked: num(h?.c), open: num(h?.n), uncertain: num(h?.u) };
  }

  // ---- holds ----------------------------------------------------------------

  type HoldRow = Hold & { account: string; raw_state: string };
  async function holdRow(opId: string): Promise<HoldRow | null> {
    const r = (await sql.all(`SELECT * FROM ae_holds WHERE op_id = ?`, [opId]))[0];
    if (!r) return null;
    const lines = (await sql.all(`SELECT idx, at_utc, kind, reserved, remaining FROM ae_hold_lines WHERE op_id = ? ORDER BY idx`, [opId])).map((l) => ({
      idx: num(l.idx),
      at_utc: num(l.at_utc),
      kind: String(l.kind) as ChargeKind,
      reserved: num(l.reserved),
      remaining: num(l.remaining),
    }));
    return {
      account: String(r.account),
      raw_state: String(r.state),
      op_id: String(r.op_id),
      trade_id: String(r.trade_id),
      route: String(r.route),
      node: String(r.node),
      state: String(r.state) as HoldState,
      lines,
      collateral: num(r.collateral),
      posted: num(r.posted),
      released: num(r.released),
      policy_version: num(r.policy_version),
      fence_epoch: num(r.fence_epoch),
      created_at: num(r.created_at),
      updated_at: num(r.updated_at),
      request_total: num(r.request_total),
    };
  }
  const publicHold = (h: HoldRow): Hold => {
    const { account: _a, raw_state: _s, ...hold } = h;
    return hold;
  };

  /** A counted hold of this account, or why there is none to act on. */
  async function openHold(account: string, opId: string): Promise<{ ok: true; hold: HoldRow } | Refused> {
    const h = typeof opId === "string" ? await holdRow(opId) : null;
    if (!h || h.account !== account || h.raw_state === "pending") return refused("unknown_hold", `no hold for operation ${opId}`, { op_id: opId });
    if (h.raw_state === "closed") return refused("hold_closed", `hold ${opId} is already closed`, { op_id: opId });
    return { ok: true, hold: h };
  }

  /** Remove a hold that never became counted. Header first, so a twin request re-creating it keeps its lines. */
  async function dropPending(account: string, opId: string) {
    await sql.run(`DELETE FROM ae_holds WHERE op_id = ? AND account = ? AND state = 'pending'`, [opId, account]);
    await sql.run(`DELETE FROM ae_hold_lines WHERE op_id = ? AND NOT EXISTS (SELECT 1 FROM ae_holds WHERE op_id = ?)`, [opId, opId]);
  }

  // ---- reserve --------------------------------------------------------------

  type Planned = { at_utc: number; kind: ChargeKind; amount: number } & Keys;

  /**
   * The refusal the Rust ledger would give for this request against the
   * state as read right now, in its order of checks; or the plan to try.
   * This is advice, not the decision: the decision is the guarded UPDATE.
   */
  async function diagnose(account: string, req: ReserveRequest, fence: Fence, now: number): Promise<Refused | { ok: true; policy: BudgetPolicy; lines: Planned[]; total: number; journal?: undefined } | (Refused & { journal: number })> {
    const bad = fenceRefusal(await authority(account, scopeOf(fence.holder)), fence, now);
    if (bad) return bad;
    const policy = await livePolicy(account);
    if (!policy) return refused("budget_no_policy", "no valid budget policy (no budget policy): purchases are disabled", { reason: "no budget policy" });
    if (!validTimeZone(policy.timezone) || !isWeekday(policy.week_starts)) {
      const reason = `unknown time zone ${policy.timezone}`;
      return refused("budget_no_policy", `no valid budget policy (${reason}): purchases are disabled`, { reason });
    }
    // A collateral-only reservation spends nothing, so it needs no spend cap; the collateral limit below bounds it.
    if (policy.daily === null && policy.weekly === null && policy.monthly === null && requestTotal(req) > 0) {
      return refused("budget_no_caps", "no daily, weekly or monthly limit is set: purchases are disabled");
    }
    // Prepaid and fee amounts are owed at commitment; a metered or tail line dated in the past is owed now as well.
    const lines: Planned[] = req.lines
      .filter((l) => l.amount > 0)
      .map((l) => {
        const at = l.kind === "metered" || l.kind === "tail" ? Math.max(l.at_utc, now) : now;
        return { at_utc: at, kind: l.kind, amount: l.amount, ...keysAt(policy, at) };
      });
    const total = lines.reduce((s, l) => s + l.amount, 0);
    for (const period of PERIODS) {
      const cap = policy[period];
      if (cap === null) continue;
      const col = PERIOD_COL[period].key;
      const adds = new Map<string, number>();
      for (const l of lines) adds.set(l[col], (adds.get(l[col]) ?? 0) + l.amount);
      for (const key of [...adds.keys()].sort()) {
        const requested = adds.get(key)!;
        const u = await usage(account, period, key);
        if (u.posted + u.reserved + requested > cap) {
          return {
            ...refused(
              `budget_${period}_exhausted`,
              `${period} budget ${key}: cap ${formatUsd(cap)} - posted ${formatUsd(u.posted)} - reserved ${formatUsd(u.reserved)} leaves less than the ${formatUsd(requested)} asked`,
              { period, key, cap, posted: u.posted, reserved: u.reserved, requested },
            ),
            journal: requested,
          };
        }
      }
    }
    const t = await totals(account);
    if (req.collateral > 0 && t.locked + req.collateral > policy.max_locked_collateral) {
      return {
        ...refused(
          "collateral_cap_exhausted",
          `collateral cap ${formatUsd(policy.max_locked_collateral)}: ${formatUsd(t.locked)} locked, ${formatUsd(req.collateral)} more asked`,
          { cap: policy.max_locked_collateral, locked: t.locked, requested: req.collateral },
        ),
        journal: req.collateral,
      };
    }
    if (total > 0 || req.collateral > 0) {
      if (req.available_cash === null || req.available_cash === undefined) {
        return { ...refused("cash_unknown", "the funding account's balance is unknown: purchases are disabled"), journal: total };
      }
      const needed = t.reserved_total + t.locked + total + req.collateral;
      if (needed > req.available_cash) {
        return {
          ...refused("cash_short", `cash ${formatUsd(req.available_cash)} does not cover the ${formatUsd(needed)} held and asked`, { available: req.available_cash, needed }),
          journal: total,
        };
      }
    }
    return { ok: true, policy, lines, total };
  }

  /** NOT EXISTS (a bucket of this hold's own lines that would pass its cap), for one period. Four params: op, account x3. */
  const overCap = (period: Period) => {
    const col = PERIOD_COL[period].key;
    return `NOT EXISTS (
        SELECT 1
          FROM (SELECT ${col} AS k, SUM(remaining) AS asked FROM ae_hold_lines WHERE op_id = ? GROUP BY ${col}) mine
          JOIN ae_budget_policy p ON p.account = ?
         WHERE p.${period} IS NOT NULL
           AND (SELECT COALESCE(SUM(amount), 0) FROM ae_posted WHERE account = ? AND ${col} = mine.k)
             + (SELECT COALESCE(SUM(l.remaining), 0) FROM ae_hold_lines l JOIN ae_holds h ON h.op_id = l.op_id
                 WHERE l.account = ? AND l.${col} = mine.k AND h.state IN ${OPEN})
             + mine.asked > p.${period})`;
  };
  const RESERVED_TOTAL = `(SELECT COALESCE(SUM(l.remaining), 0) FROM ae_hold_lines l JOIN ae_holds h ON h.op_id = l.op_id WHERE l.account = ? AND h.state IN ${OPEN})`;
  const LOCKED = `(SELECT COALESCE(SUM(o.collateral), 0) FROM ae_holds o WHERE o.account = ? AND o.state IN ${OPEN})`;
  /** The commit point (see the header): pending -> reserved only if everything still fits, in one statement. */
  const COMMIT = `UPDATE ae_holds SET state = 'reserved', updated_at = ?
     WHERE op_id = ? AND account = ? AND state = 'pending'
       AND (SELECT COUNT(*) FROM ae_hold_lines WHERE op_id = ?) = ?
       AND EXISTS (SELECT 1 FROM ae_authority_scopes a WHERE a.account = ? AND a.scope = ? AND a.epoch = ? AND a.holder = ? AND a.lease_until >= ?)
       AND EXISTS (SELECT 1 FROM ae_budget_policy p WHERE p.account = ? AND p.version = ? AND p.rekey_pending = 0
                      AND (p.daily IS NOT NULL OR p.weekly IS NOT NULL OR p.monthly IS NOT NULL OR ae_holds.request_total = 0))
       AND ${overCap("daily")}
       AND ${overCap("weekly")}
       AND ${overCap("monthly")}
       AND (ae_holds.collateral = 0
            OR ${LOCKED} + ae_holds.collateral <= (SELECT p.max_locked_collateral FROM ae_budget_policy p WHERE p.account = ?))
       AND ((? = 0 AND ae_holds.collateral = 0)
            OR ${RESERVED_TOTAL} + ${LOCKED} + ? + ae_holds.collateral <= ?)`;

  /**
   * Hold the worst-case cost of one binding action. All or nothing: if any
   * line does not fit any bucket it touches, nothing is held. A repeat of the
   * same op_id with the same content returns the hold it already has.
   */
  async function reserve(account: string, req: ReserveRequest, fence: Fence): Promise<{ ok: true; hold: Hold; replay: boolean } | Refused> {
    await init();
    const bad = invalidReserve(req);
    if (bad) return refused("invalid_request", bad);
    if (!validFence(fence)) return refused("invalid_request", "fence: {holder, epoch}");
    if (!req.op_id.trim()) return refused("op_id_empty", "a reservation needs an operation id");
    const t = await trustedNow(account);
    if (!t.ok) return t;
    const now = t.now;
    const reused = () => refused("op_id_reused", `operation id ${req.op_id} was already used for a different order`, { op_id: req.op_id });
    const same = (h: HoldRow) => h.account === account && h.trade_id === req.trade_id && h.request_total === requestTotal(req) && h.collateral === req.collateral;

    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const existing = await holdRow(req.op_id);
      if (existing && existing.account !== account) return reused();
      if (existing && existing.raw_state !== "pending") return same(existing) ? { ok: true, hold: publicHold(existing), replay: true } : reused();
      // A pending hold that is not from this moment is the leftover of a crashed attempt: it was never counted.
      if (existing && (existing.created_at < now - 60 || !same(existing))) await dropPending(account, req.op_id);

      const plan = await diagnose(account, req, fence, now);
      if (!plan.ok) {
        const { journal, ...out } = plan as Refused & { journal?: number };
        if (journal !== undefined) await log(account, now, "refused", req.op_id, journal, out.refusal.code);
        return out;
      }

      await sql.run(
        `INSERT OR IGNORE INTO ae_holds (op_id, account, trade_id, route, node, state, collateral, posted, released, request_total, policy_version, fence_epoch, created_at, updated_at)
         VALUES (?,?,?,?,?,'pending',?,0,0,?,?,?,?,?)`,
        [req.op_id, account, req.trade_id, req.route, req.node, req.collateral, requestTotal(req), plan.policy.version, fence.epoch, now, now],
      );
      if (plan.lines.length) {
        await sql.run(
          `INSERT OR IGNORE INTO ae_hold_lines (op_id, idx, account, at_utc, kind, reserved, remaining, day_key, week_key, month_key)
           SELECT ?, j.key, ?, json_extract(j.value, '$.at_utc'), json_extract(j.value, '$.kind'), json_extract(j.value, '$.amount'), json_extract(j.value, '$.amount'),
                  json_extract(j.value, '$.day_key'), json_extract(j.value, '$.week_key'), json_extract(j.value, '$.month_key')
             FROM json_each(?) j
            WHERE NOT EXISTS (SELECT 1 FROM ae_hold_lines WHERE op_id = ?)
              AND EXISTS (SELECT 1 FROM ae_holds WHERE op_id = ? AND account = ? AND state = 'pending')`,
          [req.op_id, account, JSON.stringify(plan.lines), req.op_id, req.op_id, account],
        );
      }
      await sql.run(COMMIT, [
        now,
        req.op_id,
        account,
        req.op_id,
        plan.lines.length,
        account,
        scopeOf(fence.holder),
        fence.epoch,
        fence.holder,
        now,
        account,
        plan.policy.version,
        ...PERIODS.flatMap(() => [req.op_id, account, account, account]),
        account,
        account,
        plan.total,
        account,
        account,
        plan.total,
        req.available_cash ?? 0,
      ]);

      const after = await holdRow(req.op_id);
      if (after && after.raw_state !== "pending" && same(after)) {
        // Logged once, whichever of two identical requests gets here first.
        await sql.run(
          `INSERT INTO ae_budget_journal (account, at, kind, op_id, amount, detail)
           SELECT ?,?,'reserved',?,?,? WHERE NOT EXISTS (SELECT 1 FROM ae_budget_journal WHERE account = ? AND kind = 'reserved' AND op_id = ?)`,
          [account, now, req.op_id, plan.total, `route ${req.route} node ${req.node} trade ${req.trade_id}`.slice(0, 500), account, req.op_id],
        );
        return { ok: true, hold: publicHold(after), replay: false };
      }
      // It did not fit after all (another order took the room, the lease or policy changed): go round and say why.
      await dropPending(account, req.op_id);
    }
    throw new Error("auto-earn budget: reservation contended, try again");
  }

  // ---- state changes --------------------------------------------------------

  async function mark(account: string, opId: string, state: "uncertain" | "confirmed", detail: string): Promise<{ ok: true } | Refused> {
    await init();
    const now = await factNow(account);
    const h = await openHold(account, opId);
    if (!h.ok) return h;
    await sql.run(`UPDATE ae_holds SET state = ?, updated_at = ? WHERE op_id = ? AND account = ? AND state IN ${OPEN}`, [state, now, opId, account]);
    await log(account, now, state, opId, 0, detail);
    return { ok: true };
  }

  /** Free what is left of a counted hold and close it. Returns what was released; safe to run again. */
  async function close(account: string, opId: string, now: number, fence?: Fence): Promise<number | null> {
    await sql.run(
      `UPDATE ae_holds SET state = 'closed', collateral = 0, updated_at = ?,
              released = MAX(0, (SELECT COALESCE(SUM(reserved), 0) FROM ae_hold_lines WHERE op_id = ae_holds.op_id)
                              - (SELECT COALESCE(SUM(amount), 0) FROM ae_posted WHERE account = ae_holds.account AND op_id = ae_holds.op_id AND line_idx IS NOT NULL))
        WHERE op_id = ? AND account = ? AND state IN ${OPEN}
          ${fence ? `AND EXISTS (SELECT 1 FROM ae_authority_scopes a WHERE a.account = ae_holds.account AND a.scope = ? AND a.epoch = ? AND a.holder = ? AND a.lease_until >= ?)` : ""}`,
      fence ? [now, opId, account, scopeOf(fence.holder), fence.epoch, fence.holder, now] : [now, opId, account],
    );
    const h = await holdRow(opId);
    if (!h || h.raw_state !== "closed") return null;
    // A closed hold's lines count for nothing already; zero them so the rows say so.
    await sql.run(`UPDATE ae_hold_lines SET remaining = 0 WHERE op_id = ? AND EXISTS (SELECT 1 FROM ae_holds WHERE op_id = ? AND state = 'closed')`, [opId, opId]);
    return h.released;
  }

  /**
   * Move `amount` of a hold into posted spend, in the buckets the hold's
   * lines were allocated to. A repeated charge_id posts nothing. A charge
   * larger than what is held is still posted (it is real spend); the excess
   * lands at the hold's last allocation instant. With `finality` the rest of
   * the hold is released and the hold closed.
   */
  async function post(
    account: string,
    opId: string,
    chargeId: string,
    amount: number,
    finality?: ReleaseEvidence | null,
  ): Promise<{ ok: true; released: number; duplicate: boolean } | Refused> {
    await init();
    if (typeof chargeId !== "string" || !chargeId.trim() || chargeId.length > 200) return refused("invalid_request", "charge_id: a non-empty string (at most 200 chars)");
    if (!isMicros(amount)) return refused("invalid_request", "amount: a whole number of micro-USD, 0 or more");
    if (finality !== null && finality !== undefined && !RELEASE_EVIDENCE.includes(finality)) return refused("invalid_request", `finality: ${RELEASE_EVIDENCE.join(", ")}`);
    const now = await factNow(account);
    let overrun = 0;
    for (let attempt = 0; ; attempt++) {
      if (attempt >= ATTEMPTS) throw new Error("auto-earn budget: charge contended, try again");
      if ((await sql.all(`SELECT 1 AS x FROM ae_posted WHERE account = ? AND id = ?`, [account, chargeId]))[0]) return { ok: true, released: 0, duplicate: true };
      const got = await openHold(account, opId);
      if (!got.ok) return got;
      const policy = await livePolicy(account);
      const rows = await sql.all(`SELECT line_idx, amount FROM ae_posted WHERE account = ? AND op_id = ?`, [account, opId]);
      const consumed = new Map<number, number>();
      for (const r of rows) if (r.line_idx !== null && r.line_idx !== undefined) consumed.set(num(r.line_idx), (consumed.get(num(r.line_idx)) ?? 0) + num(r.amount));
      // What each line still holds is its reservation less the posted rows that consumed it: the posted rows are the truth.
      let left = amount;
      const entries: { line_idx: number | null; at_utc: number; amount: number }[] = [];
      for (const l of got.hold.lines) {
        if (left === 0) break;
        const take = Math.min(left, Math.max(0, l.reserved - (consumed.get(l.idx) ?? 0)));
        if (take > 0) {
          entries.push({ line_idx: l.idx, at_utc: l.at_utc, amount: take });
          left -= take;
        }
      }
      overrun = left;
      if (overrun > 0) entries.push({ line_idx: null, at_utc: got.hold.lines.at(-1)?.at_utc ?? now, amount: overrun });
      if (entries.length === 0) break;
      const payload = entries.map((e, i) => ({ ...e, id: i === 0 ? chargeId : `${chargeId}#${i}`, ...keysAt(policy, e.at_utc) }));
      // One statement, compare-and-set: it lands only if this charge is new, the hold is still counted,
      // no other charge was posted on the hold since the read above, and the calendar is the one the keys came from.
      await sql.run(
        `INSERT OR IGNORE INTO ae_posted (account, id, op_id, line_idx, at_utc, amount, day_key, week_key, month_key, recorded_at, note)
         SELECT ?, json_extract(j.value, '$.id'), ?, json_extract(j.value, '$.line_idx'), json_extract(j.value, '$.at_utc'), json_extract(j.value, '$.amount'),
                json_extract(j.value, '$.day_key'), json_extract(j.value, '$.week_key'), json_extract(j.value, '$.month_key'), ?, ''
           FROM json_each(?) j
          WHERE NOT EXISTS (SELECT 1 FROM ae_posted WHERE account = ? AND id = ?)
            AND (SELECT COUNT(*) FROM ae_posted WHERE account = ? AND op_id = ?) = ?
            AND EXISTS (SELECT 1 FROM ae_holds WHERE op_id = ? AND account = ? AND state IN ${OPEN})
            AND COALESCE((SELECT version FROM ae_budget_policy WHERE account = ? AND rekey_pending = 0), 0) = ?`,
        [account, opId, now, JSON.stringify(payload), account, chargeId, account, opId, rows.length, opId, account, account, policy?.version ?? 0],
      );
      const landed = (await sql.all(`SELECT recorded_at FROM ae_posted WHERE account = ? AND id = ?`, [account, chargeId]))[0];
      if (landed) break;
    }
    // Bring the cached columns in line with the posted rows. Both statements set absolute values.
    await sql.run(
      `UPDATE ae_hold_lines SET remaining = MAX(0, reserved - (SELECT COALESCE(SUM(p.amount), 0) FROM ae_posted p
                                                              WHERE p.account = ae_hold_lines.account AND p.op_id = ae_hold_lines.op_id AND p.line_idx = ae_hold_lines.idx))
        WHERE op_id = ? AND EXISTS (SELECT 1 FROM ae_holds h WHERE h.op_id = ae_hold_lines.op_id AND h.state IN ${OPEN})`,
      [opId],
    );
    await sql.run(
      `UPDATE ae_holds SET posted = (SELECT COALESCE(SUM(amount), 0) FROM ae_posted WHERE account = ae_holds.account AND op_id = ae_holds.op_id),
              state = CASE WHEN state = 'reserved' OR state = 'uncertain' THEN 'confirmed' ELSE state END, updated_at = ?
        WHERE op_id = ? AND account = ? AND state IN ${OPEN}`,
      [now, opId, account],
    );
    await log(account, now, "posted", opId, amount, `charge ${chargeId}`);
    if (overrun > 0) await log(account, now, "overrun", opId, overrun, `charge ${chargeId} exceeded its hold`);
    let released = 0;
    if (finality) {
      released = (await close(account, opId, now)) ?? 0;
      await log(account, now, "released", opId, released, finality);
    }
    return { ok: true, released, duplicate: false };
  }

  /** Record spend that has no hold: a charge found by reconciliation, or history carried in. A repeated charge_id records nothing. */
  async function postUnreserved(account: string, chargeId: string, amount: number, atUtc: number, note = ""): Promise<{ ok: true; recorded: boolean } | Refused> {
    await init();
    if (typeof chargeId !== "string" || !chargeId.trim() || chargeId.length > 200) return refused("invalid_request", "charge_id: a non-empty string (at most 200 chars)");
    if (!isMicros(amount)) return refused("invalid_request", "amount: a whole number of micro-USD, 0 or more");
    if (!Number.isSafeInteger(atUtc) || atUtc < 0) return refused("invalid_request", "at_utc: unix seconds");
    const now = await factNow(account);
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if ((await sql.all(`SELECT 1 AS x FROM ae_posted WHERE account = ? AND id = ?`, [account, chargeId]))[0]) return { ok: true, recorded: false };
      const policy = await livePolicy(account);
      const k = keysAt(policy, atUtc);
      await sql.run(
        `INSERT OR IGNORE INTO ae_posted (account, id, op_id, line_idx, at_utc, amount, day_key, week_key, month_key, recorded_at, note)
         SELECT ?,?,NULL,NULL,?,?,?,?,?,?,?
          WHERE COALESCE((SELECT version FROM ae_budget_policy WHERE account = ? AND rekey_pending = 0), 0) = ?`,
        [account, chargeId, atUtc, amount, k.day_key, k.week_key, k.month_key, now, String(note).slice(0, 500), account, policy?.version ?? 0],
      );
      if ((await sql.all(`SELECT 1 AS x FROM ae_posted WHERE account = ? AND id = ?`, [account, chargeId]))[0]) {
        await log(account, now, "posted_unreserved", "", amount, `charge ${chargeId}: ${note}`);
        return { ok: true, recorded: true };
      }
    }
    throw new Error("auto-earn budget: charge contended, try again");
  }

  /** Free what is left of a hold. Only with evidence, and only by the current authority: a superseded daemon cannot hand budget back. */
  async function release(account: string, opId: string, evidence: ReleaseEvidence, fence: Fence): Promise<{ ok: true; released: number } | Refused> {
    await init();
    if (!RELEASE_EVIDENCE.includes(evidence)) return refused("invalid_request", `evidence: ${RELEASE_EVIDENCE.join(", ")}`);
    if (!validFence(fence)) return refused("invalid_request", "fence: {holder, epoch}");
    const now = await factNow(account);
    for (let attempt = 0; attempt < 2; attempt++) {
      const bad = fenceRefusal(await authority(account, scopeOf(fence.holder)), fence, now);
      if (bad) return bad;
      const h = await openHold(account, opId);
      if (!h.ok) return h;
      const released = await close(account, opId, now, fence);
      if (released !== null) {
        await log(account, now, "released", opId, released, evidence);
        return { ok: true, released };
      }
    }
    throw new Error("auto-earn budget: release contended, try again");
  }

  // ---- reporting ------------------------------------------------------------

  /** `preview`: compute against this policy instead of the stored one (a dry run); sums are then taken by instant. */
  async function status(account: string, opts: { preview?: BudgetPolicy } = {}): Promise<BudgetStatus> {
    await init();
    const high = await highWater(account);
    const now = Math.max(clock(), high);
    const authorities = (await sql.all(`SELECT scope, epoch, holder, lease_until FROM ae_authority_scopes WHERE account = ? ORDER BY scope`, [account])).map((r) => ({
      scope: String(r.scope),
      epoch: num(r.epoch),
      holder: String(r.holder),
      lease_until: num(r.lease_until),
    }));
    const policy = opts.preview ?? (await livePolicy(account));
    const periods: PeriodStatus[] = [];
    let remainingAuthority: number | null = null;
    let enabled = false;
    let reason: string | null = null;
    if (!policy) reason = "no budget policy";
    else if (!validTimeZone(policy.timezone) || !isWeekday(policy.week_starts)) reason = `unknown time zone ${policy.timezone}`;
    else {
      enabled = policy.daily !== null || policy.weekly !== null || policy.monthly !== null;
      if (!enabled) reason = "no daily, weekly or monthly limit is set";
      const b = bucketsAt(policy.timezone, policy.week_starts, now);
      for (const period of PERIODS) {
        const bucket = b[period];
        const u = opts.preview ? await usageBetween(account, bucket.start_utc, bucket.end_utc) : await usage(account, period, bucket.key);
        const cap = policy[period];
        const remaining = cap === null ? null : Math.max(0, cap - u.posted - u.reserved);
        if (remaining !== null) remainingAuthority = remainingAuthority === null ? remaining : Math.min(remainingAuthority, remaining);
        periods.push({ period, key: bucket.key, cap, posted: u.posted, reserved: u.reserved, remaining, next_reset_utc: bucket.end_utc });
      }
    }
    const t = await totals(account);
    return {
      funding_account: account,
      policy_version: policy?.version ?? 0,
      purchases_enabled: enabled,
      disabled_reason: enabled ? null : reason,
      periods,
      remaining_authority: enabled ? remainingAuthority : null,
      open_holds: t.open,
      uncertain_holds: t.uncertain,
      reserved_total: t.reserved_total,
      locked_collateral: t.locked,
      worst_case_liability: t.reserved_total,
      authorities,
      clock_high_water: high,
    };
  }

  return {
    acquire,
    reserve,
    markUncertain: (account: string, opId: string) => mark(account, opId, "uncertain", "no confirmed answer; hold kept"),
    markConfirmed: (account: string, opId: string) => mark(account, opId, "confirmed", ""),
    post,
    postUnreserved,
    release,
    setPolicy,
    status,
    /** The stored policy, or null. */
    async policy(account: string): Promise<BudgetPolicy | null> {
      await init();
      return livePolicy(account);
    },
    policyHistory,
    /** What a policy change would do, without writing it: the would-be policy and the status under it. */
    async preview(account: string, input: BudgetPolicyInput, author: PolicyAuthor): Promise<{ ok: true; policy: BudgetPolicy; status: BudgetStatus } | Refused> {
      await init();
      const plan = await planPolicy(account, input, author);
      if (!plan.ok) return plan;
      return { ok: true, policy: plan.next, status: await status(account, { preview: plan.next }) };
    },
    /** One hold of this account (any counted state, or closed), or null. */
    async hold(account: string, opId: string): Promise<Hold | null> {
      await init();
      const h = await holdRow(opId);
      return h && h.account === account && h.raw_state !== "pending" ? publicHold(h) : null;
    },
    /** The account's active commitments, newest first. */
    async openHolds(account: string, limit = 100): Promise<Hold[]> {
      await init();
      const ids = await sql.all(`SELECT op_id FROM ae_holds WHERE account = ? AND state IN ${OPEN} ORDER BY created_at DESC, op_id LIMIT ?`, [account, Math.max(1, Math.min(500, limit))]);
      const out: Hold[] = [];
      for (const r of ids) {
        const h = await holdRow(String(r.op_id));
        if (h) out.push(publicHold(h));
      }
      return out;
    },
    async journal(account: string, limit = 100) {
      await init();
      return sql.all(`SELECT seq, at, kind, op_id, amount, detail FROM ae_budget_journal WHERE account = ? ORDER BY seq DESC LIMIT ?`, [account, Math.max(1, Math.min(1000, limit))]);
    },
    /** Posted spend rows, newest first (for audits and tests). */
    async posted(account: string, limit = 500) {
      await init();
      return sql.all(`SELECT id, op_id, line_idx, at_utc, amount, day_key, week_key, month_key, recorded_at, note FROM ae_posted WHERE account = ? ORDER BY recorded_at DESC, id LIMIT ?`, [
        account,
        Math.max(1, Math.min(5000, limit)),
      ]);
    },
  };
}

export type BudgetAuthority = ReturnType<typeof createBudgetAuthority>;
