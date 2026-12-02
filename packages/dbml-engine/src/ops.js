/**
 * One table of operations, the same on every surface: the node runner
 * (plugins/dbml/runner/dbml-runner.mjs, built from runner.js), c0mpute.com's
 * check and fallback, and tests. Each op takes a JSON body and answers
 * {status, body} exactly as dbml.db's HTTP API does: 200 with the result,
 * 422 when the schema does not parse (validate always answers 200), 400/413
 * for bad input.
 *
 * Deterministic: the same op and body always give the same answer, so any
 * node's result can be checked by running it again.
 */
import {
  fromSql, format, InputError, MAX_INPUT_BYTES, parse, review, RULES, summarize, toSql, validate,
  SQL_EXPORT_DIALECTS, SQL_IMPORT_DIALECTS,
} from './dbml.js';
import { scaffold, SCAFFOLD_TARGETS } from './scaffold.js';
import { SYNTAX } from './syntax.js';

export { MAX_INPUT_BYTES, RULES, SYNTAX, SQL_EXPORT_DIALECTS, SQL_IMPORT_DIALECTS, SCAFFOLD_TARGETS };

/** The engine's own version, reported by nodes and checked by c0mpute.com. */
export const ENGINE_VERSION = '1';

/** Ops that do work (billed per call on c0mpute.com). */
export const WORK_OPS = ['validate', 'parse', 'summary', 'review', 'format', 'dbml-to-sql', 'sql-to-dbml', 'scaffold'];
/** Static answers (free, never sent to a node). */
export const STATIC_OPS = ['rules', 'syntax'];
export const OPS = [...WORK_OPS, ...STATIC_OPS];

/** The input field each op reads (dbml.db also takes `input`). */
const FIELD = { 'sql-to-dbml': 'sql', scaffold: 'schema' };

const rulesOf = (b) => (Array.isArray(b.rules) ? b.rules.map(String) : b.rules ? String(b.rules).split(',') : null);

const RUN = {
  validate: (t) => validate(t),
  parse: (t) => parse(t),
  summary: (t) => summarize(t),
  review: (t, b) => review(t, { rules: rulesOf(b) }),
  format: (t) => format(t),
  'dbml-to-sql': (t, b) => toSql(t, b.dialect || 'postgres'),
  'sql-to-dbml': (t, b) => fromSql(t, b.dialect || 'postgres'),
  scaffold: (t, b) => scaffold(t, { from: b.from, target: b.target ?? b.dialect, name: b.name }),
};

/**
 * Run one op. Never throws: bad input is a 4xx answer, a bug is a 500.
 * `body` is the JSON body dbml.db would take ({dbml}, {sql}, {schema} or {input}, plus options).
 */
export function runOp(op, body) {
  if (op === 'rules') return { status: 200, body: RULES };
  if (op === 'syntax') return { status: 200, body: SYNTAX };
  const fn = RUN[op];
  if (!fn) return { status: 404, body: { error: `unknown op "${op}". One of: ${OPS.join(', ')}` } };
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const text = b[FIELD[op] ?? 'dbml'] ?? b.input;
  try {
    const out = fn(text, b);
    const failed = out.valid === false || out.ok === false;
    return { status: failed && op !== 'validate' ? 422 : 200, body: out };
  } catch (e) {
    if (e instanceof InputError) return { status: e.status, body: { error: e.message } };
    return { status: 500, body: { error: 'internal error' } };
  }
}
