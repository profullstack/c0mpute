//! Rent-a-mac (DIP 0038, kind `mac`): an ephemeral macOS VM on a peer's
//! Apple-silicon Mac, made with Tart (Apple's Virtualization.framework).
//!
//! Never a user account on the host. Each rental is `tart clone` of a pinned
//! base image into `c0rent-<id>`, run headless on Tart's softnet (the VM
//! reaches the internet but not the host or its LAN), set up through the
//! guest agent (`tart exec`): the renter's SSH key for `admin`, `admin`'s
//! password and the Screen Sharing (VNC) password set to the rental's, and
//! password SSH off. At the end the VM is stopped and deleted: nothing of it
//! is kept.
//!
//! The renter reaches the VM only over the c0mpute network: the host runs two
//! loopback proxies per VM (to its VNC 5900 and SSH 22) and admits them on
//! the desktop VNC transport (`crate::desktop`) as `<id>` and `<id>-ssh`, so
//! the c0mpute.com/desktop app shows the Mac's screen and
//! `c0mpute rent ssh <id>` reaches its shell. Nothing on the Mac is opened to
//! the internet.
//!
//! Limits from Apple's macOS license: at most two VMs per Mac ([`MAX_VMS`]),
//! and a Mac may be leased for 24 hours or more (rentals are whole days).
//!
//! Hard stop: a detached watchdog process (`sh -c 'sleep N; tart stop; tart
//! delete'`, its own process group) ends the VM at expiry even if the node
//! process is gone; an extension replaces it. At start the node deletes any
//! `c0rent-*` VM it does not track.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result, bail};

/// cirruslabs/macos-sequoia-base (admin/admin, SSH + Screen Sharing on, Tart
/// guest agent), manifest digest resolved 2026-11-30.
pub const BASE_IMAGE: &str = "ghcr.io/cirruslabs/macos-sequoia-base@sha256:8386ef670c04b38e57bd0e97fe2cde6bc0598e1bcfba0212ecba1814e659a6b1";
/// macOS license: at most two additional macOS instances per Mac.
pub const MAX_VMS: usize = 2;
pub const VM_PREFIX: &str = "c0rent-";
pub const VNC_PORT: u16 = 5900;
pub const SSH_PORT: u16 = 22;
/// The admitted id of a Mac's SSH tunnel (its screen is the rental id itself).
pub fn ssh_tunnel_id(id: &str) -> String {
    format!("{id}-ssh")
}

pub fn vm_name(id: &str) -> String {
    format!("{VM_PREFIX}{id}")
}

/// Can this machine host Macs? Apple silicon macOS, and nothing else.
pub fn platform_ok(os: &str, arch: &str) -> std::result::Result<(), String> {
    if os != "macos" {
        return Err(format!("rent-a-mac runs on macOS only (this is {os})"));
    }
    if arch != "aarch64" {
        return Err("rent-a-mac needs an Apple-silicon Mac (M1 or later); Intel Macs cannot run macOS VMs under Virtualization.framework".into());
    }
    Ok(())
}

pub fn clone_argv(id: &str) -> Vec<String> {
    vec!["clone".into(), BASE_IMAGE.into(), vm_name(id)]
}

/// Headless, on softnet (internet only: no host, no LAN).
pub fn run_argv(id: &str) -> Vec<String> {
    vec!["run".into(), "--no-graphics".into(), "--net-softnet".into(), vm_name(id)]
}

/// The watchdog: stop and delete the VM `secs` from now, in its own process group.
pub fn watchdog_script(id: &str, secs: u64) -> String {
    let n = vm_name(id);
    format!("sleep {secs}; tart stop --timeout 30 {n} >/dev/null 2>&1; tart delete {n} >/dev/null 2>&1")
}

/// Just `type body` of an OpenSSH key (the comment can hold anything).
fn key_core(k: &str) -> Option<String> {
    let mut it = k.split_whitespace();
    let (t, b) = (it.next()?, it.next()?);
    Some(format!("{t} {b}"))
}

/// The setup run inside the VM as admin (via `tart exec`): the renter's key,
/// admin's password, the Screen Sharing VNC password, no password SSH.
/// Inputs are validated (`rent::valid_ssh_key`, `rent::valid_password`: no
/// quotes, spaces or backslashes), so single quotes are safe.
pub fn setup_script(ssh_key: &str, password: &str) -> Result<String> {
    if !crate::rent::valid_ssh_key(ssh_key) || !crate::rent::valid_password(password) {
        bail!("bad key or password");
    }
    let key = key_core(ssh_key).context("bad key")?;
    // VNC (DES) authentication uses the first 8 characters.
    let vnc: String = password.chars().take(8).collect();
    Ok([
        "set -e".to_string(),
        "mkdir -p ~/.ssh && chmod 700 ~/.ssh".into(),
        format!("printf '%s\\n' '{key}' > ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"),
        format!("sudo dscl . -passwd /Users/admin '{password}'"),
        "sudo sed -i '' -E 's/^#?(PasswordAuthentication|KbdInteractiveAuthentication).*/\\1 no/' /etc/ssh/sshd_config".into(),
        "sudo launchctl kickstart -k system/com.openssh.sshd 2>/dev/null || true".into(),
        format!(
            "sudo /System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart -configure -clientopts -setvnclegacy -vnclegacy yes -setvncpw -vncpw '{vnc}' -restart -agent -privs -all >/dev/null"
        ),
    ]
    .join("\n"))
}

// ── running Tart ────────────────────────────────────────────────────────

async fn tart(args: &[String], timeout: Duration) -> Result<String> {
    let out = tokio::time::timeout(timeout, tokio::process::Command::new("tart").args(args).stdin(Stdio::null()).kill_on_drop(true).output())
        .await
        .with_context(|| format!("tart {} timed out", args.first().map(String::as_str).unwrap_or("")))?
        .context("run tart (is it installed? `brew install cirruslabs/cli/tart`)")?;
    if !out.status.success() {
        bail!("tart {}: {}", args.first().map(String::as_str).unwrap_or(""), String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn sv(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

/// Per-VM processes the node holds: `tart run`, the watchdog's pid, the proxies.
struct Vm {
    run: tokio::process::Child,
    watchdog: Option<u32>,
    proxies: Vec<tokio::task::JoinHandle<()>>,
    ssh_port: u16,
}

/// The loopback port of a running Mac's SSH proxy.
pub fn ssh_port(id: &str) -> Option<u16> {
    vms().lock().ok().and_then(|g| g.get(id).map(|v| v.ssh_port))
}

fn vms() -> &'static Mutex<HashMap<String, Vm>> {
    static V: OnceLock<Mutex<HashMap<String, Vm>>> = OnceLock::new();
    V.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Ready to host Macs: Apple silicon, tart and softnet installed, the base image pulled.
pub async fn ready() -> std::result::Result<(), String> {
    platform_ok(std::env::consts::OS, std::env::consts::ARCH)?;
    tart(&sv(&["--version"]), Duration::from_secs(20)).await.map_err(|e| format!("tart is not installed: {e:#}"))?;
    if !std::process::Command::new("sh").args(["-c", "command -v softnet"]).stdout(Stdio::null()).status().is_ok_and(|s| s.success()) {
        return Err("softnet is not installed (`brew install cirruslabs/cli/softnet`): rented VMs must not reach this Mac's network".into());
    }
    // Pull (idempotent; ~25 GB the first time).
    tart(&sv(&["pull", BASE_IMAGE]), Duration::from_secs(4 * 3600)).await.map_err(|e| format!("could not pull the macOS base image: {e:#}"))?;
    Ok(())
}

/// Spawn the detached watchdog that ends the VM at `expires`.
fn spawn_watchdog(id: &str, expires: u64, now: u64) -> Option<u32> {
    let mut c = std::process::Command::new("sh");
    c.args(["-c", &watchdog_script(id, expires.saturating_sub(now).max(1))]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    c.spawn().ok().map(|ch| ch.id())
}

fn kill_pid(pid: u32) {
    #[cfg(unix)]
    // SAFETY: kill(2) on a pid we spawned; a stale pid is the worst case (ESRCH).
    unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
    }
}

async fn proxy(listener: tokio::net::TcpListener, to: String) {
    loop {
        let Ok((mut inbound, _)) = listener.accept().await else { return };
        let to = to.clone();
        tokio::spawn(async move {
            if let Ok(mut out) = tokio::net::TcpStream::connect(&to).await {
                let _ = tokio::io::copy_bidirectional(&mut inbound, &mut out).await;
            }
        });
    }
}

/// Start a Mac rental: clone, run, wait for the VM, set it up, open the two
/// loopback proxies. Returns (vnc port, ssh port) on 127.0.0.1.
pub async fn start(id: &str, ssh_key: &str, password: &str, expires: u64, now: u64) -> Result<(u16, u16)> {
    if vms().lock().map(|g| g.len()).unwrap_or(MAX_VMS) >= MAX_VMS {
        bail!("this Mac already runs {MAX_VMS} VMs (the macOS license limit)");
    }
    let script = setup_script(ssh_key, password)?;
    let name = vm_name(id);
    let _ = tart(&sv(&["delete", &name]), Duration::from_secs(60)).await;
    tart(&clone_argv(id), Duration::from_secs(1800)).await?;
    let run = tokio::process::Command::new("tart").args(run_argv(id)).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).spawn().context("tart run")?;
    let watchdog = spawn_watchdog(id, expires, now);
    let res: Result<(u16, u16, Vec<tokio::task::JoinHandle<()>>)> = async {
        let ip = tart(&sv(&["ip", "--wait", "300", &name]), Duration::from_secs(330)).await?;
        let ip: std::net::IpAddr = ip.trim().parse().context("tart ip")?;
        // The guest agent comes up with the VM; retry for a minute.
        let mut last = None;
        for _ in 0..12 {
            match tart(&["exec".into(), name.clone(), "/bin/sh".into(), "-c".into(), script.clone()], Duration::from_secs(120)).await {
                Ok(_) => {
                    last = None;
                    break;
                }
                Err(e) => {
                    last = Some(e);
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }
        }
        if let Some(e) = last {
            return Err(e.context("set up the VM through the guest agent"));
        }
        let vnc_l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let ssh_l = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let (vp, sp) = (vnc_l.local_addr()?.port(), ssh_l.local_addr()?.port());
        let h1 = tokio::spawn(proxy(vnc_l, std::net::SocketAddr::new(ip, VNC_PORT).to_string()));
        let h2 = tokio::spawn(proxy(ssh_l, std::net::SocketAddr::new(ip, SSH_PORT).to_string()));
        Ok((vp, sp, vec![h1, h2]))
    }
    .await;
    match res {
        Ok((vp, sp, proxies)) => {
            if let Ok(mut g) = vms().lock() {
                g.insert(id.to_string(), Vm { run, watchdog, proxies, ssh_port: sp });
            }
            Ok((vp, sp))
        }
        Err(e) => {
            if let Some(pid) = watchdog {
                kill_pid(pid);
            }
            drop(run);
            let _ = tart(&sv(&["stop", "--timeout", "10", &name]), Duration::from_secs(60)).await;
            let _ = tart(&sv(&["delete", &name]), Duration::from_secs(120)).await;
            Err(e)
        }
    }
}

/// Move the hard stop to `expires` (an extension).
pub fn extend(id: &str, expires: u64, now: u64) {
    if let Ok(mut g) = vms().lock()
        && let Some(v) = g.get_mut(id)
    {
        if let Some(pid) = v.watchdog.take() {
            kill_pid(pid);
        }
        v.watchdog = spawn_watchdog(id, expires, now);
    }
}

/// Stop and delete the VM; nothing of it is kept.
pub async fn stop(id: &str) {
    let vm = vms().lock().ok().and_then(|mut g| g.remove(id));
    if let Some(mut v) = vm {
        for p in v.proxies.drain(..) {
            p.abort();
        }
        if let Some(pid) = v.watchdog.take() {
            kill_pid(pid);
        }
        let _ = v.run.start_kill();
    }
    let name = vm_name(id);
    let _ = tart(&sv(&["stop", "--timeout", "30", &name]), Duration::from_secs(90)).await;
    let _ = tart(&sv(&["delete", &name]), Duration::from_secs(120)).await;
}

/// Is the VM still up (its `tart run` alive)?
pub fn running(id: &str) -> bool {
    vms().lock().ok().and_then(|mut g| g.get_mut(id).map(|v| matches!(v.run.try_wait(), Ok(None)))).unwrap_or(false)
}

/// `c0rent-*` names in `tart list --format json` output.
pub fn rental_vms(list_json: &str) -> Vec<String> {
    serde_json::from_str::<Vec<serde_json::Value>>(list_json)
        .unwrap_or_default()
        .iter()
        .filter_map(|v| v["Name"].as_str().or(v["name"].as_str()))
        .filter(|n| n.starts_with(VM_PREFIX))
        .map(str::to_string)
        .collect()
}

/// Delete rental VMs this node does not track (a crash, a reboot).
pub async fn sweep(tracked: &[String]) {
    let Ok(out) = tart(&sv(&["list", "--source", "local", "--format", "json"]), Duration::from_secs(30)).await else { return };
    let keep: Vec<String> = tracked.iter().map(|id| vm_name(id)).collect();
    for n in rental_vms(&out).into_iter().filter(|n| !keep.contains(n)) {
        tracing::warn!(vm = n, "rent-a-mac: deleting an untracked rental VM");
        let _ = tart(&sv(&["stop", "--timeout", "10", &n]), Duration::from_secs(60)).await;
        let _ = tart(&sv(&["delete", &n]), Duration::from_secs(120)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";

    #[test]
    fn only_apple_silicon_macs_host() {
        assert!(platform_ok("macos", "aarch64").is_ok());
        assert!(platform_ok("macos", "x86_64").unwrap_err().contains("Apple-silicon"));
        assert!(platform_ok("linux", "aarch64").unwrap_err().contains("macOS only"));
    }

    #[test]
    fn vm_is_pinned_headless_and_on_softnet() {
        assert!(BASE_IMAGE.contains("@sha256:"));
        assert_eq!(clone_argv("rent_abc12345"), vec!["clone".to_string(), BASE_IMAGE.into(), "c0rent-rent_abc12345".into()]);
        let r = run_argv("rent_abc12345");
        assert!(r.contains(&"--net-softnet".to_string()) && r.contains(&"--no-graphics".to_string()));
        assert_eq!(watchdog_script("rent_abc12345", 86_400), "sleep 86400; tart stop --timeout 30 c0rent-rent_abc12345 >/dev/null 2>&1; tart delete c0rent-rent_abc12345 >/dev/null 2>&1");
        assert_eq!(ssh_tunnel_id("rent_abc12345"), "rent_abc12345-ssh");
        assert!(crate::rent::valid_id(&ssh_tunnel_id("rent_abc12345")), "the ssh tunnel id passes the desktop transport's id check");
    }

    #[test]
    fn setup_installs_the_key_and_passwords_and_rejects_bad_input() {
        let s = setup_script(KEY, "Correct-Horse-9x").unwrap();
        assert!(s.contains("'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'"), "comment dropped");
        assert!(!s.contains("me@laptop"));
        assert!(s.contains("dscl . -passwd /Users/admin 'Correct-Horse-9x'"));
        assert!(s.contains("-vncpw 'Correct-'"), "VNC uses the first 8 characters");
        assert!(s.contains("PasswordAuthentication|KbdInteractiveAuthentication"));
        assert!(setup_script(KEY, "has'quote-123").is_err());
        assert!(setup_script("ssh-ed25519 AAAA'; rm -rf ~ #", "Correct-Horse-9x").is_err());
    }

    #[test]
    fn sweep_finds_only_rental_vms() {
        let j = r#"[{"Name":"c0rent-rent_a1b2c3d4","State":"running"},{"Name":"my-dev-vm"},{"name":"c0rent-rent_zzzzzzzz"}]"#;
        assert_eq!(rental_vms(j), vec!["c0rent-rent_a1b2c3d4".to_string(), "c0rent-rent_zzzzzzzz".into()]);
        assert!(rental_vms("not json").is_empty());
    }
}
