//! The host side of rent-a-shell / rent-a-desktop (DIP 0038): a node with
//! the `rent` role polls c0mpute.com for the rentals it should run, runs them
//! (c0mpute_core::rent), and reports their state in its next poll.
//!
//! Every poll is signed with this node's identity key, and the state it
//! reports (its readiness and every rental's status and address) is inside
//! the signed text as a SHA-256, the same way fleet polls carry node state.
//! c0mpute.com hands rentals only to peer ids in its C0MPUTE_RENT_HOSTS.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow};
use c0mpute_core::rent::{self, Desired, Readiness};
use serde_json::{Value, json};
use tracing::{debug, info, warn};

use crate::fleet_agent::{poll_message_with_state, signed_post};

const POLL: Duration = Duration::from_secs(30);
const SOON: Duration = Duration::from_secs(5);
const RECHECK: Duration = Duration::from_secs(600);

static LAST: OnceLock<Mutex<Option<Readiness>>> = OnceLock::new();

/// The last readiness probe (for `c0mpute status`).
pub fn last_readiness() -> Option<Readiness> {
    LAST.get().and_then(|m| m.lock().ok()).and_then(|g| g.clone())
}

fn set_last(r: &Readiness) {
    if let Ok(mut g) = LAST.get_or_init(|| Mutex::new(None)).lock() {
        *g = Some(r.clone());
    }
}

fn now_s() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The site that sells rentals: `[rent] site`, else the linked account's
/// site, else the chat site (C0MPUTE_URL / default).
fn site(cfg: &c0mpute_core::Config) -> String {
    cfg.rent
        .site
        .clone()
        .or_else(|| crate::account_cli::load_link().map(|l| l.site))
        .unwrap_or_else(|| crate::ai_chat::base_url(None))
        .trim_end_matches('/')
        .to_string()
}

/// The JSON state a poll reports.
pub fn poll_state(r: &Readiness, cfg: &rent::RentConfig, reports: &[rent::Report], running: usize) -> Value {
    json!({
        "v": 1,
        "ready": r.ready(),
        "reason": r.reason,
        "host": r.host,
        "kinds": r.kinds.iter().map(|k| k.name()).collect::<Vec<_>>(),
        "free": (cfg.max_rentals as usize).saturating_sub(running),
        "version": env!("CARGO_PKG_VERSION"),
        "rentals": reports,
    })
}

/// Start the host loop (worker start, `rent` role only).
pub fn spawn(cfg: c0mpute_core::Config) {
    tokio::spawn(async move {
        let mut ready = rent::prepare(&cfg).await;
        set_last(&ready);
        if ready.ready() {
            info!(host = ?ready.host, kinds = ?ready.kinds, "rent: hosting shells, desktops and browser sessions for c0mpute.com");
        } else {
            warn!(reason = ?ready.reason, "rent: not hosting yet");
        }
        let mut checked = std::time::Instant::now();
        loop {
            if checked.elapsed() > RECHECK {
                ready = rent::prepare(&cfg).await;
                set_last(&ready);
                checked = std::time::Instant::now();
            }
            let wait = match poll_once(&cfg, &ready).await {
                Ok(true) => SOON,
                Ok(false) => POLL,
                Err(e) => {
                    debug!(err = %format!("{e:#}"), "rent: poll failed");
                    POLL
                }
            };
            tokio::time::sleep(wait).await;
        }
    });
}

/// One poll: report, fetch the wanted rentals, reconcile. True when something changed.
async fn poll_once(cfg: &c0mpute_core::Config, ready: &Readiness) -> Result<bool> {
    let path = rent::state_path().context("no data dir")?;
    let mut state = rent::load_state(&path);
    let dir = c0mpute_core::config::config_dir().ok_or_else(|| anyhow!("no config dir"))?;
    let peer_id = c0mpute_net::identity::load_or_create(&dir)?.public().to_peer_id().to_string();
    let site = site(cfg);
    let now = now_s();
    let reports = rent::reports(&mut state, ready.host.as_deref(), now);
    let running = state.values().filter(|l| l.status == "running").count();
    let st = poll_state(ready, &cfg.rent, &reports, running).to_string();
    let msg = poll_message_with_state(&site, &peer_id, now, &st);
    let v = signed_post(&site, "/api/v1/nodes/rentals", json!({"peer_id": peer_id, "ts": now, "state": st}), &msg).await?;
    let desired: Vec<Desired> = serde_json::from_value(v["rentals"].clone()).unwrap_or_default();
    if !ready.ready() {
        // Still stop what must stop, never start anything.
        let stops: Vec<Desired> = desired.iter().filter(|d| d.action == "stop").cloned().collect();
        rent::reconcile(&stops, &mut state, &rent::RentConfig { max_rentals: 0, ..cfg.rent.clone() }, now_s()).await;
        rent::save_state(&path, &state)?;
        admit_desktops(&state, &desired);
        return Ok(false);
    }
    let before = state.clone();
    rent::reconcile(&desired, &mut state, &cfg.rent, now_s()).await;
    rent::save_state(&path, &state)?;
    admit_desktops(&state, &desired);
    Ok(state != before)
}

/// Keep the desktop session admit list current: running desktops here, with
/// the password c0mpute.com sent in this poll (the access token derives from
/// it). Called after every poll, so a stopped desktop stops admitting at once.
fn admit_desktops(state: &rent::State, desired: &[Desired]) {
    // Rented Macs ride the same VNC transport: the screen as `<id>`, SSH as `<id>-ssh`.
    let mut desk = admits(state, desired, rent::Kind::Desktop);
    for (id, port, pw, exp) in admits(state, desired, rent::Kind::Mac) {
        if let Some(sp) = c0mpute_core::rent_mac::ssh_port(&id) {
            desk.push((c0mpute_core::rent_mac::ssh_tunnel_id(&id), sp, pw.clone(), exp));
        }
        desk.push((id, port, pw, exp));
    }
    c0mpute_core::desktop::admit().set(desk);
    // Browser sessions (DIP 0041) admit the same way: the secret c0mpute.com
    // sent in this poll derives the control and view tokens.
    c0mpute_core::browse::admit().set(admits(state, desired, rent::Kind::Browser));
}

pub fn admits(state: &rent::State, desired: &[Desired], kind: rent::Kind) -> Vec<(String, u16, String, u64)> {
    state
        .values()
        .filter(|l| l.kind == kind && l.status == "running")
        .filter_map(|l| {
            let pw = desired.iter().find(|d| d.id == l.id && d.action == "run")?.password.clone()?;
            Some((l.id.clone(), l.port, pw, l.expires))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_reports_readiness_and_rentals() {
        let r = Readiness { docker: true, guard: true, host: Some("203.0.113.9".into()), kinds: vec![rent::Kind::Shell], reason: None };
        let rep = vec![rent::Report { id: "rent_aaaaaaaa".into(), status: "running".into(), address: Some("203.0.113.9:28000".into()), expires: Some(9), error: None }];
        let v = poll_state(&r, &rent::RentConfig::default(), &rep, 1);
        assert_eq!(v["ready"], true);
        assert_eq!(v["free"], 3);
        assert_eq!(v["kinds"], json!(["shell"]));
        assert_eq!(v["rentals"][0]["address"], "203.0.113.9:28000");
    }
}
