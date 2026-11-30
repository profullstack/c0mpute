//! `c0mpute dbml ...`: validate, review and convert database schemas on the
//! c0mpute network (DIP 0045), $0.001 a call from your balance (the first
//! calls each day are free), or `--local` with this binary's own engine
//! (free, nothing leaves the machine; needs node 18+ or bun).
//!
//! `c0mpute dbml scaffold <schema>` is the first step of a clean-room clone:
//! a schema (SQL DDL, schema.rb or DBML, never source code) in; a reviewed
//! DBML model and up/down migrations for a `c0mpute apps deploy` backend out.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use c0mpute_core::dbml::{self, Job, PRICE_PER_CALL_USD};
use clap::{Args, ValueEnum};
use serde_json::{Value, json};

use crate::ai_chat::{api_error, api_key, base_url, client};

#[derive(Copy, Clone, Debug, PartialEq, Eq, ValueEnum)]
pub enum Op {
    /// Syntax and semantic errors with line:column.
    Validate,
    /// The schema as a JSON model (tables, columns, refs, enums).
    Parse,
    /// Counts and a per-table outline.
    Summary,
    /// Deterministic review: score 0-100 and findings.
    Review,
    /// Canonical DBML.
    Format,
    /// DBML to SQL DDL (--dialect postgres|mysql|mssql|oracle).
    ToSql,
    /// SQL DDL to DBML (--dialect postgres|mysql|mssql|oracle|snowflake|schemarb|json).
    FromSql,
    /// Clean-room scaffold: schema in; DBML, review and migrations out (--out DIR).
    Scaffold,
    /// The review rules.
    Rules,
    /// A DBML cheat sheet.
    Syntax,
}

impl Op {
    /// The API path segment (and the engine op).
    pub fn api(self) -> &'static str {
        match self {
            Op::Validate => "validate",
            Op::Parse => "parse",
            Op::Summary => "summary",
            Op::Review => "review",
            Op::Format => "format",
            Op::ToSql => "dbml-to-sql",
            Op::FromSql => "sql-to-dbml",
            Op::Scaffold => "scaffold",
            Op::Rules => "rules",
            Op::Syntax => "syntax",
        }
    }

    fn field(self) -> &'static str {
        match self {
            Op::FromSql => "sql",
            Op::Scaffold => "schema",
            _ => "dbml",
        }
    }

    fn takes_input(self) -> bool {
        !matches!(self, Op::Rules | Op::Syntax)
    }
}

/// `c0mpute dbml`.
#[derive(Args, Debug, Clone)]
pub struct DbmlArgs {
    /// What to do.
    #[arg(value_enum)]
    pub op: Op,
    /// The schema file (`-` reads stdin). Not used by rules and syntax.
    pub file: Option<String>,
    /// SQL dialect for to-sql / from-sql; scaffold source format (default: detected).
    #[arg(long)]
    pub dialect: Option<String>,
    /// scaffold: migrations for sqlite (default, what apps backends use), postgres, mysql, mssql or oracle.
    #[arg(long, default_value = "sqlite")]
    pub target: String,
    /// scaffold: a name for the model (a comment at the top of the DBML).
    #[arg(long)]
    pub name: Option<String>,
    /// scaffold: where to write schema.dbml, review.json and migrations/ (default ./dbml-scaffold).
    #[arg(long, value_name = "DIR")]
    pub out: Option<PathBuf>,
    /// review: only these rule ids (comma separated; see `c0mpute dbml rules`).
    #[arg(long)]
    pub rules: Option<String>,
    /// Run with this binary's own engine (free, offline; needs node 18+ or bun).
    #[arg(long)]
    pub local: bool,
    /// Print the raw JSON answer.
    #[arg(long)]
    pub json: bool,
    /// c0mpute site URL (default https://c0mpute.com, or $C0MPUTE_URL).
    #[arg(long)]
    pub url: Option<String>,
}

fn read_input(file: Option<&str>) -> Result<String> {
    match file {
        None => bail!("give a schema file (or - for stdin)"),
        Some("-") => {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut s).context("read stdin")?;
            Ok(s)
        }
        Some(p) => std::fs::read_to_string(p).with_context(|| format!("read {p}")),
    }
}

/// The request body for one op.
pub fn request_body(a: &DbmlArgs, text: &str) -> Result<Value> {
    if text.len() > dbml::MAX_INPUT_BYTES {
        bail!("the schema is over 512 KiB");
    }
    let mut b = json!({ a.op.field(): text });
    match a.op {
        Op::ToSql => b["dialect"] = json!(a.dialect.clone().unwrap_or_else(|| "postgres".into())),
        Op::FromSql => b["dialect"] = json!(a.dialect.clone().unwrap_or_else(|| "postgres".into())),
        Op::Scaffold => {
            b["target"] = json!(a.target);
            if let Some(d) = &a.dialect {
                b["from"] = json!(d);
            }
            if let Some(n) = &a.name {
                b["name"] = json!(n);
            }
        }
        Op::Review => {
            if let Some(r) = &a.rules {
                b["rules"] = json!(
                    r.split(',')
                        .map(str::trim)
                        .filter(|x| !x.is_empty())
                        .collect::<Vec<_>>()
                );
            }
        }
        _ => {}
    }
    Ok(b)
}

/// (HTTP-like status, answer, c0mpute meta).
async fn call_remote(a: &DbmlArgs, body: Option<Value>) -> Result<(u16, Value, Value)> {
    let url = base_url(a.url.as_deref());
    let http = client()?;
    let path = format!("{url}/api/v1/dbml/{}", a.op.api());
    let req = match body {
        Some(b) => {
            let key = api_key().with_context(
                || "not signed in: run `c0mpute login` (or set C0MPUTE_API_KEY), or use --local",
            )?;
            http.post(&path).bearer_auth(key).json(&b)
        }
        None => http.get(&path),
    };
    let res = req
        .timeout(Duration::from_secs(120))
        .send()
        .await
        .context("reach c0mpute.com")?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    if status.as_u16() == 402 {
        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let top = v["error"]["top_up_url"]
            .as_str()
            .unwrap_or("https://c0mpute.com/checkout");
        bail!(
            "{}\ntop up your balance: {top} (or run it free with --local)",
            v["error"]["message"]
                .as_str()
                .unwrap_or("not enough balance")
        );
    }
    let v: Value = if a.op == Op::Syntax && status.is_success() {
        Value::String(text.clone())
    } else {
        match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(_) => return Err(api_error(status, &text)),
        }
    };
    // Engine answers (200 and 422 and 400) carry the engine's own shape; anything else is the API's.
    if !status.is_success() && v["error"].is_object() {
        return Err(api_error(status, &text));
    }
    let meta = v.get("c0mpute").cloned().unwrap_or(Value::Null);
    Ok((status.as_u16(), v, meta))
}

async fn call_local(a: &DbmlArgs, body: Option<Value>) -> Result<(u16, Value, Value)> {
    let cfg = dbml::DbmlConfig::default();
    let Some(rt) = dbml::find_runtime(&cfg) else {
        bail!("--local needs node 18+ or bun on this machine");
    };
    let dir = dbml::runner_dir().unwrap_or_else(|| std::env::temp_dir().join("c0mpute-dbml"));
    let script = dbml::install_runner(&dir)?;
    let mut r = dbml::Runner::start(&rt, &script).await?;
    let job = Job {
        id: "dbml_localcall".into(),
        op: a.op.api().into(),
        body: body.unwrap_or_else(|| json!({})),
    };
    // The runner answers every op, rules and syntax included.
    let res = r.run(&job).await?;
    let v: Value = serde_json::from_str(&res.body_json).context("read the engine's answer")?;
    Ok((res.status, v, json!({"served_by": "local", "cost_usd": 0})))
}

/// Write a scaffold answer to `dir`: schema.dbml, review.json, REVIEW.txt and migrations/.
pub fn write_scaffold(dir: &Path, v: &Value) -> Result<Vec<PathBuf>> {
    let mut wrote = Vec::new();
    std::fs::create_dir_all(dir.join("migrations"))
        .with_context(|| format!("create {}", dir.display()))?;
    let mut put = |rel: &str, text: &str| -> Result<()> {
        let p = dir.join(rel);
        std::fs::write(&p, text).with_context(|| format!("write {}", p.display()))?;
        wrote.push(p);
        Ok(())
    };
    put("schema.dbml", v["dbml"].as_str().unwrap_or(""))?;
    put("review.json", &serde_json::to_string_pretty(&v["review"])?)?;
    put("REVIEW.txt", &review_text(&v["review"]))?;
    for m in v["migrations"].as_array().cloned().unwrap_or_default() {
        let name = m["name"].as_str().unwrap_or("");
        // Names come from the engine; never let one leave migrations/.
        if name.is_empty() || name.contains('/') || name.contains('\\') || name.starts_with('.') {
            continue;
        }
        put(
            &format!("migrations/{name}"),
            m["sql"].as_str().unwrap_or(""),
        )?;
    }
    Ok(wrote)
}

fn review_text(r: &Value) -> String {
    let mut s = format!(
        "score {}/100 ({} errors, {} warnings, {} info)\n",
        r["score"].as_i64().unwrap_or(0),
        r["counts"]["error"].as_i64().unwrap_or(0),
        r["counts"]["warning"].as_i64().unwrap_or(0),
        r["counts"]["info"].as_i64().unwrap_or(0)
    );
    for f in r["findings"].as_array().cloned().unwrap_or_default() {
        let line = f["line"]
            .as_i64()
            .map(|l| format!("line {l}: "))
            .unwrap_or_default();
        s.push_str(&format!(
            "{:<7} {:<26} {line}{}\n",
            f["severity"].as_str().unwrap_or(""),
            f["rule"].as_str().unwrap_or(""),
            f["message"].as_str().unwrap_or("")
        ));
    }
    s
}

fn errors_text(v: &Value) -> String {
    let mut s = String::new();
    for e in v["errors"].as_array().cloned().unwrap_or_default() {
        let at = match (e["line"].as_i64(), e["column"].as_i64()) {
            (Some(l), Some(c)) => format!("{l}:{c}: "),
            (Some(l), None) => format!("{l}: "),
            _ => String::new(),
        };
        s.push_str(&format!(
            "{at}{}\n",
            e["message"].as_str().unwrap_or("error")
        ));
    }
    if let Some(h) = v["hint"].as_str() {
        s.push_str(&format!("{h}\n"));
    }
    if let Some(e) = v["error"].as_str() {
        s.push_str(&format!("{e}\n"));
    }
    s
}

/// Print an answer; the exit code (0 ok, 1 invalid schema or review errors).
fn print(a: &DbmlArgs, status: u16, v: &Value) -> Result<i32> {
    let mut out = std::io::stdout().lock();
    if a.json {
        writeln!(out, "{}", serde_json::to_string_pretty(v)?)?;
        return Ok(if status == 200 && v["valid"] != false {
            0
        } else {
            1
        });
    }
    if status != 200 {
        eprint!("{}", errors_text(v));
        return Ok(1);
    }
    match a.op {
        Op::Validate => {
            if v["valid"] == true {
                writeln!(out, "valid")?;
            } else {
                eprint!("{}", errors_text(v));
                return Ok(1);
            }
        }
        Op::Review => {
            write!(out, "{}", review_text(v))?;
            if v["counts"]["error"].as_i64().unwrap_or(0) > 0 {
                return Ok(1);
            }
        }
        Op::Summary => writeln!(out, "{}", v["summary"]["text"].as_str().unwrap_or(""))?,
        Op::Format | Op::FromSql => write!(out, "{}", v["dbml"].as_str().unwrap_or(""))?,
        Op::ToSql => write!(out, "{}", v["sql"].as_str().unwrap_or(""))?,
        Op::Parse => writeln!(out, "{}", serde_json::to_string_pretty(&v["model"])?)?,
        Op::Rules => {
            for r in v.as_array().cloned().unwrap_or_default() {
                writeln!(
                    out,
                    "{:<7} {:<26} {}",
                    r["severity"].as_str().unwrap_or(""),
                    r["id"].as_str().unwrap_or(""),
                    r["description"].as_str().unwrap_or("")
                )?;
            }
        }
        Op::Syntax => write!(out, "{}", v.as_str().unwrap_or(""))?,
        Op::Scaffold => {
            let dir = a
                .out
                .clone()
                .unwrap_or_else(|| PathBuf::from("dbml-scaffold"));
            let files = write_scaffold(&dir, v)?;
            writeln!(
                out,
                "clean-room scaffold ({} -> {}), schema only:",
                v["source"].as_str().unwrap_or("?"),
                v["target"].as_str().unwrap_or("?")
            )?;
            for f in &files {
                writeln!(out, "  {}", f.display())?;
            }
            write!(out, "{}", review_text(&v["review"]))?;
            for n in v["notes"].as_array().cloned().unwrap_or_default() {
                writeln!(out, "note: {}", n.as_str().unwrap_or(""))?;
            }
        }
    }
    Ok(0)
}

pub async fn run(a: DbmlArgs) -> Result<()> {
    let body = if a.op.takes_input() {
        let text = read_input(a.file.as_deref())?;
        Some(request_body(&a, &text)?)
    } else {
        None
    };
    let (status, v, meta) = if a.local {
        call_local(&a, body).await?
    } else {
        call_remote(&a, body).await?
    };
    let code = print(&a, status, &v)?;
    if !a.json && !meta.is_null() && a.op.takes_input() {
        let by = meta["served_by"].as_str().unwrap_or("?");
        let cost = meta["cost_usd"].as_f64().unwrap_or(0.0);
        let mut line = format!("c0mpute dbml: served by {by}");
        if !a.local {
            line.push_str(&format!(", ${cost}"));
            if let Some(f) = meta["free_left"].as_i64().filter(|_| cost == 0.0) {
                line.push_str(&format!(
                    " (free call; {f} left today, then ${PRICE_PER_CALL_USD} each)"
                ));
            }
            if let Some(b) = meta["balance_usd"].as_f64() {
                line.push_str(&format!(", balance ${b:.4}"));
            }
        }
        eprintln!("{line}");
    }
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct T {
        #[command(flatten)]
        a: DbmlArgs,
    }

    fn parse(args: &[&str]) -> DbmlArgs {
        T::try_parse_from(std::iter::once("dbml").chain(args.iter().copied()))
            .unwrap()
            .a
    }

    #[test]
    fn bodies_match_the_api() {
        let b = request_body(
            &parse(&["to-sql", "x.dbml", "--dialect", "mysql"]),
            "Table t {}",
        )
        .unwrap();
        assert_eq!(b, json!({"dbml": "Table t {}", "dialect": "mysql"}));
        let b = request_body(&parse(&["from-sql", "x.sql"]), "CREATE TABLE t (id int);").unwrap();
        assert_eq!(b["sql"], "CREATE TABLE t (id int);");
        assert_eq!(b["dialect"], "postgres");
        let b = request_body(
            &parse(&["scaffold", "s.sql", "--name", "shop", "--dialect", "mysql"]),
            "x",
        )
        .unwrap();
        assert_eq!(
            b,
            json!({"schema": "x", "target": "sqlite", "from": "mysql", "name": "shop"})
        );
        let b = request_body(
            &parse(&["review", "x", "--rules", "missing_primary_key, wide_table"]),
            "x",
        )
        .unwrap();
        assert_eq!(b["rules"], json!(["missing_primary_key", "wide_table"]));
        assert_eq!(Op::ToSql.api(), "dbml-to-sql");
        assert!(
            request_body(
                &parse(&["review", "x"]),
                &"x".repeat(dbml::MAX_INPUT_BYTES + 1)
            )
            .is_err()
        );
    }

    #[test]
    fn scaffold_files_stay_in_the_out_dir() {
        let dir = tempfile::tempdir().unwrap();
        let v = json!({
            "dbml": "Table t { id int [pk] }",
            "review": {"score": 95, "counts": {"error": 0, "warning": 0, "info": 1}, "findings": []},
            "migrations": [
                {"name": "0001_init.up.sql", "sql": "CREATE TABLE t (id INTEGER PRIMARY KEY);"},
                {"name": "../../evil.sql", "sql": "x"},
                {"name": ".hidden", "sql": "x"}
            ]
        });
        let files = write_scaffold(dir.path(), &v).unwrap();
        assert_eq!(files.len(), 4);
        assert!(dir.path().join("migrations/0001_init.up.sql").is_file());
        assert!(!dir.path().join("evil.sql").exists());
        assert!(
            std::fs::read_to_string(dir.path().join("REVIEW.txt"))
                .unwrap()
                .starts_with("score 95/100")
        );
    }
}
