// c0mpute db multi-statement transactions over HTTP (DIP 0047 phase 2, #782).
//
//   POST /v1/sql {statements: [{query, params?}, ...], readOnly?}
//        every statement in one transaction: all commit, or none (the first error rolls back,
//        and the answer names which statement failed). Up to MAX_STATEMENTS.
//   POST /v1/tx {readOnly?, isolation?, idleTimeoutMs?}  -> {tx, idle_timeout_ms, expires_at}
//   POST /v1/tx/:id/sql {query, params?}                 one statement inside it
//   POST /v1/tx/:id/commit | /v1/tx/:id/rollback
//        a transaction that spans calls: it pins one Postgres connection to the id until it
//        commits, rolls back, sits idle for idle_timeout_ms (rolled back), or reaches
//        MAX_LIFETIME_MS (rolled back). Owner token only; at most MAX_OPEN at once, so sessions
//        can never take every pooled connection from ordinary queries.
//
// The pure checks live here so they are tested without Postgres (tx.test.ts).

export const MAX_STATEMENTS = 100;
export const DEFAULT_IDLE_MS = 30_000;
export const MAX_IDLE_MS = 120_000;
export const MAX_LIFETIME_MS = 5 * 60_000;
export const MAX_OPEN = Math.max(1, Math.min(8, Number(process.env.DB_TX_MAX || 4)));
const ISOLATION = { 'read committed': 'READ COMMITTED', 'repeatable read': 'REPEATABLE READ', serializable: 'SERIALIZABLE' } as const;

export class TxError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type Statement = { query: string; params?: unknown[] };

/** The statements of an array call, checked. */
export function parseStatements(raw: unknown): Statement[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new TxError(400, 'statements must be a non-empty array of {query, params?}');
  if (raw.length > MAX_STATEMENTS) throw new TxError(400, `at most ${MAX_STATEMENTS} statements per call`);
  return raw.map((s: any, i: number) => {
    if (!s || typeof s !== 'object' || typeof s.query !== 'string' || !s.query.trim()) throw new TxError(400, `statements[${i}].query (string) is required`);
    if (s.params !== undefined && !Array.isArray(s.params)) throw new TxError(400, `statements[${i}].params must be an array`);
    return { query: s.query, params: s.params };
  });
}

// Transaction control belongs to the call (the array is one transaction) or to the
// /commit and /rollback routes, never to a statement: a stray COMMIT would end the
// transaction half way and run the rest outside it.
const TX_CONTROL = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(begin|start\s+transaction|commit|end|rollback|abort|prepare\s+transaction|commit\s+prepared|rollback\s+prepared)\b/i;
export function isTxControl(query: string): boolean {
  return TX_CONTROL.test(query);
}

/** BEGIN with the options a session asked for. */
export function beginSql(opts: { readOnly?: unknown; isolation?: unknown }): string {
  if (opts.readOnly !== undefined && typeof opts.readOnly !== 'boolean') throw new TxError(400, 'readOnly must be a boolean');
  let iso = '';
  if (opts.isolation !== undefined) {
    const key = typeof opts.isolation === 'string' ? opts.isolation.toLowerCase().trim() : '';
    if (!(key in ISOLATION)) throw new TxError(400, 'isolation is "read committed", "repeatable read" or "serializable"');
    iso = ` ISOLATION LEVEL ${ISOLATION[key as keyof typeof ISOLATION]}`;
  }
  return `BEGIN${iso}${opts.readOnly ? ' READ ONLY' : ''}`;
}

export function idleMs(raw: unknown): number {
  if (raw === undefined) return DEFAULT_IDLE_MS;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new TxError(400, 'idleTimeoutMs must be a number');
  return Math.min(MAX_IDLE_MS, Math.max(1000, Math.trunc(raw)));
}

type Conn = { unsafe: (q: string, p?: unknown[]) => Promise<any>; release: () => void };
export type Session = {
  id: string;
  conn: Conn;
  idleMs: number;
  started: number;
  lastUsed: number;
  busy: boolean;
  aborted: boolean;
};

/** Why a session must end now, or null. */
export function expiry(s: Pick<Session, 'idleMs' | 'started' | 'lastUsed' | 'busy'>, now: number): 'idle' | 'lifetime' | null {
  // A statement running ends by itself (statement_timeout); judge the session after it.
  if (s.busy) return null;
  if (now - s.started >= MAX_LIFETIME_MS) return 'lifetime';
  if (now - s.lastUsed >= s.idleMs) return 'idle';
  return null;
}

/** Open sessions, each pinning one reserved connection. */
export class Sessions {
  private open = new Map<string, Session>();
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private reserve: () => Promise<Conn>, private newId: () => string, private now: () => number = Date.now) {}

  get size(): number {
    return this.open.size;
  }

  async begin(opts: { readOnly?: unknown; isolation?: unknown; idleTimeoutMs?: unknown }): Promise<Session> {
    const begin = beginSql(opts);
    const idle = idleMs(opts.idleTimeoutMs);
    if (this.open.size >= MAX_OPEN) throw new TxError(429, `${MAX_OPEN} transactions are open already; commit or roll one back first`);
    const conn = await this.reserve();
    try {
      await conn.unsafe(begin);
    } catch (e) {
      conn.release();
      throw e;
    }
    const t = this.now();
    const s: Session = { id: this.newId(), conn, idleMs: idle, started: t, lastUsed: t, busy: false, aborted: false };
    this.open.set(s.id, s);
    this.timer ??= setInterval(() => void this.sweep(), 1000);
    return s;
  }

  get(id: string): Session {
    const s = this.open.get(id);
    if (!s) throw new TxError(404, 'no such transaction (it committed, rolled back, or timed out and was rolled back)');
    return s;
  }

  async run(id: string, st: Statement): Promise<any> {
    const s = this.get(id);
    if (s.busy) throw new TxError(409, 'this transaction is running another statement');
    if (isTxControl(st.query)) throw new TxError(400, 'use /v1/tx/<id>/commit or /rollback, not a transaction statement');
    s.busy = true;
    try {
      return st.params && st.params.length ? await s.conn.unsafe(st.query, st.params) : await s.conn.unsafe(st.query);
    } catch (e) {
      // Postgres refuses everything after an error until ROLLBACK; say so.
      s.aborted = true;
      throw e;
    } finally {
      s.busy = false;
      s.lastUsed = this.now();
    }
  }

  async end(id: string, how: 'commit' | 'rollback'): Promise<{ committed: boolean }> {
    const s = this.get(id);
    if (s.busy) throw new TxError(409, 'this transaction is running a statement');
    this.open.delete(id);
    try {
      if (how === 'commit' && !s.aborted) {
        await s.conn.unsafe('COMMIT');
        return { committed: true };
      }
      await s.conn.unsafe('ROLLBACK');
      if (how === 'commit') throw new TxError(409, 'a statement in this transaction failed, so it was rolled back');
      return { committed: false };
    } catch (e) {
      // Never hand a connection back to the pool inside a transaction.
      await s.conn.unsafe('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      s.conn.release();
    }
  }

  async sweep(): Promise<void> {
    const t = this.now();
    for (const s of [...this.open.values()]) {
      const why = expiry(s, t);
      if (!why) continue;
      this.open.delete(s.id);
      console.error(`tx ${s.id}: rolled back (${why === 'idle' ? `idle ${s.idleMs} ms` : 'open too long'})`);
      await s.conn.unsafe('ROLLBACK').catch(() => {});
      s.conn.release();
    }
    if (!this.open.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
