//! Rent-a-shell and rent-a-desktop (DIP 0038): the node side.
//!
//! c0mpute.com sells a shell (SSH with the buyer's public key) or a Linux
//! desktop (VNC, reached over the c0mpute network) for a flat price per
//! day. Hosts are nodes with the opt-in `rent` role that c0mpute.com lists in
//! `C0MPUTE_RENT_HOSTS`. Each host polls c0mpute.com over the signed node
//! poll (`POST /api/v1/nodes/rentals`, signed with its identity key) for the
//! rentals it should run, runs them here, and reports their state in the next
//! signed poll. [`reconcile`] is that loop's one step; c0mpute-cli
//! `rent_agent.rs` drives it.
//!
//! Containers: pinned linuxserver images (multi-arch index digests), on the
//! `c0mpute-apps` bridge behind the apps egress guard (no private ranges or
//! metadata, nothing to the host but replies, no outbound mail; applied by a
//! root worker, or attested by the root `c0mpute-apps-guard` service),
//! every capability dropped except the eight s6-overlay and sshd need,
//! no-new-privileges, memory/CPU/pids limits, no host mounts.
//!
//! Desktops publish VNC on this host's loopback only. The way in is the
//! `/c0mpute/desktop/1` libp2p stream ([`crate::desktop`]): the renter's
//! `c0mpute rent connect`, or a gateway's WebSocket bridge for the
//! c0mpute.com/desktop app. Nothing about a desktop listens on the internet.
//!
//! Expiry: s6-overlay must be PID 1, so the gameserver `timeout` wrapper does
//! not fit. Instead the container's CMD (s6 stops the container when it
//! exits) waits while `now < /etc/c0mpute-expires`. The node writes that file
//! with `docker cp` (root-owned; the renter is an unprivileged user), so an
//! extension is one copy, and the container ends itself at expiry even if this
//! node is offline. The sweep also removes anything past its expiry.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

/// Rentals share the apps network and its egress guard (root-applied, or
/// attested by the root `c0mpute-apps-guard` service for a non-root worker).
pub const NETWORK: &str = crate::apps::runtime::APPS_NETWORK;
pub const BRIDGE: &str = crate::apps::runtime::APPS_BRIDGE;
pub const LABEL: &str = "c0mpute.rent";
pub const MAX_DAYS: u32 = 30;
/// The user the renter logs in as (unprivileged inside the container).
pub const USER: &str = "c0";
pub const EXPIRES_FILE: &str = "/etc/c0mpute-expires";
/// How long an ended rental is still reported, so c0mpute.com sees it end.
const KEEP_ENDED_SECS: u64 = 3600;

/// Capabilities left after `--cap-drop ALL`: s6-overlay's init (chown, user
/// switch, signals) and sshd's privilege separation (chroot, audit).
pub const CAPS: &[&str] = &["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER", "KILL", "SYS_CHROOT", "AUDIT_WRITE"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Shell,
    Desktop,
    /// A remote browser session (DIP 0041): tron-headless with CDP on loopback.
    Browser,
    /// Rent-a-mac: an ephemeral macOS VM (Tart) on an Apple-silicon Mac
    /// ([`crate::rent_mac`]). Opt-in only: never in the default kinds.
    Mac,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Shell => "shell",
            Kind::Desktop => "desktop",
            Kind::Browser => "browser",
            Kind::Mac => "mac",
        }
    }
    pub fn parse(s: &str) -> Option<Kind> {
        match s {
            "shell" => Some(Kind::Shell),
            "desktop" => Some(Kind::Desktop),
            "browser" => Some(Kind::Browser),
            "mac" => Some(Kind::Mac),
            _ => None,
        }
    }
    /// Multi-arch index digests (x86_64 + aarch64), resolved 2026-11-30.
    pub fn image(self) -> &'static str {
        match self {
            Kind::Shell => "lscr.io/linuxserver/openssh-server@sha256:6e3ca2367a25ad4601ccc5170c283314bbe8ae3d472ede127a606a751cba5efb",
            // Debian + Xfce + TigerVNC (ConSol), runs as uid 1000, no s6.
            Kind::Desktop => crate::desktop::IMAGE,
            // TronBrowser headless (amd64), CDP on 9222, runs as uid 1000.
            Kind::Browser => crate::browse::IMAGE,
            // A Tart (OCI) image, not docker: never pulled by docker.
            Kind::Mac => crate::rent_mac::BASE_IMAGE,
        }
    }
    /// The port inside the container: sshd, or VNC.
    pub fn container_port(self) -> u16 {
        match self {
            Kind::Shell => 2222,
            Kind::Desktop => crate::desktop::VNC_PORT,
            Kind::Browser => crate::browse::CDP_PORT,
            Kind::Mac => crate::rent_mac::VNC_PORT,
        }
    }
    pub fn memory_mb(self) -> u64 {
        match self {
            Kind::Shell => 1024,
            Kind::Desktop => 4096,
            Kind::Browser => 2048,
            Kind::Mac => 8192,
        }
    }
    pub fn cpus(self) -> f64 {
        match self {
            Kind::Shell => 1.0,
            Kind::Desktop => 2.0,
            Kind::Browser => 1.0,
            Kind::Mac => 4.0,
        }
    }
    /// Reached over the c0mpute network only: published on loopback.
    pub fn loopback_only(self) -> bool {
        self != Kind::Shell
    }
    pub const ALL: [Kind; 3] = [Kind::Shell, Kind::Desktop, Kind::Browser];
}

/// `[rent]`: the opt-in host side of rent-a-shell / rent-a-desktop.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct RentConfig {
    /// Address renters connect to (a public IP or DNS name). Default: the
    /// gateway announce host, else `C0MPUTE_P2P_EXTERNAL`.
    pub public_host: Option<String>,
    /// Host ports handed out (TCP), one per rental. Open them in the firewall.
    pub port_min: u16,
    pub port_max: u16,
    /// Rentals running here at once.
    pub max_rentals: u32,
    /// Kinds this node runs.
    pub kinds: Vec<Kind>,
    /// The site that sells the rentals.
    pub site: Option<String>,
}

impl Default for RentConfig {
    fn default() -> Self {
        Self { public_host: None, port_min: 28000, port_max: 28199, max_rentals: 4, kinds: Kind::ALL.to_vec(), site: None }
    }
}

/// One rental as c0mpute.com wants it on this node.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Desired {
    pub id: String,
    pub kind: Kind,
    /// "run" or "stop".
    pub action: String,
    /// Unix seconds the rental ends.
    pub expires: u64,
    #[serde(default)]
    pub ssh_key: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
}

pub fn valid_id(id: &str) -> bool {
    id.len() >= 8 && id.len() <= 40 && id.starts_with("rent_") && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// One OpenSSH public key line: type, base64 body, optional comment.
pub fn valid_ssh_key(k: &str) -> bool {
    let k = k.trim();
    if k.is_empty() || k.len() > 2000 || k.contains(['\n', '\r', '\0']) {
        return false;
    }
    let mut parts = k.split_whitespace();
    let ty = parts.next().unwrap_or("");
    let body = parts.next().unwrap_or("");
    matches!(ty, "ssh-ed25519" | "ssh-rsa" | "ecdsa-sha2-nistp256" | "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521" | "sk-ssh-ed25519@openssh.com" | "sk-ecdsa-sha2-nistp256@openssh.com")
        && body.len() >= 40
        && body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
}

/// 12 to 64 printable ASCII characters without spaces or quotes.
pub fn valid_password(p: &str) -> bool {
    (12..=64).contains(&p.len()) && p.bytes().all(|b| (0x21..=0x7e).contains(&b) && b != b'"' && b != b'\'' && b != b'\\')
}

/// Why a desired rental cannot run here, or None.
pub fn refuse(d: &Desired, cfg: &RentConfig, now: u64) -> Option<String> {
    if !valid_id(&d.id) {
        return Some("bad rental id".into());
    }
    if !cfg.kinds.contains(&d.kind) {
        return Some(format!("{} is not offered on this node", d.kind.name()));
    }
    if d.expires <= now {
        return Some("already expired".into());
    }
    if d.expires > now + u64::from(MAX_DAYS) * 86_400 + 86_400 {
        return Some("expiry is more than 30 days out".into());
    }
    match d.kind {
        Kind::Shell if !d.ssh_key.as_deref().is_some_and(valid_ssh_key) => Some("a shell needs one valid SSH public key".into()),
        Kind::Desktop if !d.password.as_deref().is_some_and(valid_password) => Some("a desktop needs a 12-64 character password".into()),
        Kind::Browser if !d.password.as_deref().is_some_and(valid_password) => Some("a browser session needs a 12-64 character secret".into()),
        Kind::Mac if !d.ssh_key.as_deref().is_some_and(valid_ssh_key) || !d.password.as_deref().is_some_and(valid_password) => {
            Some("a Mac needs one valid SSH public key and a 12-64 character password".into())
        }
        Kind::Mac if d.expires < now + 86_400 - 3600 => Some("a Mac is rented for 24 hours or more (macOS license)".into()),
        _ => None,
    }
}

pub fn container_name(id: &str) -> String {
    format!("c0mpute-{id}")
}

/// The container's CMD: wait while now < the expiry file (s6 stops the
/// container when this exits). Missing or unreadable file: exit at once.
pub fn wait_cmd() -> Vec<String> {
    vec![
        "sh".into(),
        "-c".into(),
        format!("while [ \"$(date +%s)\" -lt \"$(cat {EXPIRES_FILE} 2>/dev/null || echo 0)\" ]; do sleep 15; done"),
    ]
}

/// `docker create` argv (without `docker`) for one rental. Every value is its
/// own argument: nothing passes through a shell on the host.
pub fn create_argv(d: &Desired, host_port: u16) -> Vec<String> {
    let k = d.kind;
    let mut a: Vec<String> = vec!["create".into(), "--name".into(), container_name(&d.id)];
    let mem = format!("{}m", k.memory_mb());
    for (flag, v) in [
        ("--restart", "no".to_string()),
        ("--network", NETWORK.to_string()),
        ("--memory", mem.clone()),
        ("--memory-swap", mem),
        ("--cpus", format!("{}", k.cpus())),
        ("--pids-limit", if k == Kind::Shell { "512".to_string() } else { "1024".to_string() }),
        ("--security-opt", "no-new-privileges".into()),
        ("--cap-drop", "ALL".into()),
        ("--log-opt", "max-size=5m".into()),
        ("--log-opt", "max-file=2".into()),
        ("--stop-timeout", "20".into()),
    ] {
        a.push(flag.into());
        a.push(v);
    }
    // The desktop image runs as an unprivileged user with no init that
    // needs capabilities; the shell's s6 + sshd need the eight in CAPS.
    if k == Kind::Shell {
        for c in CAPS {
            a.push("--cap-add".into());
            a.push((*c).into());
        }
    }
    if k != Kind::Shell {
        a.push("--shm-size".into());
        a.push("1g".into());
    }
    for (lk, lv) in [(LABEL.to_string(), "1".to_string()), (format!("{LABEL}.id"), d.id.clone()), (format!("{LABEL}.kind"), k.name().into())] {
        a.push("--label".into());
        a.push(format!("{lk}={lv}"));
    }
    a.push("-p".into());
    // Desktops and browsers are reached over the c0mpute network only: loopback publish.
    a.push(if k.loopback_only() { format!("127.0.0.1:{host_port}:{}/tcp", k.container_port()) } else { format!("{host_port}:{}/tcp", k.container_port()) });
    let mut env: Vec<(String, String)> = vec![("TZ".into(), "Etc/UTC".into())];
    if k == Kind::Shell {
        env.push(("PUID".into(), "1000".into()));
        env.push(("PGID".into(), "1000".into()));
    }
    match k {
        Kind::Shell => {
            env.push(("USER_NAME".into(), USER.into()));
            env.push(("PUBLIC_KEY".into(), d.ssh_key.clone().unwrap_or_default().trim().to_string()));
            env.push(("PASSWORD_ACCESS".into(), "false".into()));
            env.push(("SUDO_ACCESS".into(), "false".into()));
        }
        Kind::Desktop => {
            env.push(("VNC_PW".into(), d.password.clone().unwrap_or_default()));
            env.push(("VNC_RESOLUTION".into(), crate::desktop::DEFAULT_RESOLUTION.into()));
            env.push(("VNC_VIEW_ONLY".into(), "false".into()));
        }
        Kind::Browser => env.push(("TRON_WINDOW".into(), crate::browse::WINDOW.into())),
        // Never a container: a Tart VM (rent_mac.rs). Not reached.
        Kind::Mac => {}
    }
    for (ek, ev) in env {
        a.push("-e".into());
        a.push(format!("{ek}={ev}"));
    }
    a.push(k.image().into());
    // ConSol's entrypoint starts VNC, tron-headless's starts Chromium; both then run this CMD.
    a.extend(wait_cmd());
    a
}

/// The iptables rules rented boxes sit behind: the apps guard (no private
/// ranges or metadata, nothing to the host but replies, no outbound mail).
pub fn guard_rules() -> Vec<Vec<String>> {
    crate::apps::runtime::guard_rules(BRIDGE)
}

// ── local state ─────────────────────────────────────────────────────────

/// A rental this node runs (or ran in the last hour).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Local {
    pub id: String,
    pub kind: Kind,
    pub port: u16,
    pub expires: u64,
    /// "running" | "stopped" | "failed"
    pub status: String,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub ended_at: Option<u64>,
}

/// What a poll reports for one rental.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Report {
    pub id: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub type State = BTreeMap<String, Local>;

pub fn state_path() -> Option<PathBuf> {
    crate::config::data_dir().map(|d| d.join("rent").join("state.json"))
}

pub fn load_state(p: &Path) -> State {
    std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn save_state(p: &Path, s: &State) -> Result<()> {
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = p.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(s)?)?;
    std::fs::rename(&tmp, p)?;
    Ok(())
}

pub fn host_port_str(host: &str, port: u16) -> String {
    if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") }
}

/// The reports for every rental in `state` (dropping ended ones older than an hour).
pub fn reports(state: &mut State, host: Option<&str>, now: u64) -> Vec<Report> {
    state.retain(|_, l| l.ended_at.is_none_or(|t| now.saturating_sub(t) < KEEP_ENDED_SECS));
    state
        .values()
        .map(|l| Report {
            id: l.id.clone(),
            status: l.status.clone(),
            // A desktop has no public address: it is reached over the c0mpute network.
            address: (l.status == "running" && l.kind == Kind::Shell).then(|| host.map(|h| host_port_str(h, l.port))).flatten(),
            expires: Some(l.expires),
            error: l.error.clone(),
        })
        .collect()
}

/// First free port in `lo..=hi` not in `used` that `bindable` accepts.
pub fn pick_port(lo: u16, hi: u16, used: &HashSet<u16>, bindable: impl Fn(u16) -> bool) -> Option<u16> {
    (lo..=hi).find(|p| !used.contains(p) && bindable(*p))
}

/// What one reconcile step does (pure; [`reconcile`] carries it out).
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    Start(Desired),
    Extend { id: String, expires: u64 },
    Stop { id: String, why: &'static str },
    Refuse { d: Desired, why: String },
}

pub fn plan(desired: &[Desired], state: &State, cfg: &RentConfig, now: u64) -> Vec<Step> {
    let mut steps = Vec::new();
    let wanted: HashSet<&str> = desired.iter().filter(|d| d.action == "run").map(|d| d.id.as_str()).collect();
    let mut running = state.values().filter(|l| l.status == "running").count();
    let mut macs = state.values().filter(|l| l.status == "running" && l.kind == Kind::Mac).count();
    for d in desired {
        let local = state.get(&d.id);
        match (d.action.as_str(), local) {
            ("run", None) => {
                if let Some(why) = refuse(d, cfg, now) {
                    steps.push(Step::Refuse { d: d.clone(), why });
                } else if running >= cfg.max_rentals as usize {
                    steps.push(Step::Refuse { d: d.clone(), why: "this node is full".into() });
                } else if d.kind == Kind::Mac && macs >= crate::rent_mac::MAX_VMS {
                    steps.push(Step::Refuse { d: d.clone(), why: format!("this Mac already runs {} VMs (the macOS license limit)", crate::rent_mac::MAX_VMS) });
                } else {
                    running += 1;
                    if d.kind == Kind::Mac {
                        macs += 1;
                    }
                    steps.push(Step::Start(d.clone()));
                }
            }
            ("run", Some(l)) if l.status == "running" && d.expires != l.expires && d.expires > now => {
                steps.push(Step::Extend { id: d.id.clone(), expires: d.expires.min(now + u64::from(MAX_DAYS) * 86_400 + 86_400) });
            }
            ("stop", Some(l)) if l.status == "running" => steps.push(Step::Stop { id: d.id.clone(), why: "stopped by the renter" }),
            _ => {}
        }
    }
    for l in state.values().filter(|l| l.status == "running") {
        if l.expires <= now {
            steps.push(Step::Stop { id: l.id.clone(), why: "expired" });
        } else if !wanted.contains(l.id.as_str()) && !desired.iter().any(|d| d.id == l.id) {
            // c0mpute.com no longer lists it (ended there): stop it here too.
            steps.push(Step::Stop { id: l.id.clone(), why: "ended by c0mpute.com" });
        }
    }
    steps
}

// ── docker ──────────────────────────────────────────────────────────────

async fn docker(args: &[String], timeout: Duration) -> Result<String> {
    let out = tokio::time::timeout(timeout, crate::container::command().args(args).stdin(Stdio::null()).kill_on_drop(true).output())
        .await
        .with_context(|| format!("docker {} timed out", args.first().map(String::as_str).unwrap_or("")))?
        .context("run docker")?;
    if !out.status.success() {
        bail!("docker {}: {}", args.first().map(String::as_str).unwrap_or(""), String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn sv(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

/// Write `expires` into the container's expiry file (works on created and running containers).
async fn write_expiry(name: &str, expires: u64) -> Result<()> {
    let dir = std::env::temp_dir().join(format!("c0mpute-rent-{}", std::process::id()));
    std::fs::create_dir_all(&dir)?;
    let f = dir.join(name);
    std::fs::write(&f, format!("{expires}\n"))?;
    let r = docker(&[ "cp".into(), f.display().to_string(), format!("{name}:{EXPIRES_FILE}")], Duration::from_secs(60)).await;
    let _ = std::fs::remove_file(&f);
    r.map(drop)
}

async fn running(name: &str) -> bool {
    docker(&sv(&["inspect", "-f", "{{.State.Running}}", name]), Duration::from_secs(30)).await.is_ok_and(|s| s == "true")
}

async fn remove(name: &str) {
    let _ = docker(&sv(&["rm", "-f", name]), Duration::from_secs(60)).await;
}

/// Why this node can or cannot host rentals.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Readiness {
    pub docker: bool,
    pub guard: bool,
    pub host: Option<String>,
    pub kinds: Vec<Kind>,
    pub reason: Option<String>,
}

impl Readiness {
    pub fn ready(&self) -> bool {
        self.reason.is_none()
    }
}

pub fn public_host(cfg: &crate::Config) -> Option<String> {
    crate::gameserver::public_host(
        cfg.rent.public_host.as_deref().or(cfg.gameserver.public_host.as_deref()),
        cfg.gateway.announce.as_deref(),
        std::env::var("C0MPUTE_P2P_EXTERNAL").ok().as_deref(),
    )
}

/// Docker, the network + egress guard (root), a public address and the pinned images.
pub async fn prepare(cfg: &crate::Config) -> Readiness {
    let mut r = Readiness { host: public_host(cfg), ..Default::default() };
    if cfg.rent.kinds.contains(&Kind::Mac) {
        // A Mac host: Tart VMs, no docker. Linux kinds on a Mac are not offered.
        match crate::rent_mac::ready().await {
            Ok(()) => r.kinds.push(Kind::Mac),
            Err(e) => r.reason = Some(e),
        }
        if r.reason.is_none() && r.kinds.is_empty() {
            r.reason = Some("no rental kind is ready".into());
        }
        return r;
    }
    r.docker = docker(&sv(&["info", "--format", "{{.ServerVersion}}"]), Duration::from_secs(20)).await.is_ok();
    if !r.docker {
        r.reason = Some("docker is not reachable".into());
        return r;
    }
    // Root: create the apps network and apply the rules. Not root: trust the
    // root c0mpute-apps-guard service's fresh attestation, or host nothing.
    r.guard = crate::apps::runtime::ensure_guarded_network().await;
    for k in &cfg.rent.kinds {
        let have = docker(&sv(&["image", "inspect", "--format", "{{.Id}}", k.image()]), Duration::from_secs(20)).await.is_ok();
        if have || docker(&sv(&["pull", "-q", k.image()]), Duration::from_secs(1800)).await.is_ok() {
            r.kinds.push(*k);
        }
    }
    r.reason = if !r.guard {
        Some(format!("the egress guard is not in: {}", crate::apps::guard::FIX_HINT))
    } else if r.host.is_none() && cfg.rent.kinds.contains(&Kind::Shell) {
        Some("no public address for shells (set [rent] public_host or [gateway] announce, or kinds = [\"desktop\"])".into())
    } else if r.kinds.is_empty() {
        Some("no rental image could be pulled".into())
    } else {
        None
    };
    r
}

fn port_free(p: u16) -> bool {
    std::net::TcpListener::bind(("0.0.0.0", p)).is_ok()
}

/// Carry out one reconcile step against docker. Updates `state`.
pub async fn reconcile(desired: &[Desired], state: &mut State, cfg: &RentConfig, now: u64) {
    for step in plan(desired, state, cfg, now) {
        match step {
            Step::Refuse { d, why } => {
                tracing::warn!(id = d.id, why, "rent: refusing a rental");
                state.insert(d.id.clone(), Local { id: d.id, kind: d.kind, port: 0, expires: d.expires, status: "failed".into(), error: Some(why), ended_at: Some(now) });
            }
            Step::Start(d) if d.kind == Kind::Mac => {
                let res = crate::rent_mac::start(&d.id, d.ssh_key.as_deref().unwrap_or(""), d.password.as_deref().unwrap_or(""), d.expires, now).await;
                match res {
                    Ok((vnc, _ssh)) => {
                        tracing::info!(id = d.id, "rent: Mac VM started");
                        state.insert(d.id.clone(), Local { id: d.id, kind: d.kind, port: vnc, expires: d.expires, status: "running".into(), error: None, ended_at: None });
                    }
                    Err(e) => {
                        tracing::warn!(id = d.id, err = %format!("{e:#}"), "rent: could not start a Mac VM");
                        state.insert(d.id.clone(), Local { id: d.id, kind: d.kind, port: 0, expires: d.expires, status: "failed".into(), error: Some(format!("{e:#}").chars().take(300).collect()), ended_at: Some(now) });
                    }
                }
            }
            Step::Start(d) => {
                let used: HashSet<u16> = state.values().filter(|l| l.status == "running").map(|l| l.port).collect();
                let Some(port) = pick_port(cfg.port_min, cfg.port_max, &used, port_free) else {
                    state.insert(d.id.clone(), Local { id: d.id, kind: d.kind, port: 0, expires: d.expires, status: "failed".into(), error: Some("no free port".into()), ended_at: Some(now) });
                    continue;
                };
                let name = container_name(&d.id);
                remove(&name).await;
                let res: Result<()> = async {
                    docker(&create_argv(&d, port), Duration::from_secs(1800)).await?;
                    write_expiry(&name, d.expires).await?;
                    docker(&sv(&["start", &name]), Duration::from_secs(120)).await?;
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    if !running(&name).await {
                        bail!("the container stopped right after it started");
                    }
                    Ok(())
                }
                .await;
                match res {
                    Ok(()) => {
                        tracing::info!(id = d.id, kind = d.kind.name(), port, "rent: started");
                        state.insert(d.id.clone(), Local { id: d.id, kind: d.kind, port, expires: d.expires, status: "running".into(), error: None, ended_at: None });
                    }
                    Err(e) => {
                        remove(&name).await;
                        tracing::warn!(id = d.id, err = %format!("{e:#}"), "rent: could not start");
                        state.insert(d.id.clone(), Local { id: d.id, kind: d.kind, port, expires: d.expires, status: "failed".into(), error: Some(format!("{e:#}").chars().take(300).collect()), ended_at: Some(now) });
                    }
                }
            }
            Step::Extend { id, expires } if state.get(&id).is_some_and(|l| l.kind == Kind::Mac) => {
                crate::rent_mac::extend(&id, expires, now);
                if let Some(l) = state.get_mut(&id) {
                    l.expires = expires;
                }
            }
            Step::Extend { id, expires } => {
                if write_expiry(&container_name(&id), expires).await.is_ok()
                    && let Some(l) = state.get_mut(&id)
                {
                    tracing::info!(id, expires, "rent: extended");
                    l.expires = expires;
                }
            }
            Step::Stop { id, why } => {
                if state.get(&id).is_some_and(|l| l.kind == Kind::Mac) {
                    crate::rent_mac::stop(&id).await;
                } else {
                    remove(&container_name(&id)).await;
                }
                tracing::info!(id, why, "rent: stopped");
                if let Some(l) = state.get_mut(&id) {
                    l.status = "stopped".into();
                    l.error = Some(why.into());
                    l.ended_at = Some(now);
                }
            }
        }
    }
    // A container that ended on its own (expiry inside it, a crash, a reboot).
    let ids: Vec<String> = state.values().filter(|l| l.status == "running" && l.kind != Kind::Mac).map(|l| l.id.clone()).collect();
    let macs: Vec<String> = state.values().filter(|l| l.status == "running" && l.kind == Kind::Mac).map(|l| l.id.clone()).collect();
    for id in &macs {
        if !crate::rent_mac::running(id) {
            crate::rent_mac::stop(id).await;
            if let Some(l) = state.get_mut(id) {
                l.status = "stopped".into();
                l.error = Some(if l.expires <= now { "expired".into() } else { "the VM stopped".into() });
                l.ended_at = Some(now);
            }
        }
    }
    if cfg.kinds.contains(&Kind::Mac) {
        let live: Vec<String> = state.values().filter(|l| l.status == "running" && l.kind == Kind::Mac).map(|l| l.id.clone()).collect();
        crate::rent_mac::sweep(&live).await;
        return;
    }
    for id in ids {
        if !running(&container_name(&id)).await {
            remove(&container_name(&id)).await;
            if let Some(l) = state.get_mut(&id) {
                l.status = "stopped".into();
                l.error = Some(if l.expires <= now { "expired".into() } else { "the box stopped".into() });
                l.ended_at = Some(now);
            }
        }
    }
    // Labelled containers this node does not track (lost state): remove.
    if let Ok(out) = docker(&sv(&["ps", "-a", "--filter", &format!("label={LABEL}=1"), "--format", "{{.Names}}"]), Duration::from_secs(30)).await {
        let known: HashSet<String> = state.values().filter(|l| l.status == "running").map(|l| container_name(&l.id)).collect();
        for n in out.lines().map(str::trim).filter(|n| !n.is_empty() && !known.contains(*n)) {
            tracing::warn!(name = n, "rent: removing an untracked rental container");
            remove(n).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";

    fn shell(id: &str, exp: u64) -> Desired {
        Desired { id: id.into(), kind: Kind::Shell, action: "run".into(), expires: exp, ssh_key: Some(KEY.into()), password: None }
    }

    #[test]
    fn container_is_locked_down() {
        let a = create_argv(&shell("rent_abc12345", 2_000_000_000), 28001);
        let j = a.join(" ");
        for f in ["--cap-drop ALL", "--security-opt no-new-privileges", "--network c0mpute-apps", "--memory 1024m", "--memory-swap 1024m", "--pids-limit 512", "--restart no", "-p 28001:2222/tcp", "PASSWORD_ACCESS=false", "SUDO_ACCESS=false"] {
            assert!(j.contains(f), "missing {f} in {j}");
        }
        assert!(!a.iter().any(|x| x == "-v" || x == "--volume" || x == "--privileged" || x.starts_with("--mount")), "no host mounts");
        let added: Vec<&str> = a.windows(2).filter(|w| w[0] == "--cap-add").map(|w| w[1].as_str()).collect();
        assert_eq!(added, CAPS);
        assert!(!added.contains(&"SYS_ADMIN") && !added.contains(&"NET_ADMIN") && !added.contains(&"NET_RAW"));
        assert!(a.contains(&Kind::Shell.image().to_string()));
        assert!(Kind::Shell.image().contains("@sha256:") && Kind::Desktop.image().contains("@sha256:"));
        // The CMD waits on the expiry file, so the box ends itself at expiry.
        assert!(a.last().unwrap().contains(EXPIRES_FILE));
        let d = Desired { id: "rent_desk0001".into(), kind: Kind::Desktop, action: "run".into(), expires: 2_000_000_000, ssh_key: None, password: Some("Correct-Horse-9".into()) };
        let a = create_argv(&d, 28002);
        let j = a.join(" ");
        assert!(j.contains("--shm-size 1g") && j.contains("-p 127.0.0.1:28002:5901/tcp") && j.contains("VNC_PW=Correct-Horse-9") && j.contains("--memory 4096m"));
        assert!(!a.iter().any(|x| x == "--cap-add"), "the desktop keeps no capabilities");
        assert!(a.last().unwrap().contains(EXPIRES_FILE));
        let b = Desired { id: "rent_brow0001".into(), kind: Kind::Browser, action: "run".into(), expires: 2_000_000_000, ssh_key: None, password: Some("Correct-Horse-9".into()) };
        let a = create_argv(&b, 28003);
        let j = a.join(" ");
        assert!(j.contains("-p 127.0.0.1:28003:9222/tcp") && j.contains("--shm-size 1g") && j.contains("--memory 2048m") && j.contains("TRON_WINDOW=1280,800"), "{j}");
        assert!(!a.iter().any(|x| x == "--cap-add"), "the browser keeps no capabilities");
        assert!(!j.contains("Correct-Horse-9"), "the session secret never reaches the container");
        assert!(a.contains(&Kind::Browser.image().to_string()) && Kind::Browser.image().contains("@sha256:"));
        assert!(a.last().unwrap().contains(EXPIRES_FILE));
        assert!(refuse(&Desired { password: None, ..b.clone() }, &RentConfig::default(), 1).is_some(), "a browser needs its secret");
        assert_eq!(Kind::parse("browser"), Some(Kind::Browser));
    }

    #[test]
    fn guard_blocks_private_ranges_and_mail() {
        let r = guard_rules();
        assert!(r.iter().any(|x| x.join(" ") == "DOCKER-USER -i c0apps0 -d 10.0.0.0/8 -j DROP"));
        assert!(r.iter().any(|x| x.join(" ") == "DOCKER-USER -i c0apps0 -d 169.254.0.0/16 -j DROP"));
        assert!(r.iter().any(|x| x.join(" ") == "DOCKER-USER -i c0apps0 -p tcp -m multiport --dports 25,465,587 -j DROP"));
    }

    #[test]
    fn inputs_are_checked() {
        assert!(valid_ssh_key(KEY));
        assert!(!valid_ssh_key("ssh-ed25519 AAAA\nssh-rsa AAAA"));
        assert!(!valid_ssh_key("rm -rf / AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"));
        assert!(valid_password("Correct-Horse-9"));
        assert!(!valid_password("short"));
        assert!(!valid_password("has a space in it"));
        assert!(valid_id("rent_abc12345") && !valid_id("../etc") && !valid_id("rent_a b"));
        let cfg = RentConfig::default();
        assert!(refuse(&shell("rent_abc12345", 100), &cfg, 200).is_some(), "expired");
        assert!(refuse(&shell("rent_abc12345", 200 + 40 * 86_400), &cfg, 200).is_some(), "over 30 days");
        assert!(refuse(&shell("rent_abc12345", 200 + 86_400), &cfg, 200).is_none());
    }

    #[test]
    fn macs_need_a_key_a_password_a_whole_day_and_cap_at_two() {
        let cfg = RentConfig { kinds: vec![Kind::Mac], max_rentals: 8, ..Default::default() };
        let now = 1_000;
        let mac = |id: &str, exp: u64| Desired { id: id.into(), kind: Kind::Mac, action: "run".into(), expires: exp, ssh_key: Some(KEY.into()), password: Some("Correct-Horse-9x".into()) };
        assert_eq!(Kind::parse("mac"), Some(Kind::Mac));
        assert!(!Kind::ALL.contains(&Kind::Mac), "never a default kind");
        assert!(refuse(&mac("rent_mac00001", now + 86_400), &cfg, now).is_none());
        assert!(refuse(&mac("rent_mac00001", now + 3_600), &cfg, now).unwrap().contains("24 hours"));
        let mut no_pw = mac("rent_mac00001", now + 86_400);
        no_pw.password = None;
        assert!(refuse(&no_pw, &cfg, now).is_some());
        let steps = plan(&[mac("rent_mac00001", now + 86_400), mac("rent_mac00002", now + 86_400), mac("rent_mac00003", now + 86_400)], &State::new(), &cfg, now);
        assert!(matches!(&steps[0], Step::Start(_)) && matches!(&steps[1], Step::Start(_)));
        assert!(matches!(&steps[2], Step::Refuse { why, .. } if why.contains("macOS license")));
        // A Linux host does not run Macs.
        assert!(refuse(&mac("rent_mac00001", now + 86_400), &RentConfig::default(), now).unwrap().contains("not offered"));
    }

    #[test]
    fn plan_starts_extends_stops_and_expires() {
        let cfg = RentConfig { max_rentals: 1, ..Default::default() };
        let now = 1_000;
        let mut st = State::new();
        // Start one; the second is refused (full).
        let steps = plan(&[shell("rent_aaaaaaaa", now + 86_400), shell("rent_bbbbbbbb", now + 86_400)], &st, &cfg, now);
        assert!(matches!(&steps[0], Step::Start(d) if d.id == "rent_aaaaaaaa"));
        assert!(matches!(&steps[1], Step::Refuse { why, .. } if why.contains("full")));
        st.insert("rent_aaaaaaaa".into(), Local { id: "rent_aaaaaaaa".into(), kind: Kind::Shell, port: 28000, expires: now + 86_400, status: "running".into(), error: None, ended_at: None });
        // Extension.
        let steps = plan(&[shell("rent_aaaaaaaa", now + 2 * 86_400)], &st, &cfg, now);
        assert_eq!(steps, vec![Step::Extend { id: "rent_aaaaaaaa".into(), expires: now + 2 * 86_400 }]);
        // Stop asked.
        let mut stop = shell("rent_aaaaaaaa", now + 86_400);
        stop.action = "stop".into();
        assert!(matches!(&plan(&[stop], &st, &cfg, now)[0], Step::Stop { why: "stopped by the renter", .. }));
        // Expired here even if c0mpute.com still lists it.
        assert!(matches!(&plan(&[shell("rent_aaaaaaaa", now + 86_400)], &st, &cfg, now + 86_400)[0], Step::Stop { why: "expired", .. }));
        // No longer listed at all: stopped.
        assert!(matches!(&plan(&[], &st, &cfg, now)[0], Step::Stop { why: "ended by c0mpute.com", .. }));
    }

    #[test]
    fn reports_carry_the_address_and_age_out() {
        let mut st = State::new();
        st.insert("rent_aaaaaaaa".into(), Local { id: "rent_aaaaaaaa".into(), kind: Kind::Shell, port: 28005, expires: 9, status: "running".into(), error: None, ended_at: None });
        st.insert("rent_old00000".into(), Local { id: "rent_old00000".into(), kind: Kind::Shell, port: 0, expires: 9, status: "stopped".into(), error: None, ended_at: Some(0) });
        let r = reports(&mut st, Some("203.0.113.9"), 10_000);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].address.as_deref(), Some("203.0.113.9:28005"));
        st.insert("rent_desk0000".into(), Local { id: "rent_desk0000".into(), kind: Kind::Desktop, port: 28006, expires: 20_000, status: "running".into(), error: None, ended_at: None });
        let r = reports(&mut st, Some("203.0.113.9"), 10_000);
        assert_eq!(r.iter().find(|x| x.id == "rent_desk0000").unwrap().address, None, "desktops are never published");
        assert_eq!(pick_port(28000, 28002, &HashSet::from([28000]), |p| p != 28001), Some(28002));
    }
}
