//! The host side of exec on the network (DIP 0040): a node with the `exec`
//! role long-polls c0mpute.com for jobs, runs each in a sandboxed container
//! (c0mpute_core::exec), and reports the results inside the next signed poll.
//!
//! Every poll is signed with this node's identity key over the SHA-256 of its
//! state, the same text as the rentals poll, so the results are covered by
//! the signature. c0mpute.com hands jobs only to peer ids in its
//! C0MPUTE_EXEC_HOSTS. A result is kept until an answer acks its id.
//!
//! The server holds an empty poll up to 20 s. A job that finishes while a
//! poll is held starts a second poll at once (at most two in flight), so a
//! result never waits for the held one.

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Result, anyhow};
use c0mpute_core::exec::{self, ExecResult, Job, Readiness};
use serde_json::{Value, json};
use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinSet;
use tracing::{debug, info, warn};

use crate::fleet_agent::{poll_message_with_state, signed_post_timeout};

pub const PATH: &str = "/api/v1/nodes/exec";
/// The server holds a poll up to 20 s; leave room for the answer.
const HTTP_TIMEOUT: Duration = Duration::from_secs(45);
const BACKOFF_MIN: Duration = Duration::from_secs(5);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
const RECHECK: Duration = Duration::from_secs(600);
/// Results carried by one poll; the rest go in the next (sent at once).
pub const MAX_RESULTS_PER_POLL: usize = 4;
/// Polls in flight at once: the held one plus one carrying a fresh result.
const MAX_POLLS: usize = 2;
/// Acked ids remembered so a job handed out twice never runs twice.
const RECENT_KEEP: usize = 512;

static LAST: OnceLock<Mutex<Option<Readiness>>> = OnceLock::new();

/// The last readiness probe (for `c0mpute status`).
pub fn last_readiness() -> Option<Readiness> {
    LAST.get()
        .and_then(|m| m.lock().ok())
        .and_then(|g| g.clone())
}

fn set_last(r: &Readiness) {
    if let Ok(mut g) = LAST.get_or_init(|| Mutex::new(None)).lock() {
        *g = Some(r.clone());
    }
}

fn now_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The site that sells exec: `[exec] site`, else the linked account's site,
/// else the chat site (C0MPUTE_URL / default).
fn site(cfg: &c0mpute_core::Config) -> String {
    cfg.exec
        .site
        .clone()
        .or_else(|| crate::account_cli::load_link().map(|l| l.site))
        .unwrap_or_else(|| crate::ai_chat::base_url(None))
        .trim_end_matches('/')
        .to_string()
}

/// Jobs taken (running or waiting for a slot), results not yet acked, and
/// recently acked ids.
#[derive(Default)]
pub struct Shared {
    pub active: HashSet<String>,
    pub results: Vec<ExecResult>,
    pub recent: VecDeque<String>,
}

impl Shared {
    fn known(&self, id: &str) -> bool {
        self.active.contains(id)
            || self.results.iter().any(|r| r.id == id)
            || self.recent.iter().any(|r| r == id)
    }

    /// Drop acked results and remember their ids.
    pub fn ack(&mut self, ids: &[String]) {
        self.results.retain(|r| !ids.contains(&r.id));
        for id in ids {
            if !self.recent.contains(id) {
                self.recent.push_back(id.clone());
            }
        }
        while self.recent.len() > RECENT_KEEP {
            self.recent.pop_front();
        }
    }
}

/// The JSON state a poll reports (DIP 0040), at most [`MAX_RESULTS_PER_POLL`] results.
pub fn poll_state(r: &Readiness, max_jobs: usize, sh: &Shared, owner_exec: bool) -> Value {
    let free = if r.ready() {
        max_jobs.saturating_sub(sh.active.len())
    } else {
        0
    };
    json!({
        "v": 1,
        "ready": r.ready(),
        "reason": r.reason,
        "network": r.network,
        "free": free,
        "version": env!("CARGO_PKG_VERSION"),
        "images": r.images,
        // [shell] owner_exec: this node runs its own account's $(cmd) (owner jobs).
        "owner_exec": owner_exec,
        "running": sh.active.iter().collect::<Vec<_>>(),
        "results": sh.results.iter().take(MAX_RESULTS_PER_POLL).collect::<Vec<_>>(),
    })
}

struct Agent {
    site: String,
    peer_id: String,
    max_jobs: usize,
    /// `[shell] owner_exec`, and where owner commands run.
    owner_exec: bool,
    owner_dir: std::path::PathBuf,
    shared: Arc<Mutex<Shared>>,
    done: Arc<Notify>,
    slots: Arc<Semaphore>,
}

impl Agent {
    fn poll(&self, polls: &mut JoinSet<Result<Value>>, ready: &Readiness) {
        let st = {
            let sh = self.shared.lock().expect("exec state");
            poll_state(ready, self.max_jobs, &sh, self.owner_exec).to_string()
        };
        let (site, peer_id) = (self.site.clone(), self.peer_id.clone());
        polls.spawn(async move {
            let ts = now_s();
            let msg = poll_message_with_state(&site, &peer_id, ts, &st);
            signed_post_timeout(
                &site,
                PATH,
                json!({"peer_id": peer_id, "ts": ts, "state": st}),
                &msg,
                HTTP_TIMEOUT,
            )
            .await
        });
    }

    /// Take one answer: drop acked results, start (or refuse) the jobs.
    fn answer(&self, v: &Value, ready: &Readiness) {
        let acks: Vec<String> = v["ack"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let mut refused = false;
        let mut sh = self.shared.lock().expect("exec state");
        sh.ack(&acks);
        for raw in v["jobs"].as_array().cloned().unwrap_or_default() {
            let id = raw["id"].as_str().unwrap_or("").to_string();
            if id.is_empty() || sh.known(&id) {
                continue;
            }
            let job: Job = match serde_json::from_value(raw) {
                Ok(j) => j,
                Err(e) => {
                    sh.results
                        .push(ExecResult::refused(&id, format!("bad job: {e}")));
                    refused = true;
                    continue;
                }
            };
            if job.owner {
                if !self.owner_exec {
                    warn!(id, "exec: refused an owner command ([shell] owner_exec is off)");
                    sh.results.push(ExecResult::refused(&id, "owner commands are off on this node ([shell] owner_exec = false)"));
                    refused = true;
                    continue;
                }
                sh.active.insert(id.clone());
                let (shared, done, slots, dir) = (self.shared.clone(), self.done.clone(), self.slots.clone(), self.owner_dir.clone());
                tokio::spawn(async move {
                    let _permit = slots.acquire_owned().await;
                    let r = exec::run_owner(&job, &dir).await;
                    debug!(id = r.id, exit = ?r.exit_code, ms = r.duration_ms, "exec: owner command done");
                    if let Ok(mut sh) = shared.lock() {
                        sh.active.remove(&r.id);
                        sh.results.push(r);
                    }
                    done.notify_one();
                });
                continue;
            }
            let why = if !ready.ready() {
                Some(format!(
                    "this host is not ready: {}",
                    ready.reason.clone().unwrap_or_default()
                ))
            } else if let Err(e) = exec::validate(&job) {
                Some(e)
            } else if job.network && !ready.network {
                Some("network jobs are not available on this host".to_string())
            } else {
                None
            };
            if let Some(why) = why {
                warn!(id, why, "exec: refused a job");
                sh.results.push(ExecResult::refused(&id, why));
                refused = true;
                continue;
            }
            sh.active.insert(id.clone());
            let (shared, done, slots, network_ok) = (
                self.shared.clone(),
                self.done.clone(),
                self.slots.clone(),
                ready.network,
            );
            tokio::spawn(async move {
                // More jobs than slots (a stale `free`): wait for one here.
                let _permit = slots.acquire_owned().await;
                let r = exec::run(&job, network_ok).await;
                debug!(id = r.id, started = r.started, exit = ?r.exit_code, ms = r.duration_ms, "exec: job done");
                if let Ok(mut sh) = shared.lock() {
                    sh.active.remove(&r.id);
                    sh.results.push(r);
                }
                done.notify_one();
            });
        }
        drop(sh);
        if refused {
            self.done.notify_one();
        }
    }
}

/// Start the host loop (worker start: the `exec` role, or `[shell] owner_exec`).
pub fn spawn(cfg: c0mpute_core::Config) {
    tokio::spawn(async move {
        if let Err(e) = run(cfg).await {
            warn!(err = %format!("{e:#}"), "exec: host loop stopped");
        }
    });
}

/// An owner-only node (no `exec` role): never ready for sandbox jobs.
fn owner_only() -> Readiness {
    Readiness {
        reason: Some("owner commands only (no exec role)".into()),
        ..Default::default()
    }
}

async fn run(cfg: c0mpute_core::Config) -> Result<()> {
    let host = cfg.roles.contains(&c0mpute_proto::Role::Exec);
    let owner_exec = cfg.shell.owner_exec;
    let owner_dir = cfg
        .shell
        .dir
        .as_ref()
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(std::path::PathBuf::from))
        .unwrap_or_else(|| std::path::PathBuf::from("/"));
    if owner_exec {
        info!(dir = %owner_dir.display(), "exec: [shell] owner_exec is on: this node runs its own account's $(cmd) from c0mpute.com chat");
    }
    if host {
        exec::sweep_stale().await;
    }
    let mut ready = if host { exec::prepare().await } else { owner_only() };
    set_last(&ready);
    if ready.ready() {
        info!(images = ?ready.images, network = ready.network, "exec: running commands for c0mpute.com");
    } else {
        warn!(reason = ?ready.reason, "exec: not hosting yet");
    }
    let dir = c0mpute_core::config::config_dir().ok_or_else(|| anyhow!("no config dir"))?;
    let peer_id = c0mpute_net::identity::load_or_create(&dir)?
        .public()
        .to_peer_id()
        .to_string();
    let max_jobs = cfg.exec.max_jobs.max(1) as usize;
    let agent = Agent {
        site: site(&cfg),
        peer_id,
        max_jobs,
        owner_exec,
        owner_dir,
        shared: Arc::new(Mutex::new(Shared::default())),
        done: Arc::new(Notify::new()),
        slots: Arc::new(Semaphore::new(max_jobs)),
    };
    let mut polls: JoinSet<Result<Value>> = JoinSet::new();
    let mut backoff = BACKOFF_MIN;
    let mut checked = Instant::now();
    agent.poll(&mut polls, &ready);
    loop {
        tokio::select! {
            Some(res) = polls.join_next() => {
                match res.map_err(|e| anyhow!("poll task: {e}")).and_then(|r| r) {
                    Ok(v) => {
                        backoff = BACKOFF_MIN;
                        agent.answer(&v, &ready);
                    }
                    Err(e) => {
                        debug!(err = %format!("{e:#}"), "exec: poll failed");
                        if polls.is_empty() {
                            tokio::time::sleep(backoff).await;
                            backoff = (backoff * 2).min(BACKOFF_MAX);
                        }
                    }
                }
                if host && checked.elapsed() > RECHECK {
                    ready = exec::prepare().await;
                    set_last(&ready);
                    checked = Instant::now();
                }
                if polls.is_empty() {
                    agent.poll(&mut polls, &ready);
                }
            }
            _ = agent.done.notified() => {
                if polls.len() < MAX_POLLS {
                    agent.poll(&mut polls, &ready);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready() -> Readiness {
        Readiness {
            docker: true,
            network: false,
            images: vec!["alpine".into()],
            reason: None,
        }
    }

    #[test]
    fn state_matches_the_dip_and_caps_results() {
        let mut sh = Shared::default();
        for i in 0..6 {
            sh.results
                .push(ExecResult::refused(&format!("exec_aaaaa{i}"), "x"));
        }
        sh.active.insert("exec_running1".into());
        let v = poll_state(&ready(), 2, &sh, false);
        assert_eq!(v["v"], 1);
        assert_eq!(v["ready"], true);
        assert_eq!(v["free"], 1);
        assert_eq!(v["network"], false);
        assert_eq!(v["images"], json!(["alpine"]));
        assert_eq!(v["results"].as_array().unwrap().len(), MAX_RESULTS_PER_POLL);
        assert_eq!(v["results"][0]["started"], false);
        let not_ready = Readiness {
            reason: Some("docker is not reachable".into()),
            ..ready()
        };
        assert_eq!(poll_state(&not_ready, 2, &sh, false)["free"], 0);
    }

    #[test]
    fn acks_drop_results_and_block_reruns() {
        let mut sh = Shared::default();
        sh.results.push(ExecResult::refused("exec_aaaaaa", "x"));
        sh.results.push(ExecResult::refused("exec_bbbbbb", "x"));
        sh.ack(&["exec_aaaaaa".to_string()]);
        assert_eq!(sh.results.len(), 1);
        assert!(
            sh.known("exec_aaaaaa"),
            "an acked job handed out again is skipped"
        );
        assert!(sh.known("exec_bbbbbb"));
        assert!(!sh.known("exec_cccccc"));
    }

    #[tokio::test]
    async fn refuses_bad_jobs_without_running_them() {
        let agent = Agent {
            site: "https://example.invalid".into(),
            peer_id: "p".into(),
            max_jobs: 2,
            owner_exec: false,
            owner_dir: std::env::temp_dir(),
            shared: Arc::new(Mutex::new(Shared::default())),
            done: Arc::new(Notify::new()),
            slots: Arc::new(Semaphore::new(2)),
        };
        let img = exec::IMAGES[0].1;
        let v = json!({"jobs": [
            {"id": "exec_badimg1", "cmd": "id", "image": "ubuntu:latest"},
            {"id": "exec_network1", "cmd": "id", "image": img, "network": true},
            {"id": "exec_toolong", "cmd": "id", "image": img, "timeout_secs": 601},
            {"id": "bad id", "cmd": "id", "image": img},
            {"id": "exec_malformed", "cmd": 5},
            // [shell] owner_exec is off here: an owner command never runs.
            {"id": "exec_owneroff", "cmd": "id", "image": img, "owner": true}
        ], "ack": []});
        agent.answer(&v, &ready());
        let sh = agent.shared.lock().unwrap();
        assert!(sh.active.is_empty());
        assert_eq!(sh.results.len(), 6);
        assert!(sh.results.iter().all(|r| !r.started && r.error.is_some()));
        let owner = sh.results.iter().find(|r| r.id == "exec_owneroff").unwrap();
        assert!(owner.error.as_deref().unwrap().contains("owner_exec"));
    }

    #[test]
    fn poll_state_says_owner_exec() {
        let sh = Shared::default();
        assert_eq!(poll_state(&ready(), 2, &sh, true)["owner_exec"], true);
        assert_eq!(poll_state(&ready(), 2, &sh, false)["owner_exec"], false);
    }
}
