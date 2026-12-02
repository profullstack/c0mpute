//! `c0mpute connections` and `c0mpute tools`: c0mpute tools (c0mpute.com/tools),
//! a thin client over `/api/v1/connections*`, `/v1/tools` and `/v1/tools/execute`.
//!
//! ```text
//! c0mpute connections                                  # your linked accounts (never their secrets)
//! c0mpute connections add github --token github_pat_... [--label work]
//! c0mpute connections add slack                        # asks for the token (not echoed in history)
//! c0mpute connections add http --base-url https://api.example.com/v1 --header x-api-key --token ...
//! c0mpute connections add jira --field site=acme --field email=me@acme.com   # asks for the API token
//! c0mpute connections add shopify --field shop=acme    # also: gitlab, discord, telegram, linear, confluence,
//!                                                      # asana, trello (--field key=...), clickup, airtable, hubspot,
//!                                                      # zendesk (subdomain, email), intercom, cloudflare, vercel,
//!                                                      # sentry, pagerduty, mailchimp, supabase, todoist, figma
//! c0mpute connections add google                       # OAuth: prints the sign-in link (when enabled)
//! c0mpute connections remove conn_abc123
//! c0mpute tools                                        # the catalog with prices (what you can run marked)
//! c0mpute tools run nichedb.search '{"q":"bun"}'
//! c0mpute tools run github.create_issue '{"owner":"me","repo":"app","title":"Bug"}' --connection conn_abc
//! c0mpute tools usage                                  # your recent calls and what they cost
//! ```

use anyhow::{Context, Result, anyhow, bail};
use clap::Subcommand;
use serde_json::{Value, json};
use std::io::{BufRead, IsTerminal, Read};

use crate::ai_chat::{api_error, api_key, base_url, client, require_key};

#[derive(Subcommand, Debug, Clone)]
pub enum ConnectionsCmd {
    /// Your linked accounts (the default).
    List {
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Link an account with a token (github, gitlab, slack, discord, telegram,
    /// notion, linear, jira, confluence, asana, trello, clickup, airtable,
    /// hubspot, shopify, zendesk, intercom, cloudflare, vercel, sentry,
    /// pagerduty, mailchimp, supabase, todoist, figma, http); google,
    /// microsoft, salesforce, dropbox, zoom, x, linkedin and box with an
    /// OAuth sign-in link (when enabled).
    Add {
        /// The provider id (`c0mpute connections --json` lists them).
        provider: String,
        /// The token. Omit it to be asked (or pipe it on stdin), so it stays out of shell history.
        #[arg(long)]
        token: Option<String>,
        #[arg(long)]
        label: Option<String>,
        /// http only: the API base every call must stay under (https).
        #[arg(long = "base-url")]
        base_url: Option<String>,
        /// http only: the header the token goes in (default Authorization: Bearer).
        #[arg(long)]
        header: Option<String>,
        /// An extra value the provider needs, as key=value (repeatable):
        /// jira/confluence site=acme email=me@acme.com, shopify shop=acme,
        /// zendesk subdomain=acme email=..., trello key=..., vercel team_id=..., sentry region=de.
        #[arg(long = "field", value_name = "KEY=VALUE")]
        fields: Vec<String>,
        /// Sign in with OAuth instead of a token (prints the link).
        #[arg(long)]
        oauth: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Revoke a linked account by id (its sealed credential is erased).
    #[command(alias = "rm")]
    Remove {
        id: String,
        #[arg(long)]
        site: Option<String>,
    },
}

#[derive(Subcommand, Debug, Clone)]
pub enum ToolsCmd {
    /// The tool catalog and prices (the default).
    List {
        /// Patterns, e.g. github.*,nichedb.search
        #[arg(long)]
        tools: Option<String>,
        #[arg(long)]
        provider: Option<String>,
        /// Only what you can run now.
        #[arg(long)]
        available: bool,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Run one tool on the server: `c0mpute tools run nichedb.search '{"q":"bun"}'`.
    Run {
        tool: String,
        /// Arguments as a JSON object; `-` reads them from stdin.
        args: Option<String>,
        /// Which linked account (default: the most recently used of that provider).
        #[arg(long)]
        connection: Option<String>,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Your recent tool calls: tool, outcome, cost, firewall verdict.
    Usage {
        #[arg(long, default_value_t = 25)]
        limit: u32,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Print the MCP URL for your account and the `claude mcp add` line.
    Mcp {
        #[arg(long)]
        site: Option<String>,
    },
}

/// Providers that connect only with an OAuth sign-in.
pub const OAUTH_ONLY: &[&str] = &["google", "microsoft", "salesforce", "dropbox", "zoom", "x", "linkedin", "box"];

/// `key=value` pairs from `--field` into a JSON object.
pub fn parse_fields(raw: &[String]) -> Result<Value> {
    let mut m = serde_json::Map::new();
    for f in raw {
        let (k, v) = f.split_once('=').ok_or_else(|| anyhow!("--field takes key=value, e.g. --field site=acme"))?;
        let k = k.trim();
        if k.is_empty() || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            bail!("--field key must be letters, digits or _ (got {k:?})");
        }
        m.insert(k.to_string(), json!(v.trim()));
    }
    Ok(Value::Object(m))
}

/// The POST body for a token connection.
pub fn add_body(provider: &str, token: &str, label: Option<&str>, base_url: Option<&str>, header: Option<&str>) -> Value {
    let mut b = json!({ "provider": provider, "token": token });
    if let Some(l) = label {
        b["label"] = json!(l);
    }
    if let Some(u) = base_url {
        b["base_url"] = json!(u);
    }
    if let Some(h) = header {
        b["header"] = json!(h);
    }
    b
}

/// Parse `run` arguments: empty means `{}`; must be a JSON object.
pub fn parse_args(raw: Option<&str>) -> Result<Value> {
    let s = raw.unwrap_or("").trim();
    if s.is_empty() {
        return Ok(json!({}));
    }
    let v: Value = serde_json::from_str(s).context("args must be a JSON object, e.g. '{\"q\":\"bun\"}'")?;
    if !v.is_object() {
        bail!("args must be a JSON object, e.g. '{{\"q\":\"bun\"}}'");
    }
    Ok(v)
}

/// One line per connection.
pub fn connection_lines(v: &Value) -> Vec<String> {
    let mut out = vec![];
    for c in v.get("data").and_then(Value::as_array).into_iter().flatten() {
        let s = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("");
        let extra = [s("account"), s("base_url")].iter().filter(|x| !x.is_empty()).cloned().collect::<Vec<_>>().join(" ");
        out.push(format!("{:<28} {:<8} {:<20} {:<7} {}", s("id"), s("provider"), s("label"), s("status"), extra));
    }
    if out.is_empty() {
        out.push("no linked accounts yet: `c0mpute connections add github --token ...` (instant tools need none)".into());
    }
    out
}

/// One line per tool for `c0mpute tools`.
pub fn tool_lines(v: &Value) -> Vec<String> {
    let mut out = vec![];
    for t in v.get("data").and_then(Value::as_array).into_iter().flatten() {
        let s = |k: &str| t.get(k).and_then(Value::as_str).unwrap_or("");
        let price = t.get("price_usd").and_then(Value::as_f64).unwrap_or(0.0);
        let mark = match t.get("available").and_then(Value::as_bool) {
            Some(true) => "*",
            Some(false) => " ",
            None => "",
        };
        let kind = if t.get("needs_connection").and_then(Value::as_bool) == Some(true) { "linked" } else { "instant" };
        let soon = if s("status") == "coming soon" { " (coming soon)" } else { "" };
        out.push(format!("{mark}{:<28} {:<8} ${:<7} {}{soon}", s("name"), kind, price, s("description").chars().take(90).collect::<String>()));
    }
    if let Some(p) = v.get("pricing") {
        let free = p.get("free_calls_per_day").and_then(Value::as_u64).unwrap_or(0);
        out.push(String::new());
        out.push(format!("first {free} successful calls a day free; billed to your c0mpute balance only when a call succeeds"));
    }
    out
}

async fn send(req: reqwest::RequestBuilder, key: Option<String>) -> Result<(reqwest::StatusCode, String)> {
    let req = match key {
        Some(k) => req.bearer_auth(k),
        None => req,
    };
    let res = req.send().await.context("could not reach c0mpute.com")?;
    let status = res.status();
    Ok((status, res.text().await.unwrap_or_default()))
}

fn read_secret(prompt: &str) -> Result<String> {
    let mut s = String::new();
    if std::io::stdin().is_terminal() {
        eprint!("{prompt}: ");
        std::io::stdin().lock().read_line(&mut s)?;
    } else {
        std::io::stdin().read_to_string(&mut s)?;
    }
    let s = s.trim().to_string();
    if s.is_empty() {
        bail!("no token given");
    }
    Ok(s)
}

pub async fn connections(cmd: Option<ConnectionsCmd>) -> Result<()> {
    let http = client()?;
    match cmd.unwrap_or(ConnectionsCmd::List { json: false, site: None }) {
        ConnectionsCmd::List { json, site } => {
            let site = base_url(site.as_deref());
            let (status, text) = send(http.get(format!("{site}/api/v1/connections")), Some(require_key()?)).await?;
            if !status.is_success() {
                return Err(api_error(status, &text));
            }
            if json {
                println!("{text}");
                return Ok(());
            }
            let v: Value = serde_json::from_str(&text).context("bad response")?;
            for l in connection_lines(&v) {
                println!("{l}");
            }
            Ok(())
        }
        ConnectionsCmd::Add { provider, token, label, base_url: base, header, fields, oauth, site } => {
            let site = base_url(site.as_deref());
            let key = require_key()?;
            let provider = provider.to_ascii_lowercase();
            let fields = parse_fields(&fields)?;
            if oauth || (OAUTH_ONLY.contains(&provider.as_str()) && token.is_none()) {
                let (status, text) = send(http.get(format!("{site}/api/v1/connections/oauth/start?provider={provider}&format=json")), Some(key)).await?;
                if !status.is_success() {
                    return Err(api_error(status, &text));
                }
                let v: Value = serde_json::from_str(&text).context("bad response")?;
                let url = v.get("url").and_then(Value::as_str).ok_or_else(|| anyhow!("no sign-in link in the response"))?;
                println!("open this link to sign in (valid 15 minutes), then run `c0mpute connections`:\n{url}");
                return Ok(());
            }
            let token = match token {
                Some(t) => t,
                None => read_secret(&format!("{provider} token"))?,
            };
            let mut body = add_body(&provider, &token, label.as_deref(), base.as_deref(), header.as_deref());
            if fields.as_object().is_some_and(|m| !m.is_empty()) {
                body["fields"] = fields;
            }
            let (status, text) = send(http.post(format!("{site}/api/v1/connections")).json(&body), Some(key)).await?;
            if !status.is_success() {
                return Err(api_error(status, &text));
            }
            let v: Value = serde_json::from_str(&text).context("bad response")?;
            let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            println!("linked {} {}{} (token checked and sealed; it is never shown again)", s("provider"), s("id"), if s("account").is_empty() { String::new() } else { format!(" as {}", s("account")) });
            Ok(())
        }
        ConnectionsCmd::Remove { id, site } => {
            let site = base_url(site.as_deref());
            let (status, text) = send(http.delete(format!("{site}/api/v1/connections/{id}")), Some(require_key()?)).await?;
            if !status.is_success() {
                return Err(api_error(status, &text));
            }
            println!("removed {id}");
            Ok(())
        }
    }
}

pub async fn tools(cmd: Option<ToolsCmd>) -> Result<()> {
    let http = client()?;
    match cmd.unwrap_or(ToolsCmd::List { tools: None, provider: None, available: false, json: false, site: None }) {
        ToolsCmd::List { tools, provider, available, json, site } => {
            let site = base_url(site.as_deref());
            let mut q = vec![];
            if let Some(t) = tools {
                q.push(format!("tool={t}"));
            }
            if let Some(p) = provider {
                q.push(format!("provider={p}"));
            }
            if available {
                q.push("available=1".into());
            }
            let url = format!("{site}/v1/tools{}{}", if q.is_empty() { "" } else { "?" }, q.join("&"));
            let (status, text) = send(http.get(url), api_key()).await?;
            if !status.is_success() {
                return Err(api_error(status, &text));
            }
            if json {
                println!("{text}");
                return Ok(());
            }
            let v: Value = serde_json::from_str(&text).context("bad response")?;
            for l in tool_lines(&v) {
                println!("{l}");
            }
            Ok(())
        }
        ToolsCmd::Run { tool, args, connection, json, site } => {
            let site = base_url(site.as_deref());
            let raw = match args.as_deref() {
                Some("-") => {
                    let mut s = String::new();
                    std::io::stdin().read_to_string(&mut s)?;
                    Some(s)
                }
                other => other.map(str::to_string),
            };
            let mut body = json!({ "tool": tool, "args": parse_args(raw.as_deref())? });
            if let Some(c) = connection {
                body["connection_id"] = json!(c);
            }
            let (status, text) = send(http.post(format!("{site}/v1/tools/execute")).json(&body).timeout(std::time::Duration::from_secs(150)), Some(require_key()?)).await?;
            let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            if json {
                println!("{text}");
                if !status.is_success() {
                    bail!("HTTP {}", status.as_u16());
                }
                return Ok(());
            }
            if !status.is_success() {
                let msg = v.get("error").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| api_error(status, &text).to_string());
                bail!("{msg}");
            }
            println!("{}", serde_json::to_string_pretty(v.get("result").unwrap_or(&Value::Null))?);
            let cost = v.get("cost_usd").and_then(Value::as_f64).unwrap_or(0.0);
            let free = v.get("free").and_then(Value::as_bool).unwrap_or(false);
            eprintln!("-- {} {}", v.get("call_id").and_then(Value::as_str).unwrap_or(""), if free { "free call".to_string() } else { format!("${cost}") });
            Ok(())
        }
        ToolsCmd::Usage { limit, json, site } => {
            let site = base_url(site.as_deref());
            let (status, text) = send(http.get(format!("{site}/api/v1/tools/usage?limit={limit}")), Some(require_key()?)).await?;
            if !status.is_success() {
                return Err(api_error(status, &text));
            }
            if json {
                println!("{text}");
                return Ok(());
            }
            let v: Value = serde_json::from_str(&text).context("bad response")?;
            for c in v.get("data").and_then(Value::as_array).into_iter().flatten() {
                let s = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("");
                let cost = if c.get("free").and_then(Value::as_bool) == Some(true) { "free".to_string() } else { format!("${}", c.get("cost_usd").and_then(Value::as_f64).unwrap_or(0.0)) };
                println!("{} {:<26} {:<5} {:<18} {:<8} {}", s("created_at").get(..19).unwrap_or(""), s("tool"), s("via"), s("status"), cost, s("verdict"));
            }
            println!("spent: ${}", v.get("spent_usd").and_then(Value::as_f64).unwrap_or(0.0));
            Ok(())
        }
        ToolsCmd::Mcp { site } => {
            let site = base_url(site.as_deref());
            println!("{site}/api/mcp/tools");
            println!("claude mcp add --transport http c0mpute-tools {site}/api/mcp/tools --header \"Authorization: Bearer $C0MPUTE_API_KEY\"");
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_body_carries_only_what_was_given() {
        assert_eq!(add_body("github", "ghp_x", None, None, None), json!({"provider":"github","token":"ghp_x"}));
        assert_eq!(
            add_body("http", "k", Some("api"), Some("https://api.example.com/v1"), Some("x-api-key")),
            json!({"provider":"http","token":"k","label":"api","base_url":"https://api.example.com/v1","header":"x-api-key"})
        );
    }

    #[test]
    fn fields_parse_key_value_pairs() {
        assert_eq!(parse_fields(&["site=acme".into(), "email=me@acme.com".into()]).unwrap(), json!({"site":"acme","email":"me@acme.com"}));
        assert_eq!(parse_fields(&[]).unwrap(), json!({}));
        assert!(parse_fields(&["nokey".into()]).is_err());
        assert!(parse_fields(&["bad key=x".into()]).is_err());
        assert!(OAUTH_ONLY.contains(&"microsoft"));
        assert!(!OAUTH_ONLY.contains(&"jira"));
    }

    #[test]
    fn run_args_must_be_an_object() {
        assert_eq!(parse_args(None).unwrap(), json!({}));
        assert_eq!(parse_args(Some(" {\"q\":\"bun\"} ")).unwrap(), json!({"q":"bun"}));
        assert!(parse_args(Some("[1]")).is_err());
        assert!(parse_args(Some("nope")).is_err());
    }

    #[test]
    fn lines_render() {
        let c = json!({"data":[{"id":"conn_abc","provider":"github","label":"work","status":"active","account":"octo"}]});
        let l = connection_lines(&c);
        assert!(l[0].starts_with("conn_abc"));
        assert!(l[0].contains("octo"));
        assert!(connection_lines(&json!({"data":[]}))[0].contains("no linked accounts"));
        let t = json!({"data":[{"name":"nichedb.search","needs_connection":false,"price_usd":0.0012,"description":"Search","status":"available","available":true}],"pricing":{"free_calls_per_day":25}});
        let tl = tool_lines(&t);
        assert!(tl[0].starts_with("*nichedb.search"));
        assert!(tl[0].contains("instant"));
        assert!(tl.iter().any(|x| x.contains("first 25")));
    }
}
