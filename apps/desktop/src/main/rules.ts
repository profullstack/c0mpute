// Sharing rules for this machine: when the node may take new work.
//
// Three rules, each off by default: a weekly schedule, "only while I am away"
// (the machine has had no keyboard or mouse input for N minutes), and "not on
// battery". `decide` is pure; `RulesRunner` applies its answer by holding the
// node (pause, or stop when it is not linked to an account) and releasing it
// again. The runner only ever releases a hold it placed itself, so a pause the
// operator set by hand is left alone.

export interface Rules {
  schedule: { enabled: boolean; days: number[]; from: string; to: string };
  idleOnly: { enabled: boolean; minutes: number };
  notOnBattery: boolean;
}

export const DEFAULT_RULES: Rules = {
  // days: 0 = Sunday ... 6 = Saturday, the day the window STARTS on.
  schedule: { enabled: false, days: [0, 1, 2, 3, 4, 5, 6], from: "22:00", to: "07:00" },
  idleOnly: { enabled: false, minutes: 10 },
  notOnBattery: false,
};

export interface RulesContext {
  now: Date;
  /** Seconds since the last keyboard or mouse input. */
  idleSeconds: number;
  onBattery: boolean;
}

export interface Decision {
  share: boolean;
  /** Why the node is held; empty when it may share. */
  reason: string;
}

/** Minutes after midnight for "HH:MM", or null. */
export function parseClock(s: string): number | null {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(s ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Rules as saved or typed in, kept to valid values. */
export function cleanRules(raw: unknown): Rules {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const sch = (r.schedule ?? {}) as Record<string, unknown>;
  const idle = (r.idleOnly ?? {}) as Record<string, unknown>;
  const days = Array.isArray(sch.days) ? [...new Set(sch.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : DEFAULT_RULES.schedule.days;
  const clock = (v: unknown, d: string) => (typeof v === "string" && parseClock(v) !== null ? v.trim().padStart(5, "0") : d);
  const minutes = Number(idle.minutes);
  return {
    schedule: { enabled: sch.enabled === true, days, from: clock(sch.from, DEFAULT_RULES.schedule.from), to: clock(sch.to, DEFAULT_RULES.schedule.to) },
    idleOnly: { enabled: idle.enabled === true, minutes: Number.isFinite(minutes) ? Math.min(240, Math.max(1, Math.round(minutes))) : DEFAULT_RULES.idleOnly.minutes },
    notOnBattery: r.notOnBattery === true,
  };
}

/**
 * Whether `now` falls in the weekly window. A window whose end is not after
 * its start runs past midnight and belongs to the day it started on, so
 * Friday 22:00-07:00 covers Saturday morning. from == to means the whole day.
 */
export function inSchedule(s: Rules["schedule"], now: Date): boolean {
  const from = parseClock(s.from);
  const to = parseClock(s.to);
  if (from === null || to === null || s.days.length === 0) return false;
  const day = now.getDay();
  const yesterday = (day + 6) % 7;
  const t = now.getHours() * 60 + now.getMinutes();
  if (from === to) return s.days.includes(day);
  if (from < to) return s.days.includes(day) && t >= from && t < to;
  return (s.days.includes(day) && t >= from) || (s.days.includes(yesterday) && t < to);
}

export function decide(rules: Rules, ctx: RulesContext): Decision {
  if (rules.notOnBattery && ctx.onBattery) return { share: false, reason: "on battery" };
  if (rules.schedule.enabled && !inSchedule(rules.schedule, ctx.now)) return { share: false, reason: `outside ${rules.schedule.from}-${rules.schedule.to}` };
  if (rules.idleOnly.enabled && ctx.idleSeconds < rules.idleOnly.minutes * 60) return { share: false, reason: "you are using this machine" };
  return { share: true, reason: "" };
}

export const anyRule = (r: Rules) => r.schedule.enabled || r.idleOnly.enabled || r.notOnBattery;

export interface RulesState {
  /** True while the node is held by a rule (and only then). */
  held: boolean;
  reason: string;
  /** How the hold was placed, so the release undoes the same thing. */
  how: "pause" | "stop" | null;
  error: string | null;
}

export interface RulesDeps {
  rules(): Rules;
  context(): RulesContext;
  /** Is the local worker running at all? Rules never start a node the operator stopped. */
  running(): Promise<boolean>;
  /** Hold the node; says how it did it. */
  hold(): Promise<"pause" | "stop">;
  release(how: "pause" | "stop"): Promise<void>;
  onChange?(s: RulesState): void;
}

/** Applies `decide` on every tick. One tick at a time; errors are kept in the state, never thrown. */
export class RulesRunner {
  state: RulesState = { held: false, reason: "", how: null, error: null };
  private busy = false;
  constructor(
    private deps: RulesDeps,
    initial?: Partial<RulesState>,
  ) {
    if (initial?.held && initial.how) this.state = { held: true, reason: initial.reason ?? "", how: initial.how, error: null };
  }

  async tick(): Promise<RulesState> {
    if (this.busy) return this.state;
    this.busy = true;
    const before = JSON.stringify(this.state);
    try {
      const rules = this.deps.rules();
      const d = anyRule(rules) ? decide(rules, this.deps.context()) : { share: true, reason: "" };
      if (!d.share && !this.state.held) {
        // Nothing to hold when the operator has the node stopped.
        if (await this.deps.running()) {
          const how = await this.deps.hold();
          this.state = { held: true, reason: d.reason, how, error: null };
        }
      } else if (!d.share && this.state.held) {
        this.state = { ...this.state, reason: d.reason, error: null };
      } else if (d.share && this.state.held) {
        await this.deps.release(this.state.how ?? "pause");
        this.state = { held: false, reason: "", how: null, error: null };
      } else if (this.state.error) {
        this.state = { ...this.state, error: null };
      }
    } catch (e) {
      this.state = { ...this.state, error: e instanceof Error ? e.message : String(e) };
    } finally {
      this.busy = false;
    }
    if (JSON.stringify(this.state) !== before) this.deps.onChange?.(this.state);
    return this.state;
  }
}
