//! `c0mpute rent shell|desktop|list|show|extend|stop`: rent a Linux shell
//! (SSH) or a browser desktop by the day from c0mpute.com (DIP 0038). Paid
//! from your c0mpute balance (CoinPay sign-in: `c0mpute login`).

use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use serde_json::{Value, json};

use crate::ai_chat::{api_error, base_url, client, require_key};

#[derive(Parser, Debug)]
#[command(name = "c0mpute rent", about = "Rent a Linux shell (SSH) or a browser desktop by the day, paid from your c0mpute balance")]
struct RentCli {
    /// c0mpute site URL (default https://c0mpute.com, or $C0MPUTE_URL).
    #[arg(long, global = true)]
    url: Option<String>,
    /// Print JSON.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    cmd: Sub,
}

#[derive(Subcommand, Debug)]
enum Sub {
    /// Rent a shell: SSH in with your public key ($5/day).
    Shell {
        /// Days (1-30); charged when the box is up.
        #[arg(long, default_value_t = 1)]
        days: u32,
        /// Public key file (default ~/.ssh/id_ed25519.pub, then id_ecdsa.pub, id_rsa.pub).
        #[arg(long)]
        ssh_key: Option<String>,
        /// Return at once instead of waiting for the box.
        #[arg(long)]
        no_wait: bool,
    },
    /// Rent a desktop: a Linux desktop in your browser ($5/day).
    Desktop {
        #[arg(long, default_value_t = 1)]
        days: u32,
        #[arg(long)]
        no_wait: bool,
    },
    /// Your rentals.
    #[command(alias = "ls")]
    List,
    /// One rental with its connection details.
    Show { id: String },
    /// Add days to a running rental ($5/day, charged now).
    Extend {
        id: String,
        #[arg(long, default_value_t = 1)]
        days: u32,
    },
    /// End a rental now (unused days are not refunded).
    Stop { id: String },
    /// Reach a rented desktop over the c0mpute network: forward a local port,
    /// then point any VNC client at it (end to end, no gateway in the path).
    Connect {
        id: String,
        #[arg(long, default_value = "127.0.0.1:5901")]
        listen: std::net::SocketAddr,
    },
}

pub async fn run(args: &[String]) -> Result<()> {
    let cli = RentCli::try_parse_from(std::iter::once("c0mpute rent".to_string()).chain(args.iter().cloned())).unwrap_or_else(|e| e.exit());
    let url = base_url(cli.url.as_deref());
    let key = require_key()?;
    match cli.cmd {
        Sub::Shell { days, ssh_key, no_wait } => {
            let key_text = read_ssh_key(ssh_key.as_deref())?;
            let r = call(&url, &key, reqwest::Method::POST, "/api/v1/rentals", Some(json!({"kind": "shell", "days": days, "ssh_key": key_text}))).await?;
            finish(&url, &key, r, no_wait, cli.json).await
        }
        Sub::Desktop { days, no_wait } => {
            let r = call(&url, &key, reqwest::Method::POST, "/api/v1/rentals", Some(json!({"kind": "desktop", "days": days}))).await?;
            finish(&url, &key, r, no_wait, cli.json).await
        }
        Sub::List => {
            let v = call(&url, &key, reqwest::Method::GET, "/api/v1/rentals", None).await?;
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&v)?);
                return Ok(());
            }
            let rows = v["data"].as_array().cloned().unwrap_or_default();
            if rows.is_empty() {
                println!("no rentals (`c0mpute rent shell` or `c0mpute rent desktop`)");
            }
            for r in rows {
                println!("{}", summary(&r));
            }
            Ok(())
        }
        Sub::Show { id } => {
            let v = call(&url, &key, reqwest::Method::GET, &format!("/api/v1/rentals/{}", enc(&id)), None).await?;
            print_rental(&v["rental"], cli.json)
        }
        Sub::Extend { id, days } => {
            let v = call(&url, &key, reqwest::Method::POST, &format!("/api/v1/rentals/{}/extend", enc(&id)), Some(json!({"days": days}))).await?;
            print_rental(&v["rental"], cli.json)
        }
        Sub::Stop { id } => {
            let v = call(&url, &key, reqwest::Method::POST, &format!("/api/v1/rentals/{}/stop", enc(&id)), None).await?;
            print_rental(&v["rental"], cli.json)
        }
        Sub::Connect { id, listen } => {
            let v = call(&url, &key, reqwest::Method::GET, &format!("/api/v1/rentals/{}", enc(&id)), None).await?;
            let r = &v["rental"];
            let d = &r["desktop"];
            let (Some(host), Some(token)) = (d["host"].as_str(), d["token"].as_str()) else {
                bail!("{id} is not a running desktop ({})", r["status"].as_str().unwrap_or("?"));
            };
            let rid = r["id"].as_str().unwrap_or(&id).to_string();
            let sup = c0mpute_core::Supervisor::boot_buyer(c0mpute_core::Config::default()).await?;
            // Let the swarm find peers before the dial.
            tokio::time::sleep(Duration::from_secs(5)).await;
            eprintln!("reaching {rid} on host {host} over the c0mpute network ...");
            drop(c0mpute_core::desktop::open_session(&sup.libp2p, host, &rid, token, Duration::from_secs(60)).await?);
            println!("connect a VNC client to vnc://{listen}  (password {}); Ctrl-C to stop", r["password"].as_str().unwrap_or("?"));
            c0mpute_core::desktop::forward(sup.libp2p.clone(), host.to_string(), rid, token.to_string(), listen).await
        }
    }
}

fn enc(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect()
}

fn read_ssh_key(path: Option<&str>) -> Result<String> {
    let home = std::path::PathBuf::from(std::env::var_os("HOME").context("no home directory ($HOME)")?);
    let candidates: Vec<std::path::PathBuf> = match path {
        Some(p) => vec![p.into()],
        None => ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"].iter().map(|f| home.join(".ssh").join(f)).collect(),
    };
    for p in &candidates {
        if let Ok(s) = std::fs::read_to_string(p) {
            let line = s.lines().find(|l| l.starts_with("ssh-") || l.starts_with("ecdsa-") || l.starts_with("sk-")).unwrap_or("").trim().to_string();
            if c0mpute_core::rent::valid_ssh_key(&line) {
                return Ok(line);
            }
            bail!("{} is not an OpenSSH public key", p.display());
        }
    }
    bail!("no SSH public key found; make one with `ssh-keygen -t ed25519` or pass --ssh-key <file.pub>")
}

async fn call(url: &str, key: &str, method: reqwest::Method, path: &str, body: Option<Value>) -> Result<Value> {
    let mut req = client()?.request(method, format!("{url}{path}")).bearer_auth(key).timeout(Duration::from_secs(60));
    if let Some(b) = body {
        req = req.json(&b);
    }
    let res = req.send().await.context("reach c0mpute.com")?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    if status.as_u16() == 402 {
        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let top = v["error"]["top_up_url"].as_str().or(v["top_up_url"].as_str()).unwrap_or("https://c0mpute.com/checkout");
        bail!("{}\ntop up your balance: {top}", v["error"]["message"].as_str().unwrap_or("not enough balance"));
    }
    if !status.is_success() {
        return Err(api_error(status, &text));
    }
    serde_json::from_str(&text).context("read c0mpute.com's answer")
}

async fn finish(url: &str, key: &str, created: Value, no_wait: bool, json_out: bool) -> Result<()> {
    let mut r = created["rental"].clone();
    let id = r["id"].as_str().unwrap_or("").to_string();
    if !no_wait {
        eprintln!("rental {id}: waiting for a host to start it (a minute or two)...");
        for _ in 0..60 {
            let st = r["status"].as_str().unwrap_or("");
            if st != "pending" && st != "starting" {
                break;
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
            r = call(url, key, reqwest::Method::GET, &format!("/api/v1/rentals/{}", enc(&id)), None).await?["rental"].clone();
        }
    }
    print_rental(&r, json_out)
}

fn summary(r: &Value) -> String {
    format!(
        "{}  {:<7} {:<8} {}  until {}",
        r["id"].as_str().unwrap_or("?"),
        r["kind"].as_str().unwrap_or("?"),
        r["status"].as_str().unwrap_or("?"),
        r["connect"].as_str().unwrap_or("-"),
        r["expires_at"].as_str().unwrap_or("-")
    )
}

fn print_rental(r: &Value, json_out: bool) -> Result<()> {
    if json_out {
        println!("{}", serde_json::to_string_pretty(r)?);
        return Ok(());
    }
    println!("{}", summary(r));
    if let Some(p) = r["password"].as_str() {
        println!("  VNC password: {p}");
    }
    if let Some(link) = r["desktop"]["link"].as_str() {
        println!("  open on any device (phone too): {link}");
        println!("  or any VNC client, end to end: c0mpute rent connect {}", r["id"].as_str().unwrap_or("<id>"));
        println!("  anyone with the link can use the desktop until it ends; keep it private");
    }
    if let Some(e) = r["error"].as_str() {
        println!("  {e}");
    }
    if r["status"] == "failed" {
        bail!("the rental did not start (you were not charged)");
    }
    Ok(())
}
