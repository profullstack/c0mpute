/**
 * The DBML engine: parse, validate, convert, summarize and review.
 *
 * Ported from profullstack/dbml.db (MIT, Profullstack); optional cardinalities
 * ('<?', '0..*') are read as one/many here.
 *
 * Parsing and SQL conversion are @dbml/core (Apache-2.0, by Holistics,
 * https://github.com/holistics/dbml). The review rules are ours and are
 * deterministic: the same schema always gets the same findings, no model call.
 */
import { Parser, exporter, importer } from '@dbml/core';

export const MAX_INPUT_BYTES = 512 * 1024;

/** Dialects DBML can be exported to. */
export const SQL_EXPORT_DIALECTS = ['postgres', 'mysql', 'mssql', 'oracle'];
/** Formats DBML can be imported from. */
export const SQL_IMPORT_DIALECTS = ['postgres', 'mysql', 'mssql', 'oracle', 'snowflake', 'schemarb', 'json'];

const DIALECT_ALIASES = {
  postgresql: 'postgres', pg: 'postgres', psql: 'postgres',
  mariadb: 'mysql',
  sqlserver: 'mssql', 'sql-server': 'mssql', tsql: 'mssql',
  rails: 'schemarb', 'schema.rb': 'schemarb',
};

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function normalizeDialect(input, allowed) {
  const d = String(input || '').trim().toLowerCase();
  const name = DIALECT_ALIASES[d] || d;
  if (!allowed.includes(name)) {
    throw new InputError(`unknown dialect "${input}". Use one of: ${allowed.join(', ')}`);
  }
  return name;
}

function checkInput(text, what = 'dbml') {
  if (typeof text !== 'string' || !text.trim()) throw new InputError(`"${what}" is required: a non-empty string`);
  if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) {
    throw new InputError(`"${what}" is larger than ${MAX_INPUT_BYTES / 1024} KiB`, 413);
  }
}

/** Turn whatever a parser threw into a list of {message, line, column, ...}. */
export function diagnostics(err) {
  const diags = Array.isArray(err?.diags) ? err.diags : null;
  if (diags && diags.length) {
    return diags.map((d) => {
      const start = d.location?.start || {};
      const end = d.location?.end || null;
      return {
        message: String(d.message ?? d.text ?? 'error'),
        line: start.line ?? null,
        column: start.column ?? null,
        end_line: end?.line ?? null,
        end_column: end?.column ?? null,
        code: d.code ?? null,
        severity: d.type || 'error',
      };
    });
  }
  return [{ message: String(err?.message || err || 'could not parse'), line: null, column: null, end_line: null, end_column: null, code: null, severity: 'error' }];
}

function parseDb(dbml) {
  checkInput(dbml);
  return new Parser().parse(dbml, 'dbmlv2');
}

/** Validate DBML. Never throws on a schema error: it reports it. */
export function validate(dbml) {
  checkInput(dbml);
  try {
    new Parser().parse(dbml, 'dbmlv2');
    return { valid: true, errors: [] };
  } catch (err) {
    if (err instanceof InputError) throw err;
    return { valid: false, errors: diagnostics(err) };
  }
}

const pos = (token) => (token?.start ? { line: token.start.line, column: token.start.column } : { line: null, column: null });

function typeName(field) {
  const t = field.type || {};
  const base = t.schemaName ? `${t.schemaName}.${t.type_name}` : t.type_name;
  return String(base ?? '');
}

function qualified(schemaName, tableName) {
  return schemaName && schemaName !== 'public' ? `${schemaName}.${tableName}` : tableName;
}

/**
 * '1' or '*' for an endpoint. Newer DBML (and every SQL import of a nullable
 * foreign key) writes optional cardinalities: '0..*', '1..*', '0..1'.
 */
export const cardinality = (rel) => (String(rel ?? '').includes('*') ? '*' : '1');

/** The parsed database as plain JSON an agent can read. */
function model(db) {
  const tables = [];
  const refs = [];
  const enums = [];
  const groups = [];
  for (const s of db.schemas) {
    for (const t of s.tables) {
      tables.push({
        name: qualified(s.name, t.name),
        schema: s.name,
        alias: t.alias || null,
        note: t.note || null,
        ...pos(t.token),
        columns: t.fields.map((f) => ({
          name: f.name,
          type: typeName(f),
          pk: !!f.pk,
          unique: !!f.unique,
          not_null: !!f.not_null || !!f.pk,
          increment: !!f.increment,
          default: f.dbdefault ? f.dbdefault.value : null,
          note: f.note || null,
          ...pos(f.token),
        })),
        indexes: t.indexes.map((ix) => ({
          name: ix.name || null,
          columns: ix.columns.map((c) => (c.type === 'column' ? c.value : `(${c.value})`)),
          unique: !!ix.unique,
          pk: !!ix.pk,
          type: ix.type || null,
          ...pos(ix.token),
        })),
      });
    }
    for (const r of s.refs) {
      const [a, b] = r.endpoints;
      refs.push({
        name: r.name || null,
        from: { table: qualified(a.schemaName || s.name, a.tableName), columns: a.fieldNames, relation: cardinality(a.relation) },
        to: { table: qualified(b.schemaName || s.name, b.tableName), columns: b.fieldNames, relation: cardinality(b.relation) },
        kind: `${cardinality(a.relation)}-${cardinality(b.relation)}`,
        optional: /0/.test(String(a.relation)) || /0/.test(String(b.relation)),
        on_delete: r.onDelete || null,
        on_update: r.onUpdate || null,
        ...pos(r.token),
      });
    }
    for (const e of s.enums) {
      enums.push({ name: qualified(s.name, e.name), values: e.values.map((v) => v.name), ...pos(e.token) });
    }
    for (const g of s.tableGroups || []) {
      groups.push({ name: g.name, tables: (g.tables || []).map((t) => qualified(t.schema?.name || s.name, t.name)) });
    }
  }
  return {
    project: db.name ? { name: db.name, database_type: db.databaseType || null, note: db.note || null } : null,
    tables,
    refs,
    enums,
    table_groups: groups,
  };
}

/** Parse DBML into a model, or report errors with line/column. */
export function parse(dbml) {
  let db;
  try {
    db = parseDb(dbml);
  } catch (err) {
    if (err instanceof InputError) throw err;
    return { valid: false, errors: diagnostics(err), model: null };
  }
  return { valid: true, errors: [], model: model(db) };
}

/** Counts and a short per-table outline. */
export function summarize(dbml) {
  const p = parse(dbml);
  if (!p.valid) return { valid: false, errors: p.errors, summary: null };
  const m = p.model;
  const refsOut = new Map();
  const refsIn = new Map();
  for (const r of m.refs) {
    const [fk, pk] = fkSide(r);
    refsOut.set(fk.table, (refsOut.get(fk.table) || 0) + 1);
    refsIn.set(pk.table, (refsIn.get(pk.table) || 0) + 1);
  }
  const tables = m.tables.map((t) => ({
    name: t.name,
    columns: t.columns.length,
    primary_key: primaryKey(t),
    indexes: t.indexes.length,
    refs_out: refsOut.get(t.name) || 0,
    refs_in: refsIn.get(t.name) || 0,
    note: t.note,
  }));
  const text = [
    `${m.tables.length} tables, ${m.refs.length} refs, ${m.enums.length} enums, ${m.tables.reduce((n, t) => n + t.indexes.length, 0)} indexes`,
    ...m.tables.map((t) => `- ${t.name} (${t.columns.map((c) => c.name + (c.pk ? '*' : '')).join(', ')})`),
    ...m.refs.map((r) => `- ref ${r.from.table}.${r.from.columns.join(',')} ${relSymbol(r)} ${r.to.table}.${r.to.columns.join(',')}`),
  ].join('\n');
  return {
    valid: true,
    errors: [],
    summary: {
      project: m.project,
      counts: {
        tables: m.tables.length,
        columns: m.tables.reduce((n, t) => n + t.columns.length, 0),
        refs: m.refs.length,
        indexes: m.tables.reduce((n, t) => n + t.indexes.length, 0),
        enums: m.enums.length,
        table_groups: m.table_groups.length,
      },
      tables,
      refs: m.refs.map((r) => ({ from: `${r.from.table}.${r.from.columns.join(',')}`, to: `${r.to.table}.${r.to.columns.join(',')}`, kind: r.kind })),
      enums: m.enums.map((e) => ({ name: e.name, values: e.values })),
      table_groups: m.table_groups,
      text,
    },
  };
}

function relSymbol(r) {
  return { '*-1': '>', '1-*': '<', '1-1': '-', '*-*': '<>' }[r.kind] || '-';
}

function primaryKey(t) {
  const cols = t.columns.filter((c) => c.pk).map((c) => c.name);
  if (cols.length) return cols;
  const ix = t.indexes.find((i) => i.pk);
  return ix ? ix.columns : [];
}

/** [foreign-key side, referenced side] of a ref. The "*" end holds the key; 1-1 uses the first endpoint. */
function fkSide(r) {
  if (r.from.relation === '1' && r.to.relation === '*') return [r.to, r.from];
  return [r.from, r.to];
}

/** DBML -> SQL DDL. */
export function toSql(dbml, dialect = 'postgres') {
  const d = normalizeDialect(dialect, SQL_EXPORT_DIALECTS);
  checkInput(dbml);
  try {
    return { ok: true, dialect: d, sql: exporter.export(dbml, d), errors: [] };
  } catch (err) {
    return { ok: false, dialect: d, sql: null, errors: diagnostics(err) };
  }
}

/** SQL DDL (or schema.rb / JSON) -> DBML. */
export function fromSql(sql, dialect = 'postgres') {
  const d = normalizeDialect(dialect, SQL_IMPORT_DIALECTS);
  checkInput(sql, 'sql');
  try {
    return { ok: true, dialect: d, dbml: importer.import(sql, d), errors: [] };
  } catch (err) {
    return { ok: false, dialect: d, dbml: null, errors: diagnostics(err) };
  }
}

/** Re-print DBML in canonical form (round trip through the model). */
export function format(dbml) {
  checkInput(dbml);
  try {
    return { ok: true, dbml: exporter.export(dbml, 'dbml'), errors: [] };
  } catch (err) {
    return { ok: false, dbml: null, errors: diagnostics(err) };
  }
}

/* ------------------------------------------------------------- review -- */

const RESERVED = new Set([
  'all', 'and', 'any', 'as', 'asc', 'by', 'case', 'check', 'column', 'constraint', 'create', 'cross', 'current_date',
  'current_time', 'current_timestamp', 'current_user', 'default', 'delete', 'desc', 'distinct', 'drop', 'else', 'end',
  'except', 'exists', 'false', 'fetch', 'for', 'foreign', 'from', 'full', 'grant', 'group', 'having', 'in', 'index',
  'inner', 'insert', 'intersect', 'into', 'is', 'join', 'key', 'left', 'like', 'limit', 'not', 'null', 'offset', 'on',
  'or', 'order', 'outer', 'primary', 'references', 'right', 'select', 'session_user', 'table', 'then', 'to', 'true',
  'union', 'unique', 'update', 'user', 'using', 'values', 'when', 'where', 'with',
]);

/** Every rule the review runs: id, severity, what it means. Single source for API, MCP, CLI and the docs page. */
export const RULES = [
  { id: 'missing_primary_key', severity: 'error', description: 'A table has no primary key (no [pk] column and no pk index).' },
  { id: 'ref_target_not_unique', severity: 'error', description: 'A ref points at columns that are not a primary key or unique, so the foreign key cannot be created.' },
  { id: 'fk_type_mismatch', severity: 'warning', description: 'A foreign key column type differs from the column it references.' },
  { id: 'unindexed_foreign_key', severity: 'warning', description: 'A foreign key column is not the leading column of any index or the primary key; joins and cascading deletes scan the table.' },
  { id: 'nullable_foreign_key', severity: 'warning', description: 'A foreign key column allows NULL. Fine for an optional relationship; otherwise add [not null].' },
  { id: 'many_to_many_ref', severity: 'warning', description: 'A many-to-many ref (<>) needs a junction table in SQL; model it explicitly.' },
  { id: 'duplicate_index', severity: 'warning', description: 'Two indexes on the same table cover the same columns in the same order.' },
  { id: 'reserved_word', severity: 'warning', description: 'A table or column is named with an SQL reserved word and needs quoting everywhere.' },
  { id: 'float_for_money', severity: 'warning', description: 'A money-like column (price, amount, total, balance, cost) uses a floating-point type; use decimal/numeric or integer cents.' },
  { id: 'varchar_without_length', severity: 'warning', description: 'MySQL and SQL Server need a length on varchar.' },
  { id: 'table_naming_inconsistent', severity: 'info', description: 'Table names mix naming styles (snake_case, camelCase, PascalCase) or singular and plural.' },
  { id: 'column_naming_inconsistent', severity: 'info', description: 'Column names mix naming styles across the schema.' },
  { id: 'redundant_index', severity: 'info', description: 'An index is a leading prefix of another index on the same table.' },
  { id: 'possible_missing_ref', severity: 'info', description: 'A column named like <table>_id matches a table but has no ref.' },
  { id: 'isolated_table', severity: 'info', description: 'A table has no refs in or out while the schema has other tables.' },
  { id: 'missing_timestamps', severity: 'info', description: 'A table has no created_at/updated_at style column.' },
  { id: 'unused_enum', severity: 'info', description: 'An enum is declared but no column uses it.' },
  { id: 'wide_table', severity: 'info', description: 'A table has more than 40 columns.' },
];
const SEVERITY = Object.fromEntries(RULES.map((r) => [r.id, r.severity]));
const WEIGHT = { error: 15, warning: 5, info: 1 };

function style(name) {
  if (/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(name)) return 'snake_case';
  if (/^[a-z][a-z0-9]*$/.test(name)) return 'lower';
  if (/^[a-z][a-z0-9]*([A-Z][a-z0-9]*)+$/.test(name)) return 'camelCase';
  if (/^[A-Z][a-z0-9]*([A-Z][a-z0-9]*)*$/.test(name)) return 'PascalCase';
  if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/.test(name)) return 'UPPER_CASE';
  return 'other';
}

function mixedStyles(names) {
  const counts = {};
  let lower = 0;
  for (const n of names) {
    const s = style(n);
    // A single lowercase word fits snake_case and camelCase alike, but not PascalCase or UPPER_CASE.
    if (s === 'lower') lower++;
    else counts[s] = (counts[s] || 0) + 1;
  }
  if (lower && (counts.PascalCase || counts.UPPER_CASE)) counts['lowercase'] = lower;
  return Object.keys(counts).length > 1 ? counts : null;
}

const baseName = (t) => t.split('.').pop();
const isPlural = (n) => /[^s]s$/i.test(n) || /ies$/i.test(n);

const TYPE_ALIASES = {
  int: 'integer', int4: 'integer', integer: 'integer', serial: 'integer', serial4: 'integer',
  bigint: 'bigint', int8: 'bigint', bigserial: 'bigint', serial8: 'bigint',
  smallint: 'smallint', int2: 'smallint', smallserial: 'smallint',
  varchar: 'varchar', 'character varying': 'varchar', text: 'text', string: 'varchar',
  uuid: 'uuid', char: 'char', character: 'char',
};
const canonType = (t) => {
  const x = String(t || '').toLowerCase().replace(/\(.*\)$/, '').trim();
  return TYPE_ALIASES[x] || x;
};

/**
 * Deterministic schema review. Returns findings with rule, severity, message,
 * table/column and line, plus a 0-100 score (100 = nothing found).
 */
export function review(dbml, { rules: only = null } = {}) {
  const p = parse(dbml);
  if (!p.valid) return { valid: false, errors: p.errors, score: null, findings: [], counts: null };
  const m = p.model;
  const findings = [];
  const add = (rule, message, at = {}) => {
    if (only && !only.includes(rule)) return;
    findings.push({ rule, severity: SEVERITY[rule], message, table: at.table ?? null, column: at.column ?? null, line: at.line ?? null, column_number: at.col ?? null });
  };
  const byName = new Map(m.tables.map((t) => [t.name, t]));
  const dbType = String(m.project?.database_type || '').toLowerCase();

  // Tables
  const usedEnums = new Set();
  for (const t of m.tables) {
    const pk = primaryKey(t);
    if (!pk.length) {
      const hint = t.columns.some((c) => c.name === 'id') ? " It has an 'id' column: mark it [pk]." : '';
      add('missing_primary_key', `Table ${t.name} has no primary key.${hint}`, { table: t.name, line: t.line, col: t.column });
    }
    if (RESERVED.has(baseName(t.name).toLowerCase())) {
      add('reserved_word', `Table name "${t.name}" is an SQL reserved word.`, { table: t.name, line: t.line, col: t.column });
    }
    for (const c of t.columns) {
      if (RESERVED.has(c.name.toLowerCase())) {
        add('reserved_word', `Column ${t.name}.${c.name} is an SQL reserved word.`, { table: t.name, column: c.name, line: c.line, col: c.column });
      }
      const ty = c.type.toLowerCase();
      if (/(^|_)(price|amount|total|balance|cost|fee|salary|subtotal)(_|$)|(price|amount|cost)$/i.test(c.name) && /^(float|float4|float8|double|double precision|real)\b/.test(ty)) {
        add('float_for_money', `${t.name}.${c.name} stores money as ${c.type}; use decimal/numeric or integer cents.`, { table: t.name, column: c.name, line: c.line, col: c.column });
      }
      if ((dbType.includes('mysql') || dbType.includes('sql server') || dbType.includes('mssql')) && /^n?varchar$/.test(ty)) {
        add('varchar_without_length', `${t.name}.${c.name} is varchar with no length, which ${m.project.database_type} requires.`, { table: t.name, column: c.name, line: c.line, col: c.column });
      }
      for (const e of m.enums) if (baseName(e.name) === baseName(c.type) || e.name === c.type) usedEnums.add(e.name);
    }
    const names = t.columns.map((c) => c.name.toLowerCase());
    if (!names.some((n) => /^(created|inserted|added)(_at|_on|at|on)?$|^created_?(date|time)$|^createdat$/.test(n) || /^(updated|modified)(_at|_on|at|on)?$/.test(n))) {
      add('missing_timestamps', `Table ${t.name} has no created_at/updated_at column.`, { table: t.name, line: t.line, col: t.column });
    }
    if (t.columns.length > 40) add('wide_table', `Table ${t.name} has ${t.columns.length} columns.`, { table: t.name, line: t.line, col: t.column });

    // Indexes: duplicates and prefixes
    const ixs = t.indexes.map((ix) => ({ ...ix, key: ix.columns.join(',') }));
    if (pk.length) ixs.push({ name: 'primary key', columns: pk, key: pk.join(','), pk: true, unique: true, line: t.line, column: t.column, implicit: true });
    for (let i = 0; i < ixs.length; i++) {
      for (let j = 0; j < ixs.length; j++) {
        if (i === j) continue;
        const a = ixs[i];
        const b = ixs[j];
        if (a.implicit) continue;
        if (a.key === b.key && (j < i || b.implicit)) {
          if (a.unique && !b.unique) continue;
          add('duplicate_index', `Index ${a.name || '(' + a.key + ')'} on ${t.name} duplicates ${b.name || '(' + b.key + ')'}.`, { table: t.name, line: a.line, col: a.column });
          break;
        }
        if (!a.unique && b.columns.length > a.columns.length && a.columns.every((col, k) => b.columns[k] === col)) {
          add('redundant_index', `Index ${a.name || '(' + a.key + ')'} on ${t.name} is a prefix of ${b.name || '(' + b.key + ')'}.`, { table: t.name, line: a.line, col: a.column });
          break;
        }
      }
    }
  }

  // Refs
  const touched = new Set();
  const refCols = new Set();
  for (const r of m.refs) {
    touched.add(r.from.table);
    touched.add(r.to.table);
    if (r.kind === '*-*') {
      add('many_to_many_ref', `Ref ${r.from.table}.${r.from.columns.join(',')} <> ${r.to.table}.${r.to.columns.join(',')} is many-to-many; add a junction table.`, { table: r.from.table, line: r.line, col: r.column });
      continue;
    }
    const [fk, target] = fkSide(r);
    const fkT = byName.get(fk.table);
    const tgT = byName.get(target.table);
    if (!fkT || !tgT) continue;
    for (const col of fk.columns) refCols.add(`${fk.table}.${col}`);
    const tgPk = primaryKey(tgT);
    const tgUnique =
      (tgPk.length === target.columns.length && tgPk.every((c) => target.columns.includes(c))) ||
      (target.columns.length === 1 && tgT.columns.find((c) => c.name === target.columns[0])?.unique) ||
      tgT.indexes.some((ix) => (ix.unique || ix.pk) && ix.columns.length === target.columns.length && ix.columns.every((c) => target.columns.includes(c)));
    if (!tgUnique) {
      add('ref_target_not_unique', `${fk.table}.${fk.columns.join(',')} references ${target.table}.${target.columns.join(',')}, which is not a primary key or unique.`, { table: target.table, column: target.columns.join(','), line: r.line, col: r.column });
    }
    fk.columns.forEach((col, i) => {
      const fc = fkT.columns.find((c) => c.name === col);
      const tc = tgT.columns.find((c) => c.name === target.columns[i]);
      if (!fc) return;
      if (tc && canonType(fc.type) !== canonType(tc.type)) {
        add('fk_type_mismatch', `${fk.table}.${col} is ${fc.type} but references ${target.table}.${tc.name} (${tc.type}).`, { table: fk.table, column: col, line: fc.line, col: fc.column });
      }
      if (!fc.not_null) {
        add('nullable_foreign_key', `${fk.table}.${col} references ${target.table} and allows NULL. Add [not null] unless the relation is optional.`, { table: fk.table, column: col, line: fc.line, col: fc.column });
      }
    });
    // Index coverage: the fk columns must be a leading prefix of some index or the pk.
    const fkPk = primaryKey(fkT);
    const candidates = [fkPk, ...fkT.indexes.map((ix) => ix.columns)].filter((c) => c.length);
    const covered = candidates.some((cols) => fk.columns.every((col, k) => cols[k] === col)) ||
      (fk.columns.length === 1 && fkT.columns.find((c) => c.name === fk.columns[0])?.unique);
    if (!covered) {
      const fc = fkT.columns.find((c) => c.name === fk.columns[0]);
      add('unindexed_foreign_key', `${fk.table}.${fk.columns.join(',')} references ${target.table} but no index starts with it.`, { table: fk.table, column: fk.columns.join(','), line: fc?.line ?? r.line, col: fc?.column ?? r.column });
    }
  }

  // Columns that look like keys with no ref
  const tableByBase = new Map();
  for (const t of m.tables) {
    const b = baseName(t.name).toLowerCase();
    tableByBase.set(b, t);
    tableByBase.set(b.replace(/ies$/, 'y'), t);
    tableByBase.set(b.replace(/s$/, ''), t);
  }
  for (const t of m.tables) {
    for (const c of t.columns) {
      const mm = /^(.+?)_?id$/i.exec(c.name);
      if (!mm || c.pk || c.name.toLowerCase() === 'id' || refCols.has(`${t.name}.${c.name}`)) continue;
      const target = tableByBase.get(mm[1].toLowerCase().replace(/_$/, ''));
      if (target && target !== t) {
        add('possible_missing_ref', `${t.name}.${c.name} looks like a key to ${target.name} but has no ref.`, { table: t.name, column: c.name, line: c.line, col: c.column });
      }
    }
  }

  if (m.tables.length > 1) {
    for (const t of m.tables) {
      if (!touched.has(t.name)) add('isolated_table', `Table ${t.name} has no refs in or out.`, { table: t.name, line: t.line, col: t.column });
    }
  }
  for (const e of m.enums) {
    if (!usedEnums.has(e.name)) add('unused_enum', `Enum ${e.name} is not used by any column.`, { line: e.line, col: e.column });
  }

  // Naming consistency
  const tableNames = m.tables.map((t) => baseName(t.name));
  const tStyles = mixedStyles(tableNames);
  if (tStyles) add('table_naming_inconsistent', `Table names mix styles: ${Object.entries(tStyles).map(([k, v]) => `${v} ${k}`).join(', ')}.`);
  const multiWord = tableNames.filter((n) => n.length > 2);
  const plural = multiWord.filter(isPlural).length;
  if (plural && plural < multiWord.length && multiWord.length >= 3) {
    add('table_naming_inconsistent', `Table names mix singular and plural (${plural} plural, ${multiWord.length - plural} singular).`);
  }
  const cStyles = mixedStyles(m.tables.flatMap((t) => t.columns.map((c) => c.name)));
  if (cStyles) add('column_naming_inconsistent', `Column names mix styles: ${Object.entries(cStyles).map(([k, v]) => `${v} ${k}`).join(', ')}.`);

  const order = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || (a.line ?? 1e9) - (b.line ?? 1e9));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  const penalty = findings.reduce((n, f) => n + WEIGHT[f.severity], 0);
  const score = Math.max(0, Math.round(100 - (penalty * 100) / (penalty + Math.max(20, m.tables.length * 8))));
  return { valid: true, errors: [], score, counts, findings };
}
