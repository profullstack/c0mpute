//! Scallion client interoperability: two independent client surfaces.
//!
//! Native Scallion and OpenVPN Connect are *alternative* entry transports.
//! Neither is operational merely because a client can select its mode.
//! This file defines capability gating and hardened OpenVPN profile
//! generators. It does not run an OpenVPN server or forward traffic: the
//! EXPERIMENTAL opt-in entry gateway lives in `scallion_openvpn` (traffic)
//! and `c0mpute-core` (the supervised `openvpn` server).
//!
//! The live client must fail closed, without fallback to direct Internet
//! access or from one client mode to another, until audited multipath
//! encryption, DNS leak handling and exit enforcement are integrated.
//!
//! See docs/protocol/scallion-clients.md.

use std::net::Ipv4Addr;

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientMode {
    /// c0mpute's eventual native Scallion TUN client.
    Native,
    /// Standard OpenVPN clients using an optional opt-in gateway.
    OpenVpn,
}

impl ClientMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::OpenVpn => "openvpn",
        }
    }
}

/// Evidence verified by the *local* runtime, NOT a remote peer's claims.
/// Advertising these boolean flags over libp2p does not prove audit status.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct VerifiedComponents {
    pub encrypted_multihop_transport: bool,
    pub opt_in_exit_policy: bool,
    pub protected_dns_and_no_direct_fallback: bool,
    pub adversarial_e2e_tests: bool,
    pub independent_security_review: bool,
    pub native_tun_adapter: bool,
    pub openvpn_gateway_adapter: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ModeReadiness {
    pub mode: &'static str,
    pub ready: bool,
    /// Unsatisfied release/connection prerequisites, no silent fallback.
    pub blockers: Vec<&'static str>,
}

pub fn readiness(mode: ClientMode, components: VerifiedComponents) -> ModeReadiness {
    let mut blockers = Vec::new();
    if !components.encrypted_multihop_transport {
        blockers.push(
            "layered-encrypted multi-hop transport exists only as an unaudited experiment (no independent review; multi-host tests only on the project's own hosts, one operator)",
        );
    }
    if !components.opt_in_exit_policy {
        blockers.push("exit policy enforcement is wired into the experimental data plane but has not been reviewed");
    }
    if !components.protected_dns_and_no_direct_fallback {
        blockers.push("DNS, IPv4/IPv6 and fail-closed leak handling are not verified");
    }
    if !components.adversarial_e2e_tests {
        blockers.push("multi-node adversarial end-to-end tests have not passed");
    }
    if !components.independent_security_review {
        blockers.push("independent security review is outstanding");
    }
    match mode {
        ClientMode::Native if !components.native_tun_adapter => {
            blockers.push("native TUN client transport is not implemented");
        }
        ClientMode::OpenVpn if !components.openvpn_gateway_adapter => {
            blockers.push(
                "the opt-in OpenVPN entry gateway exists only as an experiment: tested with a stock OpenVPN 2.6 client between two hosts of one operator only, not with OpenVPN Connect on phones; not reviewed",
            );
        }
        _ => {}
    }
    ModeReadiness {
        mode: mode.as_str(),
        ready: blockers.is_empty(),
        blockers,
    }
}

/// What exists in code today, for diagnostics. Each piece is experimental,
/// off by default and unreviewed; none of it makes either client mode ready.
pub fn implemented_pieces() -> Vec<&'static str> {
    vec![
        "signed relay descriptors and a Noise-NK three-hop telescoped handshake (forward secret, per-hop authenticated)",
        "link transport over authenticated libp2p streams (/c0mpute/scallion/link/3), served only by nodes that opted in with `c0mpute scallion carry on`",
        "relay bounds: links and circuits per peer and in total, queued frames per link, max frame size, handshake and idle timeouts",
        "stream layer (begin, data, end, per-stream flow-control windows) with an exit that enforces the operator's exit policy (exit opt-in only; private, loopback, link-local and metadata addresses refused; no direct fallback)",
        "loopback-only SOCKS5 client (`c0mpute scallion start`, foreground): CONNECT by name or IPv4/IPv6, names resolved at the exit, UDP ASSOCIATE and BIND refused, fails closed with no direct fallback when no three-hop path exists",
        "client path lifecycle: a persisted guard set (rotated every 30 to 60 days), middle and exit ranked from passive timings of the client's own circuit builds with random slack and exploration, circuits retired for new streams after 10 minutes without cutting open streams",
        "experimental opt-in OpenVPN entry gateway (`c0mpute scallion openvpn on`, then `serve`, Linux only): a supervised stock `openvpn` server in an isolated network namespace, TCP sent through the SOCKS5 client over three-hop circuits, DNS answered by the gateway and resolved at the exit, UDP other than DNS dropped, IPv6 blocked, no direct fallback; the gateway sees each client's IP address; `c0mpute scallion openvpn profile` issues a per-device certificate profile",
        "tested in-process on loopback swarms and across three hosts of one operator (leak and chaos checks, docs/protocol/scallion-multihost-results.md): no independent-operator or adversarial testing yet",
    ]
}

/// On today's codebase neither client mode is network-ready. This function
/// intentionally does not read environment toggles or unauthenticated
/// network capabilities to claim readiness.
pub fn current_readiness(mode: ClientMode) -> ModeReadiness {
    readiness(mode, VerifiedComponents::default())
}

/// Builder input for a standard OpenVPN client profile. A future
/// authenticated gateway provisioning service must provide this information.
/// A profile cannot establish the Scallion network unless that gateway exists.
#[derive(Clone, Debug)]
pub struct OpenVpnGatewayProfile {
    pub host: String,
    pub port: u16,
    pub transport: OpenVpnTransport,
    /// Name in a certificate issued by the pinned CA.
    pub expected_server_name: String,
    /// Trusted PEM root certificate provided out of band by the operator.
    pub ca_certificate_pem: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenVpnTransport {
    Udp,
    Tcp,
}

/// Generate a basic OpenVPN Connect-compatible client profile for a
/// *provisioned, authenticated* gateway. No private key, access token or
/// password is embedded. The server must support auth-user-pass itself.
///
/// Deliberately do not add 'redirect-gateway': a profile alone cannot
/// establish a device-wide fail-closed kill switch or DNS-leak protection.
/// Full-tunnel operation must be enabled only after OS-specific E2E checks.
pub fn create_openvpn_profile(gateway: &OpenVpnGatewayProfile) -> Result<String> {
    let host = validate_host(&gateway.host)?;
    ensure!(gateway.port != 0, "OpenVPN port must be non-zero");
    let expected = validate_cert_name(&gateway.expected_server_name)?;
    let ca = validate_single_pem_certificate(&gateway.ca_certificate_pem)?;
    let proto = match gateway.transport {
        OpenVpnTransport::Udp => "udp",
        OpenVpnTransport::Tcp => "tcp-client",
    };
    Ok(format!(
        "client\ndev tun\nproto {proto}\nremote {host} {port}\nresolv-retry infinite\nnobind\npersist-key\npersist-tun\nremote-cert-tls server\nverify-x509-name {expected} name\ntls-version-min 1.2\nsetenv CLIENT_CERT 0\nauth-user-pass\nauth-nocache\nverb 3\n<ca>\n{ca}\n</ca>\n",
        port = gateway.port,
    ))
}

/// A per-device client certificate issued by the gateway's own CA, put in
/// the profile instead of a password (no `auth-user-pass`, so the server
/// runs no password script). The private key exists only in the profile.
#[derive(Clone)]
pub struct OpenVpnClientCertificate {
    pub certificate_pem: String,
    pub private_key_pem: String,
}

impl std::fmt::Debug for OpenVpnClientCertificate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenVpnClientCertificate").field("private_key_pem", &"<redacted>").finish_non_exhaustive()
    }
}

/// The comment block at the top of every gateway profile. Plain words, no
/// claims the code does not back.
pub const GATEWAY_PROFILE_HEADER: &str = "\
# c0mpute Scallion OpenVPN entry gateway profile (EXPERIMENTAL)
#
# Not a VPN product. No anonymity claim. Not production-ready: no independent
# security review; not tested with OpenVPN Connect on phones.
#
# The entry gateway SEES THIS DEVICE'S IP ADDRESS and every destination it
# connects to. The gateway operator can log both.
#
# What the gateway does with this device's traffic:
# - TCP goes through a three-hop Scallion circuit; if no circuit is available
#   the connection fails. There is no direct fallback.
# - DNS is answered by the gateway; names are resolved at the circuit's exit.
# - UDP other than DNS (QUIC, voice, games) is dropped. IPv6 is blocked.
#
# Kill switch: this profile routes everything into the tunnel, but while the
# app is disconnected or reconnecting your OS may send traffic directly. Turn
# on your platform's always-on VPN / block-without-VPN setting for that.
#
# This file holds this device's private key. Keep it private; do not share it.
";

/// A full-tunnel OpenVPN Connect profile for the operator's own entry
/// gateway, authenticated with a per-device certificate. Unlike
/// [`create_openvpn_profile`] it routes everything into the tunnel
/// (`redirect-gateway def1 ipv6`), blocks IPv6 (`block-ipv6`) and points DNS
/// at the gateway: the gateway itself enforces fail-closed handling
/// server-side, so the full tunnel cannot leak through it. It cannot stop
/// the OS from sending traffic while the tunnel is down (see the header).
pub fn create_openvpn_gateway_profile(
    gateway: &OpenVpnGatewayProfile,
    client: &OpenVpnClientCertificate,
) -> Result<String> {
    let host = validate_host(&gateway.host)?;
    ensure!(gateway.port != 0, "OpenVPN port must be non-zero");
    let expected = validate_cert_name(&gateway.expected_server_name)?;
    let ca = validate_single_pem(&gateway.ca_certificate_pem, "CERTIFICATE")?;
    let cert = validate_single_pem(&client.certificate_pem, "CERTIFICATE")?;
    let key = validate_single_pem(&client.private_key_pem, "PRIVATE KEY")?;
    let proto = match gateway.transport {
        OpenVpnTransport::Udp => "udp",
        OpenVpnTransport::Tcp => "tcp-client",
    };
    let dns = crate::scallion_openvpn::GATEWAY_DNS;
    Ok(format!(
        "{GATEWAY_PROFILE_HEADER}client\ndev tun\nproto {proto}\nremote {host} {port}\nresolv-retry infinite\nnobind\npersist-key\npersist-tun\nremote-cert-tls server\nverify-x509-name {expected} name\ntls-version-min 1.2\ndata-ciphers AES-256-GCM:CHACHA20-POLY1305:AES-128-GCM\nredirect-gateway def1 ipv6 bypass-dhcp\nblock-ipv6\ndhcp-option DNS {dns}\nauth-nocache\nverb 3\n<ca>\n{ca}\n</ca>\n<cert>\n{cert}\n</cert>\n<key>\n{key}\n</key>\n",
        port = gateway.port,
    ))
}

/// Whether [`create_openvpn_gateway_profile`] would accept this host and
/// port, so a caller can refuse them before it issues a certificate for a
/// profile that could not be written.
pub fn check_openvpn_gateway_target(host: &str, port: u16) -> Result<()> {
    validate_host(host)?;
    ensure!(port != 0, "OpenVPN port must be non-zero");
    Ok(())
}

fn validate_host(input: &str) -> Result<&str> {
    ensure!(!input.is_empty() && input.len() <= 253, "invalid OpenVPN gateway hostname length");
    ensure!(input.is_ascii(), "gateway name must be DNS ASCII (IDNA-encoded)");
    ensure!(!input.ends_with('.') && !input.starts_with('-'), "invalid gateway name");
    if let Ok(ip) = input.parse::<Ipv4Addr>() {
        ensure!(crate::scallion_exit::public_ip(ip.into()), "gateway must not use reserved IPv4 address");
        return Ok(input);
    }
    let labels: Vec<_> = input.split('.').collect();
    ensure!(labels.len() >= 2, "gateway must be a fully qualified domain");
    ensure!(labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && label.as_bytes().last().is_some_and(u8::is_ascii_alphanumeric)
            && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    }), "invalid gateway domain");
    let tld = labels[labels.len() - 1];
    ensure!(tld.len() >= 2 && tld.bytes().any(|byte| byte.is_ascii_alphabetic()), "invalid domain suffix");
    ensure!(!["local", "localhost", "internal", "lan", "home", "test", "invalid", "onion"].contains(&tld), "local or nonpublic gateway address");
    Ok(input)
}

fn validate_cert_name(input: &str) -> Result<&str> {
    ensure!(!input.is_empty() && input.len() <= 253, "invalid certificate name");
    ensure!(
        input.is_ascii()
            && input.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_')),
        "certificate name has unsafe characters"
    );
    ensure!(!input.starts_with('.') && !input.ends_with('.'), "invalid certificate name");
    Ok(input)
}

fn validate_single_pem_certificate(pem: &str) -> Result<String> {
    validate_single_pem(pem, "CERTIFICATE")
}

/// One PEM block with this label and nothing else, so nothing can be
/// injected into the profile around it.
fn validate_single_pem(pem: &str, label: &str) -> Result<String> {
    let pem = pem.replace("\r\n", "\n");
    let lines: Vec<_> = pem.trim().lines().collect();
    let begin = format!("-----BEGIN {label}-----");
    let end = format!("-----END {label}-----");
    ensure!(lines.len() >= 3, "{label} must contain a PEM block");
    ensure!(lines.first() == Some(&begin.as_str()), "{label} PEM header missing");
    ensure!(lines.last() == Some(&end.as_str()), "{label} PEM footer missing");
    let body = &lines[1..lines.len() - 1];
    ensure!(body.iter().all(|line| {
        !line.is_empty()
            && line.len() <= 128
            && line.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
    }), "{label} PEM contains invalid or injected content");
    let encoded_len: usize = body.iter().map(|line| line.len()).sum();
    ensure!((64..=64_000).contains(&encoded_len), "{label} PEM payload outside accepted limits");
    // A production certificate provisioner must also parse X.509 and
    // validate the root's identity independently of this syntax check.
    Ok(lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_PEM: &str = "-----BEGIN CERTIFICATE-----\nAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n-----END CERTIFICATE-----";

    fn demo_profile() -> OpenVpnGatewayProfile {
        OpenVpnGatewayProfile {
            host: "entry.example.org".into(),
            port: 1194,
            transport: OpenVpnTransport::Udp,
            expected_server_name: "entry.example.org".into(),
            ca_certificate_pem: SAMPLE_PEM.into(),
        }
    }

    #[test]
    fn default_readiness_is_closed_for_both_modes() {
        for mode in [ClientMode::Native, ClientMode::OpenVpn] {
            let status = current_readiness(mode);
            assert!(!status.ready);
            assert!(!status.blockers.is_empty());
        }
    }

    #[test]
    fn each_mode_has_independent_prerequisites_no_automatic_fallback() {
        let shared = VerifiedComponents {
            encrypted_multihop_transport: true,
            opt_in_exit_policy: true,
            protected_dns_and_no_direct_fallback: true,
            adversarial_e2e_tests: true,
            independent_security_review: true,
            native_tun_adapter: true,
            openvpn_gateway_adapter: false,
        };
        assert!(readiness(ClientMode::Native, shared).ready);
        assert!(!readiness(ClientMode::OpenVpn, shared).ready);
        let reverse = VerifiedComponents {
            native_tun_adapter: false,
            openvpn_gateway_adapter: true,
            ..shared
        };
        assert!(readiness(ClientMode::OpenVpn, reverse).ready);
        assert!(!readiness(ClientMode::Native, reverse).ready);
    }

    #[test]
    fn profile_uses_tls_verification_and_prompts_for_credentials() {
        let profile = create_openvpn_profile(&demo_profile()).unwrap();
        assert!(profile.contains("remote entry.example.org 1194"));
        assert!(profile.contains("proto udp"));
        assert!(profile.contains("remote-cert-tls server"));
        assert!(profile.contains("verify-x509-name entry.example.org name"));
        assert!(profile.contains("auth-user-pass\n"));
        assert!(profile.contains("setenv CLIENT_CERT 0\n"));
        assert!(profile.contains("<ca>\n-----BEGIN CERTIFICATE-----\n"));
        assert!(!profile.contains("redirect-gateway"));
        assert!(!profile.contains("script-security"));
    }

    #[test]
    fn rejects_untrusted_gateway_hosts_and_certificate_injection() {
        for host in [
            "localhost", "10.0.0.1", "127.0.0.1", "169.254.169.254",
            "entry.example.org\nscript-security 3",
            "entry.example.org;evil", "entry.example.org/../../", "entry.example.org ",
            "a..example.org", "entry.local", "0x7f000001", "2130706433",
        ] {
            let mut cfg = demo_profile();
            cfg.host = host.into();
            assert!(create_openvpn_profile(&cfg).is_err(), "accepted host {host}");
        }
        let mut cfg = demo_profile();
        cfg.ca_certificate_pem = SAMPLE_PEM.replace(
            "-----END CERTIFICATE-----",
            "</ca>\nscript-security 3\n-----END CERTIFICATE-----",
        );
        assert!(create_openvpn_profile(&cfg).is_err());
        let mut cfg = demo_profile();
        cfg.expected_server_name = "entry.example.org\nsetenv DEBUG YES".into();
        assert!(create_openvpn_profile(&cfg).is_err());
    }

    #[test]
    fn cannot_export_profile_with_missing_server_identity() {
        let mut cfg = demo_profile();
        cfg.expected_server_name.clear();
        assert!(create_openvpn_profile(&cfg).is_err());
        cfg = demo_profile();
        cfg.port = 0;
        assert!(create_openvpn_profile(&cfg).is_err());
        cfg = demo_profile();
        cfg.ca_certificate_pem = "NO CERTIFICATE".into();
        assert!(create_openvpn_profile(&cfg).is_err());
    }

    // A fake key, assembled at run time so secret scanners do not read the
    // test source as a leaked private key.
    const KEY_LABEL: &str = "PRIVATE KEY";

    fn sample_key() -> String {
        format!("-----BEGIN {KEY_LABEL}-----\n{}\n-----END {KEY_LABEL}-----", "B".repeat(64))
    }

    const SAMPLE_CERT: &str = "-----BEGIN CERTIFICATE-----\nCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC\n-----END CERTIFICATE-----";

    fn device() -> OpenVpnClientCertificate {
        OpenVpnClientCertificate { certificate_pem: SAMPLE_CERT.into(), private_key_pem: sample_key() }
    }

    #[test]
    fn gateway_profile_is_full_tunnel_with_ipv6_blocked_and_gateway_dns() {
        let profile = create_openvpn_gateway_profile(&demo_profile(), &device()).unwrap();
        for line in [
            "\nclient\n",
            "remote entry.example.org 1194\n",
            "redirect-gateway def1 ipv6 bypass-dhcp\n",
            "block-ipv6\n",
            "dhcp-option DNS 198.18.0.1\n",
            "remote-cert-tls server\n",
            "verify-x509-name entry.example.org name\n",
            "<cert>\n-----BEGIN CERTIFICATE-----\nCCCC",
        ] {
            assert!(profile.contains(line), "missing {line:?}");
        }
        assert!(profile.contains(&format!("<key>\n-----BEGIN {KEY_LABEL}-----\nBBBB")));
        // Certificate auth: no password prompt, no password-only marker,
        // no scripts, no plaintext secret other than this device's own key.
        for banned in ["auth-user-pass\n", "setenv CLIENT_CERT 0", "script-security", "\nup ", "\ndown ", "password", "tls-auth", "<secret>"] {
            assert!(!profile.contains(banned), "has {banned:?}");
        }
        assert_eq!(profile.matches(&format!("BEGIN {KEY_LABEL}")).count(), 1);
        // The honest header comes first.
        assert!(profile.starts_with("# c0mpute Scallion OpenVPN entry gateway profile (EXPERIMENTAL)"));
        assert!(profile.contains("SEES THIS DEVICE'S IP ADDRESS"));
        assert!(profile.contains("No anonymity claim"));
        assert!(profile.contains("Not a VPN product"));
        // Debug output never shows the key.
        assert!(!format!("{:?}", device()).contains("BBBB"));
    }

    #[test]
    fn gateway_profile_refuses_injected_or_wrong_pem() {
        let mut d = device();
        d.private_key_pem = sample_key().replace(
            &format!("-----END {KEY_LABEL}-----"),
            &format!("</key>\nscript-security 3\n-----END {KEY_LABEL}-----"),
        );
        assert!(create_openvpn_gateway_profile(&demo_profile(), &d).is_err());
        let mut d = device();
        d.private_key_pem = SAMPLE_CERT.into();
        assert!(create_openvpn_gateway_profile(&demo_profile(), &d).is_err(), "a certificate is not a key");
        let mut d = device();
        d.certificate_pem = format!("{SAMPLE_CERT}\n{SAMPLE_CERT}");
        assert!(create_openvpn_gateway_profile(&demo_profile(), &d).is_err(), "one block only");
        let mut cfg = demo_profile();
        cfg.host = "10.0.0.1".into();
        assert!(create_openvpn_gateway_profile(&cfg, &device()).is_err());
    }

    #[test]
    fn tcp_adapter_profile_is_explicit() {
        let mut cfg = demo_profile();
        cfg.transport = OpenVpnTransport::Tcp;
        let profile = create_openvpn_profile(&cfg).unwrap();
        assert!(profile.contains("proto tcp-client"));
    }
}
