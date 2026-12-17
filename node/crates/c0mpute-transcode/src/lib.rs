//! FFmpeg-based transcoding worker.
//!
//! We shell out to `ffmpeg` rather than linking it (license hygiene + crash
//! isolation; see PRD §9). This module is responsible for:
//!
//! 1. Detecting available encoders/hwaccels on startup (`probe_capabilities`)
//! 2. Building a command line from a `TranscodeSpec`
//! 3. Running it with a wall-clock budget
//! 4. Returning the resulting bytes for the caller to chunk + announce

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use c0mpute_proto::{Codec, HardwarePref, TranscodeSpec};
use tokio::process::Command;
use tokio::time::timeout;
use tracing::{debug, info, warn};

/// What `ffmpeg` reports it can do on this machine.
#[derive(Clone, Debug, Default)]
pub struct Capabilities {
    pub hwaccels: Vec<String>,
    pub encoders: Vec<String>,
}

impl Capabilities {
    pub fn supports_encoder(&self, name: &str) -> bool {
        self.encoders.iter().any(|e| e == name)
    }

    pub fn best_hardware_for(&self, codec: Codec) -> HardwarePref {
        let candidates = match codec {
            Codec::H264 => &[
                ("h264_nvenc", HardwarePref::Nvenc),
                ("h264_qsv", HardwarePref::Qsv),
                ("h264_amf", HardwarePref::Amf),
                ("h264_videotoolbox", HardwarePref::VideoToolbox),
            ][..],
            Codec::Hevc => &[
                ("hevc_nvenc", HardwarePref::Nvenc),
                ("hevc_qsv", HardwarePref::Qsv),
                ("hevc_amf", HardwarePref::Amf),
                ("hevc_videotoolbox", HardwarePref::VideoToolbox),
            ][..],
            Codec::Av1 => &[
                ("av1_nvenc", HardwarePref::Nvenc),
                ("av1_qsv", HardwarePref::Qsv),
                ("av1_amf", HardwarePref::Amf),
                ("av1_videotoolbox", HardwarePref::VideoToolbox),
            ][..],
        };
        for (name, pref) in candidates {
            if self.supports_encoder(name) {
                return *pref;
            }
        }
        HardwarePref::Cpu
    }
}

/// Probe the locally installed ffmpeg for hwaccels + encoder list.
pub async fn probe_capabilities(ffmpeg_bin: &Path) -> Result<Capabilities> {
    let hwaccels = run_capture(ffmpeg_bin, &["-hide_banner", "-hwaccels"])
        .await?
        .lines()
        .skip(1) // first line is "Hardware acceleration methods:"
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();

    let encoders_raw = run_capture(ffmpeg_bin, &["-hide_banner", "-encoders"]).await?;
    // Encoder lines look like " V..... h264_nvenc           NVIDIA NVENC H.264..."
    let mut encoders: Vec<String> = encoders_raw
        .lines()
        .filter_map(|l| {
            let l = l.trim_start();
            if l.starts_with('V') || l.starts_with('A') {
                l.split_whitespace().nth(1).map(|s| s.to_string())
            } else {
                None
            }
        })
        .collect();

    // `ffmpeg -encoders` reports what the binary was built with, not what
    // this host can actually run. A CPU-only machine can list NVENC and CUDA,
    // then fail default jobs when the driver/device is absent. Keep only
    // hardware encoders that pass a tiny real encode on this host.
    const HARDWARE_ENCODERS: &[&str] = &[
        "h264_nvenc",
        "hevc_nvenc",
        "av1_nvenc",
        "h264_qsv",
        "hevc_qsv",
        "av1_qsv",
        "h264_amf",
        "hevc_amf",
        "av1_amf",
        "h264_videotoolbox",
        "hevc_videotoolbox",
        "av1_videotoolbox",
    ];
    for encoder in HARDWARE_ENCODERS {
        if encoders.iter().any(|e| e == encoder) && !probe_encoder(ffmpeg_bin, encoder).await {
            encoders.retain(|e| e != encoder);
        }
    }

    Ok(Capabilities { hwaccels, encoders })
}

async fn probe_encoder(ffmpeg_bin: &Path, encoder: &str) -> bool {
    let result = timeout(
        Duration::from_secs(5),
        Command::new(ffmpeg_bin)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=64x64:r=1",
                "-frames:v",
                "1",
                "-an",
                "-c:v",
                encoder,
                "-f",
                "null",
                "-",
            ])
            .output(),
    )
    .await;
    matches!(result, Ok(Ok(output)) if output.status.success())
}

async fn run_capture(bin: &Path, args: &[&str]) -> Result<String> {
    let out = Command::new(bin)
        .args(args)
        .output()
        .await
        .with_context(|| format!("spawn {} {:?}", bin.display(), args))?;
    if !out.status.success() {
        bail!(
            "{} {:?} exited {}: {}",
            bin.display(),
            args,
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Build the FFmpeg command line for a transcode spec.
///
/// Returns a vec of arg strings (excluding the program name itself). The
/// caller is responsible for setting input/output paths.
pub fn build_args(
    input: &Path,
    output: &Path,
    spec: &TranscodeSpec,
    caps: &Capabilities,
) -> Vec<String> {
    build_args_with_threads(input, output, spec, caps, default_cpu_threads())
}

fn build_args_with_threads(
    input: &Path,
    output: &Path,
    spec: &TranscodeSpec,
    caps: &Capabilities,
    cpu_threads: usize,
) -> Vec<String> {
    let hw = spec
        .hardware_pref
        .unwrap_or_else(|| caps.best_hardware_for(spec.codec));
    let cpu_threads = cpu_threads.max(1).to_string();

    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-y".into(),
        "-loglevel".into(),
        "warning".into(),
        // Bound both decoding and software filter parallelism for this job.
        "-threads:v".into(),
        cpu_threads.clone(),
        "-filter_threads".into(),
        cpu_threads.clone(),
        "-filter_complex_threads".into(),
        cpu_threads.clone(),
    ];

    // Decode on CPU for broad input compatibility. Hardware encoding still
    // accelerates output without requiring a matching hardware decoder.
    // Media is a local file downloaded by the guarded worker. Do not let a
    // playlist/concat manifest cause FFmpeg to open another URL or local file.
    args.extend([
        "-nostdin".into(),
        "-protocol_whitelist".into(), "file".into(),
        "-format_whitelist".into(), INPUT_FORMATS.into(),
        "-i".into(), input.to_string_lossy().into_owned(),
    ]);

    let encoder = spec.codec.ffmpeg_encoder(hw);
    args.extend(["-c:v".into(), encoder.into()]);
    // Set the output encoder's thread budget after the codec selection.
    args.extend(["-threads:v".into(), cpu_threads.clone()]);

    // Per-encoder rate-control defaults aligned with PRD §9 examples.
    match (spec.codec, hw) {
        (_, HardwarePref::Nvenc) => {
            args.extend([
                "-preset".into(),
                "p5".into(),
                "-tune".into(),
                "hq".into(),
                "-rc".into(),
                "vbr".into(),
            ]);
        }
        (Codec::Av1, HardwarePref::Cpu) => {
            args.extend(["-preset".into(), "6".into(), "-crf".into(), "32".into()]);
        }
        (_, HardwarePref::Cpu) => {
            args.extend(["-preset".into(), "medium".into()]);
        }
        _ => {}
    }

    if (spec.codec, hw) == (Codec::Av1, HardwarePref::Cpu) {
        // SVT-AV1 CRF rejects a nonzero target bitrate (and VBR rejects a
        // CRF maxrate). Keep CRF and use the requested bitrate as a ceiling.
        args.extend(["-b:v".into(), "0".into(), "-maxrate".into(), spec.bitrate_bps.to_string()]);
    } else {
        args.extend([
            "-b:v".into(), spec.bitrate_bps.to_string(),
            "-maxrate".into(), (spec.bitrate_bps * 3 / 2).to_string(),
            "-bufsize".into(), (spec.bitrate_bps * 2).to_string(),
        ]);
    }
    args.extend([
        "-g".into(),
        spec.keyframe_interval.to_string(),
        "-vf".into(),
        format!("scale={}:{}", spec.width, spec.height),
    ]);

    args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "128k".into()]);
    args.extend(spec.extra_ffmpeg_args.iter().cloned());
    // Keep caller-provided extra args from accidentally raising the node's
    // per-job CPU share.
    args.extend([
        "-threads:v".into(),
        cpu_threads.clone(),
        "-filter_threads".into(),
        cpu_threads.clone(),
        "-filter_complex_threads".into(),
        cpu_threads.clone(),
    ]);

    args.push(output.to_string_lossy().into_owned());
    args
}

fn default_cpu_threads() -> usize {
    if let Ok(configured) = std::env::var("C0MPUTE_JOB_CPU_THREADS") {
        if let Ok(threads) = configured.parse::<usize>() {
            if threads > 0 {
                return threads;
            }
        }
    }
    let affinity = std::thread::available_parallelism()
        .map(|count| count.get() as f64)
        .unwrap_or(1.0);
    let quota = std::fs::read_to_string("/sys/fs/cgroup/cpu.max")
        .ok()
        .and_then(|contents| {
            let mut fields = contents.split_whitespace();
            let quota = fields.next()?;
            let period = fields.next()?.parse::<f64>().ok()?;
            if quota == "max" {
                return None;
            }
            let quota = quota.parse::<f64>().ok()?;
            (quota > 0.0 && period > 0.0).then_some(quota / period)
        });
    (quota.map_or(affinity, |quota| affinity.min(quota)) / 2.0)
        .ceil()
        .max(1.0) as usize
}

/// Run a transcode from `input_path` to `output_path` using the configured
/// `ffmpeg` binary. Enforces a wall-clock budget.
pub async fn transcode(
    ffmpeg_bin: &Path,
    input_path: &Path,
    output_path: &Path,
    spec: &TranscodeSpec,
    caps: &Capabilities,
    budget: Duration,
) -> Result<PathBuf> {
    transcode_with_limits(
        ffmpeg_bin,
        input_path,
        output_path,
        spec,
        caps,
        budget,
        default_cpu_threads(),
        None,
    )
    .await
}

/// Run FFmpeg with the node's per-job CPU and optional CUDA device limits.
pub async fn transcode_with_limits(
    ffmpeg_bin: &Path,
    input_path: &Path,
    output_path: &Path,
    spec: &TranscodeSpec,
    caps: &Capabilities,
    budget: Duration,
    cpu_threads: usize,
    cuda_visible_devices: Option<&str>,
) -> Result<PathBuf> {
    let hardware = spec
        .hardware_pref
        .unwrap_or_else(|| caps.best_hardware_for(spec.codec));
    let encoder = spec.codec.ffmpeg_encoder(hardware);
    if !caps.supports_encoder(encoder) {
        bail!("ffmpeg encoder {encoder} is unavailable on this worker");
    }

    let args = build_args_with_threads(input_path, output_path, spec, caps, cpu_threads);
    debug!(?args, "spawning ffmpeg");

    let mut command = Command::new(ffmpeg_bin);
    command
        .args(&args)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        // On timeout the wait future is dropped; without this ffmpeg
        // keeps running past the job budget.
        .kill_on_drop(true);
    if let Some(devices) = cuda_visible_devices {
        command.env("CUDA_VISIBLE_DEVICES", devices);
    }
    let child = command
        .spawn()
        .with_context(|| format!("spawn {}", ffmpeg_bin.display()))?;

    let pid = child.id();
    info!(pid, "ffmpeg started");

    let result = timeout(budget, child.wait_with_output()).await;

    match result {
        Ok(Ok(out)) if out.status.success() => Ok(output_path.to_path_buf()),
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            warn!(status = ?out.status, stderr = %stderr, "ffmpeg failed");
            bail!("ffmpeg exited {}: {}", out.status, stderr);
        }
        Ok(Err(e)) => Err(e).context("ffmpeg io error"),
        Err(_) => bail!("ffmpeg exceeded wall-clock budget of {:?}", budget),
    }
}


const INPUT_FORMATS: &str = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,flv,asf,ogg";

// Each variant shares the source timeline and forced 6-second keyframes.
// CPU libx264 is deliberate for this preset: encoder-specific rate-control
// and GOP options are not interchangeable across hardware implementations.
const HLS_LADDER: [(u32, u32, u32, u32); 4] = [
    (640, 360, 800, 96),
    (854, 480, 1400, 128),
    (1280, 720, 2800, 128),
    (1920, 1080, 5000, 160),
];

fn hls_args(input: &Path, dir: &Path, width: u32, height: u32, video: u32, audio: u32, threads: usize) -> Vec<String> {
    let threads = threads.max(1).to_string();
    vec![
        "-hide_banner".into(), "-loglevel".into(), "error".into(), "-nostdin".into(), "-y".into(),
        "-threads".into(), threads.clone(), "-filter_threads".into(), threads.clone(),
        "-protocol_whitelist".into(), "file".into(),
        "-format_whitelist".into(), INPUT_FORMATS.into(),
        "-i".into(), input.to_string_lossy().into_owned(),
        "-map".into(), "0:v:0".into(), "-map".into(), "0:a:0?".into(),
        "-vf".into(), format!("scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1"),
        "-c:v".into(), "libx264".into(), "-threads:v".into(), threads,
        "-preset".into(), "veryfast".into(), "-pix_fmt".into(), "yuv420p".into(),
        "-b:v".into(), format!("{video}k"), "-maxrate".into(), format!("{video}k"),
        "-bufsize".into(), format!("{}k", video * 2),
        "-sc_threshold".into(), "0".into(), "-flags".into(), "+cgop".into(),
        "-force_key_frames".into(), "expr:gte(t,n_forced*6)".into(),
        "-c:a".into(), "aac".into(), "-b:a".into(), format!("{audio}k"),
        "-f".into(), "hls".into(), "-hls_time".into(), "6".into(),
        "-hls_playlist_type".into(), "vod".into(), "-hls_flags".into(), "independent_segments".into(),
        "-hls_segment_filename".into(), dir.join(format!("{height}p-%06d.ts")).to_string_lossy().into_owned(),
        dir.join(format!("{height}p.m3u8")).to_string_lossy().into_owned(),
    ]
}

/// Encode a four-rendition H.264 HLS VOD into a fresh output directory.
/// One shared time budget covers all four encodes. The caller packages it.
/// For small/portrait sources we retain the four requested canvas sizes and
/// letterbox to preserve aspect ratio.
pub async fn hls_bundle(
    ffmpeg: &Path, input: &Path, dir: &Path, caps: &Capabilities,
    budget: Duration, threads: usize, max_bytes: u64,
) -> Result<()> {
    if !caps.supports_encoder("libx264") {
        bail!("HLS requires the libx264 encoder");
    }
    tokio::fs::create_dir(dir).await.context("create fresh HLS directory")?;
    let mut master = String::from("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n");
    timeout(budget, async {
        for (width, height, video, audio) in HLS_LADDER {
            let args = hls_args(input, dir, width, height, video, audio, threads);
            let child = Command::new(ffmpeg).args(&args)
                .stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true)
                .spawn().context("start HLS encoder")?;
            let out = child.wait_with_output().await?;
            if !out.status.success() {
                bail!("HLS {height}p encode failed: {}", String::from_utf8_lossy(&out.stderr));
            }
            let playlist = tokio::fs::read_to_string(dir.join(format!("{height}p.m3u8"))).await?;
            if !playlist.contains("#EXT-X-ENDLIST") {
                bail!("incomplete HLS playlist");
            }
            let mut count = 0;
            let mut peak_bps = 0u64;
            let mut duration = None;
            for line in playlist.lines() {
                if let Some(value) = line.strip_prefix("#EXTINF:") {
                    let seconds: f64 = value.split(',').next().unwrap_or("").parse()?;
                    if !seconds.is_finite() || seconds <= 0.0 { bail!("invalid segment duration"); }
                    duration = Some(seconds);
                } else if !line.is_empty() && !line.starts_with('#') {
                    if !line.starts_with(&format!("{height}p-")) || !line.ends_with(".ts") ||
                        line.contains('/') || line.contains('\\') {
                        bail!("invalid HLS segment reference");
                    }
                    let meta = tokio::fs::metadata(dir.join(line)).await?;
                    if !meta.is_file() || meta.len() == 0 { bail!("empty HLS segment"); }
                    let secs = duration.take().context("missing EXTINF for segment")?;
                    peak_bps = peak_bps.max((meta.len() as f64 * 8.0 / secs).ceil() as u64);
                    count += 1;
                }
            }
            if count == 0 { bail!("empty HLS rendition"); }
            let mut entries = tokio::fs::read_dir(dir).await?;
            let mut total = 0u64;
            while let Some(entry) = entries.next_entry().await? {
                total = total.checked_add(entry.metadata().await?.len()).context("HLS size overflow")?;
                if total > max_bytes { bail!("HLS bundle exceeds byte cap"); }
            }
            // Include transport overhead; measure segments rather than relying only on target bitrates.
            let bandwidth = peak_bps.max(u64::from(video + audio) * 1100);
            master.push_str(&format!("#EXT-X-STREAM-INF:BANDWIDTH={bandwidth},RESOLUTION={width}x{height}\n{height}p.m3u8\n"));
        }
        tokio::fs::write(dir.join("master.m3u8"), master).await?;
        Ok::<(), anyhow::Error>(())
    }).await.context("HLS exceeded wall-clock budget")??;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn hls_bundle_encodes_four_playable_variants_if_ffmpeg_available() {
        let ffmpeg = Path::new("ffmpeg");
        let Ok(caps) = probe_capabilities(ffmpeg).await else { return; };
        if !caps.supports_encoder("libx264") || !caps.supports_encoder("mpeg4") { return; }
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("input.mp4");
        let status = std::process::Command::new(ffmpeg)
            .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                "color=c=black:s=128x72:r=10", "-t", "1", "-c:v", "mpeg4"])
            .arg(&input).status().unwrap();
        assert!(status.success());
        let bundle = dir.path().join("bundle");
        hls_bundle(ffmpeg, &input, &bundle, &caps, Duration::from_secs(60), 2, 100_000_000)
            .await.unwrap();
        let master = std::fs::read_to_string(bundle.join("master.m3u8")).unwrap();
        assert_eq!(master.matches("#EXT-X-STREAM-INF").count(), 4);
        for (_, height, _, _) in HLS_LADDER {
            let status = std::process::Command::new(ffmpeg)
                .args(["-hide_banner", "-loglevel", "error", "-i"])
                .arg(bundle.join(format!("{height}p.m3u8")))
                .args(["-f", "null", "-"]).status().unwrap();
            assert!(status.success(), "decode {height}p");
        }
    }

    #[test]
    fn nvenc_args_select_encoder_without_forcing_hardware_decode() {
        let caps = Capabilities {
            hwaccels: vec!["cuda".into()],
            encoders: vec!["h264_nvenc".into()],
        };
        let spec = TranscodeSpec {
            codec: Codec::H264,
            bitrate_bps: 5_000_000,
            width: 1920,
            height: 1080,
            keyframe_interval: 60,
            hardware_pref: Some(HardwarePref::Nvenc),
            extra_ffmpeg_args: vec![],
        };
        let args = build_args(Path::new("in.ts"), Path::new("out.ts"), &spec, &caps);
        let joined = args.join(" ");
        assert!(joined.contains("h264_nvenc"));
        assert!(!joined.contains("-hwaccel"));
        assert!(joined.contains("scale=1920:1080"));
    }

    #[test]
    fn cpu_av1_uses_svt() {
        let caps = Capabilities::default();
        let spec = TranscodeSpec {
            codec: Codec::Av1,
            bitrate_bps: 3_000_000,
            width: 1920,
            height: 1080,
            keyframe_interval: 60,
            hardware_pref: Some(HardwarePref::Cpu),
            extra_ffmpeg_args: vec![],
        };
        let args = build_args(Path::new("in.ts"), Path::new("out.ts"), &spec, &caps);
        assert!(args.iter().any(|a| a == "libsvtav1"));
        assert!(args.windows(2).any(|a| a[0] == "-b:v" && a[1] == "0"));
        assert!(args.windows(2).any(|a| a[0] == "-maxrate" && a[1] == "3000000"));
        assert!(!args.iter().any(|a| a == "-bufsize"));
    }

    #[test]
    fn hardware_selection_checks_the_selected_codec_encoder() {
        let caps = Capabilities {
            hwaccels: vec!["cuda".into()],
            encoders: vec!["h264_nvenc".into(), "libx265".into()],
        };
        assert_eq!(caps.best_hardware_for(Codec::H264), HardwarePref::Nvenc);
        assert_eq!(caps.best_hardware_for(Codec::Hevc), HardwarePref::Cpu);
    }

    #[tokio::test]
    async fn automatic_transcode_presets_produce_decodable_video_when_ffmpeg_supports_them() {
        let ffmpeg = Path::new("ffmpeg");
        let caps = match probe_capabilities(ffmpeg).await {
            Ok(caps) if caps.supports_encoder("libx264") && caps.supports_encoder("mpeg4") => caps,
            Ok(_) => {
                eprintln!("skipping real FFmpeg smoke test: libx264 or mpeg4 encoder unavailable");
                return;
            }
            Err(err) => {
                eprintln!("skipping real FFmpeg smoke test: {err:#}");
                return;
            }
        };

        let dir = tempfile::tempdir().expect("temporary directory");
        let input = dir.path().join("input.mp4");
        let fixture = std::process::Command::new(ffmpeg)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=128x72:r=10",
                "-t",
                "1",
                "-c:v",
                "mpeg4",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(&input)
            .status()
            .expect("run FFmpeg to make test input");
        assert!(fixture.success(), "FFmpeg failed to create test input");

        let presets = [
            ("video-720p", Codec::H264, 2_500_000, 1280, 720),
            ("video-1080p", Codec::H264, 5_000_000, 1920, 1080),
            ("video-4k-hevc", Codec::Hevc, 15_000_000, 3840, 2160),
            ("video-4k-av1", Codec::Av1, 15_000_000, 3840, 2160),
        ];
        for (name, codec, bitrate_bps, width, height) in presets {
            if codec == Codec::Hevc && !caps.supports_encoder("libx265") {
                eprintln!("skipping {name}: libx265 encoder unavailable");
                continue;
            }
            if codec == Codec::Av1 && !caps.supports_encoder("libsvtav1") {
                eprintln!("skipping {name}: libsvtav1 encoder unavailable");
                continue;
            }
            let output = dir.path().join(format!("{name}.mp4"));
            let spec = TranscodeSpec {
                codec,
                bitrate_bps,
                width,
                height,
                keyframe_interval: 60,
                // Exercise the same automatic hardware selection used by CLI presets.
                hardware_pref: if codec == Codec::Av1 { Some(HardwarePref::Cpu) } else { None },
                extra_ffmpeg_args: vec!["-threads".into(), "2".into()],
            };
            transcode(
                ffmpeg,
                &input,
                &output,
                &spec,
                &caps,
                Duration::from_secs(30),
            )
            .await
            .unwrap_or_else(|err| panic!("{name} transcode failed: {err:#}"));
            assert!(
                std::fs::metadata(&output).unwrap().len() > 0,
                "{name} output is empty"
            );

            let verify = std::process::Command::new(ffmpeg)
                .args(["-hide_banner", "-loglevel", "error", "-i"])
                .arg(&output)
                .args(["-f", "null", "-"])
                .status()
                .expect("run FFmpeg to decode transcode output");
            assert!(verify.success(), "FFmpeg could not decode {name} output");
        }
    }
}
