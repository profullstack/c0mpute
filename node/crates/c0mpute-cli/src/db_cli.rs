//! `c0mpute db ...`: PostgreSQL 17 + pgvector as a c0mpute app.
//!
//! ```text
//! c0mpute db create notes                    # build + deploy plugins/postgres/app, 3 copies
//! c0mpute db url notes                       # base URL + Bearer token (owner only)
//! c0mpute db sql notes "select now()"        # POST /v1/sql, printed as a table
//! c0mpute db sql notes "select * from t where id = \$1" --param 7 --json
//! c0mpute db ls | status notes | scale notes --memory-mb 1024 | destroy notes --yes
//! ```
//!
//! A database is an ordinary app (`c0mpute apps deploy` with port 8080,
//! health /health, state /data) built from the template in
//! plugins/postgres/app, which is compiled into this binary. Its two secrets,
//! `POSTGRES_PASSWORD` and `DB_TOKEN`, are app secrets kept on this machine
//! (`c0mpute apps secrets ls <name>`) and sealed to the holders on deploy.
//! They are generated once: a redeploy keeps them, because PGDATA (in the
//! snapshotted state) still holds the first password.
//!
//! The gateway carries HTTP only (700 KiB request, 5 MiB response, 15 s), so
//! the door is the template's HTTP API at `<gateway>/a/<app_id>/`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use base64::Engine as _;
use c0mpute_core::apps::deploy;
use c0mpute_core::apps::record::{DEFAULT_SNAPSHOT_SECS, MAX_REPLICAS, MIN_REPLICAS};
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::app_owner::{self, KeyArg};

const DOCKERFILE: &str = include_str!("../../../../plugins/postgres/app/Dockerfile");
const ENTRYPOINT: &str = include_str!("../../../../plugins/postgres/app/entrypoint.sh");
const SERVER_TS: &str = include_str!("../../../../plugins/postgres/app/server.ts");
const REPLICA_TS: &str = include_str!("../../../../plugins/postgres/app/replica.ts");
const STREAM_TS: &str = include_str!("../../../../plugins/postgres/app/stream.ts");
const TX_TS: &str = include_str!("../../../../plugins/postgres/app/tx.ts");
const PITR_TS: &str = include_str!("../../../../plugins/postgres/app/pitr.ts");
const ARCHIVE_SH: &str = include_str!("../../../../plugins/postgres/app/archive.sh");
const ARCHIVE_KEY: &str = c0mpute_core::apps::archive::ARCHIVE_ENV;
const DAYS_KEY: &str = c0mpute_core::apps::archive::DAYS_ENV;
/// Public env (in the record) a database keeps across redeploys unless told
/// otherwise: how its copies replicate, and whether commits wait for one.
const REPLICATION_KEY: &str = c0mpute_core::apps::record::REPLICATION_ENV;
const SYNC_KEY: &str = "DB_SYNC";
const CLIENTS_KEY: &str = c0mpute_core::apps::record::DB_CLIENTS_ENV;

pub const DEFAULT_GATEWAY: &str = "http://127.0.0.1:7777";
const PASSWORD_KEY: &str = "POSTGRES_PASSWORD";
const TOKEN_KEY: &str = "DB_TOKEN";
/// The reader token: `/v1/sql` always runs as the read-only role with it.
const RO_TOKEN_KEY: &str = "DB_RO_TOKEN";
/// The secrets a database needs, generated when missing and never replaced
/// (a database created before the reader token gets one on its next deploy).
pub const SECRET_KEYS: [&str; 3] = [PASSWORD_KEY, TOKEN_KEY, RO_TOKEN_KEY];
const PORT: u16 = 8080;
const HEALTH: &str = "/health";
const STATE: &str = "/data";

#[derive(Subcommand, Debug)]
pub enum DbCmd {
    /// Create (or redeploy) a database: Postgres 17 + pgvector as a c0mpute
    /// app with one primary and standbys, state snapshotted and encrypted.
    ///
    ///   c0mpute db create notes
    ///   c0mpute db create notes --memory-mb 1024 --cpus 1 --replicas 3
    ///   c0mpute db create notes --host 12D3KooWa... --host 12D3KooWb...
    ///   c0mpute db create notes --replication stream --sync on
    #[command(verbatim_doc_comment)]
    Create {
        /// Database (app) name: 1-59 of a-z, 0-9 and '-'.
        name: String,
        /// Copies the network keeps (2-5): one primary, the rest standbys.
        #[arg(long, default_value_t = 3)]
        replicas: u8,
        /// Container memory; Postgres sizes its buffers from it.
        #[arg(long, default_value_t = 512)]
        memory_mb: u32,
        /// CPU cores (0.1-8).
        #[arg(long, default_value_t = 0.5)]
        cpus: f64,
        /// Seconds between state snapshots (the recovery point on failover).
        #[arg(long, default_value_t = DEFAULT_SNAPSHOT_SECS)]
        snapshot_secs: u32,
        /// Peer id allowed to hold the database (repeatable). Without it any
        /// apps node may, and every holder receives its secrets. A redeploy
        /// without --host keeps the current list.
        #[arg(long = "host")]
        hosts: Vec<String>,
        /// How standbys keep up: `snapshot` (the state copied every
        /// --snapshot-secs) or `stream` (they run Postgres as hot standbys fed
        /// by WAL over the c0mpute connection between holders; failover loses
        /// at most the replication lag). A redeploy without it keeps the
        /// current mode.
        #[arg(long, value_parser = ["snapshot", "stream"])]
        replication: Option<String>,
        /// With --replication stream: `on` (commits wait for a streaming
        /// standby while one streams), `strict` (always: no standby, no
        /// commit) or `off`. A redeploy without it keeps the current one.
        #[arg(long, value_parser = ["off", "on", "strict"])]
        sync: Option<String>,
        /// App id of another owner's app allowed to reach this database
        /// privately (repeatable; your own apps need none). `--client none`
        /// clears the list; a redeploy without it keeps the current one.
        #[arg(long = "client")]
        clients: Vec<String>,
        /// With --replication stream: archive WAL continuously into encrypted
        /// c0mpute storage, with a base backup a day, for point-in-time
        /// restore (`c0mpute db restore`). `--archive off` stops it; a
        /// redeploy without it keeps the current setting.
        #[arg(long, value_parser = ["on", "off"])]
        archive: Option<String>,
        /// Days of archive kept (1-35, default 7).
        #[arg(long)]
        archive_days: Option<u64>,
        #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
        gateway: String,
        /// Give up waiting for a healthy primary after this many seconds.
        #[arg(long, default_value_t = 900)]
        wait_secs: u64,
        #[arg(long, value_enum, default_value_t = KeyArg::Auto)]
        key: KeyArg,
    },
    /// The database's base URL and Bearer tokens (from this machine's
    /// secrets: owner only), with a curl example. `token` can do anything;
    /// `ro_token` only reads.
    Url {
        name: String,
        #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
        gateway: String,
        /// Print {name, app_id, url, token, ro_token} as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Run one SQL statement (POST /v1/sql) and print the rows as a table.
    ///
    ///   c0mpute db sql notes "create table t (id int, body text)"
    ///   c0mpute db sql notes "insert into t values (\$1, \$2)" --param 1 --param hello
    ///   c0mpute db sql notes "select * from t" --json
    #[command(verbatim_doc_comment)]
    Sql {
        /// Database name (created from here), or a base URL with
        /// C0MPUTE_DB_TOKEN set.
        name: String,
        query: String,
        /// Bind parameter $1, $2, ... in order (repeatable), sent as text.
        #[arg(long = "param")]
        params: Vec<String>,
        /// Print the raw JSON response.
        #[arg(long)]
        json: bool,
        #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
        gateway: String,
    },
    /// Databases created from this machine, with their live state.
    Ls {
        #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
        gateway: String,
        #[arg(long)]
        json: bool,
    },
    /// One database: holders, primary, health, and (with the token) the
    /// Postgres version, size and collections.
    Status {
        name: String,
        #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
        gateway: String,
        #[arg(long)]
        json: bool,
    },
    /// Change a database's resources. Memory and CPU redeploy it (Postgres
    /// re-sizes itself from the new memory limit: a real vertical scale);
    /// --replicas alone re-signs the record without a rebuild.
    Scale {
        name: String,
        #[arg(long)]
        memory_mb: Option<u32>,
        /// CPU cores (0.1-8).
        #[arg(long)]
        cpus: Option<f64>,
        /// Copies the network keeps (2-5).
        #[arg(long)]
        replicas: Option<u8>,
        #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
        gateway: String,
        #[arg(long, default_value_t = 900)]
        wait_secs: u64,
        #[arg(long, value_enum, default_value_t = KeyArg::Auto)]
        key: KeyArg,
    },
    /// Make a login for an app that reaches this database privately (from
    /// inside c0mpute, without the public gateway; the database must stream:
    /// `db create --replication stream`). Prints the DATABASE_URL to give the
    /// app as a secret and the env line its deploy needs.
    ///
    ///   c0mpute db grant notes --app web
    ///   c0mpute db grant notes --app 0123456789abcdef0123 --read-only
    #[command(verbatim_doc_comment)]
    Grant {
        name: String,
        /// The app: its name (deployed from this machine) or its app id.
        #[arg(long)]
        app: String,
        /// Login role (default app_<app name or id>).
        #[arg(long)]
        role: Option<String>,
        /// Reads only (pg_read_all_data); otherwise reads and writes.
        #[arg(long)]
        read_only: bool,
        #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
        gateway: String,
    },
    /// Restore a database to a point in time, as a new database: its newest
    /// base backup before the time plus the archived WAL, replayed to it
    /// (needs `--archive on`; run on the machine that created it).
    ///
    ///   c0mpute db restore notes --to 2026-12-07T09:30:00Z --as notes-0930
    ///   c0mpute db restore notes --to latest --as notes-copy
    #[command(verbatim_doc_comment)]
    Restore {
        name: String,
        /// RFC 3339 time (UTC "Z" or an offset), unix seconds, or `latest`.
        #[arg(long)]
        to: String,
        /// The new database's name.
        #[arg(long = "as")]
        as_name: String,
        #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
        gateway: String,
        #[arg(long, default_value_t = 900)]
        wait_secs: u64,
        #[arg(long, value_enum, default_value_t = KeyArg::Auto)]
        key: KeyArg,
    },
    /// Delete a database and its state everywhere (irreversible).
    Destroy {
        name: String,
        /// Required: the data goes with it.
        #[arg(long)]
        yes: bool,
        #[arg(long, value_enum, default_value_t = KeyArg::Auto)]
        key: KeyArg,
    },
}

/// What this machine remembers about a database (`<data_dir>/db/<name>.json`),
/// so `db ls` knows which apps are databases.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct DbEntry {
    pub name: String,
    pub app_id: String,
    /// Unix seconds.
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
    pub memory_mb: u32,
    pub millicpus: u32,
    pub replicas: u8,
    pub snapshot_secs: u32,
    #[serde(default)]
    pub hosts: Vec<String>,
}

fn registry_dir() -> PathBuf {
    c0mpute_core::config::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("db")
}

fn entry_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}.json"))
}

fn load_entry_in(dir: &Path, name: &str) -> Option<DbEntry> {
    std::fs::read(entry_path(dir, name))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
}

fn save_entry_in(dir: &Path, e: &DbEntry) -> Result<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::write(entry_path(dir, &e.name), serde_json::to_vec_pretty(e)?)?;
    Ok(())
}

fn list_entries_in(dir: &Path) -> Vec<DbEntry> {
    let mut out: Vec<DbEntry> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| std::fs::read(e.path()).ok())
        .filter_map(|b| serde_json::from_slice(&b).ok())
        .collect();
    out.sort_by(|a: &DbEntry, b| a.name.cmp(&b.name));
    out
}

pub fn load_entry(name: &str) -> Option<DbEntry> {
    load_entry_in(&registry_dir(), name)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 32 random bytes, base64url without padding.
pub fn random_secret() -> String {
    use rand::RngCore;
    let mut b = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut b);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

/// The secrets to set before a deploy: every one of [`SECRET_KEYS`] the app
/// does not have yet (absent or empty), with a fresh value from `generate`.
/// Existing values are never replaced: PGDATA keeps the first password.
pub fn missing_secrets(
    existing: &BTreeMap<String, String>,
    mut generate: impl FnMut() -> String,
) -> Vec<(&'static str, String)> {
    SECRET_KEYS
        .iter()
        .filter(|k| existing.get(**k).is_none_or(|v| v.is_empty()))
        .map(|k| (*k, generate()))
        .collect()
}

fn local_secrets(name: &str) -> BTreeMap<String, String> {
    deploy::load_owner(name)
        .secrets
        .map(|s| s.env)
        .unwrap_or_default()
}

fn write_template(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::write(dir.join("Dockerfile"), DOCKERFILE)?;
    std::fs::write(dir.join("entrypoint.sh"), ENTRYPOINT)?;
    std::fs::write(dir.join("server.ts"), SERVER_TS)?;
    std::fs::write(dir.join("replica.ts"), REPLICA_TS)?;
    std::fs::write(dir.join("stream.ts"), STREAM_TS)?;
    std::fs::write(dir.join("tx.ts"), TX_TS)?;
    std::fs::write(dir.join("pitr.ts"), PITR_TS)?;
    std::fs::write(dir.join("archive.sh"), ARCHIVE_SH)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for f in ["entrypoint.sh", "archive.sh"] {
            std::fs::set_permissions(dir.join(f), std::fs::Permissions::from_mode(0o755))?;
        }
    }
    Ok(())
}

fn http() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent(concat!("c0mpute-cli/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(60))
        .build()?)
}

/// The live record and info a gateway has for `app_id` (None: unknown there).
async fn gateway_app(gateway: &str, app_id: &str) -> Result<Option<Value>> {
    let url = format!("{}/apps/v1/apps/{app_id}", gateway.trim_end_matches('/'));
    let res = http()?
        .get(&url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .with_context(|| format!("GET {url}"))?;
    if res.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !res.status().is_success() {
        bail!("GET {url}: HTTP {}", res.status());
    }
    Ok(Some(res.json().await?))
}

/// The app id a database name means here: the registry, else what was
/// deployed from this machine.
fn app_id_here(name: &str) -> Option<String> {
    load_entry(name)
        .map(|e| e.app_id)
        .or_else(|| deploy::load_owner(name).record.map(|r| r.app_id))
}

pub fn base_url(gateway: &str, app_id: &str) -> String {
    format!("{}/a/{app_id}", gateway.trim_end_matches('/'))
}

/// A database's HTTP API: base URL plus Bearer token.
pub struct DbConn {
    pub base: String,
    token: String,
    http: reqwest::Client,
}

impl DbConn {
    /// `name` created from this machine (token from its secrets), or a base
    /// URL with `C0MPUTE_DB_TOKEN` set.
    pub fn open(name: &str, gateway: &str) -> Result<Self> {
        // C0MPUTE_DB_TOKEN, or DB_TOKEN as the vault/app env names it.
        let env_token = ["C0MPUTE_DB_TOKEN", "DB_TOKEN"]
            .iter()
            .find_map(|k| std::env::var(k).ok().filter(|t| !t.is_empty()));
        if name.starts_with("http://") || name.starts_with("https://") {
            let token =
                env_token.context("set C0MPUTE_DB_TOKEN (or DB_TOKEN) to use a database by URL")?;
            return Ok(Self {
                base: name.trim_end_matches('/').to_string(),
                token,
                http: http()?,
            });
        }
        let app_id = app_id_here(name).with_context(|| {
            format!("no database named {name} was created from this machine (c0mpute db ls); or pass its URL with C0MPUTE_DB_TOKEN set")
        })?;
        let token = match env_token {
            Some(t) => t,
            None => local_secrets(name).remove(TOKEN_KEY).with_context(|| {
                format!("this machine has no {TOKEN_KEY} for {name} (it was set on another machine); set C0MPUTE_DB_TOKEN")
            })?,
        };
        Ok(Self {
            base: base_url(gateway, &app_id),
            token,
            http: http()?,
        })
    }

    async fn send(&self, req: reqwest::RequestBuilder, what: &str) -> Result<Value> {
        let text = self.send_text(req, what).await?;
        serde_json::from_str(&text).with_context(|| {
            format!(
                "{what}: not JSON: {}",
                text.chars().take(200).collect::<String>()
            )
        })
    }

    /// The response body as sent (a JSON object keeps its key order here;
    /// a `Value` would sort it).
    async fn send_text(&self, req: reqwest::RequestBuilder, what: &str) -> Result<String> {
        let res = req
            .bearer_auth(&self.token)
            .send()
            .await
            .with_context(|| format!("{what} on {}", self.base))?;
        let status = res.status();
        let text = res.text().await?;
        if !status.is_success() {
            let msg = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v["error"].as_str().map(str::to_string))
                .unwrap_or_else(|| text.chars().take(400).collect());
            bail!("{what}: HTTP {}: {msg}", status.as_u16());
        }
        Ok(text)
    }

    pub async fn get(&self, path: &str) -> Result<Value> {
        self.send(
            self.http.get(format!("{}{path}", self.base)),
            &format!("GET {path}"),
        )
        .await
    }

    pub async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        self.send(
            self.http.post(format!("{}{path}", self.base)).json(body),
            &format!("POST {path}"),
        )
        .await
    }

    /// POST with an already serialized JSON body (the caller sized it).
    pub async fn post_raw(&self, path: &str, body: Vec<u8>) -> Result<Value> {
        self.send(
            self.http
                .post(format!("{}{path}", self.base))
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body),
            &format!("POST {path}"),
        )
        .await
    }

    fn sql_body(query: &str, params: &[Value]) -> Value {
        let mut body = json!({ "query": query });
        if !params.is_empty() {
            body["params"] = json!(params);
        }
        body
    }

    pub async fn sql(&self, query: &str, params: &[Value]) -> Result<Value> {
        self.post("/v1/sql", &Self::sql_body(query, params)).await
    }

    /// [`Self::sql`] as the raw JSON text, columns in Postgres's order.
    pub async fn sql_text(&self, query: &str, params: &[Value]) -> Result<String> {
        self.send_text(
            self.http
                .post(format!("{}/v1/sql", self.base))
                .json(&Self::sql_body(query, params)),
            "POST /v1/sql",
        )
        .await
    }
}

/// Resources for one deploy of the template.
#[derive(Clone, Debug)]
struct Resources {
    memory_mb: u32,
    millicpus: u32,
    replicas: u8,
    snapshot_secs: u32,
    hosts: Vec<String>,
    /// `Some("stream")`/`Some("snapshot")` to change the mode, `None` to keep it.
    replication: Option<String>,
    sync: Option<String>,
    /// Another owner's apps allowed in privately; empty keeps the list.
    clients: Vec<String>,
    /// `Some("on")`/`Some("off")` to change the WAL archive, `None` to keep it.
    archive: Option<String>,
    archive_days: Option<u64>,
}

/// The public env of a (re)deployed database: what the last record had for
/// the replication mode and sync, changed only where a flag says so. A
/// redeploy (a scale, an autoscale step) must never turn streaming off.
fn db_env(prev: Option<&BTreeMap<String, String>>, replication: Option<&str>, sync: Option<&str>, clients: &[String]) -> Result<BTreeMap<String, String>> {
    db_env_full(prev, replication, sync, clients, None, None)
}

fn db_env_full(
    prev: Option<&BTreeMap<String, String>>,
    replication: Option<&str>,
    sync: Option<&str>,
    clients: &[String],
    archive: Option<&str>,
    archive_days: Option<u64>,
) -> Result<BTreeMap<String, String>> {
    let mut env = BTreeMap::new();
    for k in [REPLICATION_KEY, SYNC_KEY, CLIENTS_KEY, ARCHIVE_KEY, DAYS_KEY] {
        if let Some(v) = prev.and_then(|p| p.get(k)) {
            env.insert(k.to_string(), v.clone());
        }
    }
    match replication {
        Some("stream") => {
            env.insert(REPLICATION_KEY.into(), "stream".into());
        }
        Some("snapshot") => {
            env.remove(REPLICATION_KEY);
            env.remove(SYNC_KEY);
            env.remove(ARCHIVE_KEY);
        }
        Some(other) => bail!("--replication is snapshot or stream, not {other}"),
        None => {}
    }
    match sync {
        Some("off") => {
            env.remove(SYNC_KEY);
        }
        Some(v @ ("on" | "strict")) => {
            if env.get(REPLICATION_KEY).map(String::as_str) != Some("stream") {
                bail!("--sync {v} needs --replication stream (commits can only wait for a streaming standby)");
            }
            env.insert(SYNC_KEY.into(), v.into());
        }
        Some(other) => bail!("--sync is off, on or strict, not {other}"),
        None => {}
    }
    match archive {
        Some("on") => {
            if env.get(REPLICATION_KEY).map(String::as_str) != Some("stream") {
                bail!("--archive on needs --replication stream (the archive uses the same node mounts)");
            }
            env.insert(ARCHIVE_KEY.into(), "1".into());
        }
        Some("off") => {
            env.remove(ARCHIVE_KEY);
        }
        Some(other) => bail!("--archive is on or off, not {other}"),
        None => {}
    }
    if let Some(d) = archive_days {
        if !(1..=c0mpute_core::apps::archive::MAX_DAYS).contains(&d) {
            bail!("--archive-days is 1-{}", c0mpute_core::apps::archive::MAX_DAYS);
        }
        env.insert(DAYS_KEY.into(), d.to_string());
    }
    if clients.iter().any(|c| c == "none") {
        env.remove(CLIENTS_KEY);
    } else if !clients.is_empty() {
        for c in clients {
            if !c0mpute_core::apps::record::valid_app_id(c) {
                bail!("--client takes an app id (20 hex characters), not {c}");
            }
        }
        env.insert(CLIENTS_KEY.into(), clients.join(","));
    }
    Ok(env)
}

/// `--to`: unix seconds, `latest` (`None`), or RFC 3339 (`2026-12-07T09:30:00Z`,
/// fractional seconds and `+hh:mm` offsets allowed).
fn parse_when(s: &str) -> Result<Option<u64>> {
    let s = s.trim();
    if s == "latest" {
        return Ok(None);
    }
    if let Ok(n) = s.parse::<u64>() {
        return Ok(Some(n));
    }
    let bad = || anyhow::anyhow!("--to is RFC 3339 (2026-12-07T09:30:00Z), unix seconds or latest, not {s}");
    let (date, rest) = s.split_once(['T', ' ']).ok_or_else(bad)?;
    let d: Vec<i64> = date.split('-').map(|x| x.parse().map_err(|_| bad())).collect::<Result<_>>()?;
    let (time, off) = match rest.find(['Z', 'z', '+', '-']) {
        Some(i) => (&rest[..i], &rest[i..]),
        None => return Err(bad()),
    };
    let t: Vec<f64> = time.split(':').map(|x| x.parse().map_err(|_| bad())).collect::<Result<_>>()?;
    if d.len() != 3 || t.len() != 3 || !(1..=12).contains(&d[1]) || !(1..=31).contains(&d[2]) || t[0] >= 24.0 || t[1] >= 60.0 || t[2] >= 61.0 {
        return Err(bad());
    }
    let off_secs: i64 = match off {
        "Z" | "z" => 0,
        o => {
            let sign = if o.starts_with('-') { -1 } else { 1 };
            let (h, m) = o[1..].split_once(':').ok_or_else(bad)?;
            sign * (h.parse::<i64>().map_err(|_| bad())? * 3600 + m.parse::<i64>().map_err(|_| bad())? * 60)
        }
    };
    // Days from the civil date (Howard Hinnant's algorithm).
    let (y, m) = if d[1] <= 2 { (d[0] - 1, d[1] + 9) } else { (d[0], d[1] - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * m + 2) / 5 + d[2] - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + t[0] as i64 * 3600 + t[1] as i64 * 60 + t[2] as i64 - off_secs;
    u64::try_from(secs).map(Some).map_err(|_| bad())
}

fn iso(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// Stage one file in a database being restored, in parts small enough for
/// the gateway.
async fn stage(conn: &DbConn, name: &str, mut input: impl std::io::Read) -> Result<u64> {
    use std::io::Read;
    const PART: usize = 512 * 1024;
    let mut off = 0u64;
    let mut bytes = Vec::with_capacity(PART);
    loop {
        bytes.clear();
        input.by_ref().take(PART as u64).read_to_end(&mut bytes)?;
        if bytes.is_empty() && off > 0 { return Ok(off); }
        let path = format!("/v1/restore/file?name={}&offset={off}", name.replace('/', "%2F"));
        let mut last = None;
        for _ in 0..4 {
            match conn.post_raw(&path, bytes.clone()).await {
                Ok(_) => {
                    last = None;
                    break;
                }
                Err(e) => {
                    last = Some(e);
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }
        }
        if let Some(e) = last {
            return Err(e.context(format!("staging {name} at {off}")));
        }
        off += bytes.len() as u64;
        if bytes.len() < PART { return Ok(off); }
    }
}

/// A login role name from an app name or id: `app_` + lowercase letters,
/// digits and `_`, at most 40 characters.
fn grant_role(app: &str, role: Option<&str>) -> Result<String> {
    let r = match role {
        Some(r) => r.to_string(),
        None => format!("app_{}", app.replace('-', "_")),
    };
    if r.is_empty() || r.len() > 40 || !r.starts_with(|c: char| c.is_ascii_lowercase()) || !r.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
        bail!("role names are lowercase letters, digits and _, starting with a letter, at most 40 characters: {r}");
    }
    if r == "postgres" || r.starts_with("c0mpute_") || r.starts_with("pg_") {
        bail!("{r} is reserved");
    }
    Ok(r)
}

/// The statements that make (or re-key) the login, and its URL inside the app.
fn grant_sql(role: &str, password: &str, read_only: bool) -> Vec<String> {
    let mut v = vec![
        format!("DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '{role}') THEN CREATE ROLE {role}; END IF; END $$"),
        format!("ALTER ROLE {role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '{password}'"),
        format!("GRANT pg_read_all_data TO {role}"),
    ];
    if read_only {
        v.push(format!("REVOKE pg_write_all_data FROM {role}"));
        v.push(format!("ALTER ROLE {role} SET default_transaction_read_only = on"));
    } else {
        v.push(format!("GRANT pg_write_all_data TO {role}"));
        v.push(format!("GRANT USAGE, CREATE ON SCHEMA public TO {role}"));
        v.push(format!("ALTER ROLE {role} RESET default_transaction_read_only"));
    }
    v
}

fn private_url(role: &str, password: &str, link: &str) -> String {
    format!("postgresql://{role}:{password}@localhost/postgres?host=/run/c0mpute/db/{link}")
}

fn millicpus(cpus: f64) -> Result<u32> {
    if !(0.1..=8.0).contains(&cpus) {
        bail!("--cpus must be 0.1-8");
    }
    Ok((cpus * 1000.0).round() as u32)
}

/// Build the template and deploy it as `name`, setting any missing secret
/// first. Returns the app id.
async fn deploy_db(
    name: &str,
    res: Resources,
    gateway: &str,
    wait: Duration,
    key: KeyArg,
) -> Result<String> {
    if !c0mpute_core::hosting::site::valid_name(name) || name.len() > 59 {
        bail!("database names are 1-59 of a-z, 0-9 and '-'");
    }
    if !(MIN_REPLICAS..=MAX_REPLICAS).contains(&res.replicas) {
        bail!("--replicas must be {MIN_REPLICAS}-{MAX_REPLICAS}");
    }
    let existing = local_secrets(name);
    let missing = missing_secrets(&existing, random_secret);
    if missing.iter().any(|(k, _)| *k == PASSWORD_KEY) {
        // A live database whose password was set elsewhere: a new password
        // here would lock the API out of its own PGDATA.
        let id = deploy::app_id_of(name, &app_owner::unlock_remembered);
        match gateway_app(gateway, &id).await {
            Ok(Some(v)) if v["record"]["deleted"] != json!(true) && !v["record"].is_null() => {
                bail!(
                    "{name} ({id}) is live, but this machine does not have its {PASSWORD_KEY}: it was created \
                 on another machine. Copy both secrets here first (`c0mpute apps secrets set {name} \
                 {PASSWORD_KEY}=... {TOKEN_KEY}=...`), then run this again"
                )
            }
            Ok(_) => {}
            Err(e) => eprintln!(
                "note: could not check {gateway} for an existing {name} ({e:#}); creating it"
            ),
        }
    }
    for (k, v) in &missing {
        deploy::set_secret(name, k, Some(v))?;
    }
    if !missing.is_empty() {
        let names: Vec<&str> = missing.iter().map(|(k, _)| *k).collect();
        eprintln!(
            "generated {} (kept on this machine, sealed to the holders)",
            names.join(", ")
        );
    }

    let build = registry_dir().join("build").join(name);
    let _ = std::fs::remove_dir_all(&build);
    write_template(&build)?;
    let prev = deploy::load_owner(name).record;
    let hosts = if res.hosts.is_empty() {
        prev.as_ref().map(|r| r.hosts.clone()).unwrap_or_default()
    } else {
        res.hosts.clone()
    };
    let opts = deploy::DeployOptions {
        name: name.to_string(),
        source: deploy::Source::Build(build.clone()),
        port: PORT,
        health_path: HEALTH.into(),
        env: db_env_full(
            prev.as_ref().map(|r| &r.env),
            res.replication.as_deref(),
            res.sync.as_deref(),
            &res.clients,
            res.archive.as_deref(),
            res.archive_days,
        )?,
        state_path: Some(STATE.into()),
        snapshot_secs: res.snapshot_secs,
        memory_mb: res.memory_mb,
        millicpus: res.millicpus,
        replicas: res.replicas,
        domains: prev.as_ref().map(|r| r.domains.clone()).unwrap_or_default(),
        hosts: hosts.clone(),
        any_host: false,
        wait,
        key: key.into(),
        moving: false,
    };
    let out = deploy::deploy(opts, &app_owner::unlock_remembered).await;
    let _ = std::fs::remove_dir_all(&build);
    let rec = out?;
    let dir = registry_dir();
    let created_at = load_entry_in(&dir, name)
        .map(|e| e.created_at)
        .unwrap_or_else(now_secs);
    save_entry_in(
        &dir,
        &DbEntry {
            name: name.to_string(),
            app_id: rec.app_id.clone(),
            created_at,
            updated_at: now_secs(),
            memory_mb: rec.memory_mb,
            millicpus: rec.millicpus,
            replicas: rec.replicas,
            snapshot_secs: rec.snapshot_secs,
            hosts: rec.hosts.clone(),
        },
    )?;
    Ok(rec.app_id)
}

/// A row of a /v1/sql answer with its columns in the order Postgres sent them.
#[derive(Debug, Default)]
pub struct OrderedRow(pub Vec<(String, Value)>);

impl<'de> Deserialize<'de> for OrderedRow {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = OrderedRow;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a row object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut m: A,
            ) -> std::result::Result<OrderedRow, A::Error> {
                let mut out = Vec::new();
                while let Some((k, v)) = m.next_entry::<String, Value>()? {
                    out.push((k, v));
                }
                Ok(OrderedRow(out))
            }
        }
        d.deserialize_map(V)
    }
}

#[derive(Deserialize, Default)]
struct SqlAnswer {
    #[serde(default)]
    rows: Vec<OrderedRow>,
    #[serde(default)]
    count: Value,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    ms: Option<u64>,
}

fn cell(v: &Value) -> String {
    let s = match v {
        Value::Null => "NULL".to_string(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let s = s.replace(['\n', '\r', '\t'], " ");
    if s.chars().count() > 80 {
        format!("{}...", s.chars().take(77).collect::<String>())
    } else {
        s
    }
}

/// Rows as an aligned text table (columns from the first row, in order).
pub fn render_table(rows: &[OrderedRow]) -> String {
    let Some(first) = rows.first() else {
        return String::new();
    };
    let cols: Vec<&str> = first.0.iter().map(|(k, _)| k.as_str()).collect();
    let cells: Vec<Vec<String>> = rows
        .iter()
        .map(|r| {
            cols.iter()
                .map(|c| {
                    r.0.iter()
                        .find(|(k, _)| k == c)
                        .map(|(_, v)| cell(v))
                        .unwrap_or_default()
                })
                .collect()
        })
        .collect();
    let widths: Vec<usize> = cols
        .iter()
        .enumerate()
        .map(|(i, c)| {
            cells
                .iter()
                .map(|r| r[i].chars().count())
                .chain([c.chars().count()])
                .max()
                .unwrap_or(0)
        })
        .collect();
    let line = |vals: Vec<&str>| {
        vals.iter()
            .zip(&widths)
            .map(|(v, w)| format!("{v:<w$}", w = *w))
            .collect::<Vec<_>>()
            .join(" | ")
            .trim_end()
            .to_string()
    };
    let mut out = String::new();
    out.push_str(&line(cols.clone()));
    out.push('\n');
    out.push_str(
        &widths
            .iter()
            .map(|w| "-".repeat(*w))
            .collect::<Vec<_>>()
            .join("-+-"),
    );
    out.push('\n');
    for r in &cells {
        out.push_str(&line(r.iter().map(String::as_str).collect()));
        out.push('\n');
    }
    out
}

fn cpus_text(millicpus: u32) -> String {
    format!("{}", millicpus as f64 / 1000.0)
}

/// One line per holder of a streaming database: role, WAL position, and
/// (standbys) how far behind the primary it is, from the gateway's app info.
fn replication_lines(app: &Value) -> Vec<String> {
    let lsn = |v: &Value| v.as_u64().map(|l| format!("{:X}/{:X}", l >> 32, l & 0xffff_ffff));
    let mut out = Vec::new();
    for h in app["holder_states"].as_array().into_iter().flatten() {
        let peer = h["peer"].as_str().unwrap_or("?");
        let short = &peer[peer.len().saturating_sub(8)..];
        let role = h["role"].as_str().unwrap_or("?");
        let wal = &h["wal"];
        let mut line = format!("  {role:<8} ..{short}");
        match lsn(&wal["lsn"]) {
            Some(l) => line.push_str(&format!("  lsn {l}")),
            None => line.push_str("  not streaming (snapshots only on this node)"),
        }
        if role == "standby" {
            match (h["lag_bytes"].as_u64(), h["lag_ms"].as_u64()) {
                (Some(b), Some(ms)) => line.push_str(&format!("  lag {b} bytes, {ms} ms")),
                (Some(b), None) => line.push_str(&format!("  lag {b} bytes")),
                _ if wal["streaming"] == json!(true) => line.push_str("  streaming"),
                _ if wal.is_object() => line.push_str("  not connected"),
                _ => {}
            }
            if let Some(s) = h["sync_state"].as_str() {
                line.push_str(&format!("  ({s})"));
            }
        } else if let Some(s) = wal["sync"].as_str() {
            line.push_str(&format!("  sync {s}"));
        }
        out.push(line);
    }
    out
}

pub async fn run(cmd: DbCmd) -> Result<()> {
    match cmd {
        DbCmd::Create {
            name,
            replicas,
            memory_mb,
            cpus,
            snapshot_secs,
            hosts,
            replication,
            sync,
            clients,
            archive,
            archive_days,
            gateway,
            wait_secs,
            key,
        } => {
            let res = Resources {
                memory_mb,
                millicpus: millicpus(cpus)?,
                replicas,
                snapshot_secs,
                hosts,
                replication,
                sync,
                clients,
                archive,
                archive_days,
            };
            let id = deploy_db(&name, res, &gateway, Duration::from_secs(wait_secs), key).await?;
            println!("{id}");
            eprintln!("database {name} is up: {}/", base_url(&gateway, &id));
            eprintln!("  token and curl example: c0mpute db url {name}");
            eprintln!("  try:                    c0mpute db sql {name} \"select version()\"");
            Ok(())
        }
        DbCmd::Url {
            name,
            gateway,
            json,
        } => {
            let conn = DbConn::open(&name, &gateway)?;
            let ro_token = local_secrets(&name).remove(RO_TOKEN_KEY).filter(|t| !t.is_empty());
            if json {
                println!(
                    "{}",
                    json!({
                        "name": name,
                        "app_id": app_id_here(&name),
                        "url": format!("{}/", conn.base),
                        "token": conn.token,
                        "ro_token": ro_token,
                    })
                );
                return Ok(());
            }
            println!("url:      {}/", conn.base);
            println!("token:    {}", conn.token);
            if let Some(t) = &ro_token {
                println!("ro_token: {t}  (reads only)");
            }
            println!();
            println!(
                "curl -s {}/v1/sql -H 'authorization: Bearer {}' -H 'content-type: application/json' \\\n  -d '{{\"query\":\"select version()\"}}'",
                conn.base, conn.token
            );
            Ok(())
        }
        DbCmd::Sql {
            name,
            query,
            params,
            json,
            gateway,
        } => {
            let conn = DbConn::open(&name, &gateway)?;
            let params: Vec<Value> = params.into_iter().map(Value::String).collect();
            let text = conn.sql_text(&query, &params).await?;
            if json {
                println!("{text}");
                return Ok(());
            }
            let a: SqlAnswer = serde_json::from_str(&text).unwrap_or_default();
            print!("{}", render_table(&a.rows));
            let ms = a.ms.map(|m| format!(", {m} ms")).unwrap_or_default();
            match (a.rows.len(), a.command.as_deref()) {
                (0, Some(c)) if c != "SELECT" => eprintln!("{c} {}{ms}", a.count),
                (n, _) => eprintln!("({n} row{}{ms})", if n == 1 { "" } else { "s" }),
            }
            Ok(())
        }
        DbCmd::Ls { gateway, json } => {
            let entries = list_entries_in(&registry_dir());
            let mut out = Vec::new();
            for e in &entries {
                let live = gateway_app(&gateway, &e.app_id).await.ok().flatten();
                out.push((e, live));
            }
            if json {
                let v: Vec<Value> = out
                    .iter()
                    .map(|(e, live)| json!({"db": e, "url": format!("{}/", base_url(&gateway, &e.app_id)), "app": live.as_ref().map(|l| l["app"].clone())}))
                    .collect();
                println!("{}", serde_json::to_string_pretty(&v)?);
                return Ok(());
            }
            if out.is_empty() {
                println!("no databases created from this machine (c0mpute db create <name>)");
            }
            for (e, live) in out {
                let state = match &live {
                    Some(l) => format!(
                        "{}/{} copies  {}",
                        l["app"]["holders"].as_array().map_or(0, Vec::len),
                        e.replicas,
                        if l["app"]["healthy"] == json!(true) {
                            "healthy"
                        } else {
                            "down"
                        }
                    ),
                    None => "unknown to the gateway".into(),
                };
                println!(
                    "{:<24} {:<22} {:>5} MiB  {:>4} cpu  {state}",
                    e.name,
                    e.app_id,
                    e.memory_mb,
                    cpus_text(e.millicpus)
                );
            }
            Ok(())
        }
        DbCmd::Status {
            name,
            gateway,
            json,
        } => {
            let id =
                app_id_here(&name).unwrap_or_else(|| deploy::app_id_of(&name, &app_owner::unlock));
            let live = gateway_app(&gateway, &id).await?;
            let conn = DbConn::open(&name, &gateway).ok();
            let info = match &conn {
                Some(c) => Some(c.get("/v1/info").await),
                None => None,
            };
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "app": live,
                        "info": info.as_ref().map(|r| match r { Ok(v) => v.clone(), Err(e) => json!({"error": format!("{e:#}")}) }),
                    }))?
                );
                return Ok(());
            }
            let Some(live) = live else {
                bail!("{gateway} does not know {name} ({id})");
            };
            let (app, rec) = (&live["app"], &live["record"]);
            println!("{name} ({id})");
            println!("  url        {}/", base_url(&gateway, &id));
            println!(
                "  health     {}",
                if app["healthy"] == json!(true) {
                    "healthy"
                } else {
                    "down"
                }
            );
            println!(
                "  copies     {}/{}  primary {}  epoch {}",
                app["holders"].as_array().map_or(0, Vec::len),
                app["replicas"],
                app["primary"].as_str().unwrap_or("none"),
                app["epoch"]
            );
            println!(
                "  resources  {} MiB, {} cpu, snapshot every {} s",
                rec["memory_mb"],
                rec["millicpus"]
                    .as_u64()
                    .map(|m| cpus_text(m as u32))
                    .unwrap_or_default(),
                rec["snapshot_secs"]
            );
            if let Some(s) = app["snapshot"].as_object() {
                println!("  snapshot   {}", Value::Object(s.clone()));
            }
            let env = &rec["env"];
            if env[REPLICATION_KEY] == json!("stream") {
                println!(
                    "  replication stream, sync {}",
                    env[SYNC_KEY].as_str().unwrap_or("off")
                );
                for line in replication_lines(app) {
                    println!("  {line}");
                }
            }
            if let Some(err) = app["error"].as_str() {
                println!("  error      {err}");
            }
            match info {
                Some(Ok(i)) => {
                    println!(
                        "  postgres   {}  pgvector {}  {} MiB  {}/{} connections  shared_buffers {}",
                        i["server_version"].as_str().unwrap_or("?"),
                        i["pgvector"].as_str().unwrap_or("-"),
                        i["size_bytes"]
                            .as_u64()
                            .or_else(|| i["size_bytes"].as_str().and_then(|s| s.parse().ok()))
                            .map(|b| b / (1024 * 1024))
                            .unwrap_or(0),
                        i["connections"],
                        i["max_connections"],
                        i["shared_buffers"].as_str().unwrap_or("?")
                    );
                    for c in i["collections"].as_array().into_iter().flatten() {
                        println!(
                            "  collection {} ({} dims, {})",
                            c["name"].as_str().unwrap_or(""),
                            c["dim"],
                            c["metric"].as_str().unwrap_or("")
                        );
                    }
                }
                Some(Err(e)) => println!("  postgres   unreachable: {e:#}"),
                None => println!(
                    "  postgres   (no token here: c0mpute db url {name} on the machine that created it)"
                ),
            }
            Ok(())
        }
        DbCmd::Scale {
            name,
            memory_mb,
            cpus,
            replicas,
            gateway,
            wait_secs,
            key,
        } => {
            if memory_mb.is_none() && cpus.is_none() && replicas.is_none() {
                bail!("nothing to change: give --memory-mb, --cpus and/or --replicas");
            }
            let wait = Duration::from_secs(wait_secs);
            if memory_mb.is_none() && cpus.is_none() {
                let out = deploy::hosts(
                    deploy::HostsOptions {
                        app: name.clone(),
                        edit: deploy::HostsEdit::default(),
                        replicas,
                        gateway: gateway.clone(),
                        key: key.into(),
                        wait,
                        no_wait: false,
                    },
                    &app_owner::unlock_remembered,
                )
                .await?;
                let dir = registry_dir();
                if let Some(mut e) = load_entry_in(&dir, &name) {
                    e.replicas = out.after.replicas;
                    e.updated_at = now_secs();
                    save_entry_in(&dir, &e)?;
                }
                println!(
                    "{name}: replicas {} -> {}{}",
                    out.before.replicas,
                    out.after.replicas,
                    if out.up {
                        ""
                    } else {
                        " (not confirmed up yet)"
                    }
                );
                return Ok(());
            }
            let prev = deploy::load_owner(&name).record.with_context(|| {
                format!("{name} was not deployed from this machine: scale it from the machine that created it")
            })?;
            let res = Resources {
                memory_mb: memory_mb.unwrap_or(prev.memory_mb),
                millicpus: match cpus {
                    Some(c) => millicpus(c)?,
                    None => prev.millicpus,
                },
                replicas: replicas.unwrap_or(prev.replicas),
                snapshot_secs: prev.snapshot_secs,
                hosts: prev.hosts.clone(),
                replication: None,
                sync: None,
                clients: Vec::new(),
                archive: None,
                archive_days: None,
            };
            eprintln!(
                "{name}: {} MiB / {} cpu / {} copies -> {} MiB / {} cpu / {} copies (redeploy; Postgres re-sizes from the memory limit)",
                prev.memory_mb,
                cpus_text(prev.millicpus),
                prev.replicas,
                res.memory_mb,
                cpus_text(res.millicpus),
                res.replicas
            );
            let id = deploy_db(&name, res, &gateway, wait, key).await?;
            println!("{id}");
            Ok(())
        }
        DbCmd::Grant {
            name,
            app,
            role,
            read_only,
            gateway,
        } => {
            let conn = DbConn::open(&name, &gateway)?;
            let rec = deploy::load_owner(&name).record;
            if let Some(r) = &rec
                && r.env.get(REPLICATION_KEY).map(String::as_str) != Some("stream")
            {
                eprintln!("note: {name} does not stream yet; private access needs `c0mpute db create {name} --replication stream`");
            }
            let app_id = if c0mpute_core::apps::record::valid_app_id(&app) {
                app.clone()
            } else {
                deploy::app_id_of(&app, &app_owner::unlock_remembered)
            };
            let role = grant_role(&app, role.as_deref())?;
            let password = random_secret();
            for q in grant_sql(&role, &password, read_only) {
                conn.sql(&q, &[]).await.with_context(|| format!("creating the login {role}"))?;
            }
            let db_id = app_id_here(&name).unwrap_or_default();
            let link = name.replace(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'), "_").chars().take(32).collect::<String>();
            println!("DATABASE_URL={}", private_url(&role, &password, &link));
            eprintln!();
            eprintln!("login {role} ({}) on {name}. Give it to the app and redeploy it with the socket:", if read_only { "reads only" } else { "reads and writes" });
            eprintln!("  c0mpute apps secrets set <app> DATABASE_URL='<the line above>'");
            eprintln!("  c0mpute apps deploy ... --env C0MPUTE_DATABASES={link}={db_id}");
            eprintln!("Inside the app: /run/c0mpute/db/{link}/.s.PGSQL.5432 (libpq host=/run/c0mpute/db/{link}).");
            if let Some(r) = &rec {
                eprintln!(
                    "If app {app_id} is not signed by the key that owns {name}, also: c0mpute db create {name} --client {app_id}{}",
                    r.env.get(CLIENTS_KEY).map(|c| format!(" (now: {c})")).unwrap_or_default()
                );
            }
            Ok(())
        }
        DbCmd::Restore {
            name,
            to,
            as_name,
            gateway,
            wait_secs,
            key,
        } => {
            let src = deploy::load_owner(&name);
            let (Some(rec), Some(secrets)) = (src.record, src.secrets) else {
                bail!("{name} was not created from this machine: restore it from the machine that holds its secrets");
            };
            if rec.env.get(ARCHIVE_KEY).map(String::as_str) != Some("1") {
                bail!("{name} does not archive WAL (c0mpute db create {name} --replication stream --archive on)");
            }
            let when = parse_when(&to)?;
            let store: std::sync::Arc<dyn c0mpute_core::sealed_store::BlobStore> =
                std::sync::Arc::new(c0mpute_core::sealed_store::GatewayStore::new(&gateway));
            let vol = c0mpute_core::apps::archive::open(store, &secrets.key()?, &rec.app_id).await?;
            let paths: Vec<String> = vol.index.files.keys().cloned().collect();
            let plan = c0mpute_core::apps::archive::plan_restore(&paths, when.unwrap_or(u64::MAX))?;
            let target = match when {
                Some(t) if plan.covered => iso(t),
                Some(t) => {
                    eprintln!("note: the archive's newest WAL is older than {}; restoring everything archived instead", iso(t));
                    "latest".into()
                }
                None => "latest".into(),
            };
            eprintln!(
                "{name}: base backup of {} plus {} WAL file(s), to {target}",
                iso(plan.base.at),
                plan.wal.len()
            );
            let base = c0mpute_core::apps::archive::reader(&vol, &plan.base.path).await?;
            let res = Resources {
                memory_mb: rec.memory_mb,
                millicpus: rec.millicpus,
                replicas: rec.replicas,
                snapshot_secs: rec.snapshot_secs,
                hosts: rec.hosts.clone(),
                replication: rec.env.get(REPLICATION_KEY).cloned().map(|_| "stream".to_string()),
                sync: rec.env.get(SYNC_KEY).cloned(),
                clients: Vec::new(),
                archive: Some("on".into()),
                archive_days: rec.env.get(DAYS_KEY).and_then(|d| d.parse().ok()),
            };
            let new_id = deploy_db(&as_name, res, &gateway, Duration::from_secs(wait_secs), key).await?;
            let conn = DbConn::open(&as_name, &gateway)?;
            conn.post("/v1/restore/begin", &json!({ "target": target })).await?;
            let mut files = serde_json::Map::new();
            let size = stage(&conn, "base.tar", base).await?;
            files.insert("base.tar".into(), json!(size));
            for w in &plan.wal {
                let name = format!("wal/{}", w.name);
                let input = c0mpute_core::apps::archive::reader(&vol, &w.path).await?;
                let size = stage(&conn, &name, input).await?;
                files.insert(name, json!(size));
            }
            conn.post("/v1/restore/finish", &json!({ "files": files })).await?;
            eprintln!("{as_name}: staged; recovering");
            let deadline = std::time::Instant::now() + Duration::from_secs(wait_secs.max(300));
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                if let Ok(i) = conn.get("/v1/info").await
                    && i["restore"]["state"] == json!("restored")
                {
                    break;
                }
                if std::time::Instant::now() > deadline {
                    bail!("{as_name} ({new_id}) has not finished recovering; check `c0mpute db status {as_name}` and `c0mpute apps logs {as_name}`");
                }
            }
            println!("{new_id}");
            eprintln!("database {as_name} is {name} as of {target}: {}/", base_url(&gateway, &new_id));
            Ok(())
        }
        DbCmd::Destroy { name, yes, key } => {
            if !yes {
                bail!(
                    "this deletes database {name} and all its data everywhere; pass --yes to confirm"
                );
            }
            let id = deploy::destroy(&name, key.into(), &app_owner::unlock).await?;
            let _ = std::fs::remove_file(entry_path(&registry_dir(), &name));
            println!("deleted database {name} ({id})");
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_secrets_are_kept_and_only_missing_ones_generated() {
        let mut n = 0;
        let mut gen_ = || {
            n += 1;
            format!("new{n}")
        };
        let none = BTreeMap::new();
        let got = missing_secrets(&none, &mut gen_);
        assert_eq!(
            got,
            vec![
                (PASSWORD_KEY, "new1".to_string()),
                (TOKEN_KEY, "new2".to_string()),
                (RO_TOKEN_KEY, "new3".to_string())
            ]
        );

        let mut have = BTreeMap::new();
        have.insert(PASSWORD_KEY.to_string(), "old-password".to_string());
        have.insert("OTHER".to_string(), "x".to_string());
        let got = missing_secrets(&have, &mut gen_);
        assert_eq!(
            got,
            vec![(TOKEN_KEY, "new4".to_string()), (RO_TOKEN_KEY, "new5".to_string())],
            "the password is never replaced"
        );

        have.insert(TOKEN_KEY.to_string(), "old-token".to_string());
        have.insert(RO_TOKEN_KEY.to_string(), "old-ro".to_string());
        assert!(
            missing_secrets(&have, &mut gen_).is_empty(),
            "a redeploy generates nothing"
        );

        have.insert(TOKEN_KEY.to_string(), String::new());
        assert_eq!(
            missing_secrets(&have, &mut gen_).len(),
            1,
            "an empty value counts as missing"
        );
    }

    #[test]
    fn a_redeploy_keeps_the_replication_mode_unless_a_flag_changes_it() {
        let stream = BTreeMap::from([
            (REPLICATION_KEY.to_string(), "stream".to_string()),
            (SYNC_KEY.to_string(), "on".to_string()),
            ("OTHER".to_string(), "dropped".to_string()),
        ]);
        // A scale or an autoscale step (no flags): streaming and sync stay.
        let env = db_env(Some(&stream), None, None, &[]).unwrap();
        assert_eq!(env.get(REPLICATION_KEY).map(String::as_str), Some("stream"));
        assert_eq!(env.get(SYNC_KEY).map(String::as_str), Some("on"));
        assert!(!env.contains_key("OTHER"));
        // A new database, or an old one, stays on snapshots unless asked.
        assert!(db_env(None, None, None, &[]).unwrap().is_empty());
        assert!(db_env(Some(&BTreeMap::new()), None, None, &[]).unwrap().is_empty());
        // Turning it on, sync on top, and back off (sync goes with it).
        let on = db_env(None, Some("stream"), Some("strict"), &[]).unwrap();
        assert_eq!(on.get(SYNC_KEY).map(String::as_str), Some("strict"));
        let off = db_env(Some(&on), Some("snapshot"), None, &[]).unwrap();
        assert!(off.is_empty());
        assert!(db_env(Some(&on), None, Some("off"), &[]).unwrap().get(SYNC_KEY).is_none());
        // Sync without streaming has nothing to wait for.
        assert!(db_env(None, None, Some("on"), &[]).is_err());
    }

    #[test]
    fn grants_make_a_bounded_login_and_a_socket_url() {
        assert_eq!(grant_role("web-api", None).unwrap(), "app_web_api");
        assert_eq!(grant_role("x", Some("reporter")).unwrap(), "reporter");
        for bad in ["Robert'); DROP", "postgres", "c0mpute_repl", "pg_monitor", "1abc"] {
            assert!(grant_role("x", Some(bad)).is_err(), "{bad}");
        }
        let rw = grant_sql("app_web", "pw", false).join(";");
        assert!(rw.contains("GRANT pg_write_all_data TO app_web") && rw.contains("NOSUPERUSER") && rw.contains("NOREPLICATION"));
        let ro = grant_sql("app_web", "pw", true).join(";");
        assert!(ro.contains("REVOKE pg_write_all_data") && ro.contains("default_transaction_read_only = on"));
        let url = private_url("app_web", "pw", "notes");
        assert!(url.starts_with("postgresql://app_web:") && url.ends_with("@localhost/postgres?host=/run/c0mpute/db/notes"), "{url}");
        // Clients carried and changed like the other keys.
        let id = "0123456789abcdef0123".to_string();
        let env = db_env(None, None, None, std::slice::from_ref(&id)).unwrap();
        assert_eq!(env.get(CLIENTS_KEY), Some(&id));
        assert_eq!(db_env(Some(&env), None, None, &[]).unwrap().get(CLIENTS_KEY), Some(&id));
        assert!(db_env(Some(&env), None, None, &["none".into()]).unwrap().get(CLIENTS_KEY).is_none());
        assert!(db_env(None, None, None, &["web".into()]).is_err());
    }

    #[test]
    fn restore_targets_parse_and_print_in_utc() {
        assert_eq!(parse_when("latest").unwrap(), None);
        assert_eq!(parse_when("1796635410").unwrap(), Some(1796635410));
        assert_eq!(parse_when("1970-01-01T00:00:00Z").unwrap(), Some(0));
        assert_eq!(parse_when("2026-12-07T09:30:00Z").unwrap(), Some(1796635800));
        assert_eq!(parse_when("2026-12-07T10:30:00.250+01:00").unwrap(), Some(1796635800));
        assert_eq!(parse_when("2026-12-07 01:30:00-08:00").unwrap(), Some(1796635800));
        assert_eq!(iso(1796635800), "2026-12-07T09:30:00Z");
        assert_eq!(iso(951_782_400), "2000-02-29T00:00:00Z");
        for bad in ["yesterday", "2026-13-01T00:00:00Z", "2026-12-07T09:30:00", "2026-12-07"] {
            assert!(parse_when(bad).is_err(), "{bad}");
        }
        // The archive switches ride the same keep-unless-told rule.
        let on = db_env_full(None, Some("stream"), None, &[], Some("on"), Some(14)).unwrap();
        assert_eq!((on.get(ARCHIVE_KEY).map(String::as_str), on.get(DAYS_KEY).map(String::as_str)), (Some("1"), Some("14")));
        assert_eq!(db_env(Some(&on), None, None, &[]).unwrap().get(ARCHIVE_KEY).map(String::as_str), Some("1"));
        assert!(db_env_full(Some(&on), None, None, &[], Some("off"), None).unwrap().get(ARCHIVE_KEY).is_none());
        assert!(db_env_full(None, None, None, &[], Some("on"), None).is_err(), "archive needs streaming");
        assert!(db_env_full(Some(&on), None, None, &[], None, Some(99)).is_err());
    }

    #[test]
    fn status_lines_show_each_standbys_lag() {
        let app = json!({"holder_states": [
            {"peer": "12D3KooWprimary1", "role": "primary", "wal": {"epoch": 3, "lsn": 0x1_0000_0100u64, "sync": "on"}},
            {"peer": "12D3KooWstandby1", "role": "standby", "wal": {"epoch": 3, "lsn": 0x1_0000_0000u64, "streaming": true}, "lag_bytes": 256, "lag_ms": 4, "sync_state": "quorum"},
            {"peer": "12D3KooWoldnode1", "role": "standby"}
        ]});
        let l = replication_lines(&app);
        assert!(l[0].contains("primary") && l[0].contains("lsn 1/100") && l[0].contains("sync on"), "{}", l[0]);
        assert!(l[1].contains("lag 256 bytes, 4 ms") && l[1].contains("(quorum)"), "{}", l[1]);
        assert!(l[2].contains("not streaming"), "{}", l[2]);
    }

    #[test]
    fn random_secrets_are_32_bytes_base64url() {
        let a = random_secret();
        let b = random_secret();
        assert_ne!(a, b);
        assert_eq!(a.len(), 43);
        let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(&a)
            .unwrap();
        assert_eq!(raw.len(), 32);
        assert!(
            a.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        );
    }

    #[test]
    fn template_is_embedded_and_written() {
        assert!(DOCKERFILE.contains("pgvector"));
        assert!(ENTRYPOINT.contains("POSTGRES_PASSWORD"));
        assert!(SERVER_TS.contains("/v1/sql"));
        let dir = tempfile::tempdir().unwrap();
        write_template(dir.path()).unwrap();
        for f in ["Dockerfile", "entrypoint.sh", "server.ts", "replica.ts", "stream.ts", "tx.ts", "pitr.ts", "archive.sh"] {
            assert!(dir.path().join(f).is_file(), "{f}");
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join("entrypoint.sh"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o111, 0o111);
        }
    }

    #[test]
    fn registry_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let e = DbEntry {
            name: "notes".into(),
            app_id: "abc".into(),
            created_at: 1,
            updated_at: 2,
            memory_mb: 512,
            millicpus: 500,
            replicas: 3,
            snapshot_secs: 30,
            hosts: vec![],
        };
        save_entry_in(dir.path(), &e).unwrap();
        save_entry_in(
            dir.path(),
            &DbEntry {
                name: "a-db".into(),
                ..e.clone()
            },
        )
        .unwrap();
        assert_eq!(load_entry_in(dir.path(), "notes"), Some(e));
        let names: Vec<String> = list_entries_in(dir.path())
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert_eq!(names, vec!["a-db", "notes"]);
        assert_eq!(load_entry_in(dir.path(), "missing"), None);
    }

    #[test]
    fn sql_rows_keep_column_order_and_render_aligned() {
        let a: SqlAnswer = serde_json::from_str(
            r#"{"rows":[{"zeta":1,"alpha":"x","n":null},{"zeta":22,"alpha":"long value","n":true}],"count":2,"command":"SELECT","ms":3}"#,
        )
        .unwrap();
        assert_eq!(
            a.rows[0]
                .0
                .iter()
                .map(|(k, _)| k.as_str())
                .collect::<Vec<_>>(),
            ["zeta", "alpha", "n"]
        );
        let t = render_table(&a.rows);
        let lines: Vec<&str> = t.lines().collect();
        assert_eq!(lines[0], "zeta | alpha      | n");
        assert_eq!(lines[1], "-----+------------+-----");
        assert_eq!(lines[2], "1    | x          | NULL");
        assert_eq!(lines[3], "22   | long value | true");
        assert_eq!(render_table(&[]), "");
    }

    #[test]
    fn base_url_joins_gateway_and_app() {
        assert_eq!(base_url("http://g:7777/", "abc"), "http://g:7777/a/abc");
    }
}
