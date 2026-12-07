//! Where the status aggregator keeps its 24h of completed jobs across a
//! restart: a c0mpute database (`c0mpute db create`, Postgres with copies on
//! several nodes of the network), reached over its HTTP API.
//!
//! Before this the window lived in memory only. The aggregator re-executes
//! itself on every release, so on a day with three releases the board's
//! "jobs 24h" column covered four hours and showed 2 busy nodes where the
//! buyers' own logs had 6 (2026-12-07).
//!
//! The store is optional and never in the way: with no database configured
//! the aggregator runs exactly as before, and with one configured every call
//! is best effort. A write that fails is retried with the next batch; a load
//! that fails is retried until it succeeds once. Nothing here blocks a
//! receipt from being counted.
//!
//! Configuration, first match wins:
//!   1. `C0MPUTE_AGGREGATOR_DB_URL` + `C0MPUTE_AGGREGATOR_DB_TOKEN`
//!   2. `<config dir>/aggregator-db.json`: `{"url": "...", "token": "..."}`
//!
//! `url` is the database's base URL (`c0mpute db url <name>`), `token` its
//! owner token (the store creates its table and writes).
//!
//! Several aggregators may share one database: every row carries the peer id
//! of the aggregator that filed it, and an aggregator reads back only its
//! own. Each one heard the same receipts, so reading the others' rows too
//! would count every job once per aggregator. An aggregator whose identity
//! does not survive a restart (one in a container that is rebuilt on deploy)
//! names its rows itself: `C0MPUTE_AGGREGATOR_DB_SCOPE`, or `"scope"` in the
//! file.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

const TABLE: &str = "aggregator_jobs";

/// Rows waiting to be written. A database that stays away longer than this
/// many receipts loses the oldest of them; the board keeps counting.
const QUEUE: usize = 20_000;

/// Rows per insert.
const BATCH: usize = 500;

/// How long rows wait for company before a write.
const FLUSH_EVERY: Duration = Duration::from_secs(5);

/// Rows older than this are deleted (the window is 24h; the slack keeps a
/// clock that is a little off from cutting it short).
const KEEP_MS: u64 = 48 * 60 * 60 * 1000;

const PRUNE_EVERY: Duration = Duration::from_secs(60 * 60);

/// Most rows one load reads back.
const LOAD_LIMIT: usize = 200_000;

/// One completed job as the aggregator filed it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct StoredJob {
    pub job_id: String,
    pub seen_at_ms: u64,
    pub completed_at_ms: u64,
    pub workload_type: String,
    pub latency_s: Option<f64>,
    /// The credited node's full peer id (`None`: counted, credited to nobody).
    pub worker: Option<String>,
    pub price_usd: Option<f64>,
    pub buyer: Option<String>,
    pub billed_elsewhere: bool,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
struct Settings {
    url: String,
    token: String,
    /// Whose rows these are, when not the aggregator's peer id.
    #[serde(default)]
    scope: Option<String>,
}

fn settings_from(
    env_url: Option<String>,
    env_token: Option<String>,
    env_scope: Option<String>,
    file: Option<&str>,
) -> Option<Settings> {
    let clean = |s: String| {
        let s = s.trim().trim_end_matches('/').to_string();
        (!s.is_empty()).then_some(s)
    };
    let found = match (env_url.and_then(clean), env_token.and_then(clean)) {
        (Some(url), Some(token)) => Some(Settings {
            url,
            token,
            scope: env_scope.and_then(clean),
        }),
        _ => file.and_then(|text| serde_json::from_str::<Settings>(text).ok()).and_then(|s| {
            Some(Settings {
                url: clean(s.url)?,
                token: clean(s.token)?,
                scope: s.scope.and_then(clean),
            })
        }),
    };
    found.filter(|s| s.url.starts_with("https://") || s.url.starts_with("http://"))
}

/// A number Postgres sent either as a JSON number or, for a bigint, as text.
fn as_u64(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64().or_else(|| n.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64)),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

fn as_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
    .filter(|f| f.is_finite())
}

fn as_text(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

/// One row of a `/v1/sql` answer. `None` when it is not a job we can file.
fn job_from_row(row: &Value) -> Option<StoredJob> {
    Some(StoredJob {
        job_id: as_text(&row["job_id"])?,
        seen_at_ms: as_u64(&row["seen_at_ms"])?,
        completed_at_ms: as_u64(&row["completed_at_ms"])?,
        workload_type: as_text(&row["workload_type"]).unwrap_or_else(|| "unknown".to_string()),
        latency_s: as_f64(&row["latency_s"]),
        worker: as_text(&row["worker"]),
        price_usd: as_f64(&row["price_usd"]),
        buyer: as_text(&row["buyer"]),
        billed_elsewhere: row["billed_elsewhere"].as_bool().unwrap_or(false),
    })
}

/// The parameter is bound as text and cast in SQL: bound as jsonb, the
/// database API's client encodes the string a second time and Postgres sees
/// a jsonb string, not an array ("cannot call jsonb_to_recordset on a
/// non-array").
///
/// The insert for a batch: one statement, the rows as a single jsonb
/// parameter, so a job id or workload name is never spliced into SQL.
fn insert_statement(rows: &[StoredJob]) -> Result<(String, Value)> {
    let query = format!(
        "INSERT INTO {TABLE} (aggregator, job_id, seen_at_ms, completed_at_ms, workload_type, latency_s, worker, price_usd, buyer, billed_elsewhere) \
         SELECT $2::text, job_id, seen_at_ms, completed_at_ms, workload_type, latency_s, worker, price_usd, buyer, coalesce(billed_elsewhere, false) \
         FROM jsonb_to_recordset(($1::text)::jsonb) AS r(job_id text, seen_at_ms bigint, completed_at_ms bigint, workload_type text, \
         latency_s double precision, worker text, price_usd double precision, buyer text, billed_elsewhere boolean) \
         ON CONFLICT DO NOTHING"
    );
    Ok((query, Value::String(serde_json::to_string(rows)?)))
}

/// The aggregator's database.
#[derive(Clone)]
pub(crate) struct JobStore {
    base: String,
    token: String,
    /// Whose rows these are: this aggregator's peer id.
    scope: String,
    http: reqwest::Client,
}

impl JobStore {
    /// The configured store, or `None` when no database is set up.
    pub(crate) fn from_env(config_dir: Option<&Path>, scope: &str) -> Option<Self> {
        let file = config_dir.and_then(|d| std::fs::read_to_string(d.join("aggregator-db.json")).ok());
        let s = settings_from(
            std::env::var("C0MPUTE_AGGREGATOR_DB_URL").ok(),
            std::env::var("C0MPUTE_AGGREGATOR_DB_TOKEN").ok(),
            std::env::var("C0MPUTE_AGGREGATOR_DB_SCOPE").ok(),
            file.as_deref(),
        )?;
        let http = reqwest::Client::builder().timeout(Duration::from_secs(20)).build().ok()?;
        Some(Self {
            base: s.url,
            token: s.token,
            scope: s.scope.unwrap_or_else(|| scope.to_string()),
            http,
        })
    }

    async fn sql(&self, query: &str, params: &[Value]) -> Result<Value> {
        let mut body = json!({ "query": query });
        if !params.is_empty() {
            body["params"] = json!(params);
        }
        let res = self
            .http
            .post(format!("{}/v1/sql", self.base))
            .bearer_auth(&self.token)
            .json(&body)
            .send()
            .await
            .context("the aggregator database did not answer")?;
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        if !status.is_success() {
            let head: String = text.chars().take(200).collect();
            bail!("the aggregator database answered HTTP {status}: {head}");
        }
        serde_json::from_str(&text).context("the aggregator database answered something that is not JSON")
    }

    async fn ensure_schema(&self) -> Result<()> {
        self.sql(
            &format!(
                "CREATE TABLE IF NOT EXISTS {TABLE} (\
                 aggregator text NOT NULL, job_id text NOT NULL, seen_at_ms bigint NOT NULL, completed_at_ms bigint NOT NULL, \
                 workload_type text NOT NULL, latency_s double precision, worker text, \
                 price_usd double precision, buyer text, billed_elsewhere boolean NOT NULL DEFAULT false, \
                 PRIMARY KEY (aggregator, job_id, seen_at_ms))"
            ),
            &[],
        )
        .await?;
        self.sql(
            &format!("CREATE INDEX IF NOT EXISTS {TABLE}_completed_at ON {TABLE} (completed_at_ms)"),
            &[],
        )
        .await?;
        Ok(())
    }

    /// Jobs completed at or after `cutoff_ms`, oldest filed first.
    pub(crate) async fn load_since(&self, cutoff_ms: u64) -> Result<Vec<StoredJob>> {
        self.ensure_schema().await?;
        // Numbers as text: a bigint must not lose digits on its way through
        // the API's JSON.
        let answer = self
            .sql(
                &format!(
                    "SELECT job_id, seen_at_ms::text AS seen_at_ms, completed_at_ms::text AS completed_at_ms, \
                     workload_type, latency_s, worker, price_usd, buyer, billed_elsewhere \
                     FROM {TABLE} WHERE completed_at_ms >= $1::bigint AND aggregator = $2::text \
                     ORDER BY seen_at_ms DESC, job_id LIMIT {LOAD_LIMIT}"
                ),
                &[Value::String(cutoff_ms.to_string()), Value::String(self.scope.clone())],
            )
            .await?;
        let rows = answer["rows"].as_array().context("the aggregator database sent no rows array")?;
        let mut jobs: Vec<StoredJob> = rows.iter().filter_map(job_from_row).collect();
        jobs.reverse();
        Ok(jobs)
    }

    async fn insert(&self, rows: &[StoredJob]) -> Result<()> {
        if rows.is_empty() {
            return Ok(());
        }
        let (query, param) = insert_statement(rows)?;
        self.sql(&query, &[param, Value::String(self.scope.clone())]).await.map(|_| ())
    }

    async fn prune(&self, now_ms: u64) -> Result<()> {
        self.sql(
            &format!("DELETE FROM {TABLE} WHERE completed_at_ms < $1::bigint"),
            &[Value::String(now_ms.saturating_sub(KEEP_MS).to_string())],
        )
        .await
        .map(|_| ())
    }

    /// Start the writer and hand back where the aggregator drops each job it
    /// files. Sending never waits: a full queue drops the job from the
    /// database (not from the board).
    pub(crate) fn spawn_writer(self) -> mpsc::Sender<StoredJob> {
        let (tx, rx) = mpsc::channel(QUEUE);
        tokio::spawn(self.run_writer(rx));
        tx
    }

    async fn run_writer(self, mut rx: mpsc::Receiver<StoredJob>) {
        let mut pending: Vec<StoredJob> = Vec::new();
        let mut flush = tokio::time::interval(FLUSH_EVERY);
        let mut prune = tokio::time::interval(PRUNE_EVERY);
        let mut failing = false;
        loop {
            tokio::select! {
                job = rx.recv() => match job {
                    Some(job) => {
                        if pending.len() >= QUEUE {
                            pending.remove(0);
                        }
                        pending.push(job);
                        if pending.len() < BATCH {
                            continue;
                        }
                    }
                    None => {
                        let _ = self.insert(&pending).await;
                        return;
                    }
                },
                _ = flush.tick() => {}
                _ = prune.tick() => {
                    if let Err(e) = self.prune(crate::status_aggregator::unix_ms()).await {
                        debug!(err = %e, "aggregator store: prune failed");
                    }
                    continue;
                }
            }
            while !pending.is_empty() {
                let n = pending.len().min(BATCH);
                match self.insert(&pending[..n]).await {
                    Ok(()) => {
                        pending.drain(..n);
                        if failing {
                            info!("aggregator store: writing again");
                            failing = false;
                        }
                    }
                    Err(e) => {
                        if !failing {
                            warn!(err = %e, waiting = pending.len(), "aggregator store: write failed; will retry");
                            failing = true;
                        }
                        break;
                    }
                }
            }
        }
    }
}

/// Fold jobs read back from the database into the ones filed since start:
/// both are in filing order, the result is too, and a job that is in both
/// (same id, same filing time) is kept once.
pub(crate) fn merge<T>(loaded: Vec<T>, current: Vec<T>, key: impl Fn(&T) -> (u64, String)) -> Vec<T> {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<(u64, usize, T)> = Vec::with_capacity(loaded.len() + current.len());
    for (i, item) in loaded.into_iter().chain(current).enumerate() {
        let k = key(&item);
        if seen.insert(k.clone()) {
            out.push((k.0, i, item));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    out.into_iter().map(|(_, _, item)| item).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(id: &str, seen: u64) -> StoredJob {
        StoredJob {
            job_id: id.to_string(),
            seen_at_ms: seen,
            completed_at_ms: seen.saturating_sub(5),
            workload_type: "infernet.inference".to_string(),
            latency_s: Some(4.2),
            worker: Some("12D3KooWworker".to_string()),
            price_usd: Some(0.004),
            buyer: None,
            billed_elsewhere: true,
        }
    }

    #[test]
    fn settings_prefer_the_environment_then_the_file() {
        let file = r#"{"url":"https://gw.example/a/abc/","token":"file-token"}"#;
        assert_eq!(
            settings_from(Some("https://gw.example/a/env".into()), Some("env-token".into()), Some(" web ".into()), Some(file)),
            Some(Settings { url: "https://gw.example/a/env".into(), token: "env-token".into(), scope: Some("web".into()) })
        );
        // Half an environment is no environment.
        assert_eq!(
            settings_from(Some("https://gw.example/a/env".into()), None, None, Some(file)),
            Some(Settings { url: "https://gw.example/a/abc".into(), token: "file-token".into(), scope: None })
        );
        assert_eq!(settings_from(None, None, None, None), None);
        assert_eq!(settings_from(None, None, None, Some("not json")), None);
        assert_eq!(settings_from(None, None, None, Some(r#"{"url":"","token":"t"}"#)), None);
        assert_eq!(settings_from(Some("ftp://x".into()), Some("t".into()), None, None), None);
        let named = r#"{"url":"https://gw.example/a/abc","token":"t","scope":"web"}"#;
        assert_eq!(settings_from(None, None, None, Some(named)).unwrap().scope.as_deref(), Some("web"));
    }

    #[test]
    fn a_row_reads_back_whether_bigints_come_as_text_or_numbers() {
        let as_text = json!({
            "job_id": "j1", "seen_at_ms": "1796607536658", "completed_at_ms": "1796607536612",
            "workload_type": "infernet.inference", "latency_s": 4.23, "worker": "12D3KooWworker",
            "price_usd": "0.00639", "buyer": null, "billed_elsewhere": true
        });
        let j = job_from_row(&as_text).unwrap();
        assert_eq!(j.seen_at_ms, 1_796_607_536_658);
        assert_eq!(j.completed_at_ms, 1_796_607_536_612);
        assert_eq!(j.latency_s, Some(4.23));
        assert_eq!(j.price_usd, Some(0.00639));
        assert_eq!(j.buyer, None);
        assert!(j.billed_elsewhere);

        let as_numbers = json!({
            "job_id": "j2", "seen_at_ms": 1796607536658u64, "completed_at_ms": 1796607536612u64,
            "workload_type": "", "latency_s": null, "worker": null, "price_usd": null, "buyer": "", "billed_elsewhere": null
        });
        let j = job_from_row(&as_numbers).unwrap();
        assert_eq!(j.seen_at_ms, 1_796_607_536_658);
        assert_eq!(j.workload_type, "unknown");
        assert_eq!((j.latency_s, j.worker, j.price_usd, j.buyer), (None, None, None, None));
        assert!(!j.billed_elsewhere);

        // No id or no time: not a job.
        assert!(job_from_row(&json!({"seen_at_ms": "1", "completed_at_ms": "1"})).is_none());
        assert!(job_from_row(&json!({"job_id": "j", "seen_at_ms": "x", "completed_at_ms": "1"})).is_none());
    }

    #[test]
    fn a_batch_travels_as_one_parameter_and_round_trips() {
        let rows = vec![job("a'); DROP TABLE aggregator_jobs; --", 10), job("b", 20)];
        let (query, param) = insert_statement(&rows).unwrap();
        assert!(query.contains("jsonb_to_recordset(($1::text)::jsonb)"));
        assert!(query.contains("SELECT $2::text, job_id"));
        assert!(query.contains("ON CONFLICT DO NOTHING"));
        assert!(!query.contains("DROP TABLE"));
        let back: Vec<Value> = serde_json::from_str(param.as_str().unwrap()).unwrap();
        let jobs: Vec<StoredJob> = back.iter().filter_map(job_from_row).collect();
        assert_eq!(jobs, rows);
    }

    #[test]
    fn merge_keeps_filing_order_and_each_job_once() {
        let key = |j: &StoredJob| (j.seen_at_ms, j.job_id.clone());
        let loaded = vec![job("a", 10), job("b", 20), job("c", 30)];
        // "c" was written before the restart finished loading and is in both.
        let current = vec![job("c", 30), job("d", 40)];
        let merged = merge(loaded, current, key);
        assert_eq!(merged.iter().map(|j| j.job_id.as_str()).collect::<Vec<_>>(), ["a", "b", "c", "d"]);

        // The same job filed twice (two receipts) stays twice: the board
        // counted it twice before the restart too.
        let twice = merge(vec![job("a", 10), job("a", 11)], vec![], key);
        assert_eq!(twice.len(), 2);

        // Loaded rows newer than a current one still sort by filing time.
        let merged = merge(vec![job("late", 50)], vec![job("early", 5)], key);
        assert_eq!(merged.iter().map(|j| j.job_id.as_str()).collect::<Vec<_>>(), ["early", "late"]);
        assert!(merge(Vec::<StoredJob>::new(), vec![], key).is_empty());
    }
}
