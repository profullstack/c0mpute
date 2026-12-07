//! `rtc-relay` role (DIP 0053): a TURN/STUN relay for calls, run by coturn
//! under this node's supervision.
//!
//! What the node does:
//!
//! * Supervises `turnserver` (coturn) with a config it writes itself:
//!   `use-auth-secret` with one per-node static secret, the public UDP/TCP
//!   listening port, a bounded relay port range, per-session and total
//!   bandwidth caps, per-user and total allocation quotas, and every
//!   private, loopback, link-local (cloud metadata), CGNAT, multicast and
//!   reserved peer range denied ([`DENIED_PEER_RANGES`]). No TCP relay, no CLI, no open relay: every
//!   allocation needs a credential minted from the secret.
//! * Never sends the secret anywhere. It is derived on both sides from an
//!   X25519 agreement: the node holds its own key (`rtc-relay/node.key`) and
//!   the site's public key (`[rtc_relay] site_key`); c0mpute.com holds the
//!   site's private key and reads the node's public key from its capability
//!   ad. `HKDF(X25519(node, site))` is the same 32 bytes on both ends
//!   ([`relay_secret`], [`site_relay_secret`]), so the site mints TURN REST
//!   credentials for this relay without the node ever handing the secret over.
//! * Advertises `c0mpute:role:rtc-relay` only while coturn runs and answers a
//!   STUN binding request on its port, and puts health and capacity
//!   (allocations, bandwidth, host, ports, its public key) in the `rtc_relay`
//!   field of its capability ad ([`attach`]).
//! * Reads coturn's per-session usage lines and, once a minute, signs one
//!   [`CallRelayReceipt`] per account it relayed for and gossips it on
//!   `c0mpute/jobs/call.relay`, like `live.relay` does per stream. Accounts
//!   appear in receipts only as a tag keyed by the relay secret
//!   ([`account_tag`]), so the gossip does not say who called.
//!
//! Off by default: the operator adds the role (`c0mpute rtc-relay on`).

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use tracing::{debug, info, warn};
use x25519_dalek::{PublicKey, StaticSecret};

/// Capability tag while the relay is healthy.
pub const ROLE_TAG: &str = "c0mpute:role:rtc-relay";
/// Billing kind / workload type receipts are credited under.
pub const WORKLOAD: &str = "call.relay";
/// `t` of a [`CallRelayReceipt`] on the wire.
pub const RECEIPT_TAG: &str = "call_relay";
/// Field of the capability ad's `hardware` blob.
pub const AD_FIELD: &str = "rtc_relay";
/// One receipt per account per relay per this many seconds.
pub const EPOCH_SECS: u64 = 60;
/// Receipts for epochs older than this many epochs are dropped.
pub const MAX_EPOCH_AGE: u64 = 10;
/// Credential lifetime when the caller does not ask (seconds).
pub const DEFAULT_TTL_SECS: u64 = 600;
/// Longest credential lifetime anyone may mint (seconds).
pub const MAX_TTL_SECS: u64 = 3600;
/// Highest per-session cap a node may configure, kbit/s.
pub const MAX_SESSION_KBPS: u32 = 20_000;
/// Highest per-user allocation quota a node may configure.
pub const MAX_USER_QUOTA: u32 = 8;
/// HKDF salt of the relay secret.
const SECRET_SALT: &[u8] = b"c0mpute-rtc-relay-v1";
const SIGNING_DOMAIN: &str = "c0mpute-call-relay-receipt-v1";
/// Where `c0mpute rtc-relay on` fetches the site's public key.
pub const SITE_KEY_PATH: &str = "api/v1/rtc/relay-key";
/// The relay is unhealthy when its last good STUN check is older than this.
const HEALTH_WINDOW_SECS: u64 = 180;

/// Peer ranges coturn must never relay to: unspecified, private (RFC 1918),
/// CGNAT, loopback, link-local (169.254.169.254 cloud metadata included),
/// IETF and documentation ranges, benchmarking, multicast and reserved, and
/// the IPv6 equivalents (ULA covers fd00:ec2::254). The list coturn's own
/// sample config recommends, plus `0.0.0.0/8`.
///
/// Never `::` (or any range bounded by it): coturn treats an all-zero bound
/// as "no bound", so `denied-peer-ip=::` denies every peer, IPv4 included,
/// and every relayed packet fails with `403 Forbidden IP`. coturn already
/// refuses the unspecified address (and loopback) as a peer on its own.
pub const DENIED_PEER_RANGES: &[&str] = &[
    "0.0.0.0-0.255.255.255",
    "10.0.0.0-10.255.255.255",
    "100.64.0.0-100.127.255.255",
    "127.0.0.0-127.255.255.255",
    "169.254.0.0-169.254.255.255",
    "172.16.0.0-172.31.255.255",
    "192.0.0.0-192.0.0.255",
    "192.0.2.0-192.0.2.255",
    "192.88.99.0-192.88.99.255",
    "192.168.0.0-192.168.255.255",
    "198.18.0.0-198.19.255.255",
    "198.51.100.0-198.51.100.255",
    "203.0.113.0-203.0.113.255",
    "224.0.0.0-255.255.255.255",
    "::1",
    "64:ff9b::-64:ff9b::ffff:ffff",
    "::ffff:0.0.0.0-::ffff:255.255.255.255",
    "100::-100::ffff:ffff:ffff:ffff",
    "2001::-2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
    "2002::-2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "ff00::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
];

// ── config ──────────────────────────────────────────────────────────────

/// `[rtc_relay]`: the TURN/STUN relay (`rtc-relay` role, opt-in).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct RtcRelayConfig {
    /// Address callers reach (public IP or DNS name). Default: `[gameserver]
    /// public_host`, then the gateway's announce host, then
    /// `C0MPUTE_P2P_EXTERNAL`, the same chain game servers use.
    pub public_host: Option<String>,
    /// STUN/TURN listening port, UDP and TCP.
    pub port: u16,
    /// TURN over TLS port, used only when `tls_cert` and `tls_key` are set.
    pub tls_port: u16,
    pub tls_cert: Option<PathBuf>,
    pub tls_key: Option<PathBuf>,
    /// Relay (peer-facing) UDP port range. Open it and `port` in the firewall.
    pub min_port: u16,
    pub max_port: u16,
    /// Allocations at once on this relay (coturn `total-quota`).
    pub max_allocations: u32,
    /// Allocations one account may hold at once (coturn `user-quota`).
    pub user_quota: u32,
    /// Bandwidth one session may use each way, kbit/s (coturn `max-bps`).
    pub max_kbps_per_session: u32,
    /// Bandwidth the whole relay may use, Mbit/s (coturn `bps-capacity`).
    pub capacity_mbps: u32,
    pub realm: String,
    /// Free-form region label callers can ask for (`eu`, `us-east`, ...).
    pub region: Option<String>,
    /// The site's X25519 public key (64 hex). `c0mpute rtc-relay on` fetches
    /// and pins it. Without it there is no secret and no relay.
    pub site_key: Option<String>,
    /// Bump to rotate the relay secret (both sides derive from it).
    pub generation: u32,
    /// Path to `turnserver`; default: PATH, then /usr/bin, /usr/local/bin.
    pub binary: Option<PathBuf>,
    /// Install coturn with the system package manager when it is missing
    /// (root or passwordless sudo only). `C0MPUTE_RTC_RELAY_AUTO=0` is off.
    pub auto_install: bool,
}

impl Default for RtcRelayConfig {
    fn default() -> Self {
        Self {
            public_host: None,
            port: 3478,
            tls_port: 5349,
            tls_cert: None,
            tls_key: None,
            min_port: 49160,
            max_port: 49359,
            max_allocations: 100,
            user_quota: 4,
            max_kbps_per_session: 4_000,
            capacity_mbps: 100,
            realm: "c0mpute.com".into(),
            region: None,
            site_key: None,
            generation: 1,
            binary: None,
            auto_install: true,
        }
    }
}

impl RtcRelayConfig {
    pub fn auto_install_enabled(&self) -> bool {
        crate::config::env_switch("C0MPUTE_RTC_RELAY_AUTO", self.auto_install)
    }

    /// Bytes per second one session may use each way (coturn `max-bps`).
    pub fn session_bytes_per_sec(&self) -> u64 {
        u64::from(self.max_kbps_per_session.clamp(64, MAX_SESSION_KBPS)) * 1000 / 8
    }

    /// Bytes per second the whole relay may use (coturn `bps-capacity`).
    pub fn capacity_bytes_per_sec(&self) -> u64 {
        u64::from(self.capacity_mbps.max(1)) * 1_000_000 / 8
    }

    pub fn user_quota(&self) -> u32 {
        self.user_quota.clamp(1, MAX_USER_QUOTA)
    }

    pub fn tls(&self) -> bool {
        self.tls_cert.is_some() && self.tls_key.is_some() && self.tls_port != 0
    }

    /// Why this config cannot run, if it cannot.
    pub fn problem(&self) -> Option<String> {
        if self.port == 0 {
            return Some("[rtc_relay] port is 0".into());
        }
        if self.min_port == 0 || self.min_port > self.max_port {
            return Some(format!(
                "[rtc_relay] relay port range {}..{} is empty",
                self.min_port, self.max_port
            ));
        }
        if (self.min_port..=self.max_port).contains(&self.port) {
            return Some("[rtc_relay] port must be outside the relay range".into());
        }
        if self.max_allocations == 0 {
            return Some("[rtc_relay] max_allocations is 0".into());
        }
        if !valid_realm(&self.realm) {
            return Some("[rtc_relay] realm must be a plain host name".into());
        }
        match self.site_key.as_deref() {
            None => Some(
                "no site key: run `c0mpute rtc-relay on` (it fetches c0mpute.com's relay key)"
                    .into(),
            ),
            Some(k) if parse_key_hex(k).is_none() => {
                Some("[rtc_relay] site_key is not 64 hex characters".into())
            }
            _ => None,
        }
    }
}

fn valid_realm(r: &str) -> bool {
    !r.is_empty()
        && r.len() <= 253
        && r.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}

/// The address callers use, through the game-server chain.
pub fn public_host(cfg: &crate::Config) -> Option<String> {
    let configured = cfg
        .rtc_relay
        .public_host
        .as_deref()
        .or(cfg.gameserver.public_host.as_deref());
    crate::gameserver::public_host(
        configured,
        cfg.gateway.announce.as_deref(),
        std::env::var("C0MPUTE_P2P_EXTERNAL").ok().as_deref(),
    )
}

// ── keys and the shared secret ──────────────────────────────────────────

/// 32 bytes from 64 hex characters.
pub fn parse_key_hex(s: &str) -> Option<[u8; 32]> {
    let b = hex::decode(s.trim()).ok()?;
    b.try_into().ok()
}

pub fn dir() -> PathBuf {
    crate::config::data_dir()
        .unwrap_or_else(|| PathBuf::from("./c0mpute-data"))
        .join("rtc-relay")
}

pub fn node_key_path() -> PathBuf {
    dir().join("node.key")
}

/// This node's relay key, created (mode 600) on first use.
pub fn load_or_create_node_key(path: &Path) -> Result<StaticSecret> {
    if let Ok(s) = std::fs::read_to_string(path)
        && let Some(b) = parse_key_hex(&s)
    {
        return Ok(StaticSecret::from(b));
    }
    let mut b = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut b);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    }
    write_private(path, hex::encode(b).as_bytes())?;
    Ok(StaticSecret::from(b))
}

/// Write a file only this user can read.
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(path)
        .with_context(|| format!("write {}", path.display()))?;
    f.write_all(bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn public_hex(secret: &StaticSecret) -> String {
    hex::encode(PublicKey::from(secret).as_bytes())
}

fn derive(shared: &[u8; 32], node_pub: &[u8; 32], site_pub: &[u8; 32], generation: u32) -> String {
    let info = format!(
        "turn-secret|{}|{}|{generation}",
        hex::encode(node_pub),
        hex::encode(site_pub)
    );
    let hk = hkdf::Hkdf::<Sha256>::new(Some(SECRET_SALT), shared);
    let mut out = [0u8; 32];
    hk.expand(info.as_bytes(), &mut out)
        .expect("32 bytes is a valid HKDF length");
    hex::encode(out)
}

/// The relay's TURN secret, on the node: `HKDF-SHA256(X25519(node, site),
/// salt "c0mpute-rtc-relay-v1", info "turn-secret|<node pub>|<site pub>|<gen>")`
/// as 64 hex characters (coturn's `static-auth-secret`).
pub fn relay_secret(node: &StaticSecret, site_pub: &[u8; 32], generation: u32) -> String {
    let shared = node.diffie_hellman(&PublicKey::from(*site_pub));
    derive(
        shared.as_bytes(),
        PublicKey::from(node).as_bytes(),
        site_pub,
        generation,
    )
}

/// The same secret, on the site, from the node's advertised public key.
pub fn site_relay_secret(site: &StaticSecret, node_pub: &[u8; 32], generation: u32) -> String {
    let shared = site.diffie_hellman(&PublicKey::from(*node_pub));
    derive(
        shared.as_bytes(),
        node_pub,
        PublicKey::from(site).as_bytes(),
        generation,
    )
}

// ── TURN REST credentials ───────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnCredential {
    /// `<expiry unix seconds>:<account>`.
    pub username: String,
    /// `base64(HMAC-SHA1(secret, username))`.
    pub password: String,
    pub expires_at: u64,
}

/// An account id fit for a TURN username: 1..=64 of `[A-Za-z0-9_.-]`.
pub fn valid_account(a: &str) -> bool {
    !a.is_empty()
        && a.len() <= 64
        && a.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

fn hmac_sha1_b64(secret: &str, msg: &str) -> String {
    let mut mac =
        Hmac::<sha1::Sha1>::new_from_slice(secret.as_bytes()).expect("HMAC takes any key length");
    mac.update(msg.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes())
}

/// Mint a TURN REST credential valid for `ttl_secs` (capped at
/// [`MAX_TTL_SECS`]) from `now`.
pub fn mint(secret: &str, account: &str, now: u64, ttl_secs: u64) -> Result<TurnCredential> {
    if !valid_account(account) {
        bail!("account must be 1-64 of [A-Za-z0-9_.-]");
    }
    let ttl = ttl_secs.clamp(60, MAX_TTL_SECS);
    let expires_at = now + ttl;
    let username = format!("{expires_at}:{account}");
    Ok(TurnCredential {
        password: hmac_sha1_b64(secret, &username),
        username,
        expires_at,
    })
}

#[derive(Debug, PartialEq, Eq)]
pub enum CredError {
    Malformed,
    Expired,
    BadPassword,
}

/// What coturn checks, done here for tests and `rtc-relay doctor`: the
/// password matches, and the expiry has not passed. Returns the account.
pub fn verify(
    secret: &str,
    username: &str,
    password: &str,
    now: u64,
) -> std::result::Result<String, CredError> {
    let (exp, account) = username.split_once(':').ok_or(CredError::Malformed)?;
    let exp: u64 = exp.parse().map_err(|_| CredError::Malformed)?;
    if !valid_account(account) {
        return Err(CredError::Malformed);
    }
    let want = hmac_sha1_b64(secret, username);
    // Constant-time compare.
    let ok = want.len() == password.len()
        && want
            .bytes()
            .zip(password.bytes())
            .fold(0u8, |a, (x, y)| a | (x ^ y))
            == 0;
    if !ok {
        return Err(CredError::BadPassword);
    }
    if exp <= now {
        return Err(CredError::Expired);
    }
    Ok(account.to_string())
}

/// The account as receipts carry it: the first 32 hex of
/// `HMAC-SHA256(secret, "acct|<account>")`. Only the relay and the site (who
/// both hold the secret) can link it to an account.
pub fn account_tag(secret: &str, account: &str) -> String {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC takes any key length");
    mac.update(format!("acct|{account}").as_bytes());
    hex::encode(mac.finalize().into_bytes())[..32].to_string()
}

// ── coturn config ───────────────────────────────────────────────────────

/// Addresses coturn needs: the public one callers use, and the local one it
/// binds when the box sits behind 1:1 NAT.
#[derive(Clone, Debug, PartialEq)]
pub struct Addrs {
    pub public: IpAddr,
    pub local: Option<IpAddr>,
}

/// `turnserver.conf` for this relay. Every safety line is unconditional.
pub fn turnserver_conf(
    rc: &RtcRelayConfig,
    secret: &str,
    addrs: Option<&Addrs>,
    pidfile: &Path,
) -> String {
    let mut c = String::new();
    let mut line = |s: String| {
        c.push_str(&s);
        c.push('\n');
    };
    line("# Written by c0mpute (rtc-relay role, DIP 0053). Regenerated at every start; edit [rtc_relay] instead.".into());
    line(format!("listening-port={}", rc.port));
    if rc.tls() {
        line(format!("tls-listening-port={}", rc.tls_port));
        line(format!(
            "cert={}",
            rc.tls_cert
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_default()
        ));
        line(format!(
            "pkey={}",
            rc.tls_key
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_default()
        ));
        line("no-dtls".into());
    } else {
        line("no-tls".into());
        line("no-dtls".into());
    }
    line(format!("min-port={}", rc.min_port));
    line(format!("max-port={}", rc.max_port));
    if let Some(a) = addrs {
        match a.local.filter(|l| *l != a.public) {
            Some(local) => line(format!("external-ip={}/{}", a.public, local)),
            None => line(format!("external-ip={}", a.public)),
        }
    }
    line(format!("realm={}", rc.realm));
    // Auth: TURN REST credentials only, one per-node static secret.
    line("fingerprint".into());
    line("use-auth-secret".into());
    line(format!("static-auth-secret={secret}"));
    line("stale-nonce=600".into());
    // Limits.
    line(format!("user-quota={}", rc.user_quota()));
    line(format!("total-quota={}", rc.max_allocations));
    line(format!("max-bps={}", rc.session_bytes_per_sec()));
    line(format!("bps-capacity={}", rc.capacity_bytes_per_sec()));
    line("max-allocate-lifetime=3600".into());
    // No open relay, nowhere private.
    line("no-multicast-peers".into());
    line("no-loopback-peers".into());
    line("no-tcp-relay".into());
    for r in DENIED_PEER_RANGES {
        line(format!("denied-peer-ip={r}"));
    }
    // The relay's own public address stays reachable on purpose: when both
    // callers relay through the same server, each one's peer is the other's
    // relayed address, which is this host. With no TCP relay only UDP gets
    // through, as from anywhere on the internet.
    // Quiet and local.
    line("no-cli".into());
    line("no-rfc5780".into());
    line("no-stun-backward-compatibility".into());
    line("response-origin-only-with-rfc5780".into());
    line("no-software-attribute".into());
    line("log-file=stdout".into());
    line("simple-log".into());
    // The meter (allocations, bandwidth, `call.relay` receipts) reads the
    // `ALLOCATE processed`, `usage:` and `closed` lines, and coturn prints
    // every one of them only in verbose mode. Verbose logs requests, not
    // relayed packets: a usage line comes every 4096 packets and at close.
    line("verbose".into());
    line(format!("pidfile={}", pidfile.display()));
    c
}

/// The public address as an IP, resolving a DNS name once.
pub fn resolve_public(host: &str) -> Option<IpAddr> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Some(ip);
    }
    use std::net::ToSocketAddrs;
    (host, 0)
        .to_socket_addrs()
        .ok()?
        .map(|a| a.ip())
        .find(|ip| crate::net_guard::is_public_ip(*ip))
}

/// The local address the default route leaves from (no packet is sent).
pub fn local_route_ip(public: IpAddr) -> Option<IpAddr> {
    let bind = if public.is_ipv4() {
        "0.0.0.0:0"
    } else {
        "[::]:0"
    };
    let s = UdpSocket::bind(bind).ok()?;
    s.connect(SocketAddr::new(public, 9)).ok()?;
    s.local_addr().ok().map(|a| a.ip())
}

// ── coturn log lines ────────────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TurnEvent {
    /// An ALLOCATE succeeded on this session.
    Allocated {
        session: String,
    },
    /// Client-side bytes since the session's previous usage line.
    Usage {
        session: String,
        username: String,
        bytes: u64,
    },
    Closed {
        session: String,
    },
}

fn between<'a>(s: &'a str, start: &str, end: char) -> Option<&'a str> {
    let i = s.find(start)? + start.len();
    let rest = &s[i..];
    Some(&rest[..rest.find(end)?])
}

fn num_field(s: &str, key: &str) -> u64 {
    let pat = format!("{key}=");
    s.split([',', ' '])
        .find_map(|p| p.trim().strip_prefix(pat.as_str()))
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(0)
}

/// One coturn log line, if it is one this role counts. coturn (4.5, 4.6)
/// writes `session <id>: usage: realm=<r>, username=<u>, rp=, rb=, sp=, sb=`
/// with the counts since its previous usage line for that session, and
/// `peer usage:` lines for the peer side (not counted: the client side
/// already covers every relayed byte once).
pub fn parse_log_line(line: &str) -> Option<TurnEvent> {
    let at = line.find("session ")?;
    let rest = &line[at + "session ".len()..];
    let (session, tail) = rest.split_once(':')?;
    let session = session.trim();
    if session.is_empty() || session.len() > 32 || !session.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let tail = tail.trim_start();
    if let Some(u) = tail.strip_prefix("usage:") {
        let username = between(u, "username=<", '>')?.to_string();
        let bytes = num_field(u, "rb").saturating_add(num_field(u, "sb"));
        return Some(TurnEvent::Usage {
            session: session.into(),
            username,
            bytes,
        });
    }
    if tail.starts_with("closed") {
        return Some(TurnEvent::Closed {
            session: session.into(),
        });
    }
    if tail.contains("ALLOCATE processed, success") {
        return Some(TurnEvent::Allocated {
            session: session.into(),
        });
    }
    None
}

/// The account a TURN username names (`<expiry>:<account>`).
pub fn account_of(username: &str) -> Option<&str> {
    username
        .split_once(':')
        .map(|(_, a)| a)
        .filter(|a| valid_account(a))
}

/// Allocations, and bytes per account, from coturn's log.
#[derive(Default, Debug)]
pub struct Meter {
    active: HashSet<String>,
    epoch_bytes: HashMap<String, u64>,
    epoch_total: u64,
    last_epoch_total: u64,
}

impl Meter {
    pub fn on_line(&mut self, line: &str) {
        match parse_log_line(line) {
            Some(TurnEvent::Allocated { session }) => {
                if self.active.len() < 100_000 {
                    self.active.insert(session);
                }
            }
            Some(TurnEvent::Closed { session }) => {
                self.active.remove(&session);
            }
            Some(TurnEvent::Usage {
                session,
                username,
                bytes,
            }) => {
                // Only sessions that allocated: coturn also prints usage for a
                // session refused at auth (its 401 replies), under whatever
                // username the client sent.
                if bytes == 0 || !self.active.contains(&session) {
                    return;
                }
                self.epoch_total = self.epoch_total.saturating_add(bytes);
                if let Some(account) = account_of(&username)
                    && (self.epoch_bytes.contains_key(account) || self.epoch_bytes.len() < 50_000)
                {
                    let e = self.epoch_bytes.entry(account.to_string()).or_insert(0);
                    *e = e.saturating_add(bytes);
                }
            }
            None => {}
        }
    }

    pub fn allocations(&self) -> usize {
        self.active.len()
    }

    /// Bits per second over the last full epoch.
    pub fn bps(&self) -> u64 {
        self.last_epoch_total.saturating_mul(8) / EPOCH_SECS
    }

    /// Close the epoch: bytes per account since the last call.
    pub fn take_epoch(&mut self) -> HashMap<String, u64> {
        self.last_epoch_total = std::mem::take(&mut self.epoch_total);
        std::mem::take(&mut self.epoch_bytes)
    }

    /// coturn restarted: its sessions are gone.
    pub fn reset_sessions(&mut self) {
        self.active.clear();
    }
}

// ── receipts ────────────────────────────────────────────────────────────

/// The gossip topic receipts travel on.
pub fn topic() -> String {
    c0mpute_net::topics::job_topic(WORKLOAD)
}

pub fn epoch_of(unix_ms: u64) -> u64 {
    unix_ms / 1000 / EPOCH_SECS
}

/// The most bytes one relay may claim for one account in one epoch: the
/// highest per-session cap, both ways, for the highest per-user quota.
pub const fn max_receipt_bytes() -> u64 {
    (MAX_SESSION_KBPS as u64) * 1000 / 8 * 2 * EPOCH_SECS * (MAX_USER_QUOTA as u64)
}

/// The most this relay, as configured, can have carried for one account in
/// one epoch.
pub fn epoch_bound(rc: &RtcRelayConfig) -> u64 {
    rc.session_bytes_per_sec() * 2 * EPOCH_SECS * u64::from(rc.user_quota())
}

/// "I relayed this many bytes for this account in this minute", signed with
/// the relay's libp2p identity key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallRelayReceipt {
    /// Always [`RECEIPT_TAG`].
    pub t: String,
    pub v: u8,
    /// The relay's full peer id (base58).
    pub peer: String,
    /// [`account_tag`] of the account.
    pub acct: String,
    pub bytes: u64,
    /// `unix_seconds / 60`.
    pub epoch: u64,
    /// The secret generation the account tag was made with.
    pub generation: u32,
    /// ed25519 signature (hex) over [`CallRelayReceipt::signing_bytes`].
    pub sig: String,
}

fn valid_tag(t: &str) -> bool {
    t.len() == 32
        && t.chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

impl CallRelayReceipt {
    pub fn signing_bytes(
        peer: &str,
        acct: &str,
        bytes: u64,
        epoch: u64,
        generation: u32,
    ) -> Vec<u8> {
        format!("{SIGNING_DOMAIN}\n{peer}\n{acct}\n{bytes}\n{epoch}\n{generation}").into_bytes()
    }

    fn build(
        peer: String,
        acct: &str,
        bytes: u64,
        epoch: u64,
        generation: u32,
        sig: Vec<u8>,
    ) -> Self {
        Self {
            t: RECEIPT_TAG.into(),
            v: 1,
            peer,
            acct: acct.into(),
            bytes,
            epoch,
            generation,
            sig: hex::encode(sig),
        }
    }

    pub fn sign(
        net: &c0mpute_net::Libp2pNetwork,
        acct: &str,
        bytes: u64,
        epoch: u64,
        generation: u32,
    ) -> Result<Self> {
        let peer = net.peer_id().to_base58();
        let sig = net.sign(&Self::signing_bytes(&peer, acct, bytes, epoch, generation))?;
        Ok(Self::build(peer, acct, bytes, epoch, generation, sig))
    }

    pub fn sign_with(
        keypair: &c0mpute_net::libp2p::identity::Keypair,
        acct: &str,
        bytes: u64,
        epoch: u64,
        generation: u32,
    ) -> Result<Self> {
        let peer = keypair.public().to_peer_id().to_base58();
        let sig = keypair
            .sign(&Self::signing_bytes(&peer, acct, bytes, epoch, generation))
            .map_err(|e| anyhow!("sign receipt: {e}"))?;
        Ok(Self::build(peer, acct, bytes, epoch, generation, sig))
    }

    /// Well formed and signed by the peer it names.
    pub fn verify(&self) -> bool {
        if self.t != RECEIPT_TAG || self.v != 1 || !valid_tag(&self.acct) {
            return false;
        }
        let Ok(peer) = self.peer.parse::<c0mpute_net::PeerId>() else {
            return false;
        };
        let Ok(sig) = hex::decode(&self.sig) else {
            return false;
        };
        c0mpute_net::identity::verify_peer_signature(
            &peer,
            &Self::signing_bytes(
                &self.peer,
                &self.acct,
                self.bytes,
                self.epoch,
                self.generation,
            ),
            &sig,
        )
    }

    /// `call:<acct>:<node>:<epoch>`: the credited job this receipt becomes.
    pub fn job_id(&self) -> String {
        format!(
            "call:{}:{}:{}",
            self.acct,
            crate::live::meter::short_node(&self.peer),
            self.epoch
        )
    }
}

pub fn parse_receipt(data: &[u8]) -> Option<CallRelayReceipt> {
    let r: CallRelayReceipt = serde_json::from_slice(data).ok()?;
    r.verify().then_some(r)
}

/// Turn one epoch of per-account bytes into receipt inputs: tagged, cut to
/// the bound, zeros dropped. Sorted by tag for a stable order.
pub fn receipt_lines(
    secret: &str,
    per_account: HashMap<String, u64>,
    bound: u64,
) -> Vec<(String, u64)> {
    let mut out: Vec<(String, u64)> = per_account
        .into_iter()
        .filter(|(_, b)| *b > 0)
        .map(|(a, b)| {
            (
                account_tag(secret, &a),
                b.min(bound).min(max_receipt_bytes()),
            )
        })
        .collect();
    out.sort();
    out
}

/// An aggregator's side: de-duplicate and bound receipts before they are
/// filed as credited `call.relay` jobs. Nothing charges them yet, so they
/// credit `paid_usd = 0`.
#[derive(Default)]
pub struct Book {
    seen: HashMap<String, u64>,
}

const MAX_BOOK_SEEN: usize = 500_000;

impl Book {
    pub fn on_receipt(
        &mut self,
        r: &CallRelayReceipt,
        now_ms: u64,
    ) -> Option<crate::live::meter::Credit> {
        if r.bytes == 0 || !r.verify() {
            return None;
        }
        let now_epoch = epoch_of(now_ms);
        if r.epoch > now_epoch || r.epoch + MAX_EPOCH_AGE < now_epoch {
            return None;
        }
        let job_id = r.job_id();
        if self.seen.contains_key(&job_id) || self.seen.len() >= MAX_BOOK_SEEN {
            return None;
        }
        self.seen.insert(job_id.clone(), r.epoch);
        Some(crate::live::meter::Credit {
            job_id,
            peer: r.peer.clone(),
            bytes: r.bytes.min(max_receipt_bytes()),
            paid_usd: 0.0,
            completed_at_ms: ((r.epoch + 1) * EPOCH_SECS * 1000).min(now_ms),
        })
    }

    pub fn evict(&mut self, now_ms: u64) {
        let now_epoch = epoch_of(now_ms);
        self.seen.retain(|_, e| *e + MAX_EPOCH_AGE + 1 >= now_epoch);
    }
}

// ── STUN health check ───────────────────────────────────────────────────

const STUN_MAGIC: u32 = 0x2112_A442;

/// A bare STUN Binding request (RFC 5389): 20-byte header, no attributes.
pub fn binding_request(txid: &[u8; 12]) -> [u8; 20] {
    let mut b = [0u8; 20];
    b[0..2].copy_from_slice(&0x0001u16.to_be_bytes());
    b[4..8].copy_from_slice(&STUN_MAGIC.to_be_bytes());
    b[8..20].copy_from_slice(txid);
    b
}

/// A Binding success response to our transaction.
pub fn is_binding_success(resp: &[u8], txid: &[u8; 12]) -> bool {
    resp.len() >= 20
        && resp[0..2] == 0x0101u16.to_be_bytes()
        && resp[4..8] == STUN_MAGIC.to_be_bytes()
        && resp[8..20] == txid[..]
}

/// Ask the STUN server at `addr` for our address; true on a matching answer.
pub fn stun_check(addr: SocketAddr, timeout: Duration) -> bool {
    let bind = if addr.is_ipv4() {
        "0.0.0.0:0"
    } else {
        "[::]:0"
    };
    let Ok(sock) = UdpSocket::bind(bind) else {
        return false;
    };
    let _ = sock.set_read_timeout(Some(timeout));
    let mut txid = [0u8; 12];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut txid);
    if sock.send_to(&binding_request(&txid), addr).is_err() {
        return false;
    }
    let mut buf = [0u8; 576];
    for _ in 0..4 {
        match sock.recv_from(&mut buf) {
            Ok((n, from)) if from == addr && is_binding_success(&buf[..n], &txid) => return true,
            Ok(_) => continue,
            Err(_) => return false,
        }
    }
    false
}

// ── status, health and the capability ad ────────────────────────────────

/// What the running relay reports: kept in memory for the ad, and written to
/// `rtc-relay/state.json` for `c0mpute rtc-relay status`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RelayStatus {
    pub running: bool,
    pub healthy: bool,
    pub reason: Option<String>,
    pub host: Option<String>,
    pub port: u16,
    pub tls_port: Option<u16>,
    /// Node public key (hex), which the site derives the secret from.
    pub key: Option<String>,
    pub generation: u32,
    pub realm: String,
    pub region: Option<String>,
    pub allocations: u64,
    pub max_allocations: u64,
    /// Bits per second over the last minute.
    pub bps: u64,
    /// Bits per second the relay may use in total.
    pub capacity_bps: u64,
    pub session_kbps: u64,
    pub user_quota: u32,
    pub coturn_version: Option<String>,
    pub last_ok_unix: u64,
    pub updated_unix: u64,
    pub restarts: u64,
}

impl RelayStatus {
    /// The `rtc_relay` field of the capability ad. Present only while the
    /// relay is healthy and has an address: nothing to discover otherwise.
    pub fn ad_blob(&self) -> Option<Value> {
        if !self.healthy {
            return None;
        }
        let host = self.host.as_ref()?;
        let key = self.key.as_ref()?;
        let mut v = json!({
            "v": 1,
            "host": host,
            "port": self.port,
            "transports": ["udp", "tcp"],
            "key": key,
            "gen": self.generation,
            "realm": self.realm,
            "allocations": self.allocations,
            "max_allocations": self.max_allocations,
            "bps": self.bps,
            "capacity_bps": self.capacity_bps,
            "session_kbps": self.session_kbps,
        });
        if let Some(p) = self.tls_port {
            v["tls_port"] = json!(p);
        }
        if let Some(r) = &self.region {
            v["region"] = json!(r);
        }
        Some(v)
    }
}

static STATUS: OnceLock<Mutex<RelayStatus>> = OnceLock::new();

fn status_cell() -> &'static Mutex<RelayStatus> {
    STATUS.get_or_init(|| Mutex::new(RelayStatus::default()))
}

pub fn current_status() -> RelayStatus {
    status_cell().lock().map(|s| s.clone()).unwrap_or_default()
}

fn set_status(s: RelayStatus) {
    let path = dir().join("state.json");
    if let Ok(bytes) = serde_json::to_vec_pretty(&s) {
        let _ = std::fs::create_dir_all(dir());
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
    if let Ok(mut g) = status_cell().lock() {
        *g = s;
    }
}

/// What the worker last wrote (for the CLI, which runs in another process).
pub fn read_state_file() -> Option<RelayStatus> {
    serde_json::from_slice(&std::fs::read(dir().join("state.json")).ok()?).ok()
}

/// Put the relay's health and capacity in the capability ad.
pub fn attach(hw: &mut Value) {
    if let Some(blob) = current_status().ad_blob()
        && let Some(obj) = hw.as_object_mut()
    {
        obj.insert(AD_FIELD.into(), blob);
    }
}

/// Capability tags: the role tag only while the relay is healthy.
pub fn role_tags() -> Vec<String> {
    if current_status().ad_blob().is_some() {
        vec![ROLE_TAG.to_string()]
    } else {
        Vec::new()
    }
}

// ── coturn binary ───────────────────────────────────────────────────────

pub fn find_binary(rc: &RtcRelayConfig) -> Option<PathBuf> {
    if let Some(p) = &rc.binary {
        return p.is_file().then(|| p.clone());
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&paths) {
            let p = d.join("turnserver");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    [
        "/usr/bin/turnserver",
        "/usr/local/bin/turnserver",
        "/opt/homebrew/bin/turnserver",
    ]
    .iter()
    .map(PathBuf::from)
    .find(|p| p.is_file())
}

/// `turnserver --version` (first line), if it answers.
pub fn coturn_version(bin: &Path) -> Option<String> {
    use std::io::Read;
    let mut child = std::process::Command::new(bin)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .ok()?;
    // Never let a binary that ignores --version keep running.
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut text = String::new();
    if let Some(mut o) = child.stdout.take() {
        let _ = o.read_to_string(&mut text);
    }
    if text.trim().is_empty()
        && let Some(mut e) = child.stderr.take()
    {
        let _ = e.read_to_string(&mut text);
    }
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|l| l.chars().take(80).collect())
}

fn is_root() -> bool {
    #[cfg(unix)]
    {
        // SAFETY: geteuid has no preconditions.
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

fn sudo_ok() -> bool {
    std::process::Command::new("sudo")
        .args(["-n", "true"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// How coturn gets installed on this box: the argv lists to run, or why not.
pub fn install_plan() -> std::result::Result<Vec<Vec<String>>, String> {
    let has = |b: &str| {
        [
            "/usr/bin",
            "/bin",
            "/usr/local/bin",
            "/opt/homebrew/bin",
            "/usr/sbin",
        ]
        .iter()
        .any(|d| Path::new(d).join(b).is_file())
    };
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    if cfg!(target_os = "macos") {
        return if has("brew") {
            Ok(vec![s(&["brew", "install", "coturn"])])
        } else {
            Err("install Homebrew, then `brew install coturn`".into())
        };
    }
    let prefix: Vec<String> = if is_root() {
        Vec::new()
    } else if sudo_ok() {
        s(&["sudo", "-n"])
    } else {
        return Err("coturn is not installed and this user is not root and has no passwordless sudo: install it once with `sudo apt-get install coturn` (or your distro's package), then `sudo systemctl disable --now coturn` so only c0mpute runs it".into());
    };
    let with = |v: &[&str]| prefix.iter().cloned().chain(s(v)).collect::<Vec<_>>();
    if has("apt-get") {
        Ok(vec![
            with(&[
                "env",
                "DEBIAN_FRONTEND=noninteractive",
                "apt-get",
                "install",
                "-y",
                "--no-install-recommends",
                "coturn",
            ]),
            // The distro unit would run its own coturn on 3478; c0mpute runs it instead.
            with(&["systemctl", "disable", "--now", "coturn"]),
        ])
    } else if has("dnf") {
        Ok(vec![
            with(&["dnf", "install", "-y", "coturn"]),
            with(&["systemctl", "disable", "--now", "coturn"]),
        ])
    } else if has("apk") {
        Ok(vec![with(&["apk", "add", "coturn"])])
    } else {
        Err("no apt-get, dnf or apk here: install coturn yourself and put `turnserver` on PATH (or set [rtc_relay] binary)".into())
    }
}

/// Install coturn with the system package manager. `say` gets progress lines.
pub fn install(say: &dyn Fn(&str)) -> Result<PathBuf> {
    let plan = install_plan().map_err(|e| anyhow!(e))?;
    for (i, argv) in plan.iter().enumerate() {
        say(&format!("running: {}", argv.join(" ")));
        let st = std::process::Command::new(&argv[0])
            .args(&argv[1..])
            .status()
            .with_context(|| format!("run {}", argv[0]))?;
        // Disabling a unit that does not exist is fine.
        if !st.success() && i == 0 {
            bail!("`{}` failed ({st})", argv.join(" "));
        }
    }
    find_binary(&RtcRelayConfig::default())
        .ok_or_else(|| anyhow!("installed, but no turnserver binary found"))
}

// ── readiness (doctor) ──────────────────────────────────────────────────

/// Everything `c0mpute rtc-relay doctor` checks that does not need coturn running.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Readiness {
    pub binary: Option<PathBuf>,
    pub coturn_version: Option<String>,
    pub host: Option<String>,
    pub public_ip: Option<IpAddr>,
    pub config_problem: Option<String>,
    pub role_enabled: bool,
}

impl Readiness {
    pub fn problems(&self) -> Vec<String> {
        let mut p = Vec::new();
        if !self.role_enabled {
            p.push("the rtc-relay role is off: `c0mpute rtc-relay on`".into());
        }
        if self.binary.is_none() {
            p.push(match install_plan() {
                Ok(_) => "coturn is not installed: `c0mpute rtc-relay setup` installs it (the worker also does on start)".into(),
                Err(e) => e,
            });
        }
        if self.host.is_none() {
            p.push("no public address: set [rtc_relay] public_host (or [gameserver] public_host, or [gateway] announce)".into());
        } else if self.public_ip.is_none() {
            p.push("the public host does not resolve to a public IP".into());
        }
        if let Some(c) = &self.config_problem {
            p.push(c.clone());
        }
        p
    }
}

pub fn readiness(cfg: &crate::Config) -> Readiness {
    let binary = find_binary(&cfg.rtc_relay);
    let host = public_host(cfg);
    Readiness {
        coturn_version: binary.as_deref().and_then(coturn_version),
        public_ip: host.as_deref().and_then(resolve_public),
        host,
        binary,
        config_problem: cfg.rtc_relay.problem(),
        role_enabled: cfg.roles.contains(&c0mpute_proto::Role::RtcRelay),
    }
}

/// Mint a credential with this node's own secret (operator testing: point
/// `turnutils_uclient` at the relay with it).
pub fn local_credential(
    cfg: &crate::Config,
    account: &str,
    ttl_secs: u64,
) -> Result<TurnCredential> {
    let site = cfg
        .rtc_relay
        .site_key
        .as_deref()
        .and_then(parse_key_hex)
        .ok_or_else(|| anyhow!("no [rtc_relay] site_key"))?;
    let node = load_or_create_node_key(&node_key_path())?;
    let secret = relay_secret(&node, &site, cfg.rtc_relay.generation);
    mint(&secret, account, unix_now(), ttl_secs)
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ── supervisor ──────────────────────────────────────────────────────────

/// Start the relay supervisor (the worker calls this when the role is on).
pub fn start(net: Arc<c0mpute_net::Libp2pNetwork>, cfg: crate::Config) {
    tokio::spawn(async move {
        if let Err(e) = supervise(net, cfg).await {
            warn!(err = %format!("{e:#}"), "rtc-relay: stopped");
            set_status(RelayStatus {
                reason: Some(format!("{e:#}")),
                updated_unix: unix_now(),
                ..Default::default()
            });
        }
    });
}

fn gated(reason: String) {
    info!(%reason, "rtc-relay: not serving");
    set_status(RelayStatus {
        reason: Some(reason),
        updated_unix: unix_now(),
        ..Default::default()
    });
}

async fn supervise(net: Arc<c0mpute_net::Libp2pNetwork>, cfg: crate::Config) -> Result<()> {
    let rc = cfg.rtc_relay.clone();
    if let Some(p) = rc.problem() {
        gated(p);
        return Ok(());
    }
    let site = rc
        .site_key
        .as_deref()
        .and_then(parse_key_hex)
        .context("site key")?;
    let mut bin = find_binary(&rc);
    if bin.is_none() && rc.auto_install_enabled() {
        info!("rtc-relay: coturn missing, installing it");
        match tokio::task::spawn_blocking(|| install(&|l: &str| info!("rtc-relay: {l}"))).await? {
            Ok(p) => bin = Some(p),
            Err(e) => warn!(err = %format!("{e:#}"), "rtc-relay: could not install coturn"),
        }
    }
    let Some(bin) = bin else {
        gated(
            install_plan()
                .err()
                .unwrap_or_else(|| "coturn is not installed (`c0mpute rtc-relay setup`)".into()),
        );
        return Ok(());
    };
    let Some(host) = public_host(&cfg) else {
        gated("no public address: set [rtc_relay] public_host".into());
        return Ok(());
    };
    let Some(public) = resolve_public(&host) else {
        gated(format!("{host} does not resolve to a public IP"));
        return Ok(());
    };
    let addrs = Addrs {
        public,
        local: local_route_ip(public),
    };
    let node = load_or_create_node_key(&node_key_path())?;
    let secret = relay_secret(&node, &site, rc.generation);
    let pidfile = dir().join("turnserver.pid");
    let conf_path = dir().join("turnserver.conf");
    std::fs::create_dir_all(dir())?;
    write_private(
        &conf_path,
        turnserver_conf(&rc, &secret, Some(&addrs), &pidfile).as_bytes(),
    )?;
    let version = coturn_version(&bin);
    let base = RelayStatus {
        host: Some(host.clone()),
        port: rc.port,
        tls_port: rc.tls().then_some(rc.tls_port),
        key: Some(public_hex(&node)),
        generation: rc.generation,
        realm: rc.realm.clone(),
        region: rc.region.clone(),
        max_allocations: u64::from(rc.max_allocations),
        capacity_bps: rc.capacity_bytes_per_sec() * 8,
        session_kbps: rc.session_bytes_per_sec() * 8 / 1000,
        user_quota: rc.user_quota(),
        coturn_version: version.clone(),
        ..Default::default()
    };
    info!(%host, port = rc.port, coturn = ?version, "rtc-relay: starting coturn");
    let meter = Arc::new(Mutex::new(Meter::default()));
    let bound = epoch_bound(&rc);
    let check_addr = SocketAddr::new(
        if public.is_ipv4() {
            IpAddr::from([127, 0, 0, 1])
        } else {
            IpAddr::from([0u16, 0, 0, 0, 0, 0, 0, 1])
        },
        rc.port,
    );
    let _ = net.subscribe(&topic()).await;
    let mut restarts = 0u64;
    let mut backoff = Duration::from_secs(5);
    loop {
        let mut child = match tokio::process::Command::new(&bin)
            .arg("-c")
            .arg(&conf_path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                gated(format!("cannot start {}: {e}", bin.display()));
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(300));
                continue;
            }
        };
        let started = std::time::Instant::now();
        for pipe in [
            child
                .stdout
                .take()
                .map(|p| Box::new(p) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
            child
                .stderr
                .take()
                .map(|p| Box::new(p) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
        ]
        .into_iter()
        .flatten()
        {
            let m = meter.clone();
            tokio::spawn(async move {
                use tokio::io::AsyncBufReadExt;
                let mut lines = tokio::io::BufReader::new(pipe).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    debug!(line = %l, "coturn");
                    if let Ok(mut g) = m.lock() {
                        g.on_line(&l);
                    }
                }
            });
        }
        let mut status = RelayStatus {
            running: true,
            restarts,
            ..base.clone()
        };
        set_status(status.clone());
        // First check soon after start, then once per epoch.
        let mut next_check = tokio::time::Instant::now() + Duration::from_secs(3);
        let exit = loop {
            let now = unix_ms();
            let epoch_end = (epoch_of(now) + 1) * EPOCH_SECS * 1000;
            let until_epoch = tokio::time::Instant::now()
                + Duration::from_millis(epoch_end.saturating_sub(now) + 50);
            let wake = until_epoch.min(next_check);
            tokio::select! {
                st = child.wait() => break st,
                _ = tokio::time::sleep_until(wake) => {}
            }
            let ok =
                tokio::task::spawn_blocking(move || stun_check(check_addr, Duration::from_secs(2)))
                    .await
                    .unwrap_or(false);
            let now_s = unix_now();
            if ok {
                status.last_ok_unix = now_s;
            }
            status.healthy = now_s.saturating_sub(status.last_ok_unix) <= HEALTH_WINDOW_SECS
                && status.last_ok_unix > 0;
            status.reason =
                (!status.healthy).then(|| "coturn does not answer STUN on its port".to_string());
            let mut lines = Vec::new();
            if tokio::time::Instant::now() >= until_epoch - Duration::from_millis(50) {
                let epoch = epoch_of(unix_ms()).saturating_sub(1);
                let per_account = meter.lock().map(|mut m| m.take_epoch()).unwrap_or_default();
                lines = receipt_lines(&secret, per_account, bound)
                    .into_iter()
                    .map(|(a, b)| (a, b, epoch))
                    .collect();
            }
            if let Ok(m) = meter.lock() {
                status.allocations = m.allocations() as u64;
                status.bps = m.bps();
            }
            status.updated_unix = now_s;
            let was_healthy = current_status().healthy;
            set_status(status.clone());
            if was_healthy != status.healthy {
                crate::capabilities::readvertise_now();
            }
            for (acct, bytes, epoch) in lines {
                match CallRelayReceipt::sign(&net, &acct, bytes, epoch, rc.generation) {
                    Ok(r) => {
                        if let Ok(b) = serde_json::to_vec(&r)
                            && let Err(e) = net.publish(&topic(), b).await
                        {
                            debug!(err = %e, "rtc-relay: receipt not published (no aggregator in reach?)");
                        }
                    }
                    Err(e) => debug!(err = %e, "rtc-relay: receipt not signed"),
                }
            }
            next_check = tokio::time::Instant::now() + Duration::from_secs(EPOCH_SECS);
        };
        restarts += 1;
        if let Ok(mut m) = meter.lock() {
            m.reset_sessions();
        }
        let reason = format!(
            "coturn exited ({}); restarting",
            exit.map(|s| s.to_string())
                .unwrap_or_else(|e| e.to_string())
        );
        warn!(%reason, "rtc-relay");
        set_status(RelayStatus {
            reason: Some(reason),
            restarts,
            updated_unix: unix_now(),
            ..base.clone()
        });
        crate::capabilities::readvertise_now();
        if started.elapsed() > Duration::from_secs(600) {
            backoff = Duration::from_secs(5);
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(Duration::from_secs(300));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use c0mpute_net::libp2p::identity::Keypair;

    fn keys() -> (StaticSecret, StaticSecret) {
        let n: [u8; 32] = std::array::from_fn(|i| i as u8);
        let s: [u8; 32] = std::array::from_fn(|i| i as u8 + 32);
        (StaticSecret::from(n), StaticSecret::from(s))
    }

    // Vectors computed independently with Node's crypto (X25519, HKDF,
    // HMAC); apps/web/src/lib/rtc/turn.test.ts asserts the same ones.
    const NODE_PUB: &str = "8f40c5adb68f25624ae5b214ea767a6ec94d829d3d7b5e1ad1ba6f3e2138285f";
    const SITE_PUB: &str = "358072d6365880d1aeea329adf9121383851ed21a28e3b75e965d0d2cd166254";
    const SECRET: &str = "686497e6de449e88a22b0562fb943ce0bed340aa07291342dff617f2e94fb49f";
    const VECTOR_HMAC: &str = "4lrTo71GtJpCMmswjFyMdkbIz3g=";

    #[test]
    fn node_and_site_derive_the_same_secret_without_sending_it() {
        let (node, site) = keys();
        assert_eq!(public_hex(&node), NODE_PUB);
        assert_eq!(public_hex(&site), SITE_PUB);
        let site_pub = parse_key_hex(SITE_PUB).unwrap();
        let node_pub = parse_key_hex(NODE_PUB).unwrap();
        let a = relay_secret(&node, &site_pub, 1);
        let b = site_relay_secret(&site, &node_pub, 1);
        assert_eq!(a, b);
        assert_eq!(a, SECRET);
        assert_ne!(
            relay_secret(&node, &site_pub, 2),
            a,
            "a new generation rotates the secret"
        );
        let other = StaticSecret::from([9u8; 32]);
        assert_ne!(
            relay_secret(&other, &site_pub, 1),
            a,
            "another node, another secret"
        );
    }

    #[test]
    fn credentials_mint_verify_and_expire() {
        let c = mint(SECRET, "acct_123", 1_800_000_000, 600).unwrap();
        assert_eq!(c.username, "1800000600:acct_123");
        assert_eq!(c.password, VECTOR_HMAC);
        assert_eq!(c.expires_at, 1_800_000_600);
        assert_eq!(
            verify(SECRET, &c.username, &c.password, 1_800_000_000),
            Ok("acct_123".into())
        );
        assert_eq!(
            verify(SECRET, &c.username, &c.password, 1_800_000_600),
            Err(CredError::Expired)
        );
        assert_eq!(
            verify(SECRET, "1800000601:acct_123", &c.password, 1_800_000_000),
            Err(CredError::BadPassword),
            "a moved expiry fails"
        );
        assert_eq!(
            verify(
                "0".repeat(64).as_str(),
                &c.username,
                &c.password,
                1_800_000_000
            ),
            Err(CredError::BadPassword)
        );
        assert_eq!(
            verify(SECRET, "nocolon", &c.password, 0),
            Err(CredError::Malformed)
        );
        assert_eq!(
            verify(SECRET, "x:acct", &c.password, 0),
            Err(CredError::Malformed)
        );
        // TTL is clamped.
        assert_eq!(
            mint(SECRET, "a", 0, 999_999).unwrap().expires_at,
            MAX_TTL_SECS
        );
        assert_eq!(mint(SECRET, "a", 0, 1).unwrap().expires_at, 60);
        assert!(mint(SECRET, "has:colon", 0, 600).is_err());
        assert!(mint(SECRET, "", 0, 600).is_err());
        assert!(mint(SECRET, &"a".repeat(65), 0, 600).is_err());
        assert_eq!(
            account_tag(SECRET, "acct_123"),
            "74c895c16d5be9c8ea27547cecbf94d3"
        );
    }

    /// coturn's `ioa_addr_in_range` treats an all-zero bound as open: a range
    /// whose bounds are both zero matches every address, and one starting at
    /// `::` matches every IPv4 address too (it orders by family first). Only
    /// an IPv4 range may start at 0.0.0.0, and only with a real upper bound.
    #[test]
    fn no_denied_range_is_open_ended_in_coturn() {
        for r in DENIED_PEER_RANGES {
            let (lo, hi) = r.split_once('-').unwrap_or((r, r));
            let lo: IpAddr = lo.parse().unwrap_or_else(|_| panic!("{r}: bad low bound"));
            let hi: IpAddr = hi.parse().unwrap_or_else(|_| panic!("{r}: bad high bound"));
            assert_eq!(lo.is_ipv4(), hi.is_ipv4(), "{r}: one family");
            assert!(
                !hi.is_unspecified(),
                "{r}: an all-zero high bound denies everything"
            );
            if lo.is_unspecified() {
                assert!(
                    lo.is_ipv4(),
                    "{r}: a range from :: denies every IPv4 peer too"
                );
            }
        }
    }

    #[test]
    fn config_denies_private_peers_and_needs_the_secret() {
        let rc = RtcRelayConfig::default();
        let addrs = Addrs {
            public: "198.51.100.7".parse().unwrap(),
            local: Some("10.0.0.5".parse().unwrap()),
        };
        let conf = turnserver_conf(&rc, SECRET, Some(&addrs), Path::new("/x/turnserver.pid"));
        let has = |l: &str| conf.lines().any(|x| x == l);
        assert!(has("use-auth-secret"));
        assert!(has(&format!("static-auth-secret={SECRET}")));
        assert!(has("no-multicast-peers"));
        assert!(has("no-loopback-peers"));
        assert!(has("no-tcp-relay"));
        assert!(has("no-cli"));
        assert!(
            has("verbose"),
            "coturn prints allocation and usage lines only when verbose"
        );
        assert!(has("listening-port=3478"));
        assert!(has("min-port=49160") && has("max-port=49359"));
        assert!(has("external-ip=198.51.100.7/10.0.0.5"));
        assert!(has("user-quota=4") && has("total-quota=100"));
        assert!(has("max-bps=500000"), "4000 kbit/s per session");
        assert!(has("bps-capacity=12500000"), "100 Mbit/s total");
        for r in [
            "10.0.0.0-10.255.255.255",
            "127.0.0.0-127.255.255.255",
            "169.254.0.0-169.254.255.255",
            "172.16.0.0-172.31.255.255",
            "192.168.0.0-192.168.255.255",
            "100.64.0.0-100.127.255.255",
            "224.0.0.0-255.255.255.255",
            "::1",
            "fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
            "fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
        ] {
            assert!(has(&format!("denied-peer-ip={r}")), "{r} denied");
        }
        assert!(
            !has("denied-peer-ip=198.51.100.7"),
            "two callers on one relay reach each other through its public address"
        );
        assert!(has("no-tls"), "no TLS without a cert");
        assert!(
            !conf.contains("allow-loopback-peers")
                && !conf.contains("no-auth")
                && !conf.contains("allowed-peer-ip")
        );
        // Metadata addresses fall inside a denied range.
        let meta: std::net::Ipv4Addr = "169.254.169.254".parse().unwrap();
        assert!(!crate::net_guard::is_public_ip(IpAddr::V4(meta)));

        let tls = RtcRelayConfig {
            tls_cert: Some("/c.pem".into()),
            tls_key: Some("/k.pem".into()),
            ..Default::default()
        };
        let conf = turnserver_conf(&tls, SECRET, None, Path::new("/p"));
        assert!(conf.contains("tls-listening-port=5349\n") && conf.contains("cert=/c.pem\n"));
        assert!(!conf.contains("external-ip"));
    }

    #[test]
    fn config_problems() {
        let mut rc = RtcRelayConfig::default();
        assert!(
            rc.problem().unwrap().contains("site key"),
            "off until a site key is pinned"
        );
        rc.site_key = Some(SITE_PUB.into());
        assert_eq!(rc.problem(), None);
        rc.port = 49200;
        assert!(rc.problem().is_some(), "port inside the relay range");
        rc.port = 3478;
        rc.site_key = Some("zz".into());
        assert!(rc.problem().is_some());
        rc.site_key = Some(SITE_PUB.into());
        rc.realm = "bad realm".into();
        assert!(rc.problem().is_some());
        // Caps are clamped.
        let big = RtcRelayConfig {
            max_kbps_per_session: 1_000_000,
            user_quota: 99,
            ..Default::default()
        };
        assert_eq!(
            big.session_bytes_per_sec(),
            u64::from(MAX_SESSION_KBPS) * 125
        );
        assert_eq!(big.user_quota(), MAX_USER_QUOTA);
        assert!(epoch_bound(&big) <= max_receipt_bytes());
        let parsed: crate::Config = toml::from_str("roles = [\"rtc-relay\"]\n[rtc_relay]\npublic_host = \"turn.example.com\"\nregion = \"eu\"\n").unwrap();
        assert!(parsed.roles.contains(&c0mpute_proto::Role::RtcRelay));
        assert_eq!(
            parsed.rtc_relay.public_host.as_deref(),
            Some("turn.example.com")
        );
        assert_eq!(parsed.rtc_relay.port, 3478);
        assert!(
            !crate::Config::default()
                .roles
                .contains(&c0mpute_proto::Role::RtcRelay),
            "off by default"
        );
    }

    #[test]
    fn coturn_log_lines_feed_the_meter() {
        let lines = [
            "0: (1234): INFO: session 001000000000000001: realm <c0mpute.com> user <1800000600:acct_a>: incoming packet ALLOCATE processed, success",
            "2: (1234): INFO: session 001000000000000002: realm <c0mpute.com> user <1800000600:acct_b>: incoming packet ALLOCATE processed, success",
            "30: (1234): INFO: session 001000000000000001: usage: realm=<c0mpute.com>, username=<1800000600:acct_a>, rp=100, rb=1000, sp=90, sb=900",
            "31: (1234): INFO: session 001000000000000001: peer usage: realm=<c0mpute.com>, username=<1800000600:acct_a>, rp=90, rb=900, sp=100, sb=1000",
            "40: (1234): INFO: session 001000000000000002: usage: realm=<c0mpute.com>, username=<1800000600:acct_b>, rp=1, rb=50, sp=1, sb=50",
            "41: (1234): INFO: session 001000000000000001: usage: realm=<c0mpute.com>, username=<1800000600:acct_a>, rp=1, rb=10, sp=1, sb=20",
            "50: (1234): INFO: session 001000000000000002: closed (2nd stage), user <1800000600:acct_b> realm <c0mpute.com> origin <>, local 0.0.0.0:3478, remote 203.0.113.9:5000, reason: allocation timeout",
            "garbage line",
        ];
        assert_eq!(
            parse_log_line(lines[0]),
            Some(TurnEvent::Allocated {
                session: "001000000000000001".into()
            })
        );
        assert_eq!(
            parse_log_line(lines[2]),
            Some(TurnEvent::Usage {
                session: "001000000000000001".into(),
                username: "1800000600:acct_a".into(),
                bytes: 1900
            })
        );
        assert_eq!(parse_log_line(lines[3]), None, "peer side is not counted");
        assert_eq!(
            parse_log_line(lines[6]),
            Some(TurnEvent::Closed {
                session: "001000000000000002".into()
            })
        );
        let mut m = Meter::default();
        for l in lines {
            m.on_line(l);
        }
        assert_eq!(m.allocations(), 1);
        let per = m.take_epoch();
        assert_eq!(per["acct_a"], 1930);
        assert_eq!(per["acct_b"], 100);
        assert_eq!(m.bps(), 2030 * 8 / 60);
        assert!(m.take_epoch().is_empty());
        let r = receipt_lines(SECRET, per, 1000);
        assert_eq!(r.len(), 2);
        assert!(
            r.iter().all(|(t, b)| valid_tag(t) && *b <= 1000),
            "tagged and bounded"
        );
    }

    #[test]
    fn usage_counts_only_sessions_that_allocated() {
        let mut m = Meter::default();
        for l in [
            "9: : session 006000000000000002: realm <c0mpute.com> user <1800000600:someoneelse>: incoming packet message processed, error 401: Unauthorized",
            "9: : session 006000000000000002: usage: realm=<c0mpute.com>, username=<1800000600:someoneelse>, rp=32, rb=4256, sp=32, sb=2688",
            "9: : session 005000000000000002: usage: realm=<c0mpute.com>, username=<>, rp=1, rb=20, sp=1, sb=40",
            "9: : session 007000000000000003: realm <c0mpute.com> user <1800000600:acct_a>: incoming packet ALLOCATE processed, success",
            "9: : session 007000000000000003: usage: realm=<c0mpute.com>, username=<1800000600:acct_a>, rp=1049, rb=213392, sp=1006, sb=204248",
        ] {
            m.on_line(l);
        }
        let per = m.take_epoch();
        assert_eq!(
            per.len(),
            1,
            "refused and unauthenticated sessions are not metered"
        );
        assert_eq!(per["acct_a"], 213392 + 204248);
        assert_eq!(m.bps(), (213392 + 204248) * 8 / 60);
    }

    #[test]
    fn receipts_sign_verify_and_dedupe() {
        let k = Keypair::generate_ed25519();
        let tag = account_tag(SECRET, "acct_123");
        let now = 1_800_000_000_000u64;
        let epoch = epoch_of(now) - 1;
        let r = CallRelayReceipt::sign_with(&k, &tag, 5_000_000, epoch, 1).unwrap();
        assert!(r.verify());
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["t"], "call_relay");
        assert!(
            !serde_json::to_string(&r).unwrap().contains("acct_123"),
            "no account id on the wire"
        );
        assert_eq!(
            parse_receipt(&serde_json::to_vec(&r).unwrap()),
            Some(r.clone())
        );
        let mut bad = r.clone();
        bad.bytes += 1;
        assert!(!bad.verify());
        let mut bad = r.clone();
        bad.acct = "acct_123".into();
        assert!(!bad.verify());
        assert!(r.job_id().starts_with(&format!("call:{tag}:")));

        let mut book = Book::default();
        let c = book.on_receipt(&r, now).expect("credited");
        assert_eq!(c.bytes, 5_000_000);
        assert_eq!(c.paid_usd, 0.0, "nothing charges call.relay yet");
        assert_eq!(c.completed_at_ms, (epoch + 1) * 60_000);
        assert_eq!(book.on_receipt(&r, now), None, "replay");
        let old = CallRelayReceipt::sign_with(&k, &tag, 1, epoch - MAX_EPOCH_AGE - 1, 1).unwrap();
        assert_eq!(book.on_receipt(&old, now), None);
        let future = CallRelayReceipt::sign_with(&k, &tag, 1, epoch + 5, 1).unwrap();
        assert_eq!(book.on_receipt(&future, now), None);
        let huge = CallRelayReceipt::sign_with(&k, &tag, u64::MAX, epoch - 1, 1).unwrap();
        assert_eq!(
            book.on_receipt(&huge, now).unwrap().bytes,
            max_receipt_bytes(),
            "bounded"
        );
        book.evict(now + 3_600_000);
        assert!(book.seen.is_empty());
    }

    #[test]
    fn stun_binding_framing() {
        let txid = [7u8; 12];
        let req = binding_request(&txid);
        assert_eq!(&req[0..2], &[0x00, 0x01]);
        assert_eq!(&req[2..4], &[0, 0], "no attributes");
        assert_eq!(&req[4..8], &[0x21, 0x12, 0xA4, 0x42]);
        let mut resp = req;
        resp[0..2].copy_from_slice(&[0x01, 0x01]);
        assert!(is_binding_success(&resp, &txid));
        assert!(
            !is_binding_success(&resp, &[8u8; 12]),
            "someone else's transaction"
        );
        assert!(
            !is_binding_success(&req, &txid),
            "a request is not a response"
        );
        assert!(!is_binding_success(&resp[..10], &txid));
        // Nothing listening: false, quickly.
        let free = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = free.local_addr().unwrap();
        drop(free);
        assert!(!stun_check(addr, Duration::from_millis(200)));
        // A fake STUN server answering on loopback.
        let srv = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = srv.local_addr().unwrap();
        std::thread::spawn(move || {
            let mut b = [0u8; 64];
            if let Ok((n, from)) = srv.recv_from(&mut b) {
                let mut r = b[..n].to_vec();
                r[0..2].copy_from_slice(&[0x01, 0x01]);
                let _ = srv.send_to(&r, from);
            }
        });
        assert!(stun_check(addr, Duration::from_secs(2)));
    }

    #[test]
    fn the_ad_carries_health_and_capacity_only_when_healthy() {
        let mut s = RelayStatus {
            running: true,
            healthy: false,
            host: Some("turn.example.com".into()),
            port: 3478,
            key: Some(NODE_PUB.into()),
            generation: 1,
            realm: "c0mpute.com".into(),
            region: Some("eu".into()),
            allocations: 3,
            max_allocations: 100,
            bps: 2_000_000,
            capacity_bps: 100_000_000,
            session_kbps: 4000,
            ..Default::default()
        };
        assert_eq!(s.ad_blob(), None, "an unhealthy relay is not discoverable");
        s.healthy = true;
        let b = s.ad_blob().unwrap();
        assert_eq!(b["host"], "turn.example.com");
        assert_eq!(b["port"], 3478);
        assert_eq!(b["key"], NODE_PUB);
        assert_eq!(b["allocations"], 3);
        assert_eq!(b["max_allocations"], 100);
        assert_eq!(b["bps"], 2_000_000);
        assert_eq!(b["capacity_bps"], 100_000_000);
        assert_eq!(b["region"], "eu");
        assert!(b.get("tls_port").is_none());
        assert!(!b.to_string().contains(SECRET), "never the secret");
        s.host = None;
        assert_eq!(s.ad_blob(), None);
    }

    #[test]
    fn node_key_is_created_once_and_private() {
        let d = std::env::temp_dir().join(format!("c0-rtc-key-{}", std::process::id()));
        let p = d.join("node.key");
        let a = load_or_create_node_key(&p).unwrap();
        let b = load_or_create_node_key(&p).unwrap();
        assert_eq!(public_hex(&a), public_hex(&b));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let _ = std::fs::remove_dir_all(&d);
    }
}
