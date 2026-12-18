import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, seal } from '../src/billing.ts';
import { parseRates } from '../src/config.ts';
import { BundleError, buildMaster, checkBundle } from '../src/hls.ts';
import { HLS_LADDER, PRESETS, TOOLS, WORKER_ENCODERS, WORKER_MODULES, WORKER_PROGRAMS, findPreset, presetId, presetInfo, runnablePresets, toolInfo } from '../src/presets.ts';
import { microsToUsd, usdToMicros } from '../src/util.ts';
import { formatTranscript, parseEncoders, stamp } from '../src/worker.ts';
import { ZipError, checkLocalHeader, entryRange, readZipDirectory, writeStoredZip } from '../src/zip.ts';

const dir = mkdtempSync(join(tmpdir(), 'c0q-bundle-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const reader = (b: Uint8Array) => async (start: number, end: number) => b.subarray(start, end);
const le16 = (b: Uint8Array, at: number, v: number) => new DataView(b.buffer, b.byteOffset).setUint16(at, v, true);

async function zipOf(files: Record<string, string | Uint8Array>) {
  const list = Object.entries(files).map(([name, body], i) => {
    const path = join(dir, `f${Date.now()}-${i}-${Math.random().toString(36).slice(2)}`);
    writeFileSync(path, body);
    return { name, path };
  });
  const dst = join(dir, `z${Date.now()}-${Math.random().toString(36).slice(2)}.zip`);
  const made = await writeStoredZip(dst, list);
  return { dst, made, bytes: new Uint8Array(await Bun.file(dst).arrayBuffer()) };
}

describe('preset catalog', () => {
  test('the original presets are exactly what they were', () => {
    expect(findPreset('h264-720p', 1)!.args).toEqual([
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', 'scale=-2:720',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
    ]);
    expect(findPreset('h264-480p', 1)!.args.join(' ')).toContain('scale=-2:480 -c:v libx264 -preset veryfast -crf 24');
    expect(findPreset('h264-1080p', 1)!.args.join(' ')).toContain('-crf 22 -pix_fmt yuv420p -c:a aac -b:a 160k');
    for (const h of [480, 720, 1080]) expect(findPreset(`h264-${h}p`)).toMatchObject({ version: 1, kind: 'file', ext: 'mp4' });
  });

  test('the public media contract is in the catalog, each name once per version', () => {
    const ids = PRESETS.map(presetId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const name of ['video-720p', 'video-1080p', 'video-4k', 'video-4k-av1', 'video-4k-hevc', 'hls']) {
      expect(findPreset(name)).toMatchObject({ contract: name, version: 1 });
    }
    // The same settings as `c0mpute transcode --preset video-4k-av1`: SVT-AV1 CRF with a bitrate ceiling.
    const av1 = findPreset('video-4k-av1')!.args.join(' ');
    expect(av1).toContain('scale=3840:2160');
    expect(av1).toContain('-c:v libsvtav1 -preset 6 -crf 32');
    expect(av1).toContain('-b:v 0 -maxrate 15000000');
    expect(av1).not.toContain('-bufsize');
    expect(findPreset('video-720p')!.args.join(' ')).toContain('-b:v 2500000 -maxrate 3750000 -bufsize 5000000 -g 60');
    expect(findPreset('hls')).toMatchObject({ kind: 'hls-bundle', ext: 'zip' });
    expect(HLS_LADDER.map((r) => `${r.width}x${r.height}@${r.video}`)).toEqual(['640x360@800', '854x480@1400', '1280x720@2800', '1920x1080@5000']);
    // What clients are told never includes FFmpeg arguments.
    expect(JSON.stringify(PRESETS.map(presetInfo))).not.toContain('-c:v');
  });

  test('every preset belongs to one tool and every tool has presets', () => {
    const ids = TOOLS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9-]*$/); // it is a path on the site
    for (const p of PRESETS) expect(ids, presetId(p)).toContain(p.tool);
    for (const t of TOOLS) expect(toolInfo(t).presets.length, t.id).toBeGreaterThan(0);
    expect(toolInfo(TOOLS.find((t) => t.id === 'audio')!).presets).toEqual(['audio-mp3@1', 'audio-m4a@1', 'audio-opus@1', 'audio-wav-16k@1']);
    // The tools that existed before keep their presets under the names they had.
    expect(findPreset('h264-720p')).toMatchObject({ tool: 'transcode', input: 'video', kind: 'file' });
    expect(findPreset('hls')).toMatchObject({ tool: 'hls', input: 'video', kind: 'hls-bundle' });
    expect(findPreset('contact-sheet-jpg')!.args.join(' ')).toContain('fps={sheet_fps}');
  });

  test('a worker carries only what its FFmpeg can encode', () => {
    const encoders = parseEncoders(' V....D libx264              libx264 H.264\n A....D aac                  AAC (Advanced Audio Coding)\n ------\n V..... = Video\n');
    expect(encoders).toEqual(['libx264', 'aac']);
    const carried = runnablePresets(encoders).map(presetId);
    expect(carried).toEqual(['h264-480p@1', 'h264-720p@1', 'h264-1080p@1', 'video-720p@1', 'video-1080p@1', 'hls@1', 'audio-m4a@1']);
    expect(runnablePresets([...encoders, 'libsvtav1']).map(presetId)).toContain('video-4k-av1@1');
    expect(runnablePresets([])).toEqual([]);
    // ...and has the memory for: a small machine with every encoder still leaves 4K to others.
    const all = [...WORKER_ENCODERS, ...WORKER_PROGRAMS.map((p) => `bin:${p}`), ...WORKER_MODULES.map((m) => `py:${m}`)];
    // Speech engines are capabilities too: no engine, no speech tool, however much FFmpeg there is.
    expect(WORKER_MODULES.sort()).toEqual(['faster_whisper', 'piper']);
    expect(WORKER_ENCODERS.some((e) => e.includes(':'))).toBe(false);
    expect(runnablePresets(WORKER_ENCODERS).some((p) => p.tool === 'transcribe' || p.tool === 'speak')).toBe(false);
    expect(runnablePresets(['py:faster_whisper']).map(presetId)).toEqual(['transcript-txt@1', 'transcript-srt@1', 'transcript-vtt@1']);
    expect(runnablePresets(['py:piper']).map(presetId)).toEqual(['speech-wav@1']);
    expect(runnablePresets(['py:piper', 'libmp3lame']).map(presetId)).toEqual(['audio-mp3@1', 'speech-mp3@1', 'speech-wav@1']);
    expect(runnablePresets(all).length).toBe(PRESETS.length);
    expect(runnablePresets(all, 4096).map(presetId).filter((id) => /^(h264|video|hls)/.test(id))).toEqual(['h264-480p@1', 'h264-720p@1', 'h264-1080p@1', 'video-720p@1', 'video-1080p@1', 'hls@1']);
    // A program is a capability like an encoder: no Tesseract, no OCR; Tesseract without pdftoppm is not enough either.
    expect(WORKER_PROGRAMS.sort()).toEqual(['pdftoppm', 'tesseract']);
    expect(runnablePresets(WORKER_ENCODERS).some((p) => p.tool === 'ocr')).toBe(false);
    expect(runnablePresets([...WORKER_ENCODERS, 'bin:tesseract']).some((p) => p.tool === 'ocr')).toBe(false);
    expect(runnablePresets(['bin:tesseract', 'bin:pdftoppm']).map(presetId)).toEqual(['ocr-text@1']);
    expect(presetInfo(findPreset('video-4k-av1')!).min_memory_mb).toBeGreaterThan(4096);
  });
});

describe('transcripts', () => {
  const segs = [{ start: 0, end: 2.5, text: 'Hello world.' }, { start: 3723.5, end: 3725.04, text: 'Much later.' }];
  test('timings and the three forms', () => {
    expect(stamp(3723.5, ',')).toBe('01:02:03,500');
    expect(stamp(0.0004, '.')).toBe('00:00:00.000');
    expect(formatTranscript('txt', segs)).toBe('Hello world.\nMuch later.\n');
    expect(formatTranscript('srt', segs)).toBe('1\n00:00:00,000 --> 00:00:02,500\nHello world.\n\n2\n01:02:03,500 --> 01:02:05,040\nMuch later.\n');
    expect(formatTranscript('vtt', segs)).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:02.500\nHello world.\n\n01:02:03.500 --> 01:02:05.040\nMuch later.\n');
    // Silence is an empty transcript, not an error.
    expect(formatTranscript('txt', [])).toBe('');
    expect(formatTranscript('vtt', [])).toBe('WEBVTT\n\n');
  });
});

describe('billing key', () => {
  test('sealed with the coordinator secret, opened only with it, and never the same twice', () => {
    const a = seal('secret-one', 'c0k_abcdef');
    const b = seal('secret-one', 'c0k_abcdef');
    expect(a).not.toBe(b);
    expect(a).not.toContain('c0k_abcdef');
    expect(open('secret-one', a)).toBe('c0k_abcdef');
    expect(open('secret-one', b)).toBe('c0k_abcdef');
    expect(open('secret-two', a)).toBeNull();
    // Altered in storage: refused, not half-read.
    const bent = `${a.slice(0, -2)}${a.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(open('secret-one', bent)).toBeNull();
    for (const junk of [null, undefined, '', 'v1.', 'c0k_plain', 'v2.abc']) expect(open('secret-one', junk)).toBeNull();
  });
});

describe('money', () => {
  test('amounts are whole micro-USD with no float in between', () => {
    expect(usdToMicros('2.50')).toBe(2_500_000);
    expect(usdToMicros(0.1)).toBe(100_000);
    expect(usdToMicros('0.000001')).toBe(1);
    expect(microsToUsd(30003)).toBe('0.030003');
    expect(microsToUsd(12_000_000)).toBe('12.000000');
    for (const bad of ['-1', '1.0000001', 'abc', '', '1e3', NaN]) expect(() => usdToMicros(bad)).toThrow();
  });

  test('a price list resolves the most specific entry and defaults to free', () => {
    const none = parseRates(undefined);
    expect(Object.values(none).every((r) => r.per_job_micros === 0 && r.per_input_gib_micros === 0)).toBe(true);
    const r = parseRates('{"*": {"per_job_usd": "0.01"}, "hls": {"per_input_gib_usd": "0.25"}, "video-4k-av1@1": {"per_job_usd": 1}}');
    expect(r['h264-720p@1']).toEqual({ per_job_micros: 10_000, per_input_gib_micros: 0 });
    expect(r['hls@1']).toEqual({ per_job_micros: 0, per_input_gib_micros: 250_000 });
    expect(r['video-4k-av1@1']!.per_job_micros).toBe(1_000_000);
    expect(() => parseRates('not json')).toThrow();
    expect(() => parseRates('{"*": {"per_job_usd": "-1"}}')).toThrow();
  });
});

describe('stored ZIP', () => {
  test('what is written reads back, entry by entry, as plain byte ranges', async () => {
    const z = await zipOf({ 'master.m3u8': '#EXTM3U\n', '360p-000000.ts': new Uint8Array(5000).fill(9), '360p.m3u8': 'x' });
    expect(z.made.size).toBe(z.bytes.byteLength);
    const entries = await readZipDirectory(z.bytes.byteLength, reader(z.bytes));
    expect(entries.map((e) => [e.name, e.size])).toEqual([['master.m3u8', 8], ['360p-000000.ts', 5000], ['360p.m3u8', 1]]);
    for (const e of entries) await checkLocalHeader(e, reader(z.bytes));
    const { start, end } = entryRange(entries[1]!);
    expect(z.bytes.subarray(start, end).every((b) => b === 9)).toBe(true);
    expect(new TextDecoder().decode(z.bytes.subarray(entryRange(entries[0]!).start, entryRange(entries[0]!).end))).toBe('#EXTM3U\n');
    if (Bun.which('unzip')) {
      const t = Bun.spawnSync(['unzip', '-t', z.dst]);
      expect(t.exitCode).toBe(0);
      expect(t.stdout.toString()).toContain('No errors detected');
    }
  });

  test('anything this queue would not have written is refused', async () => {
    const z = await zipOf({ 'a.ts': 'aaaa', 'b.ts': 'bbbb' });
    const read = (b: Uint8Array) => readZipDirectory(b.byteLength, reader(b));
    const cd = z.bytes.byteLength - 22 - 2 * (46 + 4);
    const mutate = (f: (b: Uint8Array) => void) => {
      const b = z.bytes.slice();
      f(b);
      return b;
    };
    // A compressed entry, an encrypted one, a data descriptor.
    await expect(read(mutate((b) => le16(b, cd + 10, 8)))).rejects.toThrow(ZipError);
    await expect(read(mutate((b) => le16(b, cd + 8, 1)))).rejects.toThrow(ZipError);
    await expect(read(mutate((b) => le16(b, cd + 8, 8)))).rejects.toThrow(ZipError);
    // A path that would leave the directory it is unpacked into.
    await expect(read(mutate((b) => b.set(new TextEncoder().encode('../x'), cd + 46)))).rejects.toThrow(ZipError);
    // The same name twice.
    await expect(read(mutate((b) => b.set(new TextEncoder().encode('a.ts'), cd + 46 + 4 + 46)))).rejects.toThrow(ZipError);
    // Bytes after the end record (a comment, or a second archive appended).
    const longer = new Uint8Array(z.bytes.byteLength + 4);
    longer.set(z.bytes);
    await expect(read(longer)).rejects.toThrow(ZipError);
    // Bytes in front (a self-extractor, or a polyglot file).
    const shifted = new Uint8Array(z.bytes.byteLength + 4);
    shifted.set(z.bytes, 4);
    await expect(read(shifted)).rejects.toThrow(ZipError);
    await expect(read(new TextEncoder().encode('this is not a zip file at all, not even close'))).rejects.toThrow(ZipError);
    // A local header that names another file than the directory does (what a streaming unpacker would write).
    const entries = await read(z.bytes);
    const lied = mutate((b) => b.set(new TextEncoder().encode('/etc'), 30));
    await expect(checkLocalHeader(entries[0]!, reader(lied))).rejects.toThrow(ZipError);
    await expect(writeStoredZip(join(dir, 'bad.zip'), [{ name: '../up', path: z.dst }])).rejects.toThrow(ZipError);
  });
});

describe('HLS bundle rules', () => {
  const ladder = HLS_LADDER.slice(0, 2);
  const playlist = (h: number, segs: string[]) => `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n${segs.map((s) => `#EXTINF:6.000000,\n${s}\n`).join('')}#EXT-X-ENDLIST\n`;
  const good = (): Record<string, string> => ({
    '360p.m3u8': playlist(360, ['360p-000000.ts', '360p-000001.ts']),
    '480p.m3u8': playlist(480, ['480p-000000.ts', '480p-000001.ts']),
    '360p-000000.ts': 'x'.repeat(1000), '360p-000001.ts': 'x'.repeat(900),
    '480p-000000.ts': 'x'.repeat(2000), '480p-000001.ts': 'x'.repeat(1800),
  });
  const check = (files: Record<string, string>, master = true) =>
    checkBundle(Object.entries(files).map(([name, v]) => ({ name, size: v.length })), async (n) => files[n]!, ladder, { master });

  test('a complete ladder passes and is measured', async () => {
    const files = good();
    const before = await check(files, false);
    expect(before).toMatchObject({ segments: 4, duration_seconds: 12 });
    files['master.m3u8'] = buildMaster(before.renditions);
    const stats = await check(files);
    expect(stats.files).toBe(7);
    expect(stats.renditions.map((r) => [r.height, r.segments, r.bytes])).toEqual([[360, 2, 1900], [480, 2, 3800]]);
    // Bandwidth is never advertised below the target plus transport overhead.
    expect(stats.renditions[0]!.bandwidth).toBe((800 + 96) * 1100);
    expect(files['master.m3u8']).toContain('RESOLUTION=640x360\n360p.m3u8\n');
  });

  test('a playlist may name only files of its own bundle', async () => {
    const withMaster = async (edit: (f: Record<string, string>) => void) => {
      const files = good();
      files['master.m3u8'] = buildMaster((await check(files, false)).renditions);
      edit(files);
      return check(files);
    };
    const cases: [string, (f: Record<string, string>) => void][] = [
      ['a segment on another host', (f) => (f['360p.m3u8'] = playlist(360, ['https://evil.example/a.ts', '360p-000001.ts']))],
      ['a path outside the bundle', (f) => (f['360p.m3u8'] = playlist(360, ['../../inputs/other/source', '360p-000001.ts']))],
      ['another rendition\'s segment', (f) => (f['360p.m3u8'] = playlist(360, ['480p-000000.ts', '360p-000001.ts']))],
      ['a key fetched from elsewhere', (f) => (f['360p.m3u8'] = f['360p.m3u8']!.replace('#EXT-X-VERSION:3', '#EXT-X-KEY:METHOD=AES-128,URI="https://evil.example/k"'))],
      ['a missing segment', (f) => delete f['480p-000001.ts']],
      ['an empty segment', (f) => (f['480p-000001.ts'] = '')],
      ['a file no playlist names', (f) => (f['360p-000009.ts'] = 'stowaway')],
      ['a file of another kind', (f) => (f['readme.html'] = '<script>')],
      ['an unfinished playlist', (f) => (f['480p.m3u8'] = f['480p.m3u8']!.replace('#EXT-X-ENDLIST\n', ''))],
      ['a master that points elsewhere', (f) => (f['master.m3u8'] = f['master.m3u8']!.replace('480p.m3u8', 'https://evil.example/480p.m3u8'))],
      ['a master with a rendition missing', (f) => (f['master.m3u8'] = f['master.m3u8']!.split('\n').slice(0, 5).join('\n'))],
      ['a missing rendition', (f) => delete f['480p.m3u8']],
      ['renditions of different lengths', (f) => {
        f['480p.m3u8'] = playlist(480, ['480p-000000.ts']);
        delete f['480p-000001.ts'];
      }],
    ];
    for (const [what, edit] of cases) {
      await expect(withMaster(edit), what).rejects.toThrow(BundleError);
    }
  });
});
