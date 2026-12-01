/**
 * The dbml runner: JSON lines in, JSON lines out, nothing else. Built into one
 * file (plugins/dbml/runner/dbml-runner.mjs) that every c0mpute node carries
 * inside its binary and runs with node or bun; c0mpute.com runs the same
 * engine to check nodes' answers.
 *
 *   in:  {"id": "dbml_x", "op": "review", "body": {"dbml": "Table t { id int [pk] }"}}
 *   out: {"id": "dbml_x", "status": 200, "ms": 3, "body_json": "{\"valid\":true,...}"}
 *
 * `body_json` is the answer as a string, so whatever carries it (the node, a
 * proxy) passes the exact bytes through and a re-run compares equal.
 * {"op": "hello"} answers the engine version and the ops. One line per job, in
 * order. A node keeps one runner open (loading the engine takes a second or
 * more); the runner exits when its input ends.
 */
import { ENGINE_VERSION, OPS, runOp } from './ops.js';

const MAX_LINE = 2 * 1024 * 1024;

function answer(line) {
  let job;
  try {
    job = JSON.parse(line);
  } catch {
    return { id: null, status: 400, ms: 0, body_json: JSON.stringify({ error: 'not a JSON line' }) };
  }
  const id = typeof job?.id === 'string' ? job.id.slice(0, 80) : null;
  if (job?.op === 'hello') {
    const runtime = typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.versions.node}`;
    return { id, status: 200, ms: 0, body_json: JSON.stringify({ engine: ENGINE_VERSION, ops: OPS, runtime }) };
  }
  const t = performance.now();
  const r = runOp(String(job?.op ?? ''), job?.body);
  return { id, status: r.status, ms: Math.round(performance.now() - t), body_json: JSON.stringify(r.body) };
}

function handle(line) {
  if (!line.trim()) return;
  const out = line.length > MAX_LINE ? { id: null, status: 413, ms: 0, body_json: JSON.stringify({ error: 'job is too large' }) } : answer(line);
  process.stdout.write(JSON.stringify(out) + '\n');
}

// Plain data/end events, not readline: bun's readline iterator never ends on EOF.
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    handle(line);
  }
  if (buf.length > MAX_LINE * 2) {
    buf = '';
    handle('x'.repeat(MAX_LINE + 1));
  }
});
process.stdin.on('end', () => {
  if (buf) handle(buf);
  process.stdout.write('', () => process.exit(0));
});
