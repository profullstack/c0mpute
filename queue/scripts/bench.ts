#!/usr/bin/env bun
/**
 * Throughput benchmark for the pilot gates. Submits COUNT copies of one fixture as a group,
 * waits for it to finish and reports completed videos per hour with queue delay kept apart
 * from download, CPU and upload time. Change the number of workers or CLAIM_LIMIT between
 * runs; this script only measures.
 *
 *   C0Q_URL=... C0Q_KEY=... bun scripts/bench.ts --file fixture.mp4 --count 24 --label "4 workers"
 */
export {};

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const url = (process.env.C0Q_URL ?? '').replace(/\/+$/, '');
const key = process.env.C0Q_KEY ?? '';
const file = arg('file') ?? '';
const count = Number(arg('count', '12'));
const preset = arg('preset', 'h264-720p')!;
if (!url || !key || !file) throw new Error('set C0Q_URL and C0Q_KEY and pass --file');

async function req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(url + path, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${JSON.stringify(j)}`);
  return j;
}
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(p * xs.length) - 1)] ?? 0;
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
const inp = await req('POST', '/v1/inputs', { filename: file.split('/').pop(), size_bytes: bytes.byteLength, md5: new Bun.CryptoHasher('md5').update(bytes).digest('hex') });
if (!(await fetch(inp.upload.url, { method: 'PUT', body: bytes as any })).ok) throw new Error('upload failed');
await req('POST', `/v1/inputs/${inp.input_id}/finalize`);

const t0 = Date.now();
const g = await req('POST', '/v1/groups', { name: `bench ${arg('label', '')}`.trim(), jobs: Array.from({ length: count }, () => ({ input_id: inp.input_id, preset })) }, { 'idempotency-key': `bench-${t0}-${Math.random().toString(36).slice(2)}` });
let view: any;
for (;;) {
  view = await req('GET', `/v1/groups/${g.id}`);
  if (view.done) break;
  await Bun.sleep(1000);
}
// Wall time from submission to the last commit, as the coordinator recorded it.
const last = Math.max(...view.jobs.map((j: any) => new Date(j.finished_at).getTime()));
const wall = (last - new Date(view.created_at).getTime()) / 1000;
const rows: any[] = [];
for (const j of view.jobs) {
  const { attempts } = await req('GET', `/v1/jobs/${j.id}/attempts`);
  const a = attempts.find((x: any) => x.state === 'succeeded');
  if (a) rows.push({ queue: (new Date(a.claimed_at).getTime() - new Date(j.created_at).getTime()) / 1000, worker: a.worker_id, ...a.timings });
}
console.log(JSON.stringify({
  label: arg('label', ''), group: g.id, preset, jobs: count, succeeded: view.counts.succeeded, failed: view.counts.failed,
  workers_used: new Set(rows.map((r) => r.worker)).size,
  wall_seconds: Math.round(wall * 10) / 10,
  videos_per_hour: Math.round((view.counts.succeeded / wall) * 3600),
  queue_delay_s: { avg: Math.round(avg(rows.map((r) => r.queue)) * 10) / 10, p95: Math.round(pct(rows.map((r) => r.queue), 0.95) * 10) / 10 },
  per_job_ms: { download: Math.round(avg(rows.map((r) => r.download_ms))), transcode: Math.round(avg(rows.map((r) => r.exec_ms))), upload: Math.round(avg(rows.map((r) => r.upload_ms))) },
  input_bytes: bytes.byteLength,
}, null, 2));
