//! `c0mpute scallion openvpn`: the EXPERIMENTAL Scallion OpenVPN entry
//! gateway. Off by default; Linux only.
//!
//! What it is: a way for a stock OpenVPN client (OpenVPN Connect on a phone
//! or laptop) to send its TCP traffic through Scallion three-hop circuits.
//! What it is not: a VPN product, a production service, or an anonymity
//! tool. The gateway sees every client's IP address and every destination,
//! and nothing here has had an independent security review.
//!
//! How it works:
//!
//! 1. The operator opts in (`c0mpute scallion openvpn on`, `[scallion]
//!    openvpn_gateway = true` or `C0MPUTE_SCALLION_OPENVPN=1`) and runs
//!    `c0mpute scallion openvpn serve` in the foreground.
//! 2. `serve` supervises a stock `openvpn` binary it finds on the box (it
//!    never installs one). That server runs inside a NEW network namespace
//!    (a rootless user + network namespace, or a plain network namespace
//!    when run as root). The namespace has a loopback and two TUN devices:
//!    OpenVPN's own, and `scshim0`, whose file descriptor is passed back to
//!    `serve`. It has no other interface, so nothing in it can reach the
//!    host's network or the host's DNS resolver.
//! 3. The kernel in the namespace forwards client packets to `scshim0`;
//!    `serve` reads them into a userspace TCP/IP stack (`ipstack`) and hands
//!    each flow to `c0mpute_net::scallion_openvpn::GatewayShim`: TCP goes to
//!    the Scallion SOCKS5 client (three-hop circuits, names resolved at the
//!    exit, no direct fallback), DNS is answered with synthetic addresses,
//!    other UDP and IPv6 are dropped.
//! 4. The public OpenVPN port is a small relay in `serve` (host namespace)
//!    that passes packets to the server through sockets the namespace helper
//!    opens inside the namespace.
//!
//! Client authentication is a per-device certificate from the gateway's own
//! CA (`c0mpute scallion openvpn profile`); the server runs no scripts and
//! checks no passwords. Spec: docs/protocol/scallion-openvpn-gateway.md.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail, ensure};
use c0mpute_net::scallion_clients::{
    OpenVpnClientCertificate, OpenVpnGatewayProfile, OpenVpnTransport,
    create_openvpn_gateway_profile,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub use c0mpute_net::scallion_openvpn::GATEWAY_NOTE;

/// `1`/`true`/`yes`/`on` turns the gateway opt-in on; `0`/`false`/`no`/`off`
/// forces it off. Any other value leaves it off.
pub const GATEWAY_ENV: &str = "C0MPUTE_SCALLION_OPENVPN";
/// argv[1] that turns this binary into the namespace helper (intercepted at
/// the very top of `main`, before self-update or anything else runs).
pub const HELPER_ARG: &str = "__scallion-openvpn-netns-helper";
/// Default public port.
pub const DEFAULT_PORT: u16 = 1194;
/// The port `openvpn` listens on inside its namespace.
pub const INNER_PORT: u16 = 1194;
/// The TUN device in the namespace that the gateway's userspace stack reads.
pub const SHIM_IF: &str = "scshim0";
/// Most devices one gateway serves at once (OpenVPN `max-clients`).
pub const DEFAULT_MAX_CLIENTS: u16 = 8;

const STATUS_FILE: &str = "status.json";
const STOP_FILE: &str = "stop";
const STALE_MS: u64 = 5_000;

/// UDP (the OpenVPN default) or TCP (for networks that block UDP).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GatewayProto {
    #[default]
    Udp,
    Tcp,
}

impl GatewayProto {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Udp => "udp",
            Self::Tcp => "tcp",
        }
    }

    pub fn transport(self) -> OpenVpnTransport {
        match self {
            Self::Udp => OpenVpnTransport::Udp,
            Self::Tcp => OpenVpnTransport::Tcp,
        }
    }
}

/// The gateway's directory: PKI, server config, status, its SOCKS5 client.
pub fn gateway_dir() -> PathBuf {
    crate::config::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("scallion-openvpn")
}

pub fn pki_dir(gateway: &Path) -> PathBuf {
    gateway.join("pki")
}

/// The gateway's own SOCKS5 client directory (separate from
/// `c0mpute scallion start`'s, so both can run).
pub fn client_dir(gateway: &Path) -> PathBuf {
    gateway.join("client")
}

fn unix_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Opt-in
// ---------------------------------------------------------------------------

/// Whether the operator opted in, and where that came from. `Err` says why
/// the gateway stays off.
pub fn opt_in(
    cfg_on: bool,
    env: Option<&str>,
    private: bool,
) -> std::result::Result<&'static str, String> {
    if private {
        return Err("private mode: a private node runs no public gateway".into());
    }
    let norm = env.map(|v| v.trim().to_ascii_lowercase());
    match norm.as_deref() {
        Some("1" | "true" | "yes" | "on") => Ok(GATEWAY_ENV),
        Some("0" | "false" | "no" | "off") => Err(format!("{GATEWAY_ENV} turns it off")),
        Some(other) => Err(format!(
            "{GATEWAY_ENV}={other} is not 1/true/yes/on or 0/false/no/off: the gateway stays off"
        )),
        None if cfg_on => Ok("[scallion] openvpn_gateway"),
        None => Err("off (the default); opt in with `c0mpute scallion openvpn on`".into()),
    }
}

pub fn env_value() -> Option<String> {
    std::env::var(GATEWAY_ENV)
        .ok()
        .filter(|v| !v.trim().is_empty())
}

// ---------------------------------------------------------------------------
// PKI: the gateway's own CA, its server certificate, per-device certificates
// ---------------------------------------------------------------------------

/// The gateway's CA and server identity. Private keys stay in files (mode
/// 0600) and are never printed.
#[derive(Clone, Debug)]
pub struct Pki {
    pub dir: PathBuf,
    pub ca_cert_pem: String,
    pub server_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PkiMeta {
    ca_common_name: String,
    server_name: String,
    created_ms: u64,
}

/// One issued device certificate, as recorded (no key material).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct IssuedDevice {
    pub name: String,
    pub common_name: String,
    pub serial: String,
    pub not_after_unix: i64,
    pub issued_ms: u64,
}

const CA_KEY: &str = "ca.key";
const CA_CERT: &str = "ca.crt";
const SERVER_KEY: &str = "server.key";
const SERVER_CERT: &str = "server.crt";
const META: &str = "gateway.json";
const ISSUED: &str = "issued.json";

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(&tmp)
        .with_context(|| format!("create {}", tmp.display()))?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, path).with_context(|| format!("write {}", path.display()))?;
    Ok(())
}

fn private_dir(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn random_hex(bytes: usize) -> String {
    use rand::RngCore;
    let mut b = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut b);
    hex::encode(b)
}

fn ca_params(common_name: &str) -> Result<rcgen::CertificateParams> {
    use rcgen::{
        BasicConstraints, CertificateParams, DistinguishedName, DnType, IsCa, KeyUsagePurpose,
    };
    let mut p = CertificateParams::new(Vec::<String>::new())?;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, common_name);
    p.distinguished_name = dn;
    p.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    p.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    let now = time::OffsetDateTime::now_utc();
    p.not_before = now - time::Duration::days(1);
    p.not_after = now + time::Duration::days(3650);
    Ok(p)
}

fn serial() -> rcgen::SerialNumber {
    use rand::RngCore;
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    b[0] &= 0x7f;
    rcgen::SerialNumber::from_slice(&b)
}

fn leaf_params(common_name: &str, days: i64, server: bool) -> Result<rcgen::CertificateParams> {
    use rcgen::{
        CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa,
        KeyUsagePurpose,
    };
    let sans = if server {
        vec![common_name.to_string()]
    } else {
        Vec::new()
    };
    let mut p = CertificateParams::new(sans)?;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, common_name);
    p.distinguished_name = dn;
    p.is_ca = IsCa::ExplicitNoCa;
    // digitalSignature + keyAgreement (0x88): what OpenVPN's
    // `remote-cert-tls` accepts for EC keys in both OpenVPN 2 and 3.
    p.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::KeyAgreement,
    ];
    p.extended_key_usages = vec![if server {
        ExtendedKeyUsagePurpose::ServerAuth
    } else {
        ExtendedKeyUsagePurpose::ClientAuth
    }];
    p.use_authority_key_identifier_extension = true;
    p.serial_number = Some(serial());
    let now = time::OffsetDateTime::now_utc();
    p.not_before = now - time::Duration::hours(1);
    p.not_after = now + time::Duration::days(days);
    Ok(p)
}

/// Load the gateway's PKI, creating the CA and server certificate the first
/// time. Never prints key material.
pub fn load_or_create_pki(dir: &Path) -> Result<Pki> {
    private_dir(dir)?;
    if dir.join(META).exists() {
        return load_pki(dir);
    }
    let id = random_hex(4);
    let ca_cn = format!("c0mpute Scallion OpenVPN gateway CA {id}");
    let server_name = format!("scallion-gw-{id}");
    let ca_key = rcgen::KeyPair::generate().context("generate the CA key")?;
    let ca_cert = ca_params(&ca_cn)?.self_signed(&ca_key)?;
    let server_key = rcgen::KeyPair::generate().context("generate the server key")?;
    let server_cert =
        leaf_params(&server_name, 825, true)?.signed_by(&server_key, &ca_cert, &ca_key)?;
    write_private(&dir.join(CA_KEY), ca_key.serialize_pem().as_bytes())?;
    write_private(&dir.join(CA_CERT), ca_cert.pem().as_bytes())?;
    write_private(&dir.join(SERVER_KEY), server_key.serialize_pem().as_bytes())?;
    write_private(&dir.join(SERVER_CERT), server_cert.pem().as_bytes())?;
    let meta = PkiMeta {
        ca_common_name: ca_cn,
        server_name,
        created_ms: unix_now_ms(),
    };
    write_private(&dir.join(META), &serde_json::to_vec_pretty(&meta)?)?;
    load_pki(dir)
}

pub fn load_pki(dir: &Path) -> Result<Pki> {
    let meta: PkiMeta = serde_json::from_slice(
        &std::fs::read(dir.join(META))
            .with_context(|| format!("read {}", dir.join(META).display()))?,
    )?;
    let ca_cert_pem = std::fs::read_to_string(dir.join(CA_CERT))?;
    Ok(Pki {
        dir: dir.to_path_buf(),
        ca_cert_pem,
        server_name: meta.server_name,
    })
}

pub fn ca_path(pki: &Pki) -> PathBuf {
    pki.dir.join(CA_CERT)
}
pub fn server_cert_path(pki: &Pki) -> PathBuf {
    pki.dir.join(SERVER_CERT)
}
pub fn server_key_path(pki: &Pki) -> PathBuf {
    pki.dir.join(SERVER_KEY)
}

/// A device name: lowercase letters, digits and dashes, 1 to 32.
pub fn check_device_name(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name.len() <= 32
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && !name.starts_with('-'),
        "device name must be 1 to 32 lowercase letters, digits or dashes"
    );
    Ok(())
}

/// Issue a certificate for one device, valid `days`. The private key goes
/// only into the returned value (and from there into the profile file); the
/// gateway records the name, serial and expiry, nothing secret.
pub fn issue_device(
    pki: &Pki,
    name: &str,
    days: u32,
) -> Result<(OpenVpnClientCertificate, IssuedDevice)> {
    check_device_name(name)?;
    ensure!((1..=397).contains(&days), "--days must be 1..=397");
    let meta: PkiMeta = serde_json::from_slice(&std::fs::read(pki.dir.join(META))?)?;
    let ca_key = rcgen::KeyPair::from_pem(&std::fs::read_to_string(pki.dir.join(CA_KEY))?)
        .context("read the gateway CA key")?;
    // The same subject and key as the stored CA certificate, so what this
    // signs chains to it (issuer name and key identifier match).
    let issuer = ca_params(&meta.ca_common_name)?.self_signed(&ca_key)?;
    let common_name = format!("scallion-device-{name}");
    let key = rcgen::KeyPair::generate()?;
    let params = leaf_params(&common_name, days as i64, false)?;
    let not_after = params.not_after.unix_timestamp();
    let serial = params
        .serial_number
        .as_ref()
        .map(|s| hex::encode(s.as_ref()))
        .unwrap_or_default();
    let cert = params.signed_by(&key, &issuer, &ca_key)?;
    let record = IssuedDevice {
        name: name.to_string(),
        common_name,
        serial,
        not_after_unix: not_after,
        issued_ms: unix_now_ms(),
    };
    let mut issued = issued_devices(pki);
    issued.push(record.clone());
    write_private(&pki.dir.join(ISSUED), &serde_json::to_vec_pretty(&issued)?)?;
    Ok((
        OpenVpnClientCertificate {
            certificate_pem: cert.pem(),
            private_key_pem: key.serialize_pem(),
        },
        record,
    ))
}

pub fn issued_devices(pki: &Pki) -> Vec<IssuedDevice> {
    std::fs::read(pki.dir.join(ISSUED))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Delete the CA and server key: every profile issued so far stops working
/// (they chain to a CA that no longer exists). The next `serve` or
/// `profile` makes a new one.
pub fn reset_pki(dir: &Path) -> Result<()> {
    if dir.exists() {
        std::fs::remove_dir_all(dir).with_context(|| format!("remove {}", dir.display()))?;
    }
    Ok(())
}

/// The profile text for one device. `host`/`port`/`proto` are what the
/// device dials (the operator's public name or address for this gateway).
pub fn device_profile(
    pki: &Pki,
    host: &str,
    port: u16,
    proto: GatewayProto,
    device: &OpenVpnClientCertificate,
) -> Result<String> {
    create_openvpn_gateway_profile(
        &OpenVpnGatewayProfile {
            host: host.to_string(),
            port,
            transport: proto.transport(),
            expected_server_name: pki.server_name.clone(),
            ca_certificate_pem: pki.ca_cert_pem.clone(),
        },
        device,
    )
}

/// Write a profile file (mode 0600). Refuses to overwrite unless `force`.
pub fn write_profile(path: &Path, text: &str, force: bool) -> Result<()> {
    if path.exists() && !force {
        bail!("{} exists; pass --force to overwrite it", path.display());
    }
    write_private(path, text.as_bytes())
}

// ---------------------------------------------------------------------------
// Status and stop (files in the gateway directory; no network surface)
// ---------------------------------------------------------------------------

pub fn read_status(dir: &Path) -> Option<Value> {
    let raw = std::fs::read(dir.join(STATUS_FILE)).ok()?;
    let status: Value = serde_json::from_slice(&raw).ok()?;
    let updated = status.get("updated_ms")?.as_u64()?;
    (unix_now_ms().saturating_sub(updated) <= STALE_MS).then_some(status)
}

pub fn request_stop(dir: &Path) -> Result<bool> {
    if read_status(dir).is_none() {
        return Ok(false);
    }
    std::fs::write(dir.join(STOP_FILE), b"stop\n")?;
    Ok(true)
}

// ---------------------------------------------------------------------------
// Prerequisites
// ---------------------------------------------------------------------------

/// An `openvpn` binary and its version.
#[derive(Clone, Debug, Serialize)]
pub struct OpenVpnBinary {
    pub path: PathBuf,
    pub version: String,
    pub major: u32,
    pub minor: u32,
}

/// Parse `openvpn --version`'s first line ("OpenVPN 2.6.12 x86_64-...").
pub fn parse_openvpn_version(out: &str) -> Option<(String, u32, u32)> {
    let line = out.lines().find(|l| l.starts_with("OpenVPN "))?;
    let version = line.split_whitespace().nth(1)?.to_string();
    let mut parts = version.split(|c: char| !c.is_ascii_digit());
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    Some((version, major, minor))
}

pub const NO_OPENVPN: &str = "no `openvpn` binary found (looked in PATH, /usr/sbin, /sbin and /usr/local/sbin). The gateway supervises a stock OpenVPN 2.5 or newer server and never installs one: install it yourself on a box you control (for example `apt install openvpn`), or pass --openvpn /path/to/openvpn.";

/// Find `openvpn` (2.5 or newer: `block-ipv6`, `data-ciphers`).
pub fn find_openvpn(explicit: Option<&Path>) -> Result<OpenVpnBinary> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = explicit {
        candidates.push(p.to_path_buf());
    } else {
        if let Some(path) = std::env::var_os("PATH") {
            candidates.extend(std::env::split_paths(&path).map(|d| d.join("openvpn")));
        }
        for d in ["/usr/sbin", "/sbin", "/usr/local/sbin"] {
            candidates.push(Path::new(d).join("openvpn"));
        }
    }
    let Some(path) = candidates.into_iter().find(|p| p.is_file()) else {
        bail!("{NO_OPENVPN}");
    };
    // `openvpn --version` exits non-zero on older releases; read stdout anyway.
    let out = std::process::Command::new(&path)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .output()
        .with_context(|| format!("run {} --version", path.display()))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let Some((version, major, minor)) = parse_openvpn_version(&text) else {
        bail!(
            "{} --version did not print an OpenVPN version",
            path.display()
        );
    };
    ensure!(
        (major, minor) >= (2, 5),
        "{} is OpenVPN {version}; the gateway needs 2.5 or newer",
        path.display()
    );
    Ok(OpenVpnBinary {
        path,
        version,
        major,
        minor,
    })
}

/// Why namespaces may be unavailable, as hints for the operator.
pub fn namespace_hints() -> Vec<String> {
    let mut hints = Vec::new();
    let read = |p: &str| {
        std::fs::read_to_string(p)
            .ok()
            .map(|s| s.trim().to_string())
    };
    if read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns").as_deref() == Some("1") {
        hints.push("kernel.apparmor_restrict_unprivileged_userns=1 (Ubuntu 23.10 and newer): AppArmor blocks unprivileged user namespaces. Allow them for this binary only with an AppArmor profile (`profile c0mpute /path/to/c0mpute flags=(unconfined) { userns, }` in /etc/apparmor.d/), or run the gateway as root, which uses a plain network namespace.".to_string());
    }
    if read("/proc/sys/kernel/unprivileged_userns_clone").as_deref() == Some("0") {
        hints.push(
            "kernel.unprivileged_userns_clone=0: unprivileged user namespaces are disabled."
                .to_string(),
        );
    }
    if read("/proc/sys/user/max_user_namespaces").as_deref() == Some("0") {
        hints.push("user.max_user_namespaces=0: user namespaces are disabled.".to_string());
    }
    if !Path::new("/dev/net/tun").exists() {
        hints.push(
            "/dev/net/tun is missing (no TUN support on this host or in this container)."
                .to_string(),
        );
    }
    hints
}

/// What `doctor --mode openvpn` and `openvpn status` show about this host.
pub fn prerequisites_json(explicit_openvpn: Option<&Path>, cfg_on: bool) -> Value {
    let opt = opt_in(cfg_on, env_value().as_deref(), false);
    let bin = find_openvpn(explicit_openvpn);
    let ns = probe_namespace();
    json!({
        "available": true,
        "experimental": true,
        "production_ready": false,
        "platform_supported": cfg!(target_os = "linux"),
        "opted_in": opt.is_ok(),
        "opt_in": match &opt { Ok(src) => format!("on (from {src})"), Err(why) => why.clone() },
        "openvpn": match &bin { Ok(b) => json!({"found": true, "path": b.path, "version": b.version}), Err(e) => json!({"found": false, "error": format!("{e:#}")}) },
        "namespace": match &ns { Ok(mode) => json!({"ok": true, "mode": mode}), Err(e) => json!({"ok": false, "error": format!("{e:#}"), "hints": namespace_hints()}) },
        "note": GATEWAY_NOTE,
    })
}

#[cfg(target_os = "linux")]
pub use linux::{ServeOptions, helper_main, probe_namespace, serve};

#[cfg(not(target_os = "linux"))]
pub fn probe_namespace() -> Result<String> {
    bail!("the OpenVPN entry gateway runs on Linux only (it needs network namespaces and TUN)")
}

#[cfg(not(target_os = "linux"))]
pub fn helper_main(_args: &[String]) -> i32 {
    eprintln!("the Scallion OpenVPN namespace helper runs on Linux only");
    1
}

#[cfg(target_os = "linux")]
mod linux {
    //! Namespaces, TUN, fd passing and the supervisor. Linux only.

    use std::collections::HashMap;
    use std::ffi::CString;
    use std::io;
    use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
    use std::os::unix::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::pin::Pin;
    use std::process::{Child, Command, Stdio};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::task::{Context as TaskContext, Poll, ready};
    use std::time::Duration;

    use anyhow::{Context, Result, anyhow, bail, ensure};
    use c0mpute_net::scallion_openvpn::{
        GatewayShim, ServerConfigInput, ShimLimits, openvpn_server_config,
    };
    use c0mpute_net::scallion_paths::PathPolicy;
    use c0mpute_net::scallion_socks::require_loopback;
    use serde_json::json;
    use tokio::io::unix::AsyncFd;
    use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
    use tokio::net::{TcpListener, UdpSocket};
    use tokio::sync::{Mutex, mpsc};
    use tracing::{info, warn};

    use super::*;

    const TAG_TUN: u8 = b'N';
    const TAG_UDP: u8 = b'U';
    const TAG_TCP: u8 = b'T';
    const TAG_FD: u8 = b'F';
    const TAG_ERR: u8 = b'E';

    // -- small libc helpers ------------------------------------------------

    fn cvt(r: libc::c_int) -> io::Result<libc::c_int> {
        if r < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(r)
        }
    }

    fn ifreq_named(name: &str) -> io::Result<libc::ifreq> {
        let mut ifr: libc::ifreq = unsafe { std::mem::zeroed() };
        let bytes = name.as_bytes();
        if bytes.len() >= ifr.ifr_name.len() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "interface name too long",
            ));
        }
        for (i, b) in bytes.iter().enumerate() {
            ifr.ifr_name[i] = *b as libc::c_char;
        }
        Ok(ifr)
    }

    fn set_up(name: &str) -> io::Result<()> {
        let ctl = unsafe {
            OwnedFd::from_raw_fd(cvt(libc::socket(
                libc::AF_INET,
                libc::SOCK_DGRAM | libc::SOCK_CLOEXEC,
                0,
            ))?)
        };
        let mut ifr = ifreq_named(name)?;
        cvt(unsafe { libc::ioctl(ctl.as_raw_fd(), libc::SIOCGIFFLAGS as libc::Ioctl, &mut ifr) })?;
        unsafe {
            ifr.ifr_ifru.ifru_flags |= (libc::IFF_UP | libc::IFF_RUNNING) as libc::c_short;
        }
        cvt(unsafe { libc::ioctl(ctl.as_raw_fd(), libc::SIOCSIFFLAGS as libc::Ioctl, &ifr) })?;
        Ok(())
    }

    fn create_tun(name: &str) -> io::Result<OwnedFd> {
        let path = CString::new("/dev/net/tun").expect("static path");
        let fd = unsafe {
            OwnedFd::from_raw_fd(cvt(libc::open(
                path.as_ptr(),
                libc::O_RDWR | libc::O_CLOEXEC,
            ))?)
        };
        let mut ifr = ifreq_named(name)?;
        ifr.ifr_ifru.ifru_flags = (libc::IFF_TUN | libc::IFF_NO_PI) as libc::c_short;
        cvt(unsafe { libc::ioctl(fd.as_raw_fd(), libc::TUNSETIFF as libc::Ioctl, &ifr) })?;
        Ok(fd)
    }

    /// `ip route add default dev <ifindex>` over rtnetlink.
    fn add_default_route(ifindex: u32) -> io::Result<()> {
        let fd = unsafe {
            OwnedFd::from_raw_fd(cvt(libc::socket(
                libc::AF_NETLINK,
                libc::SOCK_RAW | libc::SOCK_CLOEXEC,
                libc::NETLINK_ROUTE,
            ))?)
        };
        let mut msg = Vec::with_capacity(36);
        msg.extend_from_slice(&36u32.to_ne_bytes()); // nlmsg_len
        msg.extend_from_slice(&(libc::RTM_NEWROUTE as u16).to_ne_bytes());
        let flags =
            (libc::NLM_F_REQUEST | libc::NLM_F_ACK | libc::NLM_F_CREATE | libc::NLM_F_EXCL) as u16;
        msg.extend_from_slice(&flags.to_ne_bytes());
        msg.extend_from_slice(&1u32.to_ne_bytes()); // seq
        msg.extend_from_slice(&0u32.to_ne_bytes()); // pid
        // struct rtmsg
        msg.extend_from_slice(&[
            libc::AF_INET as u8,
            0, // dst_len: default route
            0, // src_len
            0, // tos
            libc::RT_TABLE_MAIN,
            libc::RTPROT_BOOT,
            libc::RT_SCOPE_LINK,
            libc::RTN_UNICAST,
        ]);
        msg.extend_from_slice(&0u32.to_ne_bytes()); // rtm_flags
        // rtattr RTA_OIF
        msg.extend_from_slice(&8u16.to_ne_bytes());
        msg.extend_from_slice(&(libc::RTA_OIF as u16).to_ne_bytes());
        msg.extend_from_slice(&ifindex.to_ne_bytes());
        let mut addr: libc::sockaddr_nl = unsafe { std::mem::zeroed() };
        addr.nl_family = libc::AF_NETLINK as libc::sa_family_t;
        let sent = unsafe {
            libc::sendto(
                fd.as_raw_fd(),
                msg.as_ptr() as *const libc::c_void,
                msg.len(),
                0,
                &addr as *const libc::sockaddr_nl as *const libc::sockaddr,
                std::mem::size_of::<libc::sockaddr_nl>() as libc::socklen_t,
            )
        };
        if sent < 0 {
            return Err(io::Error::last_os_error());
        }
        let mut buf = [0u8; 256];
        let n = unsafe {
            libc::recv(
                fd.as_raw_fd(),
                buf.as_mut_ptr() as *mut libc::c_void,
                buf.len(),
                0,
            )
        };
        if n < 20 {
            return Err(io::Error::new(io::ErrorKind::Other, "short netlink reply"));
        }
        let kind = u16::from_ne_bytes([buf[4], buf[5]]);
        if kind as libc::c_int == libc::NLMSG_ERROR {
            let err = i32::from_ne_bytes([buf[16], buf[17], buf[18], buf[19]]);
            if err != 0 {
                return Err(io::Error::from_raw_os_error(-err));
            }
        }
        Ok(())
    }

    fn write_sysctl(path: &str, value: &str) -> io::Result<()> {
        std::fs::write(path, value)
    }

    /// Inside the new namespace: loopback up, forwarding on, the shim TUN up
    /// with the default route through it. Returns the shim TUN fd.
    fn set_up_namespace() -> Result<OwnedFd> {
        set_up("lo").context("bring loopback up in the namespace")?;
        write_sysctl("/proc/sys/net/ipv4/ip_forward", "1")
            .context("enable forwarding in the namespace")?;
        let _ = write_sysctl("/proc/sys/net/ipv4/conf/all/rp_filter", "0");
        let _ = write_sysctl("/proc/sys/net/ipv4/conf/default/rp_filter", "0");
        // IPv6 is never forwarded here: the server answers it with block-ipv6.
        let _ = write_sysctl("/proc/sys/net/ipv6/conf/all/forwarding", "0");
        let tun = create_tun(SHIM_IF).context("create the shim TUN device (needs /dev/net/tun)")?;
        set_up(SHIM_IF).context("bring the shim TUN up")?;
        let name = CString::new(SHIM_IF).expect("static name");
        let index = unsafe { libc::if_nametoindex(name.as_ptr()) };
        ensure!(index != 0, "no index for {SHIM_IF}");
        add_default_route(index).context("route the namespace's traffic to the shim")?;
        let _ = write_sysctl(&format!("/proc/sys/net/ipv4/conf/{SHIM_IF}/rp_filter"), "0");
        Ok(tun)
    }

    // -- fd passing over a SOCK_SEQPACKET pair ------------------------------

    #[repr(C, align(8))]
    struct CmsgBuf([u8; 64]);

    fn send_msg(sock: RawFd, tag: u8, fd: Option<RawFd>) -> io::Result<()> {
        let mut data = [tag];
        let mut iov = libc::iovec {
            iov_base: data.as_mut_ptr() as *mut libc::c_void,
            iov_len: 1,
        };
        let mut cbuf = CmsgBuf([0; 64]);
        let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1;
        if let Some(fd) = fd {
            unsafe {
                let space = libc::CMSG_SPACE(std::mem::size_of::<RawFd>() as u32) as usize;
                msg.msg_control = cbuf.0.as_mut_ptr() as *mut libc::c_void;
                msg.msg_controllen = space as _;
                let cmsg = libc::CMSG_FIRSTHDR(&msg);
                (*cmsg).cmsg_level = libc::SOL_SOCKET;
                (*cmsg).cmsg_type = libc::SCM_RIGHTS;
                (*cmsg).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<RawFd>() as u32) as _;
                std::ptr::write_unaligned(libc::CMSG_DATA(cmsg) as *mut RawFd, fd);
            }
        }
        let n = unsafe { libc::sendmsg(sock, &msg, libc::MSG_NOSIGNAL) };
        if n < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    /// `Ok(None)`: the other end closed.
    fn recv_msg(sock: RawFd) -> io::Result<Option<(u8, Option<OwnedFd>)>> {
        let mut data = [0u8; 1];
        let mut iov = libc::iovec {
            iov_base: data.as_mut_ptr() as *mut libc::c_void,
            iov_len: 1,
        };
        let mut cbuf = CmsgBuf([0; 64]);
        let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1;
        msg.msg_control = cbuf.0.as_mut_ptr() as *mut libc::c_void;
        msg.msg_controllen = cbuf.0.len() as _;
        let n = unsafe { libc::recvmsg(sock, &mut msg, libc::MSG_CMSG_CLOEXEC) };
        if n < 0 {
            return Err(io::Error::last_os_error());
        }
        if n == 0 {
            return Ok(None);
        }
        let mut fd = None;
        unsafe {
            let mut cmsg = libc::CMSG_FIRSTHDR(&msg);
            while !cmsg.is_null() {
                if (*cmsg).cmsg_level == libc::SOL_SOCKET && (*cmsg).cmsg_type == libc::SCM_RIGHTS {
                    let raw = std::ptr::read_unaligned(libc::CMSG_DATA(cmsg) as *const RawFd);
                    fd = Some(OwnedFd::from_raw_fd(raw));
                }
                cmsg = libc::CMSG_NXTHDR(&msg, cmsg);
            }
        }
        Ok(Some((data[0], fd)))
    }

    fn seqpacket_pair() -> io::Result<(OwnedFd, OwnedFd)> {
        let mut fds = [0 as libc::c_int; 2];
        cvt(unsafe {
            libc::socketpair(
                libc::AF_UNIX,
                libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC,
                0,
                fds.as_mut_ptr(),
            )
        })?;
        Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
    }

    fn set_recv_timeout(fd: RawFd, d: Duration) -> io::Result<()> {
        let tv = libc::timeval {
            tv_sec: d.as_secs() as libc::time_t,
            tv_usec: d.subsec_micros() as libc::suseconds_t,
        };
        cvt(unsafe {
            libc::setsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_RCVTIMEO,
                &tv as *const libc::timeval as *const libc::c_void,
                std::mem::size_of::<libc::timeval>() as libc::socklen_t,
            )
        })?;
        Ok(())
    }

    // -- entering the namespace ----------------------------------------------

    /// Make `cmd` start in a new network namespace: a rootless user + network
    /// namespace (mapping only our own uid and gid to root inside), or a
    /// plain network namespace when we are root. `keep` (the helper's end of
    /// the control socket) is inherited under its own number.
    fn enter_namespace(cmd: &mut Command, keep: Option<RawFd>) {
        let uid = unsafe { libc::geteuid() };
        let gid = unsafe { libc::getegid() };
        let rootless = uid != 0;
        // Everything allocated before fork: pre_exec runs in the child.
        let uid_map = CString::new(format!("0 {uid} 1")).expect("map");
        let gid_map = CString::new(format!("0 {gid} 1")).expect("map");
        let deny = CString::new("deny").expect("deny");
        let p_setgroups = CString::new("/proc/self/setgroups").expect("path");
        let p_uid = CString::new("/proc/self/uid_map").expect("path");
        let p_gid = CString::new("/proc/self/gid_map").expect("path");
        unsafe {
            cmd.pre_exec(move || {
                fn write_file(path: &CString, value: &CString) -> io::Result<()> {
                    let fd = unsafe { libc::open(path.as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC) };
                    if fd < 0 {
                        return Err(io::Error::last_os_error());
                    }
                    let bytes = value.as_bytes();
                    let n = unsafe {
                        libc::write(fd, bytes.as_ptr() as *const libc::c_void, bytes.len())
                    };
                    let err = io::Error::last_os_error();
                    unsafe { libc::close(fd) };
                    if n < 0 { Err(err) } else { Ok(()) }
                }
                if let Some(fd) = keep {
                    let flags = cvt(libc::fcntl(fd, libc::F_GETFD))?;
                    cvt(libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC))?;
                }
                cvt(libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0))?;
                let flags = if rootless {
                    libc::CLONE_NEWUSER | libc::CLONE_NEWNET
                } else {
                    libc::CLONE_NEWNET
                };
                cvt(libc::unshare(flags))?;
                if rootless {
                    write_file(&p_setgroups, &deny)?;
                    write_file(&p_uid, &uid_map)?;
                    write_file(&p_gid, &gid_map)?;
                }
                Ok(())
            });
        }
    }

    fn namespace_mode() -> &'static str {
        if unsafe { libc::geteuid() } == 0 {
            "network namespace (running as root)"
        } else {
            "rootless user + network namespace"
        }
    }

    fn namespace_error(e: &io::Error) -> anyhow::Error {
        let hints = namespace_hints();
        if hints.is_empty() {
            anyhow!("could not create the gateway's network namespace: {e}")
        } else {
            anyhow!(
                "could not create the gateway's network namespace: {e}\n  - {}",
                hints.join("\n  - ")
            )
        }
    }

    /// Check that this host lets the gateway build its namespace (and a TUN
    /// device in it), without starting anything.
    pub fn probe_namespace() -> Result<String> {
        let exe = std::env::current_exe().context("find this binary")?;
        let mut cmd = Command::new(exe);
        cmd.args([HELPER_ARG, "--probe"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        enter_namespace(&mut cmd, None);
        let out = cmd.output().map_err(|e| namespace_error(&e))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let hints = namespace_hints();
            if hints.is_empty() {
                bail!("namespace check failed: {err}");
            }
            bail!(
                "namespace check failed: {err}\n  - {}",
                hints.join("\n  - ")
            );
        }
        Ok(namespace_mode().to_string())
    }

    // -- the helper (runs inside the namespace) ------------------------------

    struct HelperArgs {
        probe: bool,
        fd: Option<RawFd>,
        config: PathBuf,
        openvpn: PathBuf,
        proto: GatewayProto,
        inner_port: u16,
    }

    fn parse_helper_args(args: &[String]) -> Result<HelperArgs> {
        let mut out = HelperArgs {
            probe: false,
            fd: None,
            config: PathBuf::new(),
            openvpn: PathBuf::new(),
            proto: GatewayProto::Udp,
            inner_port: INNER_PORT,
        };
        let mut it = args.iter();
        while let Some(a) = it.next() {
            let mut val = || {
                it.next()
                    .cloned()
                    .ok_or_else(|| anyhow!("{a} needs a value"))
            };
            match a.as_str() {
                "--probe" => out.probe = true,
                "--fd" => {
                    let fd: RawFd = val()?.parse()?;
                    ensure!(fd > 2, "bad --fd");
                    out.fd = Some(fd);
                }
                "--config" => out.config = PathBuf::from(val()?),
                "--openvpn" => out.openvpn = PathBuf::from(val()?),
                "--proto" => {
                    out.proto = match val()?.as_str() {
                        "udp" => GatewayProto::Udp,
                        "tcp" => GatewayProto::Tcp,
                        other => bail!("bad --proto {other}"),
                    }
                }
                "--inner-port" => out.inner_port = val()?.parse()?,
                other => bail!("unknown helper argument {other}"),
            }
        }
        Ok(out)
    }

    /// Entry point for `c0mpute __scallion-openvpn-netns-helper ...`, already
    /// inside the namespace. Returns the process exit code.
    pub fn helper_main(args: &[String]) -> i32 {
        match run_helper(args) {
            Ok(code) => code,
            Err(e) => {
                eprintln!("scallion openvpn namespace helper: {e:#}");
                1
            }
        }
    }

    fn connect_inner(proto: u8, port: u16) -> io::Result<OwnedFd> {
        let inner = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
        if proto == TAG_UDP {
            let s = std::net::UdpSocket::bind("127.0.0.1:0")?;
            s.connect(inner)?;
            return Ok(s.into());
        }
        let mut last = None;
        for _ in 0..20 {
            match std::net::TcpStream::connect_timeout(&inner, Duration::from_secs(2)) {
                Ok(s) => return Ok(s.into()),
                Err(e) => {
                    last = Some(e);
                    std::thread::sleep(Duration::from_millis(250));
                }
            }
        }
        Err(last.unwrap_or_else(|| io::Error::other("connect failed")))
    }

    fn run_helper(args: &[String]) -> Result<i32> {
        let args = parse_helper_args(args)?;
        let tun = set_up_namespace()?;
        if args.probe {
            return Ok(0);
        }
        let fd = args.fd.ok_or_else(|| anyhow!("--fd is required"))?;
        let sock = unsafe { OwnedFd::from_raw_fd(fd) };
        // Not inherited by openvpn.
        let flags = cvt(unsafe { libc::fcntl(fd, libc::F_GETFD) })?;
        cvt(unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) })?;
        send_msg(sock.as_raw_fd(), TAG_TUN, Some(tun.as_raw_fd()))
            .context("hand the shim TUN to the gateway")?;
        drop(tun);
        let mut openvpn = Command::new(&args.openvpn);
        openvpn
            .arg("--config")
            .arg(&args.config)
            .stdin(Stdio::null());
        unsafe {
            openvpn.pre_exec(|| {
                cvt(libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM, 0, 0, 0))?;
                Ok(())
            });
        }
        let mut child = openvpn
            .spawn()
            .with_context(|| format!("start {}", args.openvpn.display()))?;
        let pid = child.id();
        std::thread::spawn(move || {
            let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
            eprintln!("scallion openvpn: openvpn exited ({code})");
            std::process::exit(if code == 0 { 1 } else { code });
        });
        let proto_tag = match args.proto {
            GatewayProto::Udp => TAG_UDP,
            GatewayProto::Tcp => TAG_TCP,
        };
        loop {
            match recv_msg(sock.as_raw_fd()) {
                Ok(Some((tag, _))) if tag == proto_tag => match connect_inner(tag, args.inner_port)
                {
                    Ok(fd) => send_msg(sock.as_raw_fd(), TAG_FD, Some(fd.as_raw_fd()))?,
                    Err(e) => {
                        eprintln!(
                            "scallion openvpn: could not reach openvpn in the namespace: {e}"
                        );
                        send_msg(sock.as_raw_fd(), TAG_ERR, None)?;
                    }
                },
                Ok(Some(_)) => send_msg(sock.as_raw_fd(), TAG_ERR, None)?,
                Ok(None) | Err(_) => {
                    // The gateway is gone: take openvpn down with us.
                    unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
                    return Ok(0);
                }
            }
        }
    }

    // -- the supervisor (host namespace) -------------------------------------

    /// The shim TUN as an async packet device for `ipstack`: each read is
    /// one IP packet, each write one packet.
    struct TunDevice(AsyncFd<OwnedFd>);

    impl TunDevice {
        fn new(fd: OwnedFd) -> io::Result<Self> {
            let flags = cvt(unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETFL) })?;
            cvt(unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK) })?;
            Ok(Self(AsyncFd::new(fd)?))
        }
    }

    impl AsyncRead for TunDevice {
        fn poll_read(
            self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            loop {
                let mut guard = ready!(self.0.poll_read_ready(cx))?;
                let unfilled = buf.initialize_unfilled();
                let (ptr, len) = (unfilled.as_mut_ptr(), unfilled.len());
                match guard.try_io(|fd| {
                    let n = unsafe { libc::read(fd.as_raw_fd(), ptr as *mut libc::c_void, len) };
                    if n < 0 {
                        Err(io::Error::last_os_error())
                    } else {
                        Ok(n as usize)
                    }
                }) {
                    Ok(Ok(n)) => {
                        buf.advance(n);
                        return Poll::Ready(Ok(()));
                    }
                    Ok(Err(e)) => return Poll::Ready(Err(e)),
                    Err(_would_block) => continue,
                }
            }
        }
    }

    impl AsyncWrite for TunDevice {
        fn poll_write(
            self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
            data: &[u8],
        ) -> Poll<io::Result<usize>> {
            loop {
                let mut guard = ready!(self.0.poll_write_ready(cx))?;
                match guard.try_io(|fd| {
                    let n = unsafe {
                        libc::write(
                            fd.as_raw_fd(),
                            data.as_ptr() as *const libc::c_void,
                            data.len(),
                        )
                    };
                    if n < 0 {
                        Err(io::Error::last_os_error())
                    } else {
                        Ok(n as usize)
                    }
                }) {
                    Ok(r) => return Poll::Ready(r),
                    Err(_would_block) => continue,
                }
            }
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    /// Requests to the helper for sockets inside the namespace.
    struct Helper {
        sock: Mutex<OwnedFd>,
    }

    impl Helper {
        async fn connect(self: &Arc<Self>, tag: u8) -> Result<OwnedFd> {
            let guard = self.sock.lock().await;
            let raw = guard.as_raw_fd();
            let res = tokio::task::spawn_blocking(move || -> Result<OwnedFd> {
                send_msg(raw, tag, None)?;
                match recv_msg(raw)? {
                    Some((TAG_FD, Some(fd))) => Ok(fd),
                    Some(_) => bail!("the namespace helper could not reach openvpn"),
                    None => bail!("the namespace helper is gone"),
                }
            })
            .await?;
            drop(guard);
            res
        }
    }

    /// What `serve` was asked to do.
    #[derive(Clone, Debug)]
    pub struct ServeOptions {
        pub dir: PathBuf,
        pub listen: SocketAddr,
        pub proto: GatewayProto,
        pub openvpn: Option<PathBuf>,
        /// Use an already running SOCKS5 client instead of starting one.
        pub socks: Option<SocketAddr>,
        pub max_clients: u16,
        pub paths: PathPolicy,
    }

    const UDP_IDLE: Duration = Duration::from_secs(120);

    async fn udp_relay(
        public: Arc<UdpSocket>,
        helper: Arc<Helper>,
        max_sessions: usize,
        active: Arc<AtomicUsize>,
    ) -> Result<()> {
        let mut sessions: HashMap<SocketAddr, Arc<UdpSocket>> = HashMap::new();
        let (gone_tx, mut gone_rx) = mpsc::unbounded_channel::<SocketAddr>();
        let mut buf = vec![0u8; 65_535];
        loop {
            tokio::select! {
                r = public.recv_from(&mut buf) => {
                    let (n, src) = r?;
                    let inner = match sessions.get(&src) {
                        Some(s) => s.clone(),
                        None => {
                            if sessions.len() >= max_sessions {
                                continue;
                            }
                            let fd = match helper.connect(TAG_UDP).await {
                                Ok(fd) => fd,
                                Err(e) => {
                                    warn!(err = %format!("{e:#}"), "scallion openvpn: no inner socket");
                                    continue;
                                }
                            };
                            let std_sock = std::net::UdpSocket::from(fd);
                            std_sock.set_nonblocking(true)?;
                            let sock = Arc::new(UdpSocket::from_std(std_sock)?);
                            sessions.insert(src, sock.clone());
                            active.store(sessions.len(), Ordering::Relaxed);
                            let (back, public, gone) = (sock.clone(), public.clone(), gone_tx.clone());
                            tokio::spawn(async move {
                                let mut b = vec![0u8; 65_535];
                                while let Ok(Ok(n)) = tokio::time::timeout(UDP_IDLE, back.recv(&mut b)).await {
                                    if public.send_to(&b[..n], src).await.is_err() {
                                        break;
                                    }
                                }
                                let _ = gone.send(src);
                            });
                            sock
                        }
                    };
                    let _ = inner.send(&buf[..n]).await;
                }
                Some(src) = gone_rx.recv() => {
                    sessions.remove(&src);
                    active.store(sessions.len(), Ordering::Relaxed);
                }
            }
        }
    }

    async fn tcp_relay(
        listener: TcpListener,
        helper: Arc<Helper>,
        max_conns: usize,
        active: Arc<AtomicUsize>,
    ) -> Result<()> {
        loop {
            let (mut client, _) = listener.accept().await?;
            if active.load(Ordering::Relaxed) >= max_conns {
                continue;
            }
            let (helper, active) = (helper.clone(), active.clone());
            active.fetch_add(1, Ordering::Relaxed);
            tokio::spawn(async move {
                if let Ok(fd) = helper.connect(TAG_TCP).await {
                    let std_stream = std::net::TcpStream::from(fd);
                    if std_stream.set_nonblocking(true).is_ok() {
                        if let Ok(mut inner) = tokio::net::TcpStream::from_std(std_stream) {
                            let _ = tokio::io::copy_bidirectional(&mut client, &mut inner).await;
                        }
                    }
                }
                active.fetch_sub(1, Ordering::Relaxed);
            });
        }
    }

    fn spawn_helper(
        bin: &OpenVpnBinary,
        config: &Path,
        proto: GatewayProto,
    ) -> Result<(Child, OwnedFd, OwnedFd)> {
        let (parent, child_end) = seqpacket_pair()?;
        let exe = std::env::current_exe().context("find this binary")?;
        let mut cmd = Command::new(exe);
        cmd.arg(HELPER_ARG)
            .args(["--fd", &child_end.as_raw_fd().to_string()])
            .arg("--config")
            .arg(config)
            .arg("--openvpn")
            .arg(&bin.path)
            .args([
                "--proto",
                proto.as_str(),
                "--inner-port",
                &INNER_PORT.to_string(),
            ])
            .stdin(Stdio::null());
        enter_namespace(&mut cmd, Some(child_end.as_raw_fd()));
        let child = cmd.spawn().map_err(|e| namespace_error(&e))?;
        drop(child_end);
        set_recv_timeout(parent.as_raw_fd(), Duration::from_secs(20))?;
        let tun = match recv_msg(parent.as_raw_fd()) {
            Ok(Some((TAG_TUN, Some(fd)))) => fd,
            Ok(_) => bail!(
                "the namespace helper exited before handing over the shim TUN (see its error above)"
            ),
            Err(e) => bail!("no shim TUN from the namespace helper: {e}"),
        };
        // Later requests wait as long as connecting to openvpn takes.
        set_recv_timeout(parent.as_raw_fd(), Duration::from_secs(10))?;
        Ok((child, parent, tun))
    }

    /// Run the gateway until Ctrl-C, `c0mpute scallion openvpn stop`, or
    /// openvpn / the SOCKS5 client dying. Everything it started stops with it.
    pub async fn serve(opts: ServeOptions) -> Result<()> {
        if let Some(running) = read_status(&opts.dir) {
            bail!(
                "a Scallion OpenVPN gateway is already running (pid {}); `c0mpute scallion openvpn stop` it first",
                running["pid"]
            );
        }
        private_dir(&opts.dir)?;
        let _ = std::fs::remove_file(opts.dir.join(STOP_FILE));
        let bin = find_openvpn(opts.openvpn.as_deref())?;
        let pki = load_or_create_pki(&pki_dir(&opts.dir))?;
        let conf = opts.dir.join("openvpn-server.conf");
        let text = openvpn_server_config(&ServerConfigInput {
            transport: opts.proto.transport(),
            inner_port: INNER_PORT,
            max_clients: opts.max_clients,
            ca: &ca_path(&pki),
            cert: &server_cert_path(&pki),
            key: &server_key_path(&pki),
        })?;
        write_private(&conf, text.as_bytes())?;

        // The way out: the gateway's own SOCKS5 client, or one already running.
        let (socks_addr, client_task) = match opts.socks {
            Some(addr) => {
                require_loopback(&addr).context("--socks must be a loopback address")?;
                (addr, None)
            }
            None => {
                let listen: SocketAddr = "127.0.0.1:0".parse()?;
                let run = crate::scallion_client::ClientRun::start(
                    &client_dir(&opts.dir),
                    listen,
                    opts.paths.clone(),
                )
                .await?;
                let addr = run.local_addr();
                (addr, Some(tokio::spawn(run.run_until_stopped())))
            }
        };

        let (mut helper_child, helper_sock, tun) = spawn_helper(&bin, &conf, opts.proto)?;
        let helper = Arc::new(Helper {
            sock: Mutex::new(helper_sock),
        });

        let shim = GatewayShim::new(socks_addr, ShimLimits::default())?;
        let mut stack_cfg = ipstack::IpStackConfig::default();
        stack_cfg.mtu(1500).map_err(|e| anyhow!("{e}"))?;
        stack_cfg.udp_timeout(Duration::from_secs(30));
        let mut stack = ipstack::IpStack::new(stack_cfg, TunDevice::new(tun)?);
        let shim_for_stack = shim.clone();
        let stack_task = tokio::spawn(async move {
            while let Ok(stream) = stack.accept().await {
                let shim = shim_for_stack.clone();
                match stream {
                    ipstack::IpStackStream::Tcp(tcp) => {
                        let dst = tcp.peer_addr();
                        tokio::spawn(async move { shim.serve_tcp(tcp, dst).await });
                    }
                    ipstack::IpStackStream::Udp(udp) => {
                        let dst = udp.peer_addr();
                        tokio::spawn(async move { shim.serve_udp(udp, dst).await });
                    }
                    ipstack::IpStackStream::UnknownTransport(other) => {
                        shim.drop_other(other.dst_addr().is_ipv6())
                    }
                    ipstack::IpStackStream::UnknownNetwork(_) => shim.drop_other(false),
                }
            }
        });

        let active = Arc::new(AtomicUsize::new(0));
        let max = opts.max_clients as usize;
        let relay_task = match opts.proto {
            GatewayProto::Udp => {
                let public = Arc::new(
                    UdpSocket::bind(opts.listen)
                        .await
                        .with_context(|| format!("bind udp {}", opts.listen))?,
                );
                tokio::spawn(udp_relay(public, helper.clone(), max * 4, active.clone()))
            }
            GatewayProto::Tcp => {
                let l = TcpListener::bind(opts.listen)
                    .await
                    .with_context(|| format!("bind tcp {}", opts.listen))?;
                tokio::spawn(tcp_relay(l, helper.clone(), max * 2, active.clone()))
            }
        };
        info!(listen = %opts.listen, proto = opts.proto.as_str(), "scallion openvpn gateway up");
        println!(
            "Scallion OpenVPN entry gateway listening on {} {} (openvpn {} in a {}).",
            opts.proto.as_str(),
            opts.listen,
            bin.version,
            namespace_mode()
        );
        println!(
            "  TCP goes to the Scallion SOCKS5 client at {socks_addr}; DNS is answered here and resolved at the exit;"
        );
        println!("  UDP other than DNS is dropped; IPv6 is blocked. No direct fallback.");
        println!(
            "  Issue a device profile with `c0mpute scallion openvpn profile --host <public name or address>`."
        );
        println!(
            "  `c0mpute scallion openvpn status` shows counters; stop with Ctrl-C or `c0mpute scallion openvpn stop`."
        );

        let write_status = |reason: Option<&str>| -> Result<()> {
            let status = json!({
                "running": reason.is_none(),
                "pid": std::process::id(),
                "listen": opts.listen.to_string(),
                "proto": opts.proto.as_str(),
                "updated_ms": unix_now_ms(),
                "openvpn": { "path": bin.path, "version": bin.version },
                "namespace": namespace_mode(),
                "connections": active.load(Ordering::Relaxed),
                "max_clients": opts.max_clients,
                "shim": shim.status(),
                "socks_client": if client_task.is_some() { "started by the gateway" } else { "external (--socks)" },
                "experimental": true,
                "production_ready": false,
                "note": GATEWAY_NOTE,
            });
            let tmp = opts.dir.join(format!("{STATUS_FILE}.tmp"));
            std::fs::write(&tmp, serde_json::to_vec_pretty(&status)?)?;
            std::fs::rename(&tmp, opts.dir.join(STATUS_FILE))?;
            Ok(())
        };
        write_status(None)?;

        let mut tick = tokio::time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let ctrl_c = tokio::signal::ctrl_c();
        tokio::pin!(ctrl_c);
        let result: Result<()> = loop {
            tokio::select! {
                _ = tick.tick() => {
                    if opts.dir.join(STOP_FILE).exists() {
                        break Ok(());
                    }
                    if let Ok(Some(status)) = helper_child.try_wait() {
                        break Err(anyhow!("openvpn or its namespace helper exited ({status}); the gateway stops (fail closed)"));
                    }
                    if relay_task.is_finished() {
                        break Err(anyhow!("the public relay stopped"));
                    }
                    if stack_task.is_finished() {
                        break Err(anyhow!("the userspace stack stopped"));
                    }
                    if client_task.as_ref().is_some_and(|t| t.is_finished()) {
                        break Err(anyhow!("the gateway's SOCKS5 client stopped; the gateway stops with it (fail closed)"));
                    }
                    if let Err(e) = write_status(None) {
                        warn!(err = %format!("{e:#}"), "scallion openvpn: could not write status");
                    }
                }
                _ = &mut ctrl_c => break Ok(()),
            }
        };
        // Tear down: no relay, no stack, no openvpn, no client.
        relay_task.abort();
        stack_task.abort();
        unsafe { libc::kill(helper_child.id() as libc::pid_t, libc::SIGTERM) };
        drop(helper);
        let _ = tokio::task::spawn_blocking(move || {
            for _ in 0..50 {
                if let Ok(Some(_)) = helper_child.try_wait() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = helper_child.kill();
            let _ = helper_child.wait();
        })
        .await;
        if let Some(task) = client_task {
            let _ = crate::scallion_client::request_stop(&client_dir(&opts.dir));
            let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
        }
        let _ = std::fs::remove_file(opts.dir.join(STATUS_FILE));
        let _ = std::fs::remove_file(opts.dir.join(STOP_FILE));
        result
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn helper_args_parse_and_refuse_unknowns() {
            let a = |s: &str| s.split_whitespace().map(str::to_string).collect::<Vec<_>>();
            let p = parse_helper_args(&a("--fd 7 --config /x/c.conf --openvpn /usr/sbin/openvpn --proto tcp --inner-port 1195")).unwrap();
            assert_eq!(p.proto, GatewayProto::Tcp);
            assert_eq!(p.fd, Some(7));
            assert!(parse_helper_args(&a("--fd 1")).is_err(), "never stdio");
            assert_eq!(p.inner_port, 1195);
            assert!(!p.probe);
            assert!(parse_helper_args(&a("--probe")).unwrap().probe);
            assert!(parse_helper_args(&a("--proto icmp")).is_err());
            assert!(parse_helper_args(&a("--evil 1")).is_err());
            assert!(parse_helper_args(&a("--config")).is_err());
        }

        #[test]
        fn fds_pass_over_the_control_socket() {
            let (a, b) = seqpacket_pair().unwrap();
            let (r, w) = {
                let mut fds = [0; 2];
                assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
                unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) }
            };
            send_msg(a.as_raw_fd(), TAG_FD, Some(w.as_raw_fd())).unwrap();
            drop(w);
            let (tag, got) = recv_msg(b.as_raw_fd()).unwrap().unwrap();
            assert_eq!(tag, TAG_FD);
            let got = got.unwrap();
            let msg = b"x";
            assert_eq!(
                unsafe { libc::write(got.as_raw_fd(), msg.as_ptr() as *const libc::c_void, 1) },
                1
            );
            let mut buf = [0u8; 1];
            assert_eq!(
                unsafe { libc::read(r.as_raw_fd(), buf.as_mut_ptr() as *mut libc::c_void, 1) },
                1
            );
            assert_eq!(&buf, msg);
            send_msg(a.as_raw_fd(), TAG_ERR, None).unwrap();
            assert!(matches!(
                recv_msg(b.as_raw_fd()).unwrap(),
                Some((TAG_ERR, None))
            ));
            drop(a);
            assert!(
                recv_msg(b.as_raw_fd()).unwrap().is_none(),
                "closed end reads as None"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_gateway_is_strictly_opt_in() {
        assert!(opt_in(false, None, false).is_err(), "off by default");
        assert_eq!(opt_in(true, None, false), Ok("[scallion] openvpn_gateway"));
        assert_eq!(opt_in(false, Some("1"), false), Ok(GATEWAY_ENV));
        assert!(opt_in(true, Some("off"), false).is_err(), "env forces off");
        assert!(
            opt_in(true, Some("maybe"), false).is_err(),
            "doubtful stays off"
        );
        assert!(
            opt_in(true, Some("1"), true).is_err(),
            "never in private mode"
        );
    }

    #[test]
    fn openvpn_versions_parse() {
        let out = "OpenVPN 2.6.12 x86_64-pc-linux-gnu [SSL (OpenSSL)] [LZO] [LZ4] [EPOLL]\nlibrary versions: OpenSSL 3.0.13\n";
        assert_eq!(parse_openvpn_version(out), Some(("2.6.12".into(), 2, 6)));
        assert_eq!(
            parse_openvpn_version("OpenVPN 2.7.0 x86_64"),
            Some(("2.7.0".into(), 2, 7))
        );
        assert_eq!(
            parse_openvpn_version("OpenVPN 2.5_git x"),
            Some(("2.5_git".into(), 2, 5))
        );
        assert_eq!(parse_openvpn_version("nothing here"), None);
    }

    #[test]
    fn device_names_are_plain() {
        assert!(check_device_name("phone-1").is_ok());
        for bad in ["", "Phone", "a b", "-x", "x\ny", "a/b", &"x".repeat(33)] {
            assert!(check_device_name(bad).is_err(), "{bad:?}");
        }
    }

    #[cfg(unix)]
    fn mode(p: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn pki_issues_device_profiles_with_no_gateway_secrets_in_them() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("pki");
        let pki = load_or_create_pki(&dir).unwrap();
        assert!(pki.server_name.starts_with("scallion-gw-"));
        // Loading again keeps the same CA.
        let again = load_or_create_pki(&dir).unwrap();
        assert_eq!(again.ca_cert_pem, pki.ca_cert_pem);
        let (device, record) = issue_device(&pki, "phone", 30).unwrap();
        assert_eq!(record.common_name, "scallion-device-phone");
        let profile =
            device_profile(&pki, "gw.example.org", 1194, GatewayProto::Udp, &device).unwrap();
        let ca_key = std::fs::read_to_string(dir.join(CA_KEY)).unwrap();
        let server_key = std::fs::read_to_string(dir.join(SERVER_KEY)).unwrap();
        let body = |pem: &str| {
            pem.lines()
                .filter(|l| !l.starts_with("-----"))
                .collect::<String>()
        };
        // Compare with line breaks removed, so a key cannot hide behind them.
        let flat: String = profile.lines().collect();
        assert!(!flat.contains(&body(&ca_key)), "CA key never in a profile");
        assert!(
            !flat.contains(&body(&server_key)),
            "server key never in a profile"
        );
        assert!(
            flat.contains(&body(&device.private_key_pem)),
            "the device's own key is"
        );
        assert!(profile.contains(&format!("verify-x509-name {} name", pki.server_name)));
        assert!(profile.contains("redirect-gateway def1 ipv6") && profile.contains("block-ipv6"));
        // The issued list records no key material.
        let issued = std::fs::read_to_string(dir.join(ISSUED)).unwrap();
        assert!(
            !issued.contains("PRIVATE KEY") && !issued.contains(&body(&device.private_key_pem))
        );
        assert_eq!(issued_devices(&pki).len(), 1);
        #[cfg(unix)]
        {
            for f in [CA_KEY, SERVER_KEY, CA_CERT, SERVER_CERT, META, ISSUED] {
                assert_eq!(mode(&dir.join(f)), 0o600, "{f}");
            }
            assert_eq!(mode(&dir), 0o700);
        }
        // A written profile is private and never silently overwritten.
        let out = tmp.path().join("phone.ovpn");
        write_profile(&out, &profile, false).unwrap();
        #[cfg(unix)]
        assert_eq!(mode(&out), 0o600);
        assert!(write_profile(&out, &profile, false).is_err());
        write_profile(&out, &profile, true).unwrap();
        // Reset revokes everything by removing the CA.
        reset_pki(&dir).unwrap();
        assert!(!dir.exists());
        let fresh = load_or_create_pki(&dir).unwrap();
        assert_ne!(fresh.ca_cert_pem, pki.ca_cert_pem);
        assert!(issue_device(&fresh, "Bad Name", 30).is_err());
        assert!(issue_device(&fresh, "ok", 0).is_err());
    }

    #[test]
    fn issued_certificates_chain_to_the_stored_ca() {
        // Device certificates are signed with a CA certificate rebuilt from
        // the stored key; they must verify against the CA file on disk (the
        // one in every profile and in the server config), for client auth.
        // The server certificate must verify for server auth.
        use rustls_pki_types::{CertificateDer, UnixTime};
        let tmp = tempfile::tempdir().unwrap();
        let pki = load_or_create_pki(&tmp.path().join("a")).unwrap();
        let (device, _) = issue_device(&pki, "laptop", 7).unwrap();
        let ca_der = CertificateDer::from(pem_body(&pki.ca_cert_pem));
        let anchor = webpki::anchor_from_trusted_cert(&ca_der).unwrap();
        let verify = |leaf_pem: &str,
                      usage: webpki::KeyUsage,
                      anchors: &[rustls_pki_types::TrustAnchor<'_>]| {
            let der = CertificateDer::from(pem_body(leaf_pem));
            let ee = webpki::EndEntityCert::try_from(&der).unwrap();
            ee.verify_for_usage(
                webpki::ALL_VERIFICATION_ALGS,
                anchors,
                &[],
                UnixTime::now(),
                usage,
                None,
                None,
            )
            .map(|_| ())
        };
        verify(
            &device.certificate_pem,
            webpki::KeyUsage::client_auth(),
            &[anchor.clone()],
        )
        .expect("device cert chains to the CA");
        let server_pem = std::fs::read_to_string(server_cert_path(&pki)).unwrap();
        verify(
            &server_pem,
            webpki::KeyUsage::server_auth(),
            &[anchor.clone()],
        )
        .expect("server cert chains to the CA");
        assert!(
            verify(
                &device.certificate_pem,
                webpki::KeyUsage::server_auth(),
                &[anchor.clone()]
            )
            .is_err(),
            "a device cert cannot act as the server"
        );
        // A different gateway's CA does not accept this device.
        let other = load_or_create_pki(&tmp.path().join("b")).unwrap();
        let other_der = CertificateDer::from(pem_body(&other.ca_cert_pem));
        let other_anchor = webpki::anchor_from_trusted_cert(&other_der).unwrap();
        assert!(
            verify(
                &device.certificate_pem,
                webpki::KeyUsage::client_auth(),
                &[other_anchor]
            )
            .is_err()
        );
    }

    fn pem_body(pem: &str) -> Vec<u8> {
        use base64::Engine;
        let b64: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
        base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap()
    }
}
