// Shared by the auto-earn tests: the `Sql` shape over an in-memory bun:sqlite.
// Named *.test.ts so the typecheck (which has no bun types) leaves it out, like every test.
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { parseUsd } from "./money";

export function memSql(): Sql & { statements: number } {
  const db = new Database(":memory:");
  const out = {
    statements: 0,
    all: async (q: string, p: unknown[] = []) => {
      out.statements++;
      return db.query(q).all(...(p as never[])) as Record<string, unknown>[];
    },
    run: async (q: string, p: unknown[] = []) => {
      out.statements++;
      db.query(q).run(...(p as never[]));
    },
  };
  return out;
}

export const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi) / 1000;
export const usd = (s: string) => {
  const m = parseUsd(s);
  if (m === null) throw new Error(`not an amount: ${s}`);
  return m;
};
