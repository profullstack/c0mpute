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

/** A tool is one job type with its own page on the queue site (`/<id>`) and its own presets. */
export interface Tool {
  id: string;
  title: string;
  summary: string;
  /** What the page's file picker offers. */
  accept: string;
  /** What a job of this tool hands back, in a few words. */
  output: string;
}

export const TOOLS: Tool[] = [
  { id: 'transcode', title: 'Transcode video', summary: 'Convert video files to MP4 in H.264, HEVC or AV1, from 480p to 4K.', accept: 'video/*,.mkv,.mov,.mp4,.webm,.avi,.ts', output: 'One MP4 per file' },
  { id: 'hls', title: 'Package for streaming', summary: 'Turn a video into an HLS ladder (360p to 1080p) that players switch between as bandwidth changes.', accept: 'video/*,.mkv,.mov,.mp4,.webm,.avi,.ts', output: 'One ZIP per file: master playlist, rendition playlists and segments' },
  { id: 'audio', title: 'Extract and convert audio', summary: 'Pull the audio out of a video, or convert audio files to MP3, M4A, Opus or 16 kHz WAV.', accept: 'audio/*,video/*,.mkv,.mov,.mp4,.webm,.mp3,.m4a,.wav,.flac,.ogg,.opus', output: 'One audio file per file' },
  { id: 'thumbnails', title: 'Thumbnails', summary: 'Pick a representative poster frame from a video, or lay sixteen frames out as a contact sheet.', accept: 'video/*,.mkv,.mov,.mp4,.webm,.avi,.ts', output: 'One JPEG per file' },
  { id: 'transcribe', title: 'Transcribe speech', summary: 'Turn the speech in an audio or video file into text, or into SRT or WebVTT subtitles with timings. The language is detected.', accept: 'audio/*,video/*,.mkv,.mov,.mp4,.webm,.mp3,.m4a,.wav,.flac,.ogg,.opus', output: 'One transcript per file' },
  { id: 'speak', title: 'Read text aloud', summary: 'Turn a plain text file into spoken English audio.', accept: 'text/plain,.txt', output: 'One audio file per file' },
  { id: 'ocr', title: 'Read text from images and PDFs', summary: 'Get the text out of scans, photos and PDFs (English, up to 50 pages each).', accept: 'image/png,image/jpeg,image/tiff,image/webp,application/pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp,.pdf', output: 'One text file per file' },
];

export const OCR_MAX_PAGES = 50;
/** The most text one read-aloud job takes. */
export const TTS_MAX_BYTES = 200_000;

export interface Preset {
  name: string;
  version: number;
  description: string;
  /** The tool (job type) this preset belongs to. */
  tool: string;
  /**
   * `file`: one FFmpeg pass, one output file. `hls-bundle`: an HLS VOD ladder delivered as one
   * stored ZIP. `ocr`: Tesseract over an image or the pages of a PDF, one text file. `stt`:
   * faster-whisper over the audio, one transcript. `tts`: Piper over a text file, one audio file.
   */
  kind: 'file' | 'hls-bundle' | 'ocr' | 'stt' | 'tts';
  /** What the input must be: media with a video stream, media with an audio stream, an image or PDF, or plain text. */
  input: 'video' | 'audio' | 'document' | 'text';
  ext: string;
  contentType: string;
  /** FFmpeg arguments for a `file` preset. Empty for a bundle, whose passes come from `renditions`. */
  args: string[];
  /**
   * What a worker must have to carry this preset: FFmpeg encoders by name, programs as
   * `bin:<name>`, and Python modules of its speech environment as `py:<name>`.
   */
  requires: string[];
  /** What the output must be, checked by the worker before it uploads. Only what is given is checked. */
  expect: { vcodec?: string; acodec?: string; height?: number; width?: number };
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
  tool: 'transcode',
  input: 'video',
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
  tool: 'transcode',
  input: 'video',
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
  tool: 'transcode',
  input: 'video',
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
  tool: 'hls',
  input: 'video',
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

/** Audio only: the first audio stream of a video or audio file, re-encoded. */
const audio = (name: string, description: string, ext: string, contentType: string, acodec: string, encoder: string, args: string[]): Preset => ({
  name,
  version: 1,
  description,
  tool: 'audio',
  input: 'audio',
  kind: 'file',
  ext,
  contentType,
  args: ['-map', '0:a:0', '-vn', '-c:a', encoder, ...args],
  requires: [encoder],
  expect: { acodec },
  diskFactor: 3,
  minMemoryMb: 0,
});

/** One JPEG from a video. `{sheet_fps}` is filled in by the worker: sixteen frames spread over the whole video. */
const still = (name: string, description: string, width: number, filter: string, quality: string): Preset => ({
  name,
  version: 1,
  description,
  tool: 'thumbnails',
  input: 'video',
  kind: 'file',
  ext: 'jpg',
  contentType: 'image/jpeg',
  args: ['-map', '0:v:0', '-an', '-vf', filter, '-frames:v', '1', '-update', '1', '-c:v', 'mjpeg', '-q:v', quality, '-pix_fmt', 'yuvj420p'],
  requires: ['mjpeg'],
  expect: { vcodec: 'mjpeg', width },
  diskFactor: 2,
  minMemoryMb: 0,
});

const ocr: Preset = {
  name: 'ocr-text',
  version: 1,
  description: `English text from a PNG, JPEG, TIFF or WebP image, or from the first ${OCR_MAX_PAGES} pages of a PDF, as plain text`,
  tool: 'ocr',
  input: 'document',
  kind: 'ocr',
  ext: 'txt',
  contentType: 'text/plain; charset=utf-8',
  args: [],
  requires: ['bin:tesseract', 'bin:pdftoppm'],
  expect: {},
  // A PDF is rendered to one PNG per page before it is read.
  diskFactor: 40,
  minMemoryMb: 0,
};

/** Speech to text with faster-whisper. The worker turns the audio into 16 kHz mono first. */
const transcript = (name: string, ext: string, contentType: string, description: string): Preset => ({
  name,
  version: 1,
  description,
  tool: 'transcribe',
  input: 'audio',
  kind: 'stt',
  ext,
  contentType,
  args: [],
  requires: ['py:faster_whisper'],
  expect: {},
  diskFactor: 6,
  minMemoryMb: 1536,
});

/** Text to speech with Piper, in the worker's voice. */
const speech = (name: string, ext: string, contentType: string, acodec: string, description: string, requires: string[]): Preset => ({
  name,
  version: 1,
  description,
  tool: 'speak',
  input: 'text',
  kind: 'tts',
  ext,
  contentType,
  args: [],
  requires: ['py:piper', ...requires],
  expect: { acodec },
  // A minute of speech is megabytes of WAV from a kilobyte of text.
  diskFactor: 4000,
  minMemoryMb: 512,
});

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
  audio('audio-mp3', 'MP3 audio at 192 kbit/s', 'mp3', 'audio/mpeg', 'mp3', 'libmp3lame', ['-b:a', '192k']),
  audio('audio-m4a', 'AAC audio in an M4A file at 160 kbit/s, fast start', 'm4a', 'audio/mp4', 'aac', 'aac', ['-b:a', '160k', '-movflags', '+faststart']),
  audio('audio-opus', 'Opus audio at 96 kbit/s', 'opus', 'audio/ogg', 'opus', 'libopus', ['-b:a', '96k']),
  audio('audio-wav-16k', 'Uncompressed 16 kHz mono WAV, the format speech recognition expects', 'wav', 'audio/wav', 'pcm_s16le', 'pcm_s16le', ['-ac', '1', '-ar', '16000']),
  still('poster-jpg', 'One representative frame as a 1280 pixel wide JPEG', 1280, 'thumbnail=100,scale=1280:-2', '3'),
  still('contact-sheet-jpg', 'Sixteen frames from across the video in a 4 by 4 grid, as one 1280 pixel wide JPEG', 1280, 'fps={sheet_fps},scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=4x4', '4'),
  ocr,
  transcript('transcript-txt', 'txt', 'text/plain; charset=utf-8', 'What was said, as plain text, one line per phrase'),
  transcript('transcript-srt', 'srt', 'text/plain; charset=utf-8', 'What was said, as SRT subtitles with timings'),
  transcript('transcript-vtt', 'vtt', 'text/vtt; charset=utf-8', 'What was said, as WebVTT subtitles with timings'),
  speech('speech-mp3', 'mp3', 'audio/mpeg', 'mp3', `A plain text file (up to ${TTS_MAX_BYTES / 1000} kB) read aloud in English, as MP3`, ['libmp3lame']),
  speech('speech-wav', 'wav', 'audio/wav', 'pcm_s16le', `A plain text file (up to ${TTS_MAX_BYTES / 1000} kB) read aloud in English, as WAV`, []),
];

export const findTool = (id: string) => TOOLS.find((t) => t.id === id);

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
    tool: p.tool,
    kind: p.kind,
    input: p.input,
    ext: p.ext,
    content_type: p.contentType,
    video_codec: p.expect.vcodec ?? null,
    audio_codec: p.expect.acodec ?? null,
    width: p.expect.width ?? null,
    height: p.expect.height ?? null,
    requires: p.requires,
    requires_encoders: p.requires.filter((r) => !r.includes(':')),
    min_memory_mb: p.minMemoryMb,
    contract: p.contract ?? null,
    ...(p.renditions ? { renditions: p.renditions.map((r) => ({ width: r.width, height: r.height, video_kbps: r.video, audio_kbps: r.audio })), segment_seconds: HLS_SEGMENT_SECONDS } : {}),
  };
}

/** A tool as the site and clients see it: its page, its presets and what it takes and gives. */
export function toolInfo(t: Tool) {
  return { id: t.id, path: `/${t.id}`, title: t.title, summary: t.summary, accept: t.accept, output: t.output, presets: PRESETS.filter((p) => p.tool === t.id).map(presetId) };
}

/** Programs, other than FFmpeg, that some preset needs on a worker. */
export const WORKER_PROGRAMS = [...new Set(PRESETS.flatMap((p) => p.requires).filter((r) => r.startsWith('bin:')).map((r) => r.slice(4)))];
/** Python modules of the speech environment that some preset needs. */
export const WORKER_MODULES = [...new Set(PRESETS.flatMap((p) => p.requires).filter((r) => r.startsWith('py:')).map((r) => r.slice(3)))];
/** FFmpeg encoders some preset needs. */
export const WORKER_ENCODERS = [...new Set(PRESETS.flatMap((p) => p.requires).filter((r) => !r.includes(':')))];

/** Containers a worker will hand to FFmpeg. Playlists and network formats are refused. */
export const ALLOWED_FORMATS = ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2', 'matroska', 'webm', 'avi', 'mpegts', 'mpeg', 'flv', 'asf', 'ogg'];
/** Audio-only containers, accepted where the input only needs an audio stream. */
export const AUDIO_FORMATS = ['mp3', 'wav', 'flac', 'aac', 'aiff'];
