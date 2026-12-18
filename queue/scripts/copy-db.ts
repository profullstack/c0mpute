#!/usr/bin/env bun
/**
 * Copy every queue table from a PostgreSQL server onto c0mpute db. Stop the coordinator and
 * workers first. Rows that already exist in the target are kept.
 *
 *   DATABASE_URL=postgres://... C0MPUTE_DB_URL=https://<gateway>/a/<id> C0MPUTE_DB_TOKEN=... bun scripts/copy-db.ts
 */
import { c0mputeDb, migrate, postgresDb } from '../src/db.ts';

if (!process.env.DATABASE_URL || !process.env.C0MPUTE_DB_URL) {
  throw new Error('set DATABASE_URL (source) and C0MPUTE_DB_URL + C0MPUTE_DB_TOKEN (target)');
}
const from = postgresDb(process.env.DATABASE_URL, 2);
const to = c0mputeDb(process.env.C0MPUTE_DB_URL, process.env.C0MPUTE_DB_TOKEN ?? '');

console.log('target migrations:', (await migrate(to)).join(', ') || 'up to date');
await migrate(from);
// Parents before children.
for (const table of ['tenants', 'api_keys', 'inputs', 'quotes', 'groups', 'charges', 'submission_keys', 'workers', 'jobs', 'attempts', 'counters']) {
  const rows = await from.call('c0q_export', { table });
  let inserted = 0;
  // Jobs point at each other (rerun_of), so that table goes in one statement.
  const size = table === 'jobs' ? rows.length || 1 : 500;
  for (let i = 0; i < rows.length; i += size) {
    const r = await to.call('c0q_import', { table, rows: rows.slice(i, i + size) });
    if (r?.error) throw new Error(`${table}: ${r.error.message}`);
    inserted += r.inserted;
  }
  const there = (await to.call('c0q_export', { table })).length;
  console.log(`${table}: ${rows.length} in source, ${inserted} copied, ${there} in target`);
  if (there < rows.length) throw new Error(`${table}: target has fewer rows than the source`);
}
await from.end();
console.log('done');
