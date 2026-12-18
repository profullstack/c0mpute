import { HLS_FILE_RE, HLS_MASTER, type Rendition } from './presets.ts';

/**
 * What an HLS bundle must look like, checked twice with the same code: by the worker on the
 * files FFmpeg wrote, and by the coordinator on the uploaded ZIP before it is published. A
 * playlist may name only files of its own bundle, so a published bundle can never send a
 * player to another host or another tenant's object.
 */
export class BundleError extends Error {}

export interface BundleFile {
  name: string;
  size: number;
}

export interface RenditionStats {
  width: number;
  height: number;
  playlist: string;
  segments: number;
  bytes: number;
  duration_seconds: number;
  /** Peak segment bitrate, bit/s, never below the target plus transport overhead. */
  bandwidth: number;
}

export interface BundleStats {
  renditions: RenditionStats[];
  files: number;
  segments: number;
  bytes: number;
  duration_seconds: number;
}

const lines = (text: string) => text.replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/** Check one rendition playlist against the bundle's files. */
function checkRendition(r: Rendition, text: string, sizes: Map<string, number>, used: Set<string>): RenditionStats {
  const playlist = `${r.height}p.m3u8`;
  const ls = lines(text);
  if (ls[0] !== '#EXTM3U') throw new BundleError(`${playlist} is not a playlist`);
  if (!ls.includes('#EXT-X-ENDLIST')) throw new BundleError(`${playlist} is incomplete`);
  let pending: number | null = null;
  let segments = 0;
  let bytes = 0;
  let duration = 0;
  let peak = 0;
  for (const l of ls) {
    if (l.startsWith('#EXTINF:')) {
      const secs = Number(l.slice(8).split(',')[0]);
      if (!Number.isFinite(secs) || secs <= 0 || secs > 3600) throw new BundleError(`${playlist} has a bad segment duration`);
      pending = secs;
    } else if (l.startsWith('#')) {
      // Keys, maps, media and anything else that can carry a URI have no place in this ladder.
      if (/URI\s*=/i.test(l)) throw new BundleError(`${playlist} refers to something outside the bundle`);
    } else {
      const m = HLS_FILE_RE.exec(l);
      if (!m || m[3] !== String(r.height)) throw new BundleError(`${playlist} names a file that is not one of its segments`);
      const size = sizes.get(l);
      if (!size) throw new BundleError(`${playlist} names a missing or empty segment`);
      if (used.has(l)) throw new BundleError(`${playlist} names a segment twice`);
      if (pending == null) throw new BundleError(`${playlist} has a segment without a duration`);
      used.add(l);
      segments++;
      bytes += size;
      duration += pending;
      peak = Math.max(peak, Math.ceil((size * 8) / pending));
      pending = null;
    }
  }
  if (segments === 0) throw new BundleError(`${playlist} has no segments`);
  return {
    width: r.width, height: r.height, playlist, segments, bytes,
    duration_seconds: Math.round(duration * 1000) / 1000,
    bandwidth: Math.max(peak, (r.video + r.audio) * 1100),
  };
}

/** The master playlist for a ladder, in ladder order. */
export function buildMaster(stats: RenditionStats[]): string {
  let out = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n';
  for (const s of stats) out += `#EXT-X-STREAM-INF:BANDWIDTH=${s.bandwidth},RESOLUTION=${s.width}x${s.height}\n${s.playlist}\n`;
  return out;
}

/**
 * Check the rendition playlists and segments of a bundle. `master: false` is the worker's view
 * before it has written the master playlist.
 */
export async function checkBundle(
  files: BundleFile[],
  readText: (name: string) => Promise<string>,
  ladder: Rendition[],
  opts: { master?: boolean } = {},
): Promise<BundleStats> {
  const sizes = new Map<string, number>();
  for (const f of files) {
    if (!HLS_FILE_RE.test(f.name) || sizes.has(f.name)) throw new BundleError(`unexpected file ${f.name.slice(0, 60)} in the bundle`);
    sizes.set(f.name, f.size);
  }
  const used = new Set<string>();
  const renditions: RenditionStats[] = [];
  for (const r of ladder) {
    const playlist = `${r.height}p.m3u8`;
    if (!sizes.get(playlist)) throw new BundleError(`the ${r.height}p playlist is missing`);
    renditions.push(checkRendition(r, await readText(playlist), sizes, used));
    used.add(playlist);
  }
  if (opts.master !== false) {
    if (!sizes.get(HLS_MASTER)) throw new BundleError('the master playlist is missing');
    const ls = lines(await readText(HLS_MASTER));
    if (ls[0] !== '#EXTM3U') throw new BundleError('master.m3u8 is not a playlist');
    const variants: string[] = [];
    for (const l of ls) {
      if (l.startsWith('#')) {
        if (/URI\s*=/i.test(l)) throw new BundleError('master.m3u8 refers to something outside the bundle');
      } else variants.push(l);
    }
    const want = ladder.map((r) => `${r.height}p.m3u8`);
    if (variants.length !== want.length || variants.some((v, i) => v !== want[i])) {
      throw new BundleError('master.m3u8 does not list exactly the renditions of this preset');
    }
    used.add(HLS_MASTER);
  }
  for (const name of sizes.keys()) if (!used.has(name)) throw new BundleError(`file ${name} is in the bundle but no playlist names it`);
  const durations = renditions.map((r) => r.duration_seconds);
  if (Math.max(...durations) - Math.min(...durations) > 1) throw new BundleError('renditions do not share one timeline');
  return {
    renditions,
    files: sizes.size,
    segments: renditions.reduce((s, r) => s + r.segments, 0),
    bytes: files.reduce((s, f) => s + f.size, 0),
    duration_seconds: Math.max(...durations),
  };
}
