/**
 * Versioned, allowlisted FFmpeg presets. Coordinator and worker both import this table: the
 * coordinator validates submissions against it and a worker only ever runs arguments from its
 * own copy, never arguments received over the wire. Changing a preset's output means adding a
 * new version, not editing an existing one.
 *
 * Two families live here. `h264-*` are the queue's original CRF presets and stay exactly as
 * they were. The rest carry the names and encoding settings of the public media contract
 * (`c0mpute transcode --preset ...`, node/crates/c0mpute-cli `preset_to_spec` and
 * c0mpute-transcode `build_args` / `HLS_LADDER`), encoded on CPU: `video-720p`, `video-1080p`,
 * `video-4k`, `video-4k-av1`, `video-4k-hevc` and `hls`.
 */
export interface Rendition {
  width: number;
  height: number;
  /** Video and audio target bitrates, kbit/s. */
  video: number;
  audio: number;
}

export interface Preset {
  name: string;
  version: number;
  description: string;
  /** `file`: one media file. `hls-bundle`: an HLS VOD ladder delivered as one stored ZIP. */
  kind: 'file' | 'hls-bundle';
  ext: string;
  contentType: string;
  /** FFmpeg arguments for a `file` preset. Empty for a bundle, whose passes come from `renditions`. */
  args: string[];
  /** FFmpeg encoders a worker must have to carry this preset. */
  requires: string[];
  expect: { vcodec: string; height: number; width?: number };
  /** The public media contract name this preset implements, when it has one. */
  contract?: string;
  renditions?: Rendition[];
  /** Temporary disk a worker needs, as a multiple of the input size. */
  diskFactor: number;
  /** Memory one encode of this preset needs free, MiB. Zero: no more than any transcode. */
  minMemoryMb: number;
}

/**
 * A 3840x2160 SVT-AV1 encode with these settings peaked at 2.6 GiB on a one second clip
 * (FFmpeg 9.0.1, SVT-AV1, 1 and 4 threads). Longer inputs hold more frames, so workers are asked
 * for a little over twice that. The same floor is used for 4K HEVC, which was not measured.
 */
const MEMORY_4K_MB = 6144;

const h264 = (height: number, crf: number, audio: string): Preset => ({
  name: `h264-${height}p`,
  version: 1,
  description: `H.264 ${height}p MP4, AAC audio, fast start`,
  kind: 'file',
  ext: 'mp4',
  contentType: 'video/mp4',
  args: [
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', `scale=-2:${height}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', audio,
    '-movflags', '+faststart',
  ],
  requires: ['libx264', 'aac'],
  expect: { vcodec: 'h264', height },
  diskFactor: 3,
  minMemoryMb: 0,
});

const KEYFRAME_INTERVAL = '60';
const tail = ['-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart'];
const scaled = (width: number, height: number) => ['-map', '0:v:0', '-map', '0:a:0?', '-vf', `scale=${width}:${height}`];

/** Contract bitrate presets on libx264 / libx265: target, 1.5x ceiling, 2x buffer. */
const contractAbr = (name: string, encoder: 'libx264' | 'libx265', vcodec: string, width: number, height: number, bps: number, label: string): Preset => ({
  name,
  version: 1,
  description: `${label} ${height}p MP4 at ${bps / 1e6} Mbit/s, AAC audio, fast start`,
  kind: 'file',
  ext: 'mp4',
  contentType: 'video/mp4',
  args: [
    ...scaled(width, height),
    '-c:v', encoder, '-preset', 'medium', '-pix_fmt', 'yuv420p',
    '-b:v', String(bps), '-maxrate', String((bps * 3) / 2), '-bufsize', String(bps * 2),
    '-g', KEYFRAME_INTERVAL,
    ...(encoder === 'libx265' ? ['-tag:v', 'hvc1'] : []),
    ...tail,
  ],
  requires: [encoder, 'aac'],
  expect: { vcodec, height, width },
  contract: name,
  diskFactor: 3,
  minMemoryMb: height >= 2160 ? MEMORY_4K_MB : 0,
});

/** Contract AV1 on SVT-AV1: constant quality with the contract bitrate as a ceiling (CRF rejects a target). */
const contractAv1 = (name: string, width: number, height: number, bps: number): Preset => ({
  name,
  version: 1,
  description: `AV1 ${height}p MP4 (SVT-AV1 CRF 32, at most ${bps / 1e6} Mbit/s), AAC audio, fast start`,
  kind: 'file',
  ext: 'mp4',
  contentType: 'video/mp4',
  args: [
    ...scaled(width, height),
    '-c:v', 'libsvtav1', '-preset', '6', '-crf', '32', '-pix_fmt', 'yuv420p',
    '-b:v', '0', '-maxrate', String(bps),
    '-g', KEYFRAME_INTERVAL,
    ...tail,
  ],
  requires: ['libsvtav1', 'aac'],
  expect: { vcodec: 'av1', height, width },
  contract: name,
  diskFactor: 4,
  minMemoryMb: MEMORY_4K_MB,
});

/** The contract's HLS ladder: four H.264 renditions on one timeline with 6 second segments. */
export const HLS_LADDER: Rendition[] = [
  { width: 640, height: 360, video: 800, audio: 96 },
  { width: 854, height: 480, video: 1400, audio: 128 },
  { width: 1280, height: 720, video: 2800, audio: 128 },
  { width: 1920, height: 1080, video: 5000, audio: 160 },
];
export const HLS_SEGMENT_SECONDS = 6;

const hls: Preset = {
  name: 'hls',
  version: 1,
  description: 'HLS VOD: H.264 360p, 480p, 720p and 1080p with 6 second segments and a master playlist, as one ZIP',
  kind: 'hls-bundle',
  ext: 'zip',
  contentType: 'application/zip',
  args: [],
  requires: ['libx264', 'aac'],
  expect: { vcodec: 'h264', height: 1080 },
  contract: 'hls',
  renditions: HLS_LADDER,
  // Four renditions on disk, then the ZIP beside them.
  diskFactor: 8,
  minMemoryMb: 0,
};

/** FFmpeg arguments for one HLS rendition, written into `dir` (after the input, before nothing else). */
export function hlsRenditionArgs(r: Rendition, dir: string): string[] {
  return [
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', `scale=${r.width}:${r.height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${r.width}:${r.height}:(ow-iw)/2:(oh-ih)/2,setsar=1`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-b:v', `${r.video}k`, '-maxrate', `${r.video}k`, '-bufsize', `${r.video * 2}k`,
    '-sc_threshold', '0', '-flags', '+cgop',
    '-force_key_frames', `expr:gte(t,n_forced*${HLS_SEGMENT_SECONDS})`,
    '-c:a', 'aac', '-b:a', `${r.audio}k`,
    '-f', 'hls', '-hls_time', String(HLS_SEGMENT_SECONDS),
    '-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments',
    '-hls_segment_filename', `${dir}/${r.height}p-%06d.ts`,
  ];
}

/** The only file names an HLS bundle may hold. */
export const HLS_MASTER = 'master.m3u8';
export const HLS_FILE_RE = /^(master\.m3u8|(\d{3,4})p\.m3u8|(\d{3,4})p-\d{6}\.ts)$/;

export const PRESETS: Preset[] = [
  h264(480, 24, '96k'), h264(720, 23, '128k'), h264(1080, 22, '160k'),
  contractAbr('video-720p', 'libx264', 'h264', 1280, 720, 2_500_000, 'H.264'),
  contractAbr('video-1080p', 'libx264', 'h264', 1920, 1080, 5_000_000, 'H.264'),
  contractAv1('video-4k', 3840, 2160, 15_000_000),
  contractAv1('video-4k-av1', 3840, 2160, 15_000_000),
  contractAbr('video-4k-hevc', 'libx265', 'hevc', 3840, 2160, 15_000_000, 'HEVC'),
  hls,
];

export const WORKLOAD = { type: 'ffmpeg.transcode', version: 1 };

/** Worker protocol versions this coordinator speaks. */
export const PROTOCOL_VERSIONS = [1];
export const PROTOCOL = 1;

export const presetId = (p: { name: string; version: number }) => `${p.name}@${p.version}`;

export function findPreset(name: string, version?: number | null): Preset | undefined {
  const all = PRESETS.filter((p) => p.name === name);
  if (version == null) return all.sort((a, b) => b.version - a.version)[0];
  return all.find((p) => p.version === version);
}

/**
 * The presets a machine with these FFmpeg encoders, and this much memory for one encode, can
 * run. A worker enrolls only these, and the coordinator leases by that list.
 */
export function runnablePresets(encoders: Iterable<string>, memoryMb = Infinity): Preset[] {
  const have = new Set(encoders);
  return PRESETS.filter((p) => p.requires.every((e) => have.has(e)) && p.minMemoryMb <= memoryMb);
}

/** What a client needs to choose a preset: no FFmpeg arguments. */
export function presetInfo(p: Preset) {
  return {
    id: presetId(p),
    name: p.name,
    version: p.version,
    description: p.description,
    kind: p.kind,
    ext: p.ext,
    content_type: p.contentType,
    video_codec: p.expect.vcodec,
    width: p.expect.width ?? null,
    height: p.expect.height,
    requires_encoders: p.requires,
    min_memory_mb: p.minMemoryMb,
    contract: p.contract ?? null,
    ...(p.renditions ? { renditions: p.renditions.map((r) => ({ width: r.width, height: r.height, video_kbps: r.video, audio_kbps: r.audio })), segment_seconds: HLS_SEGMENT_SECONDS } : {}),
  };
}

/** Containers a worker will hand to FFmpeg. Playlists and network formats are refused. */
export const ALLOWED_FORMATS = ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2', 'matroska', 'webm', 'avi', 'mpegts', 'mpeg', 'flv', 'asf', 'ogg'];
