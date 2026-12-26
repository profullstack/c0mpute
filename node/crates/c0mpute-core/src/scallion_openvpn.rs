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
//! 3. The kernel in the namespace forwards client packets to `scshim0`
//!    (a FIB rule refuses packets from OpenVPN's TUN back to the tunnel
//!    subnet, so clients cannot reach each other);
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
//! CA (`c0mpute scallion openvpn profile`), and every control packet is
//! wrapped with the gateway's `tls-crypt` key, so `openvpn` answers nothing
//! to a sender without a profile. The server runs no scripts, checks no
//! passwords, and when run as root drops to `nobody` after start-up. It
//! reads its certificates from a directory that holds only what it needs
//! (never the CA key). One device is cut off with
//! `c0mpute scallion openvpn revoke`: the gateway CA signs a certificate
//! revocation list, `openvpn` checks it (`crl-verify`) on every new TLS
//! handshake, and a running `serve` picks a new list up within about a
//! second, without a restart. A session that is already established is not
//! dropped by a revocation. Clients cannot reach each other: a FIB rule in the
//! namespace refuses traffic from the OpenVPN TUN to the tunnel subnet.
//! Spec: docs/protocol/scallion-openvpn-gateway.md.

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

/// What `openvpn` reads: copies of the CA certificate, the server
/// certificate and key, and the `tls-crypt` key. Never the CA key.
pub fn openvpn_dir(gateway: &Path) -> PathBuf {
    gateway.join("openvpn")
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
const TLS_CRYPT: &str = "tls-crypt.key";
const META: &str = "gateway.json";
const ISSUED: &str = "issued.json";
/// The revocation list, signed by the gateway CA (PEM). Not secret.
const CRL: &str = "crl.pem";
/// Which serials are revoked and the list's sequence number.
const REVOKED: &str = "revoked.json";
const PKI_LOCK: &str = ".lock";
/// How long a signed revocation list says it is good for. The gateway signs
/// a new one at every `serve` start and at every revocation, and nothing
/// else ever reads the list, so this only has to outlast one run of
/// `serve`. OpenSSL refuses every client once a list is past this date.
const CRL_VALID_DAYS: i64 = 3650;

const STATIC_KEY_BEGIN: &str = "-----BEGIN OpenVPN Static key V1-----";
const STATIC_KEY_END: &str = "-----END OpenVPN Static key V1-----";

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    write_atomic(path, bytes, 0o600)
}

/// Write `bytes` to a temporary file next to `path` and rename it over
/// `path`, so a reader sees the old file or the new one, never part of
/// either. The mode is set on the file itself, whatever the umask is.
fn write_atomic(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode & 0o600);
    }
    let mut f = opts
        .open(&tmp)
        .with_context(|| format!("create {}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        f.set_permissions(std::fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = mode;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, path).with_context(|| format!("write {}", path.display()))?;
    Ok(())
}

/// Held while the PKI's records are read and rewritten, so two commands
/// run at once (`profile` and `revoke`, say) cannot lose each other's
/// change. Released when dropped.
struct PkiLock(#[allow(dead_code)] std::fs::File);

fn lock_pki(dir: &Path) -> Result<PkiLock> {
    let path = dir.join(PKI_LOCK);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let f = opts
        .open(&path)
        .with_context(|| format!("open {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        loop {
            if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX) } == 0 {
                break;
            }
            let e = std::io::Error::last_os_error();
            if e.kind() != std::io::ErrorKind::Interrupted {
                return Err(e).with_context(|| format!("lock {}", path.display()));
            }
        }
    }
    Ok(PkiLock(f))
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

/// A new 2048-bit OpenVPN static key (the `tls-crypt` key format: 16 lines
/// of 32 hex digits between the V1 markers).
fn new_static_key() -> String {
    use rand::RngCore;
    let mut b = [0u8; 256];
    rand::thread_rng().fill_bytes(&mut b);
    let mut out = format!("#\n# 2048 bit OpenVPN static key\n#\n{STATIC_KEY_BEGIN}\n");
    for line in b.chunks(16) {
        out.push_str(&hex::encode(line));
        out.push('\n');
    }
    out.push_str(STATIC_KEY_END);
    out.push('\n');
    out
}

/// The key block of an OpenVPN static key file, checked so nothing else can
/// ride along into a profile.
fn static_key_block(text: &str) -> Result<String> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim_end)
        .filter(|l| !l.starts_with('#') && !l.is_empty())
        .collect();
    ensure!(
        lines.len() == 18
            && lines[0] == STATIC_KEY_BEGIN
            && lines[17] == STATIC_KEY_END
            && lines[1..17]
                .iter()
                .all(|l| l.len() == 32 && l.bytes().all(|b| b.is_ascii_hexdigit())),
        "the tls-crypt key is not a 2048-bit OpenVPN static key"
    );
    Ok(lines.join("\n"))
}

/// Create the `tls-crypt` key if this PKI does not have one yet (PKIs made
/// before it existed get one; their old profiles must be issued again).
fn ensure_tls_crypt(dir: &Path) -> Result<()> {
    let path = dir.join(TLS_CRYPT);
    if !path.exists() {
        write_private(&path, new_static_key().as_bytes())?;
    }
    Ok(())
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
        ensure_tls_crypt(dir)?;
        let pki = load_pki(dir)?;
        // A PKI made before revocation existed gets an empty list.
        ensure_crl(&pki)?;
        return Ok(pki);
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
    ensure_tls_crypt(dir)?;
    let meta = PkiMeta {
        ca_common_name: ca_cn,
        server_name,
        created_ms: unix_now_ms(),
    };
    write_private(&dir.join(META), &serde_json::to_vec_pretty(&meta)?)?;
    let pki = load_pki(dir)?;
    // An empty revocation list from the start, so `crl-verify` never points
    // at a missing file.
    ensure_crl(&pki)?;
    Ok(pki)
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
pub fn tls_crypt_path(pki: &Pki) -> PathBuf {
    pki.dir.join(TLS_CRYPT)
}

/// The files `openvpn` is pointed at, in [`openvpn_dir`].
#[derive(Clone, Debug)]
pub struct OpenVpnFiles {
    pub dir: PathBuf,
    pub ca: PathBuf,
    pub cert: PathBuf,
    pub key: PathBuf,
    pub tls_crypt: PathBuf,
    /// The staged revocation list (`crl-verify`).
    pub crl: StagedCrl,
}

/// Where the copy of the revocation list that `openvpn` reads is, and who
/// may read it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StagedCrl {
    pub path: PathBuf,
    /// `false`: mode 0600 next to the server key, for a rootless gateway,
    /// where `openvpn` keeps the gateway user's rights. `true`: mode 0644
    /// in a directory of its own that any user can enter, for a gateway
    /// run as root, where `openvpn` reads the list again as `nobody` on
    /// every new connection and can no longer enter the gateway directory.
    /// The list holds serial numbers and the CA's name, nothing secret.
    pub public: bool,
}

impl StagedCrl {
    fn mode(&self) -> u32 {
        if self.public { 0o644 } else { 0o600 }
    }
}

/// Where a gateway run as root puts the revocation list for `openvpn`.
pub const PUBLIC_CRL_BASE: &str = "/run/c0mpute-scallion-openvpn";

/// The directory under `base` for the gateway at `gateway`: named after a
/// hash of the gateway directory, so two gateways on one host (two data
/// directories) do not share a list.
pub fn public_crl_dir(base: &Path, gateway: &Path) -> PathBuf {
    use sha2::{Digest, Sha256};
    let full = std::fs::canonicalize(gateway).unwrap_or_else(|_| gateway.to_path_buf());
    let digest = Sha256::digest(full.to_string_lossy().as_bytes());
    base.join(hex::encode(&digest[..8]))
}

/// Create `dir` (and its parent) as directories any user can enter and only
/// their owner can change (mode 0755). Refuses a path that is a symlink, is
/// not a directory, or that someone other than this user could have
/// swapped: the list in it decides who may connect.
pub fn prepare_public_crl_dir(dir: &Path) -> Result<()> {
    let parent = dir
        .parent()
        .ok_or_else(|| anyhow::anyhow!("{} has no parent", dir.display()))?;
    for d in [parent, dir] {
        match std::fs::create_dir(d) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e).with_context(|| format!("create {}", d.display())),
        }
        let meta = std::fs::symlink_metadata(d).with_context(|| format!("check {}", d.display()))?;
        ensure!(
            meta.file_type().is_dir(),
            "{} is not a directory (a symlink or a file is in its place)",
            d.display()
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            ensure!(
                meta.uid() == unsafe { libc::geteuid() },
                "{} belongs to another user",
                d.display()
            );
            std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o755))?;
        }
    }
    Ok(())
}

/// Copy what `openvpn` needs out of the PKI into `dir` (mode 0700, files
/// 0600), replacing what was there. The CA key is never copied: it stays
/// in the PKI directory, which `openvpn` is never told about.
///
/// The revocation list goes next to the other files, or, with
/// `public_crl_dir`, into that directory with mode 0644 (see
/// [`StagedCrl`]; the caller prepares it with [`prepare_public_crl_dir`]).
pub fn stage_openvpn_files(
    pki: &Pki,
    dir: &Path,
    public_crl_dir: Option<&Path>,
) -> Result<OpenVpnFiles> {
    private_dir(dir)?;
    // Anything else in the directory (an older layout, a stray file) goes.
    for entry in std::fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_file() {
            std::fs::remove_file(&path)?;
        }
    }
    let copy = |name: &str| -> Result<PathBuf> {
        let src = pki.dir.join(name);
        let bytes = std::fs::read(&src).with_context(|| format!("read {}", src.display()))?;
        let dst = dir.join(name);
        write_private(&dst, &bytes)?;
        Ok(dst)
    };
    let crl = match public_crl_dir {
        Some(public) => StagedCrl {
            path: public.join(CRL),
            public: true,
        },
        None => StagedCrl {
            path: dir.join(CRL),
            public: false,
        },
    };
    sync_staged_crl(pki, &crl)?;
    Ok(OpenVpnFiles {
        dir: dir.to_path_buf(),
        ca: copy(CA_CERT)?,
        cert: copy(SERVER_CERT)?,
        key: copy(SERVER_KEY)?,
        tls_crypt: copy(TLS_CRYPT)?,
        crl,
    })
}

/// Make the staged copy of the revocation list the same as the PKI's.
/// Returns the SHA-256 of the list now staged and whether the copy was
/// rewritten. The copy is replaced by a rename, so `openvpn` (which reads
/// it again for each new connection) sees the old list or the new one,
/// never part of a file. An error means the staged list may be out of
/// date: the caller must not keep serving.
pub fn sync_staged_crl(pki: &Pki, staged: &StagedCrl) -> Result<(String, bool)> {
    let src = pki.dir.join(CRL);
    let want = std::fs::read(&src).with_context(|| format!("read {}", src.display()))?;
    ensure!(
        want.starts_with(b"-----BEGIN X509 CRL-----"),
        "{} is not a PEM revocation list",
        src.display()
    );
    let sha = crl_sha256(&want);
    let have = std::fs::read(&staged.path).ok();
    #[cfg(unix)]
    let mode_ok = {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(&staged.path)
            .map(|m| m.permissions().mode() & 0o777 == staged.mode())
            .unwrap_or(false)
    };
    #[cfg(not(unix))]
    let mode_ok = true;
    if have.as_deref() == Some(&want[..]) && mode_ok {
        return Ok((sha, false));
    }
    write_atomic(&staged.path, &want, staged.mode())?;
    Ok((sha, true))
}

fn crl_sha256(pem: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(pem))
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
    let _lock = lock_pki(&pki.dir)?;
    let (issuer, ca_key) = issuer(pki)?;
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

/// The CA as a signer: a certificate with the same subject and key as the
/// stored CA certificate, so what it signs chains to that one (issuer name
/// and key identifier match), and the CA key.
fn issuer(pki: &Pki) -> Result<(rcgen::Certificate, rcgen::KeyPair)> {
    let meta: PkiMeta = serde_json::from_slice(&std::fs::read(pki.dir.join(META))?)?;
    let ca_key = rcgen::KeyPair::from_pem(&std::fs::read_to_string(pki.dir.join(CA_KEY))?)
        .context("read the gateway CA key")?;
    let cert = ca_params(&meta.ca_common_name)?.self_signed(&ca_key)?;
    Ok((cert, ca_key))
}

// ---------------------------------------------------------------------------
// Revocation: cutting one device off without replacing the CA
// ---------------------------------------------------------------------------

/// One revoked device certificate, as recorded.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RevokedDevice {
    pub name: String,
    pub serial: String,
    pub revoked_unix: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Revocations {
    /// The sequence number of the list last signed.
    crl_number: u64,
    revoked: Vec<RevokedDevice>,
}

/// The recorded revocations. No file yet means none. A file that cannot be
/// read is an error, never "none": treating it as empty would let every
/// revoked device back in at the next signing.
fn revocations(pki: &Pki) -> Result<Revocations> {
    let path = pki.dir.join(REVOKED);
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .with_context(|| format!("{} is damaged; not guessing who is revoked", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Revocations::default()),
        Err(e) => Err(e).with_context(|| format!("read {}", path.display())),
    }
}

/// The revoked device certificates.
pub fn revoked_devices(pki: &Pki) -> Result<Vec<RevokedDevice>> {
    Ok(revocations(pki)?.revoked)
}

/// What the revocation list on disk is.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct CrlInfo {
    /// Its sequence number (goes up by one each time a list is signed).
    pub number: u64,
    /// How many certificates it revokes.
    pub revoked: usize,
    /// SHA-256 of the PEM file. A running gateway reports the same value
    /// once `openvpn` is reading this list.
    pub sha256: String,
}

/// The current revocation list's number, size and hash.
pub fn crl_info(pki: &Pki) -> Result<CrlInfo> {
    let state = revocations(pki)?;
    let pem = std::fs::read(pki.dir.join(CRL))
        .with_context(|| format!("read {}", pki.dir.join(CRL).display()))?;
    Ok(CrlInfo {
        number: state.crl_number,
        revoked: state.revoked.len(),
        sha256: crl_sha256(&pem),
    })
}

/// Sign a new revocation list from `state` (its number goes up by one) and
/// write the record, then the list. The record goes first: if this stops
/// half way, the next signing still knows everything that was revoked.
/// The caller holds the PKI lock.
fn sign_crl(pki: &Pki, mut state: Revocations) -> Result<CrlInfo> {
    use rcgen::{
        CertificateRevocationListParams, KeyIdMethod, RevokedCertParams, SerialNumber,
    };
    let (issuer, ca_key) = issuer(pki)?;
    state.crl_number += 1;
    let mut revoked_certs = Vec::with_capacity(state.revoked.len());
    for r in &state.revoked {
        let serial = hex::decode(&r.serial)
            .ok()
            .filter(|b| !b.is_empty() && b.len() <= 20)
            .ok_or_else(|| anyhow::anyhow!("bad serial {:?} in {REVOKED}", r.serial))?;
        revoked_certs.push(RevokedCertParams {
            serial_number: SerialNumber::from_slice(&serial),
            revocation_time: time::OffsetDateTime::from_unix_timestamp(r.revoked_unix)
                .context("bad revocation time")?,
            reason_code: None,
            invalidity_date: None,
        });
    }
    let now = time::OffsetDateTime::now_utc();
    let crl = CertificateRevocationListParams {
        this_update: now - time::Duration::minutes(5),
        next_update: now + time::Duration::days(CRL_VALID_DAYS),
        crl_number: SerialNumber::from(state.crl_number),
        issuing_distribution_point: None,
        revoked_certs,
        key_identifier_method: KeyIdMethod::Sha256,
    }
    .signed_by(&issuer, &ca_key)
    .context("sign the revocation list")?;
    let pem = crl.pem().context("encode the revocation list")?;
    write_private(&pki.dir.join(REVOKED), &serde_json::to_vec_pretty(&state)?)?;
    write_private(&pki.dir.join(CRL), pem.as_bytes())?;
    Ok(CrlInfo {
        number: state.crl_number,
        revoked: state.revoked.len(),
        sha256: crl_sha256(pem.as_bytes()),
    })
}

/// Make sure a revocation list exists (an empty one for a PKI that has
/// revoked nothing).
fn ensure_crl(pki: &Pki) -> Result<()> {
    if pki.dir.join(CRL).exists() {
        return Ok(());
    }
    let _lock = lock_pki(&pki.dir)?;
    if pki.dir.join(CRL).exists() {
        return Ok(());
    }
    sign_crl(pki, revocations(pki)?).map(|_| ())
}

/// Sign the revocation list again from the record, with a new date.
/// `serve` does this at every start, so the list `openvpn` is given is
/// never an old one near its "next update" date, and a list file that was
/// lost or edited is replaced by what the record says.
pub fn refresh_crl(pki: &Pki) -> Result<CrlInfo> {
    let _lock = lock_pki(&pki.dir)?;
    sign_crl(pki, revocations(pki)?)
}

/// What [`revoke_device`] did.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct Revocation {
    pub name: String,
    /// The serials revoked by this call. Empty: every certificate issued
    /// under the name was revoked before.
    pub serials: Vec<String>,
    pub crl: CrlInfo,
}

/// Revoke every certificate issued under device name `name` that is not
/// revoked yet, and sign a new revocation list. A name with several
/// certificates (a profile issued more than once) loses all of them. A
/// profile issued for the name afterwards has a new serial, which the list
/// does not name, so it works. An unknown name is an error.
pub fn revoke_device(pki: &Pki, name: &str) -> Result<Revocation> {
    check_device_name(name)?;
    let _lock = lock_pki(&pki.dir)?;
    let issued: Vec<IssuedDevice> = issued_devices(pki)
        .into_iter()
        .filter(|d| d.name == name)
        .collect();
    ensure!(
        !issued.is_empty(),
        "no device named {name:?} has been issued a profile by this gateway (see `c0mpute scallion openvpn devices`)"
    );
    let mut state = revocations(pki)?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let mut serials = Vec::new();
    for d in issued {
        if d.serial.is_empty() || state.revoked.iter().any(|r| r.serial == d.serial) {
            continue;
        }
        state.revoked.push(RevokedDevice {
            name: d.name,
            serial: d.serial.clone(),
            revoked_unix: now,
        });
        serials.push(d.serial);
    }
    let crl = if serials.is_empty() && pki.dir.join(CRL).exists() {
        crl_info(pki)?
    } else {
        sign_crl(pki, state)?
    };
    Ok(Revocation {
        name: name.to_string(),
        serials,
        crl,
    })
}

/// One issued device certificate with its state, for listings.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct DeviceEntry {
    pub name: String,
    pub common_name: String,
    pub serial: String,
    pub not_after_unix: i64,
    pub issued_ms: u64,
    pub revoked: bool,
    /// When it was revoked (Unix seconds).
    pub revoked_unix: Option<i64>,
    pub expired: bool,
    /// "active", "revoked" or "expired" (revoked wins).
    pub state: &'static str,
}

/// Every device certificate this gateway issued, oldest first, each marked
/// revoked or not.
pub fn device_list(pki: &Pki) -> Result<Vec<DeviceEntry>> {
    let revoked = revocations(pki)?.revoked;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    Ok(issued_devices(pki)
        .into_iter()
        .map(|d| {
            let hit = revoked.iter().find(|r| r.serial == d.serial);
            let expired = d.not_after_unix <= now;
            DeviceEntry {
                revoked: hit.is_some(),
                revoked_unix: hit.map(|r| r.revoked_unix),
                expired,
                state: if hit.is_some() {
                    "revoked"
                } else if expired {
                    "expired"
                } else {
                    "active"
                },
                name: d.name,
                common_name: d.common_name,
                serial: d.serial,
                not_after_unix: d.not_after_unix,
                issued_ms: d.issued_ms,
            }
        })
        .collect())
}

/// Whether this user owns the PKI directory. `revoke` and `profile` write
/// files a running gateway reads; written by another user (root over a
/// rootless gateway, say) the gateway could no longer read them.
pub fn owns_pki(pki: &Pki) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(&pki.dir)
            .map(|m| m.uid() == unsafe { libc::geteuid() })
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        let _ = pki;
        true
    }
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

/// Issue a certificate for device `name` and build its profile. The host
/// and port are checked first: a profile that cannot be written (a private
/// address, a name that is not a public DNS name) must not leave an issued
/// certificate behind with no file to go with it.
pub fn issue_device_profile(
    pki: &Pki,
    name: &str,
    days: u32,
    host: &str,
    port: u16,
    proto: GatewayProto,
) -> Result<(String, IssuedDevice)> {
    c0mpute_net::scallion_clients::check_openvpn_gateway_target(host, port)
        .context("the profile needs the gateway's public DNS name or public address")?;
    let (device, record) = issue_device(pki, name, days)?;
    let text = device_profile(pki, host, port, proto, &device)
        .context("the profile needs the gateway's public DNS name or public address")?;
    Ok((text, record))
}

// ---------------------------------------------------------------------------
// Ending a device's live session (OpenVPN's management interface)
// ---------------------------------------------------------------------------

/// The Unix socket a running gateway's `openvpn` listens on for management
/// commands. It lives in the gateway's own directory (mode 0700), the file
/// is set to 0600, and `openvpn` accepts only the user who started it.
/// There is no TCP management port.
pub fn management_socket(dir: &Path) -> PathBuf {
    dir.join("openvpn-mgmt.sock")
}

/// The certificate common name of device `name`: the one thing a session
/// is matched by when it is ended.
pub fn device_common_name(name: &str) -> Result<String> {
    check_device_name(name)?;
    Ok(format!("scallion-device-{name}"))
}

/// What ending a device's sessions did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionsEnded {
    /// This many live sessions of the device were ended.
    Ended(u32),
    /// The device had no live session.
    None,
}

/// The management command that ends every live session of device `name`
/// and nobody else's: `kill <common name>`. The name is checked first, so
/// nothing but a device's certificate name can reach the command line.
pub fn kill_command(name: &str) -> Result<String> {
    let cn = device_common_name(name)?;
    ensure!(
        cn.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        "device name has characters a management command cannot carry"
    );
    Ok(format!("kill {cn}\n"))
}

/// Read OpenVPN's answer to `kill <common name>` for device `name`.
/// `Ok(None)`: not the answer yet (a greeting or a real-time notification,
/// which start with `>`; an empty line). An answer that is neither of the
/// two OpenVPN gives for this command is an error, never taken for success.
pub fn parse_kill_reply(line: &str, name: &str) -> Result<Option<SessionsEnded>> {
    let cn = device_common_name(name)?;
    let line = line.trim();
    if line.is_empty() || line.starts_with('>') {
        return Ok(None);
    }
    if let Some(rest) = line.strip_prefix("SUCCESS:") {
        // SUCCESS: common name 'scallion-device-phone' found, 1 client(s) killed
        ensure!(rest.contains(&format!("'{cn}'")), "OpenVPN answered about another name: {line}");
        let killed = rest
            .split("found,")
            .nth(1)
            .and_then(|t| t.trim().split(' ').next())
            .and_then(|n| n.parse::<u32>().ok())
            .ok_or_else(|| anyhow::anyhow!("OpenVPN's answer has no count: {line}"))?;
        return Ok(Some(if killed == 0 { SessionsEnded::None } else { SessionsEnded::Ended(killed) }));
    }
    if let Some(rest) = line.strip_prefix("ERROR:") {
        // ERROR: common name 'scallion-device-phone' not found
        if rest.contains(&format!("'{cn}'")) && rest.contains("not found") {
            return Ok(Some(SessionsEnded::None));
        }
        bail!("OpenVPN refused the command: {}", rest.trim());
    }
    bail!("unexpected answer from OpenVPN: {line}")
}

/// The one line `revoke` prints about live sessions.
pub fn revoke_report(ended: &Result<SessionsEnded>) -> String {
    match ended {
        Ok(SessionsEnded::Ended(n)) => format!("revoked; {n} live session{} ended", if *n == 1 { "" } else { "s" }),
        Ok(SessionsEnded::None) => "revoked; no live session".to_string(),
        Err(e) => format!("revoked; could not end the live session: {e:#}, restart the gateway"),
    }
}

/// End every live session of device `name` on the gateway running from
/// `dir`, through its management socket. Other devices are not touched.
/// Blocking; gives up after `timeout`.
#[cfg(unix)]
pub fn end_device_sessions(dir: &Path, name: &str, timeout: std::time::Duration) -> Result<SessionsEnded> {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixStream;
    let command = kill_command(name)?;
    let path = management_socket(dir);
    let mut stream = UnixStream::connect(&path).with_context(|| {
        format!("connect to the gateway's management socket {} (a gateway started by an older version has none)", path.display())
    })?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    stream.write_all(command.as_bytes()).context("send the command to OpenVPN")?;
    let deadline = std::time::Instant::now() + timeout;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    let outcome = loop {
        ensure!(std::time::Instant::now() < deadline, "OpenVPN did not answer within {} s", timeout.as_secs());
        line.clear();
        let n = reader.read_line(&mut line).context("read OpenVPN's answer")?;
        ensure!(n != 0, "OpenVPN closed the management socket without answering");
        if let Some(outcome) = parse_kill_reply(&line, name)? {
            break outcome;
        }
    };
    let _ = stream.write_all(b"quit\n");
    Ok(outcome)
}

#[cfg(not(unix))]
pub fn end_device_sessions(_dir: &Path, _name: &str, _timeout: std::time::Duration) -> Result<SessionsEnded> {
    bail!("the OpenVPN gateway runs on Linux only")
}

/// The profile text for one device. `host`/`port`/`proto` are what the
/// device dials (the operator's public name or address for this gateway).
/// It carries the gateway's `tls-crypt` key, so it only ever goes into this
/// device's profile file (mode 0600), never anywhere public.
pub fn device_profile(
    pki: &Pki,
    host: &str,
    port: u16,
    proto: GatewayProto,
    device: &OpenVpnClientCertificate,
) -> Result<String> {
    let tls_crypt = std::fs::read_to_string(tls_crypt_path(pki))
        .context("read the gateway's tls-crypt key")?;
    let tls_crypt = static_key_block(&tls_crypt)?;
    let mut profile = create_openvpn_gateway_profile(
        &OpenVpnGatewayProfile {
            host: host.to_string(),
            port,
            transport: proto.transport(),
            expected_server_name: pki.server_name.clone(),
            ca_certificate_pem: pki.ca_cert_pem.clone(),
        },
        device,
    )?;
    profile.push_str("<tls-crypt>\n");
    profile.push_str(&tls_crypt);
    profile.push_str("\n</tls-crypt>\n");
    Ok(profile)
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
    use std::sync::Mutex as StdMutex;
    use std::sync::atomic::AtomicBool;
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
        GatewayShim, OPENVPN_TUN, RunAs, ServerConfigInput, ShimLimits, VPN_SUBNET,
        gateway_socks_limits, openvpn_server_config,
    };
    use c0mpute_net::scallion_paths::PathPolicy;
    use c0mpute_net::scallion_socks::require_loopback;
    use serde_json::json;
    use tokio::io::unix::AsyncFd;
    use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
    use tokio::net::{TcpListener, UdpSocket};
    use tokio::sync::Mutex;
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
        netlink_request(&msg)
    }

    // rtnetlink FIB rule constants (linux/fib_rules.h, linux/rtnetlink.h).
    const RTM_NEWRULE: u16 = 32;
    const FRA_DST: u16 = 1;
    const FRA_IIFNAME: u16 = 3;
    const FRA_PRIORITY: u16 = 6;
    const FR_ACT_PROHIBIT: u8 = 8;
    /// Before the main table's rule (32766), after the local table's (0),
    /// so the namespace's own addresses still answer.
    const NO_CLIENT_TO_CLIENT_PRIORITY: u32 = 100;

    fn push_attr(msg: &mut Vec<u8>, kind: u16, payload: &[u8]) {
        let len = 4 + payload.len();
        msg.extend_from_slice(&(len as u16).to_ne_bytes());
        msg.extend_from_slice(&kind.to_ne_bytes());
        msg.extend_from_slice(payload);
        while msg.len() % 4 != 0 {
            msg.push(0);
        }
    }

    /// The RTM_NEWRULE message for `ip rule add pref <priority> iif <iif>
    /// to <dst>/<dst_len> prohibit`.
    fn prohibit_rule_msg(iif: &str, dst: Ipv4Addr, dst_len: u8, priority: u32) -> Vec<u8> {
        let mut msg = Vec::with_capacity(64);
        msg.extend_from_slice(&0u32.to_ne_bytes()); // nlmsg_len, set below
        msg.extend_from_slice(&RTM_NEWRULE.to_ne_bytes());
        let flags =
            (libc::NLM_F_REQUEST | libc::NLM_F_ACK | libc::NLM_F_CREATE | libc::NLM_F_EXCL) as u16;
        msg.extend_from_slice(&flags.to_ne_bytes());
        msg.extend_from_slice(&1u32.to_ne_bytes()); // seq
        msg.extend_from_slice(&0u32.to_ne_bytes()); // pid
        // struct fib_rule_hdr
        msg.extend_from_slice(&[
            libc::AF_INET as u8,
            dst_len,
            0, // src_len
            0, // tos
            0, // table: RT_TABLE_UNSPEC (a prohibit rule looks up no table)
            0, // res1
            0, // res2
            FR_ACT_PROHIBIT,
        ]);
        msg.extend_from_slice(&0u32.to_ne_bytes()); // flags
        push_attr(&mut msg, FRA_DST, &dst.octets());
        let mut name = iif.as_bytes().to_vec();
        name.push(0);
        push_attr(&mut msg, FRA_IIFNAME, &name);
        push_attr(&mut msg, FRA_PRIORITY, &priority.to_ne_bytes());
        let len = msg.len() as u32;
        msg[..4].copy_from_slice(&len.to_ne_bytes());
        msg
    }

    /// Clients must not reach each other through the namespace's
    /// forwarding: refuse (ICMP administratively prohibited) anything that
    /// arrives on OpenVPN's TUN for the tunnel subnet. Without this the
    /// connected route sends client-to-client packets back out the TUN.
    fn forbid_client_to_client() -> io::Result<()> {
        let (net, mask) = VPN_SUBNET;
        let len = u32::from(mask).count_ones() as u8;
        netlink_request(&prohibit_rule_msg(
            OPENVPN_TUN,
            net,
            len,
            NO_CLIENT_TO_CLIENT_PRIORITY,
        ))
    }

    /// Send one rtnetlink request and wait for its ACK.
    fn netlink_request(msg: &[u8]) -> io::Result<()> {
        let fd = unsafe {
            OwnedFd::from_raw_fd(cvt(libc::socket(
                libc::AF_NETLINK,
                libc::SOCK_RAW | libc::SOCK_CLOEXEC,
                libc::NETLINK_ROUTE,
            ))?)
        };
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

    /// Containers mount `/proc/sys` read-only. A new namespace copies the
    /// host's setting, which container hosts have on already, so a failed
    /// write is only an error when forwarding is off.
    pub(super) fn turn_on_forwarding(path: &str) -> io::Result<()> {
        write_sysctl(path, "1").or_else(|e| match std::fs::read_to_string(path) {
            Ok(v) if v.trim() == "1" => Ok(()),
            _ => Err(e),
        })
    }

    /// Inside the new namespace: loopback up, forwarding on, the shim TUN up
    /// with the default route through it. Returns the shim TUN fd.
    fn set_up_namespace() -> Result<OwnedFd> {
        set_up("lo").context("bring loopback up in the namespace")?;
        turn_on_forwarding("/proc/sys/net/ipv4/ip_forward")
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
        forbid_client_to_client()
            .context("add the FIB rule that keeps clients from reaching each other")?;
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

    /// The signals that mean "stop": the helper takes them itself, so that
    /// it can take `openvpn` down first.
    const STOP_SIGNALS: [libc::c_int; 3] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP];

    fn stop_signal_set() -> libc::sigset_t {
        let mut set = unsafe { std::mem::zeroed::<libc::sigset_t>() };
        unsafe {
            libc::sigemptyset(&mut set);
            for sig in STOP_SIGNALS {
                libc::sigaddset(&mut set, sig);
            }
        }
        set
    }

    fn process_exists(pid: libc::pid_t) -> bool {
        // A zombie still "exists" for kill(2) until whoever waits on it
        // reaps it; the helper has a thread doing that.
        if unsafe { libc::kill(pid, 0) } == 0 {
            return true;
        }
        io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    /// Ask `pid` to stop, and kill it if it has not gone within `grace`.
    pub(super) fn terminate(pid: u32, grace: Duration) {
        let pid = pid as libc::pid_t;
        unsafe { libc::kill(pid, libc::SIGTERM) };
        let deadline = std::time::Instant::now() + grace;
        while std::time::Instant::now() < deadline {
            if !process_exists(pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }

    fn run_helper(args: &[String]) -> Result<i32> {
        let args = parse_helper_args(args)?;
        let tun = set_up_namespace()?;
        if args.probe {
            return Ok(0);
        }
        // Stop signals are blocked here, before any thread exists, and taken
        // by a thread below that stops openvpn first. Left to their default
        // action they killed the helper at once and openvpn lived on: as root
        // openvpn switches to `nobody`, and the kernel clears a process's
        // parent-death signal when its user changes, so nothing told it that
        // its parent had gone (seen 2026-12-22 with a real openvpn: it was
        // still running, adopted by init, after `openvpn stop`).
        let stop_signals = stop_signal_set();
        unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, &stop_signals, std::ptr::null_mut()) };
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
                // openvpn gets the signals back: the helper's mask is inherited.
                let set = stop_signal_set();
                cvt(libc::sigprocmask(libc::SIG_UNBLOCK, &set, std::ptr::null_mut()))?;
                // Holds only while openvpn keeps its user (rootless); see above.
                cvt(libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM, 0, 0, 0))?;
                Ok(())
            });
        }
        let mut child = openvpn
            .spawn()
            .with_context(|| format!("start {}", args.openvpn.display()))?;
        let pid = child.id();
        // If the gateway dies without closing the control socket in an
        // orderly way, this process is told with a signal it handles.
        unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM, 0, 0, 0) };
        let gone = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reaped = gone.clone();
        std::thread::spawn(move || {
            let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
            if reaped.swap(true, std::sync::atomic::Ordering::SeqCst) {
                // The helper is stopping openvpn itself: it exits on its own.
                return;
            }
            eprintln!("scallion openvpn: openvpn exited ({code})");
            std::process::exit(if code == 0 { 1 } else { code });
        });
        // Stops openvpn, then the helper. Used by the signal thread and when
        // the gateway's end of the control socket closes.
        let stop_openvpn = {
            let gone = gone.clone();
            move || {
                let already = gone.swap(true, std::sync::atomic::Ordering::SeqCst);
                if !already {
                    terminate(pid, Duration::from_secs(3));
                }
            }
        };
        {
            let stop_openvpn = stop_openvpn.clone();
            std::thread::spawn(move || {
                let set = stop_signal_set();
                let mut sig: libc::c_int = 0;
                unsafe { libc::sigwait(&set, &mut sig) };
                stop_openvpn();
                std::process::exit(0);
            });
        }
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
                    stop_openvpn();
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
    /// A relay session openvpn has not answered yet is dropped after this
    /// long, and is the first to go when the table is full. With
    /// `tls-crypt`, openvpn answers only senders holding a profile.
    const PREAUTH_IDLE: Duration = Duration::from_secs(5);
    /// Relay sessions one source address may hold at once.
    const MAX_SESSIONS_PER_IP: usize = 4;

    struct RelayEntry<V> {
        id: u64,
        replied: Arc<AtomicBool>,
        value: Option<V>,
        task: Option<tokio::task::AbortHandle>,
    }

    /// A session just let in.
    struct Admitted {
        id: u64,
        replied: Arc<AtomicBool>,
        /// The never-answered session pushed out to make room, if any.
        evicted: Option<SocketAddr>,
    }

    /// The public relay's sessions, keyed by the client's source address:
    /// at most `max_total`, at most `max_per_ip` per source address, and
    /// sessions openvpn never answered are evicted (oldest first) before a
    /// newcomer is refused.
    struct RelaySessions<V> {
        entries: HashMap<SocketAddr, RelayEntry<V>>,
        next_id: u64,
        max_total: usize,
        max_per_ip: usize,
    }

    impl<V: Clone> RelaySessions<V> {
        fn new(max_total: usize, max_per_ip: usize) -> Self {
            Self {
                entries: HashMap::new(),
                next_id: 0,
                max_total: max_total.max(1),
                max_per_ip: max_per_ip.max(1),
            }
        }

        fn len(&self) -> usize {
            self.entries.len()
        }

        fn get(&self, src: &SocketAddr) -> Option<V> {
            self.entries.get(src).and_then(|e| e.value.clone())
        }

        fn oldest_unreplied(&self, pick: impl Fn(&SocketAddr) -> bool) -> Option<SocketAddr> {
            self.entries
                .iter()
                .filter(|(k, e)| pick(k) && !e.replied.load(Ordering::Relaxed))
                .min_by_key(|(_, e)| e.id)
                .map(|(k, _)| *k)
        }

        fn evict(&mut self, src: &SocketAddr) {
            if let Some(e) = self.entries.remove(src) {
                if let Some(task) = e.task {
                    task.abort();
                }
            }
        }

        /// Let `src` in (it must not hold a session already), evicting a
        /// never-answered session when a limit is reached. `None`: refused,
        /// every session in the way has been answered by openvpn.
        fn admit(&mut self, src: SocketAddr) -> Option<Admitted> {
            let mut evicted = None;
            let same_ip = self.entries.keys().filter(|k| k.ip() == src.ip()).count();
            if same_ip >= self.max_per_ip {
                let victim = self.oldest_unreplied(|k| k.ip() == src.ip())?;
                self.evict(&victim);
                evicted = Some(victim);
            }
            if self.entries.len() >= self.max_total {
                let victim = self.oldest_unreplied(|_| true)?;
                self.evict(&victim);
                evicted = Some(victim);
            }
            self.next_id += 1;
            let replied = Arc::new(AtomicBool::new(false));
            self.entries.insert(
                src,
                RelayEntry {
                    id: self.next_id,
                    replied: replied.clone(),
                    value: None,
                    task: None,
                },
            );
            Some(Admitted {
                id: self.next_id,
                replied,
                evicted,
            })
        }

        /// Attach the session's value and task (if it is still there).
        fn set(&mut self, src: SocketAddr, id: u64, value: V, task: tokio::task::AbortHandle) {
            match self.entries.get_mut(&src) {
                Some(e) if e.id == id => {
                    e.value = Some(value);
                    e.task = Some(task);
                }
                _ => task.abort(),
            }
        }

        /// Forget session `id` of `src` (not a newer one from the same
        /// address).
        fn remove(&mut self, src: SocketAddr, id: u64) {
            if self.entries.get(&src).is_some_and(|e| e.id == id) {
                self.entries.remove(&src);
            }
        }
    }

    fn lock<T>(m: &StdMutex<T>) -> std::sync::MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }

    async fn udp_relay(
        public: Arc<UdpSocket>,
        helper: Arc<Helper>,
        max_sessions: usize,
        active: Arc<AtomicUsize>,
    ) -> Result<()> {
        let table = Arc::new(StdMutex::new(RelaySessions::<Arc<UdpSocket>>::new(
            max_sessions,
            MAX_SESSIONS_PER_IP,
        )));
        let mut buf = vec![0u8; 65_535];
        loop {
            let (n, src) = public.recv_from(&mut buf).await?;
            let existing = lock(&table).get(&src);
            let inner = match existing {
                Some(s) => s,
                None => {
                    let admitted = lock(&table).admit(src);
                    let Some(admitted) = admitted else {
                        continue;
                    };
                    if admitted.evicted.is_some() {
                        tracing::debug!("scallion openvpn: pushed out an unanswered udp relay session");
                    }
                    let sock = match helper.connect(TAG_UDP).await.and_then(|fd| {
                        let std_sock = std::net::UdpSocket::from(fd);
                        std_sock.set_nonblocking(true)?;
                        Ok(Arc::new(UdpSocket::from_std(std_sock)?))
                    }) {
                        Ok(sock) => sock,
                        Err(e) => {
                            warn!(err = %format!("{e:#}"), "scallion openvpn: no inner socket");
                            lock(&table).remove(src, admitted.id);
                            continue;
                        }
                    };
                    let task = tokio::spawn(udp_session(
                        sock.clone(),
                        public.clone(),
                        src,
                        admitted.replied.clone(),
                        table.clone(),
                        admitted.id,
                        active.clone(),
                    ));
                    let mut t = lock(&table);
                    t.set(src, admitted.id, sock.clone(), task.abort_handle());
                    active.store(t.len(), Ordering::Relaxed);
                    sock
                }
            };
            let _ = inner.send(&buf[..n]).await;
        }
    }

    /// openvpn's side of one UDP relay session: replies go back to `src`.
    /// Ends after [`PREAUTH_IDLE`] if openvpn never answered, after
    /// [`UDP_IDLE`] of silence once it has.
    async fn udp_session(
        back: Arc<UdpSocket>,
        public: Arc<UdpSocket>,
        src: SocketAddr,
        replied: Arc<AtomicBool>,
        table: Arc<StdMutex<RelaySessions<Arc<UdpSocket>>>>,
        id: u64,
        active: Arc<AtomicUsize>,
    ) {
        let mut b = vec![0u8; 65_535];
        loop {
            let idle = if replied.load(Ordering::Relaxed) {
                UDP_IDLE
            } else {
                PREAUTH_IDLE
            };
            match tokio::time::timeout(idle, back.recv(&mut b)).await {
                Ok(Ok(n)) => {
                    replied.store(true, Ordering::Relaxed);
                    if public.send_to(&b[..n], src).await.is_err() {
                        break;
                    }
                }
                _ => break,
            }
        }
        let mut t = lock(&table);
        t.remove(src, id);
        active.store(t.len(), Ordering::Relaxed);
    }

    /// Copy both ways until both sides are done, noting in `replied` when
    /// `inner` (openvpn) first sends anything. If it has sent nothing after
    /// `preauth`, both sides are dropped.
    async fn relay_watching_replies<C, I>(
        client: C,
        inner: I,
        replied: &AtomicBool,
        preauth: Duration,
    ) where
        C: AsyncRead + AsyncWrite + Unpin,
        I: AsyncRead + AsyncWrite + Unpin,
    {
        let (mut cr, mut cw) = tokio::io::split(client);
        let (mut ir, mut iw) = tokio::io::split(inner);
        let up = async {
            let _ = tokio::io::copy(&mut cr, &mut iw).await;
            let _ = iw.shutdown().await;
        };
        let down = async {
            let mut buf = vec![0u8; 16 * 1024];
            loop {
                let n = match ir.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                replied.store(true, Ordering::Relaxed);
                if cw.write_all(&buf[..n]).await.is_err() {
                    break;
                }
            }
            let _ = cw.shutdown().await;
        };
        let watchdog = async {
            tokio::time::sleep(preauth).await;
            if replied.load(Ordering::Relaxed) {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            _ = async { tokio::join!(up, down) } => {}
            _ = watchdog => {}
        }
    }

    async fn tcp_relay(
        listener: TcpListener,
        helper: Arc<Helper>,
        max_conns: usize,
        active: Arc<AtomicUsize>,
    ) -> Result<()> {
        let table = Arc::new(StdMutex::new(RelaySessions::<()>::new(
            max_conns,
            MAX_SESSIONS_PER_IP,
        )));
        loop {
            let (client, peer) = listener.accept().await?;
            let admitted = lock(&table).admit(peer);
            let Some(admitted) = admitted else {
                continue;
            };
            if admitted.evicted.is_some() {
                tracing::debug!("scallion openvpn: pushed out an unanswered tcp relay session");
            }
            let (helper, table2, active2) = (helper.clone(), table.clone(), active.clone());
            let replied = admitted.replied.clone();
            let id = admitted.id;
            let task = tokio::spawn(async move {
                if let Ok(fd) = helper.connect(TAG_TCP).await {
                    let std_stream = std::net::TcpStream::from(fd);
                    if std_stream.set_nonblocking(true).is_ok() {
                        if let Ok(inner) = tokio::net::TcpStream::from_std(std_stream) {
                            relay_watching_replies(client, inner, &replied, PREAUTH_IDLE).await;
                        }
                    }
                }
                let mut t = lock(&table2);
                t.remove(peer, id);
                active2.store(t.len(), Ordering::Relaxed);
            });
            let mut t = lock(&table);
            t.set(peer, id, (), task.abort_handle());
            active.store(t.len(), Ordering::Relaxed);
        }
    }

    /// `nobody` and its group, for dropping openvpn's privileges in root
    /// mode. `None` when not root (a rootless user namespace maps only one
    /// uid, so there is no other user to switch to).
    fn openvpn_run_as() -> Option<RunAs> {
        if unsafe { libc::geteuid() } != 0 {
            return None;
        }
        Some(RunAs::nobody(|g| {
            let Ok(name) = CString::new(g) else {
                return false;
            };
            !unsafe { libc::getgrnam(name.as_ptr()) }.is_null()
        }))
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
        // A newly dated revocation list, signed from the record of who is
        // revoked, before openvpn is given anything.
        refresh_crl(&pki)?;
        let run_as = openvpn_run_as();
        if run_as.is_none() {
            warn!(
                "scallion openvpn: not root, so openvpn keeps this user's rights inside its user namespace (it cannot switch to nobody)"
            );
        }
        // openvpn reads the revocation list again for every new connection.
        // As root it does that as `nobody`, which cannot enter the gateway
        // directory, so the list then lives in a directory of its own.
        let public_crl = match &run_as {
            Some(_) => {
                let dir = public_crl_dir(Path::new(PUBLIC_CRL_BASE), &opts.dir);
                prepare_public_crl_dir(&dir).context(
                    "prepare the directory openvpn reads the revocation list from after it drops to nobody",
                )?;
                Some(dir)
            }
            None => None,
        };
        // openvpn reads only these copies; the CA key stays in the PKI.
        let files = stage_openvpn_files(&pki, &openvpn_dir(&opts.dir), public_crl.as_deref())?;
        let crl_staged = StdMutex::new(crl_info(&pki)?);
        let conf = opts.dir.join("openvpn-server.conf");
        let text = openvpn_server_config(&ServerConfigInput {
            transport: opts.proto.transport(),
            inner_port: INNER_PORT,
            max_clients: opts.max_clients,
            ca: &files.ca,
            cert: &files.cert,
            key: &files.key,
            tls_crypt: &files.tls_crypt,
            crl: &files.crl.path,
            management: Some(&management_socket(&opts.dir)),
            run_as,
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
                // Circuit limits sized for the device limit: each device
                // is its own isolation key at this client.
                let run = crate::scallion_client::ClientRun::start_with_limits(
                    &client_dir(&opts.dir),
                    listen,
                    opts.paths.clone(),
                    crate::scallion_billing::UsageSource::Openvpn,
                    gateway_socks_limits(opts.max_clients),
                )
                .await?;
                let addr = run.local_addr();
                (addr, Some(tokio::spawn(run.run_until_stopped())))
            }
        };

        // A socket left by a gateway that died is not this openvpn's.
        let management = management_socket(&opts.dir);
        let _ = std::fs::remove_file(&management);
        let (mut helper_child, helper_sock, tun) = spawn_helper(&bin, &conf, opts.proto)?;
        // openvpn made the socket under its own umask; only the owner may use it.
        {
            use std::os::unix::fs::PermissionsExt;
            let mut found = false;
            for _ in 0..50 {
                if management.exists() {
                    found = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            if found {
                if let Err(e) = std::fs::set_permissions(&management, std::fs::Permissions::from_mode(0o600)) {
                    warn!(err = %e, "scallion openvpn: could not set the management socket to 0600");
                }
            } else {
                warn!("scallion openvpn: openvpn opened no management socket; `revoke` will not be able to end live sessions");
            }
        }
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
                        let (client, dst) = (tcp.local_addr().ip(), tcp.peer_addr());
                        tokio::spawn(async move { shim.serve_tcp(tcp, client, dst).await });
                    }
                    ipstack::IpStackStream::Udp(udp) => {
                        let (client, dst) = (udp.local_addr().ip(), udp.peer_addr());
                        tokio::spawn(async move { shim.serve_udp(udp, client, dst).await });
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
            "  Each device has circuits of its own. Cut one device off with `c0mpute scallion openvpn revoke --name <device>`."
        );
        println!(
            "  Issue a device profile with `c0mpute scallion openvpn profile --host <public name or address>`."
        );
        println!(
            "  `c0mpute scallion openvpn status` shows counters; stop with Ctrl-C or `c0mpute scallion openvpn stop`."
        );

        let write_status = |reason: Option<&str>| -> Result<()> {
            // One lock, released before the status is built.
            let crl = lock(&crl_staged).clone();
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
                // The revocation list openvpn is reading now.
                "crl": {
                    "staged": files.crl.path,
                    "number": crl.number,
                    "revoked": crl.revoked,
                    "sha256": crl.sha256,
                },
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
                    // A revocation made by `c0mpute scallion openvpn revoke`
                    // (another process) reaches openvpn here: the staged
                    // list is replaced by a rename and openvpn reads it for
                    // the next connection. If the list cannot be staged the
                    // gateway stops: it never serves on a list it knows is
                    // out of date.
                    let staged = sync_staged_crl(&pki, &files.crl).and_then(|(sha, _)| {
                        let reported = lock(&crl_staged).sha256.clone();
                        if reported != sha {
                            let now = crl_info(&pki)?;
                            // The record is written just before the list:
                            // report the list only once both agree.
                            if now.sha256 == sha {
                                info!(number = now.number, revoked = now.revoked, "scallion openvpn: new revocation list staged");
                                *lock(&crl_staged) = now;
                            }
                        }
                        Ok(())
                    });
                    if let Err(e) = staged {
                        break Err(anyhow!("could not stage the revocation list ({e:#}); the gateway stops (fail closed)"));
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
        let _ = std::fs::remove_file(management_socket(&opts.dir));
        if files.crl.public {
            // The list's directory outside the gateway directory (root mode).
            let _ = std::fs::remove_file(&files.crl.path);
            if let Some(dir) = files.crl.path.parent() {
                let _ = std::fs::remove_dir(dir);
            }
        }
        result
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn forwarding_that_is_already_on_needs_no_write() {
            use std::os::unix::fs::PermissionsExt;
            // Stands in for the read-only /proc/sys of a container.
            let path = std::env::temp_dir().join(format!("c0mpute-ip-forward-{}", std::process::id()));
            std::fs::write(&path, "1\n").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o444)).unwrap();
            let on = turn_on_forwarding(path.to_str().unwrap());
            std::fs::remove_file(&path).unwrap();
            assert!(on.is_ok(), "{on:?}");
            assert!(turn_on_forwarding("/nonexistent/ip_forward").is_err());
        }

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
        fn the_client_to_client_rule_is_iif_tun0_to_the_subnet_prohibit() {
            let (net, mask) = VPN_SUBNET;
            assert_eq!(u32::from(mask).count_ones(), 24);
            let m = prohibit_rule_msg(OPENVPN_TUN, net, 24, NO_CLIENT_TO_CLIENT_PRIORITY);
            let u16_at = |i: usize| u16::from_ne_bytes([m[i], m[i + 1]]);
            let u32_at = |i: usize| u32::from_ne_bytes([m[i], m[i + 1], m[i + 2], m[i + 3]]);
            // nlmsghdr
            assert_eq!(u32_at(0) as usize, m.len());
            assert_eq!(m.len() % 4, 0);
            assert_eq!(u16_at(4), RTM_NEWRULE);
            let flags = u16_at(6) as libc::c_int;
            for f in [libc::NLM_F_REQUEST, libc::NLM_F_ACK, libc::NLM_F_CREATE] {
                assert_ne!(flags & f, 0);
            }
            // fib_rule_hdr: AF_INET, dst_len 24, no src, action prohibit.
            assert_eq!(m[16], libc::AF_INET as u8);
            assert_eq!(m[17], 24);
            assert_eq!(m[18], 0);
            assert_eq!(m[23], FR_ACT_PROHIBIT);
            // Attributes.
            let mut attrs = HashMap::new();
            let mut i = 28;
            while i + 4 <= m.len() {
                let len = u16_at(i) as usize;
                attrs.insert(u16_at(i + 2), m[i + 4..i + len].to_vec());
                i += (len + 3) & !3;
            }
            assert_eq!(attrs[&FRA_DST], vec![10, 89, 0, 0]);
            assert_eq!(attrs[&FRA_IIFNAME], b"tun0\0".to_vec());
            assert_eq!(
                attrs[&FRA_PRIORITY],
                NO_CLIENT_TO_CLIENT_PRIORITY.to_ne_bytes().to_vec()
            );
            assert!(NO_CLIENT_TO_CLIENT_PRIORITY > 0 && NO_CLIENT_TO_CLIENT_PRIORITY < 32766);
        }

        fn addr(s: &str) -> SocketAddr {
            s.parse().unwrap()
        }

        #[test]
        fn relay_sessions_cap_each_source_ip() {
            let mut t = RelaySessions::<()>::new(32, MAX_SESSIONS_PER_IP);
            let mut ids = Vec::new();
            for port in 1..=4 {
                let a = t.admit(addr(&format!("203.0.113.5:{port}"))).unwrap();
                assert!(a.evicted.is_none());
                a.replied.store(true, Ordering::Relaxed);
                ids.push(a.id);
            }
            // A fifth from the same address: every one of its sessions was
            // answered, so it is refused; another address still gets in.
            assert!(t.admit(addr("203.0.113.5:5")).is_none());
            assert!(t.admit(addr("198.51.100.7:1")).is_some());
            assert_eq!(t.len(), 5);
            // The same address with an unanswered session: that one is
            // replaced, never an answered one.
            t.remove(addr("203.0.113.5:4"), ids[3]);
            let junk = t.admit(addr("203.0.113.5:6")).unwrap();
            assert!(junk.evicted.is_none());
            let next = t.admit(addr("203.0.113.5:7")).unwrap();
            assert_eq!(next.evicted, Some(addr("203.0.113.5:6")));
            assert_eq!(t.len(), 5);
        }

        #[test]
        fn a_full_relay_evicts_unanswered_sessions_first() {
            let mut t = RelaySessions::<()>::new(4, MAX_SESSIONS_PER_IP);
            // Two real clients (openvpn answered), two junk senders.
            for (i, ip) in ["192.0.2.1", "192.0.2.2"].iter().enumerate() {
                let a = t.admit(addr(&format!("{ip}:{}", 1000 + i))).unwrap();
                a.replied.store(true, Ordering::Relaxed);
            }
            t.admit(addr("198.51.100.1:1")).unwrap();
            t.admit(addr("198.51.100.2:1")).unwrap();
            // A flood of new junk sources only ever pushes out junk, oldest
            // first; the answered sessions survive.
            let n = t.admit(addr("198.51.100.3:1")).unwrap();
            assert_eq!(n.evicted, Some(addr("198.51.100.1:1")));
            for i in 4..50 {
                let a = t.admit(addr(&format!("198.51.100.{i}:1"))).unwrap();
                assert!(a.evicted.is_some_and(|e| e.ip().to_string().starts_with("198.51.100.")));
            }
            assert_eq!(t.len(), 4);
            assert!(t.entries.contains_key(&addr("192.0.2.1:1000")));
            assert!(t.entries.contains_key(&addr("192.0.2.2:1001")));
            // Full of answered sessions: refused.
            let mut full = RelaySessions::<()>::new(1, MAX_SESSIONS_PER_IP);
            full.admit(addr("192.0.2.9:1"))
                .unwrap()
                .replied
                .store(true, Ordering::Relaxed);
            assert!(full.admit(addr("198.51.100.200:1")).is_none());
            // A stale removal never touches a newer session from the same
            // address.
            let mut t = RelaySessions::<()>::new(4, MAX_SESSIONS_PER_IP);
            let first = t.admit(addr("192.0.2.3:9")).unwrap();
            t.remove(addr("192.0.2.3:9"), first.id);
            let second = t.admit(addr("192.0.2.3:9")).unwrap();
            t.remove(addr("192.0.2.3:9"), first.id);
            assert_eq!(t.len(), 1);
            t.remove(addr("192.0.2.3:9"), second.id);
            assert_eq!(t.len(), 0);
        }

        #[tokio::test]
        async fn a_relay_openvpn_never_answers_is_dropped_quickly() {
            // openvpn silent: the relay gives up after the pre-auth window.
            let (client, mut app) = tokio::io::duplex(1024);
            let (inner, _openvpn) = tokio::io::duplex(1024);
            let replied = AtomicBool::new(false);
            let started = std::time::Instant::now();
            tokio::time::timeout(
                Duration::from_secs(2),
                relay_watching_replies(client, inner, &replied, Duration::from_millis(100)),
            )
            .await
            .expect("dropped after the pre-auth window");
            assert!(started.elapsed() >= Duration::from_millis(100));
            assert!(!replied.load(Ordering::Relaxed));
            let mut b = [0u8; 1];
            assert_eq!(app.read(&mut b).await.unwrap(), 0, "client side closed");
            // openvpn answers: the session outlives the window.
            let (client, mut app) = tokio::io::duplex(1024);
            let (inner, mut openvpn) = tokio::io::duplex(1024);
            let replied = Arc::new(AtomicBool::new(false));
            let r2 = replied.clone();
            let task = tokio::spawn(async move {
                relay_watching_replies(client, inner, &r2, Duration::from_millis(100)).await
            });
            openvpn.write_all(b"hi").await.unwrap();
            let mut got = [0u8; 2];
            app.read_exact(&mut got).await.unwrap();
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(replied.load(Ordering::Relaxed));
            assert!(!task.is_finished(), "an answered session stays up");
            app.write_all(b"ok").await.unwrap();
            openvpn.read_exact(&mut got).await.unwrap();
            assert_eq!(&got, b"ok");
            drop(app);
            drop(openvpn);
            task.await.unwrap();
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
        // The tls-crypt key rides in the device's profile (and only there).
        let tc = static_key_block(&std::fs::read_to_string(dir.join(TLS_CRYPT)).unwrap()).unwrap();
        assert!(profile.contains(&format!("<tls-crypt>\n{tc}\n</tls-crypt>\n")));
        assert_eq!(profile.matches("<tls-crypt>").count(), 1);
        #[cfg(unix)]
        {
            for f in [CA_KEY, SERVER_KEY, CA_CERT, SERVER_CERT, TLS_CRYPT, META, ISSUED, CRL] {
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

    #[test]
    fn tls_crypt_keys_are_well_formed_and_checked() {
        let k = new_static_key();
        let block = static_key_block(&k).unwrap();
        assert_eq!(block.lines().count(), 18);
        assert_ne!(static_key_block(&new_static_key()).unwrap(), block, "random");
        for bad in [
            k.replace(STATIC_KEY_END, ""),
            k.replacen('0', "z", 1).replacen('1', "z", 1).replacen('a', "z", 1),
            format!("{k}\nremote evil.example 1194\n"),
            String::new(),
        ] {
            assert!(static_key_block(&bad).is_err(), "{bad:?}");
        }
        // A PKI made before tls-crypt existed gets a key on next load.
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("pki");
        load_or_create_pki(&dir).unwrap();
        std::fs::remove_file(dir.join(TLS_CRYPT)).unwrap();
        load_or_create_pki(&dir).unwrap();
        assert!(static_key_block(&std::fs::read_to_string(dir.join(TLS_CRYPT)).unwrap()).is_ok());
    }

    #[test]
    fn openvpn_reads_a_directory_without_the_ca_key() {
        use c0mpute_net::scallion_openvpn::{ServerConfigInput, openvpn_server_config};
        let tmp = tempfile::tempdir().unwrap();
        let gw = tmp.path().join("gw");
        let pki = load_or_create_pki(&pki_dir(&gw)).unwrap();
        // A stray file (say, a CA key from an older layout) is cleared out.
        std::fs::create_dir_all(openvpn_dir(&gw)).unwrap();
        std::fs::write(openvpn_dir(&gw).join(CA_KEY), b"old").unwrap();
        let files = stage_openvpn_files(&pki, &openvpn_dir(&gw), None).unwrap();
        let mut names: Vec<String> = std::fs::read_dir(&files.dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, [CA_CERT, CRL, SERVER_CERT, SERVER_KEY, TLS_CRYPT]);
        assert_eq!(files.crl.path, files.dir.join(CRL));
        assert!(!files.crl.public);
        let ca_key = std::fs::read(pki_dir(&gw).join(CA_KEY)).unwrap();
        for f in &names {
            assert_ne!(std::fs::read(files.dir.join(f)).unwrap(), ca_key, "{f}");
        }
        #[cfg(unix)]
        {
            assert_eq!(mode(&files.dir), 0o700);
            for f in &names {
                assert_eq!(mode(&files.dir.join(f)), 0o600, "{f}");
            }
            assert_eq!(mode(&pki_dir(&gw).join(CA_KEY)), 0o600);
        }
        let cfg = openvpn_server_config(&ServerConfigInput {
            transport: GatewayProto::Udp.transport(),
            inner_port: INNER_PORT,
            max_clients: DEFAULT_MAX_CLIENTS,
            ca: &files.ca,
            cert: &files.cert,
            key: &files.key,
            tls_crypt: &files.tls_crypt,
            crl: &files.crl.path,
            management: None,
            run_as: None,
        })
        .unwrap();
        assert!(
            cfg.contains(&format!("crl-verify \"{}\"\n", files.crl.path.display())),
            "the server checks the staged revocation list"
        );
        assert!(!cfg.contains("ca.key"), "no CA key path in the server config");
        assert!(
            !cfg.contains(pki_dir(&gw).to_str().unwrap()),
            "nothing from the PKI directory"
        );
        assert!(cfg.contains("tls-crypt "));
    }

    /// Whether `cert_pem` is accepted as a client certificate under `pki`'s
    /// CA when the revocation list `crl_pem` is enforced: the check
    /// OpenVPN's TLS library makes with `crl-verify`, done here with
    /// webpki (signature of the list against the stored CA included).
    fn accepted_with_crl(pki: &Pki, cert_pem: &str, crl_pem: &str) -> std::result::Result<(), webpki::Error> {
        use rustls_pki_types::{CertificateDer, UnixTime};
        let ca_der = CertificateDer::from(pem_body(&pki.ca_cert_pem));
        let anchor = webpki::anchor_from_trusted_cert(&ca_der).unwrap();
        let crl_der = pem_body(crl_pem);
        let crl: webpki::CertRevocationList<'_> =
            webpki::BorrowedCertRevocationList::from_der(&crl_der)?.into();
        let crls = [&crl];
        let revocation = webpki::RevocationOptionsBuilder::new(&crls)
            .unwrap()
            .with_depth(webpki::RevocationCheckDepth::EndEntity)
            .with_status_policy(webpki::UnknownStatusPolicy::Deny)
            .with_expiration_policy(webpki::ExpirationPolicy::Enforce)
            .build();
        let der = CertificateDer::from(pem_body(cert_pem));
        let ee = webpki::EndEntityCert::try_from(&der).unwrap();
        ee.verify_for_usage(
            webpki::ALL_VERIFICATION_ALGS,
            &[anchor],
            &[],
            UnixTime::now(),
            webpki::KeyUsage::client_auth(),
            Some(revocation),
            None,
        )
        .map(|_| ())
    }

    fn crl_pem(pki: &Pki) -> String {
        std::fs::read_to_string(pki.dir.join(CRL)).unwrap()
    }

    #[test]
    fn a_new_pki_has_an_empty_signed_revocation_list() {
        let tmp = tempfile::tempdir().unwrap();
        let pki = load_or_create_pki(&tmp.path().join("pki")).unwrap();
        let pem = crl_pem(&pki);
        assert!(pem.starts_with("-----BEGIN X509 CRL-----"), "{pem}");
        let info = crl_info(&pki).unwrap();
        assert_eq!((info.number, info.revoked), (1, 0));
        assert!(revoked_devices(&pki).unwrap().is_empty());
        // Signed by this CA and in date: a device is accepted against it.
        let (device, _) = issue_device(&pki, "phone", 30).unwrap();
        accepted_with_crl(&pki, &device.certificate_pem, &pem).expect("nothing revoked yet");
        // Another gateway's list says nothing about this gateway's devices:
        // with unknown status denied, the device is refused, not let in.
        let other = load_or_create_pki(&tmp.path().join("other")).unwrap();
        assert!(accepted_with_crl(&pki, &device.certificate_pem, &crl_pem(&other)).is_err());
        // A PKI made before revocation existed gets a list on next load.
        std::fs::remove_file(pki.dir.join(CRL)).unwrap();
        load_or_create_pki(&pki.dir).unwrap();
        accepted_with_crl(&pki, &device.certificate_pem, &crl_pem(&pki)).unwrap();
        // The list holds no key material.
        let ca_key = std::fs::read_to_string(pki.dir.join(CA_KEY)).unwrap();
        let body: String = ca_key.lines().filter(|l| !l.starts_with("-----")).collect();
        assert!(!crl_pem(&pki).lines().collect::<String>().contains(&body));
    }

    #[test]
    fn ending_a_session_names_one_device_and_nothing_else() {
        assert_eq!(kill_command("phone").unwrap(), "kill scallion-device-phone\n");
        assert_eq!(kill_command("work-laptop-2").unwrap(), "kill scallion-device-work-laptop-2\n");
        // Nothing that is not a device name reaches the command line.
        for bad in ["", "phone\nkill laptop", "phone laptop", "*", "Phone", "a/b", "phone\r", "signal SIGTERM"] {
            assert!(kill_command(bad).is_err(), "{bad:?} was accepted");
        }
        assert_eq!(device_common_name("phone").unwrap(), "scallion-device-phone");
        let dir = Path::new("/home/op/.local/share/c0mpute/scallion-openvpn");
        assert_eq!(management_socket(dir), dir.join("openvpn-mgmt.sock"));
    }

    #[test]
    fn revoke_says_plainly_what_happened_to_live_sessions() {
        assert_eq!(revoke_report(&Ok(SessionsEnded::Ended(1))), "revoked; 1 live session ended");
        assert_eq!(revoke_report(&Ok(SessionsEnded::Ended(2))), "revoked; 2 live sessions ended");
        assert_eq!(revoke_report(&Ok(SessionsEnded::None)), "revoked; no live session");
        assert_eq!(
            revoke_report(&Err(anyhow::anyhow!("OpenVPN did not answer within 5 s"))),
            "revoked; could not end the live session: OpenVPN did not answer within 5 s, restart the gateway"
        );
    }

    #[test]
    fn openvpns_answer_to_kill_is_read_exactly() {
        use SessionsEnded::Ended;
        let p = |l: &str| parse_kill_reply(l, "phone");
        // The greeting, notifications and blank lines are not the answer.
        assert_eq!(p(">INFO:OpenVPN Management Interface Version 5 -- type 'help' for more info").unwrap(), None);
        assert_eq!(p(">CLIENT:ESTABLISHED,3").unwrap(), None);
        assert_eq!(p("\r\n").unwrap(), None);
        assert_eq!(p("SUCCESS: common name 'scallion-device-phone' found, 1 client(s) killed\r\n").unwrap(), Some(Ended(1)));
        assert_eq!(p("SUCCESS: common name 'scallion-device-phone' found, 2 client(s) killed").unwrap(), Some(Ended(2)));
        assert_eq!(p("SUCCESS: common name 'scallion-device-phone' found, 0 client(s) killed").unwrap(), Some(SessionsEnded::None));
        assert_eq!(p("ERROR: common name 'scallion-device-phone' not found").unwrap(), Some(SessionsEnded::None));
        // Anything else is an error, never read as done.
        assert!(p("SUCCESS: common name 'scallion-device-laptop' found, 1 client(s) killed").is_err());
        assert!(p("ERROR: common name 'scallion-device-laptop' not found").is_err());
        assert!(p("ERROR: unknown command, enter 'help' for more options").is_err());
        assert!(p("SUCCESS: common name 'scallion-device-phone' found").is_err());
        assert!(p("SUCCESS: pid=1234").is_err());
        assert!(p("garbage").is_err());
    }

    /// The whole exchange against a stand-in for OpenVPN on a real Unix socket.
    #[cfg(unix)]
    #[test]
    fn a_device_session_is_ended_over_the_management_socket() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::net::UnixListener;
        use std::time::Duration;
        let tmp = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(management_socket(tmp.path())).unwrap();
        let server = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for answer in [
                "SUCCESS: common name 'scallion-device-phone' found, 1 client(s) killed\r\n",
                "ERROR: common name 'scallion-device-phone' not found\r\n",
                "ERROR: unknown command, enter 'help' for more options\r\n",
            ] {
                let (mut s, _) = listener.accept().unwrap();
                s.write_all(b">INFO:OpenVPN Management Interface Version 5 -- type 'help' for more info\r\n").unwrap();
                let mut line = String::new();
                BufReader::new(s.try_clone().unwrap()).read_line(&mut line).unwrap();
                seen.push(line);
                s.write_all(answer.as_bytes()).unwrap();
            }
            seen
        });
        let t = Duration::from_secs(5);
        assert_eq!(end_device_sessions(tmp.path(), "phone", t).unwrap(), SessionsEnded::Ended(1));
        assert_eq!(end_device_sessions(tmp.path(), "phone", t).unwrap(), SessionsEnded::None);
        assert!(end_device_sessions(tmp.path(), "phone", t).is_err());
        assert_eq!(server.join().unwrap(), vec!["kill scallion-device-phone\n"; 3]);
        // No gateway (no socket): an error that says so, not a hang.
        let empty = tempfile::tempdir().unwrap();
        let err = end_device_sessions(empty.path(), "phone", t).unwrap_err();
        assert!(format!("{err:#}").contains("management socket"), "{err:#}");
        assert!(end_device_sessions(tmp.path(), "phone\nkill x", t).is_err());
    }

    /// The namespace helper stops `openvpn` with this before it exits.
    #[cfg(target_os = "linux")]
    #[test]
    fn terminate_asks_first_and_kills_what_does_not_listen() {
        use std::os::unix::process::ExitStatusExt;
        use std::process::Command;
        use std::time::Duration;
        let mut polite = Command::new("sleep").arg("60").spawn().unwrap();
        let pid = polite.id();
        let stopper = std::thread::spawn(move || linux::terminate(pid, Duration::from_secs(10)));
        assert_eq!(polite.wait().unwrap().signal(), Some(libc::SIGTERM));
        stopper.join().unwrap();

        let mut deaf = Command::new("sh")
            .args(["-c", "trap '' TERM; while :; do sleep 0.1; done"])
            .spawn()
            .unwrap();
        // Let the shell set its trap before it is asked to stop.
        std::thread::sleep(Duration::from_millis(500));
        let pid = deaf.id();
        let started = std::time::Instant::now();
        let stopper = std::thread::spawn(move || linux::terminate(pid, Duration::from_millis(600)));
        assert_eq!(deaf.wait().unwrap().signal(), Some(libc::SIGKILL));
        assert!(started.elapsed() >= Duration::from_millis(550), "killed before the grace period was over");
        stopper.join().unwrap();
    }

    /// Found with a real gateway (2026-12-22): `profile --host <private
    /// address>` was refused, but only after the certificate had been
    /// issued, so `devices` listed a device nobody had a profile for.
    #[test]
    fn a_profile_that_cannot_be_written_issues_no_certificate() {
        let tmp = tempfile::tempdir().unwrap();
        let pki = load_or_create_pki(&tmp.path().join("pki")).unwrap();
        for host in ["10.199.77.1", "192.168.1.5", "gw.local", "gateway"] {
            let refused = issue_device_profile(&pki, "phone", 30, host, 1194, GatewayProto::Udp);
            assert!(refused.is_err(), "{host} was accepted");
        }
        assert!(issue_device_profile(&pki, "phone", 30, "gw.example.org", 0, GatewayProto::Udp).is_err());
        assert!(issued_devices(&pki).is_empty(), "a refused profile left an issued certificate behind");
        let (text, record) = issue_device_profile(&pki, "phone", 30, "gw.example.org", 1194, GatewayProto::Udp).unwrap();
        assert!(text.contains("remote gw.example.org 1194"));
        assert_eq!(record.name, "phone");
        assert_eq!(issued_devices(&pki).len(), 1);
    }

    #[test]
    fn revoking_a_device_cuts_off_that_device_only_and_a_new_profile_works() {
        let tmp = tempfile::tempdir().unwrap();
        let pki = load_or_create_pki(&tmp.path().join("pki")).unwrap();
        let (phone, phone_rec) = issue_device(&pki, "phone", 30).unwrap();
        let (laptop, laptop_rec) = issue_device(&pki, "laptop", 30).unwrap();
        let before = crl_info(&pki).unwrap();

        let done = revoke_device(&pki, "phone").unwrap();
        assert_eq!(done.serials, vec![phone_rec.serial.clone()]);
        assert_eq!((done.crl.number, done.crl.revoked), (before.number + 1, 1));
        assert_ne!(done.crl.sha256, before.sha256);
        assert_eq!(done.crl, crl_info(&pki).unwrap());
        let pem = crl_pem(&pki);
        assert_eq!(
            accepted_with_crl(&pki, &phone.certificate_pem, &pem),
            Err(webpki::Error::CertRevoked),
            "the revoked device is refused"
        );
        accepted_with_crl(&pki, &laptop.certificate_pem, &pem).expect("the other device still connects");

        // The listing shows both, one revoked.
        let list = device_list(&pki).unwrap();
        let state = |n: &str| list.iter().find(|d| d.name == n).unwrap();
        assert_eq!((state("phone").state, state("phone").revoked), ("revoked", true));
        assert!(state("phone").revoked_unix.is_some());
        assert_eq!((state("laptop").state, state("laptop").revoked), ("active", false));
        assert_eq!(state("laptop").serial, laptop_rec.serial);

        // Revoking again changes nothing and signs nothing new.
        let again = revoke_device(&pki, "phone").unwrap();
        assert!(again.serials.is_empty());
        assert_eq!(again.crl, done.crl);
        // An unknown or malformed name is an error, and revokes nothing.
        assert!(revoke_device(&pki, "tablet").is_err());
        assert!(revoke_device(&pki, "Bad Name").is_err());
        assert_eq!(crl_info(&pki).unwrap(), done.crl);

        // A new profile for the revoked name: a new serial, accepted. The
        // old certificate stays refused.
        let (phone2, phone2_rec) = issue_device(&pki, "phone", 30).unwrap();
        assert_ne!(phone2_rec.serial, phone_rec.serial);
        let pem = crl_pem(&pki);
        accepted_with_crl(&pki, &phone2.certificate_pem, &pem).expect("the re-issued profile works");
        assert_eq!(accepted_with_crl(&pki, &phone.certificate_pem, &pem), Err(webpki::Error::CertRevoked));
        let list = device_list(&pki).unwrap();
        let phones: Vec<&str> = list.iter().filter(|d| d.name == "phone").map(|d| d.state).collect();
        assert_eq!(phones, ["revoked", "active"]);
        // Revoking the name again takes the new one too; the laptop stays.
        let third = revoke_device(&pki, "phone").unwrap();
        assert_eq!(third.serials, vec![phone2_rec.serial.clone()]);
        assert_eq!(third.crl.revoked, 2);
        let pem = crl_pem(&pki);
        for cert in [&phone, &phone2] {
            assert_eq!(accepted_with_crl(&pki, &cert.certificate_pem, &pem), Err(webpki::Error::CertRevoked));
        }
        accepted_with_crl(&pki, &laptop.certificate_pem, &pem).unwrap();

        // `serve` signs the list again at start: same revocations, a higher
        // number. And a list file that was lost or emptied is rebuilt from
        // the record, never treated as "nobody is revoked".
        std::fs::remove_file(pki.dir.join(CRL)).unwrap();
        let fresh = refresh_crl(&pki).unwrap();
        assert_eq!((fresh.number, fresh.revoked), (third.crl.number + 1, 2));
        assert_eq!(accepted_with_crl(&pki, &phone.certificate_pem, &crl_pem(&pki)), Err(webpki::Error::CertRevoked));
        // A damaged record stops everything rather than un-revoking.
        std::fs::write(pki.dir.join(REVOKED), b"{ not json").unwrap();
        assert!(refresh_crl(&pki).is_err());
        assert!(revoke_device(&pki, "laptop").is_err());
        assert!(device_list(&pki).is_err());
        #[cfg(unix)]
        assert_eq!(mode(&pki.dir.join(CRL)), 0o600);
    }

    #[test]
    fn a_revocation_reaches_the_staged_list_by_an_atomic_replace() {
        // What a running `serve` does on its one-second tick after another
        // process ran `revoke`: the staged copy becomes the new list.
        let tmp = tempfile::tempdir().unwrap();
        let gw = tmp.path().join("gw");
        let pki = load_or_create_pki(&pki_dir(&gw)).unwrap();
        let (phone, _) = issue_device(&pki, "phone", 30).unwrap();
        let files = stage_openvpn_files(&pki, &openvpn_dir(&gw), None).unwrap();
        let staged = || std::fs::read_to_string(&files.crl.path).unwrap();
        accepted_with_crl(&pki, &phone.certificate_pem, &staged()).unwrap();
        let (sha, changed) = sync_staged_crl(&pki, &files.crl).unwrap();
        assert!(!changed, "nothing to do while the list is the same");
        assert_eq!(sha, crl_info(&pki).unwrap().sha256);
        #[cfg(unix)]
        let inode_before = {
            use std::os::unix::fs::MetadataExt;
            std::fs::metadata(&files.crl.path).unwrap().ino()
        };

        let done = revoke_device(&pki, "phone").unwrap();
        // Until the gateway's next tick the staged copy is the old list.
        accepted_with_crl(&pki, &phone.certificate_pem, &staged()).unwrap();
        let (sha, changed) = sync_staged_crl(&pki, &files.crl).unwrap();
        assert!(changed);
        assert_eq!(sha, done.crl.sha256, "the hash `revoke` waits to see in the gateway's status");
        assert_eq!(accepted_with_crl(&pki, &phone.certificate_pem, &staged()), Err(webpki::Error::CertRevoked));
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_ne!(
                std::fs::metadata(&files.crl.path).unwrap().ino(),
                inode_before,
                "replaced by a rename, not rewritten in place"
            );
            assert_eq!(mode(&files.crl.path), 0o600);
            assert!(!files.dir.join("crl.tmp").exists(), "no temporary file left");
        }
        // The staged directory still holds no CA key.
        assert!(!files.dir.join(CA_KEY).exists());
        // A PKI list that is missing or not a list is an error (the gateway
        // stops), and the staged copy is left as it was.
        let good = staged();
        std::fs::write(pki.dir.join(CRL), b"").unwrap();
        assert!(sync_staged_crl(&pki, &files.crl).is_err());
        std::fs::remove_file(pki.dir.join(CRL)).unwrap();
        assert!(sync_staged_crl(&pki, &files.crl).is_err());
        assert_eq!(staged(), good);
    }

    #[cfg(unix)]
    #[test]
    fn as_root_the_list_is_staged_where_nobody_can_read_it_and_nothing_else_is() {
        use std::os::unix::fs::PermissionsExt;
        // Root mode: openvpn reads the list again as `nobody` after it
        // dropped privileges. The list goes to a directory of its own
        // (0755) with mode 0644; keys stay 0600 in the 0700 directory.
        let tmp = tempfile::tempdir().unwrap();
        let gw = tmp.path().join("gw");
        let pki = load_or_create_pki(&pki_dir(&gw)).unwrap();
        let base = tmp.path().join("run");
        let dir = public_crl_dir(&base, &gw);
        assert_eq!(dir.parent(), Some(base.as_path()));
        assert_ne!(dir, public_crl_dir(&base, &tmp.path().join("other-gw")), "one directory per gateway");
        prepare_public_crl_dir(&dir).unwrap();
        let files = stage_openvpn_files(&pki, &openvpn_dir(&gw), Some(&dir)).unwrap();
        assert!(files.crl.public);
        assert_eq!(files.crl.path, dir.join(CRL));
        assert_eq!(mode(&base), 0o755);
        assert_eq!(mode(&dir), 0o755);
        assert_eq!(mode(&files.crl.path), 0o644);
        assert_eq!(std::fs::read(&files.crl.path).unwrap(), std::fs::read(pki.dir.join(CRL)).unwrap());
        // Only the list is public.
        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, [CRL]);
        assert!(!files.dir.join(CRL).exists(), "no second, stale copy next to the keys");
        assert_eq!(mode(&files.dir), 0o700);
        assert_eq!(mode(&files.key), 0o600);
        // A revocation replaces it with the same mode.
        issue_device(&pki, "phone", 30).unwrap();
        revoke_device(&pki, "phone").unwrap();
        assert!(sync_staged_crl(&pki, &files.crl).unwrap().1);
        assert_eq!(mode(&files.crl.path), 0o644);
        // A list whose mode was tightened by hand is put right.
        std::fs::set_permissions(&files.crl.path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(sync_staged_crl(&pki, &files.crl).unwrap().1);
        assert_eq!(mode(&files.crl.path), 0o644);
        // A symlink where the directory should be is refused.
        let trap = tmp.path().join("run2");
        std::fs::create_dir(&trap).unwrap();
        let link = trap.join("abc");
        std::os::unix::fs::symlink(tmp.path(), &link).unwrap();
        assert!(prepare_public_crl_dir(&link).is_err());
        assert!(owns_pki(&pki));
    }

    /// The same question put to OpenSSL, the TLS library a stock `openvpn`
    /// is usually built with: `openssl verify -crl_check` with the CA and
    /// the list. Linux only, like the gateway. Skipped (with a note) where
    /// there is no `openssl` binary.
    #[cfg(target_os = "linux")]
    #[test]
    fn openssl_accepts_the_list_and_refuses_only_the_revoked_certificate() {
        let have_openssl = std::process::Command::new("openssl")
            .arg("version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !have_openssl {
            eprintln!("skipped: no `openssl` binary on this host");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let pki = load_or_create_pki(&tmp.path().join("pki")).unwrap();
        let (phone, _) = issue_device(&pki, "phone", 30).unwrap();
        let (laptop, _) = issue_device(&pki, "laptop", 30).unwrap();
        let cert_file = |name: &str, pem: &str| {
            let path = tmp.path().join(name);
            std::fs::write(&path, pem).unwrap();
            path
        };
        let phone_crt = cert_file("phone.crt", &phone.certificate_pem);
        let laptop_crt = cert_file("laptop.crt", &laptop.certificate_pem);
        let verify = |cert: &Path| {
            let out = std::process::Command::new("openssl")
                .args(["verify", "-crl_check", "-purpose", "sslclient", "-CAfile"])
                .arg(pki.dir.join(CA_CERT))
                .arg("-CRLfile")
                .arg(pki.dir.join(CRL))
                .arg(cert)
                .output()
                .unwrap();
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            (out.status.success(), text)
        };
        // The empty list: OpenSSL reads it, checks its signature against
        // the CA, and accepts both devices.
        for cert in [&phone_crt, &laptop_crt] {
            let (ok, text) = verify(cert);
            assert!(ok, "accepted with the empty list: {text}");
        }
        revoke_device(&pki, "phone").unwrap();
        let (ok, text) = verify(&phone_crt);
        assert!(!ok && text.contains("certificate revoked"), "{text}");
        let (ok, text) = verify(&laptop_crt);
        assert!(ok, "the other device: {text}");
        // Issued again: accepted; the old certificate stays revoked.
        let (again, _) = issue_device(&pki, "phone", 30).unwrap();
        let (ok, text) = verify(&cert_file("phone2.crt", &again.certificate_pem));
        assert!(ok, "the re-issued profile: {text}");
        assert!(!verify(&phone_crt).0);
        // The list as OpenSSL prints it: issued by this CA, a far "next
        // update", and one revoked serial.
        let out = std::process::Command::new("openssl")
            .args(["crl", "-noout", "-text", "-in"])
            .arg(pki.dir.join(CRL))
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success(), "{text}");
        assert!(text.contains("c0mpute Scallion OpenVPN gateway CA"), "{text}");
        assert_eq!(text.matches("Serial Number:").count(), 1, "{text}");
    }

    fn pem_body(pem: &str) -> Vec<u8> {
        use base64::Engine;
        let b64: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
        base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap()
    }
}
