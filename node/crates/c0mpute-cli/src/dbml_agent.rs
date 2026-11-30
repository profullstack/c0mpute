//! The node side of dbml on the network (DIP 0045): every node with the
//! `dbml` role (on by default) long-polls c0mpute.com for schema jobs, runs
//! each one in its open dbml runner (c0mpute_core::dbml), and reports the
//! answers inside the next signed poll. The node earns 95% of each paid call.
//!
//! Signed exactly like the exec and rentals polls, over the SHA-256 of the
//! state, so the answers are covered by the signature. Unlike exec, any node
//! may poll: jobs are deterministic and c0mpute.com re-runs a share of every
//! node's answers (all of a new node's) before it pays for them.
//!
//! Jobs take milliseconds, so they run between polls, one at a time, and the
//! answers go out in the very next poll. The server holds an empty poll up to
//! 20 s.

use std::collections::VecDeque;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Result, anyhow};
use c0mpute_core::dbml::{self, Job, JobResult, Readiness, Runner};
use serde_json::{Value, json};
use tracing::{debug, info, warn};

use crate::fleet_agent::{poll_message_with_state, signed_post_timeout};

pub const PATH: &str = "/api/v1/nodes/dbml";
/// The server holds a poll up to 20 s; leave room for the answer.
const HTTP_TIMEOUT: Duration = Duration::from_secs(45);
const BACKOFF_MIN: Duration = Duration::from_secs(5);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// A node that is not ready (no node/bun yet) looks again this often.
const RECHECK: Duration = Duration::from_secs(600);
/// Answers carried by one poll, and their total size; the rest go next.
pub const MAX_RESULTS_PER_POLL: usize = 16;
pub const MAX_RESULT_BYTES_PER_POLL: usize = 6 * 1024 * 1024;
/// Acked ids remembered so a job handed out twice never runs twice.
const RECENT_KEEP: usize = 1024;

fn now_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The site that sells dbml calls: `[dbml] site`, else the linked account's
/// site, else the chat site (C0MPUTE_URL / default).
fn site(cfg: &c0mpute_core::Config) -> String {
    cfg.dbml
        .site
        .clone()
        .or_else(|| crate::account_cli::load_link().map(|l| l.site))
        .unwrap_or_else(|| crate::ai_chat::base_url(None))
        .trim_end_matches('/')
        .to_string()
}

/// Answers not yet acked, and recently acked ids.
#[derive(Default)]
pub struct Shared {
    pub results: Vec<JobResult>,
    pub recent: VecDeque<String>,
}

impl Shared {
    fn known(&self, id: &str) -> bool {
        self.results.iter().any(|r| r.id == id) || self.recent.iter().any(|r| r == id)
    }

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

    /// The answers one poll carries: in order, at most [`MAX_RESULTS_PER_POLL`]
    /// and [`MAX_RESULT_BYTES_PER_POLL`] (always at least one).
    fn batch(&self) -> Vec<&JobResult> {
        let mut out = Vec::new();
        let mut bytes = 0;
        for r in &self.results {
            bytes += r.body_json.len() + 256;
            if out.len() >= MAX_RESULTS_PER_POLL
                || (!out.is_empty() && bytes > MAX_RESULT_BYTES_PER_POLL)
            {
                break;
            }
            out.push(r);
        }
        out
    }
}

/// The JSON state a poll reports (DIP 0045).
pub fn poll_state(r: &Readiness, max_jobs: usize, sh: &Shared) -> Value {
    json!({
        "v": 1,
        "ready": r.ready(),
        "reason": r.reason,
        "engine": r.engine,
        "runtime": r.runtime,
        "free": if r.ready() { max_jobs } else { 0 },
        "version": env!("CARGO_PKG_VERSION"),
        "results": sh.batch(),
    })
}

/// Take one answer: drop acked results, run (or refuse) the jobs.
async fn answer(
    v: &Value,
    ready: &mut Readiness,
    runner: &mut Option<Runner>,
    cfg: &dbml::DbmlConfig,
    sh: &mut Shared,
) {
    let acks: Vec<String> = v["ack"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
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
                    .push(JobResult::refused(&id, format!("bad job: {e}")));
                continue;
            }
        };
        if let Err(why) = dbml::validate(&job) {
            warn!(id, why, "dbml: refused a job");
            sh.results.push(JobResult::refused(&id, why));
            continue;
        }
        let Some(r) = runner.as_mut().filter(|_| ready.ready()) else {
            sh.results.push(JobResult::refused(
                &id,
                format!("not ready: {}", ready.reason.clone().unwrap_or_default()),
            ));
            continue;
        };
        match r.run(&job).await {
            Ok(res) => {
                debug!(
                    id,
                    op = job.op,
                    status = res.status,
                    ms = res.ms,
                    "dbml: job done"
                );
                sh.results.push(res);
            }
            Err(e) => {
                // The runner died or hit the deadline: the job did not run
                // (not billed). Start a fresh runner for the next one.
                warn!(id, err = %format!("{e:#}"), "dbml: the runner failed; restarting it");
                sh.results
                    .push(JobResult::refused(&id, format!("the runner failed: {e:#}")));
                let (rd, rn) = dbml::prepare(cfg).await;
                dbml::set_last(&rd);
                *ready = rd;
                *runner = rn;
            }
        }
    }
}

/// Start the poll loop (worker start, `dbml` role).
pub fn spawn(cfg: c0mpute_core::Config) {
    tokio::spawn(async move {
        if let Err(e) = run(cfg).await {
            warn!(err = %format!("{e:#}"), "dbml: poll loop stopped");
        }
    });
}

async fn run(cfg: c0mpute_core::Config) -> Result<()> {
    let (mut ready, mut runner) = dbml::prepare(&cfg.dbml).await;
    dbml::set_last(&ready);
    if !cfg.dbml.enabled() {
        info!("dbml: turned off");
        return Ok(());
    }
    if ready.ready() {
        info!(runtime = ?ready.runtime, "dbml: serving schema calls for c0mpute.com");
    } else {
        warn!(reason = ?ready.reason, "dbml: not serving yet");
    }
    let dir = c0mpute_core::config::config_dir().ok_or_else(|| anyhow!("no config dir"))?;
    let peer_id = c0mpute_net::identity::load_or_create(&dir)?
        .public()
        .to_peer_id()
        .to_string();
    let site = site(&cfg);
    let max_jobs = cfg.dbml.max_jobs.clamp(1, 64) as usize;
    let mut sh = Shared::default();
    let mut backoff = BACKOFF_MIN;
    let mut checked = Instant::now();
    loop {
        if !ready.ready() && checked.elapsed() > RECHECK {
            (ready, runner) = dbml::prepare(&cfg.dbml).await;
            dbml::set_last(&ready);
            checked = Instant::now();
        } else if let Some(r) = runner.as_mut()
            && !r.alive()
        {
            warn!("dbml: the runner exited; restarting it");
            (ready, runner) = dbml::prepare(&cfg.dbml).await;
            dbml::set_last(&ready);
        }
        // A node with nothing to serve and nothing to report polls rarely.
        if !ready.ready() && sh.results.is_empty() {
            tokio::time::sleep(RECHECK.min(Duration::from_secs(120))).await;
            if checked.elapsed() <= RECHECK {
                continue;
            }
        }
        let st = poll_state(&ready, max_jobs, &sh).to_string();
        let ts = now_s();
        let msg = poll_message_with_state(&site, &peer_id, ts, &st);
        match signed_post_timeout(
            &site,
            PATH,
            json!({"peer_id": peer_id, "ts": ts, "state": st}),
            &msg,
            HTTP_TIMEOUT,
        )
        .await
        {
            Ok(v) => {
                backoff = BACKOFF_MIN;
                answer(&v, &mut ready, &mut runner, &cfg.dbml, &mut sh).await;
            }
            Err(e) => {
                debug!(err = %format!("{e:#}"), "dbml: poll failed");
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(BACKOFF_MAX);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready() -> Readiness {
        Readiness {
            runtime: Some("node 24.0.0".into()),
            engine: Some(dbml::ENGINE.into()),
            reason: None,
        }
    }

    fn done(id: &str, bytes: usize) -> JobResult {
        JobResult {
            id: id.into(),
            ran: true,
            status: 200,
            body_json: "x".repeat(bytes),
            ms: 1,
            error: None,
        }
    }

    #[test]
    fn state_matches_the_dip_and_caps_results() {
        let mut sh = Shared::default();
        for i in 0..20 {
            sh.results.push(done(&format!("dbml_aaaaaa{i:02}"), 10));
        }
        let v = poll_state(&ready(), 8, &sh);
        assert_eq!(v["v"], 1);
        assert_eq!(v["ready"], true);
        assert_eq!(v["engine"], dbml::ENGINE);
        assert_eq!(v["free"], 8);
        assert_eq!(v["results"].as_array().unwrap().len(), MAX_RESULTS_PER_POLL);
        assert_eq!(v["results"][0]["ran"], true);
        let not = Readiness {
            reason: Some("no JavaScript runtime".into()),
            ..ready()
        };
        assert_eq!(poll_state(&not, 8, &sh)["free"], 0);
        assert_eq!(poll_state(&not, 8, &sh)["ready"], false);
    }

    #[test]
    fn big_answers_split_across_polls_but_one_always_goes() {
        let mut sh = Shared::default();
        sh.results
            .push(done("dbml_bbbbbb01", MAX_RESULT_BYTES_PER_POLL + 10));
        sh.results.push(done("dbml_bbbbbb02", 10));
        assert_eq!(sh.batch().len(), 1);
        sh.ack(&["dbml_bbbbbb01".to_string()]);
        assert_eq!(sh.batch().len(), 1);
        assert!(
            sh.known("dbml_bbbbbb01"),
            "an acked job handed out again is skipped"
        );
    }

    #[tokio::test]
    async fn refuses_bad_jobs_and_answers_when_not_ready() {
        let mut sh = Shared::default();
        let mut not = Readiness {
            reason: Some("no JavaScript runtime".into()),
            ..Readiness::default()
        };
        let mut runner = None;
        let v = json!({"jobs": [
            {"id": "dbml_badop001", "op": "rm", "body": {}},
            {"id": "nope", "op": "review", "body": {}},
            {"id": "dbml_noruntime", "op": "review", "body": {"dbml": "Table t { id int [pk] }"}},
            {"id": "dbml_malformed", "op": 5}
        ], "ack": []});
        answer(
            &v,
            &mut not,
            &mut runner,
            &dbml::DbmlConfig::default(),
            &mut sh,
        )
        .await;
        assert_eq!(sh.results.len(), 4);
        assert!(sh.results.iter().all(|r| !r.ran && r.error.is_some()));
    }
}
