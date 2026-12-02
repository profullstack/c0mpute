//! `c0mpute crack on|off|status|setup|run`: authorized offline password
//! recovery / hash auditing. See c0mpute_core::crack for how it runs, and
//! dips/0038-security-workloads.md for the acceptable-use gate.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result};
use c0mpute_core::Config;
use c0mpute_core::crack;
use c0mpute_proto::Role;
use clap::Subcommand;

#[derive(Subcommand, Debug)]
pub enum CrackCmd {
    /// Serve authorized crack jobs on this node (opt-in; off by default).
    /// Pulls the runner image if it is missing.
    On {
        /// Also serve while private mode is on.
        #[arg(long)]
        allow_private: bool,
        /// Advertise the CPU backend instead of GPU.
        #[arg(long)]
        cpu: bool,
    },
    /// Stop serving crack jobs.
    Off,
    /// What the role is doing / why it is gated.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Put the runner image on this node (pull the published build).
    Setup,
    /// Submit an authorized crack job and wait for the result. Every job must
    /// carry an authorization assertion naming what you are allowed to crack.
    Run {
        /// File with the hash list (one hash per line).
        hashes: PathBuf,
        /// hashcat hash-mode (-m), e.g. 0 = MD5, 1000 = NTLM. Required for the
        /// hashcat engine; ignored by John (which uses --jtr-format).
        #[arg(long = "mode")]
        hash_mode: Option<i64>,
        /// Cracking engine: hashcat (GPU or CPU) or john (CPU only). John
        /// handles hashes hashcat has no kernel for, e.g. yescrypt ($y$).
        #[arg(long, default_value = "hashcat")]
        engine: String,
        /// John the Ripper --format when --engine john, e.g. `crypt` for a
        /// system yescrypt/sha512crypt hash, `gost`, `bcrypt`.
        #[arg(long = "jtr-format")]
        jtr_format: Option<String>,
        /// wordlist | mask.
        #[arg(long, default_value = "wordlist")]
        attack: String,
        /// Named wordlist (for a wordlist attack).
        #[arg(long)]
        wordlist: Option<String>,
        /// Named ruleset (optional).
        #[arg(long)]
        rules: Option<String>,
        /// hashcat mask (for a mask attack), e.g. ?a?a?a?a?a?a.
        #[arg(long)]
        mask: Option<String>,
        /// gpu | cpu.
        #[arg(long, default_value = "gpu")]
        backend: String,
        /// own-system | authorized-engagement | ctf | password-recovery.
        #[arg(long)]
        assertion: String,
        /// What you are authorized to crack (engagement ref / owner / CTF).
        #[arg(long)]
        scope: String,
        /// Your DID (defaults to this node's peer identity).
        #[arg(long)]
        did: Option<String>,
        #[arg(long, default_value_t = 0.5)]
        max_price: f64,
        #[arg(long, default_value_t = 3600)]
        timeout_secs: u64,
        #[arg(long)]
        json: bool,
    },
}

pub async fn run(cmd: CrackCmd, config_path: &Path) -> Result<()> {
    match cmd {
        CrackCmd::On { allow_private, cpu } => {
            let mut cfg = Config::load_or_default(config_path)?;
            cfg.crack.enabled = true;
            if allow_private {
                cfg.crack.allow_in_private = true;
            }
            cfg.crack.backend = if cpu { "cpu".into() } else { "gpu".into() };
            if !cfg.roles.contains(&Role::Crack) {
                cfg.roles.push(Role::Crack);
            }
            cfg.save(config_path)?;
            if !crack::image_present(&crack::runner_image()) {
                crack::setup(&|l: &str| println!("{l}")).await?;
                println!("runner image ready");
            }
            println!("crack serves AUTHORIZED jobs only: every job carries a signed assertion, runs with no network, offline hashes only.");
            match crack::blocked_reason(&cfg.crack) {
                Some(why) => println!("not serving yet: {why}"),
                None => println!("on ({} backend). Start or restart the worker to serve it: `c0mpute worker start`.", cfg.crack.backend),
            }
            Ok(())
        }
        CrackCmd::Off => {
            let mut cfg = Config::load_or_default(config_path)?;
            cfg.crack.enabled = false;
            cfg.roles.retain(|r| *r != Role::Crack);
            cfg.save(config_path)?;
            println!("off: no longer serving crack jobs (restart the worker to stop an active subscription).");
            Ok(())
        }
        CrackCmd::Status { json } => {
            let cfg = Config::load_or_default(config_path)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "enabled": cfg.crack.enabled,
                        "blocked": crack::blocked_reason(&cfg.crack),
                        "config": cfg.crack,
                    }))?
                );
            } else {
                println!("enabled: {}", cfg.crack.enabled);
                match crack::blocked_reason(&cfg.crack) {
                    Some(why) => println!("blocked: {why}"),
                    None => println!("serving crack.run ({} backend)", cfg.crack.backend),
                }
            }
            Ok(())
        }
        CrackCmd::Setup => {
            crack::setup(&|l: &str| println!("{l}")).await?;
            println!("runner image ready as {}", crack::runner_image());
            Ok(())
        }
        CrackCmd::Run {
            hashes,
            hash_mode,
            engine,
            jtr_format,
            attack,
            wordlist,
            rules,
            mask,
            backend,
            assertion,
            scope,
            did,
            max_price,
            timeout_secs,
            json,
        } => {
            let bytes = std::fs::read(&hashes).with_context(|| format!("read {}", hashes.display()))?;
            if bytes.is_empty() || bytes.len() > crack::MAX_HASHES_BYTES {
                anyhow::bail!("the hash list must be between 1 byte and {} MiB", crack::MAX_HASHES_BYTES >> 20);
            }
            let engine = engine.to_ascii_lowercase();
            if engine != "hashcat" && engine != "john" {
                anyhow::bail!("--engine must be 'hashcat' or 'john'");
            }
            // John runs only on the CPU backend (no GPU kernel); route it there
            // instead of silently falling back to hashcat on the runner.
            let backend = if engine == "john" { "cpu".to_string() } else { backend };
            let hash_mode = match (engine.as_str(), hash_mode) {
                ("hashcat", None) => anyhow::bail!("--mode is required for the hashcat engine (e.g. --mode 1800 for sha512crypt)"),
                (_, m) => m.unwrap_or(0),
            };
            if engine == "john" && jtr_format.is_none() {
                anyhow::bail!("--jtr-format is required for --engine john (e.g. --jtr-format crypt for a $y$/$6$ system hash)");
            }
            let result = c0mpute_core::jobs_gateway::submit_once_with_input(
                crack::WORKLOAD_RUN,
                Some(bytes),
                move |blob| {
                    let (pieces, peer) = blob.expect("the hash list was stored");
                    let did = did.unwrap_or_else(|| format!("did:peer:{peer}"));
                    let mut spec = serde_json::json!({
                        "hash_mode": hash_mode,
                        "engine": engine,
                        "jtr_format": jtr_format,
                        "attack": attack,
                        "wordlist": wordlist,
                        "rules": rules,
                        "mask": mask,
                        "backend": backend,
                        "hashes_provider_peer_id": peer,
                        "authorization": { "assertion": assertion, "scope": scope, "buyer_did": did },
                    });
                    if let Some(obj) = spec.as_object_mut() {
                        obj.extend(pieces.spec_fields("hashes"));
                    }
                    spec
                },
                max_price,
                Duration::from_secs(timeout_secs.clamp(10, 7200)),
            )
            .await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&result)?);
            } else {
                println!("{result}");
            }
            Ok(())
        }
    }
}
