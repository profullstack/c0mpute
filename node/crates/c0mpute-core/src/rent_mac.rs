//! Rent-a-mac (DIP 0044): the host side of a macOS VM rented by the day.
//!
//! A Mac host is a node with the `rent` role and `mac` in `[rent] kinds`,
//! running on Apple-branded hardware with Apple silicon. Each rental is a
//! fresh macOS VM cloned from a base image the operator prepared, run with
//! Apple's Virtualization.framework through a VM tool CLI (Lume by default,
//! MIT licensed; Tart also works where its license fits). The renter signs in
//! as a user of their own (named from their account, `c0` for older orders)
//! with the rental password; the VM is deleted when the rental ends.
//!
//! The way in is the same as rent-a-desktop ([`crate::desktop`]): the VM's
//! own Screen Sharing (RFB on port 5900, Apple Remote Desktop auth with the
//! renter's user and password) is reachable only on the host's VM network
//! (Virtualization.framework NAT, 192.168.64.0/24 by default), and the host
//! admits `/c0mpute/desktop/1` streams to it. Nothing about a Mac listens on
//! the internet.
//!
//! Apple's macOS license (the SLA, macOS Tahoe 26 sections 2B(iii) and 3)
//! shapes the design, and this module enforces it rather than trusting
//! configuration:
//! - macOS may be virtualized only on Apple-branded hardware: the `mac` kind is
//!   offered only when this binary runs on macOS on Apple silicon and the
//!   machine reports a Mac model ([`apple_hardware`]). Everywhere else this
//!   module compiles but never offers the kind.
//! - Section 2B(iii) allows up to two additional macOS instances per Mac, but
//!   for leasing, section 3D lets the lessor virtualize "a single instance" as
//!   a provisioning tool. So a Mac host runs exactly one rented VM
//!   ([`VMS_PER_HOST`]).
//! - Section 3A(iii): the lessee has sole and exclusive use of the macOS copy
//!   and the Mac it runs on. A Mac host is dedicated: `roles = ["rent"]` and
//!   `[rent] kinds = ["mac"]` only (checked in `rent::prepare`), unless the
//!   operator takes that on themselves with `[rent.mac] shared = true`.
//! - Section 3A(ii): each lease runs at least 24 consecutive hours. Rentals are
//!   whole days (c0mpute.com sells 1 to 30), and the host stays held until the
//!   paid period ends even when the renter stops early ([`holds_slot`]), so it
//!   is never leased to anyone else inside another lessee's paid days.
//! - Section 3A(i): use is limited to Permitted Developer Services (continuous
//!   integration, building, testing, developer tools) and the lessee agrees to
//!   the SLA; c0mpute.com collects that agreement before it takes the order.
//!
//! Isolation: the guest's network is NAT through the host. The operator puts
//! the pf anchor from [`pf_rules`] in place (no private ranges, no link-local,
//! nothing to the host but DNS, no outbound mail) and says so with
//! `[rent.mac] isolated = true`; without it the kind is not offered.

use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;

/// Apple's SLA section 3D: a lessor virtualizes a single instance per leased Mac.
pub const VMS_PER_HOST: u32 = 1;
/// Screen Sharing inside the guest.
pub const VNC_PORT: u16 = 5900;
/// The account a renter signs in as when the order names none (an administrator of their own VM).
pub const GUEST_USER: &str = "c0";
/// The renter's account in their VM: their own name, never the base image's setup admin or a reserved account.
pub fn guest_user(cfg: &MacConfig, raw: Option<&str>) -> String {
    let u = crate::rent::vm_user(raw);
    if u == cfg.admin_user { GUEST_USER.to_string() } else { u }
}
/// Every rented VM's name starts with this, so a sweep can find strays.
pub const VM_PREFIX: &str = "c0mpute-rent_";
/// The VM network Virtualization.framework's NAT hands out by default.
pub const DEFAULT_VM_SUBNET: &str = "192.168.64.0/24";

/// The VM tool that drives Virtualization.framework.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Runtime {
    /// Lume (trycua/cua, MIT).
    #[default]
    Lume,
    /// Tart (cirruslabs/tart). Check its license against your fleet before use.
    Tart,
}

impl Runtime {
    pub fn binary(self) -> &'static str {
        match self {
            Runtime::Lume => "lume",
            Runtime::Tart => "tart",
        }
    }
    pub fn clone_argv(self, base: &str, name: &str) -> Vec<String> {
        sv(&["clone", base, name])
    }
    /// Run headless; the process lives as long as the VM.
    pub fn run_argv(self, name: &str) -> Vec<String> {
        match self {
            Runtime::Lume => sv(&["run", name, "--no-display"]),
            Runtime::Tart => sv(&["run", "--no-graphics", name]),
        }
    }
    pub fn set_argv(self, name: &str, cpus: Option<u32>, memory_gb: Option<u32>) -> Option<Vec<String>> {
        if cpus.is_none() && memory_gb.is_none() {
            return None;
        }
        let mut a = sv(&["set", name]);
        if let Some(c) = cpus {
            a.extend(["--cpu".to_string(), c.to_string()]);
        }
        if let Some(m) = memory_gb {
            a.push("--memory".into());
            a.push(match self {
                Runtime::Lume => format!("{m}GB"),
                Runtime::Tart => (m * 1024).to_string(),
            });
        }
        Some(a)
    }
    pub fn ip_argv(self, name: &str) -> Vec<String> {
        match self {
            Runtime::Lume => sv(&["get", name, "--format", "json"]),
            Runtime::Tart => sv(&["ip", name]),
        }
    }
    pub fn stop_argv(self, name: &str) -> Vec<String> {
        sv(&["stop", name])
    }
    pub fn delete_argv(self, name: &str) -> Vec<String> {
        match self {
            Runtime::Lume => sv(&["delete", name, "--force"]),
            Runtime::Tart => sv(&["delete", name]),
        }
    }
    pub fn list_argv(self) -> Vec<String> {
        match self {
            Runtime::Lume => sv(&["ls", "--format", "json"]),
            Runtime::Tart => sv(&["list", "--format", "json"]),
        }
    }
}

/// `[rent.mac]`: how this Mac runs rented VMs.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct MacConfig {
    pub runtime: Runtime,
    /// The VM tool's path (default: `lume` or `tart` on PATH).
    pub binary: Option<String>,
    /// The prepared base VM every rental is cloned from (see DIP 0044).
    pub base_image: String,
    /// An administrator in the base image with passwordless sudo and this
    /// host's key in `~/.ssh/authorized_keys`. Used once per VM to create the
    /// renter's account, then the key is removed from the guest.
    pub admin_user: String,
    /// Private key for `admin_user` (default `<data dir>/rent/mac_ed25519`).
    pub ssh_key: Option<PathBuf>,
    /// vCPUs and memory per VM (default: the base image's).
    pub cpus: Option<u32>,
    pub memory_gb: Option<u32>,
    /// The operator attests the pf anchor from [`pf_rules`] is loaded.
    pub isolated: bool,
    /// Let this Mac run its other roles next to a rented VM. Off by default:
    /// Apple's SLA 3A(iii) gives a lessee sole use of the Mac, so turning it
    /// on is the operator's own decision and responsibility. The poll reports
    /// it (`mac_shared`), so a shared Mac is never passed off as a dedicated one.
    pub shared: bool,
}

impl Default for MacConfig {
    fn default() -> Self {
        Self {
            runtime: Runtime::Lume,
            binary: None,
            base_image: "c0mpute-mac-base".into(),
            admin_user: "admin".into(),
            ssh_key: None,
            cpus: None,
            memory_gb: None,
            isolated: false,
            shared: false,
        }
    }
}

impl MacConfig {
    fn bin(&self) -> String {
        self.binary.clone().unwrap_or_else(|| self.runtime.binary().to_string())
    }
    pub fn key_path(&self) -> Option<PathBuf> {
        self.ssh_key.clone().or_else(|| crate::config::data_dir().map(|d| d.join("rent").join("mac_ed25519")))
    }
}

pub fn vm_name(id: &str) -> String {
    format!("c0mpute-{id}")
}

fn sv(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

/// Is this a rented VM slot until its paid period ends? A running VM, or one
/// the renter stopped early (its 24-hour minimum lease is still theirs).
pub fn holds_slot(l: &crate::rent::Local, now: u64) -> bool {
    l.kind == crate::rent::Kind::Mac && (l.status == "running" || (l.status == "stopped" && l.expires > now && l.error.as_deref() != Some("expired")))
}

/// Free VM slots on this host (0 or 1).
pub fn free_slots(state: &crate::rent::State, now: u64) -> u32 {
    let used = state.values().filter(|l| holds_slot(l, now)).count() as u32;
    VMS_PER_HOST.saturating_sub(used)
}

/// The pf anchor a Mac host loads so rented VMs reach the internet and
/// nothing else: no private ranges, no link-local metadata, nothing to the
/// host but DNS, no outbound mail. `iface` is the VM bridge (`bridge100`).
pub fn pf_rules(iface: &str, subnet: &str) -> String {
    let gw = subnet.split('/').next().unwrap_or("192.168.64.0").rsplit_once('.').map(|(a, _)| format!("{a}.1")).unwrap_or_else(|| "192.168.64.1".into());
    format!(
        "# c0mpute rent-a-mac guard (DIP 0044): load with\n\
         #   echo 'anchor \"c0mpute-rent-mac\"' | sudo tee -a /etc/pf.conf\n\
         #   sudo pfctl -a c0mpute-rent-mac -f <this file> && sudo pfctl -e\n\
         pass in quick on {iface} proto {{ udp tcp }} from {subnet} to {gw} port 53\n\
         block drop in quick on {iface} from {subnet} to {gw}\n\
         block drop in quick on {iface} proto tcp from {subnet} to any port {{ 25 465 587 }}\n\
         block drop in quick on {iface} from {subnet} to {{ 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 fc00::/7 fe80::/10 }}\n"
    )
}

// ── Apple hardware ──────────────────────────────────────────────────────

/// The Mac model when this host may run macOS VMs: macOS on Apple silicon
/// on Apple-branded hardware. Elsewhere, why not.
pub fn apple_hardware() -> std::result::Result<String, String> {
    if !cfg!(target_os = "macos") {
        return Err("macOS VMs run only on a Mac (Apple's license); this host is not macOS".into());
    }
    if !cfg!(target_arch = "aarch64") {
        return Err("macOS VMs need Apple silicon (Virtualization.framework runs macOS guests on arm64 Macs only)".into());
    }
    let model = sysctl("hw.model").unwrap_or_default();
    if is_mac_model(&model) { Ok(model) } else { Err(format!("this machine does not report an Apple Mac model ({model:?})")) }
}

/// Mac model identifiers: Mac14,3, Macmini9,1, MacBookPro18,1, iMac21,1, MacPro7,1.
pub fn is_mac_model(m: &str) -> bool {
    let m = m.trim();
    ["Mac", "iMac"].iter().any(|p| m.starts_with(p)) && m.contains(',') && m.chars().last().is_some_and(|c| c.is_ascii_digit())
}

#[cfg(target_os = "macos")]
fn sysctl(name: &str) -> Option<String> {
    let out = std::process::Command::new("/usr/sbin/sysctl").args(["-n", name]).stdin(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[cfg(not(target_os = "macos"))]
fn sysctl(_name: &str) -> Option<String> {
    None
}

// ── the VM tool ─────────────────────────────────────────────────────────

async fn tool(cfg: &MacConfig, args: &[String], timeout: Duration) -> Result<String> {
    let out = tokio::time::timeout(timeout, tokio::process::Command::new(cfg.bin()).args(args).stdin(Stdio::null()).kill_on_drop(true).output())
        .await
        .with_context(|| format!("{} {} timed out", cfg.bin(), args.first().map(String::as_str).unwrap_or("")))?
        .with_context(|| format!("run {}", cfg.bin()))?;
    if !out.status.success() {
        bail!("{} {}: {}", cfg.bin(), args.first().map(String::as_str).unwrap_or(""), String::from_utf8_lossy(&out.stderr).trim().chars().take(300).collect::<String>());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// VM names from `lume ls` / `tart list` JSON (`name` or `Name`).
pub fn parse_names(json: &str) -> Vec<String> {
    let v: serde_json::Value = serde_json::from_str(json).unwrap_or_default();
    v.as_array()
        .map(|a| a.iter().filter_map(|x| x.get("name").or_else(|| x.get("Name")).and_then(|n| n.as_str()).map(str::to_string)).collect())
        .unwrap_or_default()
}

/// The guest's IP from `lume get --format json` (an object or a one-element
/// array with `ipAddress`) or `tart ip` (the bare address).
pub fn parse_ip(rt: Runtime, out: &str) -> Option<IpAddr> {
    match rt {
        Runtime::Tart => out.lines().next()?.trim().parse().ok(),
        Runtime::Lume => {
            let v: serde_json::Value = serde_json::from_str(out).ok()?;
            let o = if v.is_array() { v.get(0)?.clone() } else { v };
            o.get("ipAddress").or_else(|| o.get("ip_address")).and_then(|x| x.as_str())?.trim().parse().ok()
        }
    }
}

/// Is the VM up? `lume get` reports `status`; `tart ip` answers only for a running VM.
pub fn parse_running(rt: Runtime, out: &str) -> bool {
    match rt {
        Runtime::Tart => parse_ip(rt, out).is_some(),
        Runtime::Lume => {
            let v: serde_json::Value = serde_json::from_str(out).unwrap_or_default();
            let o = if v.is_array() { v.get(0).cloned().unwrap_or_default() } else { v };
            o.get("status").and_then(|s| s.as_str()).is_some_and(|s| s.eq_ignore_ascii_case("running"))
        }
    }
}

/// Why this host cannot run rented Macs, or the Mac model when it can.
pub async fn readiness(cfg: &MacConfig) -> std::result::Result<String, String> {
    let model = apple_hardware()?;
    if !cfg.isolated {
        return Err("the VM network guard is not attested: load the pf anchor from DIP 0044 and set [rent.mac] isolated = true".into());
    }
    let key = cfg.key_path().ok_or("no data dir for the guest SSH key")?;
    if !key.exists() {
        return Err(format!("no guest SSH key at {} (ssh-keygen -t ed25519 -N '' -f {0})", key.display()));
    }
    let list = tool(cfg, &cfg.runtime.list_argv(), Duration::from_secs(30)).await.map_err(|e| format!("{} is not usable: {e:#}", cfg.bin()))?;
    if !parse_names(&list).iter().any(|n| n == &cfg.base_image) {
        return Err(format!("no base VM {:?} (prepare it as DIP 0044 says)", cfg.base_image));
    }
    Ok(model)
}

async fn reachable(addr: SocketAddr, within: Duration) -> bool {
    let until = tokio::time::Instant::now() + within;
    while tokio::time::Instant::now() < until {
        if tokio::time::timeout(Duration::from_secs(3), tokio::net::TcpStream::connect(addr)).await.is_ok_and(|r| r.is_ok()) {
            return true;
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
    false
}

/// What the admin account runs in a fresh guest (as root, the password on
/// stdin so it is never in an argv on the host): create the renter as an
/// administrator of their own VM, turn Screen Sharing on, and take this
/// host's key back out so the host cannot log in to the renter's machine.
pub const PROVISION: &str = "set -eu; IFS= read -r PW; IFS= read -r U; \
    case \"$U\" in \"\"|*[!a-z0-9_-]*) echo bad-user-name >&2; exit 3;; esac; \
    id \"$U\" >/dev/null 2>&1 || sysadminctl -addUser \"$U\" -fullName \"$U\" -password \"$PW\" -admin >/dev/null 2>&1; \
    id \"$U\" >/dev/null; \
    launchctl enable system/com.apple.screensharing; \
    launchctl bootstrap system /System/Library/LaunchDaemons/com.apple.screensharing.plist 2>/dev/null || true; \
    rm -f \"/Users/${SUDO_USER:-admin}/.ssh/authorized_keys\"";

pub fn ssh_argv(key: &Path, user: &str, ip: IpAddr) -> Vec<String> {
    vec![
        "-i".into(),
        key.display().to_string(),
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "StrictHostKeyChecking=no".into(),
        "-o".into(),
        "UserKnownHostsFile=/dev/null".into(),
        "-o".into(),
        "ConnectTimeout=10".into(),
        format!("{user}@{ip}"),
        format!("sudo -n /bin/sh -c '{PROVISION}'"),
    ]
}

/// Clone, boot and provision one VM. Returns the VNC address on the VM network.
pub async fn start(cfg: &MacConfig, id: &str, password: &str, user: &str) -> Result<SocketAddr> {
    let name = vm_name(id);
    remove(cfg, &name).await;
    tool(cfg, &cfg.runtime.clone_argv(&cfg.base_image, &name), Duration::from_secs(600)).await?;
    if let Some(a) = cfg.runtime.set_argv(&name, cfg.cpus, cfg.memory_gb) {
        tool(cfg, &a, Duration::from_secs(60)).await?;
    }
    let res = async {
        // The VM lives as long as this process: its own process group, so a
        // worker restart does not take the renter's Mac down with it.
        let log = crate::config::data_dir().map(|d| d.join("rent").join(format!("{name}.log")));
        let out = match &log {
            Some(p) => {
                if let Some(d) = p.parent() {
                    std::fs::create_dir_all(d).ok();
                }
                std::fs::File::create(p).map(Stdio::from).unwrap_or_else(|_| Stdio::null())
            }
            None => Stdio::null(),
        };
        let mut cmd = tokio::process::Command::new(cfg.bin());
        cmd.args(cfg.runtime.run_argv(&name)).stdin(Stdio::null()).stdout(out).stderr(Stdio::null()).kill_on_drop(false);
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd.spawn().with_context(|| format!("start {}", cfg.bin()))?;
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
        let ip = wait_ip(cfg, &name, Duration::from_secs(240)).await?;
        if !reachable(SocketAddr::new(ip, 22), Duration::from_secs(240)).await {
            bail!("the VM booted but its SSH never answered");
        }
        provision(cfg, ip, password, user).await?;
        let vnc = SocketAddr::new(ip, VNC_PORT);
        if !reachable(vnc, Duration::from_secs(120)).await {
            bail!("Screen Sharing did not come up in the VM");
        }
        Ok(vnc)
    }
    .await;
    if res.is_err() {
        remove(cfg, &name).await;
    }
    res
}

async fn wait_ip(cfg: &MacConfig, name: &str, within: Duration) -> Result<IpAddr> {
    let until = tokio::time::Instant::now() + within;
    while tokio::time::Instant::now() < until {
        if let Ok(out) = tool(cfg, &cfg.runtime.ip_argv(name), Duration::from_secs(30)).await
            && let Some(ip) = parse_ip(cfg.runtime, &out)
        {
            return Ok(ip);
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    bail!("the VM did not get an address")
}

async fn provision(cfg: &MacConfig, ip: IpAddr, password: &str, user: &str) -> Result<()> {
    if !crate::rent::valid_password(password) {
        bail!("bad password");
    }
    if crate::rent::vm_user(Some(user)) != user || user == cfg.admin_user {
        bail!("bad user name");
    }
    let key = cfg.key_path().ok_or_else(|| anyhow!("no guest SSH key"))?;
    let mut child = tokio::process::Command::new("ssh")
        .args(ssh_argv(&key, &cfg.admin_user, ip))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("run ssh")?;
    if let Some(mut stdin) = child.stdin.take() {
        // Both on stdin, so neither is in an argv on the host or in the guest.
        stdin.write_all(format!("{password}\n{user}\n").as_bytes()).await?;
    }
    let out = tokio::time::timeout(Duration::from_secs(180), child.wait_with_output()).await.context("provisioning the VM timed out")??;
    if !out.status.success() {
        bail!("provisioning the VM failed: {}", String::from_utf8_lossy(&out.stderr).trim().chars().take(200).collect::<String>());
    }
    Ok(())
}

/// Is this rental's VM still running?
pub async fn alive(cfg: &MacConfig, id: &str) -> bool {
    tool(cfg, &cfg.runtime.ip_argv(&vm_name(id)), Duration::from_secs(30)).await.is_ok_and(|o| parse_running(cfg.runtime, &o))
}

/// Stop and delete a VM (and its disk). Errors are ignored: it may be gone.
pub async fn remove(cfg: &MacConfig, name: &str) {
    let _ = tool(cfg, &cfg.runtime.stop_argv(name), Duration::from_secs(120)).await;
    let _ = tool(cfg, &cfg.runtime.delete_argv(name), Duration::from_secs(120)).await;
}

/// Rented VMs the tool knows about (by name prefix).
pub async fn rented_vms(cfg: &MacConfig) -> Vec<String> {
    tool(cfg, &cfg.runtime.list_argv(), Duration::from_secs(30)).await.map(|o| parse_names(&o).into_iter().filter(|n| n.starts_with(VM_PREFIX)).collect()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rent::{Kind, Local, State};

    fn local(id: &str, status: &str, expires: u64, error: Option<&str>) -> Local {
        Local { id: id.into(), kind: Kind::Mac, port: 0, addr: None, expires, status: status.into(), error: error.map(str::to_string), ended_at: None, sbx: None }
    }

    #[test]
    fn one_lessee_per_mac_and_an_early_stop_keeps_it_until_the_paid_day_ends() {
        assert_eq!(VMS_PER_HOST, 1, "Apple SLA 3D: a single virtualized instance per leased Mac");
        let now = 1_000;
        let mut st = State::new();
        assert_eq!(free_slots(&st, now), 1);
        st.insert("rent_a".into(), local("rent_a", "running", now + 86_400, None));
        assert_eq!(free_slots(&st, now), 0);
        // Stopped by the renter an hour in: still theirs for the rest of the lease.
        st.insert("rent_a".into(), local("rent_a", "stopped", now + 82_800, Some("stopped by the renter")));
        assert_eq!(free_slots(&st, now), 0);
        // Once the paid period is over the Mac is free again.
        assert_eq!(free_slots(&st, now + 82_800), 1);
        // A VM that never started (failed) or ran out held nothing.
        st.insert("rent_a".into(), local("rent_a", "failed", now + 86_400, Some("boom")));
        st.insert("rent_c".into(), local("rent_c", "stopped", now + 10, Some("expired")));
        assert_eq!(free_slots(&st, now), 1);
        let mut desk = local("rent_d", "running", now + 86_400, None);
        desk.kind = Kind::Desktop;
        st.insert("rent_d".into(), desk);
        assert_eq!(free_slots(&st, now), 1, "other kinds do not count");
    }

    #[test]
    fn only_apple_hardware_offers_macs() {
        assert!(is_mac_model("Mac14,3") && is_mac_model("Macmini9,1") && is_mac_model("MacBookPro18,1") && is_mac_model("iMac21,1") && is_mac_model("MacPro7,1"));
        assert!(!is_mac_model("") && !is_mac_model("VMware7,1") && !is_mac_model("Standard PC (Q35 + ICH9, 2009)") && !is_mac_model("Mac"));
        if !cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            assert!(apple_hardware().is_err());
        }
    }

    #[test]
    fn tool_argv_and_output() {
        assert_eq!(Runtime::Lume.run_argv("c0mpute-rent_x"), sv(&["run", "c0mpute-rent_x", "--no-display"]));
        assert_eq!(Runtime::Tart.run_argv("c0mpute-rent_x"), sv(&["run", "--no-graphics", "c0mpute-rent_x"]));
        assert_eq!(Runtime::Lume.delete_argv("v"), sv(&["delete", "v", "--force"]));
        assert_eq!(Runtime::Lume.set_argv("v", Some(4), Some(8)), Some(sv(&["set", "v", "--cpu", "4", "--memory", "8GB"])));
        assert_eq!(Runtime::Tart.set_argv("v", None, Some(8)), Some(sv(&["set", "v", "--memory", "8192"])));
        assert_eq!(Runtime::Lume.set_argv("v", None, None), None);
        assert_eq!(parse_ip(Runtime::Lume, r#"[{"name":"v","status":"running","ipAddress":"192.168.64.7"}]"#), Some("192.168.64.7".parse().unwrap()));
        assert_eq!(parse_ip(Runtime::Lume, r#"{"name":"v","status":"stopped"}"#), None);
        assert_eq!(parse_ip(Runtime::Tart, "192.168.64.9\n"), Some("192.168.64.9".parse().unwrap()));
        assert!(parse_running(Runtime::Lume, r#"{"status":"running","ipAddress":"192.168.64.7"}"#));
        assert!(!parse_running(Runtime::Lume, r#"{"status":"stopped"}"#));
        assert_eq!(parse_names(r#"[{"name":"c0mpute-mac-base"},{"Name":"c0mpute-rent_abc"}]"#), vec!["c0mpute-mac-base", "c0mpute-rent_abc"]);
        assert!(vm_name("rent_abc12345").starts_with(VM_PREFIX));
    }

    #[test]
    fn the_password_never_reaches_an_argv() {
        let a = ssh_argv(Path::new("/k"), "admin", "192.168.64.7".parse().unwrap());
        assert!(a.contains(&"admin@192.168.64.7".to_string()) && a.contains(&"BatchMode=yes".to_string()));
        assert!(a.last().unwrap().contains("IFS= read -r PW"), "the password comes on stdin");
        // The script travels wrapped in single quotes: it must not contain any.
        assert!(!PROVISION.contains('\''));
        assert!(PROVISION.contains("IFS= read -r U") && PROVISION.contains("sysadminctl -addUser \"$U\""), "the renter's own name, from stdin");
        assert!(!PROVISION.contains("addUser c0"), "no shared account");
    }

    #[test]
    fn a_renter_never_gets_the_setup_admin() {
        let cfg = MacConfig::default();
        assert_eq!(guest_user(&cfg, Some("alice")), "alice");
        assert_eq!(guest_user(&cfg, Some("admin")), "c0");
        assert_eq!(guest_user(&cfg, None), "c0");
        let other = MacConfig { admin_user: "setup".into(), ..MacConfig::default() };
        assert_eq!(guest_user(&other, Some("setup")), "c0");
    }

    #[test]
    fn guard_blocks_private_ranges_host_and_mail() {
        let r = pf_rules("bridge100", DEFAULT_VM_SUBNET);
        assert!(r.contains("to 192.168.64.1 port 53"));
        assert!(r.contains("block drop in quick on bridge100 from 192.168.64.0/24 to 192.168.64.1"));
        assert!(r.contains("port { 25 465 587 }"));
        assert!(r.contains("169.254.0.0/16") && r.contains("10.0.0.0/8"));
    }
}
