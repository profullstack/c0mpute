/**
 * Clean-room scaffold: the first step of "clone an app clean-room and host it
 * on c0mpute". It takes a database schema (SQL DDL, Rails schema.rb or DBML),
 * never an application's source code and never its data, and returns:
 *
 *   - the schema as canonical DBML (the model you own from here on),
 *   - a deterministic review of that model (score + findings to fix),
 *   - migrations (up and down) for the target database, SQLite by default
 *     because c0mpute apps backends keep their state in SQLite (DIP 0031).
 *
 * Clean-room means schema and behaviour only: what the tables are, not how
 * the original app was written. Inputs with data rows (INSERT, COPY) are
 * refused so nobody's records are carried over either.
 */
import { Parser } from '@dbml/core';
import { cardinality, format, fromSql, InputError, MAX_INPUT_BYTES, review, summarize, toSql, SQL_EXPORT_DIALECTS, SQL_IMPORT_DIALECTS } from './dbml.js';

/** Migration targets: SQLite (our own emitter) plus every @dbml/core export dialect. */
export const SCAFFOLD_TARGETS = ['sqlite', ...SQL_EXPORT_DIALECTS];
const SOURCES = ['auto', 'dbml', ...SQL_IMPORT_DIALECTS];

const CLEAN_ROOM_NOTE =
  'Clean-room: built from the schema only (table and column shapes), never from the original application source code or its data. ' +
  'Write the new backend from the behaviour you observe and this model.';

/** Which format a schema is in, when the caller did not say. */
export function detectSource(text) {
  if (/ActiveRecord::Schema|^\s*create_table\s+["':]/m.test(text)) return 'schemarb';
  if (/\b(create|alter)\s+table\b/i.test(text) || /\bcreate\s+(unique\s+)?index\b/i.test(text)) {
    if (/`|\bengine\s*=|\bauto_increment\b/i.test(text)) return 'mysql';
    if (/\[dbo\]|^\s*go\s*$|\bidentity\s*\(/im.test(text)) return 'mssql';
    return 'postgres';
  }
  if (/^\s*\{[\s\S]*"tables"\s*:/.test(text)) return 'json';
  return 'dbml';
}

/** Data rows are not schema: a clean-room scaffold never copies records. */
function refuseData(text) {
  if (/^\s*insert\s+into\b/im.test(text) || /^\s*copy\s+\S+[\s\S]*?\bfrom\s+stdin\b/im.test(text)) {
    throw new InputError('scaffold takes a schema only: remove INSERT/COPY data rows (clean-room never carries the original app\'s data)');
  }
}

/* ------------------------------------------------------------ sqlite -- */

const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;
const qs = (v) => `'${String(v).replace(/'/g, "''")}'`;
/** SQLite has no schemas: auth.users becomes auth_users; public is dropped. */
const flat = (schema, table) => (schema && schema !== 'public' ? `${schema}_${table}` : table);

function sqliteType(typeName, enumValues) {
  if (enumValues) return 'TEXT';
  const t = String(typeName || '').toLowerCase().replace(/\(.*$/, '').trim();
  if (/^(int|integer|int2|int4|int8|bigint|smallint|tinyint|mediumint|serial|serial4|serial8|bigserial|smallserial)$/.test(t)) return 'INTEGER';
  if (/^(bool|boolean)$/.test(t)) return 'INTEGER';
  if (/^(float|float4|float8|double|double precision|real)$/.test(t)) return 'REAL';
  if (/^(numeric|decimal|money|number)$/.test(t)) return 'NUMERIC';
  if (/^(blob|bytea|binary|varbinary)$/.test(t)) return 'BLOB';
  return 'TEXT';
}

function sqliteDefault(d) {
  if (!d) return null;
  const v = d.value;
  switch (d.type) {
    case 'number':
      return String(v);
    case 'boolean':
      return /^(true|1)$/i.test(String(v)) ? '1' : '0';
    case 'string':
      return qs(v);
    case 'expression': {
      const e = String(v).trim();
      if (/^(now\(\)|current_timestamp(\(\))?|localtimestamp|getdate\(\)|sysdate)$/i.test(e)) return 'CURRENT_TIMESTAMP';
      if (/^current_date$/i.test(e)) return 'CURRENT_DATE';
      if (/^(gen_random_uuid|uuid_generate_v4|uuid)\(\)$/i.test(e)) return '(lower(hex(randomblob(16))))';
      return `(${e})`;
    }
    default:
      return v === null || v === undefined ? null : /^-?\d+(\.\d+)?$/.test(String(v)) ? String(v) : qs(v);
  }
}

const ACTIONS = new Set(['cascade', 'restrict', 'set null', 'set default', 'no action']);
const action = (a) => (a && ACTIONS.has(String(a).toLowerCase()) ? String(a).toUpperCase() : null);

/** SQLite DDL from a parsed database: tables with inline FKs, CHECKs for enums, then indexes. */
export function sqliteMigration(db) {
  const enums = new Map();
  for (const s of db.schemas) for (const e of s.enums) {
    const values = e.values.map((v) => v.name);
    enums.set(`${s.name}.${e.name}`, values);
    if (s.name === 'public') enums.set(e.name, values);
  }
  // Foreign keys, grouped by the table that holds them (the "*" end; 1-1 uses the first endpoint).
  const fks = new Map();
  const skipped = [];
  for (const s of db.schemas) for (const r of s.refs) {
    let [a, b] = r.endpoints;
    const ra = cardinality(a.relation);
    const rb = cardinality(b.relation);
    if (ra === '*' && rb === '*') {
      skipped.push(`many-to-many ${a.tableName}.${a.fieldNames.join(',')} <> ${b.tableName}.${b.fieldNames.join(',')}: add a junction table`);
      continue;
    }
    if (ra === '1' && rb === '*') [a, b] = [b, a];
    const holder = flat(a.schemaName || s.name, a.tableName);
    const list = fks.get(holder) ?? [];
    list.push({ cols: a.fieldNames, table: flat(b.schemaName || s.name, b.tableName), refCols: b.fieldNames, onDelete: action(r.onDelete), onUpdate: action(r.onUpdate) });
    fks.set(holder, list);
  }

  const up = [];
  const down = [];
  const indexes = [];
  for (const s of db.schemas) for (const t of s.tables) {
    const name = flat(s.name, t.name);
    const pkCols = t.fields.filter((f) => f.pk).map((f) => f.name);
    const pkIndex = t.indexes.find((ix) => ix.pk);
    const compositePk = pkIndex ? pkIndex.columns.map((c) => c.value) : pkCols.length > 1 ? pkCols : null;
    const lines = [];
    for (const f of t.fields) {
      const typeName = f.type?.type_name;
      const enumValues = enums.get(f.type?.schemaName ? `${f.type.schemaName}.${typeName}` : typeName) ?? null;
      const type = sqliteType(typeName, enumValues);
      let col = `  ${qi(f.name)} ${type}`;
      if (f.pk && !compositePk) col += type === 'INTEGER' && f.increment ? ' PRIMARY KEY AUTOINCREMENT' : ' PRIMARY KEY';
      if ((f.not_null || (f.pk && type !== 'INTEGER')) && !(f.pk && !compositePk && type === 'INTEGER')) col += ' NOT NULL';
      if (f.unique && !f.pk) col += ' UNIQUE';
      const def = sqliteDefault(f.dbdefault);
      if (def !== null) col += ` DEFAULT ${def}`;
      if (enumValues) col += ` CHECK (${qi(f.name)} IN (${enumValues.map(qs).join(', ')}))`;
      lines.push(col);
    }
    if (compositePk) lines.push(`  PRIMARY KEY (${compositePk.map(qi).join(', ')})`);
    for (const fk of fks.get(name) ?? []) {
      let line = `  FOREIGN KEY (${fk.cols.map(qi).join(', ')}) REFERENCES ${qi(fk.table)} (${fk.refCols.map(qi).join(', ')})`;
      if (fk.onDelete) line += ` ON DELETE ${fk.onDelete}`;
      if (fk.onUpdate) line += ` ON UPDATE ${fk.onUpdate}`;
      lines.push(line);
    }
    up.push(`CREATE TABLE IF NOT EXISTS ${qi(name)} (\n${lines.join(',\n')}\n);`);
    down.unshift(`DROP TABLE IF EXISTS ${qi(name)};`);
    t.indexes.forEach((ix, i) => {
      if (ix.pk) return;
      const cols = ix.columns.map((c) => (c.type === 'column' ? qi(c.value) : `(${c.value})`));
      const ixName = ix.name || `ix_${name}_${ix.columns.map((c) => (c.type === 'column' ? c.value : `expr${i}`)).join('_')}`;
      indexes.push(`CREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${qi(ixName)} ON ${qi(name)} (${cols.join(', ')});`);
      down.unshift(`DROP INDEX IF EXISTS ${qi(ixName)};`);
    });
  }
  const head = '-- Generated by c0mpute dbml scaffold (clean-room: schema only). Target: SQLite.\nPRAGMA foreign_keys = ON;\n';
  const notes = skipped.map((x) => `-- skipped ${x}`).join('\n');
  return {
    up: `${head}${notes ? notes + '\n' : ''}\n${[...up, ...indexes].join('\n\n')}\n`,
    down: `-- Reverts 0001_init.up.sql\n${down.join('\n')}\n`,
    skipped,
  };
}

/* ---------------------------------------------------- other dialects -- */

function dropFor(db, dialect) {
  const q = dialect === 'mysql' ? (n) => `\`${n}\`` : dialect === 'mssql' ? (n) => `[${n}]` : (n) => `"${n}"`;
  const out = [];
  for (const s of db.schemas) for (const t of s.tables) {
    const name = s.name && s.name !== 'public' ? `${q(s.name)}.${q(t.name)}` : q(t.name);
    out.unshift(dialect === 'oracle' ? `DROP TABLE ${name} CASCADE CONSTRAINTS;` : `DROP TABLE IF EXISTS ${name}${dialect === 'postgres' ? ' CASCADE' : ''};`);
  }
  if (dialect === 'postgres') {
    for (const s of db.schemas) for (const e of s.enums) out.push(`DROP TYPE IF EXISTS ${s.name && s.name !== 'public' ? `"${s.name}".` : ''}"${e.name}";`);
  }
  if (dialect === 'mysql') return `SET FOREIGN_KEY_CHECKS = 0;\n${out.join('\n')}\nSET FOREIGN_KEY_CHECKS = 1;\n`;
  return `${out.join('\n')}\n`;
}

/* ------------------------------------------------------------ scaffold -- */

/**
 * schema -> {dbml, review, summary, migrations}. Throws InputError on bad input;
 * a schema that does not parse is {ok: false, errors}.
 */
export function scaffold(text, { from = 'auto', target = 'sqlite', name = null } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw new InputError('"schema" is required: SQL DDL, Rails schema.rb or DBML (never application source code)');
  if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) throw new InputError(`"schema" is larger than ${MAX_INPUT_BYTES / 1024} KiB`, 413);
  const src = String(from || 'auto').toLowerCase();
  if (!SOURCES.includes(src)) throw new InputError(`from: one of ${SOURCES.join(', ')}`);
  const tgt = String(target || 'sqlite').toLowerCase().replace(/^(pg|postgresql)$/, 'postgres');
  if (!SCAFFOLD_TARGETS.includes(tgt)) throw new InputError(`target: one of ${SCAFFOLD_TARGETS.join(', ')}`);
  refuseData(text);
  const source = src === 'auto' ? detectSource(text) : src;
  const hint = 'scaffold takes a database schema (SQL DDL, schema.rb or DBML), never an application\'s source code';

  let dbml = text;
  if (source !== 'dbml') {
    const imported = fromSql(text, source);
    if (!imported.ok) return { ok: false, source, errors: imported.errors, hint };
    dbml = imported.dbml;
  }
  const formatted = format(dbml);
  if (!formatted.ok) return { ok: false, source, errors: formatted.errors, hint };
  dbml = formatted.dbml;
  if (name) dbml = `// ${String(name).replace(/[\r\n]+/g, ' ').slice(0, 120)}: clean-room model\n${dbml}`;

  const db = new Parser().parse(dbml, 'dbmlv2');
  const rev = review(dbml);
  const sum = summarize(dbml).summary;
  let up;
  let down;
  const notes = [CLEAN_ROOM_NOTE];
  if (tgt === 'sqlite') {
    const m = sqliteMigration(db);
    up = m.up;
    down = m.down;
    for (const s of m.skipped) notes.push(`Skipped ${s}.`);
  } else {
    const sql = toSql(dbml, tgt);
    if (!sql.ok) return { ok: false, source, errors: sql.errors, hint };
    up = `-- Generated by c0mpute dbml scaffold (clean-room: schema only). Target: ${tgt}.\n${sql.sql}`;
    down = `-- Reverts 0001_init.up.sql\n${dropFor(db, tgt)}`;
  }
  if (rev.counts?.error) notes.push(`The review found ${rev.counts.error} error(s): fix them in the DBML and run scaffold again before deploying.`);
  return {
    ok: true,
    clean_room: true,
    source,
    target: tgt,
    dbml,
    review: { score: rev.score, counts: rev.counts, findings: rev.findings },
    summary: { counts: sum.counts, text: sum.text },
    migrations: [
      { name: '0001_init.up.sql', sql: up },
      { name: '0001_init.down.sql', sql: down },
    ],
    notes,
    errors: [],
  };
}
