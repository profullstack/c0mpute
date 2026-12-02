//! `c0mpute app exec|call|login`: run a command in an app's dev container,
//! or send an HTTP request into the running app, through c0mpute.com
//! (`POST /v1/tools/execute`, tools `app.exec` and `app.call`).
//!
//! Both need a CoinPay OAuth access token (`X-CoinPay-Authorization`): the
//! app's owner allows callers by CoinPay `sub`. The token comes from
//! `--coinpay-token`, else `COINPAY_ACCESS_TOKEN`, else the file `c0mpute app
//! login` writes (`<config dir>/coinpay-app-token.json`, 0600). The c0mpute
//! API key (`c0mpute login` / `C0MPUTE_API_KEY`) is sent too when there is
//! one. Tokens are never printed.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Value, json};

use crate::ai_chat::{api_key, base_url, client};

pub const TOKEN_ENV: &str = "COINPAY_ACCESS_TOKEN";
const TOKEN_FILE: &str = "coinpay-app-token.json";

fn now_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn token_path() -> Option<PathBuf> {
    c0mpute_core::config::config_dir().map(|d| d.join(TOKEN_FILE))
}

/// The cached token if it has not expired (a minute of slack).
pub fn parse_cached(body: &str, now: u64) -> Option<String> {
    let v: Value = serde_json::from_str(body).ok()?;
    let tok = v.get("access_token")?.as_str()?.trim().to_string();
    if tok.is_empty() {
        return None;
    }
    match v.get("expires_at").and_then(Value::as_u64) {
        Some(exp) if exp <= now + 60 => None,
        _ => Some(tok),
    }
}

/// `--coinpay-token`, else `COINPAY_ACCESS_TOKEN`, else the cached login.
pub fn coinpay_token(flag: Option<&str>) -> Option<String> {
    flag.map(str::to_string)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var(TOKEN_ENV)
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .or_else(|| parse_cached(&std::fs::read_to_string(token_path()?).ok()?, now_s()))
        .map(|s| s.trim().to_string())
}

fn save_private(path: &std::path::Path, body: &str) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        f.write_all(body.as_bytes())?;
    }
    #[cfg(not(unix))]
    std::fs::write(path, body)?;
    Ok(())
}

/// `K=V` pairs into a map.
pub fn parse_pairs(raw: &[String], sep: char, what: &str) -> Result<BTreeMap<String, String>> {
    let mut m = BTreeMap::new();
    for p in raw {
        let (k, v) = p
            .split_once(sep)
            .ok_or_else(|| anyhow!("{what}: expected KEY{sep}VALUE, got {p:?}"))?;
        let k = k.trim();
        if k.is_empty() {
            bail!("{what}: empty name in {p:?}");
        }
        m.insert(k.to_string(), v.trim_start().to_string());
    }
    Ok(m)
}

pub struct ExecArgs {
    pub app: String,
    pub cmd: Vec<String>,
    pub cwd: Option<String>,
    pub env: Vec<String>,
    pub stdin_file: Option<PathBuf>,
    pub timeout: Option<u64>,
    pub network: bool,
    pub reset: bool,
    pub image: Option<String>,
}

/// The `app.exec` tool body.
pub fn exec_body(a: &ExecArgs, stdin: Option<String>) -> Result<Value> {
    if a.cmd.is_empty() {
        bail!("give the command after --: c0mpute app exec <app> -- uname -a");
    }
    let mut args = json!({ "app": a.app, "cmd": a.cmd });
    if let Some(c) = &a.cwd {
        args["cwd"] = json!(c);
    }
    if !a.env.is_empty() {
        args["env"] = json!(parse_pairs(&a.env, '=', "--env")?);
    }
    if let Some(s) = stdin {
        args["stdin"] = json!(s);
    }
    if let Some(t) = a.timeout {
        args["timeout_ms"] = json!(t.saturating_mul(1000));
    }
    if a.network {
        args["network"] = json!(true);
    }
    if a.reset {
        args["reset"] = json!(true);
    }
    if let Some(i) = &a.image {
        args["image"] = json!(i);
    }
    Ok(json!({ "tool": "app.exec", "args": args }))
}

pub struct CallArgs {
    pub app: String,
    pub method: String,
    pub path: String,
    pub data: Option<String>,
    pub headers: Vec<String>,
    pub query: Vec<String>,
    pub timeout: Option<u64>,
}

/// The `app.call` tool body. `--data @file` reads the file; JSON stays JSON.
pub fn call_body(a: &CallArgs) -> Result<Value> {
    let method = a.method.to_ascii_uppercase();
    if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
        bail!("method: GET, POST, PUT, PATCH or DELETE");
    }
    if !a.path.starts_with('/') {
        bail!("path must start with / (no scheme or host): {:?}", a.path);
    }
    let mut args = json!({ "app": a.app, "method": method, "path": a.path });
    if !a.query.is_empty() {
        args["query"] = json!(parse_pairs(&a.query, '=', "--query")?);
    }
    if !a.headers.is_empty() {
        let h: BTreeMap<String, String> = parse_pairs(&a.headers, ':', "-H")?
            .into_iter()
            .map(|(k, v)| (k.to_ascii_lowercase(), v))
            .collect();
        args["headers"] = json!(h);
    }
    if let Some(d) = &a.data {
        let raw = match d.strip_prefix('@') {
            Some(f) => std::fs::read_to_string(f).with_context(|| format!("read {f}"))?,
            None => d.clone(),
        };
        args["body"] = serde_json::from_str::<Value>(&raw)
            .ok()
            .filter(|v| v.is_object() || v.is_array())
            .unwrap_or(Value::String(raw));
    }
    if let Some(t) = a.timeout {
        args["timeout_ms"] = json!(t.saturating_mul(1000));
    }
    Ok(json!({ "tool": "app.call", "args": args }))
}

/// POST the tool call; the parsed JSON answer and the HTTP status.
async fn execute(body: &Value, coinpay_flag: Option<&str>) -> Result<(u16, Value)> {
    let site = base_url(None);
    let token = coinpay_token(coinpay_flag).ok_or_else(|| anyhow!("no CoinPay token: run `c0mpute app login` (or set {TOKEN_ENV}, or pass --coinpay-token)"))?;
    let mut req = client()?
        .post(format!("{site}/v1/tools/execute"))
        .timeout(Duration::from_secs(700))
        .header("x-coinpay-authorization", format!("Bearer {token}"))
        .json(body);
    if let Some(k) = api_key() {
        req = req.bearer_auth(k);
    }
    let res = req
        .send()
        .await
        .with_context(|| format!("POST {site}/v1/tools/execute"))?;
    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    let v: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "ok": false, "code": "http", "error": text.chars().take(300).collect::<String>() }));
    Ok((status, v))
}

/// An `ok: false` (or `{error: {...}}`) answer as one line; exit 1.
fn fail(status: u16, v: &Value) -> ! {
    let (code, msg) = match v.get("error") {
        Some(Value::Object(e)) => (
            e.get("code")
                .and_then(Value::as_str)
                .unwrap_or("error")
                .to_string(),
            e.get("message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        ),
        Some(Value::String(s)) => (
            v.get("code")
                .and_then(Value::as_str)
                .unwrap_or("error")
                .to_string(),
            s.clone(),
        ),
        _ => ("error".into(), format!("HTTP {status}")),
    };
    eprintln!("{code}: {msg}");
    if status == 401 {
        eprintln!("hint: run `c0mpute app login` to get a fresh CoinPay token");
    }
    std::process::exit(1);
}

pub async fn exec(a: ExecArgs, json_out: bool, coinpay_flag: Option<&str>) -> Result<()> {
    let stdin = match &a.stdin_file {
        Some(p) => {
            Some(std::fs::read_to_string(p).with_context(|| format!("read {}", p.display()))?)
        }
        None => None,
    };
    let body = exec_body(&a, stdin)?;
    let (status, v) = execute(&body, coinpay_flag).await?;
    if json_out {
        println!("{}", serde_json::to_string_pretty(&v)?);
    }
    if v.get("ok") != Some(&Value::Bool(true)) {
        if json_out {
            std::process::exit(1);
        }
        fail(status, &v);
    }
    let r = &v["result"];
    if !json_out {
        print!("{}", r["stdout"].as_str().unwrap_or(""));
        eprint!("{}", r["stderr"].as_str().unwrap_or(""));
        if r["stdout_truncated"] == true || r["stderr_truncated"] == true {
            eprintln!("(output truncated)");
        }
        let _ = std::io::stdout().flush();
    }
    let code = r["exit_code"].as_i64().unwrap_or(1);
    std::process::exit(code.clamp(0, 255) as i32);
}

pub async fn call(a: CallArgs, json_out: bool, coinpay_flag: Option<&str>) -> Result<()> {
    let body = call_body(&a)?;
    let (status, v) = execute(&body, coinpay_flag).await?;
    if json_out {
        println!("{}", serde_json::to_string_pretty(&v)?);
    }
    if v.get("ok") != Some(&Value::Bool(true)) {
        if json_out {
            std::process::exit(1);
        }
        fail(status, &v);
    }
    let r = &v["result"];
    let app_status = r["status"].as_u64().unwrap_or(0);
    if !json_out {
        eprintln!("HTTP {app_status}");
        match &r["body"] {
            Value::String(s) => println!("{s}"),
            Value::Null => {}
            other => println!("{}", serde_json::to_string_pretty(other)?),
        }
    }
    if app_status >= 400 {
        std::process::exit(1);
    }
    Ok(())
}

/// `c0mpute app login`: sign in with CoinPay through c0mpute.com and keep
/// the access token here (0600).
pub async fn login() -> Result<()> {
    let site = base_url(None);
    let http = client()?;
    let res = http
        .post(format!("{site}/api/v1/app-tools/login"))
        .timeout(Duration::from_secs(30))
        .send()
        .await?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(crate::ai_chat::api_error(status, &text));
    }
    let v: Value = serde_json::from_str(&text).context("login answer")?;
    let id = v["login_id"]
        .as_str()
        .ok_or_else(|| anyhow!("login answer has no login_id"))?
        .to_string();
    let secret = v["poll_secret"]
        .as_str()
        .ok_or_else(|| anyhow!("login answer has no poll_secret"))?
        .to_string();
    let url = v["url"].as_str().unwrap_or("").to_string();
    let interval = v["interval"].as_u64().unwrap_or(3).clamp(1, 30);
    let expires = v["expires_in"].as_u64().unwrap_or(600).clamp(30, 3600);
    eprintln!("Open this and sign in with CoinPay:\n\n  {url}\n");
    eprintln!("Waiting (up to {} min)...", expires.div_ceil(60));
    let deadline = std::time::Instant::now() + Duration::from_secs(expires);
    while std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_secs(interval)).await;
        let res = match http
            .get(format!("{site}/api/v1/app-tools/login/{id}"))
            .header("x-poll-secret", &secret)
            .timeout(Duration::from_secs(30))
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => continue,
        };
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        match status.as_u16() {
            202 => continue,
            200 => {
                let v: Value = serde_json::from_str(&text).context("token answer")?;
                let tok = v["access_token"]
                    .as_str()
                    .ok_or_else(|| anyhow!("no access_token in the answer"))?;
                let exp = now_s() + v["expires_in"].as_u64().unwrap_or(3600);
                let p = token_path().ok_or_else(|| anyhow!("no config dir"))?;
                save_private(
                    &p,
                    &serde_json::to_string(&json!({ "access_token": tok, "expires_at": exp }))?,
                )?;
                eprintln!(
                    "Signed in. CoinPay token saved to {} (expires in {} min).",
                    p.display(),
                    (exp - now_s()) / 60
                );
                return Ok(());
            }
            s if s >= 500 => continue,
            _ => return Err(crate::ai_chat::api_error(status, &text)),
        }
    }
    bail!("timed out waiting for the CoinPay sign-in")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_token_expiry() {
        assert_eq!(
            parse_cached(r#"{"access_token":"abc","expires_at":2000}"#, 1000).as_deref(),
            Some("abc")
        );
        assert!(parse_cached(r#"{"access_token":"abc","expires_at":1030}"#, 1000).is_none());
        assert_eq!(
            parse_cached(r#"{"access_token":"abc"}"#, 1000).as_deref(),
            Some("abc")
        );
        assert!(parse_cached(r#"{"access_token":""}"#, 1000).is_none());
        assert!(parse_cached("nope", 1000).is_none());
    }

    #[test]
    fn exec_body_shape() {
        let a = ExecArgs {
            app: "api".into(),
            cmd: vec!["ls".into(), "-la".into()],
            cwd: Some("src".into()),
            env: vec!["NODE_ENV=test".into()],
            stdin_file: None,
            timeout: Some(30),
            network: true,
            reset: false,
            image: Some("node".into()),
        };
        let b = exec_body(&a, Some("in".into())).unwrap();
        assert_eq!(b["tool"], "app.exec");
        assert_eq!(b["args"]["cmd"], json!(["ls", "-la"]));
        assert_eq!(b["args"]["cwd"], "src");
        assert_eq!(b["args"]["env"]["NODE_ENV"], "test");
        assert_eq!(b["args"]["stdin"], "in");
        assert_eq!(b["args"]["timeout_ms"], 30000);
        assert_eq!(b["args"]["network"], true);
        assert!(b["args"].get("reset").is_none());
        assert_eq!(b["args"]["image"], "node");
        let empty = ExecArgs { cmd: vec![], ..a };
        assert!(exec_body(&empty, None).is_err());
    }

    #[test]
    fn call_body_shape() {
        let a = CallArgs {
            app: "api".into(),
            method: "post".into(),
            path: "/v1/items".into(),
            data: Some(r#"{"a":1}"#.into()),
            headers: vec![
                "Content-Type: application/json".into(),
                "X-App-Tenant: t1".into(),
            ],
            query: vec!["limit=5".into()],
            timeout: Some(10),
        };
        let b = call_body(&a).unwrap();
        assert_eq!(b["tool"], "app.call");
        assert_eq!(b["args"]["method"], "POST");
        assert_eq!(b["args"]["body"], json!({"a": 1}));
        assert_eq!(b["args"]["headers"]["content-type"], "application/json");
        assert_eq!(b["args"]["headers"]["x-app-tenant"], "t1");
        assert_eq!(b["args"]["query"]["limit"], "5");
        assert_eq!(b["args"]["timeout_ms"], 10000);
        let text = CallArgs {
            data: Some("hello".into()),
            ..a
        };
        assert_eq!(call_body(&text).unwrap()["args"]["body"], "hello");
        let bad = CallArgs {
            path: "http://x/".into(),
            ..text
        };
        assert!(call_body(&bad).is_err());
        let bad = CallArgs {
            method: "TRACE".into(),
            path: "/".into(),
            ..bad
        };
        assert!(call_body(&bad).is_err());
    }
}
