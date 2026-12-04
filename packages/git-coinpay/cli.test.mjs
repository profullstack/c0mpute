import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, envelope } from './invoice.mjs';
test('CLI preview is offline and the real worker journal consumes only newly verified messages', () => {
  const temp = mkdtempSync(join(tmpdir(), 'cp-git-'));
  try {
    const cwd = join(temp, 'repo'),
      bin = join(temp, 'bin'),
      state = join(temp, 'local'),
      cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
    for (const d of [cwd, bin, state]) mkdirSync(d, { mode: 0o700 });
    const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim(),
      owner = 'a'.repeat(64),
      inbox = 'b'.repeat(64),
      payer = 'c'.repeat(64),
      actor = 'd'.repeat(64);
    const origin = 'c0mpute://' + owner + '/demo',
      cfg = config({ enabled: true, repository: origin, inbox }, origin);
    for (const args of [
      ['init', '-q'],
      ['remote', 'add', 'origin', origin],
    ])
      execFileSync(git, args, { cwd });
    mkdirSync(join(cwd, '.c0mpute'));
    writeFileSync(
      join(cwd, '.c0mpute/coinpay.json'),
      JSON.stringify({ enabled: true, repository: origin, inbox }),
    );
    execFileSync(git, ['add', '.'], { cwd });
    execFileSync(
      git,
      ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture'],
      { cwd },
    );
    // The signed remote and encrypted transport are fixtures. No network I/O, CoinPay calls or real DMs.
    writeFileSync(
      join(bin, 'git'),
      '#!/bin/sh\nif [ "$1" = "fetch" ]; then exec "$REAL_GIT" fetch --quiet . HEAD; fi\nexec "$REAL_GIT" "$@"\n',
      { mode: 0o700 },
    );
    writeFileSync(
      join(bin, 'c0mpute'),
      `#!/usr/bin/env node
const fs=require('node:fs'),a=process.argv.slice(2);if(process.env.COINPAY_API_KEY) process.exit(91);
if(a.join(' ')==='git key')console.log(process.env.OWNER);
else if(a[0]==='dm'&&a[1]==='read'&&a.includes('--personal')&&a.includes('--json')){
 const all=JSON.parse(fs.readFileSync(process.env.INBOX,'utf8'));const offset=a.includes('--after')?Number(a[a.indexOf('--after')+1]):all.length;
 const ms=all.slice(offset,offset+Number(a[a.indexOf('--limit')+1]));console.log(JSON.stringify({address:process.env.ADDR,total:all.length,next:offset+ms.length,messages:ms}));
}else if(a[0]==='dm'&&a[1]==='send')fs.appendFileSync(process.env.SENT,JSON.stringify(a.slice(2))+'\\n');
else process.exit(93);\n`,
      { mode: 0o700 },
    );
    const inboxFile = join(temp, 'inbox'),
      sent = join(temp, 'sent'),
      db = join(state, 'worker.sqlite'),
      nonce = '0'.repeat(32);
    const env = {
      ...process.env,
      REAL_GIT: git,
      OWNER: owner,
      ADDR: inbox,
      INBOX: inboxFile,
      SENT: sent,
      PATH: bin + delimiter + process.env.PATH,
      COINPAY_BUSINESS_ID: '01234567-0123-4123-8123-0123456789ab',
      COINPAY_API_KEY: 'fixture-only',
    };
    const run = (...a) => spawnSync(process.execPath, [cli, ...a], { cwd, env, encoding: 'utf8' });
    const cmd = '/coinpay create @' + payer + ' 1 USD "test" --dry-run',
      m = { id: 'a'.repeat(64), from: actor, text: envelope(cfg, nonce, cmd) };
    assert.equal(run('preview', cmd).status, 0);
    assert.equal(existsSync(sent), false);
    writeFileSync(inboxFile, JSON.stringify([m]));
    const init = run('init-worker', db);
    assert.equal(init.status, 0, init.stderr);
    assert.equal(run('tick', db).status, 0);
    assert.equal(existsSync(sent), false);
    writeFileSync(
      inboxFile,
      JSON.stringify([m, { ...m, id: 'b'.repeat(64), text: envelope(cfg, '1'.repeat(32), cmd) }]),
    );
    assert.equal(run('tick', db).status, 0);
    assert.equal(run('tick', db).status, 0);
    const replies = readFileSync(sent, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(replies.length, 1);
    assert.equal(replies[0][0], actor);
    assert.match(replies[0][1], /Preview only/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
