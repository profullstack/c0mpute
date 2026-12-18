import { mkdir, mkdtemp, readdir, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { cpus, freemem, homedir, hostname, totalmem, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { BundleError, buildMaster, checkBundle } from './hls.ts';
import { ALLOWED_FORMATS, AUDIO_FORMATS, HLS_MASTER, OCR_MAX_PAGES, PROTOCOL, TTS_MAX_BYTES, WORKER_ENCODERS, WORKER_MODULES, WORKER_PROGRAMS, findPreset, hlsRenditionArgs, presetId, runnablePresets, type Preset } from './presets.ts';
import { ZipError, writeStoredZip } from './zip.ts';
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
  /** Carry only these presets (`name@version`), of those this machine's FFmpeg can run. */
  presets?: string[];
  log?: (line: string) => void;
}

/**
 * Where a worker finds its speech engines. By default the speech environment a c0mpute node
 * sets up (`c0mpute tts setup`, `c0mpute stt setup`); every part can be pointed elsewhere.
 *   C0Q_SPEECH_DIR     the environment's directory (default ~/.local/share/c0mpute/speech)
 *   C0Q_SPEECH_PYTHON  a Python that can `import piper` and `import faster_whisper`
 *   C0Q_PIPER_VOICE    a Piper voice (.onnx with its .onnx.json beside it)
 *   C0Q_WHISPER_MODEL  faster-whisper model name (default base)
 *   C0Q_WHISPER_DIR    where that model is kept; when set, nothing is downloaded
 */
export function speechConfig(env: Record<string, string | undefined> = globalThis.process.env) {
  const dir = env.C0Q_SPEECH_DIR ?? join(homedir(), '.local', 'share', 'c0mpute', 'speech');
  const own = join(dir, 'venv', 'bin', 'python');
  const voices = join(dir, 'models', 'piper');
  const found = existsSync(voices) ? readdirSync(voices).filter((n) => n.endsWith('.onnx')).sort()[0] : undefined;
  const models = join(dir, 'models', 'whisper');
  return {
    python: env.C0Q_SPEECH_PYTHON ?? (existsSync(own) ? own : 'python3'),
    voice: env.C0Q_PIPER_VOICE ?? (found ? join(voices, found) : ''),
    whisperModel: env.C0Q_WHISPER_MODEL ?? 'base',
    whisperDir: env.C0Q_WHISPER_DIR ?? (existsSync(models) ? models : ''),
  };
}

/** The Python modules of the speech environment that are usable here. Piper also needs a voice. */
export function speechModules(cfg = speechConfig()): string[] {
  return WORKER_MODULES.filter((m) => {
    if (m === 'piper' && !(cfg.voice && existsSync(cfg.voice))) return false;
    try {
      return Bun.spawnSync([cfg.python, '-c', `import ${m}`], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
    } catch {
      return false;
    }
  });
}

// Prints one JSON line about the audio, then one per phrase as it is recognized.
// The worker has already made the audio 16 kHz mono 16-bit WAV with FFmpeg, so the samples are
// read here directly: the recognizer's own decoder (PyAV) is never used, and its version never matters.
const STT_SCRIPT = `import json, sys, wave
import numpy as np
from faster_whisper import WhisperModel
wav, model, root, threads = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
with wave.open(wav, "rb") as f:
    assert f.getframerate() == 16000 and f.getnchannels() == 1 and f.getsampwidth() == 2, "expected 16 kHz mono 16-bit audio"
    audio = np.frombuffer(f.readframes(f.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
where = {"download_root": root, "local_files_only": True} if root else {}
m = WhisperModel(model, device="cpu", compute_type="int8", cpu_threads=threads, **where)
segments, info = m.transcribe(audio, vad_filter=True)
print(json.dumps({"language": info.language, "duration": info.duration}), flush=True)
for s in segments:
    print(json.dumps({"start": s.start, "end": s.end, "text": s.text.strip()}), flush=True)
`;

/** 3723.5 seconds as 01:02:03,500 (SRT) or 01:02:03.500 (WebVTT). */
export function stamp(seconds: number, sep: ',' | '.'): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)}${sep}${p(ms % 1000, 3)}`;
}

/** A transcript in the form a preset asks for. */
export function formatTranscript(ext: string, segs: { start: number; end: number; text: string }[]): string {
  if (ext === 'srt') return segs.map((s, i) => `${i + 1}\n${stamp(s.start, ',')} --> ${stamp(s.end, ',')}\n${s.text}\n`).join('\n');
  if (ext === 'vtt') return `WEBVTT\n\n${segs.map((s) => `${stamp(s.start, '.')} --> ${stamp(s.end, '.')}\n${s.text}\n`).join('\n')}`;
  return segs.map((s) => `${s.text}\n`).join('');
}

/** The encoders an FFmpeg build has, from `ffmpeg -encoders`. */
export function parseEncoders(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s[VAS][A-Z.]{5}\s+(\S+)/.exec(line);
    if (m && m[1] !== '=') out.push(m[1]!);
  }
  return out;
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

  async function exec(cmd: string[], signal?: AbortSignal, onStdoutLine?: (l: string) => void, timeoutMs?: number, stdinFile?: string) {
    const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe', stdin: stdinFile ? Bun.file(stdinFile) : 'ignore' });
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
    // An encoder's own banner (SVT-AV1 prints one at any log level) is not an error message.
    err = err.split('\n').filter((l) => !/^Svt\[(info|warn)\]/.test(l)).join('\n').trim();
    return { code, out, err, timedOut, killedBy: proc.signalCode ?? (code === 137 ? 'SIGKILL' : null) };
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

  const speech = speechConfig();
  const prefix: string[] = [];
  if (Bun.which('nice')) prefix.push('nice', '-n', '10');
  if (opts.memoryMb && Bun.which('prlimit')) prefix.push('prlimit', `--as=${opts.memoryMb * 1024 * 1024}`);

  /**
   * Encode an HLS ladder into `dir/hls`, check every playlist and segment, write the master
   * playlist and pack the bundle into one stored ZIP at `dst`. Returns what was made, or null
   * when the job was dropped meanwhile.
   */
  async function encodeBundle(
    preset: Preset, dir: string, dst: string,
    encode: (args: string[], share: (f: number) => number) => Promise<boolean>, signal: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const ladder = preset.renditions ?? [];
    const out = join(dir, 'hls');
    await mkdir(out);
    for (const [i, r] of ladder.entries()) {
      const done = await encode([...hlsRenditionArgs(r, out), join(out, `${r.height}p.m3u8`)], (f) => ((i + f) / ladder.length) * 0.97);
      if (!done) return null;
    }
    const list = async () => Promise.all((await readdir(out)).sort().map(async (name) => ({ name, size: (await stat(join(out, name))).size })));
    const text = (name: string) => Bun.file(join(out, name)).text();
    try {
      const before = await checkBundle(await list(), text, ladder, { master: false });
      let acodec: string | null = null;
      for (const r of before.renditions) {
        // The playlist is ours; the segment it starts with must be what the preset promises.
        const first = (await readdir(out)).filter((n) => n.startsWith(`${r.height}p-`)).sort()[0]!;
        const info = await probe(join(out, first), signal);
        if (signal.aborted) return null;
        const v = (info?.streams ?? []).find((s: any) => s.codec_type === 'video');
        if (!v || v.codec_name !== preset.expect.vcodec || v.width !== r.width || v.height !== r.height) {
          throw new JobError('output_verification_failed', `the ${r.height}p rendition does not match the preset`);
        }
        acodec = (info?.streams ?? []).find((s: any) => s.codec_type === 'audio')?.codec_name ?? acodec;
      }
      await writeFile(join(out, HLS_MASTER), buildMaster(before.renditions));
      const files = await list();
      const stats = await checkBundle(files, text, ladder);
      // Master first, then each rendition's playlist and segments in order.
      const rank = (n: string) => (n === HLS_MASTER ? '0' : `1${n.replace(/^(\d+)p/, (_, h) => h.padStart(5, '0'))}`);
      files.sort((a, b) => (rank(a.name) < rank(b.name) ? -1 : 1));
      await writeStoredZip(dst, files.map((f) => ({ name: f.name, path: join(out, f.name) })));
      const top = ladder[ladder.length - 1]!;
      return {
        container: 'hls', bundle: 'zip', entry: HLS_MASTER, vcodec: preset.expect.vcodec, acodec, width: top.width, height: top.height,
        duration_seconds: stats.duration_seconds, files: stats.files, segments: stats.segments, renditions: stats.renditions,
      };
    } catch (e) {
      if (e instanceof BundleError) throw new JobError('output_verification_failed', e.message);
      if (e instanceof ZipError) throw new JobError('bundle_too_large', e.message);
      throw e;
    }
  }

  /**
   * Read the text of an image, or of the first pages of a PDF, with Tesseract, into one text
   * file at `dst` (pages separated by a form feed). Returns what was made, or null when the job
   * was dropped meanwhile.
   */
  async function readDocument(src: string, dir: string, dst: string, deadline: number, limitSeconds: number, job: Active, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    const magic = new Uint8Array(await Bun.file(src).slice(0, 12).arrayBuffer());
    const sig = String.fromCharCode(...magic);
    const pdf = sig.startsWith('%PDF');
    const image = sig.startsWith('\x89PNG') || sig.startsWith('\xff\xd8\xff') || sig.startsWith('II*\0') || sig.startsWith('MM\0*') || (sig.startsWith('RIFF') && sig.slice(8, 12) === 'WEBP');
    if (!pdf && !image) throw new JobError('unsupported_input', 'upload a PNG, JPEG, TIFF or WebP image, or a PDF');
    const late = () => new JobError('timeout', `reading exceeded the ${limitSeconds} second limit`);
    const left = () => {
      const ms = deadline - performance.now();
      if (ms <= 0) throw late();
      return ms;
    };
    let pages = [src];
    if (pdf) {
      const out = join(dir, 'pages');
      await mkdir(out);
      const r = await exec([...prefix, 'pdftoppm', '-r', '200', '-png', '-f', '1', '-l', String(OCR_MAX_PAGES), src, join(out, 'page')], signal, undefined, left());
      if (signal.aborted) return null;
      if (r.timedOut) throw late();
      pages = (await readdir(out)).filter((n) => n.endsWith('.png')).sort().map((n) => join(out, n));
      if (r.code !== 0 || !pages.length) throw new JobError('corrupt_input', 'the PDF could not be read');
    }
    const texts: string[] = [];
    for (const [i, page] of pages.entries()) {
      const r = await exec([...prefix, 'env', `OMP_THREAD_LIMIT=${threads}`, 'tesseract', page, 'stdout', '-l', 'eng'], signal, undefined, left());
      if (signal.aborted) return null;
      if (r.timedOut) throw late();
      if (r.code !== 0) throw new JobError(pdf ? 'ocr_failed' : 'corrupt_input', scrub(r.err.slice(-400), 400).replaceAll(dir, '') || 'the image could not be read');
      texts.push(r.out.replace(/\f/g, '').trimEnd());
      job.progress = ((i + 1) / pages.length) * 0.97;
    }
    const text = `${texts.join('\n\f\n')}\n`;
    await Bun.write(dst, text);
    return { container: 'txt', source: pdf ? 'pdf' : 'image', pages: pages.length, characters: text.length, words: (text.match(/\S+/g) ?? []).length, language: 'eng' };
  }

  interface Run { src: string; dir: string; dst: string; deadline: number; limitSeconds: number; job: Active; signal: AbortSignal }
  /** Time left for a job, or the timeout error once there is none. */
  const remaining = (r: Run, what: string) => {
    const ms = r.deadline - performance.now();
    if (ms <= 0) throw new JobError('timeout', `${what} exceeded the ${r.limitSeconds} second limit`);
    return ms;
  };
  /** Turn a finished child process into nothing, or the error that says why it failed. */
  const ended = (r: Run, x: Awaited<ReturnType<typeof exec>>, what: string, code: string) => {
    if (x.timedOut) throw new JobError('timeout', `${what} exceeded the ${r.limitSeconds} second limit`);
    if (x.code !== 0 && x.killedBy && !x.err) throw new JobError('encoder_killed', `${what} was stopped by the system (${x.killedBy}), usually for lack of memory on this worker`);
    if (x.code !== 0) throw new JobError(code, scrub(x.err.slice(-600), 600).replaceAll(r.dir, '') || `${what} failed`);
  };

  /** Speech to text: the audio as 16 kHz mono, faster-whisper over it, one transcript at `dst`. */
  async function transcribe(preset: Preset, r: Run): Promise<Record<string, unknown> | null> {
    const wav = join(r.dir, 'speech.wav');
    const cut = await exec([...prefix, ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-i', r.src, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], r.signal, undefined, remaining(r, 'transcription'));
    if (r.signal.aborted) return null;
    ended(r, cut, 'transcription', 'transcode_failed');
    const script = join(r.dir, 'stt.py');
    await Bun.write(script, STT_SCRIPT);
    let info: { language: string; duration: number } | null = null;
    const segs: { start: number; end: number; text: string }[] = [];
    const x = await exec([speech.python, script, wav, speech.whisperModel, speech.whisperDir, String(threads)], r.signal, (line) => {
      let o: any;
      try {
        o = JSON.parse(line);
      } catch {
        return;
      }
      if (!info) info = o;
      else if (typeof o.text === 'string') {
        if (o.text) segs.push(o);
        if (info.duration > 0) r.job.progress = Math.max(r.job.progress, Math.min(0.97, o.end / info.duration));
      }
    }, remaining(r, 'transcription'));
    if (r.signal.aborted) return null;
    ended(r, x, 'transcription', 'stt_failed');
    const heard = info as { language: string; duration: number } | null;
    if (!heard) throw new JobError('stt_failed', 'the recognizer said nothing about this audio');
    const text = formatTranscript(preset.ext, segs);
    await Bun.write(r.dst, text);
    return {
      container: preset.ext, language: heard.language, duration_seconds: Math.round(heard.duration * 1000) / 1000, segments: segs.length,
      words: segs.reduce((n, s) => n + (s.text.match(/\S+/g) ?? []).length, 0), characters: text.length, model: `faster-whisper ${speech.whisperModel}`,
    };
  }

  /** Text to speech: a plain text file read aloud by Piper, one audio file at `dst`. */
  async function speak(preset: Preset, r: Run): Promise<Record<string, unknown> | null> {
    const raw = await Bun.file(r.src).bytes();
    if (raw.byteLength > TTS_MAX_BYTES) throw new JobError('unsupported_input', `the text is longer than ${TTS_MAX_BYTES / 1000} kB`);
    let text = '';
    try {
      if (raw.includes(0)) throw new Error('binary');
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      throw new JobError('unsupported_input', 'upload a plain text file (UTF-8)');
    }
    if (!text.trim()) throw new JobError('unsupported_input', 'the file has no text in it');
    const wav = preset.ext === 'wav' ? r.dst : join(r.dir, 'speech.wav');
    const said = await exec([...prefix, speech.python, '-m', 'piper', '-m', speech.voice, '-f', wav], r.signal, undefined, remaining(r, 'speech'), r.src);
    if (r.signal.aborted) return null;
    ended(r, said, 'speech', 'tts_failed');
    if (wav !== r.dst) {
      const enc = await exec([...prefix, ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', wav, '-c:a', 'libmp3lame', '-b:a', '128k', r.dst], r.signal, undefined, remaining(r, 'speech'));
      if (r.signal.aborted) return null;
      ended(r, enc, 'speech', 'transcode_failed');
    }
    const info = await probe(r.dst, r.signal);
    const a = (info?.streams ?? []).find((s: any) => s.codec_type === 'audio');
    if (!a || a.codec_name !== preset.expect.acodec || !(Number(info.format?.duration) > 0)) throw new JobError('output_verification_failed', 'output does not match the preset');
    return {
      container: preset.ext, vcodec: null, acodec: a.codec_name, duration_seconds: Number(info.format.duration), characters: text.length,
      voice: basename(speech.voice).replace(/\.onnx$/, ''),
    };
  }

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
      if (fs.bavail * fs.bsize < lease.input.size_bytes * preset.diskFactor + 200 * 1024 * 1024) {
        throw new JobError('insufficient_disk', 'not enough temporary disk on this worker');
      }
      // Better to hand the job back than to be killed halfway through it.
      if (preset.minMemoryMb && freemem() < preset.minMemoryMb * 1024 * 1024) {
        throw new JobError('insufficient_memory', `this worker has less than the ${preset.minMemoryMb} MiB free that ${presetId(preset)} needs right now`);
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
      let duration = 0;
      if (preset.input === 'video' || preset.input === 'audio') {
        const info = await probe(src, signal);
        if (signal.aborted) return;
        const streams: any[] = info?.streams ?? [];
        if (!info || !streams.length) throw new JobError('corrupt_input', 'the file could not be read as media');
        const formats = String(info.format?.format_name ?? '').split(',');
        const accepted = preset.input === 'audio' ? [...ALLOWED_FORMATS, ...AUDIO_FORMATS] : ALLOWED_FORMATS;
        if (!formats.some((f) => accepted.includes(f))) {
          throw new JobError('unsupported_input', `container ${info.format?.format_name ?? 'unknown'} is not supported`);
        }
        if (preset.input === 'audio') {
          if (!streams.some((s) => s.codec_type === 'audio')) throw new JobError('unsupported_input', 'the file has no audio track');
        } else if (!streams.some((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1)) {
          throw new JobError('unsupported_input', 'the file has no video stream');
        }
        duration = Number(info.format?.duration) || 0;
      }
      timings.probe_ms = Math.round(performance.now() - t);

      job.stage = 'transcoding';
      t = performance.now();
      const deadline = performance.now() + lease.limits.max_runtime_seconds * 1000;
      let lastReport = 0;
      /** One FFmpeg pass over the source. `share` maps its own 0..1 progress onto the job's. */
      const encode = async (args: string[], share: (f: number) => number) => {
        const left = deadline - performance.now();
        if (left <= 0) throw new JobError('timeout', `transcode exceeded the ${lease.limits.max_runtime_seconds} second limit`);
        const run = await exec(
          [
            ...prefix, ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
            '-protocol_whitelist', 'file', '-threads', String(threads), '-i', src,
            ...args.slice(0, -1), '-threads', String(threads), '-progress', 'pipe:1', args[args.length - 1]!,
          ],
          signal,
          (line) => {
            const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
            if (!m || !duration) return;
            job.progress = Math.max(job.progress, Math.min(0.99, share(Math.min(1, Number(m[1]) / 1e6 / duration))));
            // Progress goes out on its own, apart from lease renewal.
            if (performance.now() - lastReport > 5000) {
              lastReport = performance.now();
              api('progress', { attempt_id: lease.attempt_id, token: lease.token, progress: job.progress, stage: job.stage }).catch(() => {});
            }
          },
          left,
        );
        if (signal.aborted) return false;
        if (run.timedOut) throw new JobError('timeout', `transcode exceeded the ${lease.limits.max_runtime_seconds} second limit`);
        // Killed from outside with nothing said: the kernel or the memory cap, not the media.
        if (run.code !== 0 && run.killedBy && !run.err) {
          throw new JobError('encoder_killed', `the encoder was stopped by the system (${run.killedBy}), usually for lack of memory on this worker`);
        }
        if (run.code !== 0) {
          const tail = scrub(run.err.slice(-600), 600).replaceAll(dir, '');
          const corrupt = /Invalid data found when processing input|moov atom not found|could not find codec parameters|does not contain any stream|Output file .* does not contain|Error opening input/i.test(run.err);
          throw new JobError(corrupt ? 'corrupt_input' : 'transcode_failed', tail || `ffmpeg exited ${run.code}`);
        }
        return true;
      };

      let media: Record<string, unknown>;
      if (preset.kind === 'hls-bundle') {
        const made = await encodeBundle(preset, dir, dst, encode, signal);
        if (!made) return;
        media = made;
      } else if (preset.kind === 'stt' || preset.kind === 'tts') {
        job.stage = preset.kind === 'stt' ? 'transcribing' : 'speaking';
        const run = { src, dir, dst, deadline, limitSeconds: lease.limits.max_runtime_seconds as number, job, signal };
        const made = preset.kind === 'stt' ? await transcribe(preset, run) : await speak(preset, run);
        if (!made) return;
        media = made;
      } else if (preset.kind === 'ocr') {
        job.stage = 'reading';
        const made = await readDocument(src, dir, dst, deadline, lease.limits.max_runtime_seconds, job, signal);
        if (!made) return;
        media = made;
      } else {
        // A contact sheet takes sixteen frames spread over the whole video, however long it is.
        const args = preset.args.map((a) => a.replace('{sheet_fps}', (16 / Math.max(duration, 1)).toFixed(6)));
        if (!(await encode([...args, dst], (f) => f))) return;
        // Verify the result: decodable, and what the preset promises.
        const outInfo = await probe(dst, signal);
        const v = (outInfo?.streams ?? []).find((s: any) => s.codec_type === 'video');
        const a = (outInfo?.streams ?? []).find((s: any) => s.codec_type === 'audio');
        const e = preset.expect;
        const wrong = !outInfo || (e.vcodec && v?.codec_name !== e.vcodec) || (e.height && v?.height !== e.height)
          || (e.width && v?.width !== e.width) || (e.acodec && a?.codec_name !== e.acodec);
        if (wrong) throw new JobError('output_verification_failed', 'output does not match the preset');
        media = {
          container: preset.ext, vcodec: v?.codec_name ?? null, acodec: a?.codec_name ?? null, width: v?.width ?? null, height: v?.height ?? null,
          duration_seconds: preset.contentType.startsWith('image/') ? null : Number(outInfo.format?.duration) || null,
          bit_rate: Number(outInfo.format?.bit_rate) || null,
        };
      }
      timings.exec_ms = Math.round(performance.now() - t);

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
  // Carry only the presets this FFmpeg build can encode: the coordinator routes by this list.
  const enc = await exec([ffmpeg, '-hide_banner', '-encoders']).catch(() => null);
  const encoders = parseEncoders(enc?.out ?? '');
  // One encode may use the per-transcode cap when there is one, else what the machine has.
  const memoryMb = opts.memoryMb ?? Math.floor(totalmem() / 1024 ** 2);
  // Tools other than FFmpeg (Tesseract, pdftoppm) are carried when the program is installed.
  const programs = WORKER_PROGRAMS.filter((p) => Bun.which(p));
  const modules = speechModules(speech);
  const carried = runnablePresets([...encoders, ...programs.map((p) => `bin:${p}`), ...modules.map((m) => `py:${m}`)], memoryMb).map(presetId).filter((id) => !opts.presets || opts.presets.includes(id));
  if (!carried.length) throw new Error(`${ffmpeg} has none of the encoders any preset needs (${WORKER_ENCODERS.join(', ')})`);
  const wanted = WORKER_ENCODERS;
  let enrolled: any;
  for (let i = 0; ; i++) {
    try {
      enrolled = await api('enroll', {
        protocol: PROTOCOL,
        presets: carried,
        slots,
        hardware: { host: hostname(), cpus: cpus().length, mem_gb: Math.round(totalmem() / 1024 ** 3), platform: `${globalThis.process.platform}/${globalThis.process.arch}`, threads_per_slot: threads, ffmpeg: ver.out.split('\n')[0]?.slice(0, 80), encoders: wanted.filter((e) => encoders.includes(e)), programs, speech: modules },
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
  log(`enrolled as ${enrolled.name}: ${enrolled.slots} slot(s) (ceiling ${enrolled.slots_ceiling}), protocol ${enrolled.protocol}, presets ${carried.join(' ')}`);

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
