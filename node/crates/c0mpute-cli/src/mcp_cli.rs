//! `c0mpute mcp ...`: remote MCP servers for your c0mpute chats, shaped like
//! `claude mcp`. The same account-scoped chat plugins as `c0mpute chat plugins`
//! (c0mpute.com/api/v1/chat/plugins): add one here and its tools are in every
//! c0mpute chat (web, `c0mpute chat`, API with plugins on).
//!
//! c0mpute mcp add --transport http dbml https://dbml.db.pit.world/mcp   # a `claude mcp add` line works as is
//! c0mpute mcp add https://dbml.db.pit.world/mcp                         # or just the URL
//! c0mpute mcp add https://x.dev/mcp --key                               # a server that takes an API key (asked for, never argv)
//! c0mpute mcp list                                                      # yours + the catalog
//! c0mpute mcp get dbml                                                  # one server and its tools
//! c0mpute mcp on|off dbml                                               # use it in chat, or not
//! c0mpute mcp remove dbml
//! c0mpute mcp serve                                                     # c0mpute itself as a stdio MCP server
//!
//! `--transport http|sse`, `--scope`/`-s` and `--` are accepted and ignored
//! so a `claude mcp add` line pastes as is: every c0mpute MCP server is a
//! remote (streamable HTTP) one, scoped to your c0mpute account.

use anyhow::{Result, bail};

const USAGE: &str = "usage: c0mpute mcp add [--transport http] [name] <url|catalog name> [--key] | list | get <name> | remove <name> | on <name> | off <name> | connect <name> | key <name> [--clear] | rename <name> <title> | serve";

#[derive(Debug, PartialEq)]
pub(crate) enum McpCmd {
    Help,
    Add { name: Option<String>, target: String, key: bool },
    Get(String),
    Serve,
    /// Anything else goes to `c0mpute chat plugins` with these words.
    Plugins(Vec<String>),
}

/// Drop the `claude mcp add` flags that mean nothing here.
fn strip_compat(args: &[String]) -> Result<(Vec<String>, bool)> {
    let mut out = Vec::new();
    let mut key = false;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--transport" | "-t" | "--scope" | "-s" => {
                let v = it.next().map(String::as_str).unwrap_or("");
                if matches!(a.as_str(), "--transport" | "-t") && !matches!(v, "http" | "sse" | "streamable-http") {
                    bail!("c0mpute mcp takes remote servers only (--transport http): run a stdio server yourself and use `claude mcp add` for it");
                }
            }
            s if s.starts_with("--transport=") => {
                if !matches!(&s["--transport=".len()..], "http" | "sse" | "streamable-http") {
                    bail!("c0mpute mcp takes remote servers only (--transport http)");
                }
            }
            s if s.starts_with("--scope=") => {}
            "--" => {}
            "--key" | "--api-key" => key = true,
            "-H" | "--header" => bail!("headers are not taken on the command line (they would land in your shell history): add it with --key and paste the bearer token"),
            _ => out.push(a.clone()),
        }
    }
    Ok((out, key))
}

pub(crate) fn parse(args: &[String]) -> Result<McpCmd> {
    let Some(verb) = args.first().map(String::as_str) else { return Ok(McpCmd::Plugins(vec!["ls".into()])) };
    let rest = &args[1..];
    Ok(match verb {
        "-h" | "--help" | "help" => McpCmd::Help,
        "add" | "install" => {
            let (words, key) = strip_compat(rest)?;
            match words.as_slice() {
                [target] => McpCmd::Add { name: None, target: target.clone(), key },
                [name, target] => McpCmd::Add { name: Some(name.clone()), target: target.clone(), key },
                _ => bail!("{USAGE}"),
            }
        }
        "list" | "ls" => McpCmd::Plugins(vec!["ls".into()]),
        "get" | "show" | "info" => match rest {
            [name] => McpCmd::Get(name.to_lowercase()),
            _ => bail!("{USAGE}"),
        },
        "remove" | "rm" | "delete" => match rest {
            [name] => McpCmd::Plugins(vec!["rm".into(), name.to_lowercase()]),
            _ => bail!("{USAGE}"),
        },
        "serve" => McpCmd::Serve,
        _ => McpCmd::Plugins(args.to_vec()),
    })
}

pub async fn run(args: &[String]) -> Result<()> {
    match parse(args)? {
        McpCmd::Help => {
            println!("{USAGE}\n\nRemote MCP servers whose tools your c0mpute chats can use (the same list as `c0mpute chat plugins`).\nA `claude mcp add` line works as is, e.g.\n  c0mpute mcp add --transport http dbml https://dbml.db.pit.world/mcp");
            Ok(())
        }
        McpCmd::Add { name, target, key } => crate::chat_plugins::mcp_add(name.as_deref(), &target, key).await,
        McpCmd::Get(name) => crate::chat_plugins::mcp_get(&name).await,
        McpCmd::Serve => crate::ai_chat::run(&["mcp".to_string()]).await,
        McpCmd::Plugins(words) => crate::chat_plugins::run(&words).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(words: &[&str]) -> Result<McpCmd> {
        parse(&words.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn claude_mcp_add_line_pastes_as_is() {
        let want = McpCmd::Add { name: Some("dbml".into()), target: "https://dbml.db.pit.world/mcp".into(), key: false };
        assert_eq!(p(&["add", "--transport", "http", "dbml", "https://dbml.db.pit.world/mcp"]).unwrap(), want);
        assert_eq!(p(&["add", "dbml", "https://dbml.db.pit.world/mcp", "--transport=http"]).unwrap(), want);
        assert_eq!(p(&["add", "-s", "user", "-t", "http", "dbml", "https://dbml.db.pit.world/mcp"]).unwrap(), want);
    }

    #[test]
    fn add_takes_a_bare_url_or_catalog_name_and_key() {
        assert_eq!(p(&["add", "https://x.dev/mcp"]).unwrap(), McpCmd::Add { name: None, target: "https://x.dev/mcp".into(), key: false });
        assert_eq!(p(&["add", "threatcrush", "--key"]).unwrap(), McpCmd::Add { name: None, target: "threatcrush".into(), key: true });
        assert!(p(&["add"]).is_err());
        assert!(p(&["add", "a", "b", "c"]).is_err());
    }

    #[test]
    fn stdio_and_headers_are_refused() {
        assert!(p(&["add", "--transport", "stdio", "x", "npx", "foo"]).is_err());
        assert!(p(&["add", "x", "https://x.dev/mcp", "-H", "Authorization: Bearer s3cret"]).is_err());
    }

    #[test]
    fn other_verbs_map_to_chat_plugins() {
        assert_eq!(p(&[]).unwrap(), McpCmd::Plugins(vec!["ls".into()]));
        assert_eq!(p(&["list"]).unwrap(), McpCmd::Plugins(vec!["ls".into()]));
        assert_eq!(p(&["remove", "DBML"]).unwrap(), McpCmd::Plugins(vec!["rm".into(), "dbml".into()]));
        assert_eq!(p(&["off", "dbml"]).unwrap(), McpCmd::Plugins(vec!["off".into(), "dbml".into()]));
        assert_eq!(p(&["get", "dbml"]).unwrap(), McpCmd::Get("dbml".into()));
        assert_eq!(p(&["serve"]).unwrap(), McpCmd::Serve);
    }
}
