//! `c0mpute rent shell|desktop|w3bs|mac|browser|list|show|extend|stop|connect|cdp|ssh|ssh-proxy`:
//! rent a Linux shell (SSH), a browser desktop or a W3BS OS box by the day (DIP 0038), a
//! macOS VM on a dedicated Mac by the day for development (DIP 0044), or a
//! remote browser by the minute (DIP 0041), `c0mpute rent marketer ...`:
//! an AI marketer billed at 2x cost (DIP 0039), and `c0mpute rent builder ...`:
//! an AI developer that builds and ships a web app at 2x cost (DIP 0042). Paid
//! from your c0mpute balance (CoinPay sign-in: `c0mpute login`).

use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use serde_json::{Value, json};

use crate::ai_chat::{api_error, base_url, client, require_key};

#[derive(Parser, Debug)]
#[command(name = "c0mpute rent", about = "Rent a Linux shell (SSH), a desktop or a W3BS OS box by the day, a remote browser by the minute, an AI marketer or an AI builder, paid from your c0mpute balance")]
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
enum HostCmd {
    /// Offer rentals of this kind here. `mac`: an Apple-silicon Mac hosting
    /// rent-a-mac (DIP 0044); the Mac then runs nothing else (Apple SLA 3A(iii)).
    Enable { kind: String },
    /// Stop offering rentals here (running rentals end at the next worker start).
    Disable,
    /// What this machine offers and, for a Mac, whether it is ready to lease.
    Status,
}

#[derive(Subcommand, Debug)]
enum Sub {
    /// Host rentals on this machine: `c0mpute rent host enable mac` turns an
    /// Apple-silicon Mac into a rent-a-mac host (you earn the day price minus
    /// the house fee). Steps: https://c0mpute.com/rent/mac#host
    Host {
        #[command(subcommand)]
        cmd: HostCmd,
    },
    /// Rent a shell: SSH in with your public key ($5/day).
    Shell {
        /// Days (1-30); charged when the box is up.
        #[arg(long, default_value_t = 1)]
        days: u32,
        /// Public key file (default ~/.ssh/id_ed25519.pub, then id_ecdsa.pub, id_rsa.pub).
        #[arg(long)]
        ssh_key: Option<String>,
        /// Email the login details (user name, password, address, how to connect)
        /// here when the box is up. Left out: your confirmed alert email, if any.
        #[arg(long)]
        email: Option<String>,
        /// Return at once instead of waiting for the box.
        #[arg(long)]
        no_wait: bool,
    },
    /// Rent a desktop: a Linux desktop in your browser. 120 minutes free every
    /// day, then billed by the 5 minutes at the host's hourly rate. With
    /// --desktop it is a VM of your own, where your user has passwordless sudo.
    Desktop {
        /// The desktop environment: xfce, kde or gnome. You get your own VM with
        /// it, logged in as a normal user with passwordless sudo. Left out: the
        /// standard Xfce desktop in a container, with no root.
        #[arg(long, value_parser = ["xfce", "kde", "gnome"])]
        desktop: Option<String>,
        /// The longest it may run, in minutes (default 120). You only pay for the time used.
        #[arg(long)]
        minutes: Option<u32>,
        /// The most you will pay per hour, in USD (default: the standard rate). The
        /// cheapest ready host at or under it takes the order.
        #[arg(long)]
        max_price: Option<f64>,
        /// Older form of --minutes: a cap in days.
        #[arg(long, hide = true)]
        days: Option<u32>,
        /// Email the login details (user name, password, address, how to connect)
        /// here when the box is up. Left out: your confirmed alert email, if any.
        #[arg(long)]
        email: Option<String>,
        #[arg(long)]
        no_wait: bool,
    },
    /// Rent a W3BS OS box: SSH in with your public key to zsh, the w3bs CLI,
    /// node and git; install any package from w3bs.org/packages ($1/day).
    W3bs {
        /// Days (1-30); charged when the box is up.
        #[arg(long, default_value_t = 1)]
        days: u32,
        /// Public key file (default ~/.ssh/id_ed25519.pub, then id_ecdsa.pub, id_rsa.pub).
        #[arg(long)]
        ssh_key: Option<String>,
        /// Email the login details (user name, password, address, how to connect)
        /// here when the box is up. Left out: your confirmed alert email, if any.
        #[arg(long)]
        email: Option<String>,
        /// Return at once instead of waiting for the box.
        #[arg(long)]
        no_wait: bool,
    },
    /// Rent a Mac: a macOS VM on a dedicated Mac for software development,
    /// building and testing, by the day (2x our cost; see c0mpute.com/rent/mac).
    Mac {
        /// Days (1-30, at least one: Apple's license sets a 24-hour minimum).
        #[arg(long, default_value_t = 1)]
        days: u32,
        /// You agree to the macOS Software License Agreement and will use the
        /// Mac only for software development, building and testing (its section 3).
        #[arg(long)]
        accept_apple_sla: bool,
        /// Email the login details (user name, password, address, how to connect)
        /// here when the box is up. Left out: your confirmed alert email, if any.
        #[arg(long)]
        email: Option<String>,
        #[arg(long)]
        no_wait: bool,
    },
    /// Start a remote browser (TronBrowser headless) by the minute: watch and
    /// drive it at c0mpute.com/browse, or from code with `c0mpute rent cdp`.
    Browser {
        /// Most minutes it may run (5-720): your spend cap. Billed in 5-minute
        /// blocks as it runs, from the moment it is up.
        #[arg(long, default_value_t = 30)]
        minutes: u32,
        /// TronBrowser store plugin (slug) for this session only; repeat for more.
        /// Without --plugin/--no-plugin the session uses your saved plugins
        /// (`c0mpute rent plugins`).
        #[arg(long = "plugin", value_name = "SLUG")]
        plugin: Vec<String>,
        /// Leave a built-in plugin (marksyncr, coinpay-wallet) out of this session.
        #[arg(long = "no-plugin", value_name = "SLUG")]
        no_plugin: Vec<String>,
        #[arg(long)]
        no_wait: bool,
    },
    /// Browser plugins your sessions start with: extensions from the
    /// TronBrowser store (tronbrowser.dev/store). MarkSyncr and CoinPay Wallet
    /// are built in and on unless switched off. No flags: list the store and
    /// your choice. --on/--off: save a new choice (replaces the old one).
    Plugins {
        /// Store plugin (slug) to start every session with; repeat for more.
        #[arg(long = "on", value_name = "SLUG")]
        on: Vec<String>,
        /// Built-in plugin to leave out (marksyncr, coinpay-wallet); repeat for more.
        #[arg(long = "off", value_name = "SLUG")]
        off: Vec<String>,
        /// Back to the built-in plugins only.
        #[arg(long, conflicts_with_all = ["on", "off"])]
        reset: bool,
    },
    /// Your rentals.
    #[command(alias = "ls")]
    List,
    /// One rental with its connection details.
    Show { id: String },
    /// Add days to a running rental at its own day price (shell $5/day, W3BS
    /// OS box $1/day, a Mac its listed price), charged now. A desktop is
    /// metered: this raises how long it may run (--minutes) and charges nothing.
    Extend {
        id: String,
        #[arg(long, default_value_t = 1)]
        days: u32,
        /// Desktops: minutes to add to the cap instead of days.
        #[arg(long)]
        minutes: Option<u32>,
    },
    /// End a rental now (unused days are not refunded).
    Stop { id: String },
    /// An AI marketer for your product, billed at 2x cost (`c0mpute rent marketer --help`).
    Marketer {
        #[command(subcommand)]
        cmd: MarketerSub,
    },
    /// An AI developer that builds and ships a web app, billed at 2x cost (`c0mpute rent builder --help`).
    Builder {
        #[command(subcommand)]
        cmd: BuilderSub,
    },
    /// Reach a rented desktop over the c0mpute network: forward a local port,
    /// then point any VNC client at it (end to end, no gateway in the path).
    Connect {
        id: String,
        #[arg(long, default_value = "127.0.0.1:5901")]
        listen: std::net::SocketAddr,
    },
    /// SSH into a rented shell or W3BS OS box with your own key. Runs `ssh`
    /// through `c0mpute rent ssh-proxy`, so it works on hosts with no public
    /// address (over the c0mpute network); a box with a public address is
    /// reached there directly. Anything after `--` goes to ssh.
    Ssh {
        id: String,
        /// Private key file for ssh (-i).
        #[arg(short = 'i', long)]
        identity: Option<String>,
        /// Use the box's public address only (no c0mpute network).
        #[arg(long)]
        public: bool,
        /// Extra ssh arguments (after --), e.g. -- -L 8080:localhost:80
        #[arg(last = true)]
        ssh_args: Vec<String>,
    },
    /// For ssh's ProxyCommand: carry stdin/stdout to a rented shell's sshd over
    /// the c0mpute network. `ssh -o ProxyCommand='c0mpute rent ssh-proxy <id>' <your user>@<id>`.
    /// Bytes only: ssh logs in end to end with your own key.
    #[command(name = "ssh-proxy")]
    SshProxy {
        id: String,
        /// Go through this gateway's WebSocket bridge only (default: straight to
        /// the host, then https://gateway.c0mpute.com if that fails).
        #[arg(long)]
        gateway: Option<String>,
        /// Straight to the host only, no gateway fallback (end to end over libp2p).
        #[arg(long, conflicts_with = "gateway")]
        direct: bool,
    },
    /// Drive a running browser session, one command per argument:
    /// `c0mpute rent drive <id> "goto example.com" "snapshot -i"`, then act on
    /// the refs it lists: `c0mpute rent drive <id> "click @e3"`. Stops at the
    /// first that fails. All commands: https://c0mpute.com/browser.md
    Drive {
        id: String,
        #[arg(required = true, value_name = "COMMAND")]
        commands: Vec<String>,
    },
    /// Serve a running browser session as a local Chrome DevTools endpoint:
    /// point Puppeteer (browserURL), Playwright (connectOverCDP) or any CDP
    /// client at http://<listen>. End to end over the c0mpute network.
    Cdp {
        id: String,
        #[arg(long, default_value = "127.0.0.1:9222")]
        listen: std::net::SocketAddr,
        /// Watch only: the host refuses anything but the screencast.
        #[arg(long)]
        view: bool,
    },
}

#[derive(Subcommand, Debug)]
enum BuilderSub {
    /// Start a builder: it plans the app, writes it, checks it in a sandbox,
    /// deploys it to c0mpute hosting and reports each step. Billed at 2x each
    /// run's measured cost, never past --cap.
    Start {
        /// What to build: who it is for, what it does, the pages (20-4000 characters).
        description: String,
        /// The app's name.
        #[arg(long)]
        name: Option<String>,
        /// Total spend cap in USD (0.5-500).
        #[arg(long, default_value_t = 5.0)]
        cap: f64,
    },
    /// Your builders.
    #[command(alias = "ls")]
    List,
    /// One builder: steps, checks, live URL and each run's cost lines.
    Show { id: String },
    /// Make a change (a new metered run). Without a change, retries a build that did not finish.
    Run { id: String, instruction: Option<String> },
    /// Write the app's source to a directory; --push also commits it and pushes
    /// it to your own c0mpute git repo (`c0mpute git init`, signed by your key).
    Pull {
        id: String,
        /// Target directory (default ./<site>).
        dir: Option<String>,
        #[arg(long)]
        push: bool,
        /// Repo name for --push (default: the builder's site name).
        #[arg(long)]
        repo: Option<String>,
    },
    /// Pause (a run in progress finishes).
    Pause { id: String },
    /// Resume.
    Resume { id: String },
    /// Set the total spend cap in USD.
    Cap { id: String, usd: f64 },
    /// Stop for good (the source stays downloadable, the site stays up).
    Stop { id: String },
}

#[derive(Subcommand, Debug)]
enum MarketerSub {
    /// Start a marketer: it reads the site, posts on a schedule and reports
    /// each run. Billed at 2x each run's measured cost, never past --cap.
    Start {
        /// Product URL(s), public https (up to 3).
        #[arg(required = true, num_args = 1..=3)]
        urls: Vec<String>,
        /// Who to reach and what to push.
        #[arg(long, default_value = "")]
        goals: String,
        /// daily or weekly.
        #[arg(long, default_value = "daily")]
        cadence: String,
        /// Total spend cap in USD (0.5-500).
        #[arg(long, default_value_t = 5.0)]
        cap: f64,
        /// Bluesky handle to post as; the app password comes from $BLUESKY_APP_PASSWORD.
        #[arg(long)]
        bluesky: Option<String>,
        /// Mastodon server to post on (https://mastodon.social); the token comes from $MASTODON_TOKEN.
        #[arg(long)]
        mastodon: Option<String>,
        /// Hand-off cards for: x, linkedin, reddit, hackernews (comma separated).
        #[arg(long, value_delimiter = ',')]
        handoff: Vec<String>,
    },
    /// Your marketers.
    #[command(alias = "ls")]
    List,
    /// One marketer with its run reports.
    Show { id: String },
    /// Run now (at most every 10 minutes).
    Run { id: String },
    /// Pause the schedule.
    Pause { id: String },
    /// Resume the schedule.
    Resume { id: String },
    /// Set the total spend cap in USD.
    Cap { id: String, usd: f64 },
    /// Stop for good; saved sign-ins are deleted.
    Stop { id: String },
}

async fn marketer(url: &str, key: &str, cmd: MarketerSub, json_out: bool) -> Result<()> {
    let ctl = |id: &str, body: Value| (format!("/api/v1/marketers/{}", enc(id)), body);
    let (path, body) = match cmd {
        MarketerSub::Start { urls, goals, cadence, cap, bluesky, mastodon, handoff } => {
            let mut b = json!({"urls": urls, "goals": goals, "cadence": cadence, "cap_usd": cap, "handoff": handoff});
            if let Some(h) = bluesky {
                let pw = std::env::var("BLUESKY_APP_PASSWORD").context("set $BLUESKY_APP_PASSWORD to a Bluesky app password (xxxx-xxxx-xxxx-xxxx)")?;
                b["bluesky"] = json!({"handle": h, "app_password": pw});
            }
            if let Some(i) = mastodon {
                let t = std::env::var("MASTODON_TOKEN").context("set $MASTODON_TOKEN to a Mastodon access token with write:statuses")?;
                b["mastodon"] = json!({"instance": i, "token": t});
            }
            let v = call(url, key, reqwest::Method::POST, "/api/v1/marketers", Some(b)).await?;
            eprintln!("started; the first run begins within a minute. Billed at 2x cost, at most ${cap:.2} in all.");
            return print_marketer(&v["marketer"], json_out);
        }
        MarketerSub::List => {
            let v = call(url, key, reqwest::Method::GET, "/api/v1/marketers", None).await?;
            if json_out {
                println!("{}", serde_json::to_string_pretty(&v)?);
                return Ok(());
            }
            let rows = v["data"].as_array().cloned().unwrap_or_default();
            if rows.is_empty() {
                println!("no marketers (`c0mpute rent marketer start <url>`)");
            }
            for m in rows {
                println!("{}", marketer_line(&m));
            }
            return Ok(());
        }
        MarketerSub::Show { id } => {
            let v = call(url, key, reqwest::Method::GET, &format!("/api/v1/marketers/{}", enc(&id)), None).await?;
            return print_marketer(&v["marketer"], json_out);
        }
        MarketerSub::Run { id } => ctl(&id, json!({"action": "run"})),
        MarketerSub::Pause { id } => ctl(&id, json!({"action": "pause"})),
        MarketerSub::Resume { id } => ctl(&id, json!({"action": "resume"})),
        MarketerSub::Cap { id, usd } => ctl(&id, json!({"action": "cap", "cap_usd": usd})),
        MarketerSub::Stop { id } => ctl(&id, json!({"action": "stop"})),
    };
    let v = call(url, key, reqwest::Method::POST, &path, Some(body)).await?;
    print_marketer(&v["marketer"], json_out)
}

async fn builder(url: &str, key: &str, cmd: BuilderSub, json_out: bool) -> Result<()> {
    let ctl = |id: &str, body: Value| (format!("/api/v1/builders/{}", enc(id)), body);
    let (path, body) = match cmd {
        BuilderSub::Start { description, name, cap } => {
            let mut b = json!({"description": description, "cap_usd": cap});
            if let Some(n) = name {
                b["name"] = json!(n);
            }
            let v = call(url, key, reqwest::Method::POST, "/api/v1/builders", Some(b)).await?;
            print_builder(&v["builder"], json_out)?;
            if !json_out {
                println!("  the build starts within a minute: `c0mpute rent builder show {}`", v["builder"]["id"].as_str().unwrap_or("<id>"));
            }
            return Ok(());
        }
        BuilderSub::List => {
            let v = call(url, key, reqwest::Method::GET, "/api/v1/builders", None).await?;
            if json_out {
                println!("{}", serde_json::to_string_pretty(&v)?);
                return Ok(());
            }
            let rows = v["data"].as_array().cloned().unwrap_or_default();
            if rows.is_empty() {
                println!("no builders (`c0mpute rent builder start \"what to build\"`)");
            }
            for b in rows {
                println!("{}", builder_line(&b));
            }
            return Ok(());
        }
        BuilderSub::Show { id } => {
            let v = call(url, key, reqwest::Method::GET, &format!("/api/v1/builders/{}", enc(&id)), None).await?;
            return print_builder(&v["builder"], json_out);
        }
        BuilderSub::Pull { id, dir, push, repo } => return pull(url, key, &id, dir, push, repo).await,
        BuilderSub::Run { id, instruction } => ctl(&id, json!({"action": "run", "instruction": instruction.unwrap_or_default()})),
        BuilderSub::Pause { id } => ctl(&id, json!({"action": "pause"})),
        BuilderSub::Resume { id } => ctl(&id, json!({"action": "resume"})),
        BuilderSub::Cap { id, usd } => ctl(&id, json!({"action": "cap", "cap_usd": usd})),
        BuilderSub::Stop { id } => ctl(&id, json!({"action": "stop"})),
    };
    let v = call(url, key, reqwest::Method::POST, &path, Some(body)).await?;
    print_builder(&v["builder"], json_out)
}

/// A builder file path, checked again here: relative, no `..`, no hidden segments.
fn safe_rel(p: &str) -> Option<std::path::PathBuf> {
    if p.is_empty() || p.len() > 400 || p.starts_with('/') || p.contains('\\') {
        return None;
    }
    let mut out = std::path::PathBuf::new();
    for seg in p.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.starts_with('.') {
            return None;
        }
        out.push(seg);
    }
    Some(out)
}

async fn pull(url: &str, key: &str, id: &str, dir: Option<String>, push: bool, repo: Option<String>) -> Result<()> {
    let v = call(url, key, reqwest::Method::GET, &format!("/api/v1/builders/{}/files", enc(id)), None).await?;
    let site = v["site"].as_str().unwrap_or("app").to_string();
    let files = v["files"].as_array().cloned().unwrap_or_default();
    if files.is_empty() {
        bail!("{id} has no source yet; `c0mpute rent builder show {id}` for its progress");
    }
    let root = std::path::PathBuf::from(dir.unwrap_or_else(|| format!("./{site}")));
    std::fs::create_dir_all(&root).with_context(|| format!("create {}", root.display()))?;
    let mut n = 0;
    for f in &files {
        let (Some(p), Some(text)) = (f["path"].as_str(), f["text"].as_str()) else { continue };
        let Some(rel) = safe_rel(p) else {
            eprintln!("skipped unsafe path {p:?}");
            continue;
        };
        let dest = root.join(rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&dest, text).with_context(|| format!("write {}", dest.display()))?;
        n += 1;
    }
    println!("wrote {n} files to {}", root.display());
    if !push {
        println!("  test: cd {} && npm test", root.display());
        println!("  repo: c0mpute rent builder pull {id} {} --push", root.display());
        return Ok(());
    }
    let repo = repo.unwrap_or(site);
    let sh = |prog: &str, args: &[&str]| -> Result<()> {
        let st = std::process::Command::new(prog).args(args).current_dir(&root).status().with_context(|| format!("run {prog}"))?;
        if !st.success() {
            bail!("`{prog} {}` failed ({st})", args.join(" "));
        }
        Ok(())
    };
    let exe = std::env::current_exe().context("find the c0mpute binary")?;
    let exe = exe.to_string_lossy().to_string();
    if !root.join(".git").exists() {
        sh("git", &["init", "-q", "-b", "main"])?;
    }
    sh("git", &["add", "-A"])?;
    // Nothing new to commit is fine (a second pull of the same source).
    let msg = format!("c0mpute builder {id}");
    let _ = std::process::Command::new("git").args(["commit", "-q", "-m", msg.as_str()]).current_dir(&root).status();
    let has_origin = std::process::Command::new("git").args(["remote", "get-url", "origin"]).current_dir(&root).output().map(|o| o.status.success()).unwrap_or(false);
    if !has_origin {
        sh(&exe, &["git", "init", repo.as_str()])?;
    }
    sh(&exe, &["git", "push", "origin", "HEAD:main"])?;
    println!("pushed to your c0mpute git repo {repo} (`c0mpute git url {repo}`)");
    Ok(())
}

fn builder_line(b: &Value) -> String {
    let state = if b["running"] == true { "building" } else if b["queued"] == true { "queued" } else { b["status"].as_str().unwrap_or("?") };
    format!(
        "{}  {:<8} {}  spent ${:.4} of ${:.2}  {}",
        b["id"].as_str().unwrap_or("?"),
        state,
        b["name"].as_str().unwrap_or("?"),
        b["spent_usd"].as_f64().unwrap_or(0.0),
        b["cap_usd"].as_f64().unwrap_or(0.0),
        b["url"].as_str().unwrap_or("-")
    )
}

fn print_builder(b: &Value, json_out: bool) -> Result<()> {
    if json_out {
        println!("{}", serde_json::to_string_pretty(b)?);
        return Ok(());
    }
    println!("{}", builder_line(b));
    if let Some(e) = b["error"].as_str() {
        println!("  {e}");
    }
    for r in b["runs"].as_array().cloned().unwrap_or_default() {
        println!();
        for s in r["steps"].as_array().cloned().unwrap_or_default() {
            println!("  {:<7} {}", s["step"].as_str().unwrap_or("?"), s["detail"].as_str().unwrap_or(""));
        }
        for c in r["costs"].as_array().cloned().unwrap_or_default() {
            println!("  cost {:<10} ${:<10.6} {}", c["item"].as_str().unwrap_or("?"), c["cost_usd"].as_f64().unwrap_or(0.0), c["detail"].as_str().unwrap_or(""));
        }
        if let Some(rep) = r["report"].as_str() {
            for l in rep.lines() {
                println!("  {l}");
            }
        }
    }
    Ok(())
}

fn marketer_line(m: &Value) -> String {
    format!(
        "{}  {:<7} {:<7} {}  spent ${:.4} of ${:.2}  next {}",
        m["id"].as_str().unwrap_or("?"),
        m["status"].as_str().unwrap_or("?"),
        m["cadence"].as_str().unwrap_or("?"),
        m["name"].as_str().unwrap_or("?"),
        m["spent_usd"].as_f64().unwrap_or(0.0),
        m["cap_usd"].as_f64().unwrap_or(0.0),
        m["next_run_at"].as_str().unwrap_or("-")
    )
}

fn print_marketer(m: &Value, json_out: bool) -> Result<()> {
    if json_out {
        println!("{}", serde_json::to_string_pretty(m)?);
        return Ok(());
    }
    println!("{}", marketer_line(m));
    if let Some(e) = m["error"].as_str() {
        println!("  {e}");
    }
    for r in m["runs"].as_array().cloned().unwrap_or_default() {
        println!();
        if let Some(rep) = r["report"].as_str() {
            for l in rep.lines() {
                println!("  {l}");
            }
        }
        for p in r["posts"].as_array().cloned().unwrap_or_default() {
            if p["mode"] == "handoff" {
                let done = if p["done"] == true { " (posted)" } else { "" };
                println!("  card {}{done}: {}", p["network"].as_str().unwrap_or("?"), p["link"].as_str().unwrap_or(""));
            }
        }
    }
    Ok(())
}

pub async fn run(args: &[String]) -> Result<()> {
    let cli = RentCli::try_parse_from(std::iter::once("c0mpute rent".to_string()).chain(args.iter().cloned())).unwrap_or_else(|e| e.exit());
    let url = base_url(cli.url.as_deref());
    let key = require_key()?;
    match cli.cmd {
        Sub::Shell { days, ssh_key, email, no_wait } => {
            let key_text = read_ssh_key(ssh_key.as_deref())?;
            let r = call(&url, &key, reqwest::Method::POST, "/api/v1/rentals", Some(with_email(json!({"kind": "shell", "days": days, "ssh_key": key_text}), email))).await?;
            finish(&url, &key, r, no_wait, cli.json).await
        }
        Sub::W3bs { days, ssh_key, email, no_wait } => {
            let key_text = read_ssh_key(ssh_key.as_deref())?;
            let r = call(&url, &key, reqwest::Method::POST, "/api/v1/rentals", Some(with_email(json!({"kind": "w3bs", "days": days, "ssh_key": key_text}), email))).await?;
            finish(&url, &key, r, no_wait, cli.json).await
        }
        Sub::Desktop { desktop, minutes, max_price, days, email, no_wait } => {
            let mut body = json!({"kind": "desktop"});
            if let Some(de) = desktop {
                body["desktop"] = json!(de);
            }
            match (minutes, days) {
                (Some(m), _) => body["minutes"] = json!(m),
                (None, Some(d)) => body["days"] = json!(d),
                (None, None) => body["minutes"] = json!(120),
            }
            if let Some(p) = max_price {
                body["max_usd_per_hour"] = json!(p);
            }
            let r = call(&url, &key, reqwest::Method::POST, "/api/v1/rentals", Some(with_email(body, email))).await?;
            finish(&url, &key, r, no_wait, cli.json).await
        }
        Sub::Mac { days, accept_apple_sla, email, no_wait } => {
            if !accept_apple_sla {
                bail!(
                    "a rented Mac is for software development, building and testing only, and you must agree to Apple's macOS Software License Agreement \
                     (https://www.apple.com/legal/sla/). Run again with --accept-apple-sla to agree."
                );
            }
            let r = call(&url, &key, reqwest::Method::POST, "/api/v1/rentals", Some(with_email(json!({"kind": "mac", "days": days, "accept_apple_sla": true}), email))).await?;
            finish(&url, &key, r, no_wait, cli.json).await
        }
        Sub::Browser { minutes, plugin, no_plugin, no_wait } => {
            let mut body = json!({"kind": "browser", "minutes": minutes});
            if !plugin.is_empty() || !no_plugin.is_empty() {
                body["extensions"] = json!({"on": plugin, "off": no_plugin});
            }
            let r = call(&url, &key, reqwest::Method::POST, "/api/v1/rentals", Some(body)).await?;
            finish(&url, &key, r, no_wait, cli.json).await
        }
        Sub::Plugins { on, off, reset } => {
            let v = if reset || !on.is_empty() || !off.is_empty() {
                call(&url, &key, reqwest::Method::PUT, "/api/v1/rentals/extensions", Some(json!({"on": on, "off": off}))).await?
            } else {
                call(&url, &key, reqwest::Method::GET, "/api/v1/rentals/extensions", None).await?
            };
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&v)?);
                return Ok(());
            }
            let enabled: Vec<&str> = v["mine"]["enabled"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
            if let Some(store) = v["store"].as_array() {
                for x in store {
                    let slug = x["slug"].as_str().unwrap_or("?");
                    let on = if enabled.contains(&slug) { "on " } else { "off" };
                    let built = if x["bundled"].as_bool() == Some(true) { " (built in)" } else { "" };
                    println!("{on}  {slug:<20} {}{built}  {}", x["name"].as_str().unwrap_or(""), x["summary"].as_str().unwrap_or(""));
                }
                if let Some(e) = v["store_error"].as_str() {
                    eprintln!("{e}");
                }
            }
            println!("your sessions start with: {}", if enabled.is_empty() { "no plugins".to_string() } else { enabled.join(", ") });
            Ok(())
        }
        Sub::Drive { id, commands } => {
            let v = call(&url, &key, reqwest::Method::POST, &format!("/api/v1/rentals/{}/browser", enc(&id)), Some(json!({"commands": commands}))).await?;
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&v)?);
            }
            for s in v["steps"].as_array().into_iter().flatten() {
                if s["ok"].as_bool() != Some(true) {
                    bail!("{}", s["error"].as_str().unwrap_or("failed"));
                }
                if !cli.json {
                    println!("{}", s["text"].as_str().unwrap_or(""));
                }
            }
            Ok(())
        }
        Sub::Cdp { id, listen, view } => {
            let v = call(&url, &key, reqwest::Method::GET, &format!("/api/v1/rentals/{}", enc(&id)), None).await?;
            let r = &v["rental"];
            let b = &r["browser"];
            let tok = if view { b["view_token"].as_str() } else { b["token"].as_str() };
            let (Some(host), Some(token)) = (b["host"].as_str(), tok) else {
                bail!("{id} is not a running browser session ({})", r["status"].as_str().unwrap_or("?"));
            };
            let rid = r["id"].as_str().unwrap_or(&id).to_string();
            let sup = c0mpute_core::Supervisor::boot_buyer(c0mpute_core::Config::default()).await?;
            tokio::time::sleep(Duration::from_secs(5)).await;
            eprintln!("reaching {rid} on host {host} over the c0mpute network ...");
            let (probe, access) = c0mpute_core::browse::open_session(&sup.libp2p, host, &rid, token, Duration::from_secs(60)).await?;
            drop(probe);
            println!("CDP endpoint ({}): http://{listen}  (webSocketDebuggerUrl ws://{listen}/devtools/browser/c0mpute)", access.name());
            println!("  puppeteer.connect({{ browserURL: \"http://{listen}\" }})   |   chromium.connectOverCDP(\"http://{listen}\")");
            println!("  billed per minute until it ends ({}); Ctrl-C stops the endpoint, not the browser", r["expires_at"].as_str().unwrap_or("-"));
            c0mpute_core::browse::serve_cdp(sup.libp2p.clone(), host.to_string(), rid, token.to_string(), listen).await
        }
        Sub::List => {
            let v = call(&url, &key, reqwest::Method::GET, "/api/v1/rentals", None).await?;
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&v)?);
                return Ok(());
            }
            let rows = v["data"].as_array().cloned().unwrap_or_default();
            if rows.is_empty() {
                println!("no rentals (`c0mpute rent shell`, `c0mpute rent desktop` or `c0mpute rent w3bs`)");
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
        Sub::Extend { id, days, minutes } => {
            let body = match minutes {
                Some(m) => json!({"minutes": m}),
                None => json!({"days": days}),
            };
            let v = call(&url, &key, reqwest::Method::POST, &format!("/api/v1/rentals/{}/extend", enc(&id)), Some(body)).await?;
            print_rental(&v["rental"], cli.json)
        }
        Sub::Stop { id } => {
            let v = call(&url, &key, reqwest::Method::POST, &format!("/api/v1/rentals/{}/stop", enc(&id)), None).await?;
            print_rental(&v["rental"], cli.json)
        }
        Sub::Marketer { cmd } => marketer(&url, &key, cmd, cli.json).await,
        Sub::Builder { cmd } => builder(&url, &key, cmd, cli.json).await,
        Sub::Host { cmd } => host_cmd(cmd).await,
        Sub::Ssh { id, identity, public, ssh_args } => {
            let v = call(&url, &key, reqwest::Method::GET, &format!("/api/v1/rentals/{}", enc(&id)), None).await?;
            let r = &v["rental"];
            let rid = r["id"].as_str().unwrap_or(&id).to_string();
            if r["status"] != "running" {
                bail!("{rid} is {} (only a running shell takes SSH)", r["status"].as_str().unwrap_or("?"));
            }
            let user = r["user"].as_str().unwrap_or(c0mpute_core::rent::USER).to_string();
            let mut argv: Vec<String> = Vec::new();
            if let Some(i) = identity {
                argv.extend(["-i".into(), i]);
            }
            argv.extend(["-o".into(), "ServerAliveInterval=30".into()]);
            let target = match (&r["ssh"], public) {
                (s, false) if s["host"].is_string() => {
                    // Over the c0mpute network: this same binary as the ProxyCommand.
                    let exe = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_else(|_| "c0mpute".into());
                    let url_arg = cli.url.as_deref().map(|u| format!(" --url {}", sh_quote(u))).unwrap_or_default();
                    argv.extend(["-o".into(), format!("ProxyCommand={}{url_arg} rent ssh-proxy {rid}", sh_quote(&exe))]);
                    // The box's host key is remembered under the rental id.
                    argv.extend(["-o".into(), format!("HostKeyAlias={rid}")]);
                    format!("{user}@{rid}")
                }
                _ => {
                    let addr = r["address"].as_str().context(if public { "this box has no public address: leave out --public" } else { "this box has no SSH way in yet (no public address, and the host does not carry SSH over the c0mpute network)" })?;
                    let (h, p) = addr.rsplit_once(':').context("bad address")?;
                    argv.extend(["-p".into(), p.to_string()]);
                    format!("{user}@{}", h.trim_start_matches('[').trim_end_matches(']'))
                }
            };
            argv.push(target);
            argv.extend(ssh_args);
            let st = std::process::Command::new("ssh").args(&argv).status().context("run ssh (is OpenSSH installed?)")?;
            std::process::exit(st.code().unwrap_or(1));
        }
        Sub::SshProxy { id, gateway, direct } => {
            let v = call(&url, &key, reqwest::Method::GET, &format!("/api/v1/rentals/{}", enc(&id)), None).await?;
            let r = &v["rental"];
            let s = &r["ssh"];
            let (Some(host), Some(token)) = (s["host"].as_str(), s["token"].as_str()) else {
                bail!("{id} has no SSH way over the c0mpute network ({}; an older shell is reached at its public address: c0mpute rent show {id})", r["status"].as_str().unwrap_or("?"));
            };
            let rid = r["id"].as_str().unwrap_or(&id).to_string();
            if gateway.is_none() {
                let direct_try = async {
                    let sup = c0mpute_core::Supervisor::boot_buyer(c0mpute_core::Config::default()).await?;
                    // Let the swarm find peers before the dial.
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    let st = c0mpute_core::shell::open_session(&sup.libp2p, host, &rid, token, Duration::from_secs(if direct { 60 } else { 25 })).await?;
                    anyhow::Ok((sup, st))
                };
                match direct_try.await {
                    Ok((_sup, st)) => return c0mpute_core::shell::proxy_stdio(st).await,
                    Err(e) if direct => return Err(e.context("could not reach the host over the c0mpute network")),
                    Err(e) => eprintln!("c0mpute: straight to the host failed ({e:#}); trying {}", c0mpute_core::shell::DEFAULT_GATEWAY),
                }
            }
            let gw = gateway.as_deref().unwrap_or(c0mpute_core::shell::DEFAULT_GATEWAY);
            let ws = c0mpute_core::shell::open_via_gateway(gw, host, &rid, token).await?;
            c0mpute_core::shell::proxy_stdio_ws(ws).await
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
            match d["user"].as_str() {
                // macOS Screen Sharing: Apple Remote Desktop auth, user + password.
                Some(u) => println!("connect a VNC client (Screen Sharing works) to vnc://{listen}  (user {u}, password {}); Ctrl-C to stop", r["password"].as_str().unwrap_or("?")),
                None => println!("connect a VNC client to vnc://{listen}  (password {}); Ctrl-C to stop", r["password"].as_str().unwrap_or("?")),
            }
            c0mpute_core::desktop::forward(sup.libp2p.clone(), host.to_string(), rid, token.to_string(), listen).await
        }
    }
}

/// Single-quote a word for the shell ssh runs a ProxyCommand with.
fn sh_quote(s: &str) -> String {
    if !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"/._-:".contains(&b)) {
        return s.to_string();
    }
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn enc(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect()
}

/// Adds the address for the login email to an order, when one was given.
fn with_email(mut body: serde_json::Value, email: Option<String>) -> serde_json::Value {
    if let Some(e) = email.map(|e| e.trim().to_string()).filter(|e| !e.is_empty()) {
        body["email"] = json!(e);
    }
    body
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
    if let Some(p) = r["password"].as_str()
        && r["kind"] != "mac"
    {
        println!("  VNC password: {p}");
        if r["vm"].as_bool() == Some(true) {
            println!(
                "  your own VM ({}): you are {} with passwordless sudo; that password is also your login password",
                r["desktop_env"].as_str().unwrap_or("desktop"),
                r["user"].as_str().unwrap_or("c0")
            );
        }
    }
    if let Some(link) = r["browser"]["link"].as_str() {
        println!("  watch and drive it (phone too): {link}");
        if let Some(v) = r["browser"]["view_link"].as_str() {
            println!("  watch-only link to share: {v}");
        }
        println!("  from code: c0mpute rent cdp {}  (then Puppeteer/Playwright on http://127.0.0.1:9222)", r["id"].as_str().unwrap_or("<id>"));
        println!("  ${}/minute, billed in 5-minute blocks; `c0mpute rent stop {}` ends it", r["price_usd_per_minute"].as_f64().unwrap_or(0.0), r["id"].as_str().unwrap_or("<id>"));
    }
    if let Some(link) = r["desktop"]["link"].as_str() {
        println!("  open on any device (phone too): {link}");
        if r["kind"] == "mac" {
            println!("  macOS sign-in: user {}  password {}", r["desktop"]["user"].as_str().unwrap_or("c0"), r["password"].as_str().unwrap_or("?"));
        }
        println!("  or any VNC client, end to end: c0mpute rent connect {}", r["id"].as_str().unwrap_or("<id>"));
        println!("  anyone with the link can use the desktop until it ends; keep it private");
    }
    if let Some(pc) = r["ssh"]["proxy_command"].as_str() {
        let id = r["id"].as_str().unwrap_or("<id>");
        let user = r["user"].as_str().unwrap_or("c0");
        println!("  ssh over the c0mpute network (works on any host): c0mpute rent ssh {id}");
        println!("  plain ssh: ssh -o ProxyCommand='{pc}' {user}@{id}");
        println!("  or in ~/.ssh/config:  Host {id}  User {user}  ProxyCommand {pc}");
    }
    if let Some(e) = r["error"].as_str() {
        println!("  {e}");
    }
    if r["status"] == "failed" {
        bail!("the rental did not start (you were not charged)");
    }
    Ok(())
}

/// `c0mpute rent host enable|disable|status`: this machine's `rent` role.
/// Make sure the Mac's VM tool is installed, installing Lume (the `lume`
/// plugin, from this release's signed plugins archive) when it is missing, and
/// pin its absolute path in `[rent.mac] binary`: Lume lands in ~/.local/bin,
/// which a launchd or systemd worker's PATH usually lacks. Tart is the
/// operator's own choice (see DIP 0044), so it is never installed for them.
fn ensure_vm_tool(mac: &mut c0mpute_core::rent_mac::MacConfig) -> Result<()> {
    use c0mpute_core::rent_mac::Runtime;
    if let Some(b) = mac.binary.as_deref() {
        if std::path::Path::new(b).is_file() {
            return Ok(());
        }
        println!("[rent.mac] binary {b:?} is missing; looking for {} again", mac.runtime.binary());
    }
    let find = || find_on_path(mac.runtime.binary()).or_else(|| local_bin(mac.runtime.binary()));
    let found = match find() {
        Some(p) => Some(p),
        None if mac.runtime == Runtime::Lume => {
            println!("lume (the macOS VM tool) is not installed; installing it");
            crate::install_plugin("lume", false).context("installing lume failed; retry with `c0mpute install lume`")?;
            find()
        }
        None => bail!("{} is not installed (runtime = \"tart\" is yours to install: brew install cirruslabs/cli/tart)", mac.runtime.binary()),
    };
    let Some(p) = found else { bail!("{} is still not found after installing it", mac.runtime.binary()) };
    println!("VM tool: {}", p.display());
    mac.binary = Some(p.display().to_string());
    Ok(())
}

fn find_on_path(bin: &str) -> Option<std::path::PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|d| d.join(bin)).find(|p| p.is_file())
}

fn local_bin(bin: &str) -> Option<std::path::PathBuf> {
    let p = std::path::PathBuf::from(std::env::var_os("HOME")?).join(".local/bin").join(bin);
    p.is_file().then_some(p)
}

async fn host_cmd(cmd: HostCmd) -> Result<()> {
    use c0mpute_core::config;
    use c0mpute_core::rent::Kind;
    use c0mpute_proto::Role;
    let path = config::default_config_path();
    let mut cfg = c0mpute_core::Config::load_raw(&path)?;
    let dir = config::config_dir().context("no config dir")?;
    let peer = c0mpute_net::identity::load_or_create(&dir)?.public().to_peer_id().to_string();
    match cmd {
        HostCmd::Enable { kind } => {
            let Some(k) = Kind::parse(kind.trim()) else { bail!("kind: shell, desktop, w3bs, browser, sandbox or mac") };
            if k == Kind::Mac {
                let model = c0mpute_core::rent_mac::apple_hardware().map_err(|e| anyhow::anyhow!(e))?;
                // Apple SLA 3A(iii): the lessee has the Mac to themselves, so a Mac host runs only this.
                cfg.roles = vec![Role::Rent];
                cfg.rent.kinds = vec![Kind::Mac];
                ensure_vm_tool(&mut cfg.rent.mac)?;
                cfg.save(&path)?;
                println!("{model}: rent role on, kind mac only (saved to {})", path.display());
                println!("this node: {peer}");
                match crate::account_cli::load_link() {
                    Some(l) if l.peer_id == peer => println!("linked to account {} on {}: you are credited the day price minus the house fee", l.account_id, l.site),
                    _ => println!("NOT linked: run `c0mpute node link` first; c0mpute.com hands Macs only to nodes linked to their owner's account"),
                }
                println!("next: prepare the base VM and the network guard (https://c0mpute.com/rent/mac#host), then `c0mpute rent host status`, then restart the worker");
            } else {
                if !cfg.rent.kinds.contains(&k) {
                    cfg.rent.kinds.retain(|x| *x != Kind::Mac);
                    cfg.rent.kinds.push(k);
                }
                if !cfg.roles.contains(&Role::Rent) {
                    cfg.roles.push(Role::Rent);
                }
                cfg.save(&path)?;
                println!("rent role on, kinds {:?}; Linux boxes are sold on our own nodes only (C0MPUTE_RENT_HOSTS)", cfg.rent.kinds.iter().map(|k| k.name()).collect::<Vec<_>>());
            }
            Ok(())
        }
        HostCmd::Disable => {
            cfg.roles.retain(|r| *r != Role::Rent);
            cfg.save(&path)?;
            println!("rent role off: restart the worker; a Mac that is leased stays held until its paid time ends");
            Ok(())
        }
        HostCmd::Status => {
            println!("this node: {peer}");
            println!("rent role: {}", if cfg.roles.contains(&Role::Rent) { "on" } else { "off" });
            println!("kinds: {:?}", cfg.rent.kinds.iter().map(|k| k.name()).collect::<Vec<_>>());
            println!("linked: {}", match crate::account_cli::load_link() { Some(l) if l.peer_id == peer => format!("yes ({})", l.account_id), _ => "no (`c0mpute node link`)".into() });
            if cfg.rent.kinds.contains(&Kind::Mac) {
                if let Some(k) = cfg.rent.mac.key_path() {
                    if k.exists() {
                        println!("guest key: {} (put {}.pub in ~{}/.ssh/authorized_keys in the base VM)", k.display(), k.display(), cfg.rent.mac.admin_user);
                    } else {
                        println!("guest key: missing; make it with: mkdir -p {} && ssh-keygen -t ed25519 -N '' -f {}", k.parent().map(|p| p.display().to_string()).unwrap_or_default(), k.display());
                    }
                }
                if let Err(e) = c0mpute_core::rent::mac_dedicated(&cfg) {
                    println!("not ready: {e}");
                }
                match c0mpute_core::rent_mac::readiness(&cfg.rent.mac).await {
                    Ok(model) => println!("ready to lease: {model}, base VM {:?}", cfg.rent.mac.base_image),
                    Err(e) => println!("not ready: {e}"),
                }
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn with_email_adds_a_trimmed_address_only_when_given() {
        assert_eq!(super::with_email(json!({"kind": "shell"}), Some(" a@b.co ".into())), json!({"kind": "shell", "email": "a@b.co"}));
        assert_eq!(super::with_email(json!({"kind": "shell"}), Some("  ".into())), json!({"kind": "shell"}));
        assert_eq!(super::with_email(json!({"kind": "shell"}), None), json!({"kind": "shell"}));
    }

    use super::*;

    #[test]
    fn proxy_command_words_are_quoted_for_the_shell() {
        assert_eq!(sh_quote("/usr/local/bin/c0mpute"), "/usr/local/bin/c0mpute");
        assert_eq!(sh_quote("/home/a b/c0mpute"), "'/home/a b/c0mpute'");
        assert_eq!(sh_quote("it's"), "'it'\\''s'");
        assert_eq!(sh_quote(""), "''");
    }

    #[test]
    fn ssh_and_ssh_proxy_parse() {
        let p = |a: &[&str]| RentCli::try_parse_from(std::iter::once("c0mpute rent").chain(a.iter().copied()));
        assert!(matches!(p(&["ssh", "rent_abc12345", "--", "-L", "8080:localhost:80"]).unwrap().cmd, Sub::Ssh { ref ssh_args, .. } if ssh_args == &["-L", "8080:localhost:80"]));
        assert!(matches!(p(&["ssh-proxy", "rent_abc12345"]).unwrap().cmd, Sub::SshProxy { direct: false, gateway: None, .. }));
        assert!(p(&["ssh-proxy", "rent_abc12345", "--direct", "--gateway", "https://g"]).is_err());
    }
}
