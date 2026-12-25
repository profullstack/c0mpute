//! Rent-a-shell and rent-a-desktop (DIP 0038): the node side. Rented Macs
//! (DIP 0044) share the poll, the state and the reconcile loop; their VMs are
//! run by [`crate::rent_mac`] instead of docker.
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
//! Shells (and W3BS OS boxes) publish sshd on `[rent] public_host:<port>` when
//! the host has a public address, and on loopback when it has none (a home
//! machine behind a router, issue #725). Either way the host also admits them
//! over the `/c0mpute/shell/1` libp2p stream ([`crate::shell`]), so a renter
//! reaches any shell with `c0mpute rent ssh <id>` or a `ProxyCommand`.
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
/// The user a renter logs in as when c0mpute.com sends no name of their own (older orders).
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
    /// A macOS VM on a dedicated Mac (DIP 0044), run by [`crate::rent_mac`].
    Mac,
    /// A W3BS OS box (DIP 0038): the shell's image and contract plus W3BS OS
    /// (zsh, the w3bs CLI, node, git). Behaves exactly like [`Kind::Shell`].
    W3bs,
    /// A long-running sandbox process (DIP 0055): a command in an exec image
    /// with the sandbox's /work, run by [`crate::rent_sandbox`].
    Sandbox,
}

/// `w3bs.org/os:shell`: linuxserver's openssh-server at the same digest as
/// [`Kind::Shell`], plus W3BS OS. Same env, port and CMD contract as the shell.
/// Multi-arch index digest of `w3bs.org/os:shell` (the os-images tags.json on 2026-12-24;
/// the 12-02 digest was pruned by w3bs.org#324). Listed in w3bs.org os/docker/pinned-digests.txt
/// so a rebuild never deletes it (w3bs.org#386); bump both together.
/// (profullstack/w3bs.org#323, cosign-signed in os-docker.yml).
pub const W3BS_IMAGE: &str = "w3bs.org/os@sha256:ffde4ae598bb2555d45bc0faf6c75cc08fa7c947966b4741a23a19e7179ac616";

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Shell => "shell",
            Kind::Desktop => "desktop",
            Kind::Browser => "browser",
            Kind::Mac => "mac",
            Kind::W3bs => "w3bs",
            Kind::Sandbox => "sandbox",
        }
    }
    pub fn parse(s: &str) -> Option<Kind> {
        match s {
            "shell" => Some(Kind::Shell),
            "desktop" => Some(Kind::Desktop),
            "browser" => Some(Kind::Browser),
            "mac" => Some(Kind::Mac),
            "w3bs" => Some(Kind::W3bs),
            "sandbox" => Some(Kind::Sandbox),
            _ => None,
        }
    }
    /// Run as a docker container (everything but a Mac VM).
    pub fn docker(self) -> bool {
        self != Kind::Mac
    }
    /// An SSH box (shell or W3BS OS): the renter's public key, sshd on 2222,
    /// a public port, s6 + sshd capabilities.
    pub fn ssh(self) -> bool {
        matches!(self, Kind::Shell | Kind::W3bs)
    }
    /// Multi-arch index digests (x86_64 + aarch64), resolved 2026-11-30.
    pub fn image(self) -> &'static str {
        match self {
            Kind::Shell => "lscr.io/linuxserver/openssh-server@sha256:6e3ca2367a25ad4601ccc5170c283314bbe8ae3d472ede127a606a751cba5efb",
            // Debian + Xfce + TigerVNC (ConSol), runs as uid 1000, no s6.
            Kind::Desktop => crate::desktop::IMAGE,
            // TronBrowser headless (amd64), CDP on 9222, runs as uid 1000.
            Kind::Browser => crate::browse::IMAGE,
            // Not a container: a clone of the host's base VM.
            Kind::Mac => "",
            Kind::W3bs => W3BS_IMAGE,
            // The process's own exec image is pulled at start; readiness pulls the default.
            Kind::Sandbox => crate::exec::DEFAULT_IMAGE,
        }
    }
    /// The port inside the container: sshd, or VNC.
    pub fn container_port(self) -> u16 {
        match self {
            Kind::Shell | Kind::W3bs => 2222,
            Kind::Desktop => crate::desktop::VNC_PORT,
            Kind::Browser => crate::browse::CDP_PORT,
            Kind::Mac => crate::rent_mac::VNC_PORT,
            // The port the process listens on, from its spec.
            Kind::Sandbox => 0,
        }
    }
    pub fn memory_mb(self) -> u64 {
        match self {
            Kind::Shell | Kind::W3bs => 1024,
            Kind::Desktop => 4096,
            Kind::Browser => 2048,
            Kind::Mac => 0,
            Kind::Sandbox => crate::rent_sandbox::MEMORY_MB,
        }
    }
    pub fn cpus(self) -> f64 {
        match self {
            Kind::Shell | Kind::W3bs => 1.0,
            Kind::Desktop => 2.0,
            Kind::Browser => 1.0,
            Kind::Mac => 0.0,
            Kind::Sandbox => crate::rent_sandbox::CPUS,
        }
    }
    /// Reached over the c0mpute network only: published on loopback.
    pub fn loopback_only(self) -> bool {
        !self.ssh()
    }
    /// The container kinds, offered by default. `mac` is opt-in (a dedicated Mac).
    pub const ALL: [Kind; 5] = [Kind::Shell, Kind::Desktop, Kind::Browser, Kind::W3bs, Kind::Sandbox];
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
    /// Rentals running here at once (sandbox processes count separately).
    pub max_rentals: u32,
    /// Sandbox processes running here at once (DIP 0055).
    pub max_sandboxes: u32,
    /// Kinds this node runs.
    pub kinds: Vec<Kind>,
    /// The site that sells the rentals.
    pub site: Option<String>,
    /// This host's asking price for a desktop, USD per hour (DIP 0048). The
    /// site gives a desktop order to the cheapest ready host at or under the
    /// renter's price, and this rate is what the renter pays after the free
    /// minutes. None (or a value outside 0..=100): the site's default rate.
    pub desktop_usd_per_hour: Option<f64>,
    /// VM desktops this host offers (DIP 0049): any of "xfce", "kde", "gnome".
    /// Opt-in and empty by default: each needs /dev/kvm and a multi-gigabyte
    /// image. A host with none still serves the container desktop.
    pub desktops: Vec<String>,
    /// `[rent.mac]`: how a dedicated Mac runs its rented VM (DIP 0044).
    pub mac: crate::rent_mac::MacConfig,
    /// Set by the rent agent, never read from config: this host has no public
    /// address, so shells publish sshd on loopback and are reached over the
    /// c0mpute network only ([`crate::shell`], issue #725).
    #[serde(skip)]
    pub loopback_shells: bool,
}

impl RentConfig {
    /// The desktop rate to report: set, finite, above 0 and at most $100 an hour.
    pub fn desktop_rate(&self) -> Option<f64> {
        self.desktop_usd_per_hour.filter(|r| r.is_finite() && *r > 0.0 && *r <= 100.0)
    }
}

impl Default for RentConfig {
    fn default() -> Self {
        Self { public_host: None, port_min: 28000, port_max: 28199, max_rentals: 4, max_sandboxes: 8, kinds: Kind::ALL.to_vec(), site: None, desktop_usd_per_hour: None, desktops: Vec::new(), mac: Default::default(), loopback_shells: false }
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
    /// Browser sessions: TronBrowser store plugins (slugs) the container
    /// fetches at start (TRON_EXTENSIONS), and built-in ones it leaves out
    /// (TRON_EXTENSIONS_OFF).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extensions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extensions_off: Vec<String>,
    /// Desktops: the environment the renter picked ("xfce", "kde", "gnome"),
    /// run as a VM of their own (DIP 0049). None: the container desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop: Option<String>,
    /// The renter's own user name on what they rented: VM desktops, Macs, shells
    /// and W3BS OS boxes (lowercase, from their account). None: `c0`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    /// Sandbox processes (DIP 0055): what to run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<crate::rent_sandbox::SandboxSpec>,
}

// ── VM desktops (DIP 0049) ──────────────────────────────────────────────

/// The desktop environments a renter can pick. Each is a VM: QEMU/KVM in a
/// container, so the egress guard, the loopback port and the expiry CMD are
/// the container desktop's, and root in the VM is the renter's own.
pub const VM_FLAVORS: [&str; 3] = ["xfce", "kde", "gnome"];
/// What a VM desktop's container gets: the guest takes this less QEMU's own share.
pub const VM_MEMORY_MB: u64 = 6144;
pub const VM_CPUS: f64 = 4.0;
/// The device a VM desktop needs from the host.
pub const KVM: &str = "/dev/kvm";

/// `rent/desktop-vm` images (Debian 13 with the desktop installed, booted by
/// QEMU in the container), pinned by digest. Built and smoke-tested by desktop-vm.yml
/// (run 47888214245, 2026-12-07, PR #807: each booted to a drawn 1280x800 desktop for the
/// renter's user, with the idle lock, blanking and suspend off, issue #799).
pub fn vm_image(flavor: &str) -> Option<&'static str> {
    match flavor {
        "xfce" => Some(VM_IMAGE_XFCE),
        "kde" => Some(VM_IMAGE_KDE),
        "gnome" => Some(VM_IMAGE_GNOME),
        _ => None,
    }
}
pub const VM_IMAGE_XFCE: &str = "ghcr.io/profullstack/c0mpute-desktop-vm@sha256:aa0350e5242118b09451269f66b18148a332fb48f472c92311ac61b2936b13f6";
pub const VM_IMAGE_KDE: &str = "ghcr.io/profullstack/c0mpute-desktop-vm@sha256:1b267f1430437ff478953678e2b6c923b40d58699c6abb03b9f9c2ff34aae1ec";
pub const VM_IMAGE_GNOME: &str = "ghcr.io/profullstack/c0mpute-desktop-vm@sha256:769be192703d45655aa5a9aa87a67062645d3d26847fbe7cc40be9fc507b0e0c";

/// The VM flavor of a desktop order, when it asks for one this build knows.
pub fn vm_flavor(d: &Desired) -> Option<&'static str> {
    if d.kind != Kind::Desktop {
        return None;
    }
    let want = d.desktop.as_deref()?;
    VM_FLAVORS.iter().copied().find(|f| *f == want)
}

/// Names a renter may not take: accounts the images and macOS already have, so a
/// renter never lands in (or collides with) a system or setup account.
pub const RESERVED_USERS: &[&str] = &[
    "root", "admin", "administrator", "daemon", "bin", "sys", "sync", "games", "man", "lp", "mail", "news", "uucp", "proxy",
    "www-data", "backup", "list", "irc", "gnats", "nobody", "nogroup", "sshd", "messagebus", "polkitd", "systemd-network",
    "systemd-resolve", "systemd-timesync", "guest", "abc", "operator", "adm", "halt", "shutdown", "ftp", "postfix", "ntp",
    "staff", "wheel", "users", "everyone", "c0mpute",
];
/// A user name the guest will accept: lowercase letter first, then letters,
/// digits, `_` or `-`, at most 32, and not a reserved account. Anything else becomes `c0`.
pub fn vm_user(raw: Option<&str>) -> String {
    let s: String = raw.unwrap_or("").chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '_' || *c == '-').take(32).collect();
    if s.is_empty() || RESERVED_USERS.contains(&s.as_str()) || !s.starts_with(|c: char| c.is_ascii_lowercase()) { USER.to_string() } else { s }
}

/// The group that owns /dev/kvm here: the container's user joins it to open the device.
#[cfg(unix)]
pub fn kvm_gid() -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(KVM).ok().map(|m| m.gid())
}
#[cfg(not(unix))]
pub fn kvm_gid() -> Option<u32> {
    None
}

/// Does this machine have KVM? The container opens the device itself (docker passes it in
/// with its owning group), so the worker's own user needs no access to it.
pub fn kvm_present() -> bool {
    kvm_gid().is_some()
}

/// Store plugins one browser session may fetch.
pub const MAX_EXTENSIONS: usize = 12;

/// A TronBrowser store slug: lowercase letters, digits and dashes, 1-64
/// (same rule as c0mpute.com, apps/web/src/lib/rentals/extensions.ts).
pub fn valid_extension(s: &str) -> bool {
    (1..=64).contains(&s.len()) && !s.starts_with('-') && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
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
    if !cfg.kinds.contains(&d.kind) {
        return Some(format!("{} is not offered on this node", d.kind.name()));
    }
    if d.kind == Kind::Sandbox {
        if d.expires <= now {
            return Some("already expired".into());
        }
        return crate::rent_sandbox::refuse(&d.id, d.sandbox.as_ref(), d.expires, now);
    }
    if !valid_id(&d.id) {
        return Some("bad rental id".into());
    }
    if d.sandbox.is_some() {
        return Some("a sandbox spec is for sandbox processes only".into());
    }
    if d.expires <= now {
        return Some("already expired".into());
    }
    if d.expires > now + u64::from(MAX_DAYS) * 86_400 + 86_400 {
        return Some("expiry is more than 30 days out".into());
    }
    if d.kind != Kind::Browser && !(d.extensions.is_empty() && d.extensions_off.is_empty()) {
        return Some("plugins are for browser sessions only".into());
    }
    if d.extensions.len() > MAX_EXTENSIONS || d.extensions_off.len() > MAX_EXTENSIONS {
        return Some(format!("at most {MAX_EXTENSIONS} plugins"));
    }
    if !d.extensions.iter().chain(&d.extensions_off).all(|s| valid_extension(s)) {
        return Some("a plugin is not a TronBrowser store slug".into());
    }
    if let Some(want) = d.desktop.as_deref() {
        if d.kind != Kind::Desktop {
            return Some("a desktop environment is for desktops only".into());
        }
        if vm_flavor(d).is_none() || !cfg.desktops.iter().any(|f| f == want) {
            return Some(format!("the {want} desktop is not offered on this node"));
        }
    }
    match d.kind {
        Kind::Shell if !d.ssh_key.as_deref().is_some_and(valid_ssh_key) => Some("a shell needs one valid SSH public key".into()),
        Kind::Desktop if !d.password.as_deref().is_some_and(valid_password) => Some("a desktop needs a 12-64 character password".into()),
        Kind::Browser if !d.password.as_deref().is_some_and(valid_password) => Some("a browser session needs a 12-64 character secret".into()),
        Kind::Mac if !d.password.as_deref().is_some_and(valid_password) => Some("a Mac needs a 12-64 character password".into()),
        Kind::W3bs if !d.ssh_key.as_deref().is_some_and(valid_ssh_key) => Some("a W3BS OS box needs one valid SSH public key".into()),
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
    create_argv_on(d, host_port, d.kind.loopback_only())
}

/// [`create_argv`], publishing the box's port on loopback when `loopback`:
/// always for desktops and browsers, and for shells on a host with no public
/// address (reached over `/c0mpute/shell/1` only).
pub fn create_argv_on(d: &Desired, host_port: u16, loopback: bool) -> Vec<String> {
    let k = d.kind;
    let mut a: Vec<String> = vec!["create".into(), "--name".into(), container_name(&d.id)];
    let vm = vm_flavor(d);
    let mem = format!("{}m", if vm.is_some() { VM_MEMORY_MB } else { k.memory_mb() });
    for (flag, v) in [
        ("--restart", "no".to_string()),
        ("--network", NETWORK.to_string()),
        ("--memory", mem.clone()),
        ("--memory-swap", mem),
        ("--cpus", format!("{}", if vm.is_some() { VM_CPUS } else { k.cpus() })),
        ("--pids-limit", if k.ssh() { "512".to_string() } else { "1024".to_string() }),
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
    if k.ssh() {
        for c in CAPS {
            a.push("--cap-add".into());
            a.push((*c).into());
        }
    }
    if !k.ssh() {
        a.push("--shm-size".into());
        a.push("1g".into());
    }
    // A VM desktop: QEMU in the container needs the host's KVM device and the group that owns it.
    if vm.is_some() {
        a.push("--device".into());
        a.push(KVM.into());
        if let Some(gid) = kvm_gid() {
            a.push("--group-add".into());
            a.push(gid.to_string());
        }
    }
    for (lk, lv) in [(LABEL.to_string(), "1".to_string()), (format!("{LABEL}.id"), d.id.clone()), (format!("{LABEL}.kind"), k.name().into())] {
        a.push("--label".into());
        a.push(format!("{lk}={lv}"));
    }
    a.push("-p".into());
    // Desktops and browsers (and shells on a host with no public address) are
    // reached over the c0mpute network only: loopback publish.
    a.push(if loopback || k.loopback_only() { format!("127.0.0.1:{host_port}:{}/tcp", k.container_port()) } else { format!("{host_port}:{}/tcp", k.container_port()) });
    let mut env: Vec<(String, String)> = vec![("TZ".into(), "Etc/UTC".into())];
    if k.ssh() {
        env.push(("PUID".into(), "1000".into()));
        env.push(("PGID".into(), "1000".into()));
    }
    match k {
        Kind::Shell | Kind::W3bs => {
            // The renter's own name, never a shared one (the image's own user is reserved).
            env.push(("USER_NAME".into(), vm_user(d.user.as_deref())));
            env.push(("PUBLIC_KEY".into(), d.ssh_key.clone().unwrap_or_default().trim().to_string()));
            env.push(("PASSWORD_ACCESS".into(), "false".into()));
            env.push(("SUDO_ACCESS".into(), "false".into()));
        }
        Kind::Desktop => {
            env.push(("VNC_PW".into(), d.password.clone().unwrap_or_default()));
            env.push(("VNC_RESOLUTION".into(), crate::desktop::DEFAULT_RESOLUTION.into()));
            env.push(("VNC_VIEW_ONLY".into(), "false".into()));
            if vm.is_some() {
                env.push(("C0_USER".into(), vm_user(d.user.as_deref())));
            }
        }
        Kind::Browser => {
            env.push(("TRON_WINDOW".into(), crate::browse::WINDOW.into()));
            if !d.extensions.is_empty() {
                // Plugins come from the c0mpute network: c0mpute.com/api/store
                // serves the TronBrowser store's API over the c0mpute-hosted
                // "browser-plugins" site, so downloads come from gateways.
                env.push(("TRONBROWSER_STORE".into(), crate::browse::PLUGIN_STORE.into()));
                env.push(("TRON_EXTENSIONS".into(), d.extensions.join(",")));
            }
            if !d.extensions_off.is_empty() {
                env.push(("TRON_EXTENSIONS_OFF".into(), d.extensions_off.join(",")));
            }
        }
        // Never a container (rent_mac runs it); sandbox processes have their own argv.
        Kind::Mac | Kind::Sandbox => {}
    }
    for (ek, ev) in env {
        a.push("-e".into());
        a.push(format!("{ek}={ev}"));
    }
    a.push(vm.and_then(vm_image).unwrap_or(k.image()).into());
    // ConSol's entrypoint starts VNC (a VM desktop's starts QEMU), tron-headless's starts Chromium; both then run this CMD.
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
    /// A Mac VM's Screen Sharing address on the host's VM network.
    #[serde(default)]
    pub addr: Option<String>,
    pub expires: u64,
    /// "running" | "stopped" | "failed"
    pub status: String,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub ended_at: Option<u64>,
    /// Sandbox processes: the preview name, exit code and log tail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sbx: Option<crate::rent_sandbox::SbxLocal>,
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
    /// Sandbox processes: exit code and the tail of stdout and stderr.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<crate::rent_sandbox::SbxReport>,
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
    // A Mac the renter stopped early stays held (and remembered) until its paid period ends.
    state.retain(|_, l| l.ended_at.is_none_or(|t| now.saturating_sub(t) < KEEP_ENDED_SECS) || crate::rent_mac::holds_slot(l, now));
    state
        .values()
        .map(|l| Report {
            id: l.id.clone(),
            status: l.status.clone(),
            // A desktop has no public address: it is reached over the c0mpute network.
            address: (l.status == "running" && l.kind.ssh()).then(|| host.map(|h| host_port_str(h, l.port))).flatten(),
            expires: Some(l.expires),
            error: l.error.clone(),
            sandbox: (l.kind == Kind::Sandbox).then(|| l.sbx.as_ref().map(Into::into)).flatten(),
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
    let mut running = state.values().filter(|l| l.status == "running" && l.kind != Kind::Sandbox).count();
    let mut sandboxes = state.values().filter(|l| l.status == "running" && l.kind == Kind::Sandbox).count();
    let mut mac_free = crate::rent_mac::free_slots(state, now);
    for d in desired {
        let local = state.get(&d.id);
        match (d.action.as_str(), local) {
            ("run", None) => {
                if let Some(why) = refuse(d, cfg, now) {
                    steps.push(Step::Refuse { d: d.clone(), why });
                } else if d.kind == Kind::Sandbox {
                    if sandboxes >= cfg.max_sandboxes as usize {
                        steps.push(Step::Refuse { d: d.clone(), why: "this node is full".into() });
                    } else {
                        sandboxes += 1;
                        steps.push(Step::Start(d.clone()));
                    }
                } else if running >= cfg.max_rentals as usize {
                    steps.push(Step::Refuse { d: d.clone(), why: "this node is full".into() });
                } else if d.kind == Kind::Mac && mac_free == 0 {
                    // Apple SLA: one lessee per Mac, held for the whole paid period.
                    steps.push(Step::Refuse { d: d.clone(), why: "this Mac is leased".into() });
                } else {
                    if d.kind == Kind::Mac {
                        mac_free -= 1;
                    }
                    running += 1;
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
    /// VM desktops ready here (DIP 0049): asked for in `[rent] desktops`, KVM usable, image pulled.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub desktops: Vec<String>,
    pub reason: Option<String>,
    /// The Mac model when `mac` is offered, else why it is not (when asked for).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mac: Option<String>,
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

/// Apple SLA 3A(iii): during a lease the lessee has the Mac to themselves, so
/// a Mac host runs nothing else: only the `rent` role, only the `mac` kind.
/// `[rent.mac] shared = true` (the operator's own call) lifts the role half.
pub fn mac_dedicated(cfg: &crate::Config) -> std::result::Result<(), String> {
    let other_roles = !cfg.rent.mac.shared && cfg.roles.iter().any(|r| *r != c0mpute_proto::Role::Rent);
    if other_roles || cfg.rent.kinds.iter().any(|k| *k != Kind::Mac) {
        return Err("a Mac host is the lessee's alone during a lease (Apple SLA 3A(iii)): set roles = [\"rent\"] and [rent] kinds = [\"mac\"]".into());
    }
    Ok(())
}

/// Docker, the network + egress guard (root), a public address and the pinned
/// images for the container kinds; [`crate::rent_mac::readiness`] for `mac`.
pub async fn prepare(cfg: &crate::Config) -> Readiness {
    let mut r = Readiness { host: public_host(cfg), ..Default::default() };
    let docker_kinds: Vec<Kind> = cfg.rent.kinds.iter().copied().filter(|k| k.docker()).collect();
    let mut docker_reason = None;
    if !docker_kinds.is_empty() {
        r.docker = docker(&sv(&["info", "--format", "{{.ServerVersion}}"]), Duration::from_secs(20)).await.is_ok();
        if !r.docker {
            docker_reason = Some("docker is not reachable".to_string());
        } else {
            // Root: create the apps network and apply the rules. Not root: trust the
            // root c0mpute-apps-guard service's fresh attestation, or host nothing.
            r.guard = crate::apps::runtime::ensure_guarded_network().await;
            for k in &docker_kinds {
                let have = docker(&sv(&["image", "inspect", "--format", "{{.Id}}", k.image()]), Duration::from_secs(20)).await.is_ok();
                if have || docker(&sv(&["pull", "-q", k.image()]), Duration::from_secs(1800)).await.is_ok() {
                    r.kinds.push(*k);
                } else {
                    // Say so: a pinned image the registry no longer has (w3bs.org pruned the
                    // W3BS digest, 12-24) otherwise drops the kind here without a trace.
                    tracing::warn!(kind = k.name(), image = k.image(), "rent: the image could not be pulled; not offering this kind");
                }
            }
            // VM desktops: only with the desktop kind, a usable /dev/kvm and the image here.
            if r.kinds.contains(&Kind::Desktop) && !cfg.rent.desktops.is_empty() {
                if !kvm_present() {
                    tracing::warn!("rent: [rent] desktops is set but this machine has no {KVM}; offering the container desktop only");
                } else {
                    for f in VM_FLAVORS {
                        let Some(img) = vm_image(f).filter(|_| cfg.rent.desktops.iter().any(|w| w == f)) else { continue };
                        let have = docker(&sv(&["image", "inspect", "--format", "{{.Id}}", img]), Duration::from_secs(20)).await.is_ok();
                        if have || docker(&sv(&["pull", "-q", img]), Duration::from_secs(3600)).await.is_ok() {
                            r.desktops.push(f.to_string());
                        } else {
                            tracing::warn!(flavor = f, "rent: the VM desktop image could not be pulled");
                        }
                    }
                }
            }
            docker_reason = if !r.guard {
                Some(format!("the egress guard is not in: {}", crate::apps::guard::FIX_HINT))
            } else if r.kinds.is_empty() {
                Some("no rental image could be pulled".into())
            } else {
                None
            };
            if docker_reason.is_some() {
                r.kinds.clear();
                r.desktops.clear();
            }
        }
    }
    let mut mac_reason = None;
    if cfg.rent.kinds.contains(&Kind::Mac) {
        let ok = match mac_dedicated(cfg) {
            Err(e) => Err(e),
            Ok(()) => crate::rent_mac::readiness(&cfg.rent.mac).await,
        };
        match ok {
            Ok(model) => {
                r.kinds.push(Kind::Mac);
                r.mac = Some(model);
            }
            Err(e) => {
                r.mac = Some(e.clone());
                mac_reason = Some(e);
            }
        }
    }
    r.reason = if r.kinds.is_empty() { docker_reason.or(mac_reason).or_else(|| Some("no rental kinds configured".into())) } else { None };
    r
}

fn port_free(p: u16) -> bool {
    std::net::TcpListener::bind(("0.0.0.0", p)).is_ok()
}

fn failed(d: &Desired, port: u16, why: String, now: u64) -> Local {
    Local { id: d.id.clone(), kind: d.kind, port, addr: None, expires: d.expires, status: "failed".into(), error: Some(why), ended_at: Some(now), sbx: None }
}

/// Start one container rental; the host port it got.
async fn start_container(d: &Desired, state: &State, cfg: &RentConfig) -> std::result::Result<u16, (u16, String)> {
    let used: HashSet<u16> = state.values().filter(|l| l.status == "running").map(|l| l.port).collect();
    let Some(port) = pick_port(cfg.port_min, cfg.port_max, &used, port_free) else {
        return Err((0, "no free port".into()));
    };
    let name = container_name(&d.id);
    remove(&name).await;
    let res: Result<()> = async {
        docker(&create_argv_on(d, port, d.kind.loopback_only() || (d.kind.ssh() && cfg.loopback_shells)), Duration::from_secs(1800)).await?;
        write_expiry(&name, d.expires).await?;
        docker(&sv(&["start", &name]), Duration::from_secs(120)).await?;
        tokio::time::sleep(Duration::from_secs(3)).await;
        if !running(&name).await {
            bail!("the container stopped right after it started");
        }
        // A browser is "running" only once its DevTools endpoint answers:
        // reported earlier, the first viewer connects to a browser that is
        // still starting (slow on a busy host) and is refused.
        if d.kind == Kind::Browser {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
            loop {
                if crate::browse::cdp_url(port).await.is_ok() {
                    break;
                }
                if !running(&name).await {
                    bail!("the browser exited while starting");
                }
                if tokio::time::Instant::now() >= deadline {
                    bail!("the browser did not answer on its DevTools port within 2 minutes");
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
        Ok(())
    }
    .await;
    match res {
        Ok(()) => Ok(port),
        Err(e) => {
            remove(&name).await;
            Err((port, format!("{e:#}")))
        }
    }
}

/// Keep a sandbox process's latest stdout and stderr tail on its [`Local`].
async fn keep_logs(state: &mut State, id: &str) {
    if let Some((out, err)) = crate::rent_sandbox::logs(&container_name(id)).await
        && let Some(l) = state.get_mut(id)
    {
        let s = l.sbx.get_or_insert_with(Default::default);
        s.stdout = out;
        s.stderr = err;
    }
}

/// Start one sandbox process (DIP 0055): create, copy /work in, write the
/// expiry, start. The host port its preview is published on (0: none).
async fn start_sandbox(d: &Desired, state: &State, cfg: &RentConfig) -> std::result::Result<u16, (u16, String)> {
    let Some(spec) = d.sandbox.as_ref() else { return Err((0, "a sandbox process needs its spec".into())) };
    let port = if spec.port.is_some() {
        let used: HashSet<u16> = state.values().filter(|l| l.status == "running").map(|l| l.port).collect();
        match pick_port(cfg.port_min, cfg.port_max, &used, port_free) {
            Some(p) => p,
            None => return Err((0, "no free port".into())),
        }
    } else {
        0
    };
    let name = container_name(&d.id);
    remove(&name).await;
    let res: Result<()> = async {
        docker(&crate::rent_sandbox::create_argv(&d.id, spec, (port != 0).then_some(port)), Duration::from_secs(1800)).await?;
        crate::rent_sandbox::load_work(&name, spec.snapshot_url.as_deref()).await?;
        write_expiry(&name, d.expires).await?;
        docker(&sv(&["start", &name]), Duration::from_secs(120)).await?;
        Ok(())
    }
    .await;
    match res {
        Ok(()) => Ok(port),
        Err(e) => {
            remove(&name).await;
            Err((port, format!("{e:#}")))
        }
    }
}

/// Carry out one reconcile step against docker (and the Mac VM tool). Updates `state`.
pub async fn reconcile(desired: &[Desired], state: &mut State, cfg: &RentConfig, now: u64) {
    for step in plan(desired, state, cfg, now) {
        match step {
            Step::Refuse { d, why } => {
                tracing::warn!(id = d.id, why, "rent: refusing a rental");
                state.insert(d.id.clone(), failed(&d, 0, why, now));
            }
            Step::Start(d) if d.kind == Kind::Mac => {
                let user = crate::rent_mac::guest_user(&cfg.mac, d.user.as_deref());
                match crate::rent_mac::start(&cfg.mac, &d.id, d.password.as_deref().unwrap_or_default(), &user).await {
                    Ok(vnc) => {
                        tracing::info!(id = d.id, %vnc, "rent: Mac VM started");
                        state.insert(d.id.clone(), Local { id: d.id, kind: d.kind, port: vnc.port(), addr: Some(vnc.to_string()), expires: d.expires, status: "running".into(), error: None, ended_at: None, sbx: None });
                    }
                    Err(e) => {
                        tracing::warn!(id = d.id, err = %format!("{e:#}"), "rent: could not start a Mac VM");
                        state.insert(d.id.clone(), failed(&d, 0, format!("{e:#}").chars().take(300).collect(), now));
                    }
                }
            }
            Step::Start(d) if d.kind == Kind::Sandbox => match start_sandbox(&d, state, cfg).await {
                Ok(port) => {
                    tracing::info!(id = d.id, port, "rent: sandbox process started");
                    let sbx = crate::rent_sandbox::SbxLocal { app_name: d.sandbox.as_ref().and_then(|s| s.app_name.clone()), ..Default::default() };
                    state.insert(d.id.clone(), Local { id: d.id, kind: d.kind, port, addr: None, expires: d.expires, status: "running".into(), error: None, ended_at: None, sbx: Some(sbx) });
                }
                Err((port, e)) => {
                    tracing::warn!(id = d.id, err = %e, "rent: could not start a sandbox process");
                    state.insert(d.id.clone(), failed(&d, port, e.chars().take(300).collect(), now));
                }
            },
            Step::Start(d) => match start_container(&d, state, cfg).await {
                Ok(port) => {
                    tracing::info!(id = d.id, kind = d.kind.name(), port, "rent: started");
                    state.insert(d.id.clone(), Local { id: d.id, kind: d.kind, port, addr: None, expires: d.expires, status: "running".into(), error: None, ended_at: None, sbx: None });
                }
                Err((port, e)) => {
                    tracing::warn!(id = d.id, err = %e, "rent: could not start");
                    state.insert(d.id.clone(), failed(&d, port, e.chars().take(300).collect(), now));
                }
            },
            Step::Extend { id, expires } => {
                // A Mac VM has no expiry file: this node ends it ([`plan`]'s expiry stop).
                let mac = state.get(&id).is_some_and(|l| l.kind == Kind::Mac);
                if (mac || write_expiry(&container_name(&id), expires).await.is_ok())
                    && let Some(l) = state.get_mut(&id)
                {
                    tracing::info!(id, expires, "rent: extended");
                    l.expires = expires;
                }
            }
            Step::Stop { id, why } => {
                if state.get(&id).is_some_and(|l| l.kind == Kind::Sandbox) {
                    keep_logs(state, &id).await;
                }
                if state.get(&id).is_some_and(|l| l.kind == Kind::Mac) {
                    crate::rent_mac::remove(&cfg.mac, &crate::rent_mac::vm_name(&id)).await;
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
    // A box that ended on its own (expiry inside it, a crash, a reboot).
    let ids: Vec<(String, Kind)> = state.values().filter(|l| l.status == "running").map(|l| (l.id.clone(), l.kind)).collect();
    for (id, kind) in ids {
        let up = if kind == Kind::Mac { crate::rent_mac::alive(&cfg.mac, &id).await } else { running(&container_name(&id)).await };
        if !up {
            if kind == Kind::Sandbox {
                // A process that ended on its own: keep its exit code and last output.
                let code = crate::rent_sandbox::exit_code(&container_name(&id)).await;
                keep_logs(state, &id).await;
                remove(&container_name(&id)).await;
                if let Some(l) = state.get_mut(&id) {
                    let expired = l.expires <= now || code == Some(crate::rent_sandbox::EXPIRED_EXIT);
                    l.status = if expired { "stopped".into() } else { "exited".into() };
                    l.error = expired.then(|| "its paid time ran out".to_string());
                    l.ended_at = Some(now);
                    if let Some(s) = l.sbx.as_mut() {
                        s.exit_code = code;
                    }
                }
                continue;
            }
            if kind == Kind::Mac {
                crate::rent_mac::remove(&cfg.mac, &crate::rent_mac::vm_name(&id)).await;
            } else {
                remove(&container_name(&id)).await;
            }
            if let Some(l) = state.get_mut(&id) {
                l.status = "stopped".into();
                l.error = Some(if l.expires <= now { "expired".into() } else { "the box stopped".into() });
                l.ended_at = Some(now);
            }
        }
    }
    // Running sandbox processes: the latest tail of their output, for the next report.
    let live: Vec<String> = state.values().filter(|l| l.status == "running" && l.kind == Kind::Sandbox).map(|l| l.id.clone()).collect();
    for id in live {
        keep_logs(state, &id).await;
    }
    // Labelled containers this node does not track (lost state): remove.
    if cfg.kinds.iter().any(|k| k.docker())
        && let Ok(out) = docker(&sv(&["ps", "-a", "--filter", &format!("label={LABEL}=1"), "--format", "{{.Names}}"]), Duration::from_secs(30)).await
    {
        let known: HashSet<String> = state.values().filter(|l| l.status == "running").map(|l| container_name(&l.id)).collect();
        for n in out.lines().map(str::trim).filter(|n| !n.is_empty() && !known.contains(*n)) {
            tracing::warn!(name = n, "rent: removing an untracked rental container");
            remove(n).await;
        }
    }
    // Rented Mac VMs this node does not track: delete (and their disks with them).
    if cfg.kinds.contains(&Kind::Mac) {
        let known: HashSet<String> = state.values().filter(|l| l.status == "running").map(|l| crate::rent_mac::vm_name(&l.id)).collect();
        for n in crate::rent_mac::rented_vms(&cfg.mac).await.into_iter().filter(|n| !known.contains(n)) {
            tracing::warn!(name = n, "rent: deleting an untracked Mac VM");
            crate::rent_mac::remove(&cfg.mac, &n).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";

    fn shell(id: &str, exp: u64) -> Desired {
        Desired { id: id.into(), kind: Kind::Shell, action: "run".into(), expires: exp, ssh_key: Some(KEY.into()), password: None, extensions: vec![], extensions_off: vec![], desktop: None, user: None, sandbox: None }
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
        let d = Desired { id: "rent_desk0001".into(), kind: Kind::Desktop, action: "run".into(), expires: 2_000_000_000, ssh_key: None, password: Some("Correct-Horse-9".into()), extensions: vec![], extensions_off: vec![], desktop: None, user: None, sandbox: None };
        let a = create_argv(&d, 28002);
        let j = a.join(" ");
        assert!(j.contains("--shm-size 1g") && j.contains("-p 127.0.0.1:28002:5901/tcp") && j.contains("VNC_PW=Correct-Horse-9") && j.contains("--memory 4096m"));
        assert!(!a.iter().any(|x| x == "--cap-add"), "the desktop keeps no capabilities");
        assert!(a.last().unwrap().contains(EXPIRES_FILE));
        let b = Desired { id: "rent_brow0001".into(), kind: Kind::Browser, action: "run".into(), expires: 2_000_000_000, ssh_key: None, password: Some("Correct-Horse-9".into()), extensions: vec![], extensions_off: vec![], desktop: None, user: None, sandbox: None };
        let a = create_argv(&b, 28003);
        let j = a.join(" ");
        assert!(j.contains("-p 127.0.0.1:28003:9222/tcp") && j.contains("--shm-size 1g") && j.contains("--memory 2048m") && j.contains("TRON_WINDOW=1280,800"), "{j}");
        assert!(!a.iter().any(|x| x == "--cap-add"), "the browser keeps no capabilities");
        assert!(!j.contains("Correct-Horse-9"), "the session secret never reaches the container");
        assert!(a.contains(&Kind::Browser.image().to_string()) && Kind::Browser.image().contains("@sha256:"));
        assert!(a.last().unwrap().contains(EXPIRES_FILE));
        assert!(refuse(&Desired { password: None, ..b.clone() }, &RentConfig::default(), 1).is_some(), "a browser needs its secret");
        // Plugins: store slugs to fetch and built-ins to drop travel as env, and only valid slugs.
        assert!(!j.contains("TRON_EXTENSIONS"), "no plugins: no env");
        let p = Desired { extensions: vec!["defpromo".into(), "b1dz-sync".into()], extensions_off: vec!["marksyncr".into()], ..b.clone() };
        let pj = create_argv(&p, 28003).join(" ");
        assert!(pj.contains("TRON_EXTENSIONS=defpromo,b1dz-sync") && pj.contains("TRON_EXTENSIONS_OFF=marksyncr"), "{pj}");
        assert!(pj.contains("TRONBROWSER_STORE=https://c0mpute.com"), "plugins come from the c0mpute network: {pj}");
        let soon = 2_000_000_000 - 3_600;
        assert_eq!(refuse(&p, &RentConfig::default(), soon), None);
        for bad in ["UPPER", "-x", "a b", "../x", "a,b", ""] {
            assert!(refuse(&Desired { extensions: vec![bad.into()], ..b.clone() }, &RentConfig::default(), soon).is_some(), "{bad:?}");
        }
        assert!(refuse(&Desired { extensions: (0..13).map(|i| format!("x{i}")).collect(), ..b.clone() }, &RentConfig::default(), soon).is_some());
        assert!(refuse(&Desired { kind: Kind::Desktop, extensions: vec!["defpromo".into()], ..b.clone() }, &RentConfig::default(), soon).is_some());
        assert_eq!(Kind::parse("browser"), Some(Kind::Browser));
    }

    #[test]
    fn a_shell_renter_gets_their_own_user_name() {
        let mine = Desired { user: Some("alice".into()), ..shell("rent_shel0009", 2_000_000_000) };
        let j = create_argv(&mine, 28009).join(" ");
        assert!(j.contains("USER_NAME=alice") && !j.contains("USER_NAME=c0"), "{j}");
        let taken = Desired { user: Some("abc".into()), ..shell("rent_shel0010", 2_000_000_000) };
        assert!(create_argv(&taken, 28010).join(" ").contains("USER_NAME=c0"), "the image's own user is never handed out");
    }

    #[test]
    fn w3bs_box_is_a_shell_with_the_w3bs_image() {
        let w = Desired { kind: Kind::W3bs, ..shell("rent_w3bs0001", 2_000_000_000) };
        let a = create_argv(&w, 28004);
        let j = a.join(" ");
        for f in ["--cap-drop ALL", "--security-opt no-new-privileges", "--network c0mpute-apps", "--memory 1024m", "--cpus 1", "--pids-limit 512", "-p 28004:2222/tcp", "PUID=1000", "PGID=1000", "USER_NAME=c0", "PASSWORD_ACCESS=false", "SUDO_ACCESS=false", "c0mpute.rent.kind=w3bs"] {
            assert!(j.contains(f), "missing {f} in {j}");
        }
        assert!(j.contains(&format!("PUBLIC_KEY={KEY}")));
        assert!(!j.contains("--shm-size") && !j.contains("127.0.0.1:"), "{j}");
        let added: Vec<&str> = a.windows(2).filter(|w| w[0] == "--cap-add").map(|w| w[1].as_str()).collect();
        assert_eq!(added, CAPS);
        assert!(a.contains(&W3BS_IMAGE.to_string()) && Kind::W3bs.image() == W3BS_IMAGE);
        assert!(W3BS_IMAGE.starts_with("w3bs.org/os"));
        assert!(a.last().unwrap().contains(EXPIRES_FILE));
        let cfg = RentConfig::default();
        assert!(cfg.kinds.contains(&Kind::W3bs), "offered by default, like the shell");
        let now = 2_000_000_000 - 86_400;
        assert!(refuse(&w, &cfg, now).is_none());
        assert!(refuse(&Desired { ssh_key: None, ..w.clone() }, &cfg, now).is_some(), "a W3BS OS box needs an SSH key");
        assert!(refuse(&Desired { ssh_key: Some("not a key".into()), ..w.clone() }, &cfg, now).is_some());
        assert_eq!(Kind::parse("w3bs"), Some(Kind::W3bs));
        assert_eq!(Kind::W3bs.name(), "w3bs");
        assert!(Kind::W3bs.ssh() && !Kind::W3bs.loopback_only() && Kind::W3bs.docker());
        let mut st = State::new();
        st.insert("rent_w3bs0001".into(), Local { id: "rent_w3bs0001".into(), kind: Kind::W3bs, port: 28004, addr: None, expires: 9, status: "running".into(), error: None, ended_at: None, sbx: None });
        let r = reports(&mut st, Some("203.0.113.9"), 5);
        assert_eq!(r[0].address.as_deref(), Some("203.0.113.9:28004"), "a W3BS OS box has a public SSH address");
    }

    #[test]
    fn a_shell_on_a_host_with_no_public_address_is_loopback_only() {
        let d = shell("rent_home0001", 2_000_000_000);
        let j = create_argv_on(&d, 28007, true).join(" ");
        assert!(j.contains("-p 127.0.0.1:28007:2222/tcp"), "{j}");
        // Same box otherwise: the renter's key, no password login, the shell's capabilities.
        assert!(j.contains(&format!("PUBLIC_KEY={KEY}")) && j.contains("PASSWORD_ACCESS=false") && j.contains("--cap-add SYS_CHROOT"), "{j}");
        assert!(create_argv(&d, 28007).join(" ").contains("-p 28007:2222/tcp"), "a public host publishes as before");
        // Reported with no address: the site shows the network way in.
        let mut st = State::new();
        st.insert(d.id.clone(), Local { id: d.id.clone(), kind: Kind::Shell, port: 28007, addr: None, expires: 9, status: "running".into(), error: None, ended_at: None, sbx: None });
        assert_eq!(reports(&mut st, None, 5)[0].address, None);
        // Never read from a config file.
        let c: RentConfig = toml::from_str("loopback_shells = true").unwrap();
        assert!(!c.loopback_shells);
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
    fn plan_starts_extends_stops_and_expires() {
        let cfg = RentConfig { max_rentals: 1, ..Default::default() };
        let now = 1_000;
        let mut st = State::new();
        // Start one; the second is refused (full).
        let steps = plan(&[shell("rent_aaaaaaaa", now + 86_400), shell("rent_bbbbbbbb", now + 86_400)], &st, &cfg, now);
        assert!(matches!(&steps[0], Step::Start(d) if d.id == "rent_aaaaaaaa"));
        assert!(matches!(&steps[1], Step::Refuse { why, .. } if why.contains("full")));
        st.insert("rent_aaaaaaaa".into(), Local { id: "rent_aaaaaaaa".into(), kind: Kind::Shell, port: 28000, addr: None, expires: now + 86_400, status: "running".into(), error: None, ended_at: None, sbx: None });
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
        st.insert("rent_aaaaaaaa".into(), Local { id: "rent_aaaaaaaa".into(), kind: Kind::Shell, port: 28005, addr: None, expires: 9, status: "running".into(), error: None, ended_at: None, sbx: None });
        st.insert("rent_old00000".into(), Local { id: "rent_old00000".into(), kind: Kind::Shell, port: 0, addr: None, expires: 9, status: "stopped".into(), error: None, ended_at: Some(0), sbx: None });
        let r = reports(&mut st, Some("203.0.113.9"), 10_000);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].address.as_deref(), Some("203.0.113.9:28005"));
        st.insert("rent_desk0000".into(), Local { id: "rent_desk0000".into(), kind: Kind::Desktop, port: 28006, addr: None, expires: 20_000, status: "running".into(), error: None, ended_at: None, sbx: None });
        let r = reports(&mut st, Some("203.0.113.9"), 10_000);
        assert_eq!(r.iter().find(|x| x.id == "rent_desk0000").unwrap().address, None, "desktops are never published");
        assert_eq!(pick_port(28000, 28002, &HashSet::from([28000]), |p| p != 28001), Some(28002));
    }

    #[test]
    fn a_vm_desktop_gets_kvm_its_image_and_the_renters_user() {
        let d = Desired { id: "rent_desk0002".into(), kind: Kind::Desktop, action: "run".into(), expires: 2_000_000_000, ssh_key: None, password: Some("Correct-Horse-9".into()), extensions: vec![], extensions_off: vec![], desktop: Some("kde".into()), user: Some("alice".into()), sandbox: None };
        assert_eq!(vm_flavor(&d), Some("kde"));
        let a = create_argv(&d, 28004);
        let j = a.join(" ");
        assert!(j.contains("--device /dev/kvm") && j.contains("--memory 6144m") && j.contains("--cpus 4"), "{j}");
        assert!(j.contains("-p 127.0.0.1:28004:5901/tcp") && j.contains("VNC_PW=Correct-Horse-9") && j.contains("C0_USER=alice"), "{j}");
        assert!(a.contains(&VM_IMAGE_KDE.to_string()) && !a.contains(&Kind::Desktop.image().to_string()));
        // The same hardening as the container desktop, and the same expiry CMD.
        assert!(j.contains("--cap-drop ALL") && j.contains("no-new-privileges") && !a.iter().any(|x| x == "--cap-add"));
        assert!(a.last().unwrap().contains(EXPIRES_FILE));
        // No flavor: the container desktop, untouched.
        let plain = Desired { desktop: None, user: None, ..d.clone() };
        let j = create_argv(&plain, 28004).join(" ");
        assert!(!j.contains("/dev/kvm") && j.contains("--memory 4096m") && !j.contains("C0_USER"));
        // Only on a host that offers that flavor, and only for desktops.
        let now = d.expires - 3600;
        let offers = RentConfig { desktops: vec!["kde".into()], ..Default::default() };
        assert!(refuse(&d, &offers, now).is_none());
        assert!(refuse(&d, &RentConfig::default(), now).unwrap().contains("kde desktop is not offered"));
        assert!(refuse(&Desired { desktop: Some("gnome".into()), ..d.clone() }, &offers, now).unwrap().contains("gnome desktop is not offered"));
        assert!(refuse(&Desired { desktop: Some("windows".into()), ..d.clone() }, &offers, now).unwrap().contains("not offered"));
        assert!(refuse(&Desired { desktop: Some("kde".into()), ..shell("rent_aaaaaaa1", 2_000_000_000) }, &offers, now).unwrap().contains("for desktops only"));
    }

    #[test]
    fn a_vm_user_name_is_one_the_guest_accepts() {
        assert_eq!(vm_user(Some("alice")), "alice");
        assert_eq!(vm_user(Some("a_b-9")), "a_b-9");
        assert_eq!(vm_user(None), "c0");
        assert_eq!(vm_user(Some("")), "c0");
        assert_eq!(vm_user(Some("root")), "c0");
        assert_eq!(vm_user(Some("admin")), "c0", "the Mac base image's setup account");
        assert_eq!(vm_user(Some("abc")), "c0", "the shell image's own user");
        assert_eq!(vm_user(Some("nobody")), "c0");
        assert_eq!(vm_user(Some("9lives")), "c0");
        assert_eq!(vm_user(Some("Al ice; rm -rf /")), "licerm-rf");
        assert_eq!(vm_user(Some(&"x".repeat(80))).len(), 32);
    }

    fn mac(id: &str, exp: u64) -> Desired {
        Desired { id: id.into(), kind: Kind::Mac, action: "run".into(), expires: exp, ssh_key: None, password: Some("Correct-Horse-9".into()), extensions: vec![], extensions_off: vec![], desktop: None, user: None, sandbox: None }
    }

    #[test]
    fn one_mac_lessee_at_a_time_held_for_the_paid_period() {
        let cfg = RentConfig { kinds: vec![Kind::Mac], ..Default::default() };
        let now = 1_000;
        let mut st = State::new();
        let steps = plan(&[mac("rent_mac00001", now + 86_400), mac("rent_mac00002", now + 86_400)], &st, &cfg, now);
        assert!(matches!(&steps[0], Step::Start(d) if d.id == "rent_mac00001"));
        assert!(matches!(&steps[1], Step::Refuse { why, .. } if why.contains("leased")), "{steps:?}");
        assert!(refuse(&Desired { password: None, ..mac("rent_mac00003", now + 86_400) }, &cfg, now).is_some(), "a Mac needs its password");
        // The renter stops an hour in: the Mac stays theirs until the day they paid for ends.
        st.insert("rent_mac00001".into(), Local { id: "rent_mac00001".into(), kind: Kind::Mac, port: 5900, addr: Some("192.168.64.7:5900".into()), expires: now + 86_400, status: "stopped".into(), error: Some("stopped by the renter".into()), ended_at: Some(now + 3_600), sbx: None });
        let later = now + 5 * 3_600;
        assert!(matches!(&plan(&[mac("rent_mac00002", later + 86_400)], &st, &cfg, later)[0], Step::Refuse { why, .. } if why.contains("leased")));
        let r = reports(&mut st, None, later);
        assert!(r.iter().any(|x| x.id == "rent_mac00001" && x.address.is_none()), "kept while it holds the Mac, never published");
        // After the paid day the Mac is free again and the old lease ages out.
        assert!(matches!(&plan(&[mac("rent_mac00002", now + 2 * 86_400)], &st, &cfg, now + 86_400)[0], Step::Start(_)));
        assert!(reports(&mut st, None, now + 86_400 + KEEP_ENDED_SECS).is_empty());
        assert_eq!(Kind::parse("mac"), Some(Kind::Mac));
        assert!(!Kind::ALL.contains(&Kind::Mac), "mac is opt-in, never a default kind");
    }

    #[test]
    fn a_mac_host_runs_nothing_else() {
        let mut c = crate::Config::default();
        c.rent.kinds = vec![Kind::Mac];
        c.roles = vec![c0mpute_proto::Role::Rent];
        assert!(mac_dedicated(&c).is_ok());
        c.roles.push(c0mpute_proto::Role::Gateway);
        assert!(mac_dedicated(&c).unwrap_err().contains("3A(iii)"));
        c.roles = vec![c0mpute_proto::Role::Rent];
        c.rent.kinds.push(Kind::Desktop);
        assert!(mac_dedicated(&c).is_err());
    }

    #[test]
    fn a_shared_mac_keeps_its_other_roles_when_the_operator_says_so() {
        let mut c = crate::Config::default();
        c.rent.kinds = vec![Kind::Mac];
        c.roles = vec![c0mpute_proto::Role::Rent, c0mpute_proto::Role::Hosting];
        assert!(mac_dedicated(&c).is_err(), "never by default");
        c.rent.mac.shared = true;
        assert!(mac_dedicated(&c).is_ok());
        c.rent.kinds.push(Kind::Desktop);
        assert!(mac_dedicated(&c).is_err(), "still one kind of rental per Mac");
    }

    fn process(id: &str, exp: u64) -> Desired {
        let spec = crate::rent_sandbox::SandboxSpec { image: "alpine".into(), env: Default::default(), network: true, cmd: "python3 -m http.server 8000".into(), port: Some(8000), app_name: Some("sbx-0123456789abcdef-8000".into()), snapshot_url: None };
        Desired { id: id.into(), kind: Kind::Sandbox, action: "run".into(), expires: exp, ssh_key: None, password: None, extensions: vec![], extensions_off: vec![], desktop: None, user: None, sandbox: Some(spec) }
    }

    #[test]
    fn sandbox_processes_are_offered_by_default_and_refused_when_wrong() {
        let now = 1_000_000;
        let cfg = RentConfig::default();
        assert!(Kind::ALL.contains(&Kind::Sandbox) && cfg.kinds.contains(&Kind::Sandbox), "every rent host offers sandbox processes unless its kinds say otherwise");
        assert_eq!(Kind::parse("sandbox"), Some(Kind::Sandbox));
        assert_eq!(refuse(&process("sbp_abcdef12", now + 300), &cfg, now), None);
        assert!(refuse(&process("sbp_abcdef12", now), &cfg, now).unwrap().contains("expired"));
        assert!(refuse(&process("rent_abcdef12", now + 300), &cfg, now).unwrap().contains("process id"));
        assert!(refuse(&Desired { sandbox: None, ..process("sbp_abcdef12", now + 300) }, &cfg, now).unwrap().contains("spec"));
        let only_shell = RentConfig { kinds: vec![Kind::Shell], ..Default::default() };
        assert!(refuse(&process("sbp_abcdef12", now + 300), &only_shell, now).unwrap().contains("not offered"));
        let mut sh = shell("rent_aaaaaaa1", now + 3600);
        sh.sandbox = process("sbp_abcdef12", 0).sandbox;
        assert!(refuse(&sh, &cfg, now).unwrap().contains("sandbox processes only"));
    }

    #[test]
    fn sandbox_processes_have_their_own_cap() {
        let now = 1_000_000;
        let cfg = RentConfig { max_rentals: 1, max_sandboxes: 2, ..Default::default() };
        let mut st = State::new();
        st.insert("rent_aaaaaaaa".into(), Local { id: "rent_aaaaaaaa".into(), kind: Kind::Shell, port: 28000, addr: None, expires: now + 86_400, status: "running".into(), error: None, ended_at: None, sbx: None });
        let want = vec![shell("rent_aaaaaaaa", now + 86_400), process("sbp_aaaaaaaa", now + 300), process("sbp_bbbbbbbb", now + 300), process("sbp_cccccccc", now + 300)];
        let steps = plan(&want, &st, &cfg, now);
        let started: Vec<&str> = steps.iter().filter_map(|s| if let Step::Start(d) = s { Some(d.id.as_str()) } else { None }).collect();
        assert_eq!(started, vec!["sbp_aaaaaaaa", "sbp_bbbbbbbb"], "a full shell slot does not block processes");
        assert!(steps.iter().any(|s| matches!(s, Step::Refuse { d, why } if d.id == "sbp_cccccccc" && why == "this node is full")));
    }

    #[test]
    fn a_process_is_extended_stopped_and_reported_with_its_output() {
        let now = 1_000_000;
        let mut st = State::new();
        let sbx = crate::rent_sandbox::SbxLocal { app_name: Some("sbx-0123456789abcdef-8000".into()), exit_code: None, stdout: "Serving HTTP on 0.0.0.0 port 8000".into(), stderr: String::new() };
        st.insert("sbp_aaaaaaaa".into(), Local { id: "sbp_aaaaaaaa".into(), kind: Kind::Sandbox, port: 28010, addr: None, expires: now + 120, status: "running".into(), error: None, ended_at: None, sbx: Some(sbx) });
        // The site paid another block: extend.
        let steps = plan(&[process("sbp_aaaaaaaa", now + 420)], &st, &RentConfig::default(), now);
        assert_eq!(steps, vec![Step::Extend { id: "sbp_aaaaaaaa".into(), expires: now + 420 }]);
        // Stopped there, or gone from the list: stop here.
        assert!(matches!(&plan(&[Desired { action: "stop".into(), ..process("sbp_aaaaaaaa", now + 120) }], &st, &RentConfig::default(), now)[..], [Step::Stop { why: "stopped by the renter", .. }]));
        assert!(matches!(&plan(&[], &st, &RentConfig::default(), now)[..], [Step::Stop { why: "ended by c0mpute.com", .. }]));
        // Paid time passed: stop.
        assert!(matches!(&plan(&[process("sbp_aaaaaaaa", now + 120)], &st, &RentConfig::default(), now + 121)[..], [Step::Stop { why: "expired", .. }]));
        let r = reports(&mut st, Some("203.0.113.9"), now);
        assert_eq!(r[0].address, None, "a process has no public address: its preview is on the gateway");
        let v = serde_json::to_value(&r[0]).unwrap();
        assert_eq!(v["sandbox"]["stdout"], "Serving HTTP on 0.0.0.0 port 8000");
        // An exited process reports its exit code.
        let l = st.get_mut("sbp_aaaaaaaa").unwrap();
        l.status = "exited".into();
        l.sbx.as_mut().unwrap().exit_code = Some(3);
        assert_eq!(serde_json::to_value(&reports(&mut st, None, now)[0]).unwrap()["sandbox"]["exit_code"], 3);
        // Shells report no sandbox block.
        let mut sh = State::new();
        sh.insert("rent_aaaaaaaa".into(), Local { id: "rent_aaaaaaaa".into(), kind: Kind::Shell, port: 28000, addr: None, expires: now + 9, status: "running".into(), error: None, ended_at: None, sbx: None });
        assert!(serde_json::to_value(&reports(&mut sh, None, now)[0]).unwrap().get("sandbox").is_none());
    }

    #[test]
    fn the_site_answer_with_a_process_parses() {
        let v = serde_json::json!([{"id": "sbp_aaaaaaaa", "kind": "sandbox", "action": "run", "expires": 2_000_000_000u64, "sandbox": {"image": "node", "env": {"A": "1"}, "network": true, "cmd": "npm start", "port": 3000, "app_name": "sbx-0123456789abcdef-3000", "snapshot_url": null}}, {"id": "rent_aaaaaaaa", "kind": "shell", "action": "run", "expires": 2_000_000_000u64, "ssh_key": KEY}]);
        let d: Vec<Desired> = serde_json::from_value(v).unwrap();
        assert_eq!(d[0].kind, Kind::Sandbox);
        assert_eq!(d[0].sandbox.as_ref().unwrap().port, Some(3000));
        assert!(d[1].sandbox.is_none());
    }
}
