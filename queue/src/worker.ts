import { mkdir, mkdtemp, rm, statfs } from 'node:fs/promises';
import { cpus, hostname, totalmem, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALLOWED_FORMATS, PRESETS, PROTOCOL, findPreset, presetId } from './presets.ts';
import { scrub, sleep } from './util.ts';

export interface WorkerOpts {
  url: string;
  token: string;
  /** This machine's own slot limit. The coordinator also enforces the enrolled ceiling. */
  slots?: number;
  /** FFmpeg threads per slot. */
  threads?: number;
  /** Optional address-space limit per transcode, enforced with prlimit when present. */
  memoryMb?: number;
  tmpDir?: string;
  pollMs?: number;
  ffmpeg?: string;
  ffprobe?: string;
  log?: (line: string) => void;
}

class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}
class JobError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

interface Active {
  lease: any;
  abort: AbortController;
  reason?: string;
  lastRenew: number;
  progress: number;
  stage: string;
}

const PLAYLIST_RE = /^﻿?\s*(#EXTM3U|ffconcat|<\?xml|<MPD|<smil|<asx|\[playlist\]|v=0)/i;

async function md5File(path: string): Promise<string> {
  const h = new Bun.CryptoHasher('md5');
  for await (const chunk of Bun.file(path).stream() as unknown as AsyncIterable<Uint8Array>) h.update(chunk);
  return h.digest('hex');
}

export async function runWorker(opts: WorkerOpts) {
  const base = opts.url.replace(/\/+$/, '');
  const slots = Math.max(0, opts.slots ?? 1);
  const threads = Math.max(1, opts.threads ?? 1);
  const pollMs = opts.pollMs ?? 2000;
  const ffmpeg = opts.ffmpeg ?? 'ffmpeg';
  const ffprobe = opts.ffprobe ?? 'ffprobe';
  const log = opts.log ?? ((l: string) => console.log(`[worker] ${l}`));
  const tmpRoot = opts.tmpDir ?? join(tmpdir(), 'c0q-worker');
  const active = new Map<string, Active>();
  let draining = false;
  let stopped = false;
  let leaseSeconds = 90;
  let renewSeconds = 20;

  async function api(path: string, body: unknown): Promise<any> {
    const r = await fetch(`${base}/v1/worker/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new ApiError(r.status, j?.error?.code ?? `http_${r.status}`, j?.error?.message ?? `HTTP ${r.status}`);
    return j;
  }

  async function exec(cmd: string[], signal?: AbortSignal, onStdoutLine?: (l: string) => void, timeoutMs?: number) {
    const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
    let timedOut = false;
    const kill = () => {
      try {
        proc.kill('SIGKILL');
      } catch {}
    };
    const timer = timeoutMs ? setTimeout(() => ((timedOut = true), kill()), timeoutMs) : null;
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    let out = '';
    const readOut = (async () => {
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        const text = dec.decode(chunk, { stream: true });
        if (onStdoutLine) {
          buf += text;
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          lines.forEach(onStdoutLine);
        } else if (out.length < 4_000_000) out += text;
      }
    })();
    let err = '';
    const readErr = (async () => {
      const dec = new TextDecoder();
      for await (const chunk of proc.stderr as unknown as AsyncIterable<Uint8Array>) err = (err + dec.decode(chunk, { stream: true })).slice(-4000);
    })();
    const code = await proc.exited;
    await Promise.all([readOut, readErr]);
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', kill);
    return { code, out, err, timedOut };
  }

  async function probe(path: string, signal?: AbortSignal) {
    const r = await exec([ffprobe, '-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', path], signal, undefined, 60_000);
    if (r.code !== 0) return null;
    try {
      return JSON.parse(r.out);
    } catch {
      return null;
    }
  }

  const prefix: string[] = [];
  if (Bun.which('nice')) prefix.push('nice', '-n', '10');
  if (opts.memoryMb && Bun.which('prlimit')) prefix.push('prlimit', `--as=${opts.memoryMb * 1024 * 1024}`);

  async function process(job: Active): Promise<void> {
    const { lease } = job;
    const signal = job.abort.signal;
    const preset = findPreset(lease.preset.name, lease.preset.version);
    if (!preset) throw new JobError('unsupported_preset', `this worker does not carry preset ${presetId(lease.preset)}`);
    const timings: Record<string, number> = {};
    await mkdir(tmpRoot, { recursive: true });
    const dir = await mkdtemp(join(tmpRoot, 'job-'));
    const src = join(dir, 'source');
    const dst = join(dir, `output.${preset.ext}`);
    try {
      // Temporary disk for the input, the output and headroom.
      const fs = await statfs(dir);
      if (fs.bavail * fs.bsize < lease.input.size_bytes * 3 + 200 * 1024 * 1024) {
        throw new JobError('insufficient_disk', 'not enough temporary disk on this worker');
      }

      job.stage = 'downloading';
      let t = performance.now();
      const res = await fetch(lease.input.url, { signal }).catch((e) => {
        throw new JobError('input_download_failed', scrub(e?.message));
      });
      if (!res.ok || !res.body) throw new JobError('input_download_failed', `storage answered ${res.status}`);
      const writer = Bun.file(src).writer();
      const hasher = new Bun.CryptoHasher('md5');
      let got = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        hasher.update(chunk);
        writer.write(chunk);
        got += chunk.byteLength;
        await writer.flush();
      }
      await writer.end();
      if (got !== lease.input.size_bytes || hasher.digest('hex') !== lease.input.md5) {
        throw new JobError('input_mismatch', 'downloaded input does not match its recorded size and md5');
      }
      timings.download_ms = Math.round(performance.now() - t);

      job.stage = 'probing';
      t = performance.now();
      const head = await Bun.file(src).slice(0, 1024).text().catch(() => '');
      if (PLAYLIST_RE.test(head)) throw new JobError('unsupported_input', 'playlists and stream descriptions are not accepted; upload the media file itself');
      const info = await probe(src, signal);
      if (signal.aborted) return;
      const streams: any[] = info?.streams ?? [];
      if (!info || !streams.length) throw new JobError('corrupt_input', 'the file could not be read as media');
      const formats = String(info.format?.format_name ?? '').split(',');
      if (!formats.some((f) => ALLOWED_FORMATS.includes(f))) {
        throw new JobError('unsupported_input', `container ${info.format?.format_name ?? 'unknown'} is not supported`);
      }
      if (!streams.some((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1)) {
        throw new JobError('unsupported_input', 'the file has no video stream');
      }
      const duration = Number(info.format?.duration) || 0;
      timings.probe_ms = Math.round(performance.now() - t);

      job.stage = 'transcoding';
      t = performance.now();
      let lastReport = 0;
      const run = await exec(
        [
          ...prefix, ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
          '-protocol_whitelist', 'file', '-threads', String(threads), '-i', src,
          ...preset.args, '-threads', String(threads), '-progress', 'pipe:1', dst,
        ],
        signal,
        (line) => {
          const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
          if (!m || !duration) return;
          job.progress = Math.max(job.progress, Math.min(0.99, Number(m[1]) / 1e6 / duration));
          // Progress goes out on its own, apart from lease renewal.
          if (performance.now() - lastReport > 5000) {
            lastReport = performance.now();
            api('progress', { attempt_id: lease.attempt_id, token: lease.token, progress: job.progress, stage: job.stage }).catch(() => {});
          }
        },
        lease.limits.max_runtime_seconds * 1000,
      );
      if (signal.aborted) return;
      if (run.timedOut) throw new JobError('timeout', `transcode exceeded the ${lease.limits.max_runtime_seconds} second limit`);
      if (run.code !== 0) {
        const tail = scrub(run.err, 600).replaceAll(dir, '');
        const corrupt = /Invalid data found when processing input|moov atom not found|could not find codec parameters|does not contain any stream|Output file .* does not contain|Error opening input/i.test(run.err);
        throw new JobError(corrupt ? 'corrupt_input' : 'transcode_failed', tail || `ffmpeg exited ${run.code}`);
      }
      timings.exec_ms = Math.round(performance.now() - t);

      // Verify the result: decodable media that matches the preset.
      const outInfo = await probe(dst, signal);
      const v = (outInfo?.streams ?? []).find((s: any) => s.codec_type === 'video');
      const a = (outInfo?.streams ?? []).find((s: any) => s.codec_type === 'audio');
      if (!v || v.codec_name !== preset.expect.vcodec || v.height !== preset.expect.height) {
        throw new JobError('output_verification_failed', 'output does not match the preset');
      }
      const media = {
        container: preset.ext, vcodec: v.codec_name, acodec: a?.codec_name ?? null, width: v.width, height: v.height,
        duration_seconds: Number(outInfo.format?.duration) || null, bit_rate: Number(outInfo.format?.bit_rate) || null,
      };

      job.stage = 'uploading';
      t = performance.now();
      const size = Bun.file(dst).size;
      const md5 = await md5File(dst);
      const up = await api('upload-url', { attempt_id: lease.attempt_id, token: lease.token });
      const put = await fetch(up.url, { method: 'PUT', body: Bun.file(dst), headers: { 'content-type': preset.contentType }, signal }).catch((e) => {
        throw new JobError('upload_failed', scrub(e?.message));
      });
      if (!put.ok) throw new JobError('upload_failed', `storage answered ${put.status}`);
      timings.upload_ms = Math.round(performance.now() - t);
      if (signal.aborted) return;

      // A lost response is replayed with the same result; the coordinator answers the same.
      const body = { attempt_id: lease.attempt_id, token: lease.token, size_bytes: size, md5, media, timings, bytes_in: got };
      for (let i = 0; ; i++) {
        try {
          await api('complete', body);
          log(`${lease.job_id} attempt ${lease.attempt_number}: succeeded (${timings.exec_ms} ms transcode)`);
          return;
        } catch (e) {
          if (e instanceof ApiError && e.status < 500) {
            log(`${lease.job_id} attempt ${lease.attempt_number}: completion not accepted (${e.code})`);
            return;
          }
          if (i >= 6 || signal.aborted) throw new JobError('complete_failed', 'coordinator unreachable at completion');
          await sleep(1000 * 2 ** i);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  function start(lease: any) {
    const job: Active = { lease, abort: new AbortController(), lastRenew: performance.now(), progress: 0, stage: 'starting' };
    active.set(lease.attempt_id, job);
    log(`${lease.job_id} attempt ${lease.attempt_number}: claimed (${presetId(lease.preset)})`);
    process(job)
      .catch(async (e) => {
        if (job.abort.signal.aborted) return;
        const code = e instanceof JobError ? e.code : 'worker_error';
        const message = scrub(e?.message ?? e, 600);
        log(`${lease.job_id} attempt ${lease.attempt_number}: failed (${code})`);
        await api('fail', { attempt_id: lease.attempt_id, token: lease.token, code, message }).catch(() => {});
      })
      .finally(() => {
        if (job.abort.signal.aborted) log(`${lease.job_id} attempt ${lease.attempt_number}: dropped (${job.reason})`);
        active.delete(lease.attempt_id);
      });
  }

  function drop(job: Active, reason: string) {
    job.reason = reason;
    job.abort.abort();
  }

  async function renewAll() {
    const list = [...active.values()];
    if (!list.length) return;
    try {
      const r = await api('renew', { leases: list.map((j) => ({ attempt_id: j.lease.attempt_id, token: j.lease.token, progress: j.progress })) });
      const now = performance.now();
      for (const x of r.leases ?? []) {
        const job = active.get(x.attempt_id);
        if (!job) continue;
        if (x.ok) job.lastRenew = now;
        else drop(job, x.reason ?? 'lease_lost'); // canceled or expired: stop and discard
      }
    } catch (e) {
      // Coordinator unreachable: keep working only while the lease can still be alive.
      for (const job of list) if (performance.now() - job.lastRenew > leaseSeconds * 1000) drop(job, 'lease expired while disconnected');
    }
  }

  // Enroll. An unsupported protocol version is refused here, before any work is leased.
  const ver = await exec([ffmpeg, '-version']).catch(() => null);
  if (!ver || ver.code !== 0) throw new Error(`${ffmpeg} not found; a worker needs ffmpeg and ffprobe`);
  let enrolled: any;
  for (let i = 0; ; i++) {
    try {
      enrolled = await api('enroll', {
        protocol: PROTOCOL,
        presets: PRESETS.map(presetId),
        slots,
        hardware: { host: hostname(), cpus: cpus().length, mem_gb: Math.round(totalmem() / 1024 ** 3), platform: `${globalThis.process.platform}/${globalThis.process.arch}`, threads_per_slot: threads, ffmpeg: ver.out.split('\n')[0]?.slice(0, 80) },
      });
      break;
    } catch (e) {
      if (e instanceof ApiError && e.status < 500) throw new Error(`enrollment refused: ${e.code}: ${e.message}`);
      if (i >= 30) throw new Error('coordinator unreachable');
      await sleep(Math.min(30_000, 1000 * 2 ** Math.min(i, 5)));
    }
  }
  leaseSeconds = enrolled.lease_seconds;
  renewSeconds = enrolled.renew_seconds;
  log(`enrolled as ${enrolled.name}: ${enrolled.slots} slot(s) (ceiling ${enrolled.slots_ceiling}), protocol ${enrolled.protocol}`);

  const renewTimer = setInterval(renewAll, renewSeconds * 1000);

  const done = (async () => {
    while (!stopped) {
      const free = enrolled.slots - active.size;
      if (!draining && free > 0) {
        try {
          const r = await api('claim', { free_slots: free });
          for (const lease of r.leases ?? []) start(lease);
          if (r.leases?.length && enrolled.slots - active.size > 0) continue;
        } catch (e) {
          if (e instanceof ApiError && e.status === 401) {
            log('token revoked; stopping');
            break;
          }
        }
      }
      if (draining && active.size === 0) break;
      await sleep(pollMs);
    }
    clearInterval(renewTimer);
  })();

  return {
    done,
    active: () => active.size,
    /** Drain: take no new claims, finish active jobs, then stop. */
    async drain() {
      draining = true;
      await api('drain', { draining: true }).catch(() => {});
      log(`draining: ${active.size} active job(s) will finish`);
      await done;
    },
    /** Stop at once, as a crash would: no renewals, no reports. */
    async kill() {
      stopped = true;
      clearInterval(renewTimer);
      for (const job of active.values()) drop(job, 'worker killed');
      await done;
    },
  };
}
