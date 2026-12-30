import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localSql } from "./local";

describe("localSql", () => {
  const path = join(mkdtempSync(join(tmpdir(), "c0db-")), "site.db");
  const sql = localSql(path);
  test("runs multi-statement DDL, binds params, undefined as NULL", async () => {
    await sql.run(`CREATE TABLE IF NOT EXISTS t (id TEXT PRIMARY KEY, n INTEGER, note TEXT); CREATE INDEX IF NOT EXISTS t_n ON t (n)`);
    await sql.run(`INSERT INTO t (id, n, note) VALUES (?, ?, ?)`, ["a", 1, undefined]);
    await sql.run(`INSERT OR REPLACE INTO t (id, n, note) VALUES (?, ?, ?)`, ["a", 2, "x"]);
    expect(await sql.all(`SELECT id, n, note FROM t WHERE id = ?`, ["a"])).toEqual([{ id: "a", n: 2, note: "x" }]);
    const idx = await sql.all(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 't_n'`);
    expect(idx.length).toBe(1);
  });
  test("a primary-key clash is an error, like the cloud driver", async () => {
    await expect(sql.run(`INSERT INTO t (id, n) VALUES (?, ?)`, ["a", 3])).rejects.toThrow();
  });
  test("WAL mode is on", async () => {
    expect(await sql.all(`PRAGMA journal_mode`)).toEqual([{ journal_mode: "wal" }]);
  });
  test("a read sees the write awaited before it", async () => {
    for (let i = 0; i < 50; i++) {
      await sql.run(`INSERT INTO t (id, n) VALUES (?, ?)`, [`w${i}`, i]);
      expect(await sql.all(`SELECT n FROM t WHERE id = ?`, [`w${i}`])).toEqual([{ n: i }]);
    }
  });
  test("INSERT ... RETURNING goes to the writer and returns its row", async () => {
    expect(await sql.all(`INSERT INTO t (id, n) VALUES (?, ?) RETURNING n`, ["r", 9])).toEqual([{ n: 9 }]);
  });
  test("a slow report blocks neither the server nor other queries", async () => {
    await sql.run(`CREATE TABLE node_jobs (job_id TEXT)`);
    const slow = `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 6000000) SELECT count(*) AS n FROM c WHERE x NOT IN (SELECT 0 FROM node_jobs)`;
    let finished = false;
    const report = sql.all(slow).then((r) => ((finished = true), r));
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    await sql.run(`INSERT INTO t (id, n) VALUES (?, ?)`, ["during", 1]);
    expect(await sql.all(`SELECT n FROM t WHERE id = ?`, ["during"])).toEqual([{ n: 1 }]);
    await Bun.sleep(40);
    expect(finished).toBe(false);
    expect(ticks).toBeGreaterThan(2);
    expect(await report).toEqual([{ n: 6000000 }]);
    clearInterval(timer);
  });
  test("a bad query fails alone", async () => {
    await expect(sql.all(`SELECT * FROM no_such_table`)).rejects.toThrow(/no such table/);
    expect((await sql.all(`SELECT 1 AS one`))[0].one).toBe(1);
  });
});
