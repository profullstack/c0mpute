//! `c0mpute grid`: the Grid gateway (DIP 0054). API keys with monthly spend
//! caps, allowed models and teams, enforced on /v1/chat/completions and
//! /v1/messages, and `grid setup`, which points Claude Code and Codex at
//! c0mpute. A thin client over `/api/v1/grid/*`.
//!
//! ```text
//! c0mpute grid setup                              # new key (capped at $25/month by default) + Claude Code and Codex snippets
//! c0mpute grid setup --client claude --cap 20 --fallback paid --apply
//! c0mpute grid keys                               # keys, caps, spend this month
//! c0mpute grid policy <key-id> --cap 50 --models 'auto:*,qwen3*'
//! c0mpute grid usage --scope key:<id>             # per-model usage
//! c0mpute grid orgs | grid org-create "my team" --cap 200
//! ```

use anyhow::{Context, Result, anyhow, bail};
use clap::Subcommand;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

use crate::ai_chat::{api_error, base_url, client, require_key};

#[derive(Subcommand, Debug, Clone)]
pub enum GridCmd {
    /// Make a capped key (or use --key) and point Claude Code and/or Codex at c0mpute.
    /// Writes snippets to ~/.c0mpute/grid/; --apply also edits ~/.claude/settings.json
    /// and ~/.codex/config.toml (each backed up to *.bak first).
    Setup {
        /// claude, codex or all.
        #[arg(long, default_value = "all")]
        client: String,
        /// Use this key instead of creating one.
        #[arg(long)]
        key: Option<String>,
        /// Monthly spend cap for the new key, USD. Default $25 a month; `--cap none` for no cap.
        #[arg(long)]
        cap: Option<String>,
        /// Allowed models, comma separated ("auto:*,qwen3*").
        #[arg(long)]
        models: Option<String>,
        /// "paid": c0mpute first, then OpenAI or Claude for plain chats and tool calls (billed to you at 1.25x list price).
        #[arg(long)]
        fallback: Option<String>,
        /// Also edit the clients' own config files.
        #[arg(long)]
        apply: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Your API keys with caps and this month's spend.
    Keys {
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Set a key's policy (merges). --cap none removes the cap; --clear removes the whole policy.
    Policy {
        /// Key id (16 hex characters, from `c0mpute grid keys`).
        id: String,
        #[arg(long)]
        cap: Option<String>,
        #[arg(long)]
        models: Option<String>,
        #[arg(long)]
        fallback: Option<String>,
        /// Team id (org_...), or "none" to detach.
        #[arg(long)]
        org: Option<String>,
        #[arg(long)]
        clear: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Per-model usage: --scope account | key:<id> | org:<id>, --month YYYY-MM.
    Usage {
        #[arg(long, default_value = "account")]
        scope: String,
        #[arg(long)]
        month: Option<String>,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Your teams.
    Orgs {
        #[arg(long)]
        site: Option<String>,
    },
    /// Create a team (you own it); attach keys with `grid policy <id> --org <org id>`.
    OrgCreate {
        name: String,
        #[arg(long)]
        cap: Option<f64>,
        #[arg(long)]
        site: Option<String>,
    },
}

/// Comma list to a JSON array of trimmed, non-empty entries.
pub fn models_list(s: &str) -> Value {
    Value::Array(s.split(',').map(str::trim).filter(|m| !m.is_empty()).map(|m| Value::String(m.into())).collect())
}

/// `--cap` as JSON: a number of USD, or null for "none".
pub fn cap_value(c: &str) -> Result<Value> {
    if c.eq_ignore_ascii_case("none") {
        return Ok(Value::Null);
    }
    let n: f64 = c.parse().map_err(|_| anyhow!("--cap: a number of USD, or none"))?;
    if !n.is_finite() || n < 0.0 {
        bail!("--cap: a number of USD from 0, or none");
    }
    Ok(json!(n))
}

/// The PUT /api/v1/grid/keys/<id> body from the flags.
pub fn policy_body(cap: Option<&str>, models: Option<&str>, fallback: Option<&str>, org: Option<&str>) -> Result<Value> {
    let mut m = Map::new();
    if let Some(c) = cap {
        if c.eq_ignore_ascii_case("none") {
            m.insert("monthly_cap_usd".into(), Value::Null);
        } else {
            let n: f64 = c.parse().map_err(|_| anyhow!("--cap: a number of USD, or none"))?;
            m.insert("monthly_cap_usd".into(), json!(n));
        }
    }
    if let Some(s) = models {
        m.insert("allowed_models".into(), models_list(s));
    }
    if let Some(f) = fallback {
        if f != "off" && f != "paid" {
            bail!("--fallback: off or paid");
        }
        m.insert("fallback".into(), json!(f));
    }
    if let Some(o) = org {
        m.insert("org_id".into(), if o.eq_ignore_ascii_case("none") { Value::Null } else { json!(o) });
    }
    if m.is_empty() {
        bail!("nothing to change: pass --cap, --models, --fallback, --org or --clear");
    }
    Ok(Value::Object(m))
}

/// Claude Code reads these: the Messages API at c0mpute, the key as a bearer token.
pub fn claude_env(site: &str, key: &str) -> String {
    format!(
        "# Claude Code on c0mpute (c0mpute grid setup). Source it, or use --apply.\nexport ANTHROPIC_BASE_URL={site}\nexport ANTHROPIC_AUTH_TOKEN={key}\n"
    )
}

/// A Codex provider block: OpenAI chat wire at c0mpute's /v1, key from C0MPUTE_API_KEY.
pub fn codex_toml(site: &str) -> String {
    format!(
        "# Codex on c0mpute (c0mpute grid setup). Run: codex -c model_provider=c0mpute -m auto\n[model_providers.c0mpute]\nname = \"c0mpute\"\nbase_url = \"{site}/v1\"\nenv_key = \"C0MPUTE_API_KEY\"\nwire_api = \"chat\"\n"
    )
}

/// ~/.claude/settings.json with env.ANTHROPIC_BASE_URL and env.ANTHROPIC_AUTH_TOKEN set; every other setting kept.
pub fn merge_claude_settings(existing: &str, site: &str, key: &str) -> Result<String> {
    let mut v: Value = if existing.trim().is_empty() { json!({}) } else { serde_json::from_str(existing).context("~/.claude/settings.json is not valid JSON; not touching it")? };
    let obj = v.as_object_mut().ok_or_else(|| anyhow!("~/.claude/settings.json is not a JSON object; not touching it"))?;
    let env = obj.entry("env").or_insert_with(|| json!({}));
    let env = env.as_object_mut().ok_or_else(|| anyhow!("\"env\" in ~/.claude/settings.json is not an object; not touching it"))?;
    env.insert("ANTHROPIC_BASE_URL".into(), json!(site));
    env.insert("ANTHROPIC_AUTH_TOKEN".into(), json!(key));
    Ok(serde_json::to_string_pretty(&v)? + "\n")
}

/// ~/.codex/config.toml with the c0mpute provider block appended once (an existing block is left as is).
pub fn merge_codex_config(existing: &str, site: &str) -> String {
    if existing.contains("[model_providers.c0mpute]") {
        return existing.to_string();
    }
    let mut out = existing.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    if !out.is_empty() {
        out.push('\n');
    }
    out.push_str(&codex_toml(site));
    out
}

fn home() -> Result<PathBuf> {
    Ok(PathBuf::from(std::env::var("HOME").map_err(|_| anyhow!("HOME not set"))?))
}

/// Write a file only its owner can read (it holds a key).
fn write_private(path: &Path, body: &str) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(path, body).with_context(|| format!("writing {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

fn backup_and_write(path: &Path, body: &str) -> Result<()> {
    if path.exists() {
        let bak = path.with_extension(format!("{}.bak", path.extension().and_then(|e| e.to_str()).unwrap_or("")));
        std::fs::copy(path, &bak).with_context(|| format!("backing up {}", path.display()))?;
    }
    write_private(path, body)
}

async fn call(req: reqwest::RequestBuilder, key: &str) -> Result<Value> {
    let res = req.bearer_auth(key).send().await.context("could not reach c0mpute.com")?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(api_error(status, &text));
    }
    serde_json::from_str(&text).context("bad response")
}

fn usd(v: Option<f64>) -> String {
    match v {
        None => "no cap".into(),
        Some(n) if n < 1.0 => format!("${n:.4}"),
        Some(n) => format!("${n:.2}"),
    }
}

pub async fn run(cmd: GridCmd) -> Result<()> {
    let http = client()?;
    match cmd {
        GridCmd::Setup { client: which, key, cap, models, fallback, apply, site } => {
            let site = base_url(site.as_deref());
            let which = which.to_ascii_lowercase();
            if !["claude", "codex", "all"].contains(&which.as_str()) {
                bail!("--client: claude, codex or all");
            }
            let key = match key {
                Some(k) => k,
                None => {
                    let mut body = json!({ "label": format!("grid: {}", if which == "all" { "coding agents" } else { which.as_str() }) });
                    if let Some(c) = cap.as_deref() {
                        body["monthly_cap_usd"] = cap_value(c)?;
                    }
                    if let Some(m) = models.as_deref() {
                        body["allowed_models"] = models_list(m);
                    }
                    if let Some(f) = fallback.as_deref() {
                        body["fallback"] = json!(f);
                    }
                    let v = call(http.post(format!("{site}/api/v1/grid/keys")).json(&body), &require_key()?).await?;
                    let k = v.get("key").and_then(Value::as_str).context("no key in the response")?.to_string();
                    let got = v.get("policy").and_then(|p| p.get("monthly_cap_usd")).and_then(Value::as_f64);
                    let default = v.get("default_cap").and_then(Value::as_bool).unwrap_or(false);
                    println!(
                        "new key {} ({}), cap {}{}",
                        v.get("id").and_then(Value::as_str).unwrap_or("?"),
                        v.get("label").and_then(Value::as_str).unwrap_or(""),
                        usd(got),
                        if default { " a month (the default; change it with `c0mpute grid policy <id> --cap N|none`)" } else { "" }
                    );
                    k
                }
            };
            let dir = home()?.join(".c0mpute").join("grid");
            if which != "codex" {
                let p = dir.join("claude-code.env");
                write_private(&p, &claude_env(&site, &key))?;
                println!("Claude Code: {} (source it, then run `claude`)", p.display());
                if apply {
                    let s = home()?.join(".claude").join("settings.json");
                    let cur = std::fs::read_to_string(&s).unwrap_or_default();
                    backup_and_write(&s, &merge_claude_settings(&cur, &site, &key)?)?;
                    println!("  applied to {} (env.ANTHROPIC_BASE_URL, env.ANTHROPIC_AUTH_TOKEN)", s.display());
                }
            }
            if which != "claude" {
                let p = dir.join("codex.toml");
                write_private(&p, &codex_toml(&site))?;
                write_private(&dir.join("codex.env"), &format!("export C0MPUTE_API_KEY={key}\n"))?;
                println!("Codex: {} + {} (C0MPUTE_API_KEY)", p.display(), dir.join("codex.env").display());
                if apply {
                    let c = home()?.join(".codex").join("config.toml");
                    let cur = std::fs::read_to_string(&c).unwrap_or_default();
                    backup_and_write(&c, &merge_codex_config(&cur, &site))?;
                    println!("  applied to {}; run: source {} && codex -c model_provider=c0mpute -m auto", c.display(), dir.join("codex.env").display());
                }
            }
            println!("Caps and usage: c0mpute grid keys / c0mpute grid usage");
            Ok(())
        }
        GridCmd::Keys { json, site } => {
            let site = base_url(site.as_deref());
            let v = call(http.get(format!("{site}/api/v1/grid/keys")), &require_key()?).await?;
            if json {
                println!("{v}");
                return Ok(());
            }
            for k in v.get("keys").and_then(Value::as_array).cloned().unwrap_or_default() {
                let p = k.get("policy").filter(|p| !p.is_null());
                let rules = match p {
                    None => "no policy (unlimited)".to_string(),
                    Some(p) => {
                        let models = p.get("allowed_models").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(",")).unwrap_or_default();
                        format!(
                            "cap {} · {} · fallback {}{}",
                            usd(p.get("monthly_cap_usd").and_then(Value::as_f64)),
                            if models.is_empty() { "all models".to_string() } else { models },
                            p.get("fallback").and_then(Value::as_str).unwrap_or("off"),
                            p.get("org_id").and_then(Value::as_str).map(|o| format!(" · team {o}")).unwrap_or_default()
                        )
                    }
                };
                println!(
                    "{} {:<24} {} · spent {}",
                    k.get("id").and_then(Value::as_str).unwrap_or("?"),
                    k.get("label").and_then(Value::as_str).unwrap_or(""),
                    rules,
                    usd(k.get("spent_usd").and_then(Value::as_f64).or(Some(0.0)))
                );
            }
            Ok(())
        }
        GridCmd::Policy { id, cap, models, fallback, org, clear, site } => {
            let site = base_url(site.as_deref());
            let key = require_key()?;
            if clear {
                call(http.delete(format!("{site}/api/v1/grid/keys/{id}")), &key).await?;
                println!("policy removed from {id} (unlimited)");
                return Ok(());
            }
            let body = policy_body(cap.as_deref(), models.as_deref(), fallback.as_deref(), org.as_deref())?;
            let v = call(http.put(format!("{site}/api/v1/grid/keys/{id}")).json(&body), &key).await?;
            println!("{id}: {}", v.get("policy").cloned().unwrap_or(Value::Null));
            println!(
                "spent {} this month, {} left, resets {}",
                usd(v.get("spent_usd").and_then(Value::as_f64).or(Some(0.0))),
                usd(v.get("remaining_usd").and_then(Value::as_f64)),
                v.get("resets_at").and_then(Value::as_str).unwrap_or("")
            );
            Ok(())
        }
        GridCmd::Usage { scope, month, json, site } => {
            let site = base_url(site.as_deref());
            let mut url = format!("{site}/api/v1/grid/usage?scope={}", urlencode(&scope));
            if let Some(m) = month {
                url.push_str(&format!("&month={}", urlencode(&m)));
            }
            let v = call(http.get(url), &require_key()?).await?;
            if json {
                println!("{v}");
                return Ok(());
            }
            let t = v.get("totals").cloned().unwrap_or(Value::Null);
            println!(
                "{} {}: {} calls, {}",
                v.get("scope").and_then(Value::as_str).unwrap_or(""),
                v.get("month").and_then(Value::as_str).unwrap_or(""),
                t.get("requests").and_then(Value::as_u64).unwrap_or(0),
                usd(t.get("cost_usd").and_then(Value::as_f64).or(Some(0.0)))
            );
            for m in v.get("models").and_then(Value::as_array).cloned().unwrap_or_default() {
                println!(
                    "  {} via {}: {} calls, {}+{} tokens, {}",
                    m.get("model").and_then(Value::as_str).unwrap_or("?"),
                    m.get("provider").and_then(Value::as_str).unwrap_or("?"),
                    m.get("requests").and_then(Value::as_u64).unwrap_or(0),
                    m.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0),
                    m.get("completion_tokens").and_then(Value::as_u64).unwrap_or(0),
                    usd(m.get("cost_usd").and_then(Value::as_f64).or(Some(0.0)))
                );
            }
            Ok(())
        }
        GridCmd::Orgs { site } => {
            let site = base_url(site.as_deref());
            let v = call(http.get(format!("{site}/api/v1/grid/orgs")), &require_key()?).await?;
            let orgs = v.get("orgs").and_then(Value::as_array).cloned().unwrap_or_default();
            if orgs.is_empty() {
                println!("no teams yet (c0mpute grid org-create <name>)");
            }
            for o in orgs {
                println!(
                    "{} {} · {} · cap {}",
                    o.get("id").and_then(Value::as_str).unwrap_or("?"),
                    o.get("name").and_then(Value::as_str).unwrap_or(""),
                    o.get("role").and_then(Value::as_str).unwrap_or(""),
                    usd(o.get("monthly_cap_usd").and_then(Value::as_f64))
                );
            }
            Ok(())
        }
        GridCmd::OrgCreate { name, cap, site } => {
            let site = base_url(site.as_deref());
            let v = call(http.post(format!("{site}/api/v1/grid/orgs")).json(&json!({ "name": name, "monthly_cap_usd": cap })), &require_key()?).await?;
            println!("team {} \"{}\", cap {}", v.get("id").and_then(Value::as_str).unwrap_or("?"), name, usd(cap));
            Ok(())
        }
    }
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_flags_become_a_body() {
        let b = policy_body(Some("20"), Some("auto:*, qwen3* ,"), Some("paid"), Some("none")).unwrap();
        assert_eq!(b, json!({ "monthly_cap_usd": 20.0, "allowed_models": ["auto:*", "qwen3*"], "fallback": "paid", "org_id": null }));
        assert_eq!(policy_body(Some("none"), None, None, None).unwrap(), json!({ "monthly_cap_usd": null }));
        assert!(policy_body(Some("lots"), None, None, None).is_err());
        assert!(policy_body(None, None, Some("always"), None).is_err());
        assert!(policy_body(None, None, None, None).is_err());
    }

    #[test]
    fn setup_cap_flag_is_a_number_or_none() {
        assert_eq!(cap_value("25").unwrap(), json!(25.0));
        assert_eq!(cap_value("none").unwrap(), Value::Null);
        assert_eq!(cap_value("NONE").unwrap(), Value::Null);
        assert!(cap_value("-1").is_err());
        assert!(cap_value("lots").is_err());
    }

    #[test]
    fn claude_settings_merge_keeps_everything_else() {
        let cur = r#"{"model":"opus","env":{"FOO":"1","ANTHROPIC_BASE_URL":"old"}}"#;
        let out: Value = serde_json::from_str(&merge_claude_settings(cur, "https://c0mpute.com", "c0k_x").unwrap()).unwrap();
        assert_eq!(out["model"], "opus");
        assert_eq!(out["env"]["FOO"], "1");
        assert_eq!(out["env"]["ANTHROPIC_BASE_URL"], "https://c0mpute.com");
        assert_eq!(out["env"]["ANTHROPIC_AUTH_TOKEN"], "c0k_x");
        let fresh: Value = serde_json::from_str(&merge_claude_settings("", "https://c0mpute.com", "k").unwrap()).unwrap();
        assert_eq!(fresh["env"]["ANTHROPIC_AUTH_TOKEN"], "k");
        assert!(merge_claude_settings("not json", "s", "k").is_err());
        assert!(merge_claude_settings("[]", "s", "k").is_err());
    }

    #[test]
    fn codex_block_is_added_once_and_parses() {
        let out = merge_codex_config("model = \"o4\"\n", "https://c0mpute.com");
        assert!(out.starts_with("model = \"o4\"\n\n# Codex"));
        let v: toml::Value = toml::from_str(&out).unwrap();
        assert_eq!(v["model"].as_str(), Some("o4"));
        assert_eq!(v["model_providers"]["c0mpute"]["base_url"].as_str(), Some("https://c0mpute.com/v1"));
        assert_eq!(v["model_providers"]["c0mpute"]["env_key"].as_str(), Some("C0MPUTE_API_KEY"));
        assert_eq!(merge_codex_config(&out, "https://c0mpute.com"), out);
        assert!(claude_env("https://c0mpute.com", "c0k_y").contains("export ANTHROPIC_AUTH_TOKEN=c0k_y"));
    }

    #[test]
    fn urlencode_scope() {
        assert_eq!(urlencode("key:abc"), "key%3Aabc");
    }
}
