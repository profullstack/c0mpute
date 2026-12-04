#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync, chmodSync, lstatSync, existsSync } from 'node:fs';
import { resolve, dirname, relative, isAbsolute, sep } from 'node:path';
import { addr, command, config, envelope, resolvePayer } from './invoice.mjs';
import { cursor, ingest, journal, processOne, scopeId, start } from './worker.mjs';
const help = `c0mpute git coinpay preview|send '<slash command>' [32-hex request ID]
c0mpute git coinpay init-worker|tick /absolute/path/to/private/state.db
Run inside a c0mpute clone with an owner-published .c0mpute/coinpay.json.
Command: /coinpay create @<local contact or full payer DM address> 5 USD "docs review"`;
function run(bin, args, quiet = false) {
  const env = { ...process.env };
  delete env.COINPAY_API_KEY;
  delete env.COINPAY_BUSINESS_ID;
  try {
    return execFileSync(bin, args, {
      env,
      timeout: 90000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
      stdio: ['ignore', quiet ? 'ignore' : 'pipe', 'pipe'],
    })?.trim();
  } catch {
    throw Error(bin + ' operation failed. Check the installed version, identity and connectivity.');
  }
}
async function main([mode, value, requestId]) {
  if (!mode || ['-h', '--help', 'help'].includes(mode)) {
    console.log(help);
    return;
  }
  const origin = run('git', ['remote', 'get-url', 'origin']);
  if (!/^c0mpute:\/\/[0-9a-f]{64}\/[a-z0-9-]{1,59}$/.test(origin))
    throw Error('Expected a canonical c0mpute:// Git remote.');
  const worker = ['init-worker', 'tick'].includes(mode);
  // Read only the owner-signed default branch. No checkout, repo scripts or build action.
  if (worker) run('git', ['fetch', '--no-tags', '--no-recurse-submodules', 'origin', 'HEAD'], true);
  const cfg = config(
    JSON.parse(run('git', ['show', (worker ? 'FETCH_HEAD' : 'HEAD') + ':.c0mpute/coinpay.json'])),
    origin,
  );
  const send = (to, text) => run('c0mpute', ['dm', 'send', to, text], true);
  if (mode === 'send' || mode === 'preview') {
    value = resolvePayer(value, () => JSON.parse(run('c0mpute', ['dm', 'contacts', 'ls', '--json'])));
    const req = command(value, cfg.cap),
      nonce = requestId ?? randomBytes(16).toString('hex');
    const wire = envelope(cfg, nonce, value);
    if (mode === 'preview' || req.dry) {
      console.log('Local preview. No message or invoice sent.\n' + wire);
      return;
    }
    console.log(
      'Request ID ' + nonce + ' (reuse this ID with identical terms if delivery is uncertain).',
    );
    send(cfg.inbox, wire);
    console.log('Request sent to the repo inbox. Check your personal DMs for the result.');
    return;
  }
  if (!['init-worker', 'tick'].includes(mode) || !value || !isAbsolute(value)) throw Error(help);
  if (run('c0mpute', ['git', 'key']) !== cfg.owner)
    throw Error('Worker must be run by the repository owner.');
  const key = process.env.COINPAY_API_KEY,
    business = process.env.COINPAY_BUSINESS_ID;
  if (!key || !business || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(business))
    throw Error('Set the local CoinPay API key and business ID.');
  const path = resolve(realpathSync(dirname(value)), value.split(sep).pop());
  const rel = relative(realpathSync(run('git', ['rev-parse', '--show-toplevel'])), path);
  if (!rel.startsWith('..' + sep) && rel !== '..')
    throw Error('Store state outside the Git repository.');
  if ((lstatSync(dirname(path)).mode & 0o077) !== 0)
    throw Error('Use an owner-only state directory (chmod 700).');
  if (existsSync(path) && (!lstatSync(path).isFile() || lstatSync(path).nlink !== 1))
    throw Error('Expected a private regular state file.');
  process.umask(0o077);
  const db = journal(path);
  chmodSync(path, 0o600);
  try {
    const scope = scopeId(cfg, business);
    const offset = mode === 'tick' ? cursor(db, scope) : 0;
    const args = ['dm', 'read', '--personal', '--json', '--limit', mode === 'tick' ? '100' : '0'];
    if (mode === 'tick') args.push('--after', String(offset));
    const inbox = JSON.parse(run('c0mpute', args));
    if (!addr(inbox.address) || inbox.address !== cfg.inbox)
      throw Error('Personal inbox does not match the repo opt-in.');
    if (mode === 'init-worker') {
      start(db, scope, inbox.total);
      console.log('Worker initialized. Earlier messages will be skipped.');
      return;
    }
    ingest(db, scope, cfg, offset, inbox);
    let n = 0;
    while (n < 20 && (await processOne(db, cfg, { business, key, send }))) {
      n++;
    }
    console.log('Processed ' + n + ' invoice requests.');
  } finally {
    db.close();
  }
}
main(process.argv.slice(2)).catch((e) => {
  console.error(e instanceof SyntaxError ? 'Invalid repository or inbox data.' : e.message);
  process.exitCode = 1;
});
