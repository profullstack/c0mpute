// Operator approvals for Auto Earn routes, and the three direction switches.
//
// A route is directed: "vast->c0mpute" rents capacity from Vast and serves it
// on c0mpute (import); "c0mpute->vast" sells idle c0mpute capacity on Vast
// (export); "vast->akash" is neither end ours (cross_market). Approving one
// direction never approves the other. Everything is off until the operator
// turns it on, and the mode is "shadow" (decide and log, buy and sell
// nothing) until a route has qualification evidence from a canary.

import type { Row, Sql } from "../chat/store";

export const VENUES = ["c0mpute", "livepeer", "vast", "akash", "golem", "render", "storj", "salad"] as const;
export type Venue = (typeof VENUES)[number];
export type Direction = "import" | "export" | "cross_market";
export const DIRECTIONS: readonly Direction[] = ["import", "export", "cross_market"];
export type Mode = "shadow" | "live";
export type ParsedRoute = { route: string; src: Venue; dst: Venue; direction: Direction };

export const LIVE_BLOCKED_REASON = "no route has canary qualification evidence";
const MAX_SCOPE_BYTES = 4096;

export const AUTO_EARN_ROUTES_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ae_route_approvals (
     account     TEXT NOT NULL,
     route       TEXT NOT NULL,
     direction   TEXT NOT NULL,
     approved    INTEGER NOT NULL DEFAULT 0,
     scope_json  TEXT NOT NULL DEFAULT '{}',
     approved_by TEXT NOT NULL DEFAULT '',
     updated_at  INTEGER NOT NULL,
     PRIMARY KEY (account, route)
   )`,
  `CREATE TABLE IF NOT EXISTS ae_direction_switches (
     account             TEXT PRIMARY KEY,
     enable_import       INTEGER NOT NULL DEFAULT 0,
     enable_export       INTEGER NOT NULL DEFAULT 0,
     enable_cross_market INTEGER NOT NULL DEFAULT 0,
     mode                TEXT NOT NULL DEFAULT 'shadow',
     updated_at          INTEGER NOT NULL
   )`,
  // Written only after a separately authorized canary run proved the route
  // end to end. There is no HTTP endpoint that writes it.
  `CREATE TABLE IF NOT EXISTS ae_route_qualification (
     account       TEXT NOT NULL,
     route         TEXT NOT NULL,
     evidence_json TEXT NOT NULL,
     qualified_at  INTEGER NOT NULL,
     PRIMARY KEY (account, route)
   )`,
];

const isVenue = (v: string): v is Venue => (VENUES as readonly string[]).includes(v);

/** "a->b" with two known venues, not the same one. Null otherwise. */
export function parseRoute(raw: unknown): ParsedRoute | null {
  if (typeof raw !== "string" || raw.length > 64) return null;
  const m = /^([a-z0-9]+)->([a-z0-9]+)$/.exec(raw);
  if (!m) return null;
  const [, src, dst] = m;
  if (!isVenue(src) || !isVenue(dst) || src === dst) return null;
  const direction: Direction = dst === "c0mpute" ? "import" : src === "c0mpute" ? "export" : "cross_market";
  return { route: `${src}->${dst}`, src, dst, direction };
}

export const reverseRoute = (r: ParsedRoute): string => `${r.dst}->${r.src}`;

export type Approval = { route: string; direction: Direction; approved: boolean; scope: Record<string, unknown>; approved_by: string; updated_at: number; qualified_at: number | null };
export type Switches = { enable_import: boolean; enable_export: boolean; enable_cross_market: boolean };
export type RoutesDoc = {
  switches: Switches;
  /** What the operator asked for. */
  mode: Mode;
  /** What is in force: "live" only when asked for AND a route is qualified. */
  effective_mode: Mode;
  /** Why live trading cannot start, or null once a route is qualified. */
  live_blocked_reason: string | null;
  approvals: Approval[];
  qualified_routes: string[];
};

export class RouteError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

function parseJson(v: unknown): Record<string, unknown> {
  try {
    const o = JSON.parse(String(v ?? "{}"));
    return o && typeof o === "object" && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
}

export function createRouteStore(deps: { sql: Sql; now?: () => number }) {
  const { sql } = deps;
  const clock = deps.now ?? (() => Math.floor(Date.now() / 1000));
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of AUTO_EARN_ROUTES_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  async function get(account: string): Promise<RoutesDoc> {
    await init();
    const s: Row | undefined = (await sql.all(`SELECT * FROM ae_direction_switches WHERE account = ?`, [account]))[0];
    const quals = await sql.all(`SELECT route, qualified_at FROM ae_route_qualification WHERE account = ? ORDER BY route`, [account]);
    const qualifiedAt = new Map(quals.map((q) => [String(q.route), Number(q.qualified_at)]));
    const rows = await sql.all(`SELECT * FROM ae_route_approvals WHERE account = ? ORDER BY route`, [account]);
    const mode: Mode = s?.mode === "live" ? "live" : "shadow";
    const qualified = qualifiedAt.size > 0;
    return {
      switches: { enable_import: Number(s?.enable_import) === 1, enable_export: Number(s?.enable_export) === 1, enable_cross_market: Number(s?.enable_cross_market) === 1 },
      mode,
      effective_mode: mode === "live" && qualified ? "live" : "shadow",
      live_blocked_reason: qualified ? null : LIVE_BLOCKED_REASON,
      approvals: rows.map((r) => ({
        route: String(r.route),
        direction: String(r.direction) as Direction,
        approved: Number(r.approved) === 1,
        scope: parseJson(r.scope_json),
        approved_by: String(r.approved_by ?? ""),
        updated_at: Number(r.updated_at),
        qualified_at: qualifiedAt.get(String(r.route)) ?? null,
      })),
      qualified_routes: [...qualifiedAt.keys()],
    };
  }

  return {
    get,

    /** Approve or revoke ONE directed route. The reverse route is a separate row and is not touched. */
    async setApproval(account: string, input: { route: unknown; approved: unknown; scope?: unknown }, by: string): Promise<Approval> {
      await init();
      const r = parseRoute(input.route);
      if (!r) throw new RouteError("bad_route", `route: "<from>-><to>" with two different venues out of ${VENUES.join(", ")}`);
      if (typeof input.approved !== "boolean") throw new RouteError("bad_request", "approved: true or false");
      let scope = "{}";
      if (input.scope !== undefined && input.scope !== null) {
        if (typeof input.scope !== "object" || Array.isArray(input.scope)) throw new RouteError("bad_request", "scope: a JSON object");
        scope = JSON.stringify(input.scope);
        if (scope.length > MAX_SCOPE_BYTES) throw new RouteError("bad_request", `scope: at most ${MAX_SCOPE_BYTES} bytes of JSON`);
      }
      await sql.run(
        `INSERT INTO ae_route_approvals (account, route, direction, approved, scope_json, approved_by, updated_at) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(account, route) DO UPDATE SET direction = excluded.direction, approved = excluded.approved, scope_json = excluded.scope_json,
                                                   approved_by = excluded.approved_by, updated_at = excluded.updated_at`,
        [account, r.route, r.direction, input.approved ? 1 : 0, scope, by.slice(0, 128), clock()],
      );
      return (await get(account)).approvals.find((a) => a.route === r.route)!;
    },

    /** Turn directions on or off and set the mode. Fields left out keep their value. */
    async setSwitches(account: string, input: { enable_import?: unknown; enable_export?: unknown; enable_cross_market?: unknown; mode?: unknown }): Promise<RoutesDoc> {
      await init();
      for (const k of ["enable_import", "enable_export", "enable_cross_market"] as const) {
        if (input[k] !== undefined && typeof input[k] !== "boolean") throw new RouteError("bad_request", `${k}: true or false`);
      }
      if (input.mode !== undefined && input.mode !== "shadow" && input.mode !== "live") throw new RouteError("bad_request", "mode: shadow or live");
      const flag = (v: unknown) => (v === undefined ? null : v ? 1 : 0);
      await sql.run(
        `INSERT INTO ae_direction_switches (account, enable_import, enable_export, enable_cross_market, mode, updated_at)
         VALUES (?, COALESCE(?, 0), COALESCE(?, 0), COALESCE(?, 0), COALESCE(?, 'shadow'), ?)
         ON CONFLICT(account) DO UPDATE SET
           enable_import = COALESCE(?, ae_direction_switches.enable_import),
           enable_export = COALESCE(?, ae_direction_switches.enable_export),
           enable_cross_market = COALESCE(?, ae_direction_switches.enable_cross_market),
           mode = COALESCE(?, ae_direction_switches.mode),
           updated_at = excluded.updated_at`,
        [
          account,
          flag(input.enable_import),
          flag(input.enable_export),
          flag(input.enable_cross_market),
          input.mode ?? null,
          clock(),
          flag(input.enable_import),
          flag(input.enable_export),
          flag(input.enable_cross_market),
          input.mode ?? null,
        ],
      );
      return get(account);
    },

    /**
     * The one switch. On: every direction, every route to and from c0mpute, for
     * real rather than practice. What it may spend is still the budget and only
     * the budget, and a route still trades only once it has passed its canary.
     */
    async setEnabled(account: string, enabled: unknown, by: string): Promise<RoutesDoc> {
      if (typeof enabled !== "boolean") throw new RouteError("bad_request", "enabled: true or false");
      if (enabled) {
        const known = new Set((await get(account)).approvals.filter((a) => a.approved).map((a) => a.route));
        for (const v of VENUES) {
          if (v === "c0mpute") continue;
          for (const route of [`${v}->c0mpute`, `c0mpute->${v}`]) if (!known.has(route)) await this.setApproval(account, { route, approved: true }, by);
        }
      }
      return this.setSwitches(account, { enable_import: enabled, enable_export: enabled, enable_cross_market: enabled, mode: enabled ? "live" : "shadow" });
    },

    /**
     * Record that a route passed its canary. Called only by the code that ran
     * a separately authorized canary; no route handler reaches it.
     */
    async recordQualification(account: string, route: string, evidence: Record<string, unknown>): Promise<void> {
      await init();
      const r = parseRoute(route);
      if (!r) throw new RouteError("bad_route", "route is not a known directed route");
      await sql.run(
        `INSERT INTO ae_route_qualification (account, route, evidence_json, qualified_at) VALUES (?,?,?,?)
         ON CONFLICT(account, route) DO UPDATE SET evidence_json = excluded.evidence_json, qualified_at = excluded.qualified_at`,
        [account, r.route, JSON.stringify(evidence).slice(0, 65_536), clock()],
      );
    },
  };
}

export type RouteStore = ReturnType<typeof createRouteStore>;
