//! `c0mpute rtc-relay on|off|status|doctor|setup|credential`: the TURN/STUN
//! relay for calls (DIP 0051). See c0mpute_core::rtc_relay for how it runs.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use c0mpute_core::Config;
use c0mpute_core::rtc_relay;
use c0mpute_proto::Role;
use clap::Subcommand;

#[derive(Subcommand, Debug)]
pub enum RtcRelayCmd {
    /// Run a TURN/STUN relay for calls on this node (opt-in; off by default).
    /// Pins c0mpute.com's relay key and adds the `rtc-relay` role; the worker
    /// then supervises coturn. Open the listening port (UDP+TCP) and the relay
    /// port range (UDP) in the firewall.
    On {
        /// Address callers reach (public IP or DNS name). Default: [gameserver]
        /// public_host, then [gateway] announce, then C0MPUTE_P2P_EXTERNAL.
        #[arg(long)]
        public_host: Option<String>,
        /// Region label callers may ask for (eu, us-east, ...).
        #[arg(long)]
        region: Option<String>,
        /// The site's X25519 public key (64 hex) instead of fetching it.
        #[arg(long)]
        site_key: Option<String>,
    },
    /// Stop running the relay (removes the role; the worker stops coturn on restart).
    Off,
    /// What the running relay reports: health, allocations, bandwidth.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Check everything the relay needs, and what to fix.
    Doctor,
    /// Install coturn with the system package manager (root or passwordless sudo).
    Setup,
    /// Mint a TURN credential with this node's own secret, to test the relay
    /// (e.g. `turnutils_uclient -u <username> -w <password> <host>`).
    Credential {
        #[arg(long, default_value = "operator-test")]
        account: String,
        /// Lifetime in seconds (60 to 3600).
        #[arg(long, default_value_t = 600)]
        ttl: u64,
        #[arg(long)]
        json: bool,
    },
}

/// The site's relay key from `<base>/api/v1/rtc/relay-key`.
async fn fetch_site_key(base: &str) -> Result<String> {
    let url = format!(
        "{}/{}",
        base.trim_end_matches('/'),
        rtc_relay::SITE_KEY_PATH
    );
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;
    let resp = client
        .get(&url)
        .send()
        .await
        .with_context(|| format!("GET {url}"))?;
    if !resp.status().is_success() {
        bail!(
            "GET {url}: HTTP {} (the site has no relay key configured yet?)",
            resp.status()
        );
    }
    let v: serde_json::Value = resp.json().await.context("relay key response")?;
    let key = v["x25519"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if rtc_relay::parse_key_hex(&key).is_none() {
        bail!("GET {url}: no 64-hex `x25519` key in the answer");
    }
    Ok(key)
}

pub async fn run(cmd: RtcRelayCmd, config_path: &Path) -> Result<()> {
    match cmd {
        RtcRelayCmd::On {
            public_host,
            region,
            site_key,
        } => {
            let mut cfg = Config::load_or_default(config_path)?;
            let key = match site_key {
                Some(k) => {
                    let k = k.trim().to_ascii_lowercase();
                    if rtc_relay::parse_key_hex(&k).is_none() {
                        bail!("--site-key must be 64 hex characters");
                    }
                    k
                }
                None => fetch_site_key(&cfg.api.base_url).await?,
            };
            cfg.rtc_relay.site_key = Some(key.clone());
            if public_host.is_some() {
                cfg.rtc_relay.public_host = public_host;
            }
            if region.is_some() {
                cfg.rtc_relay.region = region;
            }
            if !cfg.roles.contains(&Role::RtcRelay) {
                cfg.roles.push(Role::RtcRelay);
            }
            cfg.save(config_path)?;
            println!("rtc-relay on; site key {}…", &key[..16]);
            let r = rtc_relay::readiness(&cfg);
            for p in r.problems() {
                println!("  to fix: {p}");
            }
            println!(
                "open UDP+TCP {} and UDP {}-{} in the firewall, then start or restart the worker (`c0mpute worker start`).",
                cfg.rtc_relay.port, cfg.rtc_relay.min_port, cfg.rtc_relay.max_port
            );
            Ok(())
        }
        RtcRelayCmd::Off => {
            let mut cfg = Config::load_or_default(config_path)?;
            cfg.roles.retain(|r| *r != Role::RtcRelay);
            cfg.save(config_path)?;
            println!("rtc-relay off. Restart the worker to stop coturn.");
            Ok(())
        }
        RtcRelayCmd::Status { json } => {
            let cfg = Config::load_or_default(config_path)?;
            let st = rtc_relay::read_state_file();
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(
                        &serde_json::json!({"enabled": cfg.roles.contains(&Role::RtcRelay), "status": st})
                    )?
                );
                return Ok(());
            }
            if !cfg.roles.contains(&Role::RtcRelay) {
                println!("rtc-relay: off (`c0mpute rtc-relay on`)");
            }
            match st {
                None => {
                    println!("no relay status yet: the worker writes it once it starts the relay")
                }
                Some(s) => {
                    let state = if s.healthy {
                        "healthy"
                    } else if s.running {
                        "running, not answering STUN"
                    } else {
                        "not running"
                    };
                    println!("rtc-relay: {state}");
                    if let Some(r) = &s.reason {
                        println!("  reason: {r}");
                    }
                    if let Some(h) = &s.host {
                        println!(
                            "  address: {h}:{} (udp, tcp){}",
                            s.port,
                            s.tls_port.map(|p| format!(", tls {p}")).unwrap_or_default()
                        );
                    }
                    println!("  allocations: {} / {}", s.allocations, s.max_allocations);
                    println!(
                        "  bandwidth: {:.2} / {:.0} Mbit/s, {} kbit/s per session, {} per account",
                        s.bps as f64 / 1e6,
                        s.capacity_bps as f64 / 1e6,
                        s.session_kbps,
                        s.user_quota
                    );
                    if let Some(v) = &s.coturn_version {
                        println!("  coturn: {v}");
                    }
                    println!(
                        "  restarts: {}; updated {}s ago",
                        s.restarts,
                        now().saturating_sub(s.updated_unix)
                    );
                }
            }
            Ok(())
        }
        RtcRelayCmd::Doctor => {
            let cfg = Config::load_or_default(config_path)?;
            let r = tokio::task::spawn_blocking({
                let cfg = cfg.clone();
                move || rtc_relay::readiness(&cfg)
            })
            .await?;
            let mark = |ok: bool| if ok { "ok  " } else { "FAIL" };
            println!("{} role enabled", mark(r.role_enabled));
            println!(
                "{} coturn: {}",
                mark(r.binary.is_some()),
                r.binary
                    .as_ref()
                    .map(|b| format!(
                        "{} ({})",
                        b.display(),
                        r.coturn_version
                            .clone()
                            .unwrap_or_else(|| "version unknown".into())
                    ))
                    .unwrap_or_else(|| "not installed".into())
            );
            println!(
                "{} public address: {}",
                mark(r.public_ip.is_some()),
                match (&r.host, r.public_ip) {
                    (Some(h), Some(ip)) => format!("{h} ({ip})"),
                    (Some(h), None) => format!("{h} (no public IP)"),
                    _ => "none".into(),
                }
            );
            println!(
                "{} site key: {}",
                mark(
                    cfg.rtc_relay
                        .site_key
                        .as_deref()
                        .and_then(rtc_relay::parse_key_hex)
                        .is_some()
                ),
                cfg.rtc_relay
                    .site_key
                    .as_deref()
                    .map(|k| format!("{}…", &k[..k.len().min(16)]))
                    .unwrap_or_else(|| "not pinned".into())
            );
            match rtc_relay::read_state_file() {
                Some(s) => println!(
                    "{} running relay: {}",
                    mark(s.healthy),
                    if s.healthy {
                        "answers STUN".to_string()
                    } else {
                        s.reason.unwrap_or_else(|| "not healthy".into())
                    }
                ),
                None => println!("--   running relay: no status yet (start the worker)"),
            }
            let problems = r.problems();
            if problems.is_empty() {
                println!(
                    "\nready. Check from outside: `turnutils_stunclient -p {} <host>`; a TURN allocation: `c0mpute rtc-relay credential` then `turnutils_uclient -u <username> -w <password> -p {} <host>`.",
                    cfg.rtc_relay.port, cfg.rtc_relay.port
                );
            } else {
                println!();
                for p in problems {
                    println!("to fix: {p}");
                }
            }
            println!(
                "firewall: UDP+TCP {} and UDP {}-{} must be open to the internet.",
                cfg.rtc_relay.port, cfg.rtc_relay.min_port, cfg.rtc_relay.max_port
            );
            Ok(())
        }
        RtcRelayCmd::Setup => {
            let cfg = Config::load_or_default(config_path)?;
            if let Some(b) = rtc_relay::find_binary(&cfg.rtc_relay) {
                println!("coturn already installed: {}", b.display());
                return Ok(());
            }
            let p = tokio::task::spawn_blocking(|| rtc_relay::install(&|l: &str| println!("{l}")))
                .await??;
            println!("coturn installed: {}", p.display());
            Ok(())
        }
        RtcRelayCmd::Credential { account, ttl, json } => {
            let cfg = Config::load_or_default(config_path)?;
            let c = rtc_relay::local_credential(&cfg, &account, ttl)?;
            let host = rtc_relay::public_host(&cfg).unwrap_or_else(|| "<host>".into());
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(
                        &serde_json::json!({"username": c.username, "password": c.password, "expires_at": c.expires_at, "host": host, "port": cfg.rtc_relay.port})
                    )?
                );
            } else {
                println!(
                    "username: {}\npassword: {}\nexpires:  {}",
                    c.username, c.password, c.expires_at
                );
                println!(
                    "test:     turnutils_uclient -u '{}' -w '{}' -p {} {host}",
                    c.username, c.password, cfg.rtc_relay.port
                );
            }
            Ok(())
        }
    }
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
