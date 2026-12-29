//! `crawl.screenshot`: a screenshot of one public web page, taken by a
//! worker's own headless Chromium.
//!
//! The node installs nothing. It looks once, at start, for a Chromium the
//! operator already has (`chromium`, `chromium-browser`, `google-chrome`,
//! `chrome-headless-shell` on PATH, `C0MPUTE_CHROMIUM`, or a Playwright
//! download under `~/.cache/ms-playwright`), proves it can launch it headless
//! *with its sandbox*, and advertises [`ROLE_TAG`] only then.
//!
//! Every job:
//!
//! - gets a fresh, empty profile directory (deleted afterwards) and a cleared
//!   environment, so no cookie, cache, login or secret of the operator's is
//!   ever visible to the page;
//! - talks to Chromium over `--remote-debugging-pipe` (fds 3/4), never a TCP
//!   debugging port another local user could reach;
//! - sends **all** of the browser's traffic through a per-job proxy on
//!   loopback that resolves each host itself and connects only to public
//!   addresses ([`crate::net_guard::is_public_ip`]), on ports 80, 443 or
//!   1024 and up. Every redirect and every subresource is a new connection
//!   and is checked again; Chromium's own DNS is switched off
//!   (`--host-resolver-rules=MAP * ~NOTFOUND`), so nothing reaches the
//!   network except through that check. WebRTC may not use non-proxied UDP;
//! - honours the site's robots.txt for the page's path (like `crawl.fetch`)
//!   unless the buyer says it owns the site;
//! - denies downloads, dismisses dialogs, and is capped in time (the job's
//!   `timeout_ms`, at most 60 s, enforced by killing the browser's whole
//!   process group), in bytes transferred (64 MiB) and in image size (8 MiB);
//! - runs Chromium with its own sandbox. `--no-sandbox` is used only inside a
//!   container (`/.dockerenv`, `/run/.containerenv` or `$container`), where
//!   the sandbox cannot start and the container is the boundary; that is
//!   logged at start and documented in docs/node-safety.md.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use c0mpute_net::Libp2pNetwork;
use c0mpute_net::topics::JobStatus;
use c0mpute_store::ChunkStore;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::net_guard;
use crate::runner::{AcceptedJob, WorkerLoad, publish_receipt};

pub const WORKLOAD: &str = "crawl.screenshot";
/// Capability tag: this node has a working headless Chromium.
pub const ROLE_TAG: &str = "c0mpute:crawl:screenshot";

/// Largest image a worker returns.
pub const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
/// The result JSON: the image as base64 plus a little metadata.
pub const MAX_RESULT_BYTES: usize = MAX_IMAGE_BYTES / 3 * 4 + 64 * 1024;
/// Everything one page may pull through the proxy (both directions).
pub const MAX_PAGE_BYTES: u64 = 64 * 1024 * 1024;
/// Tallest full-page capture.
pub const MAX_FULL_PAGE_HEIGHT: u32 = 16_384;
pub const DEFAULT_WIDTH: u32 = 1440;
pub const DEFAULT_HEIGHT: u32 = 900;
pub const DEFAULT_WAIT_MS: u64 = 500;
pub const MAX_WAIT_MS: u64 = 10_000;
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const MIN_TIMEOUT_MS: u64 = 5_000;
pub const MAX_TIMEOUT_MS: u64 = 60_000;
const MAX_USER_AGENT_CHARS: usize = 300;
/// Connections one page may hold open through the proxy at once.
const MAX_PROXY_CONNECTIONS: usize = 48;
/// Jobs queued for the runner (how many *run* is the node budget's call).
const RUNNER_QUEUE: usize = 8;
/// Appended to the browser's own user agent, so sites can tell who asked.
pub const UA_SUFFIX: &str = "c0mpute-screenshot/1 (+https://c0mpute.com/plugins/crawl)";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Png,
    Jpeg,
    Webp,
}

impl Format {
    pub fn name(self) -> &'static str {
        match self {
            Format::Png => "png",
            Format::Jpeg => "jpeg",
            Format::Webp => "webp",
        }
    }
    pub fn mime(self) -> &'static str {
        match self {
            Format::Png => "image/png",
            Format::Jpeg => "image/jpeg",
            Format::Webp => "image/webp",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "png" => Some(Format::Png),
            "jpeg" | "jpg" => Some(Format::Jpeg),
            "webp" => Some(Format::Webp),
            _ => None,
        }
    }
}

/// What a buyer asks for. Field names are the wire format (`v: 1`).
#[derive(Debug, Clone, Deserialize)]
pub struct ScreenshotSpec {
    pub v: u32,
    pub url: String,
    #[serde(default = "default_width")]
    pub width: u32,
    #[serde(default = "default_height")]
    pub height: u32,
    #[serde(default)]
    pub full_page: bool,
    #[serde(default = "default_format")]
    pub format: Format,
    /// 1-100, JPEG and WebP only (default 80).
    #[serde(default)]
    pub quality: Option<u8>,
    /// Extra settle time after the load event (capped at 10 s).
    #[serde(default)]
    pub wait_ms: Option<u64>,
    /// Whole job, browser start to image (5-60 s, default 30 s).
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub user_agent: Option<String>,
    /// Skip the robots.txt check. For a buyer screenshotting its own site.
    #[serde(default)]
    pub ignore_robots: bool,
    /// Route an 18+ page only to operators who opted in to adult crawling.
    #[serde(default)]
    pub adult: bool,
}

fn default_width() -> u32 {
    DEFAULT_WIDTH
}
fn default_height() -> u32 {
    DEFAULT_HEIGHT
}
fn default_format() -> Format {
    Format::Png
}

impl ScreenshotSpec {
    pub fn wait_ms(&self) -> u64 {
        self.wait_ms.unwrap_or(DEFAULT_WAIT_MS).min(MAX_WAIT_MS)
    }
    pub fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS))
    }
    pub fn quality(&self) -> Option<u8> {
        match self.format {
            Format::Png => None,
            _ => Some(self.quality.unwrap_or(80)),
        }
    }
}

pub fn parse_spec(spec: &Value) -> std::result::Result<ScreenshotSpec, String> {
    let s: ScreenshotSpec = serde_json::from_value(spec.clone())
        .map_err(|e| format!("invalid crawl.screenshot spec: {e}"))?;
    if s.v != 1 {
        return Err(format!("unsupported crawl.screenshot spec version {}", s.v));
    }
    let url = url::Url::parse(&s.url).map_err(|e| format!("invalid url: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("url must be http or https".into());
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err("url has no host".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("url may not carry a user name or password".into());
    }
    if s.url.len() > 4096 {
        return Err("url is longer than 4096 characters".into());
    }
    if !(320..=3840).contains(&s.width) {
        return Err("width must be 320 to 3840".into());
    }
    if !(240..=4320).contains(&s.height) {
        return Err("height must be 240 to 4320".into());
    }
    if let Some(q) = s.quality {
        if s.format == Format::Png {
            return Err("quality applies to jpeg and webp only".into());
        }
        if !(1..=100).contains(&q) {
            return Err("quality must be 1 to 100".into());
        }
    }
    if s.wait_ms.is_some_and(|w| w > MAX_WAIT_MS) {
        return Err(format!("wait_ms must be at most {MAX_WAIT_MS}"));
    }
    if s.timeout_ms.is_some_and(|t| !(MIN_TIMEOUT_MS..=MAX_TIMEOUT_MS).contains(&t)) {
        return Err(format!("timeout_ms must be {MIN_TIMEOUT_MS} to {MAX_TIMEOUT_MS}"));
    }
    if let Some(ua) = &s.user_agent {
        let bad = ua.is_empty()
            || ua.chars().count() > MAX_USER_AGENT_CHARS
            || !ua.chars().all(|c| c == ' ' || c.is_ascii_graphic());
        if bad {
            return Err(format!("user_agent must be 1 to {MAX_USER_AGENT_CHARS} printable ASCII characters"));
        }
    }
    Ok(s)
}

/// Capability tags a buyer requires for this job.
pub fn required_capabilities(spec: &Value) -> Vec<String> {
    let mut tags = vec![ROLE_TAG.to_string()];
    if spec.get("adult").and_then(Value::as_bool) == Some(true) {
        // Retain the safety-tag check in the auction. The separate crawl tag
        // still requires this operator to have opted into adult page jobs.
        tags.push(crate::content_policy::ADULT_TAG.to_string());
        tags.push(crate::crawl::ADULT_TAG.to_string());
    }
    tags
}

/// Check a worker's result against the spec it was given: schema, the image
/// decodes, its hash, its magic bytes and its header dimensions.
pub fn valid_result(spec: &ScreenshotSpec, value: &Value) -> bool {
    if value.get("v").and_then(Value::as_u64) != Some(1) {
        return false;
    }
    match value.get("ok").and_then(Value::as_bool) {
        Some(false) => value.get("error").is_some_and(Value::is_string),
        Some(true) => check_output(spec, &value["output"]).is_ok(),
        None => false,
    }
}

/// The image bytes of a valid `ok: true` result.
pub fn result_image(spec: &ScreenshotSpec, value: &Value) -> Result<Vec<u8>> {
    check_output(spec, &value["output"])
}

fn check_output(spec: &ScreenshotSpec, out: &Value) -> Result<Vec<u8>> {
    use base64::Engine as _;
    let b64 = out["image_base64"].as_str().context("no image_base64")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).context("image_base64 is not base64")?;
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        bail!("image is empty or over {MAX_IMAGE_BYTES} bytes");
    }
    if out["size"].as_u64() != Some(bytes.len() as u64) {
        bail!("size does not match the image");
    }
    if out["sha256"].as_str() != Some(sha256_hex(&bytes).as_str()) {
        bail!("sha256 does not match the image");
    }
    if out["format"].as_str() != Some(spec.format.name()) {
        bail!("format is not the one asked for");
    }
    let (fmt, w, h) = inspect_image(&bytes).context("not a PNG, JPEG or WebP image")?;
    if fmt != spec.format {
        bail!("image bytes are not {}", spec.format.name());
    }
    if out["width"].as_u64() != Some(w as u64) || out["height"].as_u64() != Some(h as u64) {
        bail!("width/height do not match the image header");
    }
    if w != spec.width {
        bail!("image is {w} px wide, asked for {}", spec.width);
    }
    let height_ok = if spec.full_page { (1..=MAX_FULL_PAGE_HEIGHT).contains(&h) } else { h == spec.height };
    if !height_ok {
        bail!("image is {h} px tall");
    }
    Ok(bytes)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest as _;
    hex::encode(sha2::Sha256::digest(bytes))
}

/// Format and pixel dimensions from an image header.
pub fn inspect_image(bytes: &[u8]) -> Option<(Format, u32, u32)> {
    if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        let (w, h) = webp_dimensions(bytes)?;
        return (w > 0 && h > 0).then_some((Format::Webp, w, h));
    }
    let info = crate::render::inspect_image(bytes)?;
    let fmt = match info.format {
        crate::render::Format::Png => Format::Png,
        crate::render::Format::Jpeg => Format::Jpeg,
        _ => return None,
    };
    Some((fmt, info.width, info.height))
}

fn webp_dimensions(b: &[u8]) -> Option<(u32, u32)> {
    let chunk = &b[12..16];
    let d = &b[20..];
    match chunk {
        b"VP8X" => {
            let w = 1 + u32::from_le_bytes([*d.get(4)?, *d.get(5)?, *d.get(6)?, 0]);
            let h = 1 + u32::from_le_bytes([*d.get(7)?, *d.get(8)?, *d.get(9)?, 0]);
            Some((w, h))
        }
        b"VP8 " => {
            // frame tag (3 bytes), start code 9d 01 2a, then 14-bit sizes.
            if d.get(3..6)? != [0x9d, 0x01, 0x2a] {
                return None;
            }
            let w = u16::from_le_bytes([*d.get(6)?, *d.get(7)?]) as u32 & 0x3fff;
            let h = u16::from_le_bytes([*d.get(8)?, *d.get(9)?]) as u32 & 0x3fff;
            Some((w, h))
        }
        b"VP8L" => {
            if *d.first()? != 0x2f {
                return None;
            }
            let bits = u32::from_le_bytes([*d.get(1)?, *d.get(2)?, *d.get(3)?, *d.get(4)?]);
            Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
        }
        _ => None,
    }
}

// ─── local runtime probe ─────────────────────────────────────────────────

/// What the start-up probe found.
#[derive(Clone, Debug, Default)]
pub struct Runtime {
    /// The browser binary that launched headless (with its sandbox, or inside
    /// a container without it).
    pub chrome: Option<PathBuf>,
    pub version: Option<String>,
    /// `chrome-headless-shell` / Playwright's `headless_shell` (old headless
    /// mode is the only mode it has).
    pub headless_shell: bool,
    /// Running inside a container without Chromium's own sandbox.
    pub no_sandbox: bool,
    /// Why it is not ready, for the log and `worker status`.
    pub reason: Option<String>,
}

impl Runtime {
    pub fn ready(&self) -> bool {
        self.chrome.is_some()
    }
}

static RUNTIME: OnceLock<Runtime> = OnceLock::new();

/// Probe once (launches the browser: a second or two). Call off the async
/// threads.
pub fn runtime() -> &'static Runtime {
    RUNTIME.get_or_init(probe)
}

/// The probe's answer if it has run; never blocks (the advertise loop).
pub fn probed() -> Option<&'static Runtime> {
    RUNTIME.get()
}

fn env_off(v: Option<&str>) -> bool {
    matches!(v.map(|s| s.trim().to_ascii_lowercase()).as_deref(), Some("0" | "false" | "no" | "off"))
}

/// Inside docker / podman / systemd-nspawn.
pub fn in_container() -> bool {
    Path::new("/.dockerenv").exists()
        || Path::new("/run/.containerenv").exists()
        || std::env::var_os("container").is_some_and(|v| !v.is_empty())
}

fn profiles_root() -> PathBuf {
    crate::config::data_dir()
        .unwrap_or_else(|| PathBuf::from("./c0mpute-data"))
        .join("screenshot-profiles")
}

fn is_executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}

fn on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(name)).find(|p| is_executable(p))
}

/// Browser binaries to try, best first.
pub fn candidates() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    if let Some(p) = std::env::var_os("C0MPUTE_CHROMIUM").filter(|v| !v.is_empty()) {
        out.push(PathBuf::from(p));
    }
    for name in [
        "chrome-headless-shell",
        "chromium",
        "chromium-browser",
        "google-chrome",
        "google-chrome-stable",
        "chrome",
    ] {
        if let Some(p) = on_path(name) {
            out.push(p);
        }
    }
    out.extend(playwright_browsers());
    #[cfg(target_os = "macos")]
    for p in [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ] {
        out.push(PathBuf::from(p));
    }
    let mut seen = std::collections::HashSet::new();
    out.retain(|p| is_executable(p) && seen.insert(p.clone()));
    out
}

/// Chromium builds Playwright downloaded (`npx playwright install chromium`),
/// newest revision first, headless shells before full browsers.
fn playwright_browsers() -> Vec<PathBuf> {
    let root = match std::env::var_os("PLAYWRIGHT_BROWSERS_PATH").filter(|v| !v.is_empty() && v != "0") {
        Some(p) => PathBuf::from(p),
        None => {
            let Some(home) = std::env::var_os("HOME") else { return Vec::new() };
            let home = PathBuf::from(home);
            if cfg!(target_os = "macos") {
                home.join("Library/Caches/ms-playwright")
            } else {
                home.join(".cache/ms-playwright")
            }
        }
    };
    let Ok(entries) = std::fs::read_dir(&root) else { return Vec::new() };
    let mut dirs: Vec<(u8, u64, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let (rank, rev) = if let Some(r) = name.strip_prefix("chromium_headless_shell-") {
                (0, r)
            } else if let Some(r) = name.strip_prefix("chromium-") {
                (1, r)
            } else {
                return None;
            };
            Some((rank, rev.parse().ok()?, e.path()))
        })
        .collect();
    dirs.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)));
    let inner = [
        "chrome-headless-shell-linux64/chrome-headless-shell",
        "chrome-linux/headless_shell",
        "chrome-linux64/chrome",
        "chrome-linux/chrome",
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
        "chrome-headless-shell-mac-x64/chrome-headless-shell",
        "chrome-mac/headless_shell",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    ];
    dirs.into_iter()
        .flat_map(|(_, _, d)| inner.iter().map(move |i| d.join(i)))
        .filter(|p| is_executable(p))
        .collect()
}

fn is_headless_shell(p: &Path) -> bool {
    let name = p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    name.contains("headless_shell") || name.contains("headless-shell")
}

/// Flags every launch (probe and jobs) uses.
fn base_args(headless_shell: bool, no_sandbox: bool, profile: &Path) -> Vec<String> {
    let mut a: Vec<String> = vec![
        if headless_shell { "--headless".into() } else { "--headless=new".into() },
        format!("--user-data-dir={}", profile.display()),
        "--disable-gpu".into(),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--disable-background-networking".into(),
        "--disable-component-update".into(),
        "--disable-sync".into(),
        "--disable-default-apps".into(),
        "--disable-extensions".into(),
        "--disable-breakpad".into(),
        "--disable-domain-reliability".into(),
        "--disable-client-side-phishing-detection".into(),
        "--disable-dev-shm-usage".into(),
        "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,CertificateTransparencyComponentUpdater,DialMediaRouteProvider,InterestFeedContentSuggestions".into(),
        "--metrics-recording-only".into(),
        "--no-pings".into(),
        "--mute-audio".into(),
        "--hide-scrollbars".into(),
        "--password-store=basic".into(),
        "--use-mock-keychain".into(),
        "--deny-permission-prompts".into(),
        "--force-webrtc-ip-handling-policy".into(),
        "--webrtc-ip-handling-policy=disable_non_proxied_udp".into(),
    ];
    if no_sandbox {
        a.push("--no-sandbox".into());
    }
    a
}

/// A cleared environment: the page's browser sees none of the worker's
/// variables (tokens, keys), and writes only into the job's profile.
///
/// No TMPDIR: Chromium puts its SingletonSocket in a temp directory, and a
/// Unix socket path may be at most 107 bytes. With TMPDIR inside the profile
/// (~/.local/share/c0mpute/screenshot-profiles/<uuid>/...) the browser died at
/// start ("Socket path too long", then "Failed sending zygote boot message")
/// on every real worker; it now uses the system temp directory.
fn browser_env(profile: &Path) -> Vec<(String, String)> {
    let mut env = vec![
        ("HOME".to_string(), profile.display().to_string()),
        ("XDG_CONFIG_HOME".to_string(), profile.join(".config").display().to_string()),
        ("XDG_CACHE_HOME".to_string(), profile.join(".cache").display().to_string()),
        ("LANG".to_string(), "en_US.UTF-8".to_string()),
    ];
    if let Ok(path) = std::env::var("PATH") {
        env.push(("PATH".to_string(), path));
    }
    env
}

fn probe() -> Runtime {
    if env_off(std::env::var("C0MPUTE_SCREENSHOT").ok().as_deref()) {
        return Runtime { reason: Some("turned off (C0MPUTE_SCREENSHOT=0)".into()), ..Default::default() };
    }
    if !cfg!(unix) {
        return Runtime { reason: Some("screenshots need Linux or macOS".into()), ..Default::default() };
    }
    remove_stale_profiles();
    let list = candidates();
    if list.is_empty() {
        let rt = Runtime {
            reason: Some(
                "no headless Chromium found (apt install chromium, or npx playwright install chromium-headless-shell)".into(),
            ),
            ..Default::default()
        };
        info!(workload = WORKLOAD, reason = rt.reason.as_deref().unwrap_or(""), "screenshot: not serving");
        return rt;
    }
    let container = in_container();
    let mut first_error: Option<String> = None;
    // Browsers that cannot start for a reason their neighbours share: launching
    // those too only crashes more browsers at every worker start.
    let mut blocked: Vec<PathBuf> = Vec::new();
    let mut sandbox_refused = false;
    let mut launches = 0;
    for bin in list {
        if launches == 4 {
            break;
        }
        if blocked.iter().any(|dir| bin.starts_with(dir)) {
            continue;
        }
        launches += 1;
        let shell = is_headless_shell(&bin);
        match try_launch(&bin, shell, false) {
            Ok(()) => return found(bin, shell, false),
            Err(e) => {
                if container && try_launch(&bin, shell, true).is_ok() {
                    return found(bin, shell, true);
                }
                let text = format!("{e:#}");
                if no_usable_sandbox(&text) {
                    sandbox_refused = true;
                    blocked.push(sandbox_family(&bin));
                }
                first_error.get_or_insert_with(|| format!("{}: {text}", bin.display()));
            }
        }
    }
    let rt = Runtime {
        reason: Some(not_serving_reason(
            &first_error.unwrap_or_default(),
            sandbox_refused && apparmor_restricts_userns(),
        )),
        ..Default::default()
    };
    warn!(workload = WORKLOAD, reason = rt.reason.as_deref().unwrap_or(""), "screenshot: not serving");
    rt
}

/// Chromium's own words when neither its namespace sandbox nor a setuid helper
/// can start (zygote_host_impl_linux.cc). It aborts right after printing them.
fn no_usable_sandbox(output: &str) -> bool {
    output.contains("No usable sandbox")
}

/// The directory whose browsers share a sandbox refusal with `bin`: the whole
/// Playwright download directory (every revision in it is refused for the same
/// reason: no AppArmor profile covers that tree), else the binary's own
/// directory.
fn sandbox_family(bin: &Path) -> PathBuf {
    let mut dir = PathBuf::new();
    for part in bin.components() {
        dir.push(part);
        if part.as_os_str() == "ms-playwright" {
            return dir;
        }
    }
    bin.parent().map(Path::to_path_buf).unwrap_or(dir)
}

/// Ubuntu 23.10 and newer: a program may make a user namespace only if an
/// AppArmor profile grants it `userns`. Chromium builds its sandbox from one.
fn apparmor_restricts_userns() -> bool {
    std::fs::read_to_string("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
        .is_ok_and(|v| v.trim() == "1")
}

/// Why the node serves no screenshots, with the fix first when it is known.
fn not_serving_reason(first_error: &str, apparmor_userns: bool) -> String {
    if apparmor_userns {
        format!(
            "Chromium did not start headless with its sandbox: AppArmor lets only programs with a profile make a \
             user namespace here (kernel.apparmor_restrict_unprivileged_userns=1) and this browser has none. Give \
             it a profile that grants `userns` (docs/node-safety.md, \"Web page screenshots\"; the node operator \
             script installs one), then restart the worker ({first_error})"
        )
    } else {
        format!("Chromium did not start headless with its sandbox ({first_error})")
    }
}

/// Profiles a killed worker left behind (older than any job can run).
fn remove_stale_profiles() {
    let Ok(entries) = std::fs::read_dir(profiles_root()) else { return };
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > Duration::from_secs(15 * 60));
        if old {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

fn found(bin: PathBuf, headless_shell: bool, no_sandbox: bool) -> Runtime {
    let version = run_capture(std::process::Command::new(&bin).arg("--version"), Duration::from_secs(15))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if no_sandbox {
        warn!(
            browser = %bin.display(),
            "screenshot: inside a container, Chromium runs with --no-sandbox (the container is the boundary)"
        );
    }
    info!(
        workload = WORKLOAD,
        browser = %bin.display(),
        version = version.as_deref().unwrap_or("?"),
        sandbox = !no_sandbox,
        "screenshot: serving"
    );
    Runtime { chrome: Some(bin), version, headless_shell, no_sandbox, reason: None }
}

/// Launch the browser headless on about:blank and have it write a PNG.
fn try_launch(bin: &Path, headless_shell: bool, no_sandbox: bool) -> Result<()> {
    let profile = profiles_root().join(format!("probe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&profile).context("create the probe profile")?;
    let out = profile.join("probe.png");
    let mut cmd = std::process::Command::new(bin);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        // SAFETY: close_fds_from is async-signal-safe.
        unsafe {
            cmd.pre_exec(|| {
                close_fds_from(3);
                no_core_dump();
                Ok(())
            });
        }
    }
    cmd.args(base_args(headless_shell, no_sandbox, &profile))
        .arg(format!("--screenshot={}", out.display()))
        .arg("--window-size=320,240")
        .arg("about:blank")
        .env_clear()
        .envs(browser_env(&profile));
    let res = run_capture(&mut cmd, Duration::from_secs(45));
    let ok = std::fs::read(&out).is_ok_and(|b| b.starts_with(b"\x89PNG"));
    let _ = std::fs::remove_dir_all(&profile);
    if ok {
        Ok(())
    } else {
        let tail: String = res.unwrap_or_default().lines().rev().take(3).collect::<Vec<_>>().join(" | ");
        Err(anyhow!("no screenshot written{}", if tail.is_empty() { String::new() } else { format!(": {tail}") }))
    }
}

/// For the probe only. A browser that cannot build its sandbox aborts on
/// purpose (SIGTRAP), and the machine's crash handler would store a core of
/// the browser for every binary tried, at every worker start. With a core
/// limit of zero nothing is stored (systemd-coredump logs that the process
/// ended without a core dump). Jobs keep the machine's limit: a browser that
/// crashes on a real page is worth a core.
#[cfg(unix)]
fn no_core_dump() {
    let none = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: setrlimit is async-signal-safe and only reads `none`.
    unsafe {
        libc::setrlimit(libc::RLIMIT_CORE, &none);
    }
}

/// Run to completion (or kill its process group at `timeout`); stdout+stderr.
fn run_capture(cmd: &mut std::process::Command, timeout: Duration) -> Option<String> {
    use std::process::Stdio;
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        cmd.process_group(0);
    }
    let dir = std::env::temp_dir().join(format!("c0mpute-shot-probe-{}", uuid::Uuid::new_v4()));
    let _ = std::fs::create_dir_all(&dir);
    let log = dir.join("out.log");
    let file = std::fs::File::create(&log).ok()?;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(file.try_clone().ok()?)
        .stderr(file)
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < timeout => std::thread::sleep(Duration::from_millis(100)),
            _ => {
                kill_group(child.id());
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    kill_group(child.id());
    let text = std::fs::read_to_string(&log).ok();
    let _ = std::fs::remove_dir_all(&dir);
    text.map(|t| t.chars().take(4000).collect())
}

#[cfg(unix)]
fn kill_group(pid: u32) {
    let Ok(pgid) = libc::pid_t::try_from(pid) else { return };
    if pgid <= 1 {
        return;
    }
    // SAFETY: killpg only sends a signal; the group was created for this child.
    unsafe {
        libc::killpg(pgid, libc::SIGKILL);
    }
}

#[cfg(not(unix))]
fn kill_group(_pid: u32) {}

/// Close every inherited (not close-on-exec) descriptor from `first` up, in
/// a forked child before exec.
///
/// The worker keeps its lock file open across its own re-exec (fd 3, not
/// close-on-exec). Chromium's zygote treats fds from 3 up as its own mapped
/// descriptors; with the lock file sitting on 3 the sandboxed zygote died at
/// boot ("Failed sending zygote boot message: Broken pipe") on every worker,
/// while the same command worked from a shell. A browser must also never hold
/// the worker's lock. Close-on-exec descriptors (std's own exec-error pipe)
/// are left alone: exec closes them.
///
/// Async-signal-safe: only fcntl and close.
#[cfg(unix)]
fn close_fds_from(first: libc::c_int) {
    for fd in first..65_536 {
        // SAFETY: fcntl/close on a descriptor number; EBADF for ones not open.
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            if flags >= 0 && flags & libc::FD_CLOEXEC == 0 {
                libc::close(fd);
            }
        }
    }
}

/// Kills the browser's process group when dropped (job done, timed out or
/// cancelled), and removes the profile.
struct BrowserGuard {
    pid: Option<u32>,
    profile: PathBuf,
}

impl Drop for BrowserGuard {
    fn drop(&mut self) {
        if let Some(pid) = self.pid.take() {
            kill_group(pid);
        }
        let _ = std::fs::remove_dir_all(&self.profile);
    }
}

// ─── the guarded proxy ───────────────────────────────────────────────────

/// Ports a page may reach: the web defaults and unprivileged ports.
pub fn port_allowed(port: u16) -> bool {
    port == 80 || port == 443 || port >= 1024
}

/// Resolve `host` and require every address to pass `allow`.
async fn vet_host(host: &str, port: u16, allow: fn(IpAddr) -> bool) -> Result<Vec<SocketAddr>> {
    if !port_allowed(port) {
        bail!("port {port} is not allowed");
    }
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let addrs: Vec<SocketAddr> = if let Ok(ip) = bare.parse::<IpAddr>() {
        vec![SocketAddr::new(ip, port)]
    } else {
        let lower = bare.to_ascii_lowercase();
        let lower = lower.trim_end_matches('.');
        if lower.is_empty() || lower == "localhost" || lower.ends_with(".localhost") {
            bail!("localhost is not allowed");
        }
        let found: Vec<SocketAddr> = tokio::time::timeout(Duration::from_secs(10), tokio::net::lookup_host((bare, port)))
            .await
            .map_err(|_| anyhow!("resolving {bare} timed out"))?
            .with_context(|| format!("resolve {bare}"))?
            .collect();
        if found.is_empty() {
            bail!("{bare} did not resolve");
        }
        found
    };
    if let Some(bad) = addrs.iter().find(|a| !allow(a.ip())) {
        bail!("{bare} resolves to a non-public address ({})", bad.ip());
    }
    Ok(addrs)
}

struct Proxy {
    port: u16,
    /// Bytes moved through it, both directions.
    bytes: Arc<AtomicU64>,
    /// The last refusal, to explain a failed navigation.
    refused: Arc<Mutex<Option<String>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Proxy {
    fn drop(&mut self) {
        // Dropping the accept task drops its JoinSet, which aborts every
        // connection still open.
        self.task.abort();
    }
}

async fn start_proxy(allow: fn(IpAddr) -> bool, budget: u64) -> Result<Proxy> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.context("bind the screenshot proxy")?;
    let port = listener.local_addr()?.port();
    let bytes = Arc::new(AtomicU64::new(0));
    let refused = Arc::new(Mutex::new(None));
    let (b, r) = (bytes.clone(), refused.clone());
    let task = tokio::spawn(async move {
        let slots = Arc::new(tokio::sync::Semaphore::new(MAX_PROXY_CONNECTIONS));
        let mut conns = tokio::task::JoinSet::new();
        loop {
            let Ok((stream, _)) = listener.accept().await else { break };
            let Ok(permit) = slots.clone().acquire_owned().await else { break };
            let (b, r) = (b.clone(), r.clone());
            conns.spawn(async move {
                let _permit = permit;
                if let Err(e) = proxy_conn(stream, allow, b, budget).await {
                    let msg = format!("{e:#}");
                    if let Ok(mut slot) = r.lock() {
                        *slot = Some(msg);
                    }
                }
            });
            while conns.try_join_next().is_some() {}
        }
    });
    Ok(Proxy { port, bytes, refused, task })
}

/// Read one request head (up to 16 KiB). Returns the head and any bytes
/// after it.
async fn read_head(stream: &mut tokio::net::TcpStream) -> Result<(String, Vec<u8>)> {
    use tokio::io::AsyncReadExt as _;
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    loop {
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buf.split_off(end + 4);
            let head = String::from_utf8(buf).context("request head is not UTF-8")?;
            return Ok((head, rest));
        }
        if buf.len() > 16 * 1024 {
            bail!("request head too large");
        }
        let n = tokio::time::timeout(Duration::from_secs(15), stream.read(&mut chunk))
            .await
            .map_err(|_| anyhow!("request head timed out"))??;
        if n == 0 {
            bail!("closed before the request head");
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

async fn proxy_conn(
    mut client: tokio::net::TcpStream,
    allow: fn(IpAddr) -> bool,
    bytes: Arc<AtomicU64>,
    budget: u64,
) -> Result<()> {
    use tokio::io::AsyncWriteExt as _;
    let (head, rest) = read_head(&mut client).await?;
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split(' ');
    let (method, target, version) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().unwrap_or("HTTP/1.1"));
    let connect = method.eq_ignore_ascii_case("CONNECT");
    let (host, port, origin_form) = if connect {
        let u = url::Url::parse(&format!("http://{target}/")).context("bad CONNECT target")?;
        let host = u.host_str().context("CONNECT without a host")?.to_string();
        (host, u.port().unwrap_or(443), String::new())
    } else {
        let u = url::Url::parse(target).context("proxy request is not an absolute URL")?;
        if u.scheme() != "http" {
            bail!("scheme {} is not allowed", u.scheme());
        }
        let host = u.host_str().context("request without a host")?.to_string();
        let port = u.port_or_known_default().unwrap_or(80);
        let path = &u[url::Position::BeforePath..];
        (host, port, if path.is_empty() { "/".to_string() } else { path.to_string() })
    };
    let addrs = match vet_host(&host, port, allow).await {
        Ok(a) => a,
        Err(e) => {
            let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            return Err(e);
        }
    };
    let mut upstream = None;
    for addr in &addrs {
        if let Ok(Ok(s)) = tokio::time::timeout(Duration::from_secs(10), tokio::net::TcpStream::connect(addr)).await {
            upstream = Some(s);
            break;
        }
    }
    let Some(mut upstream) = upstream else {
        let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
        bail!("could not connect to {host}:{port}");
    };
    if connect {
        client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await?;
    } else {
        let mut out = format!("{method} {origin_form} {version}\r\n");
        for line in lines.filter(|l| !l.is_empty()) {
            let name = line.split(':').next().unwrap_or("").trim().to_ascii_lowercase();
            if matches!(name.as_str(), "proxy-connection" | "proxy-authorization" | "connection" | "keep-alive") {
                continue;
            }
            out.push_str(line);
            out.push_str("\r\n");
        }
        out.push_str("Connection: close\r\n\r\n");
        upstream.write_all(out.as_bytes()).await?;
    }
    if !rest.is_empty() {
        upstream.write_all(&rest).await?;
    }
    let (cr, cw) = client.into_split();
    let (ur, uw) = upstream.into_split();
    let _ = tokio::join!(pump(cr, uw, bytes.clone(), budget), pump(ur, cw, bytes, budget));
    Ok(())
}

async fn pump(
    mut r: impl tokio::io::AsyncRead + Unpin,
    mut w: impl tokio::io::AsyncWrite + Unpin,
    counter: Arc<AtomicU64>,
    budget: u64,
) -> std::io::Result<()> {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let mut buf = vec![0u8; 32 * 1024];
    loop {
        let n = r.read(&mut buf).await?;
        if n == 0 {
            let _ = w.shutdown().await;
            return Ok(());
        }
        if counter.fetch_add(n as u64, Ordering::Relaxed) + n as u64 > budget {
            let _ = w.shutdown().await;
            return Err(std::io::Error::other("page is over the byte budget"));
        }
        w.write_all(&buf[..n]).await?;
    }
}

// ─── DevTools over a pipe ────────────────────────────────────────────────

#[cfg(unix)]
mod cdp {
    use super::*;
    use std::os::fd::{FromRawFd as _, OwnedFd};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::unix::pipe;
    use tokio::sync::oneshot;

    type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

    pub struct Cdp {
        tx: pipe::Sender,
        next: u64,
        pending: Pending,
        pub events: mpsc::UnboundedReceiver<Value>,
    }

    /// A pipe pair: (read end, write end), close-on-exec.
    fn pipe_pair() -> Result<(OwnedFd, OwnedFd)> {
        let mut fds = [0 as libc::c_int; 2];
        // SAFETY: `fds` is a valid two-int buffer.
        #[cfg(target_os = "linux")]
        let rc = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) };
        // SAFETY: as above; close-on-exec is set right after (no pipe2 here).
        #[cfg(not(target_os = "linux"))]
        let rc = unsafe { libc::pipe(fds.as_mut_ptr()) };
        if rc != 0 {
            return Err(std::io::Error::last_os_error()).context("pipe");
        }
        #[cfg(not(target_os = "linux"))]
        for fd in fds {
            // SAFETY: fd was just returned by pipe().
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
        }
        // SAFETY: both fds are fresh and owned by nobody else.
        Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
    }

    /// Spawn the browser with DevTools on fds 3 (commands in) and 4
    /// (responses out). Returns the child and the client.
    pub fn spawn(cmd: &mut tokio::process::Command) -> Result<(tokio::process::Child, Cdp)> {
        use std::os::fd::AsRawFd as _;
        let (cmd_read, cmd_write) = pipe_pair()?;
        let (resp_read, resp_write) = pipe_pair()?;
        let (cr, rw) = (cmd_read.as_raw_fd(), resp_write.as_raw_fd());
        // SAFETY: only async-signal-safe calls (fcntl, dup2, close) between
        // fork and exec.
        unsafe {
            cmd.pre_exec(move || {
                // Move both out of the way first so dup2 onto 3/4 cannot
                // clobber one of them (and clears close-on-exec).
                let r = libc::fcntl(cr, libc::F_DUPFD, 10);
                let w = libc::fcntl(rw, libc::F_DUPFD, 10);
                if r < 0 || w < 0 || libc::dup2(r, 3) < 0 || libc::dup2(w, 4) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                // Nothing else of the worker's (its lock file) reaches the browser.
                super::close_fds_from(5);
                Ok(())
            });
        }
        let child = cmd.spawn().context("start the browser")?;
        drop(cmd_read);
        drop(resp_write);
        let tx = pipe::Sender::from_owned_fd(cmd_write).context("devtools command pipe")?;
        let rx = pipe::Receiver::from_owned_fd(resp_read).context("devtools response pipe")?;
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (ev_tx, events) = mpsc::unbounded_channel();
        let p = pending.clone();
        tokio::spawn(async move { read_loop(rx, p, ev_tx).await });
        Ok((child, Cdp { tx, next: 0, pending, events }))
    }

    async fn read_loop(mut rx: pipe::Receiver, pending: Pending, events: mpsc::UnboundedSender<Value>) {
        let mut buf: Vec<u8> = Vec::with_capacity(64 * 1024);
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = match rx.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            buf.extend_from_slice(&chunk[..n]);
            while let Some(end) = buf.iter().position(|&b| b == 0) {
                let msg: Vec<u8> = buf.drain(..=end).collect();
                let Ok(v) = serde_json::from_slice::<Value>(&msg[..msg.len() - 1]) else { continue };
                if let Some(id) = v.get("id").and_then(Value::as_u64) {
                    let waiter = pending.lock().ok().and_then(|mut m| m.remove(&id));
                    if let Some(w) = waiter {
                        let _ = w.send(v);
                    }
                } else if events.send(v).is_err() {
                    return;
                }
            }
            // A message bigger than any screenshot we accept: give up.
            if buf.len() > 2 * MAX_RESULT_BYTES {
                return;
            }
        }
    }

    impl Cdp {
        pub async fn call(&mut self, method: &str, params: Value, session: Option<&str>, timeout: Duration) -> Result<Value> {
            self.next += 1;
            let id = self.next;
            let mut msg = json!({ "id": id, "method": method, "params": params });
            if let Some(s) = session {
                msg["sessionId"] = Value::String(s.to_string());
            }
            let (tx, rx) = oneshot::channel();
            if let Ok(mut m) = self.pending.lock() {
                m.insert(id, tx);
            }
            let mut bytes = serde_json::to_vec(&msg)?;
            bytes.push(0);
            self.tx.write_all(&bytes).await.with_context(|| format!("send {method}"))?;
            let reply = tokio::time::timeout(timeout, rx)
                .await
                .map_err(|_| anyhow!("{method} timed out"))?
                .map_err(|_| anyhow!("the browser closed during {method}"))?;
            if let Some(err) = reply.get("error") {
                bail!("{method}: {}", err.get("message").and_then(Value::as_str).unwrap_or("error"));
            }
            Ok(reply.get("result").cloned().unwrap_or(Value::Null))
        }
    }
}

// ─── one job ─────────────────────────────────────────────────────────────

/// Run a screenshot and return the result blob (`{v, ok, output | error,
/// duration_ms}`).
pub async fn execute(spec: &Value) -> Value {
    execute_with(spec, net_guard::is_public_ip).await
}

pub async fn execute_with(spec: &Value, allow: fn(IpAddr) -> bool) -> Value {
    let started = Instant::now();
    let outcome = match parse_spec(spec) {
        Ok(s) => {
            let limit = s.timeout() + Duration::from_secs(5);
            match tokio::time::timeout(limit, run(&s, allow, started)).await {
                Ok(r) => r,
                Err(_) => Err(format!("timed out after {} ms", limit.as_millis())),
            }
        }
        Err(e) => Err(e),
    };
    let duration_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(output) => json!({ "v": 1, "ok": true, "output": output, "duration_ms": duration_ms }),
        Err(error) => json!({ "v": 1, "ok": false, "error": error, "duration_ms": duration_ms }),
    }
}

#[cfg(not(unix))]
async fn run(_spec: &ScreenshotSpec, _allow: fn(IpAddr) -> bool, _started: Instant) -> std::result::Result<Value, String> {
    Err("screenshots need Linux or macOS".into())
}

#[cfg(unix)]
async fn run(spec: &ScreenshotSpec, allow: fn(IpAddr) -> bool, started: Instant) -> std::result::Result<Value, String> {
    let rt = tokio::task::spawn_blocking(|| runtime().clone()).await.map_err(|e| e.to_string())?;
    let Some(bin) = rt.chrome.clone() else {
        return Err(rt.reason.unwrap_or_else(|| "no headless Chromium on this node".into()));
    };
    let url = url::Url::parse(&spec.url).map_err(|e| e.to_string())?;
    // Fail fast, with a plain reason, on a page that is not public.
    let host = url.host_str().unwrap_or("").to_string();
    let port = url.port_or_known_default().unwrap_or(80);
    vet_host(&host, port, allow).await.map_err(|e| format!("refused: {e:#}"))?;
    if !spec.ignore_robots && !crate::crawl::robots_allows(&url, allow).await {
        return Err(format!("robots.txt disallows {}", url.path()));
    }
    let deadline = started + spec.timeout();
    let proxy = start_proxy(allow, MAX_PAGE_BYTES).await.map_err(|e| format!("{e:#}"))?;
    let profile = profiles_root().join(uuid::Uuid::new_v4().to_string());
    tokio::fs::create_dir_all(&profile).await.map_err(|e| format!("create profile: {e}"))?;
    let mut guard = BrowserGuard { pid: None, profile: profile.clone() };

    let mut cmd = tokio::process::Command::new(&bin);
    cmd.args(base_args(rt.headless_shell, rt.no_sandbox, &profile))
        .arg("--remote-debugging-pipe")
        .arg(format!("--proxy-server=http://127.0.0.1:{}", proxy.port))
        .arg("--proxy-bypass-list=<-loopback>")
        .arg("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1")
        .arg(format!("--window-size={},{}", spec.width, spec.height))
        .env_clear()
        .envs(browser_env(&profile))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .process_group(0);
    let (child, mut cdp) = cdp::spawn(&mut cmd).map_err(|e| format!("{e:#}"))?;
    guard.pid = child.id();
    let result = drive(&mut cdp, spec, &proxy, deadline).await;
    // Ask nicely, then the guard takes the whole group down regardless.
    let _ = cdp.call("Browser.close", json!({}), None, Duration::from_secs(2)).await;
    // The group first, while its leader still holds the group id.
    drop(guard);
    drop(child);
    drop(proxy);
    result
}

#[cfg(unix)]
fn left(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1))
}

#[cfg(unix)]
async fn drive(cdp: &mut cdp::Cdp, spec: &ScreenshotSpec, proxy: &Proxy, deadline: Instant) -> std::result::Result<Value, String> {
    use base64::Engine as _;
    let e = |e: anyhow::Error| format!("{e:#}");
    let step = Duration::from_secs(10);
    let version = cdp.call("Browser.getVersion", json!({}), None, step.min(left(deadline))).await.map_err(e)?;
    let _ = cdp.call("Browser.setDownloadBehavior", json!({ "behavior": "deny" }), None, step.min(left(deadline))).await;
    let target = cdp
        .call("Target.createTarget", json!({ "url": "about:blank" }), None, step.min(left(deadline)))
        .await
        .map_err(e)?;
    let target_id = target["targetId"].as_str().ok_or("no target id")?.to_string();
    let attached = cdp
        .call("Target.attachToTarget", json!({ "targetId": target_id, "flatten": true }), None, step.min(left(deadline)))
        .await
        .map_err(e)?;
    let session = attached["sessionId"].as_str().ok_or("no session id")?.to_string();
    let s = Some(session.as_str());
    for (method, params) in [
        ("Page.enable", json!({})),
        ("Network.enable", json!({})),
        (
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": spec.width, "height": spec.height, "deviceScaleFactor": 1, "mobile": false }),
        ),
    ] {
        cdp.call(method, params, s, step.min(left(deadline))).await.map_err(e)?;
    }
    let browser_ua = version["userAgent"].as_str().unwrap_or("Mozilla/5.0").replace("HeadlessChrome", "Chrome");
    let ua = spec.user_agent.clone().unwrap_or_else(|| format!("{browser_ua} {UA_SUFFIX}"));
    cdp.call("Network.setUserAgentOverride", json!({ "userAgent": ua }), s, step.min(left(deadline)))
        .await
        .map_err(e)?;

    let nav_started = Instant::now();
    let nav = cdp
        .call("Page.navigate", json!({ "url": spec.url }), s, left(deadline))
        .await
        .map_err(e)?;
    if let Some(err) = nav["errorText"].as_str().filter(|t| !t.is_empty()) {
        let why = proxy.refused.lock().ok().and_then(|r| r.clone());
        return Err(match why {
            Some(w) => format!("navigation failed ({err}): {w}"),
            None => format!("navigation failed ({err})"),
        });
    }
    let frame_id = nav["frameId"].as_str().unwrap_or("").to_string();

    // Wait for the load event, keeping some of the budget for the capture.
    let reserve = Duration::from_secs(6);
    let load_by = deadline.checked_sub(reserve).unwrap_or(deadline);
    let mut status: Option<u64> = None;
    let mut final_url: Option<String> = None;
    let mut loaded = false;
    while !loaded {
        let wait = load_by.saturating_duration_since(Instant::now());
        if wait.is_zero() {
            break;
        }
        let Ok(Some(ev)) = tokio::time::timeout(wait, cdp.events.recv()).await else { break };
        let p = &ev["params"];
        match ev["method"].as_str().unwrap_or("") {
            "Page.loadEventFired" if ev["sessionId"].as_str() == s => loaded = true,
            "Network.responseReceived" if p["type"] == "Document" && p["frameId"].as_str() == Some(frame_id.as_str()) => {
                status = p["response"]["status"].as_u64();
                final_url = p["response"]["url"].as_str().map(str::to_string);
            }
            "Page.javascriptDialogOpening" => {
                let _ = cdp.call("Page.handleJavaScriptDialog", json!({ "accept": false }), s, Duration::from_secs(2)).await;
            }
            "Target.targetCrashed" | "Inspector.detached" | "Target.detachedFromTarget" => {
                return Err("the page crashed".into());
            }
            _ => {}
        }
    }
    let navigate_ms = nav_started.elapsed().as_millis() as u64;
    let settle = Duration::from_millis(spec.wait_ms()).min(deadline.saturating_duration_since(Instant::now()).saturating_sub(reserve));
    if !settle.is_zero() {
        tokio::time::sleep(settle).await;
    }

    let probe_js = r#"(() => {
        const n = performance.getEntriesByType('navigation')[0];
        const d = document.documentElement, b = document.body;
        return {
            url: location.href,
            title: document.title,
            status: n && n.responseStatus ? n.responseStatus : null,
            ttfb_ms: n ? Math.round(n.responseStart) : null,
            dom_content_loaded_ms: n ? Math.round(n.domContentLoadedEventEnd) : null,
            load_ms: n && n.loadEventEnd ? Math.round(n.loadEventEnd) : null,
            height: Math.max(d ? d.scrollHeight : 0, b ? b.scrollHeight : 0),
        };
    })()"#;
    let page = cdp
        .call("Runtime.evaluate", json!({ "expression": probe_js, "returnByValue": true }), s, Duration::from_secs(5).min(left(deadline)))
        .await
        .ok()
        .and_then(|r| r["result"]["value"].as_object().cloned())
        .map(Value::Object)
        .unwrap_or(Value::Null);

    let mut params = json!({ "format": spec.format.name(), "fromSurface": true });
    if let Some(q) = spec.quality() {
        params["quality"] = json!(q);
    }
    if spec.full_page {
        let doc_h = page["height"].as_u64().unwrap_or(spec.height as u64) as u32;
        let h = doc_h.clamp(spec.height.min(MAX_FULL_PAGE_HEIGHT), MAX_FULL_PAGE_HEIGHT);
        params["captureBeyondViewport"] = json!(true);
        params["clip"] = json!({ "x": 0, "y": 0, "width": spec.width, "height": h, "scale": 1 });
    }
    let shot = cdp
        .call("Page.captureScreenshot", params, s, left(deadline))
        .await
        .map_err(e)?;
    let data = shot["data"].as_str().ok_or("no screenshot data")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(format!(
            "the image is {} bytes, over the {MAX_IMAGE_BYTES}-byte cap (try jpeg/webp or a smaller full_page)",
            bytes.len()
        ));
    }
    let (fmt, w, h) = inspect_image(&bytes).ok_or("the browser returned an unreadable image")?;
    if fmt != spec.format {
        return Err("the browser returned another image format".into());
    }
    let status = status.or_else(|| page["status"].as_u64());
    let final_url = final_url.or_else(|| page["url"].as_str().map(str::to_string)).unwrap_or_else(|| spec.url.clone());
    Ok(json!({
        "url": spec.url,
        "final_url": final_url,
        "status": status,
        "title": page["title"].as_str().map(|t| t.chars().take(1000).collect::<String>()),
        "format": fmt.name(),
        "mime": fmt.mime(),
        "width": w,
        "height": h,
        "full_page": spec.full_page,
        "size": bytes.len(),
        "sha256": sha256_hex(&bytes),
        "image_base64": data,
        "load_event": loaded,
        "timing": {
            "navigate_ms": navigate_ms,
            "ttfb_ms": page["ttfb_ms"],
            "dom_content_loaded_ms": page["dom_content_loaded_ms"],
            "load_ms": page["load_ms"],
        },
        "bytes_transferred": proxy.bytes.load(Ordering::Relaxed),
        "browser": version["product"],
    }))
}

// ─── worker runner ────────────────────────────────────────────────────────

pub fn worker_load() -> WorkerLoad {
    WorkerLoad::for_role(WORKLOAD)
}

pub fn spawn_screenshot_runner(net: Arc<Libp2pNetwork>, store: ChunkStore, load: WorkerLoad) -> mpsc::Sender<AcceptedJob> {
    let (tx, mut rx) = mpsc::channel::<AcceptedJob>(RUNNER_QUEUE);
    tokio::spawn(async move {
        while let Some(job) = rx.recv().await {
            let Some(slot) = load.acquire().await else {
                return;
            };
            let net = net.clone();
            let store = store.clone();
            let load = load.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let started = Instant::now();
                let job_id = job.accept.job_id.clone();
                match crate::job_control::cancellable(&job.accept.job_id, run_job(&net, &store, &job)).await {
                    Ok(hash) => {
                        load.record_job(started.elapsed());
                        info!(%job_id, %hash, "screenshot runner: done");
                        publish_receipt(&net, &job.accept, Some(hash), JobStatus::Completed).await;
                    }
                    Err(error) => {
                        warn!(%job_id, err = %format!("{error:#}"), "screenshot runner: failed");
                        publish_receipt(&net, &job.accept, None, JobStatus::Failed).await;
                    }
                }
            });
        }
    });
    tx
}

async fn run_job(net: &Libp2pNetwork, store: &ChunkStore, job: &AcceptedJob) -> Result<String> {
    let spec = crate::workflow::resolve_spec(net, job).await?;
    let result = execute(&spec).await;
    let bytes = serde_json::to_vec(&result)?;
    if bytes.len() > MAX_RESULT_BYTES {
        bail!("screenshot result is over {MAX_RESULT_BYTES} bytes");
    }
    crate::pieces::publish_result_bytes(net, store, &job.accept, &bytes)
        .await
        .context("publish screenshot result")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sandbox_refusal_covers_the_whole_playwright_directory() {
        let fatal = "no screenshot written: [1229/084648.250007:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:129] No usable sandbox! If you are running on Ubuntu 23.10+";
        assert!(no_usable_sandbox(fatal));
        assert!(!no_usable_sandbox("no screenshot written: error while loading shared libraries: libatk-1.0.so.0"));

        let home = Path::new("/home/worker/.cache/ms-playwright");
        let shell = home.join("chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell");
        let family = sandbox_family(&shell);
        assert_eq!(family, home);
        // Every other revision in that directory is refused for the same reason.
        assert!(home.join("chromium_headless_shell-1223/chrome-headless-shell-linux64/chrome-headless-shell").starts_with(&family));
        assert!(home.join("chromium-1243/chrome-linux64/chrome").starts_with(&family));
        // A browser the system packaged has its own profile and is still tried.
        assert!(!Path::new("/usr/bin/chromium").starts_with(&family));
        assert_eq!(sandbox_family(Path::new("/opt/browsers/chrome")), Path::new("/opt/browsers"));
    }

    #[test]
    fn the_reason_names_apparmor_only_when_it_is_the_cause() {
        let with = not_serving_reason("/x/chrome: no screenshot written: No usable sandbox!", true);
        assert!(with.contains("kernel.apparmor_restrict_unprivileged_userns=1"), "{with}");
        assert!(with.contains("grants `userns`"), "{with}");
        assert!(with.ends_with("(/x/chrome: no screenshot written: No usable sandbox!)"), "{with}");
        assert!(!with.contains("  "), "one line, no run of spaces: {with}");
        let without = not_serving_reason("/x/chrome: no screenshot written", false);
        assert_eq!(without, "Chromium did not start headless with its sandbox (/x/chrome: no screenshot written)");
    }

    #[test]
    fn spec_validation() {
        let ok = parse_spec(&json!({"v":1,"url":"https://example.com/"})).unwrap();
        assert_eq!((ok.width, ok.height, ok.format, ok.full_page), (1440, 900, Format::Png, false));
        assert_eq!(ok.wait_ms(), DEFAULT_WAIT_MS);
        assert_eq!(ok.timeout(), Duration::from_millis(DEFAULT_TIMEOUT_MS));
        assert!(parse_spec(&json!({"v":2,"url":"https://example.com/"})).unwrap_err().contains("version"));
        for bad in ["file:///etc/passwd", "data:text/html,hi", "ftp://example.com/", "javascript:alert(1)", "about:blank"] {
            assert!(parse_spec(&json!({"v":1,"url":bad})).is_err(), "{bad}");
        }
        assert!(parse_spec(&json!({"v":1,"url":"https://u:p@example.com/"})).is_err());
        assert!(parse_spec(&json!({"v":1,"url":"https://example.com/","width":100})).is_err());
        assert!(parse_spec(&json!({"v":1,"url":"https://example.com/","height":99999})).is_err());
        assert!(parse_spec(&json!({"v":1,"url":"https://example.com/","format":"gif"})).is_err());
        assert!(parse_spec(&json!({"v":1,"url":"https://example.com/","quality":50})).is_err());
        assert!(parse_spec(&json!({"v":1,"url":"https://example.com/","format":"jpeg","quality":0})).is_err());
        assert_eq!(parse_spec(&json!({"v":1,"url":"https://example.com/","format":"webp"})).unwrap().quality(), Some(80));
        assert!(parse_spec(&json!({"v":1,"url":"https://example.com/","wait_ms":60000})).is_err());
        assert!(parse_spec(&json!({"v":1,"url":"https://example.com/","timeout_ms":100})).is_err());
        assert!(parse_spec(&json!({"v":1,"url":"https://example.com/","user_agent":"bad\nua"})).is_err());
        assert!(parse_spec(&json!({"v":1,"url":"https://example.com/","user_agent":"MyBot/1.0"})).is_ok());
    }

    #[test]
    fn browser_env_has_no_long_tmpdir() {
        let env = browser_env(Path::new("/a/very/long/profile/path"));
        assert!(env.iter().all(|(k, _)| k != "TMPDIR"));
        assert!(env.iter().any(|(k, v)| k == "HOME" && v == "/a/very/long/profile/path"));
    }

    #[test]
    fn ports() {
        assert!(port_allowed(80) && port_allowed(443) && port_allowed(8080));
        assert!(!port_allowed(22) && !port_allowed(25) && !port_allowed(0));
    }

    #[tokio::test]
    async fn vet_refuses_private_and_localhost() {
        for h in ["127.0.0.1", "10.0.0.1", "169.254.169.254", "[::1]", "localhost", "a.localhost"] {
            assert!(vet_host(h, 80, net_guard::is_public_ip).await.is_err(), "{h}");
        }
        assert!(vet_host("1.1.1.1", 25, net_guard::is_public_ip).await.is_err());
        assert!(vet_host("1.1.1.1", 443, net_guard::is_public_ip).await.is_ok());
    }

    #[tokio::test]
    async fn refuses_private_page_before_launching() {
        let r = execute(&json!({"v":1,"url":"http://127.0.0.1:8080/","ignore_robots":true})).await;
        assert_eq!(r["ok"], false, "{r}");
        let err = r["error"].as_str().unwrap();
        assert!(err.contains("refused") || err.contains("Chromium") || err.contains("turned off"), "{err}");
    }

    #[tokio::test]
    async fn proxy_refuses_private_targets() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let proxy = start_proxy(net_guard::is_public_ip, MAX_PAGE_BYTES).await.unwrap();
        for req in [
            "CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n",
            "GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n",
            "GET http://localhost:8080/ HTTP/1.1\r\nHost: localhost\r\n\r\n",
            "CONNECT 1.1.1.1:22 HTTP/1.1\r\n\r\n",
        ] {
            let mut s = tokio::net::TcpStream::connect(("127.0.0.1", proxy.port)).await.unwrap();
            s.write_all(req.as_bytes()).await.unwrap();
            let mut out = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut out)).await;
            assert!(String::from_utf8_lossy(&out).starts_with("HTTP/1.1 403"), "{req}");
        }
        for _ in 0..50 {
            if proxy.refused.lock().unwrap().is_some() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("no refusal recorded");
    }

    #[test]
    fn image_headers() {
        // 1x1 PNG
        let png = base64_decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==");
        assert_eq!(inspect_image(&png), Some((Format::Png, 1, 1)));
        // 1x1 lossy WebP (VP8)
        let webp = base64_decode("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=");
        assert_eq!(inspect_image(&webp), Some((Format::Webp, 1, 1)));
        // 1x1 lossless WebP (VP8L)
        let webpl = base64_decode("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==");
        assert_eq!(inspect_image(&webpl), Some((Format::Webp, 1, 1)));
        assert_eq!(inspect_image(b"not an image at all, really not"), None);
    }

    fn base64_decode(s: &str) -> Vec<u8> {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.decode(s).unwrap()
    }

    #[test]
    fn result_checks() {
        use base64::Engine as _;
        let png = base64_decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==");
        let spec = parse_spec(&json!({"v":1,"url":"https://example.com/","full_page":true,"width":320})).unwrap();
        let mut out = json!({
            "format": "png", "width": 1, "height": 1, "size": png.len(),
            "sha256": sha256_hex(&png),
            "image_base64": base64::engine::general_purpose::STANDARD.encode(&png),
        });
        // 1 px wide is not the 320 asked for.
        assert!(!valid_result(&spec, &json!({"v":1,"ok":true,"output":out.clone()})));
        out["sha256"] = json!("00");
        assert!(!valid_result(&spec, &json!({"v":1,"ok":true,"output":out})));
        assert!(valid_result(&spec, &json!({"v":1,"ok":false,"error":"robots.txt disallows /"})));
        assert!(!valid_result(&spec, &json!({"v":1})));
    }

    /// Live: `C0MPUTE_SCREENSHOT_LIVE_URL=https://example.com cargo test -p
    /// c0mpute-core screenshot::tests::live -- --nocapture` on a box with a
    /// Chromium. Skipped otherwise (no network in unit tests).
    #[tokio::test]
    async fn live() {
        let Ok(url) = std::env::var("C0MPUTE_SCREENSHOT_LIVE_URL") else { return };
        for format in ["png", "jpeg", "webp"] {
            let spec = json!({"v":1,"url":url,"format":format,"width":1280,"height":800});
            let r = execute(&spec).await;
            let mut shown = r.clone();
            shown["output"]["image_base64"] = json!("…");
            println!("{shown:#}");
            let parsed = parse_spec(&spec).unwrap();
            assert!(valid_result(&parsed, &r), "{shown}");
            assert_eq!(r["ok"], true);
        }
        let full = json!({"v":1,"url":url,"full_page":true});
        let r = execute(&full).await;
        assert!(valid_result(&parse_spec(&full).unwrap(), &r));
        // Private targets and redirects stay refused with a real browser.
        let r = execute(&json!({"v":1,"url":"http://169.254.169.254/","ignore_robots":true})).await;
        assert_eq!(r["ok"], false);
    }

    #[test]
    fn robots_wins_over_nothing() {
        // crawl.screenshot shares crawl.fetch's robots evaluation.
        assert!(!crate::crawl::robots_permits("User-agent: *\nDisallow: /\n", crate::crawl::ROBOTS_AGENT, "/"));
    }
}
