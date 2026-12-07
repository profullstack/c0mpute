//! `c0mpute op`: network operator commands, IRC style. Only c0mpute.com
//! network operators (admin accounts) may run them; everyone else gets a 403.
//!
//! ```text
//! c0mpute op kick <node> [reason...] [--cooldown 60]   # drop it now; it reconnects by itself
//! c0mpute op ban <node> [reason...] [--for 7d]         # refuse it until unbanned or expiry
//! c0mpute op unban <node>
//! c0mpute op bans [--all] [--json]                     # who, why, when, until
//! ```
//!
//! `<node>` is the 8-character id c0mpute.com/nodes shows, or a full peer id.
//! Every node polls the list (`GET /api/v1/network/bans/active`) every 30 s
//! and closes and refuses connections to listed peers; gateways ignore their
//! bids. Every action is in the operator's audit log (`c0mpute fleet audit`).

use anyhow::Result;
use clap::Subcommand;
use reqwest::Method;
use serde_json::{Value, json};

use crate::account_cli::api;

#[derive(Subcommand, Debug, Clone)]
pub enum OpCmd {
    /// Drop a node from the network now; it may come back after the cooldown (it reconnects and re-registers by itself).
    Kick {
        /// 8-character board id or full peer id.
        node: String,
        /// Why (shown in the audit log and the ban list).
        reason: Vec<String>,
        /// Seconds before it may reconnect (default 60, at most 3600).
        #[arg(long)]
        cooldown: Option<u64>,
    },
    /// Refuse a node until unbanned (or for a while: --for 7d, 12h, 30m).
    Ban {
        node: String,
        reason: Vec<String>,
        /// How long: 30m, 12h, 7d (default: until unbanned).
        #[arg(long = "for")]
        duration: Option<String>,
    },
    /// Lift a ban (or a kick's cooldown).
    Unban { node: String },
    /// The ban list: node, kind, reason, by whom, when, until.
    Bans {
        /// Include lifted and expired entries.
        #[arg(long)]
        all: bool,
        #[arg(long)]
        json: bool,
    },
}

fn joined(words: &[String]) -> Option<String> {
    let s = words.join(" ").trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// One line of `c0mpute op bans`.
pub fn ban_line(b: &Value) -> String {
    let s = |k: &str| b[k].as_str().unwrap_or("").to_string();
    let until = match b["expires_at"].as_str() {
        Some(t) => format!("until {t}"),
        None => "until unbanned".into(),
    };
    let state = match b["state"].as_str() {
        Some("active") | None => String::new(),
        Some(other) => format!(" [{other}]"),
    };
    let reason = b["reason"].as_str().filter(|r| !r.is_empty()).unwrap_or("-");
    format!("{:<8} {:<4} {}  by {} at {}  {}{}", s("node"), s("kind"), reason, s("by"), s("created_at"), until, state)
}

pub async fn run(cmd: OpCmd) -> Result<()> {
    match cmd {
        OpCmd::Kick { node, reason, cooldown } => {
            let mut body = json!({"node": node, "reason": joined(&reason)});
            if let Some(c) = cooldown {
                body["cooldown_s"] = json!(c);
            }
            let v = api(Method::POST, "/api/v1/network/kick", Some(body)).await?;
            println!(
                "kicked {}: every node drops it within ~30 s; it may reconnect after {}s",
                v["ban"]["node"].as_str().unwrap_or(&node),
                v["cooldown_s"].as_u64().unwrap_or(60)
            );
        }
        OpCmd::Ban { node, reason, duration } => {
            let v = api(Method::POST, "/api/v1/network/bans", Some(json!({"node": node, "reason": joined(&reason), "duration": duration}))).await?;
            println!("banned: {}", ban_line(&v["ban"]));
        }
        OpCmd::Unban { node } => {
            let v = api(Method::DELETE, "/api/v1/network/bans", Some(json!({"node": node}))).await?;
            println!("unbanned {} ({} entr{} lifted)", node, v["lifted"].as_u64().unwrap_or(0), if v["lifted"].as_u64() == Some(1) { "y" } else { "ies" });
        }
        OpCmd::Bans { all, json } => {
            let v = api(Method::GET, if all { "/api/v1/network/bans?all=1" } else { "/api/v1/network/bans" }, None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&v)?);
                return Ok(());
            }
            let bans = v["bans"].as_array().cloned().unwrap_or_default();
            if bans.is_empty() {
                println!("no bans");
            }
            for b in &bans {
                println!("{}", ban_line(b));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reason_words_join() {
        assert_eq!(joined(&["spam".into(), "bids".into()]).as_deref(), Some("spam bids"));
        assert_eq!(joined(&[]), None);
    }

    #[test]
    fn a_ban_line_reads_like_irc() {
        let b = json!({"node":"Ceu2zLno","kind":"ban","reason":"spam","by":"anthony","created_at":"2026-12-07T09:00:00Z","expires_at":null,"state":"active"});
        assert_eq!(ban_line(&b), "Ceu2zLno ban  spam  by anthony at 2026-12-07T09:00:00Z  until unbanned");
        let k = json!({"node":"Ceu2zLno","kind":"kick","reason":"","by":"anthony","created_at":"t","expires_at":"u","state":"expired"});
        assert_eq!(ban_line(&k), "Ceu2zLno kick -  by anthony at t  until u [expired]");
    }
}
