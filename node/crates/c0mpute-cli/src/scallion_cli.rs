//! `c0mpute scallion`: client-mode diagnostics and relay participation.
//!
//! No proxy is started here and no traffic is carried. Users can choose
//! native (direct c0mpute app) or OpenVPN Connect compatibility, but
//! *neither* client mode becomes usable until a security-reviewed encrypted
//! data plane and adapter is actually built.
//!
//! What a node can do today is ADVERTISE relay roles: `relay on|off` and
//! `exit on|off` set what a worker says it would do (guard and middle by
//! default, exit only when the operator opts in), and `status` / `relays`
//! show that and the verified descriptors a running worker has heard.
//! `carry on` is the experimental opt-in to forward circuit cells.
//!
//! `start` runs the EXPERIMENTAL loopback SOCKS5 client in the foreground
//! (`c0mpute_core::scallion_client`): every connection is a stream through
//! a three-hop circuit, names are resolved at the exit, and with no eligible
//! path a connection is refused, never made directly. `status` shows it and
//! `stop` stops it. Not a VPN, no anonymity claim.
//!
//! `openvpn` is the EXPERIMENTAL, opt-in OpenVPN entry gateway
//! (`c0mpute_core::scallion_openvpn`): `on`/`off` opt in or out, `serve`
//! runs it in the foreground (Linux; supervises a stock `openvpn` it finds,
//! never installs one), `profile` issues a per-device `.ovpn`, `devices`
//! lists them, `revoke` cuts one device off (new connections only), `status`,
//! `stop` and `reset`. The gateway sees its clients' IP addresses; not a VPN
//! product, no anonymity claim.

use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use c0mpute_core::Config;
use c0mpute_core::scallion_client::{self as client, CLIENT_NOTE, ClientRun};
use c0mpute_core::scallion_node::{self as node, NOT_CARRYING, RELAYS_PATH, ScallionEnv};
use c0mpute_core::scallion_openvpn::{self as gateway, GATEWAY_NOTE, GatewayProto};
use c0mpute_net::scallion_clients::{ClientMode, current_readiness, implemented_pieces};
use c0mpute_net::scallion_participation::Participation;
use c0mpute_net::scallion_paths::PathPolicy;
use c0mpute_net::scallion_socks::{DEFAULT_SOCKS_PORT, require_loopback};
use clap::{Subcommand, ValueEnum};

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum ModeArg {
    Native,
    Openvpn,
}

impl From<ModeArg> for ClientMode {
    fn from(value: ModeArg) -> Self {
        match value {
            ModeArg::Native => ClientMode::Native,
            ModeArg::Openvpn => ClientMode::OpenVpn,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum OnOff {
    On,
    Off,
}

#[derive(Subcommand, Debug)]
pub enum ExitCmd {
    /// Opt in: advertise this node as an exit to the listed ports as well as
    /// guard and middle. Advertising only; no traffic leaves this node.
    On {
        /// TCP ports to advertise, comma-separated. Default: the ports
        /// already in the config (80,443 unless changed).
        #[arg(long, value_delimiter = ',')]
        ports: Option<Vec<u16>>,
    },
    /// Stop advertising the exit role (the default).
    Off,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum ProtoArg {
    Udp,
    Tcp,
}

impl From<ProtoArg> for GatewayProto {
    fn from(value: ProtoArg) -> Self {
        match value {
            ProtoArg::Udp => GatewayProto::Udp,
            ProtoArg::Tcp => GatewayProto::Tcp,
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum OpenvpnCmd {
    /// Opt in to running the EXPERIMENTAL OpenVPN entry gateway (off by
    /// default). Nothing starts until `c0mpute scallion openvpn serve`.
    On {
        /// Public port the gateway listens on and profiles dial.
        #[arg(long)]
        port: Option<u16>,
        /// udp (the OpenVPN default) or tcp (for networks that block UDP).
        #[arg(long, value_enum)]
        proto: Option<ProtoArg>,
    },
    /// Opt out (the default).
    Off,
    /// Run the EXPERIMENTAL gateway in the foreground (Linux only). It
    /// supervises a stock `openvpn` binary in an isolated network namespace;
    /// clients' TCP goes through three-hop Scallion circuits, DNS is resolved
    /// at the exit, other UDP is dropped, IPv6 is blocked, and there is no
    /// direct fallback. The gateway sees its clients' IP addresses. Not a
    /// VPN product; no anonymity claim.
    Serve {
        /// Address to listen on (all interfaces by default).
        #[arg(long, default_value = "0.0.0.0")]
        listen: IpAddr,
        /// Port (default: `[scallion] openvpn_port`, 1194).
        #[arg(long)]
        port: Option<u16>,
        /// udp or tcp (default: `[scallion] openvpn_proto`, udp).
        #[arg(long, value_enum)]
        proto: Option<ProtoArg>,
        /// The `openvpn` binary (default: found in PATH or /usr/sbin).
        #[arg(long)]
        openvpn: Option<PathBuf>,
        /// Use an already running Scallion SOCKS5 client (loopback only)
        /// instead of starting the gateway's own.
        #[arg(long)]
        socks: Option<SocketAddr>,
        /// Most devices connected at once.
        #[arg(long, default_value_t = gateway::DEFAULT_MAX_CLIENTS)]
        max_clients: u16,
        /// Choose middle and exit uniformly at random (see `scallion start`).
        #[arg(long)]
        uniform_paths: bool,
    },
    /// Issue a `.ovpn` profile for one device, with its own certificate from
    /// this gateway's CA. Written to a file (mode 0600); the private key is
    /// never printed.
    Profile {
        /// The public DNS name or address devices dial to reach this gateway.
        #[arg(long)]
        host: String,
        /// A name for the device (lowercase letters, digits, dashes).
        #[arg(long, default_value = "device")]
        name: String,
        /// Days the device certificate is valid.
        #[arg(long, default_value_t = 30)]
        days: u32,
        /// Port the device dials, if NAT maps a different public port.
        #[arg(long)]
        port: Option<u16>,
        /// udp or tcp (default: `[scallion] openvpn_proto`).
        #[arg(long, value_enum)]
        proto: Option<ProtoArg>,
        /// Output file (default: ./scallion-<name>.ovpn).
        #[arg(long)]
        out: Option<PathBuf>,
        /// Overwrite the output file if it exists.
        #[arg(long)]
        force: bool,
    },
    /// The gateway's state: opt-in, prerequisites on this host, and a running
    /// gateway's counters.
    Status {
        #[arg(long)]
        json: bool,
        /// The `openvpn` binary to check.
        #[arg(long)]
        openvpn: Option<PathBuf>,
    },
    /// Stop a running `c0mpute scallion openvpn serve`.
    Stop,
    /// List the device profiles this gateway issued: name, serial, expiry,
    /// and whether each is revoked.
    Devices {
        #[arg(long)]
        json: bool,
    },
    /// Cut one device off: revoke every certificate issued under its name.
    /// The gateway CA signs a new revocation list and a running gateway
    /// uses it for new connections within about a second, without a
    /// restart. A session that is already connected is NOT dropped (see
    /// the note this prints). Other devices are not affected. A profile
    /// issued for the same name afterwards works.
    Revoke {
        /// The device name the profile was issued with (`--name`).
        #[arg(long)]
        name: String,
    },
    /// Delete the gateway's CA and server key. Every profile issued so far
    /// stops working; the next `serve` or `profile` makes a new CA. To cut
    /// off one device only, use `revoke`.
    Reset {
        /// Confirm.
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand, Debug)]
pub enum ScallionCmd {
    /// Report both supported client modes and their actual readiness.
    Modes {
        /// Print machine-readable status.
        #[arg(long)]
        json: bool,
    },
    /// Diagnose a single client mode without starting a tunnel.
    Doctor {
        /// Select native Scallion or OpenVPN compatibility.
        #[arg(long, value_enum, default_value = "native")]
        mode: ModeArg,
        /// Print machine-readable status.
        #[arg(long)]
        json: bool,
    },
    /// Which relay roles this node advertises (guard, middle, exit) and why,
    /// what a running worker reports, and the SOCKS5 client's circuits and
    /// streams when `c0mpute scallion start` is running.
    Status {
        /// Print machine-readable status.
        #[arg(long)]
        json: bool,
        /// The local worker's gateway, asked what it advertises and knows.
        #[arg(long, default_value = "http://127.0.0.1:7777")]
        gateway: String,
    },
    /// Turn relay participation on (the default) or off. On: the worker
    /// advertises itself as a guard and middle relay. Off: it advertises no
    /// Scallion role at all, exit included. Advertising only.
    Relay {
        #[arg(value_enum)]
        state: OnOff,
    },
    /// Opt in or out of advertising this node as an exit. Off by default
    /// and never turned on by anything but the operator.
    Exit {
        #[command(subcommand)]
        cmd: ExitCmd,
    },
    /// Opt in or out of actually carrying circuits (EXPERIMENTAL, off by
    /// default). On: the worker accepts Scallion link streams and forwards
    /// layered-encrypted cells; with `exit on` as well it opens exit streams
    /// under the exit policy. Unreviewed; not a VPN.
    Carry {
        #[arg(value_enum)]
        state: OnOff,
    },
    /// Run the EXPERIMENTAL Scallion SOCKS5 client in the foreground, on
    /// loopback only. Each connection goes through a three-hop circuit; the
    /// exit resolves names (use socks5h / --socks5-hostname so the app does
    /// not resolve them itself). With no eligible path a connection is
    /// refused, never made directly. Unreviewed; not a VPN; no anonymity
    /// claim. Stop with Ctrl-C or `c0mpute scallion stop`.
    Start {
        /// Loopback port to listen on.
        #[arg(long, default_value_t = DEFAULT_SOCKS_PORT)]
        port: u16,
        /// Loopback address to listen on (127.0.0.1 or ::1). Anything else
        /// is refused.
        #[arg(long, default_value = "127.0.0.1")]
        bind: IpAddr,
        /// Choose middle and exit uniformly at random instead of ranking
        /// them by this client's own circuit timings. The guard is pinned
        /// either way.
        #[arg(long)]
        uniform_paths: bool,
    },
    /// Stop a running `c0mpute scallion start`.
    Stop,
    /// Your Scallion bandwidth this month: used, free left, paid and what it
    /// cost, and what the relays on your own nodes earned. Normal use is
    /// free (a monthly allowance); heavy use is paid per GB from your
    /// balance. Same numbers as c0mpute.com/dashboard/scallion.
    Usage {
        /// Print machine-readable stats.
        #[arg(long)]
        json: bool,
    },
    /// The EXPERIMENTAL opt-in OpenVPN entry gateway: lets stock OpenVPN
    /// clients (OpenVPN Connect) send TCP through Scallion circuits. Off by
    /// default; Linux only; the gateway sees its clients' IP addresses. Not a
    /// VPN product; no anonymity claim.
    Openvpn {
        #[command(subcommand)]
        cmd: OpenvpnCmd,
    },
    /// List the relays a running worker has heard advertise, with the roles
    /// in their verified descriptors. A list of advertisements: no circuit
    /// is built through them.
    Relays {
        /// Print machine-readable output.
        #[arg(long)]
        json: bool,
        /// The local worker's gateway.
        #[arg(long, default_value = "http://127.0.0.1:7777")]
        gateway: String,
    },
}

const RESTART_HINT: &str = "restart the worker to apply it (a running worker keeps advertising what it started with).";

async fn fetch_relays(gateway: &str) -> Result<serde_json::Value> {
    let url = format!("{}{}", gateway.trim_end_matches('/'), RELAYS_PATH);
    let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build()?;
    let res = http.get(&url).send().await.with_context(|| format!("reach the local worker at {url}"))?;
    ensure!(res.status().is_success(), "{url} answered {}", res.status());
    res.json().await.with_context(|| format!("read {url}"))
}

fn list_of(value: &serde_json::Value) -> String {
    let items: Vec<String> = value
        .as_array()
        .map(|a| a.iter().map(|v| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())).collect())
        .unwrap_or_default();
    if items.is_empty() { "none".to_string() } else { items.join(",") }
}

/// The exit opt-in on a config: `ports` (or the ones already configured) go
/// through the same checks the worker applies, so a bad list is refused
/// here instead of silently leaving exit off. Nothing changes on an error.
fn exit_on(cfg: &mut Config, ports: Option<Vec<u16>>) -> Result<Participation> {
    let ports = ports.unwrap_or_else(|| cfg.scallion.exit_ports.clone());
    let checked = Participation::with_exit(ports).context("exit ports")?;
    cfg.scallion.exit = true;
    cfg.scallion.exit_ports = checked.exit_ports().to_vec();
    Ok(checked)
}

/// The SOCKS5 listen address, refused unless it is loopback.
fn socks_listen(bind: IpAddr, port: u16) -> Result<SocketAddr> {
    let addr = SocketAddr::new(bind, port);
    require_loopback(&addr)?;
    Ok(addr)
}

/// The client section of `scallion status`, as text.
fn gb(b: u64) -> String {
    let g = b as f64 / (1u64 << 30) as f64;
    if g >= 1.0 { format!("{g:.2} GB") } else { format!("{:.1} MB", b as f64 / (1u64 << 20) as f64) }
}

/// One line about the allowance, from a running client's billing status.
fn print_billing(b: &serde_json::Value) {
    if b.is_null() {
        return;
    }
    let srv = &b["server"];
    let allowed = b["allowed"].as_bool().unwrap_or(false);
    let left = match b["budget_left_bytes"].as_u64() {
        Some(n) => gb(n),
        None => "unlimited".into(),
    };
    println!(
        "  bandwidth: {} this month ({} free left, {} paid, ${:.4} spent); may carry {left} before the next report",
        gb(srv["used_bytes_month"].as_u64().unwrap_or(0)),
        gb(srv["free_left_bytes"].as_u64().unwrap_or(0)),
        gb(srv["paid_bytes_month"].as_u64().unwrap_or(0)),
        srv["spent_usd_month"].as_f64().unwrap_or(0.0),
    );
    if !allowed {
        println!(
            "  PAUSED: {} Top up: {}",
            srv["reason"].as_str().unwrap_or("the allowance is spent."),
            srv["top_up"].as_str().unwrap_or("https://c0mpute.com/checkout")
        );
    }
    if let Some(e) = srv["last_error"].as_str() {
        println!("  billing: last report not delivered ({e}); resent automatically");
    }
}

async fn run_usage(json: bool) -> Result<()> {
    let account = c0mpute_core::scallion_billing::Account::from_env()
        .ok_or_else(|| anyhow::anyhow!(c0mpute_core::scallion_billing::NOT_SIGNED_IN))?;
    let res = reqwest::Client::new()
        .get(format!("{}/api/v1/scallion/stats", account.base_url))
        .bearer_auth(&account.key)
        .send()
        .await
        .context("reach c0mpute.com")?;
    let status = res.status();
    let v: serde_json::Value = res.json().await.unwrap_or_default();
    ensure!(status.is_success(), "c0mpute.com answered {status}: {}", v.pointer("/error/message").and_then(|m| m.as_str()).unwrap_or("no detail"));
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    let a = &v["allowance"];
    println!("Scallion bandwidth, {}", a["month"].as_str().unwrap_or("this month"));
    if a["unlimited"].as_bool() == Some(true) {
        println!("  unmetered account: {} used", gb(a["used_bytes_month"].as_u64().unwrap_or(0)));
    } else {
        println!(
            "  used {} of {} free; {} free left",
            gb(a["used_bytes_month"].as_u64().unwrap_or(0)),
            gb(a["free_bytes_month"].as_u64().unwrap_or(0)),
            gb(a["free_left_bytes"].as_u64().unwrap_or(0))
        );
        println!(
            "  paid {} at ${}/GB: ${:.4}; balance {}",
            gb(a["paid_bytes_month"].as_u64().unwrap_or(0)),
            a["usd_per_gb"].as_f64().unwrap_or(0.0),
            a["spent_usd_month"].as_f64().unwrap_or(0.0),
            a["balance_usd"].as_f64().map(|b| format!("${b:.4}")).unwrap_or_else(|| "none".into())
        );
        if a["allowed"].as_bool() != Some(true) {
            println!("  PAUSED: {} Top up: {}", a["reason"].as_str().unwrap_or(""), a["top_up"].as_str().unwrap_or(""));
        }
    }
    let r = &v["relays"];
    let nodes = r["node_count"].as_u64().unwrap_or(0);
    if nodes > 0 {
        println!(
            "  your relays ({nodes} nodes): carried {} this month, earned ${:.4} this month, ${:.4} all time (after the {}% fee)",
            gb(r["carried_bytes_month"].as_u64().unwrap_or(0)),
            r["earned_usd_month"].as_f64().unwrap_or(0.0),
            r["earned_usd_total"].as_f64().unwrap_or(0.0),
            a["house_fee_pct"].as_u64().unwrap_or(5)
        );
    }
    println!("  relays earn from paid GB: guard 1 share, middle 1, exit 2 (exits earn double). Dashboard: {}/dashboard/scallion", account.base_url);
    Ok(())
}

fn print_client_status(status: Option<&serde_json::Value>) {
    println!("Scallion SOCKS5 client (experimental, not production-ready)");
    let Some(s) = status else {
        println!("  not running (`c0mpute scallion start` runs it in the foreground)");
        return;
    };
    println!(
        "  running: socks5h://{} (pid {})",
        s["listen"].as_str().unwrap_or("?"),
        s["pid"]
    );
    println!(
        "  relays heard: {} ({} exits)",
        s["relays_known"].as_u64().unwrap_or(0),
        s["exits_known"].as_u64().unwrap_or(0)
    );
    let socks = &s["socks"];
    println!(
        "  streams: {} open (max {}), {} opened, {} refused, {} with no eligible path",
        socks["streams"].as_u64().unwrap_or(0),
        socks["max_streams"].as_u64().unwrap_or(0),
        socks["streams_opened"].as_u64().unwrap_or(0),
        socks["streams_refused"].as_u64().unwrap_or(0),
        socks["no_path"].as_u64().unwrap_or(0)
    );
    let paths = &socks["paths"];
    println!(
        "  paths: {} middle and exit, {} edges measured from own circuits, new circuit every {} s",
        paths["selection"].as_str().unwrap_or("?"),
        paths["edges_measured"].as_u64().unwrap_or(0),
        paths["circuit_lifetime_secs"].as_u64().unwrap_or(0)
    );
    print_billing(&s["billing"]);
    let guards = paths["guards"].as_array().cloned().unwrap_or_default();
    println!("  pinned guards: {}", guards.len());
    for g in &guards {
        let state = match (g["listed"].as_bool(), g["usable"].as_bool()) {
            (Some(true), Some(true)) => "usable",
            (Some(true), _) => "waiting after a failure",
            _ => "not heard",
        };
        println!("    {} ({state})", g["peer_id"].as_str().unwrap_or("?"));
    }
    let circuits = socks["circuits"].as_array().cloned().unwrap_or_default();
    println!(
        "  circuits: {} of at most {} ({} built on a ranked path, {} rotated out), {} isolation key(s), at most {} circuit(s) a key",
        circuits.len(),
        socks["max_circuits"].as_u64().unwrap_or(0),
        socks["circuits_ranked"].as_u64().unwrap_or(0),
        socks["circuits_rotated"].as_u64().unwrap_or(0),
        socks["isolation_keys"].as_u64().unwrap_or(0),
        socks["max_circuits_per_key"].as_u64().unwrap_or(0)
    );
    for c in &circuits {
        let path: Vec<&str> = c["path"].as_array().into_iter().flatten().filter_map(|p| p.as_str()).collect();
        println!(
            "    #{}: {} hops, {} streams, exit ports {}, {} path, build steps {} ms{}",
            c["id"],
            c["hops"],
            c["streams"],
            list_of(&c["exit_ports"]),
            c["chosen"].as_str().unwrap_or("?"),
            list_of(&c["build_ms"]),
            if c["retired"].as_bool() == Some(true) { ", retired (no new streams)" } else { "" }
        );
        for (role, peer) in ["guard ", "middle", "exit  "].iter().zip(&path) {
            println!("      {role} {peer}");
        }
    }
}

/// The prerequisite lines of `doctor --mode openvpn` and `openvpn status`.
fn print_gateway_prereqs(info: &serde_json::Value) {
    println!("  opt-in: {}", info["opt_in"].as_str().unwrap_or("?"));
    if info["platform_supported"].as_bool() != Some(true) {
        println!("  platform: not supported (Linux only)");
    }
    match info["openvpn"]["found"].as_bool() {
        Some(true) => println!(
            "  openvpn: {} ({})",
            info["openvpn"]["version"].as_str().unwrap_or("?"),
            info["openvpn"]["path"].as_str().unwrap_or("?")
        ),
        _ => println!("  openvpn: {}", info["openvpn"]["error"].as_str().unwrap_or("not found")),
    }
    match info["namespace"]["ok"].as_bool() {
        Some(true) => println!("  namespace: ok ({})", info["namespace"]["mode"].as_str().unwrap_or("?")),
        _ => println!("  namespace: {}", info["namespace"]["error"].as_str().unwrap_or("not available")),
    }
}

fn private_mode(cfg: &Config) -> bool {
    cfg.private.enabled || c0mpute_core::private::env_forces_private()
}

async fn run_openvpn(cmd: OpenvpnCmd, config_path: &Path) -> Result<()> {
    let dir = gateway::gateway_dir();
    match cmd {
        OpenvpnCmd::On { port, proto } => {
            let mut cfg = Config::load_or_default(config_path)?;
            if let Some(p) = port {
                ensure!(p != 0, "--port must be non-zero");
                cfg.scallion.openvpn_port = p;
            }
            if let Some(p) = proto {
                cfg.scallion.openvpn_proto = p.into();
            }
            cfg.scallion.openvpn_gateway = true;
            cfg.save(config_path)?;
            println!(
                "openvpn on: this node may run the experimental OpenVPN entry gateway on {} port {}.",
                cfg.scallion.openvpn_proto.as_str(),
                cfg.scallion.openvpn_port
            );
            println!("  Nothing runs until `c0mpute scallion openvpn serve` (foreground, Linux only).");
            if let Err(why) = gateway::opt_in(true, gateway::env_value().as_deref(), private_mode(&cfg)) {
                println!("note: the gateway still stays off here: {why}");
            }
            println!("{GATEWAY_NOTE}");
        }
        OpenvpnCmd::Off => {
            let mut cfg = Config::load_or_default(config_path)?;
            cfg.scallion.openvpn_gateway = false;
            cfg.save(config_path)?;
            println!("openvpn off: this node will not run the OpenVPN entry gateway (the default).");
            if gateway::read_status(&dir).is_some() {
                println!("note: a gateway is running now; stop it with `c0mpute scallion openvpn stop`.");
            }
        }
        OpenvpnCmd::Serve { listen, port, proto, openvpn, socks, max_clients, uniform_paths } => {
            let cfg = Config::load_or_default(config_path)?;
            if let Err(why) = gateway::opt_in(cfg.scallion.openvpn_gateway, gateway::env_value().as_deref(), private_mode(&cfg)) {
                anyhow::bail!("the OpenVPN entry gateway is not enabled: {why}");
            }
            ensure!((1..=256).contains(&max_clients), "--max-clients must be 1..=256");
            println!("{GATEWAY_NOTE}");
            #[cfg(target_os = "linux")]
            {
                let port = port.unwrap_or(cfg.scallion.openvpn_port);
                ensure!(port != 0, "port must be non-zero");
                let opts = gateway::ServeOptions {
                    dir,
                    listen: SocketAddr::new(listen, port),
                    proto: proto.map(Into::into).unwrap_or(cfg.scallion.openvpn_proto),
                    openvpn,
                    socks,
                    max_clients,
                    paths: PathPolicy { ranking: !uniform_paths, ..PathPolicy::default() },
                };
                gateway::serve(opts).await?;
                println!("Scallion OpenVPN entry gateway stopped.");
            }
            #[cfg(not(target_os = "linux"))]
            {
                let _ = (listen, port, proto, openvpn, socks, uniform_paths);
                anyhow::bail!("the OpenVPN entry gateway runs on Linux only (network namespaces and TUN)");
            }
        }
        OpenvpnCmd::Profile { host, name, days, port, proto, out, force } => {
            let cfg = Config::load_or_default(config_path)?;
            gateway::check_device_name(&name)?;
            let port = port.unwrap_or(cfg.scallion.openvpn_port);
            let proto = proto.map(Into::into).unwrap_or(cfg.scallion.openvpn_proto);
            let out = out.unwrap_or_else(|| PathBuf::from(format!("scallion-{name}.ovpn")));
            if out.exists() && !force {
                anyhow::bail!("{} exists; pass --force to overwrite it", out.display());
            }
            let pki = gateway::load_or_create_pki(&gateway::pki_dir(&dir))?;
            let (text, record) = gateway::issue_device_profile(&pki, &name, days, &host, port, proto)?;
            gateway::write_profile(&out, &text, force)?;
            println!("Wrote {} (mode 0600) for device \"{}\", valid {days} days.", out.display(), record.name);
            println!("  It dials {host} {} {port} and holds this device's private key: move it to the device", proto.as_str());
            println!("  privately (not by email or chat) and import it in OpenVPN Connect.");
            println!("  The gateway sees this device's IP address. Experimental; not a VPN product; no anonymity claim.");
            if gateway::opt_in(cfg.scallion.openvpn_gateway, gateway::env_value().as_deref(), private_mode(&cfg)).is_err() {
                println!("note: the gateway is not enabled on this node yet (`c0mpute scallion openvpn on`, then `serve`).");
            }
        }
        OpenvpnCmd::Status { json, openvpn } => {
            let cfg = Config::load_or_default(config_path)?;
            let info = gateway::prerequisites_json(openvpn.as_deref(), cfg.scallion.openvpn_gateway);
            let running = gateway::read_status(&dir);
            let socks = client::read_status(&gateway::client_dir(&dir));
            let pki = gateway::load_pki(&gateway::pki_dir(&dir)).ok();
            let issued = pki.as_ref().map(gateway::issued_devices).unwrap_or_default();
            // `None`: no PKI yet. `Err`: the revocation record is unreadable.
            let devices = pki.as_ref().map(gateway::device_list).transpose().map_err(|e| format!("{e:#}"));
            let crl = pki.as_ref().and_then(|p| gateway::crl_info(p).ok());
            if json {
                let out = serde_json::json!({
                    "prerequisites": info,
                    "port": cfg.scallion.openvpn_port,
                    "proto": cfg.scallion.openvpn_proto.as_str(),
                    "gateway": running.unwrap_or_else(|| serde_json::json!({"running": false})),
                    "socks_client": socks,
                    "devices_issued": issued.iter().map(|d| serde_json::json!({"name": d.name, "not_after_unix": d.not_after_unix})).collect::<Vec<_>>(),
                    // Every issued certificate with its serial and whether it
                    // is revoked; an error string if the record is unreadable.
                    "devices": match &devices {
                        Ok(list) => serde_json::json!(list.clone().unwrap_or_default()),
                        Err(e) => serde_json::json!({"error": e}),
                    },
                    // The revocation list in the PKI. A running gateway
                    // reports the one openvpn reads under gateway.crl.
                    "crl": crl,
                    "production_ready": false,
                });
                println!("{}", serde_json::to_string_pretty(&out)?);
                return Ok(());
            }
            println!("Scallion OpenVPN entry gateway (experimental, not production-ready)");
            print_gateway_prereqs(&info);
            println!("  configured: {} port {}", cfg.scallion.openvpn_proto.as_str(), cfg.scallion.openvpn_port);
            println!("  device profiles issued: {}", issued.len());
            match &devices {
                Ok(Some(list)) => {
                    let count = |state: &str| list.iter().filter(|d| d.state == state).count();
                    println!(
                        "  device certificates: {} active, {} revoked, {} expired (`c0mpute scallion openvpn devices` lists them)",
                        count("active"),
                        count("revoked"),
                        count("expired")
                    );
                }
                Ok(None) => {}
                Err(e) => println!("  device certificates: the revocation record cannot be read ({e})"),
            }
            match &running {
                None => println!("  not running (`c0mpute scallion openvpn serve` runs it in the foreground)"),
                Some(s) => {
                    let shim = &s["shim"];
                    println!(
                        "  running: {} {} (pid {}), {} connection(s), openvpn {}",
                        s["proto"].as_str().unwrap_or("?"),
                        s["listen"].as_str().unwrap_or("?"),
                        s["pid"],
                        s["connections"],
                        s["openvpn"]["version"].as_str().unwrap_or("?")
                    );
                    println!(
                        "  tcp: {} open, {} carried, {} with no circuit (closed), {} refused (private or IPv6), {} over the limit",
                        shim["tcp_open"], shim["tcp_opened"], shim["tcp_socks_failed"], shim["tcp_refused"], shim["tcp_over_limit"]
                    );
                    println!(
                        "  dns: {} answered ({} names held); udp dropped: {}; ipv6 dropped: {}; other dropped: {}",
                        shim["dns_answered"], shim["dns_names_held"], shim["udp_dropped"], shim["ipv6_dropped"], shim["other_dropped"]
                    );
                    println!("  direct fallback: never");
                    let staged = &s["crl"];
                    if staged.is_object() {
                        let current = crl.as_ref().is_some_and(|c| staged["sha256"].as_str() == Some(c.sha256.as_str()));
                        println!(
                            "  revocation list in use: #{} ({} revoked){}",
                            staged["number"],
                            staged["revoked"],
                            if current { "" } else { "; a newer list is being picked up" }
                        );
                    }
                }
            }
            if running.is_some() {
                println!();
                print_client_status(socks.as_ref());
            }
            println!("{GATEWAY_NOTE}");
        }
        OpenvpnCmd::Stop => {
            if gateway::request_stop(&dir)? {
                for _ in 0..80 {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    if gateway::read_status(&dir).is_none() {
                        println!("Scallion OpenVPN entry gateway stopped.");
                        return Ok(());
                    }
                }
                println!("asked the gateway to stop; it has not exited yet (check `c0mpute scallion openvpn status`).");
            } else {
                println!("no Scallion OpenVPN entry gateway is running.");
            }
        }
        OpenvpnCmd::Devices { json } => {
            let Ok(pki) = gateway::load_pki(&gateway::pki_dir(&dir)) else {
                if json {
                    println!("[]");
                } else {
                    println!("This gateway has issued no device profiles (`c0mpute scallion openvpn profile --host <name>`).");
                }
                return Ok(());
            };
            let list = gateway::device_list(&pki)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&list)?);
                return Ok(());
            }
            if list.is_empty() {
                println!("This gateway has issued no device profiles (`c0mpute scallion openvpn profile --host <name>`).");
                return Ok(());
            }
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
            println!("{:<32}  {:<8}  {:<18}  SERIAL", "DEVICE", "STATE", "EXPIRES");
            for d in &list {
                let left = d.not_after_unix - now;
                let expires = if left <= 0 { "expired".to_string() } else { format!("in {} day(s)", (left + 86_399) / 86_400) };
                println!("{:<32}  {:<8}  {:<18}  {}", d.name, d.state, expires, d.serial);
            }
            println!("Revoke one with `c0mpute scallion openvpn revoke --name <device>`. A revoked or expired certificate cannot start a new connection.");
        }
        OpenvpnCmd::Revoke { name } => {
            gateway::check_device_name(&name)?;
            let pki = gateway::load_pki(&gateway::pki_dir(&dir))
                .context("this gateway has no CA yet, so it has issued no profile to revoke")?;
            ensure!(
                gateway::owns_pki(&pki),
                "{} belongs to another user: run `revoke` as the user who runs the gateway, so the gateway can still read what this writes",
                pki.dir.display()
            );
            let done = gateway::revoke_device(&pki, &name)?;
            if done.serials.is_empty() {
                println!("Device \"{name}\" was already revoked: nothing changed (revocation list #{}).", done.crl.number);
            } else {
                println!(
                    "Revoked device \"{name}\": {} certificate(s) (serial {}). Revocation list #{} now names {} certificate(s).",
                    done.serials.len(),
                    done.serials.join(", "),
                    done.crl.number,
                    done.crl.revoked
                );
            }
            // A running gateway stages the new list on its one-second tick;
            // wait until its status reports this exact list.
            if gateway::read_status(&dir).is_some() {
                let mut loaded = false;
                for _ in 0..50 {
                    let in_use = gateway::read_status(&dir).and_then(|s| s["crl"]["sha256"].as_str().map(str::to_string));
                    if in_use.as_deref() == Some(done.crl.sha256.as_str()) {
                        loaded = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
                ensure!(
                    loaded,
                    "the running gateway did not report the new revocation list within 5 seconds. The revocation is recorded, but do not rely on it until `c0mpute scallion openvpn status` shows revocation list #{} in use, or restart the gateway.",
                    done.crl.number
                );
                println!("  The running gateway now checks this list: a new connection with a revoked certificate is refused.");
                // The list only stops new handshakes. End what is connected
                // now, by the device's certificate name, after the list is
                // in use so that the device cannot simply reconnect.
                let (gw_dir, device) = (dir.clone(), name.clone());
                let ended = tokio::task::spawn_blocking(move || {
                    gateway::end_device_sessions(&gw_dir, &device, std::time::Duration::from_secs(5))
                })
                .await
                .map_err(|e| anyhow::anyhow!("{e}"))
                .and_then(|r| r);
                let report = gateway::revoke_report(&ended);
                println!("  {report}");
                println!("  Other devices stay connected. `c0mpute scallion openvpn profile --name {name} ...` issues a new certificate that works.");
                ensure!(ended.is_ok(), "{report}");
            } else {
                println!("  revoked; no gateway is running, so there is no live session. The next `c0mpute scallion openvpn serve` starts with this list.");
                println!("  `c0mpute scallion openvpn profile --name {name} ...` issues a new certificate that works.");
            }
        }
        OpenvpnCmd::Reset { yes } => {
            ensure!(yes, "this deletes the gateway's CA: every issued profile stops working. Pass --yes to confirm.");
            ensure!(gateway::read_status(&dir).is_none(), "stop the running gateway first (`c0mpute scallion openvpn stop`)");
            gateway::reset_pki(&gateway::pki_dir(&dir))?;
            println!("Gateway CA and server key deleted: every profile issued so far no longer connects.");
        }
    }
    Ok(())
}

fn resolved_for(cfg: &Config) -> node::Resolved {
    let private = cfg.private.enabled || c0mpute_core::private::env_forces_private();
    cfg.scallion.resolve(&ScallionEnv::from_process(), private)
}

pub async fn run(cmd: ScallionCmd, config_path: &Path) -> Result<()> {
    match cmd {
        ScallionCmd::Modes { json } => {
            let modes = [
                current_readiness(ClientMode::Native),
                current_readiness(ClientMode::OpenVpn),
            ];
            if json {
                println!("{}", serde_json::to_string_pretty(&modes)?);
            } else {
                for status in modes {
                    println!(
                        "{}: {}",
                        status.mode,
                        if status.ready { "ready" } else { "not ready" }
                    );
                    for blocker in status.blockers {
                        println!("  - {blocker}");
                    }
                }
            }
        }
        ScallionCmd::Doctor { mode, json } => {
            let status = current_readiness(mode.into());
            let gateway_info = matches!(mode, ModeArg::Openvpn).then(|| {
                let cfg = Config::load_or_default(config_path).unwrap_or_default();
                gateway::prerequisites_json(None, cfg.scallion.openvpn_gateway)
            });
            if json {
                let mut out = serde_json::to_value(&status)?;
                out["built_experimental"] = serde_json::json!(implemented_pieces());
                out["production_ready"] = serde_json::json!(false);
                if let Some(info) = gateway_info {
                    out["experimental_gateway"] = info;
                }
                println!("{}", serde_json::to_string_pretty(&out)?);
            } else {
                println!(
                    "Scallion {}: {}",
                    status.mode,
                    if status.ready { "ready" } else { "not ready" }
                );
                for blocker in status.blockers {
                    println!("  - {blocker}");
                }
                println!("Built so far (experimental, off by default, not reviewed):");
                for piece in implemented_pieces() {
                    println!("  + {piece}");
                }
                if let Some(info) = gateway_info {
                    println!("An experimental OpenVPN entry gateway is available (not production-ready):");
                    print_gateway_prereqs(&info);
                }
                println!("Not production-ready. No anonymity claim.");
            }
        }
        ScallionCmd::Status { json, gateway } => {
            let cfg = Config::load_or_default(config_path)?;
            let resolved = resolved_for(&cfg);
            let worker = fetch_relays(&gateway).await;
            let socks_client = client::read_status(&client::client_dir());
            if json {
                let mut out = node::status_json(&resolved);
                out["socks_client"] = socks_client.unwrap_or_else(|| {
                    serde_json::json!({ "running": false, "production_ready": false, "note": CLIENT_NOTE })
                });
                out["config_path"] = serde_json::json!(config_path);
                out["config"] = serde_json::to_value(&cfg.scallion)?;
                out["worker"] = match &worker {
                    Ok(w) => serde_json::json!({
                        "reachable": true,
                        "self": w.get("self"),
                        "known_relays": w.get("relays").and_then(|r| r.as_array()).map(|a| a.len()),
                    }),
                    Err(e) => serde_json::json!({ "reachable": false, "error": format!("{e:#}") }),
                };
                println!("{}", serde_json::to_string_pretty(&out)?);
                return Ok(());
            }
            let p = &resolved.participation;
            println!("Scallion relay participation (advertise only)");
            println!(
                "  relay: {}   (from {})",
                if p.relays() { "on, advertises guard + middle" } else { "off, advertises no relay role" },
                resolved.relay_source
            );
            if p.exits() {
                println!(
                    "  exit:  on, advertises exit to ports {}   (from {})",
                    p.exit_ports().iter().map(u16::to_string).collect::<Vec<_>>().join(","),
                    resolved.exit_source
                );
            } else {
                println!("  exit:  off   (from {}; opt in with `c0mpute scallion exit on`)", resolved.exit_source);
            }
            if !resolved.operator.is_empty() {
                println!("  operator label: {}", resolved.operator);
            }
            for w in &resolved.warnings {
                println!("  warning: {w}");
            }
            println!("  config: {}", config_path.display());
            match &worker {
                Ok(w) => {
                    match w.get("self").filter(|s| !s.is_null()) {
                        Some(me) => println!(
                            "  running worker: advertises {} (exit ports: {})",
                            list_of(&me["roles"]),
                            list_of(&me["exit_ports"])
                        ),
                        None => println!("  running worker: advertises no relay role"),
                    }
                    let known = w.get("relays").and_then(|r| r.as_array()).map(|a| a.len()).unwrap_or(0);
                    println!("  relays heard from peers: {known} (`c0mpute scallion relays`)");
                }
                Err(_) => println!(
                    "  running worker: not reachable at {gateway} (not running, no gateway role, or an older version); the lines above are what it would advertise from this config and environment"
                ),
            }
            println!("{NOT_CARRYING}");
            println!();
            print_client_status(socks_client.as_ref());
            println!("{CLIENT_NOTE}");
        }
        ScallionCmd::Start { port, bind, uniform_paths } => {
            let listen = socks_listen(bind, port)?;
            println!("{CLIENT_NOTE}");
            let paths = PathPolicy { ranking: !uniform_paths, ..PathPolicy::default() };
            let run = ClientRun::start(&client::client_dir(), listen, paths).await?;
            let addr = run.local_addr();
            println!("Scallion SOCKS5 client listening on {addr} (loopback only).");
            print_billing(&run.status_json()["billing"]);
            println!("  Normal use is free (a monthly allowance); heavy use is paid per GB from your balance. `c0mpute scallion usage` shows it.");
            println!("  Use remote DNS: socks5h://{addr}, e.g. `curl --socks5-hostname {addr} https://example.com/`.");
            println!("  (`curl --socks5`, without -hostname, resolves names locally before using the proxy.)");
            println!("  Relay descriptors arrive in capability ads about once a minute. Until a guard, a middle and an");
            println!("  exit allowing the port are known, connections are refused: there is no direct fallback.");
            println!("  `c0mpute scallion status` shows circuits and streams; stop with Ctrl-C or `c0mpute scallion stop`.");
            run.run_until_stopped().await?;
            println!("Scallion SOCKS5 client stopped.");
        }
        ScallionCmd::Openvpn { cmd } => run_openvpn(cmd, config_path).await?,
        ScallionCmd::Usage { json } => run_usage(json).await?,
        ScallionCmd::Stop => {
            let dir = client::client_dir();
            if client::request_stop(&dir)? {
                for _ in 0..50 {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    if client::read_status(&dir).is_none() {
                        println!("Scallion SOCKS5 client stopped.");
                        return Ok(());
                    }
                }
                println!("asked the Scallion SOCKS5 client to stop; it has not exited yet (check `c0mpute scallion status`).");
            } else {
                println!("no Scallion SOCKS5 client is running.");
            }
        }
        ScallionCmd::Relay { state } => {
            let mut cfg = Config::load_or_default(config_path)?;
            cfg.scallion.relay = state == OnOff::On;
            cfg.save(config_path)?;
            match state {
                OnOff::On => println!("relay on: this node will advertise itself as a guard and middle relay. Exit stays as configured ({}).", if cfg.scallion.exit { "on" } else { "off" }),
                OnOff::Off => println!("relay off: this node will advertise no Scallion role, exit included."),
            }
            for w in resolved_for(&cfg).warnings {
                println!("warning: {w}");
            }
            println!("{RESTART_HINT}");
            println!("{NOT_CARRYING}");
        }
        ScallionCmd::Exit { cmd } => {
            let mut cfg = Config::load_or_default(config_path)?;
            match cmd {
                ExitCmd::On { ports } => {
                    let checked = exit_on(&mut cfg, ports)?;
                    cfg.save(config_path)?;
                    println!(
                        "exit on: this node will advertise itself as an exit to ports {}, as well as guard and middle.",
                        checked.exit_ports().iter().map(u16::to_string).collect::<Vec<_>>().join(",")
                    );
                    if !cfg.scallion.relay {
                        println!("note: relay participation is off, so nothing is advertised until `c0mpute scallion relay on`.");
                    }
                }
                ExitCmd::Off => {
                    cfg.scallion.exit = false;
                    cfg.save(config_path)?;
                    println!("exit off: this node will not advertise the exit role.");
                }
            }
            let resolved = resolved_for(&cfg);
            for w in &resolved.warnings {
                println!("warning: {w}");
            }
            if resolved.participation.exits() != cfg.scallion.exit {
                println!(
                    "note: the environment or private mode overrides the config here ({}); effective exit is {}.",
                    resolved.exit_source,
                    if resolved.participation.exits() { "on" } else { "off" }
                );
            }
            println!("{RESTART_HINT}");
            println!("{NOT_CARRYING}");
        }
        ScallionCmd::Carry { state } => {
            let mut cfg = Config::load_or_default(config_path)?;
            cfg.scallion.carry = state == OnOff::On;
            cfg.save(config_path)?;
            let resolved = resolved_for(&cfg);
            match state {
                OnOff::On => {
                    println!("carry on: this node will forward Scallion circuit cells over libp2p.");
                    println!(
                        "  exit streams: {}",
                        if resolved.participation.exits() {
                            "yes, under the exit policy (private, loopback, link-local and metadata addresses refused)"
                        } else {
                            "no (exit is off; opt in separately with `c0mpute scallion exit on`)"
                        }
                    );
                    if !cfg.scallion.relay {
                        println!("note: relay participation is off, so nothing is carried until `c0mpute scallion relay on`.");
                    }
                    println!("{}", node::CARRYING);
                }
                OnOff::Off => println!("carry off: this node will carry no Scallion traffic (the default)."),
            }
            for w in &resolved.warnings {
                println!("warning: {w}");
            }
            if resolved.carry != cfg.scallion.carry {
                println!(
                    "note: the environment or private mode overrides the config here ({}); effective carrying is {}.",
                    resolved.carry_source,
                    if resolved.carry { "on" } else { "off" }
                );
            }
            println!("{RESTART_HINT}");
        }
        ScallionCmd::Relays { json, gateway } => {
            let listing = fetch_relays(&gateway).await.context(
                "the relay list lives in a running worker with the gateway role (`c0mpute worker start`)",
            )?;
            if json {
                println!("{}", serde_json::to_string_pretty(&listing)?);
                return Ok(());
            }
            match listing.get("self").filter(|s| !s.is_null()) {
                Some(me) => println!(
                    "this node  {}  advertises {} (exit ports: {})",
                    me["peer_id"].as_str().unwrap_or("?"),
                    list_of(&me["roles"]),
                    list_of(&me["exit_ports"])
                ),
                None => println!("this node advertises no relay role"),
            }
            let relays = listing.get("relays").and_then(|r| r.as_array()).cloned().unwrap_or_default();
            if relays.is_empty() {
                println!("no relay descriptors heard from peers yet (ads arrive about once a minute)");
            }
            for r in &relays {
                let operator = r["operator"].as_str().filter(|o| !o.is_empty());
                println!(
                    "{}  {}  exit ports: {}{}",
                    r["peer_id"].as_str().unwrap_or("?"),
                    list_of(&r["roles"]),
                    list_of(&r["exit_ports"]),
                    operator.map(|o| format!("  operator: {o}")).unwrap_or_default()
                );
            }
            println!("{} relay(s) advertised by peers, descriptors verified.", relays.len());
            println!("{NOT_CARRYING}");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::{Parser, Subcommand};

    #[derive(Parser, Debug)]
    struct TestRoot {
        #[command(subcommand)]
        command: ScallionCmd,
    }

    #[test]
    fn both_modes_have_distinct_cli_commands() {
        assert!(TestRoot::try_parse_from(["scallion", "modes"]).is_ok());
        assert!(TestRoot::try_parse_from(["scallion", "doctor", "--mode", "native"]).is_ok());
        assert!(TestRoot::try_parse_from(["scallion", "doctor", "--mode", "openvpn"]).is_ok());
        assert!(TestRoot::try_parse_from(["scallion", "doctor", "--mode", "other"]).is_err());
    }

    #[test]
    fn diagnostics_are_false_until_real_transports_exist() {
        assert!(!current_readiness(ClientMode::Native).ready);
        assert!(!current_readiness(ClientMode::OpenVpn).ready);
    }

    #[test]
    fn participation_commands_parse() {
        for args in [
            vec!["scallion", "status"],
            vec!["scallion", "status", "--json"],
            vec!["scallion", "relay", "on"],
            vec!["scallion", "relay", "off"],
            vec!["scallion", "exit", "on"],
            vec!["scallion", "exit", "on", "--ports", "80,443"],
            vec!["scallion", "exit", "off"],
            vec!["scallion", "relays", "--json"],
            vec!["scallion", "carry", "on"],
            vec!["scallion", "carry", "off"],
            vec!["scallion", "start"],
            vec!["scallion", "start", "--port", "9050"],
            vec!["scallion", "start", "--bind", "::1"],
            vec!["scallion", "stop"],
            vec!["scallion", "openvpn", "on"],
            vec!["scallion", "openvpn", "on", "--port", "443", "--proto", "tcp"],
            vec!["scallion", "openvpn", "off"],
            vec!["scallion", "openvpn", "serve"],
            vec!["scallion", "openvpn", "serve", "--socks", "127.0.0.1:9150", "--max-clients", "4"],
            vec!["scallion", "openvpn", "profile", "--host", "gw.example.org", "--name", "phone"],
            vec!["scallion", "openvpn", "status", "--json"],
            vec!["scallion", "openvpn", "stop"],
            vec!["scallion", "openvpn", "devices"],
            vec!["scallion", "openvpn", "devices", "--json"],
            vec!["scallion", "openvpn", "revoke", "--name", "phone"],
            vec!["scallion", "openvpn", "reset", "--yes"],
        ] {
            assert!(TestRoot::try_parse_from(args.clone()).is_ok(), "{args:?}");
        }
        assert!(TestRoot::try_parse_from(["scallion", "relay", "maybe"]).is_err());
        assert!(TestRoot::try_parse_from(["scallion", "openvpn", "profile"]).is_err(), "profile needs --host");
        assert!(TestRoot::try_parse_from(["scallion", "openvpn", "revoke"]).is_err(), "revoke needs --name");
        assert!(TestRoot::try_parse_from(["scallion", "openvpn", "on", "--proto", "icmp"]).is_err());
        assert!(TestRoot::try_parse_from(["scallion", "exit"]).is_err());
        assert!(TestRoot::try_parse_from(["scallion", "exit", "on", "--ports", "http"]).is_err());
        match TestRoot::try_parse_from(["scallion", "exit", "on", "--ports", "443,8443"]).unwrap().command {
            ScallionCmd::Exit { cmd: ExitCmd::On { ports } } => assert_eq!(ports, Some(vec![443, 8443])),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_exit_switch_is_explicit_and_checks_its_ports() {
        let mut cfg = Config::default();
        // Untouched config: relay on, exit off.
        assert!(cfg.scallion.relay && !cfg.scallion.exit);

        exit_on(&mut cfg, None).unwrap();
        assert!(cfg.scallion.exit);
        assert_eq!(cfg.scallion.exit_ports, [80, 443]);

        exit_on(&mut cfg, Some(vec![8443, 443, 443])).unwrap();
        assert_eq!(cfg.scallion.exit_ports, [443, 8443]);

        // A bad port list is refused and changes nothing.
        assert!(exit_on(&mut cfg, Some(vec![0])).is_err());
        assert!(exit_on(&mut cfg, Some(vec![])).is_err());
        assert_eq!(cfg.scallion.exit_ports, [443, 8443]);

        cfg.scallion.exit = false;
        let mut fresh = Config::default();
        fresh.scallion.exit_ports = vec![];
        assert!(exit_on(&mut fresh, None).is_err());
        assert!(!fresh.scallion.exit, "a refused opt-in leaves exit off");
    }

    #[test]
    fn the_socks_client_binds_loopback_only() {
        assert_eq!(socks_listen(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), 9150).unwrap().to_string(), "127.0.0.1:9150");
        assert!(socks_listen("::1".parse().unwrap(), 9150).is_ok());
        for bind in ["0.0.0.0", "::", "192.168.1.5", "10.1.2.3"] {
            assert!(socks_listen(bind.parse().unwrap(), 9150).is_err(), "{bind}");
        }
        match TestRoot::try_parse_from(["scallion", "start"]).unwrap().command {
            ScallionCmd::Start { port, bind, uniform_paths } => {
                assert_eq!(port, DEFAULT_SOCKS_PORT);
                assert!(bind.is_loopback());
                assert!(!uniform_paths, "ranked paths unless asked");
            }
            other => panic!("{other:?}"),
        }
        match TestRoot::try_parse_from(["scallion", "start", "--uniform-paths"]).unwrap().command {
            ScallionCmd::Start { uniform_paths, .. } => assert!(uniform_paths),
            other => panic!("{other:?}"),
        }
    }
}
