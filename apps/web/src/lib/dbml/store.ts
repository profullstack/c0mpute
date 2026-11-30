// Free dbml calls per account per UTC day (DIP 0045), in the site's SQLite
// Cloud database so a deploy does not hand out a fresh allowance.

import type { Sql } from "../chat/store";
import type { FreeStore } from "./service";

export const DBML_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS dbml_free_calls (
     user_id  TEXT NOT NULL,
     day      TEXT NOT NULL,
     n        INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (user_id, day)
   )`,
];

export function createFreeStore(sql: Sql): FreeStore & { prune(beforeDay: string): Promise<void> } {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of DBML_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  return {
    async take(userId, day) {
      await ensure();
      const r = await sql.all(
        `INSERT INTO dbml_free_calls (user_id, day, n) VALUES (?, ?, 1)
         ON CONFLICT (user_id, day) DO UPDATE SET n = n + 1
         RETURNING n`,
        [userId, day],
      );
      return Number(r[0]?.n ?? 1);
    },
    async untake(userId, day) {
      await ensure();
      await sql.run(`UPDATE dbml_free_calls SET n = MAX(0, n - 1) WHERE user_id = ? AND day = ?`, [userId, day]);
    },
    async used(userId, day) {
      await ensure();
      const r = await sql.all(`SELECT n FROM dbml_free_calls WHERE user_id = ? AND day = ?`, [userId, day]);
      return Number(r[0]?.n ?? 0);
    },
    async prune(beforeDay) {
      await ensure();
      await sql.run(`DELETE FROM dbml_free_calls WHERE day < ?`, [beforeDay]);
    },
  };
}
