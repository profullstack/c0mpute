/**
 * Versioned, allowlisted FFmpeg presets. Coordinator and worker both import this table: the
 * coordinator validates submissions against it and a worker only ever runs arguments from its
 * own copy, never arguments received over the wire. Changing a preset's output means adding a
 * new version, not editing an existing one.
 */
export interface Preset {
  name: string;
  version: number;
  description: string;
  ext: string;
  contentType: string;
  args: string[];
  expect: { vcodec: string; height: number };
}

const h264 = (height: number, crf: number, audio: string): Preset => ({
  name: `h264-${height}p`,
  version: 1,
  description: `H.264 ${height}p MP4, AAC audio, fast start`,
  ext: 'mp4',
  contentType: 'video/mp4',
  args: [
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', `scale=-2:${height}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', audio,
    '-movflags', '+faststart',
  ],
  expect: { vcodec: 'h264', height },
});

export const PRESETS: Preset[] = [h264(480, 24, '96k'), h264(720, 23, '128k'), h264(1080, 22, '160k')];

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

/** Containers a worker will hand to FFmpeg. Playlists and network formats are refused. */
export const ALLOWED_FORMATS = ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2', 'matroska', 'webm', 'avi', 'mpegts', 'mpeg', 'flv', 'asf', 'ogg'];
