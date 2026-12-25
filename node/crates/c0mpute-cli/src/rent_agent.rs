//! The host side of rent-a-shell / rent-a-desktop (DIP 0038) and rent-a-mac
//! (DIP 0044): a node with the `rent` role polls c0mpute.com for the rentals
//! it should run, runs them (c0mpute_core::rent), and reports their state in
//! its next poll.
//!
//! Every poll is signed with this node's identity key, and the state it
//! reports (its readiness and every rental's status and address) is inside
//! the signed text as a SHA-256, the same way fleet polls carry node state.
//! c0mpute.com hands rentals only to peer ids in its C0MPUTE_RENT_HOSTS.

use std::net::SocketAddr;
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

/// Whether peers can dial this node directly, once the swarm is up.
type Reachability = Box<dyn Fn() -> bool + Send + Sync>;
static REACH: OnceLock<Reachability> = OnceLock::new();

/// Tell the poll how to read this node's reachability (worker start, after the
/// swarm boots). c0mpute.com prefers hosts peers can dial directly for
/// desktops: a relayed host carries VNC over a slow, capped circuit (issue #799).
pub fn set_reachability(f: impl Fn() -> bool + Send + Sync + 'static) {
    let _ = REACH.set(Box::new(f));
}

/// Add `direct` to a poll state when it is known (absent before the swarm is up).
pub fn with_reachability(mut state: Value, direct: Option<bool>) -> Value {
    if let Some(d) = direct {
        state["direct"] = json!(d);
    }
    state
}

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

/// The JSON state a poll reports. `mac_free` is 1 when this Mac can take a
/// lessee now (Apple SLA: one at a time, held for the whole paid period).
/// `running` counts rentals, `sandboxes` running sandbox processes (DIP 0055).
pub fn poll_state(r: &Readiness, cfg: &rent::RentConfig, reports: &[rent::Report], running: usize, sandboxes: usize, mac_free: u32) -> Value {
    let mut state = json!({
        "v": 1,
        "ready": r.ready(),
        "reason": r.reason,
        "host": r.host,
        "kinds": r.kinds.iter().map(|k| k.name()).collect::<Vec<_>>(),
        "free": (cfg.max_rentals as usize).saturating_sub(running),
        "mac_free": if r.kinds.contains(&rent::Kind::Mac) { mac_free } else { 0 },
        "version": env!("CARGO_PKG_VERSION"),
        "rentals": reports,
        // This node admits shells over /c0mpute/shell/1 (issue #725), so the
        // site may give it shells with no public address. Older nodes omit it.
        "ssh_net": true,
        // Renters get a user name of their own on shells, Macs and VM desktops (c0mpute.com sends it only to such hosts).
        "users": true,
    });
    // This Mac runs other work next to a rented VM; absent: it is the renter's alone.
    if r.kinds.contains(&rent::Kind::Mac) && cfg.mac.shared {
        state["mac_shared"] = json!(true);
    }
    // Room for sandbox processes (DIP 0055), counted apart from rentals; absent: none offered.
    if r.kinds.contains(&rent::Kind::Sandbox) {
        state["sandbox_free"] = json!((cfg.max_sandboxes as usize).saturating_sub(sandboxes));
    }
    // The VM desktops ready here (DIP 0049); absent means the container desktop only.
    if !r.desktops.is_empty() {
        state["desktops"] = json!(r.desktops);
    }
    // This host's asking price for a desktop (DIP 0048); absent means the site's default.
    if let Some(rate) = cfg.desktop_rate() {
        state["rates"] = json!({ "desktop": rate });
    }
    state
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
    let running = state.values().filter(|l| l.status == "running" && l.kind != rent::Kind::Sandbox).count();
    let sandboxes = state.values().filter(|l| l.status == "running" && l.kind == rent::Kind::Sandbox).count();
    let st = with_reachability(poll_state(ready, &cfg.rent, &reports, running, sandboxes, c0mpute_core::rent_mac::free_slots(&state, now)), REACH.get().map(|f| f())).to_string();
    let msg = poll_message_with_state(&site, &peer_id, now, &st);
    let v = signed_post(&site, "/api/v1/nodes/rentals", json!({"peer_id": peer_id, "ts": now, "state": st}), &msg).await?;
    let desired: Vec<Desired> = serde_json::from_value(v["rentals"].clone()).unwrap_or_default();
    let owner = owner_hex(&dir);
    if !ready.ready() {
        // Still stop what must stop, never start anything.
        let stops: Vec<Desired> = desired.iter().filter(|d| d.action == "stop").cloned().collect();
        rent::reconcile(&stops, &mut state, &rent::RentConfig { max_rentals: 0, ..cfg.rent.clone() }, now_s()).await;
        rent::save_state(&path, &state)?;
        admit_desktops(&state, &desired);
        publish_previews(owner.as_deref(), &state);
        return Ok(false);
    }
    let before = state.clone();
    // No public address: shells publish sshd on loopback and are reached over
    // the c0mpute network only (issue #725).
    let rc = rent::RentConfig { loopback_shells: ready.host.is_none(), ..cfg.rent.clone() };
    rent::reconcile(&desired, &mut state, &rc, now_s()).await;
    rent::save_state(&path, &state)?;
    admit_desktops(&state, &desired);
    publish_previews(owner.as_deref(), &state);
    Ok(state != before)
}

/// This node's ed25519 identity key in hex: the owner its sandbox previews'
/// app ids are bound to (DIP 0055).
fn owner_hex(dir: &std::path::Path) -> Option<String> {
    let kp = c0mpute_net::identity::load_or_create(dir).ok()?;
    Some(hex::encode(kp.public().try_into_ed25519().ok()?.to_bytes()))
}

/// Serve the previews of the sandbox processes running here (and only those).
fn publish_previews(owner: Option<&str>, state: &rent::State) {
    c0mpute_core::rent_sandbox::set_previews(owner.map(|o| c0mpute_core::rent_sandbox::preview_map(o, state)).unwrap_or_default());
}

/// Keep the desktop session admit list current: running desktops here, with
/// the password c0mpute.com sent in this poll (the access token derives from
/// it). Called after every poll, so a stopped desktop stops admitting at once.
fn admit_desktops(state: &rent::State, desired: &[Desired]) {
    // Desktops on loopback and Macs on the VM network share the desktop protocol.
    let mut targets: Vec<(String, SocketAddr, String, u64)> =
        admits(state, desired, rent::Kind::Desktop).into_iter().map(|(id, port, pw, exp)| (id, SocketAddr::from(([127, 0, 0, 1], port)), pw, exp)).collect();
    targets.extend(mac_admits(state, desired));
    c0mpute_core::desktop::admit().set_targets(targets);
    // Browser sessions (DIP 0041) admit the same way: the secret c0mpute.com
    // sent in this poll derives the control and view tokens.
    c0mpute_core::browse::admit().set(admits(state, desired, rent::Kind::Browser));
    // Shells and W3BS OS boxes (issue #725): the secret c0mpute.com sent in this
    // poll derives the SSH stream's access token. A shell ordered before the
    // site sent secrets has none and is reached at its public address only.
    let mut shells = admits(state, desired, rent::Kind::Shell);
    shells.extend(admits(state, desired, rent::Kind::W3bs));
    c0mpute_core::shell::admit().set(shells);
}

/// Running Mac VMs: their Screen Sharing address and the password c0mpute.com sent.
pub fn mac_admits(state: &rent::State, desired: &[Desired]) -> Vec<(String, SocketAddr, String, u64)> {
    state
        .values()
        .filter(|l| l.kind == rent::Kind::Mac && l.status == "running")
        .filter_map(|l| {
            let addr: SocketAddr = l.addr.as_deref()?.parse().ok()?;
            let pw = desired.iter().find(|d| d.id == l.id && d.action == "run")?.password.clone()?;
            Some((l.id.clone(), addr, pw, l.expires))
        })
        .collect()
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
        let r = Readiness { docker: true, guard: true, host: Some("203.0.113.9".into()), kinds: vec![rent::Kind::Shell], desktops: vec![], reason: None, mac: None };
        let rep = vec![rent::Report { id: "rent_aaaaaaaa".into(), status: "running".into(), address: Some("203.0.113.9:28000".into()), expires: Some(9), error: None, sandbox: None }];
        let v = poll_state(&r, &rent::RentConfig::default(), &rep, 1, 0, 1);
        assert_eq!(v["ready"], true);
        // No desktop rate set: none is reported (the site uses its default).
        assert!(v.get("rates").is_none());
        let priced = rent::RentConfig { desktop_usd_per_hour: Some(0.1), ..Default::default() };
        assert_eq!(poll_state(&r, &priced, &rep, 1, 0, 1)["rates"]["desktop"], 0.1);
        let bad = rent::RentConfig { desktop_usd_per_hour: Some(-1.0), ..Default::default() };
        assert!(poll_state(&r, &bad, &rep, 1, 0, 1).get("rates").is_none());
        assert_eq!(v["free"], 3);
        assert_eq!(v["mac_free"], 0, "only a host that offers mac reports a free Mac");
        assert_eq!(v["kinds"], json!(["shell"]));
        assert_eq!(v["rentals"][0]["address"], "203.0.113.9:28000");
        assert!(v.get("desktops").is_none(), "no VM desktops: nothing reported");
        assert!(v.get("sandbox_free").is_none(), "no sandbox kind: no room reported");
        let sbx = Readiness { kinds: vec![rent::Kind::Shell, rent::Kind::Sandbox], ..r.clone() };
        let sv = poll_state(&sbx, &rent::RentConfig::default(), &rep, 1, 2, 1);
        assert_eq!(sv["sandbox_free"], 6, "8 sandbox slots, 2 used");
        assert_eq!(sv["free"], 3, "processes do not use rental slots");
        assert_eq!(sv["kinds"], json!(["shell", "sandbox"]));
        assert_eq!(v["ssh_net"], true, "this node carries SSH over the c0mpute network");
        assert_eq!(v["users"], true, "renters get a user name of their own here");
        let mac = Readiness { kinds: vec![rent::Kind::Mac], ..r.clone() };
        let mut shared = rent::RentConfig { kinds: vec![rent::Kind::Mac], ..Default::default() };
        assert!(poll_state(&mac, &shared, &rep, 0, 0, 1).get("mac_shared").is_none());
        shared.mac.shared = true;
        assert_eq!(poll_state(&mac, &shared, &rep, 0, 0, 1)["mac_shared"], true);
        let vm = Readiness { desktops: vec!["xfce".into(), "kde".into()], ..r.clone() };
        assert_eq!(poll_state(&vm, &rent::RentConfig::default(), &rep, 1, 0, 1)["desktops"], json!(["xfce", "kde"]));
        // Issue #799: reachability rides along once the swarm is up, and is absent before.
        assert!(with_reachability(v.clone(), None).get("direct").is_none());
        assert_eq!(with_reachability(v.clone(), Some(false))["direct"], false);
        assert_eq!(with_reachability(v, Some(true))["direct"], true);
    }

    #[test]
    fn a_running_mac_is_admitted_at_its_vm_address() {
        let mut st = rent::State::new();
        st.insert("rent_mac00001".into(), rent::Local { id: "rent_mac00001".into(), kind: rent::Kind::Mac, port: 5900, addr: Some("192.168.64.7:5900".into()), expires: 9, status: "running".into(), error: None, ended_at: None, sbx: None });
        let d = vec![Desired { id: "rent_mac00001".into(), kind: rent::Kind::Mac, action: "run".into(), expires: 9, ssh_key: None, password: Some("Correct-Horse-9".into()), extensions: vec![], extensions_off: vec![], desktop: None, user: None, sandbox: None }];
        assert_eq!(mac_admits(&st, &d), vec![("rent_mac00001".to_string(), "192.168.64.7:5900".parse().unwrap(), "Correct-Horse-9".to_string(), 9)]);
        assert!(mac_admits(&st, &[]).is_empty(), "no password in this poll: not admitted");
        assert!(admits(&st, &d, rent::Kind::Desktop).is_empty());
    }

    #[test]
    fn a_running_shell_is_admitted_with_its_secret() {
        let mut st = rent::State::new();
        st.insert("rent_shel0001".into(), rent::Local { id: "rent_shel0001".into(), kind: rent::Kind::Shell, port: 28007, addr: None, expires: 9, status: "running".into(), error: None, ended_at: None, sbx: None });
        let run = |pw: Option<&str>| vec![Desired { id: "rent_shel0001".into(), kind: rent::Kind::Shell, action: "run".into(), expires: 9, ssh_key: Some("ssh-ed25519 AAAA".into()), password: pw.map(str::to_string), extensions: vec![], extensions_off: vec![], desktop: None, user: None, sandbox: None }];
        assert_eq!(admits(&st, &run(Some("Correct-Horse-Battery-9")), rent::Kind::Shell), vec![("rent_shel0001".to_string(), 28007, "Correct-Horse-Battery-9".to_string(), 9)]);
        assert!(admits(&st, &run(None), rent::Kind::Shell).is_empty(), "an older order with no secret: public address only");
        st.get_mut("rent_shel0001").unwrap().status = "stopped".into();
        assert!(admits(&st, &run(Some("Correct-Horse-Battery-9")), rent::Kind::Shell).is_empty(), "stopped: not admitted");
    }
}
