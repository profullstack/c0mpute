//! `c0mpute exec -- <cmd...>`: run one shell command on the c0mpute network
//! (DIP 0040), paid per execution from your balance. The words after `--`
//! are joined with spaces and run remotely by `sh -c`, so quote for that
//! shell: `c0mpute exec -- 'echo $HOME; uname -sm'`.

use std::io::Write;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use c0mpute_core::exec::{
    self, DEFAULT_MAX_USD, MAX_MAX_USD, PRICE_PER_EXEC_USD, PRICE_PER_SECOND_USD,
};
use clap::Args;
use serde_json::{Value, json};

use crate::ai_chat::{api_error, base_url, client, require_key};

/// `c0mpute exec`.
#[derive(Args, Debug, Clone)]
pub struct ExecArgs {
    /// Image: alpine, python, node or debian (digest-pinned on the host).
    #[arg(long, default_value = "alpine")]
    pub image: String,
    /// Most you will pay for this call, USD (at most 5). The timeout is cut so
    /// the cap is never passed.
    #[arg(long, default_value_t = DEFAULT_MAX_USD)]
    pub max_usd: f64,
    /// Seconds before the command is killed (1-600).
    #[arg(long, default_value_t = 60)]
    pub timeout: u64,
    /// Give the command outbound internet (no private ranges).
    #[arg(long)]
    pub network: bool,
    /// Send this file as the command's stdin (`-` reads this stdin).
    #[arg(long, value_name = "FILE")]
    pub stdin_file: Option<String>,
    /// Environment variable, KEY=VALUE (repeatable).
    #[arg(short = 'e', long = "env", value_name = "KEY=VALUE")]
    pub env: Vec<String>,
    /// Print the response JSON instead of the output.
    #[arg(long)]
    pub json: bool,
    /// Print the request, the price and the cap; send nothing.
    #[arg(long)]
    pub dry_run: bool,
    /// c0mpute site URL (default https://c0mpute.com, or $C0MPUTE_URL).
    #[arg(long)]
    pub url: Option<String>,
    /// The command (joined with spaces, run by `sh -c` on the host).
    #[arg(
        required = true,
        trailing_var_arg = true,
        allow_hyphen_values = true,
        value_name = "CMD"
    )]
    pub cmd: Vec<String>,
}

/// The `POST /api/v1/exec` body.
pub fn request_body(a: &ExecArgs, stdin: &str) -> Result<Value> {
    let mut env = serde_json::Map::new();
    for kv in &a.env {
        let (k, v) = kv
            .split_once('=')
            .with_context(|| format!("--env {kv:?}: want KEY=VALUE"))?;
        if !exec::valid_env_key(k) {
            bail!("--env {k:?}: names are letters, digits and _, not starting with a digit");
        }
        env.insert(k.to_string(), json!(v));
    }
    if exec::resolve_image(&a.image).is_none() {
        bail!("--image {:?}: one of alpine, python, node, debian, git", a.image);
    }
    if !(a.max_usd > 0.0 && a.max_usd <= MAX_MAX_USD) {
        bail!("--max-usd must be more than 0 and at most {MAX_MAX_USD}");
    }
    if !(exec::MIN_TIMEOUT_SECS..=exec::MAX_TIMEOUT_SECS).contains(&a.timeout) {
        bail!("--timeout must be 1-600 seconds");
    }
    let cmd = a.cmd.join(" ");
    if cmd.len() > exec::MAX_CMD_BYTES {
        bail!("the command is over 64 KiB");
    }
    if stdin.len() > exec::MAX_STDIN_BYTES {
        bail!("stdin is over 1 MiB");
    }
    Ok(json!({
        "cmd": cmd,
        "image": exec::resolve_image(&a.image).map(|(short, _)| short).unwrap_or("alpine"),
        "stdin": stdin,
        "env": env,
        "timeout_secs": a.timeout,
        "max_usd": a.max_usd,
        "network": a.network,
        "wait": true,
    }))
}

fn read_stdin_file(path: Option<&str>) -> Result<String> {
    match path {
        None => Ok(String::new()),
        Some("-") => {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut s).context("read stdin")?;
            Ok(s)
        }
        Some(p) => std::fs::read_to_string(p).with_context(|| format!("read {p}")),
    }
}

fn done(status: &str) -> bool {
    !matches!(status, "queued" | "running" | "")
}

pub async fn run(a: ExecArgs) -> Result<()> {
    let stdin = read_stdin_file(a.stdin_file.as_deref())?;
    let body = request_body(&a, &stdin)?;
    if a.dry_run {
        let t = exec::effective_timeout(a.timeout, a.max_usd);
        println!("POST {}/api/v1/exec", base_url(a.url.as_deref()));
        println!("{}", serde_json::to_string_pretty(&body)?);
        println!(
            "price: ${PRICE_PER_EXEC_USD} per execution + ${PRICE_PER_SECOND_USD} per second of wall time (rounded up, at least 1 s)"
        );
        println!(
            "cap: ${} (--max-usd); the command gets at most {t} s, so it costs at most ${:.4}",
            a.max_usd,
            PRICE_PER_EXEC_USD + PRICE_PER_SECOND_USD * t.max(1) as f64
        );
        if t == 0 {
            println!("the cap does not cover one second: raise --max-usd");
        }
        return Ok(());
    }
    let url = base_url(a.url.as_deref());
    let key = require_key()?;
    let http = client()?;
    let res = http
        .post(format!("{url}/api/v1/exec"))
        .bearer_auth(&key)
        .json(&body)
        .timeout(Duration::from_secs(120))
        .send()
        .await
        .context("reach c0mpute.com")?;
    let mut v = answer(res).await?;
    let id = v["id"].as_str().unwrap_or("").to_string();
    let give_up = Instant::now() + Duration::from_secs(a.timeout + 300);
    while !done(v["status"].as_str().unwrap_or("")) {
        if id.is_empty() || Instant::now() > give_up {
            bail!(
                "exec {id}: no result yet (status {}); check later: GET {url}/api/v1/exec/{id}",
                v["status"].as_str().unwrap_or("?")
            );
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        let res = http
            .get(format!("{url}/api/v1/exec/{id}"))
            .bearer_auth(&key)
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .context("reach c0mpute.com")?;
        v = answer(res).await?;
    }
    if a.json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        print_output(&v)?;
    }
    std::process::exit(exit_code(&v));
}

/// The exec view out of an answer (top level, or under `exec`), or the API error.
async fn answer(res: reqwest::Response) -> Result<Value> {
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    if status.as_u16() == 402 {
        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let top = v["error"]["top_up_url"]
            .as_str()
            .or(v["top_up_url"].as_str())
            .unwrap_or("https://c0mpute.com/checkout");
        bail!(
            "{}\ntop up your balance: {top}",
            v["error"]["message"]
                .as_str()
                .or(v["error"]["code"].as_str())
                .unwrap_or("not enough balance")
        );
    }
    if !status.is_success() {
        return Err(api_error(status, &text));
    }
    let v: Value = serde_json::from_str(&text).context("read c0mpute.com's answer")?;
    Ok(if v["exec"].is_object() {
        v["exec"].clone()
    } else {
        v
    })
}

fn print_output(v: &Value) -> Result<()> {
    let mut out = std::io::stdout().lock();
    out.write_all(v["stdout"].as_str().unwrap_or("").as_bytes())?;
    out.flush()?;
    let mut err = std::io::stderr().lock();
    err.write_all(v["stderr"].as_str().unwrap_or("").as_bytes())?;
    let id = v["id"].as_str().unwrap_or("?");
    if v["stdout_truncated"] == true {
        writeln!(err, "c0mpute exec {id}: stdout cut at 1 MiB")?;
    }
    if v["stderr_truncated"] == true {
        writeln!(err, "c0mpute exec {id}: stderr cut at 256 KiB")?;
    }
    if v["timed_out"] == true {
        writeln!(err, "c0mpute exec {id}: timed out")?;
    }
    if v["oom_killed"] == true {
        writeln!(err, "c0mpute exec {id}: out of memory (512 MiB)")?;
    }
    let status = v["status"].as_str().unwrap_or("");
    if status != "done" {
        let why = v["error"]["message"]
            .as_str()
            .or(v["error"]["code"].as_str())
            .or(v["error"].as_str())
            .unwrap_or("");
        writeln!(
            err,
            "c0mpute exec {id}: {status}{}",
            if why.is_empty() {
                String::new()
            } else {
                format!(": {why}")
            }
        )?;
        if status == "unpaid" {
            writeln!(
                err,
                "top up your balance: {}",
                v["top_up_url"]
                    .as_str()
                    .unwrap_or("https://c0mpute.com/checkout")
            )?;
        }
    }
    Ok(())
}

/// The command's exit code when it ran; 1 when it did not.
pub fn exit_code(v: &Value) -> i32 {
    if v["status"] != "done" {
        return 1;
    }
    v["exit_code"]
        .as_i64()
        .map(|c| c.clamp(0, 255) as i32)
        .unwrap_or(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct T {
        #[command(flatten)]
        a: ExecArgs,
    }

    fn parse(args: &[&str]) -> ExecArgs {
        T::try_parse_from(std::iter::once("exec").chain(args.iter().copied()))
            .unwrap()
            .a
    }

    #[test]
    fn argv_words_join_for_sh_c() {
        let a = parse(&["--image", "python", "--", "python3", "-c", "'print(1)'"]);
        let b = request_body(&a, "").unwrap();
        assert_eq!(b["cmd"], "python3 -c 'print(1)'");
        assert_eq!(b["image"], "python");
        assert_eq!(b["wait"], true);
        assert_eq!(b["max_usd"], 0.01);
        assert_eq!(b["timeout_secs"], 60);
        let a = parse(&["--json", "uname", "-sm"]);
        assert!(a.json);
        assert_eq!(a.cmd, vec!["uname", "-sm"]);
        let a = parse(&["ls", "--json"]);
        assert!(!a.json, "flags after the command belong to it");
        assert_eq!(a.cmd, vec!["ls", "--json"]);
    }

    #[test]
    fn refuses_bad_input() {
        assert!(request_body(&parse(&["--image", "ubuntu", "id"]), "").is_err());
        assert!(request_body(&parse(&["--max-usd", "6", "id"]), "").is_err());
        assert!(request_body(&parse(&["--timeout", "0", "id"]), "").is_err());
        assert!(request_body(&parse(&["-e", "1X=y", "id"]), "").is_err());
        let b = request_body(&parse(&["-e", "A=b=c", "--network", "id"]), "in").unwrap();
        assert_eq!(b["env"]["A"], "b=c");
        assert_eq!(b["network"], true);
        assert_eq!(b["stdin"], "in");
    }

    #[test]
    fn exit_codes() {
        assert_eq!(exit_code(&json!({"status": "done", "exit_code": 3})), 3);
        assert_eq!(
            exit_code(&json!({"status": "done", "exit_code": 137, "timed_out": true})),
            137
        );
        assert_eq!(
            exit_code(&json!({"status": "failed", "error": {"code": "no_host"}})),
            1
        );
        assert_eq!(exit_code(&json!({"status": "unpaid"})), 1);
        assert!(
            done("done") && done("failed") && done("unpaid") && !done("queued") && !done("running")
        );
    }
}
