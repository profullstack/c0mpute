// bun test plugins/postgres/app  (transaction batching and sessions, with a fake connection)
import { describe, expect, test } from 'bun:test';
import { beginSql, DEFAULT_IDLE_MS, expiry, idleMs, isTxControl, MAX_LIFETIME_MS, MAX_OPEN, MAX_STATEMENTS, parseStatements, Sessions } from './tx.ts';

describe('array of statements', () => {
  test('is checked before anything runs', () => {
    expect(parseStatements([{ query: 'SELECT 1' }, { query: 'SELECT $1', params: [2] }])).toEqual([
      { query: 'SELECT 1', params: undefined },
      { query: 'SELECT $1', params: [2] },
    ]);
    expect(() => parseStatements([])).toThrow();
    expect(() => parseStatements('SELECT 1')).toThrow();
    expect(() => parseStatements([{ query: ' ' }])).toThrow(/statements\[0\]/);
    expect(() => parseStatements([{ query: 'SELECT 1' }, { query: 'x', params: 'no' }])).toThrow(/statements\[1\]\.params/);
    expect(() => parseStatements(Array.from({ length: MAX_STATEMENTS + 1 }, () => ({ query: 'SELECT 1' })))).toThrow(/at most/);
  });
  test('transaction control is spotted, comments or not', () => {
    for (const q of ['BEGIN', ' commit', 'END', 'rollback to x', '/* hi */ COMMIT', '-- c\nabort', 'start transaction', 'PREPARE TRANSACTION \'x\'']) expect(isTxControl(q)).toBe(true);
    for (const q of ['SELECT 1', "INSERT INTO t VALUES ('commit')", 'UPDATE ending SET x = 1', 'beginning()']) expect(isTxControl(q)).toBe(false);
  });
});

describe('sessions', () => {
  test('BEGIN options and idle timeout are bounded', () => {
    expect(beginSql({})).toBe('BEGIN');
    expect(beginSql({ readOnly: true, isolation: 'Serializable' })).toBe('BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY');
    expect(() => beginSql({ isolation: 'snapshot; DROP TABLE t' })).toThrow();
    expect(() => beginSql({ readOnly: 'yes' })).toThrow();
    expect(idleMs(undefined)).toBe(DEFAULT_IDLE_MS);
    expect(idleMs(10)).toBe(1000);
    expect(idleMs(10 * 60_000)).toBe(120_000);
  });

  test('expiry: idle, too long, never while a statement runs', () => {
    const s = { idleMs: 30_000, started: 0, lastUsed: 0, busy: false };
    expect(expiry(s, 29_999)).toBe(null);
    expect(expiry(s, 30_000)).toBe('idle');
    expect(expiry({ ...s, lastUsed: MAX_LIFETIME_MS - 1 }, MAX_LIFETIME_MS)).toBe('lifetime');
    expect(expiry({ ...s, busy: true }, MAX_LIFETIME_MS + 1)).toBe(null);
  });

  function fake() {
    const log: string[] = [];
    let released = 0;
    let n = 0;
    let clock = 0;
    const sessions = new Sessions(
      async () => ({
        unsafe: async (q: string) => {
          log.push(q);
          if (q.includes('boom')) throw Object.assign(new Error('syntax error'), { code: '42601' });
          return Object.assign([{ ok: 1 }], { count: 1, command: 'SELECT' });
        },
        release: () => void released++,
      }),
      () => `${++n}`.padStart(32, '0'),
      () => clock,
    );
    return { log, sessions, released: () => released, tick: (ms: number) => (clock += ms) };
  }

  test('BEGIN ... COMMIT across calls on one pinned connection', async () => {
    const f = fake();
    const s = await f.sessions.begin({});
    await f.sessions.run(s.id, { query: 'INSERT INTO t VALUES (1)' });
    await f.sessions.run(s.id, { query: 'INSERT INTO t VALUES (2)' });
    expect(await f.sessions.end(s.id, 'commit')).toEqual({ committed: true });
    expect(f.log).toEqual(['BEGIN', 'INSERT INTO t VALUES (1)', 'INSERT INTO t VALUES (2)', 'COMMIT']);
    expect(f.released()).toBe(1);
    expect(() => f.sessions.get(s.id)).toThrow(/no such transaction/);
  });

  test('a failed statement makes COMMIT a rollback', async () => {
    const f = fake();
    const s = await f.sessions.begin({});
    await expect(f.sessions.run(s.id, { query: 'boom' })).rejects.toThrow();
    await expect(f.sessions.end(s.id, 'commit')).rejects.toThrow(/rolled back/);
    expect(f.log.at(-1)).toBe('ROLLBACK');
    expect(f.released()).toBe(1);
  });

  test('COMMIT inside a session is refused; the routes end it', async () => {
    const f = fake();
    const s = await f.sessions.begin({});
    await expect(f.sessions.run(s.id, { query: 'COMMIT' })).rejects.toThrow(/commit or \/rollback/);
    expect(f.log).toEqual(['BEGIN']);
  });

  test('an idle session is rolled back and its connection returned', async () => {
    const f = fake();
    const s = await f.sessions.begin({ idleTimeoutMs: 5000 });
    f.tick(4999);
    await f.sessions.sweep();
    expect(f.sessions.size).toBe(1);
    f.tick(1);
    await f.sessions.sweep();
    expect(f.sessions.size).toBe(0);
    expect(f.log.at(-1)).toBe('ROLLBACK');
    expect(f.released()).toBe(1);
    await expect(f.sessions.run(s.id, { query: 'SELECT 1' })).rejects.toThrow(/timed out/);
  });

  test('never more than MAX_OPEN at once', async () => {
    const f = fake();
    for (let i = 0; i < MAX_OPEN; i++) await f.sessions.begin({});
    await expect(f.sessions.begin({})).rejects.toThrow(/open already/);
    await f.sessions.sweep();
  });
});
