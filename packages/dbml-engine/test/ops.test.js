import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { OPS, runOp, WORK_OPS } from '../src/ops.js';
import { detectSource, scaffold } from '../src/scaffold.js';

const GOOD = `Table users {
  id int [pk]
  email varchar [unique, not null]
  created_at timestamp
}
Table posts {
  id int [pk]
  user_id int [not null, ref: > users.id]
  created_at timestamp
  Indexes { user_id }
}`;

const PG = `CREATE TYPE order_status AS ENUM ('pending', 'paid', 'shipped');
CREATE TABLE users (
  id serial PRIMARY KEY,
  email varchar(255) NOT NULL UNIQUE,
  active boolean DEFAULT true,
  created_at timestamp DEFAULT now()
);
CREATE TABLE orders (
  id bigserial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  status order_status NOT NULL DEFAULT 'pending',
  total numeric(12,2) NOT NULL,
  note text,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX ix_orders_user ON orders (user_id, created_at);
CREATE TABLE order_tags (
  order_id bigint NOT NULL REFERENCES orders (id),
  tag varchar(40) NOT NULL,
  PRIMARY KEY (order_id, tag)
);`;

test('runOp answers like dbml.db: 200, 422, 400', () => {
  assert.equal(runOp('validate', { dbml: 'Table x {' }).status, 200);
  assert.equal(runOp('validate', { dbml: 'Table x {' }).body.valid, false);
  assert.equal(runOp('parse', { dbml: 'Table x {' }).status, 422);
  assert.equal(runOp('review', {}).status, 400);
  assert.equal(runOp('dbml-to-sql', { dbml: GOOD, dialect: 'nope' }).status, 400);
  assert.equal(runOp('nope', {}).status, 404);
  const sql = runOp('dbml-to-sql', { input: GOOD, dialect: 'mysql' });
  assert.equal(sql.status, 200);
  assert.match(sql.body.sql, /`users`/);
  assert.equal(runOp('rules', null).status, 200);
  assert.equal(typeof runOp('syntax', null).body, 'string');
  for (const op of WORK_OPS) assert.ok(OPS.includes(op));
});

test('runOp is deterministic (the check c0mpute.com runs on nodes)', () => {
  for (const op of ['review', 'parse', 'summary', 'format']) {
    assert.equal(JSON.stringify(runOp(op, { dbml: GOOD })), JSON.stringify(runOp(op, { dbml: GOOD })));
  }
});

test('detectSource', () => {
  assert.equal(detectSource(GOOD), 'dbml');
  assert.equal(detectSource(PG), 'postgres');
  assert.equal(detectSource('CREATE TABLE `a` (id int AUTO_INCREMENT PRIMARY KEY) ENGINE=InnoDB;'), 'mysql');
  assert.equal(detectSource('ActiveRecord::Schema.define do\n  create_table "users" do |t|\n  end\nend'), 'schemarb');
});

test('scaffold: postgres DDL to DBML, review and SQLite migrations that apply', () => {
  const r = scaffold(PG);
  assert.equal(r.ok, true);
  assert.equal(r.clean_room, true);
  assert.equal(r.source, 'postgres');
  assert.equal(r.target, 'sqlite');
  assert.match(r.dbml, /Table "orders"/);
  assert.equal(typeof r.review.score, 'number');
  assert.equal(r.migrations.length, 2);
  const [up, down] = r.migrations;
  assert.equal(up.name, '0001_init.up.sql');
  assert.match(up.sql, /FOREIGN KEY \("user_id"\) REFERENCES "users" \("id"\) ON DELETE CASCADE/);
  assert.match(up.sql, /CHECK \("status" IN \('pending', 'paid', 'shipped'\)\)/);
  assert.match(up.sql, /PRIMARY KEY \("order_id", "tag"\)/);

  // The migrations really run on SQLite, up then down then up again.
  const db = new DatabaseSync(':memory:');
  db.exec(up.sql);
  db.exec("INSERT INTO users (email) VALUES ('a@example.com')");
  db.exec("INSERT INTO orders (user_id, total) VALUES (1, 9.5)");
  const row = db.prepare('SELECT status, created_at FROM orders').get();
  assert.equal(row.status, 'pending');
  assert.ok(row.created_at);
  assert.throws(() => db.exec("INSERT INTO orders (user_id, status, total) VALUES (1, 'lost', 1)"));
  assert.throws(() => db.exec('INSERT INTO orders (user_id, total) VALUES (99, 1)'));
  db.exec(down.sql);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get().n, 0);
  db.exec(up.sql);
});

test('scaffold: DBML in, postgres out, with a down migration', () => {
  const r = scaffold(GOOD, { target: 'postgres', name: 'blog clone' });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'dbml');
  assert.match(r.dbml, /^\/\/ blog clone: clean-room model/);
  assert.match(r.migrations[0].sql, /CREATE TABLE "users"/);
  assert.match(r.migrations[1].sql, /DROP TABLE IF EXISTS "posts" CASCADE;\nDROP TABLE IF EXISTS "users" CASCADE;/);
});

test('scaffold refuses data rows, source code and bad options', () => {
  assert.equal(runOp('scaffold', { schema: PG + "\nINSERT INTO users (email) VALUES ('x');" }).status, 400);
  const code = runOp('scaffold', { schema: 'export default function App() { return <div/> }' });
  assert.equal(code.status, 422);
  assert.match(code.body.hint, /never an application's source code/);
  assert.equal(runOp('scaffold', { schema: GOOD, target: 'sqlite3x' }).status, 400);
  assert.equal(runOp('scaffold', { schema: '' }).status, 400);
});

test('runner: JSON lines in and out (source and built bundle)', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const files = [`${here}../src/runner.js`];
  const bundle = `${here}../../../plugins/dbml/runner/dbml-runner.mjs`;
  if (existsSync(bundle)) files.push(bundle);
  for (const file of files) {
    const input = [
      JSON.stringify({ id: 'a', op: 'hello' }),
      JSON.stringify({ id: 'b', op: 'review', body: { dbml: GOOD } }),
      'not json',
      JSON.stringify({ id: 'c', op: 'parse', body: { dbml: 'Table x {' } }),
    ].join('\n');
    // Both runtimes a node may use; the runner must exit when its input ends.
    const runtimes = [process.execPath];
    if (spawnSync('bun', ['--version']).status === 0) runtimes.push('bun');
    for (const rt of runtimes) {
    const p = spawnSync(rt, [file], { input, encoding: 'utf8', timeout: 60_000 });
    assert.equal(p.status, 0, `${rt} ${file}: ${p.stderr} ${p.error ?? ''}`);
    const lines = p.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 4, file);
    assert.equal(JSON.parse(lines[0].body_json).engine, '1');
    assert.equal(lines[1].id, 'b');
    assert.equal(lines[1].body_json, JSON.stringify(runOp('review', { dbml: GOOD }).body), file);
    assert.equal(lines[2].status, 400);
    assert.equal(lines[3].status, 422);
    }
  }
});

test('optional refs from SQL imports keep the foreign key on the many side', () => {
  const r = runOp('review', { dbml: 'Table users { id int [pk]\n created_at timestamp }\nTable orders { id int [pk]\n user_id int\n created_at timestamp }\nRef: users.id <? orders.user_id' });
  assert.equal(r.status, 200);
  const fk = r.body.findings.filter((f) => f.rule === 'unindexed_foreign_key' || f.rule === 'nullable_foreign_key');
  assert.ok(fk.length >= 2);
  assert.ok(fk.every((f) => f.table === 'orders' && f.column === 'user_id'), JSON.stringify(fk));
});
