// Engine tests, ported from profullstack/dbml.db (test/dbml.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromSql, format, review, summarize, toSql, validate, parse, InputError } from '../src/dbml.js';
import { SYNTAX } from '../src/syntax.js';

const SAMPLE = `Project shop {
  database_type: 'PostgreSQL'
}

Table users {
  id integer [pk, increment]
  email varchar [unique, not null]
  created_at timestamp [default: \`now()\`]
}

Table orders {
  id bigint [pk]
  user_id integer [ref: > users.id]
  total float
  status order_status
  created_at timestamp
}

Table order_items {
  order_id bigint [ref: > orders.id]
  product_id integer
  qty integer [not null, default: 1]
}

Enum order_status {
  pending
  paid
  shipped
}
`;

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

test('validate reports errors with line and column', () => {
  const r = validate('Table users {\n  id int [pk\n}');
  assert.equal(r.valid, false);
  assert.ok(r.errors[0].line >= 2);
  assert.equal(typeof r.errors[0].column, 'number');
  assert.equal(validate(GOOD).valid, true);
});

test('validate rejects empty input', () => {
  assert.throws(() => validate(''), InputError);
});

test('parse builds a model', () => {
  const { model } = parse(GOOD);
  assert.deepEqual(model.tables.map((t) => t.name), ['users', 'posts']);
  assert.equal(model.refs.length, 1);
  assert.equal(model.tables[1].columns[1].not_null, true);
});

test('summary counts', () => {
  const s = summarize(GOOD).summary;
  assert.equal(s.counts.tables, 2);
  assert.equal(s.counts.refs, 1);
  assert.equal(s.tables.find((t) => t.name === 'posts').refs_out, 1);
  assert.equal(s.tables.find((t) => t.name === 'users').refs_in, 1);
});

test('a clean schema reviews clean', () => {
  const r = review(GOOD);
  assert.deepEqual(r.findings.filter((f) => f.severity !== 'info'), []);
  assert.ok(r.score >= 90, `score ${r.score}`);
});

test('review finds the usual problems', () => {
  const r = review(SAMPLE);
  const rules = new Set(r.findings.map((f) => f.rule));
  for (const rule of ['missing_primary_key', 'unindexed_foreign_key', 'nullable_foreign_key', 'float_for_money']) {
    assert.ok(rules.has(rule), `expected ${rule}`);
  }
  assert.ok(r.findings.every((f) => f.severity));
});

test('review: ref to a non-unique column, type mismatch, naming', () => {
  const r = review(`Table a { id int [pk]
 code varchar }
Table b { id int [pk]
 a_code int [not null, ref: > a.code]
 Indexes { a_code } }
Table CamelThing { id int [pk] }`);
  const rules = r.findings.map((f) => f.rule);
  assert.ok(rules.includes('ref_target_not_unique'));
  assert.ok(rules.includes('fk_type_mismatch'));
  assert.ok(rules.includes('table_naming_inconsistent'));
});

test('review: duplicate and redundant indexes', () => {
  const r = review(`Table t { id int [pk]
 a int
 b int
 Indexes { a
 (a, b)
 (a, b) } }`);
  const rules = r.findings.map((f) => f.rule);
  assert.ok(rules.includes('duplicate_index'));
  assert.ok(rules.includes('redundant_index'));
});

test('review rules filter', () => {
  const r = review(SAMPLE, { rules: ['missing_primary_key'] });
  assert.ok(r.findings.length > 0);
  assert.ok(r.findings.every((f) => f.rule === 'missing_primary_key'));
});

test('convert DBML to every SQL dialect and back', () => {
  for (const d of ['postgres', 'mysql', 'mssql', 'oracle']) {
    const r = toSql(GOOD, d);
    assert.equal(r.ok, true, d);
    assert.match(r.sql, /CREATE TABLE/i);
  }
  const back = fromSql(toSql(GOOD, 'postgres').sql, 'postgres');
  assert.equal(back.ok, true);
  assert.match(back.dbml, /Table "posts"/);
  assert.equal(validate(back.dbml).valid, true);
});

test('bad SQL reports a position', () => {
  const r = fromSql('CREATE TABLE a (id serial primary', 'postgres');
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].line, 1);
});

test('unknown dialect is a 400-class error', () => {
  assert.throws(() => toSql(GOOD, 'sqlite'), InputError);
  assert.equal(toSql(GOOD, 'PostgreSQL').dialect, 'postgres');
});

test('format round-trips', () => {
  const f = format(GOOD);
  assert.equal(f.ok, true);
  assert.equal(validate(f.dbml).valid, true);
});

test('the cheat sheet DBML is valid', () => {
  const block = SYNTAX.slice(SYNTAX.indexOf('Project'), SYNTAX.indexOf('Schemas:'));
  const r = validate(block);
  assert.deepEqual(r.errors, []);
});

