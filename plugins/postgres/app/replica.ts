// c0mpute db read replica: a hot standby fed by the primary's HTTP API.
//
// App containers can reach the public gateway but not each other, so there is no TCP path for
// Postgres streaming replication between holders. This is log shipping over the door that
// already exists: the replica takes a base backup from the primary (pg_basebackup, served in
// ranges) and then pulls each finished WAL segment through `restore_command`. The primary
// closes its WAL segment every few seconds while there are writes, so a replica is normally
// a few seconds behind. Everything it replays is the primary's own WAL: same guarantees as a
// classic warm standby, read-only queries allowed (hot_standby).
//
//   bun replica.ts bootstrap        take a base backup into $PGDATA and make it a standby
//   bun replica.ts wal <file> <to>  restore_command: fetch one WAL segment (exit 1 = not yet)
//
// A replica that cannot continue (the segment it needs is gone, or the primary restarted from a
// snapshot and its history may differ) drops a flag file; server.ts then exits and the app
// runtime starts a fresh container, which bootstraps again.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const PRIMARY = (process.env.DB_PRIMARY_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.DB_TOKEN || '';
const PGDATA = process.env.PGDATA || '/data/pg';
const DIR = '/data/.replication';
const STATE = `${DIR}/replica.json`;
export const REBOOTSTRAP_FLAG = `${DIR}/rebootstrap`;
const CHUNK = 3 * 1024 * 1024; // under the gateway's response cap
const SEGMENT_RE = /^[0-9A-F]{24}$/;

async function call(path: string, init: RequestInit = {}, timeoutMs = 12_000): Promise<Response> {
  return fetch(`${PRIMARY}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.error(`[replica] ${m}`);

/** Fetch a ranged resource to the end. `total` comes back in the x-total header of each part. */
async function download(path: string, onPart: (b: Uint8Array) => void): Promise<number> {
  let offset = 0;
  for (;;) {
    let res: Response | null = null;
    for (let attempt = 0; attempt < 5 && !res; attempt++) {
      try {
        const r = await call(`${path}${path.includes('?') ? '&' : '?'}offset=${offset}&len=${CHUNK}`);
        if (r.ok) res = r;
        else if (r.status < 500) throw Object.assign(new Error(`${r.status}`), { status: r.status, body: await r.text() });
      } catch (e: any) {
        if (e?.status) throw e;
      }
      if (!res) await sleep(500 * (attempt + 1));
    }
    if (!res) throw new Error(`could not fetch ${path.split('?')[0]} at ${offset}`);
    const part = new Uint8Array(await res.arrayBuffer());
    const total = Number(res.headers.get('x-total') ?? NaN);
    onPart(part);
    offset += part.byteLength;
    if (!part.byteLength || !Number.isFinite(total) || offset >= total) return offset;
  }
}

async function bootstrap(): Promise<void> {
  if (!PRIMARY || !TOKEN) throw new Error('DB_PRIMARY_URL and DB_TOKEN are required for a replica');
  // The primary may still be starting, or failing over.
  let info: any = null;
  for (let i = 0; i < 150 && !info; i++) {
    try {
      const r = await call('/v1/replication/info');
      if (r.ok) info = await r.json();
      else if (r.status === 401 || r.status === 403) throw new Error(`the primary refused this replica's token (${r.status})`);
    } catch (e: any) {
      if (/refused/.test(String(e?.message))) throw e;
    }
    if (!info) await sleep(2000);
  }
  if (!info) throw new Error('the primary did not answer /v1/replication/info for 5 minutes');
  if (!info.enabled) throw new Error('the primary does not have replication on: redeploy it with DB_REPLICATION=1');
  log(`primary incarnation ${info.incarnation}, at ${info.segment}; taking a base backup`);

  const started = await call('/v1/replication/basebackup', { method: 'POST' }, 30_000);
  if (!started.ok) throw new Error(`base backup refused: ${started.status} ${await started.text()}`);
  let bb: any = await started.json();
  for (let i = 0; bb.state === 'running' && i < 900; i++) {
    await sleep(2000);
    const r = await call(`/v1/replication/basebackup/${bb.id}`).catch(() => null);
    if (r?.ok) bb = await r.json();
    else if (r && r.status === 404) throw new Error('the base backup vanished (the primary restarted); starting over');
  }
  if (bb.state !== 'ready') throw new Error(`base backup ${bb.state}: ${bb.error ?? 'timed out'}`);

  const tar = `${DIR}/base.tar`;
  mkdirSync(DIR, { recursive: true });
  rmSync(tar, { force: true });
  const got = await download(`/v1/replication/basebackup/${bb.id}/data`, (b) => appendFileSync(tar, b));
  if (got !== bb.bytes) throw new Error(`base backup is ${bb.bytes} bytes but ${got} arrived`);

  // Empty it rather than remove it: the directory itself belongs to a parent this user cannot write.
  mkdirSync(PGDATA, { recursive: true, mode: 0o700 });
  for (const f of readdirSync(PGDATA)) rmSync(`${PGDATA}/${f}`, { recursive: true, force: true });
  const x = Bun.spawnSync(['tar', '-xf', tar, '-C', PGDATA]);
  if (x.exitCode !== 0) throw new Error(`unpacking the base backup failed: ${x.stderr.toString().slice(0, 300)}`);
  rmSync(tar, { force: true });
  Bun.spawnSync(['chmod', '0700', PGDATA]);
  writeFileSync(`${PGDATA}/standby.signal`, '');
  writeFileSync(STATE, JSON.stringify({ incarnation: info.incarnation, primary: PRIMARY, at: new Date().toISOString() }));
  rmSync(REBOOTSTRAP_FLAG, { force: true });
  log(`base backup restored (${(got / 1048576).toFixed(1)} MiB); starting as a hot standby`);
}

/** restore_command. Exit 0 with the segment at `to`; anything else and Postgres asks again shortly. */
async function wal(file: string, to: string): Promise<number> {
  if (!SEGMENT_RE.test(file)) return 1; // timeline history and backup files: this setup has none
  const { incarnation } = JSON.parse(readFileSync(STATE, 'utf8'));
  const parts: Uint8Array[] = [];
  try {
    await download(`/v1/replication/${incarnation}/wal/${file}?gz=1`, (b) => parts.push(b));
  } catch (e: any) {
    if (e?.status === 404) return 1; // not finished on the primary yet
    if (e?.status === 409 || e?.status === 410) {
      // The primary restarted (its history may differ from what this replica replayed), or the
      // segment was recycled before this replica asked: start again from a fresh base backup.
      writeFileSync(REBOOTSTRAP_FLAG, `${e.status} ${String(e.body ?? '').slice(0, 200)}`);
      log(`cannot continue from ${file} (${e.status}); a fresh base backup is needed`);
    }
    return 1;
  }
  const gz = Buffer.concat(parts);
  const seg = gunzipSync(gz);
  if (seg.byteLength === 0 || seg.byteLength % (1024 * 1024) !== 0) return 1;
  const tmp = `${to}.c0q-part`;
  writeFileSync(tmp, seg);
  renameSync(tmp, to);
  return 0;
}

if (import.meta.main) {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'bootstrap') {
    try {
      await bootstrap();
    } catch (e: any) {
      log(`bootstrap failed: ${e?.message ?? e}`);
      process.exit(1);
    }
  } else if (cmd === 'wal' && a && b) {
    process.exit(existsSync(STATE) ? await wal(a, b).catch(() => 1) : 1);
  } else {
    console.error('usage: replica.ts bootstrap | wal <file> <to>');
    process.exit(64);
  }
}
