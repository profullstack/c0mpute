//! Long-running sandbox processes (DIP 0055): the `sandbox` rent kind.
//!
//! c0mpute.com hands a rent host a process over the same signed poll as every
//! rental ([`crate::rent`]): `{id: "sbp_...", kind: "sandbox", action,
//! expires, sandbox: {image, env, network, cmd, port, app_name, snapshot_url}}`.
//! `expires` is the process's `paid_until`; the site moves it as each
//! 5-minute block is paid, and the host stops the process when it passes.
//!
//! The container is exec's image (one of [`crate::exec::IMAGES`]) with the
//! shell rentals' isolation: the `c0mpute-apps` bridge behind the apps egress
//! guard (or `--network none` for a sandbox without network), every
//! capability dropped, no-new-privileges, 1 vCPU / 1 GiB / 512 pids, no host
//! mounts, the port (if any) published on this host's loopback only. Unlike
//! exec it keeps a writable root so `/work` can be copied in before start:
//! the host fetches the sandbox's `/work` (a gzipped tar at `snapshot_url`),
//! unpacks it and `docker cp`s it in.
//!
//! The command runs under [`WRAPPER`]: a watchdog ends it when the expiry
//! file passes, even if this node stops polling, and the wrapper exits with
//! the command's own exit code otherwise. The host reports the exit code and
//! a bounded tail of stdout and stderr in its next poll.
//!
//! Previews: a process with a port is published at
//! `https://<gateway>/a/<app_id>/` with `app_id = app_id_for(<this host's
//! ed25519 key, hex>, <app_name>)`. The id is bound to the host's own key, so
//! no apps record is signed and nothing is placed: a gateway that gets a
//! request for an app id it has no record for asks c0mpute.com which peer
//! serves it ([`resolve_preview`]), checks that the id is that peer's key and
//! the name, and forwards the request over the [`PREVIEW_RPC`] RPC. The host
//! answers only for app ids of processes it runs ([`set_previews`]).
//!
//! WebSockets and server-sent events (a dev server's hot reload: Vite's HMR
//! socket, webpack/Next.js HMR over SSE or a socket) go over
//! [`PREVIEW_STREAM`] instead, with the apps stream machinery
//! ([`crate::apps::stream`]): the gateway writes a hello, the host answers the
//! head from the process's port and then pipes the upgraded connection both
//! ways, or carries the response body as it is produced. Limits are
//! [`preview_limits`]: no byte either way for 30 minutes ends a stream, and
//! none lives past a day (the longest a process runs). A host from before
//! streams refuses the protocol and the gateway falls back to the buffered RPC.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use crate::apps::{proxy, stream};
use crate::apps::record::app_id_for;

/// The RPC a gateway sends a preview's HTTP requests on (an [`proxy::HttpReq`]).
pub const PREVIEW_RPC: &str = "sandbox.preview.http";
/// The libp2p protocol a preview's streamed requests (WebSockets, SSE) travel on.
pub const PREVIEW_STREAM: c0mpute_net::libp2p::StreamProtocol = c0mpute_net::libp2p::StreamProtocol::new("/c0mpute/sandbox-preview-stream/1");
/// The apps owner hex is a 32-byte ed25519 key.
const KEY_HEX_LEN: usize = 64;
pub const MEMORY_MB: u64 = 1024;
pub const CPUS: f64 = 1.0;
pub const PIDS: u32 = 512;
pub const MAX_CMD: usize = 8 * 1024;
pub const MAX_ENV: usize = 64;
pub const MAX_ENV_VALUE: usize = 4096;
pub const MIN_PORT: u16 = 1024;
/// How far ahead a process's paid time may be (the longest process is 24 h).
pub const MAX_AHEAD_SECS: u64 = 26 * 3600;
/// Bytes of stdout and of stderr kept and reported per process.
pub const LOG_TAIL_BYTES: usize = 8 * 1024;
/// Lines `docker logs` is asked for (then cut to [`LOG_TAIL_BYTES`]).
pub const LOG_TAIL_LINES: u32 = 400;
/// Largest gzipped `/work` fetched (the site caps it at 256 MiB).
pub const MAX_SNAPSHOT_GZ: u64 = 512 * 1024 * 1024;
/// Largest unpacked `/work` copied in.
pub const MAX_WORK_TAR: u64 = 2 * 1024 * 1024 * 1024;
/// Exit code the wrapper's watchdog leaves when the paid time ran out.
pub const EXPIRED_EXIT: i64 = 124;

/// What c0mpute.com sends for one process (`sandbox` in a [`crate::rent::Desired`]).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SandboxSpec {
    /// An exec image: a table name (`alpine`) or a pinned ref ([`crate::exec::resolve_image`]).
    pub image: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub network: bool,
    pub cmd: String,
    #[serde(default)]
    pub port: Option<u16>,
    /// The preview's app name (`sbx-<16 hex>-<port>`), with a port.
    #[serde(default)]
    pub app_name: Option<String>,
    /// A short-lived https URL of the sandbox's `/work` as a gzipped tar.
    #[serde(default)]
    pub snapshot_url: Option<String>,
}

/// What this node keeps about a process it runs (on [`crate::rent::Local`]).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SbxLocal {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(default)]
    pub stdout: String,
    #[serde(default)]
    pub stderr: String,
}

/// What a poll reports for one process, next to its status.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SbxReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    pub stdout: String,
    pub stderr: String,
}

impl From<&SbxLocal> for SbxReport {
    fn from(s: &SbxLocal) -> Self {
        SbxReport { exit_code: s.exit_code, stdout: s.stdout.clone(), stderr: s.stderr.clone() }
    }
}

/// `sbp_` and 6 to 40 of `[A-Za-z0-9_-]` (c0mpute.com's process ids).
pub fn valid_process_id(id: &str) -> bool {
    id.strip_prefix("sbp_").is_some_and(|r| (6..=40).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
}

/// The preview app name c0mpute.com derives for a sandbox port: `sbx-<16 hex>-<port>`.
pub fn valid_app_name(name: &str, port: u16) -> bool {
    let Some(rest) = name.strip_prefix("sbx-") else { return false };
    let Some((hex16, p)) = rest.split_once('-') else { return false };
    hex16.len() == 16 && hex16.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) && p == port.to_string()
}

fn valid_env_key(k: &str) -> bool {
    !k.is_empty() && k.len() <= 128 && k.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Why this process cannot run here, or None. `expires` is unix seconds.
pub fn refuse(id: &str, spec: Option<&SandboxSpec>, expires: u64, now: u64) -> Option<String> {
    if !valid_process_id(id) {
        return Some("bad process id".into());
    }
    let Some(s) = spec else { return Some("a sandbox process needs its spec".into()) };
    if expires > now + MAX_AHEAD_SECS {
        return Some("paid time is more than a day out".into());
    }
    if crate::exec::resolve_image(&s.image).is_none() {
        return Some(format!("image {:?} is not offered (alpine, python, node, debian)", s.image));
    }
    if s.cmd.trim().is_empty() || s.cmd.len() > MAX_CMD || s.cmd.contains('\0') {
        return Some(format!("cmd: 1 to {MAX_CMD} bytes"));
    }
    if s.env.len() > MAX_ENV || !s.env.iter().all(|(k, v)| valid_env_key(k) && v.len() <= MAX_ENV_VALUE && !v.contains('\0')) {
        return Some(format!("env: at most {MAX_ENV} variables, NAME=value"));
    }
    match (s.port, s.app_name.as_deref()) {
        (None, None) => {}
        (None, Some(_)) => return Some("an app name needs a port".into()),
        (Some(p), _) if p < MIN_PORT => return Some(format!("port: {MIN_PORT} to 65535")),
        (Some(_), _) if !s.network => return Some("a port needs a sandbox with network (a sandbox without network has no way in)".into()),
        (Some(p), name) if !name.is_some_and(|n| valid_app_name(n, p)) => return Some("the preview app name does not match the port".into()),
        _ => {}
    }
    if let Some(u) = &s.snapshot_url
        && (!u.starts_with("https://") || u.len() > 2048 || u.chars().any(|c| c.is_whitespace() || c.is_control()))
    {
        return Some("snapshot_url: an https URL".into());
    }
    None
}

/// Runs the command (`$1`) and a watchdog that ends it once the expiry file
/// passes (the site's `paid_until`), so a process stops on time even when
/// this node is offline. Exits with the command's exit code.
pub const WRAPPER: &str = r#"sh -c "$1" &
p=$!
( while [ "$(date +%s)" -lt "$(cat /etc/c0mpute-expires 2>/dev/null || echo 0)" ]; do sleep 5; done
  kill -TERM "$p" 2>/dev/null; sleep 5; kill -KILL "$p" 2>/dev/null; exit 0 ) &
w=$!
trap 'kill -TERM "$p" 2>/dev/null' TERM INT
wait "$p"; c=$?
kill "$w" 2>/dev/null
[ "$(date +%s)" -lt "$(cat /etc/c0mpute-expires 2>/dev/null || echo 0)" ] || c=124
exit "$c""#;

/// `docker create` argv (without `docker`) for one process. Every value is its
/// own argument; the command is the one argument after the wrapper.
pub fn create_argv(id: &str, s: &SandboxSpec, host_port: Option<u16>) -> Vec<String> {
    let image = crate::exec::resolve_image(&s.image).map(|(_, full)| full).unwrap_or(crate::exec::DEFAULT_IMAGE);
    let mem = format!("{MEMORY_MB}m");
    let mut a: Vec<String> = vec!["create".into(), "--name".into(), crate::rent::container_name(id)];
    for (flag, v) in [
        ("--restart", "no".to_string()),
        ("--network", if s.network { crate::rent::NETWORK.to_string() } else { "none".to_string() }),
        ("--memory", mem.clone()),
        ("--memory-swap", mem),
        ("--cpus", format!("{CPUS}")),
        ("--pids-limit", PIDS.to_string()),
        ("--security-opt", "no-new-privileges".into()),
        ("--cap-drop", "ALL".into()),
        ("--log-opt", "max-size=5m".into()),
        ("--log-opt", "max-file=2".into()),
        ("--stop-timeout", "10".into()),
        ("-w", "/work".into()),
        ("--entrypoint", String::new()),
    ] {
        a.push(flag.into());
        a.push(v);
    }
    for (lk, lv) in [(crate::rent::LABEL.to_string(), "1".to_string()), (format!("{}.id", crate::rent::LABEL), id.to_string()), (format!("{}.kind", crate::rent::LABEL), "sandbox".to_string())] {
        a.push("--label".into());
        a.push(format!("{lk}={lv}"));
    }
    if let (Some(hp), Some(p)) = (host_port, s.port) {
        a.push("-p".into());
        a.push(format!("127.0.0.1:{hp}:{p}/tcp"));
    }
    a.push("-e".into());
    a.push("HOME=/work".into());
    for (k, v) in &s.env {
        a.push("-e".into());
        a.push(format!("{k}={v}"));
    }
    a.push(image.into());
    a.extend(["sh".into(), "-c".into(), WRAPPER.into(), "c0".into(), s.cmd.clone()]);
    a
}

/// A tar holding one directory entry, `work/` (0755, root): copied to `/` it
/// makes `/work` in a created container, which `docker cp` needs as a target.
pub fn work_dir_tar() -> Vec<u8> {
    let mut h = [0u8; 512];
    let put = |h: &mut [u8; 512], at: usize, v: &[u8]| h[at..at + v.len()].copy_from_slice(v);
    put(&mut h, 0, b"work/");
    put(&mut h, 100, b"0000755\0");
    put(&mut h, 108, b"0000000\0");
    put(&mut h, 116, b"0000000\0");
    put(&mut h, 124, b"00000000000\0");
    put(&mut h, 136, b"00000000000\0");
    put(&mut h, 148, b"        ");
    h[156] = b'5';
    put(&mut h, 257, b"ustar\0");
    put(&mut h, 263, b"00");
    let sum: u32 = h.iter().map(|b| u32::from(*b)).sum();
    put(&mut h, 148, format!("{sum:06o}\0 ").as_bytes());
    let mut out = h.to_vec();
    out.extend_from_slice(&[0u8; 1024]);
    out
}

/// The last `max` bytes of `s` on a char boundary.
pub fn tail_bytes(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut i = s.len() - max;
    while !s.is_char_boundary(i) {
        i += 1;
    }
    s[i..].to_string()
}

// ── docker ──────────────────────────────────────────────────────────────

async fn docker_with_stdin(args: &[String], file: &Path, timeout: Duration) -> Result<()> {
    let f = std::fs::File::open(file).with_context(|| format!("open {}", file.display()))?;
    let out = tokio::time::timeout(timeout, crate::container::command().args(args).stdin(Stdio::from(f)).kill_on_drop(true).output())
        .await
        .context("docker cp timed out")?
        .context("run docker")?;
    if !out.status.success() {
        bail!("docker {}: {}", args.first().map(String::as_str).unwrap_or(""), String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}

fn scratch_dir() -> PathBuf {
    crate::rent::state_path().and_then(|p| p.parent().map(Path::to_path_buf)).unwrap_or_else(std::env::temp_dir).join("sandbox")
}

/// Make `/work` in the created container `name` and copy the sandbox's files
/// into it (fetched from `snapshot_url`, when there is one).
pub async fn load_work(name: &str, snapshot_url: Option<&str>) -> Result<()> {
    let dir = scratch_dir();
    std::fs::create_dir_all(&dir)?;
    let mk = dir.join(format!("{name}.mkdir.tar"));
    std::fs::write(&mk, work_dir_tar())?;
    let r = docker_with_stdin(&["cp".into(), "-".into(), format!("{name}:/")], &mk, Duration::from_secs(60)).await;
    let _ = std::fs::remove_file(&mk);
    r.context("make /work")?;
    let Some(url) = snapshot_url else { return Ok(()) };
    let gz = dir.join(format!("{name}.tar.gz"));
    let tar = dir.join(format!("{name}.tar"));
    let res: Result<()> = async {
        fetch_to(url, &gz).await?;
        let (g, t) = (gz.clone(), tar.clone());
        tokio::task::spawn_blocking(move || gunzip_capped(&g, &t, MAX_WORK_TAR)).await??;
        docker_with_stdin(&["cp".into(), "-".into(), format!("{name}:/work")], &tar, Duration::from_secs(600)).await
    }
    .await;
    let _ = std::fs::remove_file(&gz);
    let _ = std::fs::remove_file(&tar);
    res.context("load /work")
}

async fn fetch_to(url: &str, to: &Path) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let client = reqwest::Client::builder().timeout(Duration::from_secs(600)).build()?;
    let mut res = client.get(url).send().await?.error_for_status().context("fetch /work")?;
    let mut f = tokio::fs::File::create(to).await?;
    let mut n: u64 = 0;
    while let Some(chunk) = res.chunk().await? {
        n += chunk.len() as u64;
        if n > MAX_SNAPSHOT_GZ {
            bail!("/work is over {MAX_SNAPSHOT_GZ} bytes gzipped");
        }
        f.write_all(&chunk).await?;
    }
    f.flush().await?;
    Ok(())
}

/// Gunzip `from` into `to`, refusing more than `cap` bytes unpacked.
pub fn gunzip_capped(from: &Path, to: &Path, cap: u64) -> Result<()> {
    use std::io::Read;
    let dec = flate2::read::GzDecoder::new(std::fs::File::open(from)?);
    let mut out = std::fs::File::create(to)?;
    let n = std::io::copy(&mut dec.take(cap + 1), &mut out).context("unpack /work")?;
    if n > cap {
        bail!("/work is over {cap} bytes unpacked");
    }
    Ok(())
}

/// The container's exit code, once it has exited.
pub async fn exit_code(name: &str) -> Option<i64> {
    let out = tokio::time::timeout(Duration::from_secs(30), crate::container::command().args(["inspect", "-f", "{{.State.ExitCode}}", name]).stdin(Stdio::null()).kill_on_drop(true).output()).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

/// The tail of the container's stdout and stderr (each cut to [`LOG_TAIL_BYTES`]).
pub async fn logs(name: &str) -> Option<(String, String)> {
    let out = tokio::time::timeout(
        Duration::from_secs(30),
        crate::container::command().args(["logs", "--tail", &LOG_TAIL_LINES.to_string(), name]).stdin(Stdio::null()).kill_on_drop(true).output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    Some((tail_bytes(&String::from_utf8_lossy(&out.stdout), LOG_TAIL_BYTES), tail_bytes(&String::from_utf8_lossy(&out.stderr), LOG_TAIL_BYTES)))
}

// ── previews: the host side ─────────────────────────────────────────────

static PREVIEWS: OnceLock<Mutex<HashMap<String, u16>>> = OnceLock::new();

fn previews() -> &'static Mutex<HashMap<String, u16>> {
    PREVIEWS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The app ids this host serves and the loopback port behind each (the rent
/// agent sets it after every poll, so a stopped process stops answering).
pub fn set_previews(map: HashMap<String, u16>) {
    if let Ok(mut g) = previews().lock() {
        *g = map;
    }
}

pub fn preview_port(app_id: &str) -> Option<u16> {
    previews().lock().ok().and_then(|g| g.get(app_id).copied())
}

/// The preview app ids for the running processes in `state`: `(app_id, host port)`.
pub fn preview_map(owner_hex: &str, state: &crate::rent::State) -> HashMap<String, u16> {
    state
        .values()
        .filter(|l| l.kind == crate::rent::Kind::Sandbox && l.status == "running" && l.port != 0)
        .filter_map(|l| Some((app_id_for(owner_hex, l.sbx.as_ref()?.app_name.as_deref()?), l.port)))
        .collect()
}

/// Answer one preview request on this host.
pub async fn serve_preview(req: &proxy::HttpReq) -> proxy::HttpResp {
    match preview_port(&req.app_id) {
        Some(port) => proxy::forward_local(port, req).await,
        None => proxy::HttpResp {
            status: 404,
            headers: vec![("content-type".into(), "text/plain; charset=utf-8".into())],
            body: b"this sandbox preview is not running here".to_vec(),
        },
    }
}

struct PreviewHandler;

#[async_trait::async_trait]
impl c0mpute_net::RpcHandler for PreviewHandler {
    async fn handle(&self, _peer: c0mpute_net::PeerId, body: Vec<u8>) -> std::result::Result<Vec<u8>, String> {
        let req: proxy::HttpReq = serde_json::from_slice(&body).map_err(|_| "bad request".to_string())?;
        serde_json::to_vec(&serve_preview(&req).await).map_err(|e| e.to_string())
    }
}

/// Serve previews on this host (rent hosts, at worker start): buffered
/// requests on [`PREVIEW_RPC`], WebSockets and SSE on [`PREVIEW_STREAM`].
pub fn serve_previews(net: &c0mpute_net::Libp2pNetwork) {
    serve_preview_rpc(net);
    serve_preview_streams(net);
}

/// Serve only the buffered [`PREVIEW_RPC`] (what hosts from before streams do).
pub fn serve_preview_rpc(net: &c0mpute_net::Libp2pNetwork) {
    net.register_rpc(PREVIEW_RPC, Arc::new(PreviewHandler));
}

/// Stream limits for previews. A dev server's hot-reload socket can sit
/// silent for as long as nobody edits a file, and Vite reloads the page when
/// it drops, so the idle cut-off is long; no stream outlives the longest
/// process (a day). `enabled` follows the gateway's own `[apps]` streams switch.
pub fn preview_limits(enabled: bool) -> stream::Limits {
    stream::Limits { enabled, idle: Duration::from_secs(30 * 60), max: Duration::from_secs(24 * 3600), ..stream::Limits::default() }
}

static HELD: OnceLock<stream::Held> = OnceLock::new();

/// Host side of one streamed preview request: read the hello, find the
/// process's port, and carry the stream (refused when no process here has
/// that preview, so the gateway answers 503 rather than hanging).
pub async fn serve_preview_stream<S: stream::Duplex>(mut s: S) -> Result<()> {
    let hello = stream::read_hello(&mut s).await?;
    let app = hello.req.app_id.clone();
    let Some(port) = preview_port(&app) else {
        stream::refuse(s).await;
        bail!("{app}: no sandbox process here has this preview");
    };
    let limits = preview_limits(true);
    let (slot, drain) = match HELD.get_or_init(stream::Held::default).admit(&app, limits.per_app) {
        Ok(x) => x,
        Err(why) => {
            stream::refuse(s).await;
            bail!("{app}: {why}");
        }
    };
    let end = stream::serve(s, port, &hello, &limits, drain).await;
    drop(slot);
    tracing::debug!(app = %app, upgrade = ?hello.upgrade, ?end, "sandbox preview: stream closed");
    Ok(())
}

/// Accept [`PREVIEW_STREAM`] on this host.
pub fn serve_preview_streams(net: &c0mpute_net::Libp2pNetwork) {
    use futures::StreamExt;
    let mut incoming = match net.stream_control().accept(PREVIEW_STREAM) {
        Ok(i) => i,
        Err(e) => {
            tracing::warn!(err = %e, "sandbox previews: cannot accept streamed requests; WebSockets and SSE to previews go buffered");
            return;
        }
    };
    tokio::spawn(async move {
        while let Some((peer, s)) = incoming.next().await {
            tokio::spawn(async move {
                if let Err(e) = serve_preview_stream(s).await {
                    tracing::debug!(%peer, err = %format!("{e:#}"), "sandbox preview: stream refused");
                }
            });
        }
    });
}

// ── previews: the gateway side ──────────────────────────────────────────

/// The ed25519 key (hex) inside a peer id, the owner a preview's app id is bound to.
pub fn peer_key_hex(peer: &str) -> Option<String> {
    let pid: c0mpute_net::PeerId = peer.parse().ok()?;
    // An ed25519 peer id is an identity multihash: code 0, length (< 128, one
    // varint byte), then the protobuf-encoded public key.
    let b = pid.to_bytes();
    if b.len() < 3 || b[0] != 0 || usize::from(b[1]) != b.len() - 2 {
        return None;
    }
    let pk = c0mpute_net::libp2p::identity::PublicKey::try_decode_protobuf(&b[2..]).ok()?;
    let hex = hex::encode(pk.try_into_ed25519().ok()?.to_bytes());
    (hex.len() == KEY_HEX_LEN).then_some(hex)
}

/// Is `app_id` the preview `name` of `peer` (its own key)?
pub fn preview_matches(app_id: &str, peer: &str, name: &str) -> bool {
    name.starts_with("sbx-") && peer_key_hex(peer).is_some_and(|k| app_id_for(&k, name) == app_id)
}

const RESOLVED_TTL: Duration = Duration::from_secs(60);
const UNKNOWN_TTL: Duration = Duration::from_secs(20);

static RESOLVED: OnceLock<Mutex<HashMap<String, (Instant, Option<String>)>>> = OnceLock::new();

fn site() -> String {
    std::env::var("C0MPUTE_URL").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "https://c0mpute.com".into()).trim_end_matches('/').to_string()
}

#[derive(Deserialize)]
struct Resolved {
    peer: String,
    name: String,
}

/// The peer that serves the sandbox preview `app_id`, from c0mpute.com
/// (`GET /api/v1/sandboxes/previews/<app_id>`), checked against the peer's
/// key. Answers (and misses) are kept for a minute (20 s).
pub async fn resolve_preview(app_id: &str) -> Option<String> {
    let cache = RESOLVED.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((at, hit)) = cache.lock().ok().and_then(|g| g.get(app_id).cloned()) {
        let ttl = if hit.is_some() { RESOLVED_TTL } else { UNKNOWN_TTL };
        if at.elapsed() < ttl {
            return hit;
        }
    }
    let url = format!("{}/api/v1/sandboxes/previews/{app_id}", site());
    let got = async {
        let r = reqwest::Client::new().get(&url).timeout(Duration::from_secs(5)).send().await.ok()?;
        if !r.status().is_success() {
            return None;
        }
        let v: Resolved = r.json().await.ok()?;
        preview_matches(app_id, &v.peer, &v.name).then_some(v.peer)
    }
    .await;
    if let Ok(mut g) = cache.lock() {
        if g.len() > 10_000 {
            g.clear();
        }
        g.insert(app_id.to_string(), (Instant::now(), got.clone()));
    }
    got
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> SandboxSpec {
        SandboxSpec { image: "node".into(), env: BTreeMap::from([("FOO".into(), "bar".into())]), network: true, cmd: "npm run dev".into(), port: Some(3000), app_name: Some("sbx-0123456789abcdef-3000".into()), snapshot_url: Some("https://c0mpute.com/api/v1/sandboxes/sbx_abc/snapshot?x=ro_1".into()) }
    }

    #[test]
    fn process_ids_and_app_names() {
        assert!(valid_process_id("sbp_AbC-12_xyz"));
        assert!(!valid_process_id("rent_abcdefgh"));
        assert!(!valid_process_id("sbp_abc"));
        assert!(!valid_process_id("sbp_abc def"));
        assert!(valid_app_name("sbx-0123456789abcdef-3000", 3000));
        assert!(!valid_app_name("sbx-0123456789abcdef-3000", 3001));
        assert!(!valid_app_name("sbx-0123456789ABCDEF-3000", 3000));
        assert!(!valid_app_name("app-0123456789abcdef-3000", 3000));
    }

    #[test]
    fn refusals() {
        let now = 1_000_000;
        assert_eq!(refuse("sbp_abcdef12", Some(&spec()), now + 600, now), None);
        let r = |s: SandboxSpec| refuse("sbp_abcdef12", Some(&s), now + 600, now).unwrap_or_default();
        assert!(refuse("sbp_abcdef12", None, now + 600, now).unwrap().contains("spec"));
        assert!(refuse("bad", Some(&spec()), now + 600, now).unwrap().contains("id"));
        assert!(refuse("sbp_abcdef12", Some(&spec()), now + 3 * 86_400, now).unwrap().contains("day"));
        assert!(r(SandboxSpec { image: "ubuntu:latest".into(), ..spec() }).contains("not offered"));
        assert!(r(SandboxSpec { cmd: "  ".into(), ..spec() }).contains("cmd"));
        assert!(r(SandboxSpec { cmd: "x".repeat(MAX_CMD + 1), ..spec() }).contains("cmd"));
        assert!(r(SandboxSpec { env: BTreeMap::from([("1BAD".into(), "x".into())]), ..spec() }).contains("env"));
        assert!(r(SandboxSpec { port: Some(80), app_name: Some("sbx-0123456789abcdef-80".into()), ..spec() }).contains("port"));
        assert!(r(SandboxSpec { network: false, ..spec() }).contains("network"));
        assert!(r(SandboxSpec { app_name: Some("sbx-0123456789abcdef-4000".into()), ..spec() }).contains("app name"));
        assert!(r(SandboxSpec { port: None, ..spec() }).contains("needs a port"));
        assert!(r(SandboxSpec { snapshot_url: Some("http://169.254.169.254/".into()), ..spec() }).contains("https"));
        // No port, no network: fine.
        assert_eq!(refuse("sbp_abcdef12", Some(&SandboxSpec { network: false, port: None, app_name: None, snapshot_url: None, ..spec() }), now + 600, now), None);
    }

    #[test]
    fn container_is_locked_down() {
        let a = create_argv("sbp_abcdef12", &spec(), Some(28010));
        let j = a.join(" ");
        for f in ["--cap-drop ALL", "--security-opt no-new-privileges", "--network c0mpute-apps", "--memory 1024m", "--memory-swap 1024m", "--cpus 1", "--pids-limit 512", "--restart no", "-p 127.0.0.1:28010:3000/tcp", "-w /work", "HOME=/work", "FOO=bar", "c0mpute.rent.kind=sandbox"] {
            assert!(j.contains(f), "missing {f} in {j}");
        }
        assert!(!a.iter().any(|x| x == "-v" || x == "--volume" || x == "--privileged" || x == "--cap-add" || x.starts_with("--mount") || x == "host"), "no host mounts, caps or host network");
        // The pinned image, then the wrapper with the command as its one argument.
        let img = a.iter().position(|x| x.contains("@sha256:")).unwrap();
        assert!(a[img].starts_with("node:22-alpine@sha256:"));
        assert_eq!(&a[img + 1..], &["sh".to_string(), "-c".into(), WRAPPER.into(), "c0".into(), "npm run dev".into()]);
        // No network: no bridge and no published port.
        let off = create_argv("sbp_abcdef12", &SandboxSpec { network: false, port: None, app_name: None, ..spec() }, None).join(" ");
        assert!(off.contains("--network none") && !off.contains(" -p "));
    }

    #[test]
    fn work_dir_tar_is_a_valid_ustar_dir() {
        let t = work_dir_tar();
        assert_eq!(t.len(), 1536);
        assert_eq!(&t[0..5], b"work/");
        assert_eq!(t[156], b'5');
        let mut h = t[..512].to_vec();
        let stored = u32::from_str_radix(std::str::from_utf8(&h[148..154]).unwrap(), 8).unwrap();
        h[148..156].copy_from_slice(b"        ");
        assert_eq!(stored, h.iter().map(|b| u32::from(*b)).sum::<u32>());
    }

    #[test]
    fn gunzip_is_capped() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let gz = dir.path().join("w.tar.gz");
        let mut e = flate2::write::GzEncoder::new(std::fs::File::create(&gz).unwrap(), flate2::Compression::default());
        e.write_all(&vec![0u8; 10_000]).unwrap();
        e.finish().unwrap();
        let out = dir.path().join("w.tar");
        gunzip_capped(&gz, &out, 10_000).unwrap();
        assert_eq!(std::fs::metadata(&out).unwrap().len(), 10_000);
        assert!(gunzip_capped(&gz, &out, 9_999).is_err());
    }

    #[test]
    fn tails_cut_on_char_boundaries() {
        assert_eq!(tail_bytes("hello", 10), "hello");
        assert_eq!(tail_bytes("hello", 3), "llo");
        assert_eq!(tail_bytes("aé", 1), "");
        assert_eq!(tail_bytes("aéb", 2), "b");
    }

    #[test]
    fn previews_are_bound_to_the_hosts_key() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let peer = kp.public().to_peer_id().to_base58();
        let hex = hex::encode(kp.public().try_into_ed25519().unwrap().to_bytes());
        assert_eq!(peer_key_hex(&peer).as_deref(), Some(hex.as_str()));
        let name = "sbx-0123456789abcdef-3000";
        let id = app_id_for(&hex, name);
        assert!(preview_matches(&id, &peer, name));
        assert!(!preview_matches(&id, &peer, "sbx-0123456789abcdef-3001"));
        let other = c0mpute_net::libp2p::identity::Keypair::generate_ed25519().public().to_peer_id().to_base58();
        assert!(!preview_matches(&id, &other, name), "another peer cannot claim this preview");
        assert!(!preview_matches(&app_id_for(&hex, "hits-demo"), &peer, "hits-demo"), "only sandbox preview names");
    }

    #[test]
    fn preview_streams_outlast_a_quiet_dev_server() {
        let l = preview_limits(true);
        assert!(l.enabled && !preview_limits(false).enabled);
        // An HMR socket is silent between edits: half an hour idle, a day at most.
        assert!(l.idle >= Duration::from_secs(30 * 60));
        assert!(l.max >= Duration::from_secs(MAX_AHEAD_SECS - 2 * 3600));
        assert_ne!(PREVIEW_STREAM.as_ref(), crate::apps::stream::PROTOCOL.as_ref());
    }

    #[test]
    fn preview_map_lists_running_ported_processes() {
        use crate::rent::{Kind, Local};
        let mut st = crate::rent::State::new();
        let l = |id: &str, port: u16, status: &str, name: Option<&str>| Local {
            id: id.into(),
            kind: Kind::Sandbox,
            port,
            addr: None,
            expires: 9,
            status: status.into(),
            error: None,
            ended_at: None,
            sbx: Some(SbxLocal { app_name: name.map(str::to_string), ..Default::default() }),
        };
        st.insert("a".into(), l("sbp_aaaaaaaa", 28001, "running", Some("sbx-0123456789abcdef-3000")));
        st.insert("b".into(), l("sbp_bbbbbbbb", 0, "running", None));
        st.insert("c".into(), l("sbp_cccccccc", 28002, "exited", Some("sbx-0123456789abcdef-4000")));
        let m = preview_map("ab".repeat(32).as_str(), &st);
        assert_eq!(m.len(), 1);
        assert_eq!(m.get(&app_id_for(&"ab".repeat(32), "sbx-0123456789abcdef-3000")), Some(&28001));
    }
}
