//! `c0mpute train lora`: fine-tune a LoRA adapter on a c0mpute worker from a
//! JSONL dataset. A front door to `infernet.text.train` (the same auction,
//! live progress and adapter hash check as `c0mpute infernet text train`),
//! minus the hand-written job file.

use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result};
use c0mpute_core::temporal::node::{NetOptions, spawn_node_with_store};
use c0mpute_store::ChunkStore;
use c0mpute_core::openmodel;
use c0mpute_core::text::{self, TrainRequest};
use c0mpute_core::train::{LoraOptions, normalize_dataset};
use clap::{Args, Parser, Subcommand};
use serde_json::json;

#[derive(Parser, Debug)]
#[command(name = "c0mpute train", about = "Fine-tune language models (LoRA) on c0mpute workers")]
struct TrainCli {
    #[command(subcommand)]
    cmd: Sub,
}

#[derive(Args, Debug, Clone)]
struct NetArgs {
    /// Extra bootstrap peer (multiaddr). Repeatable.
    #[arg(long = "bootstrap")]
    bootstrap: Vec<String>,
    /// Don't dial c0mpute.com's seed nodes (isolated / LAN-only runs).
    #[arg(long)]
    no_default_bootstrap: bool,
    /// libp2p listen multiaddr (default /ip4/0.0.0.0/tcp/0).
    #[arg(long)]
    listen: Vec<String>,
}

#[derive(Subcommand, Debug)]
enum Sub {
    /// Train a LoRA adapter on a remote worker and download it.
    ///
    /// The dataset is JSONL: {"text"} (optionally "title"), {"prompt","completion"}
    /// or {"messages":[{role,content}]} (multi-turn chats train on every turn,
    /// loss on the assistant's). Workers run `infernet model train` (peft, fp32
    /// LoRA on CPU or CUDA); keep the base model small. The dataset and the
    /// adapter move peer to peer over libp2p.
    ///
    /// Every run writes openmodel.json and TRAINING.md beside the adapter: how
    /// it was trained and how to train it again. `--from openmodel.json`
    /// replays such a record: its job (base model, hyperparameters, seed,
    /// system prompt) on the corpus it names, which must hash the same.
    Lora {
        /// Base model, a Hugging Face id (e.g. Qwen/Qwen2.5-0.5B-Instruct).
        /// Required unless --from gives it.
        #[arg(long, required_unless_present = "from")]
        base: Option<String>,
        /// Re-run the training an openmodel.json records. Its job replaces
        /// --base, --epochs, --rank, --lr, --seq-len, --batch-size,
        /// --max-steps and --system-prompt; --name renames it.
        #[arg(long, conflicts_with = "base")]
        from: Option<PathBuf>,
        /// JSONL dataset (max 512 MiB).
        #[arg(long)]
        dataset: PathBuf,
        #[arg(long, default_value_t = 1)]
        epochs: u32,
        /// LoRA rank (lora_alpha is 2x the rank).
        #[arg(long, default_value_t = 8)]
        rank: u32,
        #[arg(long, default_value_t = 2e-4)]
        lr: f64,
        #[arg(long, default_value_t = 256)]
        seq_len: u32,
        #[arg(long, default_value_t = 4)]
        batch_size: u32,
        /// Stop after this many steps (default: epochs over the dataset).
        #[arg(long)]
        max_steps: Option<u32>,
        /// System prompt baked into the adapter's manifest (default: the dataset's).
        #[arg(long)]
        system_prompt: Option<String>,
        /// Adapter name (default: the output directory's name).
        #[arg(long)]
        name: Option<String>,
        /// Where the adapter lands.
        #[arg(long, default_value = "adapter")]
        out: PathBuf,
        /// Only accept bids from these worker peer ids. Repeatable.
        #[arg(long)]
        worker: Vec<String>,
        #[arg(long, default_value_t = 1.0)]
        max_price: f64,
        /// Require a CUDA worker.
        #[arg(long)]
        gpu: bool,
        #[arg(long)]
        min_ram_gb: Option<u64>,
        /// Also serve workers older than the peer-to-peer transport: the corpus and adapter then go
        /// over HTTP from this machine (the worker must reach it: same LAN, or --public-url).
        #[arg(long)]
        legacy_http: bool,
        /// With --legacy-http: how an old worker reaches this machine's transfer server (an https URL forwarding to --bind).
        #[arg(long)]
        public_url: Option<String>,
        #[arg(long, default_value = "0.0.0.0:0")]
        bind: std::net::SocketAddr,
        #[arg(long, default_value_t = 4 * 3600)]
        timeout_s: u64,
        #[arg(long, default_value_t = 1)]
        retries: u32,
        #[arg(long, default_value_t = 8)]
        bid_window_s: u64,
        /// Replicated verification: run the same job (same data, seed and
        /// steps) on this many independent workers and keep the adapter a
        /// majority agrees on; workers whose adapter disagrees are benched.
        /// Each replica is a separate job, so it costs up to N times
        /// --max-price. 1 = one worker (default); 3 is the usual choice.
        #[arg(long, default_value_t = 1)]
        replicas: u32,
        /// With --replicas: how far apart (relative weight-delta distance)
        /// two adapters may be and still agree. CPU and GPU workers never
        /// produce identical weights, so this is a tolerance, not equality.
        #[arg(long, default_value_t = c0mpute_core::train_verify::DEFAULT_TOLERANCE)]
        replica_tolerance: f64,
        /// Consent: send the dataset to the winning worker. Without it, only check and preview.
        #[arg(long)]
        yes: bool,
        /// Print events as JSON lines instead of the progress bar.
        #[arg(long)]
        json: bool,
        #[command(flatten)]
        net: NetArgs,
    },
}

fn data_dir() -> PathBuf {
    c0mpute_core::config::data_dir().unwrap_or_else(|| PathBuf::from("./c0mpute-data")).join("train")
}

pub async fn run(args: &[String]) -> Result<()> {
    let cli = TrainCli::try_parse_from(std::iter::once("c0mpute train".to_string()).chain(args.iter().cloned())).unwrap_or_else(|e| e.exit());
    let Sub::Lora {
        base,
        from,
        dataset,
        epochs,
        rank,
        lr,
        seq_len,
        batch_size,
        max_steps,
        system_prompt,
        name,
        out,
        worker,
        max_price,
        gpu,
        min_ram_gb,
        legacy_http,
        public_url,
        bind,
        timeout_s,
        retries,
        bid_window_s,
        replicas,
        replica_tolerance,
        yes,
        json: as_json,
        net,
    } = cli.cmd;
    let explicit_name = name.clone();
    let name = name.unwrap_or_else(|| {
        out.file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
            .unwrap_or("adapter")
            .to_string()
    });
    let raw = std::fs::read(&dataset).with_context(|| format!("read {}", dataset.display()))?;
    let (corpus, report) = normalize_dataset(&raw).with_context(|| format!("dataset {}", dataset.display()))?;
    // The staged job file: a plain job, or (with --from) the record with its
    // job, which `text::load` replays and checks the corpus against.
    let (job, staged, opts) = match &from {
        Some(path) => {
            let mut spec: serde_json::Value = serde_json::from_slice(&std::fs::read(path).with_context(|| format!("read {}", path.display()))?)
                .with_context(|| format!("{} is not JSON", path.display()))?;
            if !openmodel::is_spec(&spec) {
                anyhow::bail!("{} is not an openmodel.json (no \"openmodel\" field)", path.display());
            }
            let mut job = openmodel::read_job_file(spec.clone())?.job;
            if let Some(n) = explicit_name {
                job["name"] = json!(n);
            }
            job["dataset"] = json!({"url": "corpus.jsonl", "format": "jsonl"});
            job["output"] = json!({"destination_url": "adapter", "format": "peft-lora"});
            c0mpute_core::text::validate_job(&job).with_context(|| format!("the job in {}", path.display()))?;
            if let Some(w) = openmodel::revision_drift(&spec).await {
                eprintln!("note: {w}");
            }
            spec["job"] = job.clone();
            let opts = LoraOptions {
                name: job["name"].as_str().unwrap_or(&name).to_string(),
                base_model: job["base_model"].as_str().unwrap_or("").to_string(),
                epochs: job["hyperparams"]["epochs"].as_u64().unwrap_or(1) as u32,
                rank: job["hyperparams"]["lora_r"].as_u64().unwrap_or(8) as u32,
                lr: job["hyperparams"]["lr"].as_f64().unwrap_or(2e-4),
                seq_len: job["hyperparams"]["seq_len"].as_u64().unwrap_or(256) as u32,
                batch_size: job["hyperparams"]["batch_size"].as_u64().unwrap_or(4) as u32,
                max_steps: job["hyperparams"]["max_steps"].as_u64().map(|s| s as u32),
                system_prompt: job["system_prompt"].as_str().map(str::to_string),
            };
            (job, spec, opts)
        }
        None => {
            let opts = LoraOptions { name, base_model: base.unwrap_or_default(), epochs, rank, lr, seq_len, batch_size, max_steps, system_prompt };
            opts.validate()?;
            let job = opts.job(&report);
            (job.clone(), job, opts)
        }
    };
    let input_sha256 = text::sha256_hex(&raw);

    // Stage the corpus and job where `text::train` reads them.
    let corpus_hash = text::sha256_hex(&corpus);
    let stage = data_dir().join("jobs").join(&corpus_hash.trim_start_matches("sha256:")[..16]);
    std::fs::create_dir_all(&stage)?;
    std::fs::write(stage.join("corpus.jsonl"), &corpus)?;
    std::fs::write(stage.join("job.json"), serde_json::to_vec_pretty(&staged)?)?;
    let req = TrainRequest {
        job_path: stage.join("job.json"),
        dataset_path: Some(stage.join("corpus.jsonl")),
        output: out.clone(),
        workers: worker,
        max_price_usd: max_price,
        gpu,
        min_ram_gb,
        legacy_http,
        public_url,
        bind,
        timeout_s,
        retries,
        bid_window: Duration::from_secs(bid_window_s),
        replicas,
        replica_tolerance,
        penalty_file: None,
        input_sha256: Some(input_sha256.clone()),
    };
    let (_, _, preview) = text::load(&req)?;
    eprintln!(
        "dataset ok: {} records ({} text, {} prompt/completion, {} messages), {} bytes -> {} bytes corpus {}",
        report.records, report.text, report.prompt_completion, report.messages, report.bytes_in, report.bytes_out, preview.dataset_hash
    );
    if !yes {
        eprintln!(
            "About to send the corpus to {} to fine-tune {} as {} (rank {}, {} epoch(s), lr {}; {}).\nRe-run with --yes to send it.",
            if preview.workers.is_empty() { "any eligible worker".to_string() } else { preview.workers.join(",") },
            opts.base_model,
            opts.name,
            opts.rank,
            opts.epochs,
            opts.lr,
            price_note(max_price, replicas)
        );
        if as_json {
            println!("{}", json!({"preview": preview, "dataset": report, "job": job}));
        }
        std::process::exit(3);
    }

    // The corpus goes out as pieces from this store, served over libp2p.
    let store = ChunkStore::open(data_dir().join("store")).await?;
    let node = spawn_node_with_store(
        &NetOptions {
            identity_dir: data_dir().join("client"),
            listen: net.listen.clone(),
            bootstrap: net.bootstrap.clone(),
            default_bootstrap: !net.no_default_bootstrap,
        },
        store.clone(),
    )
    .await?;
    tokio::time::sleep(Duration::from_secs(2)).await;
    eprintln!("looking for a worker advertising {} ...", text::required_tags(&corpus).join(" + "));
    let mut total = None;
    let mut on_step = false;
    let mut rec = openmodel::Recorder::new();
    let result = text::train(node, &store, &req, |ev| {
        rec.observe(ev);
        if as_json {
            println!("{ev}");
            return;
        }
        let Some(line) = text::render(ev, &mut total) else { return };
        let mut err = std::io::stderr();
        if ev["type"] == "step" {
            let _ = write!(err, "\r\x1b[2K{line}");
            on_step = true;
        } else {
            if on_step {
                let _ = writeln!(err);
                on_step = false;
            }
            let _ = writeln!(err, "{line}");
        }
        let _ = err.flush();
    })
    .await?;
    if on_step {
        eprintln!();
    }
    let _ = std::fs::remove_dir_all(&stage);
    let shape = json!({"text": report.text, "prompt_completion": report.prompt_completion, "messages": report.messages});
    let record = openmodel::build(&openmodel::Build {
        job_file: &preview.job_file,
        sent_job: result.get("job").unwrap_or(&job),
        base_revision: openmodel::hf_revision(&opts.base_model).await,
        dataset_sha256: &preview.dataset_hash,
        input_sha256: Some(&input_sha256),
        records: report.records,
        bytes: report.bytes_out,
        shape: Some(shape),
        result: &result,
        recorder: &rec,
        command: "c0mpute train lora",
    });
    match openmodel::write(&out, &record) {
        Ok(()) => eprintln!("recorded how it was trained: {}", out.join(openmodel::SPEC_FILE).display()),
        Err(e) => eprintln!("warning: could not write {}: {e:#}", out.join(openmodel::SPEC_FILE).display()),
    }
    if as_json {
        println!("{}", serde_json::to_string(&result)?);
        return Ok(());
    }
    println!(
        "adapter {} verified, saved to {}  (worker {}, ${})",
        result["adapter_hash"].as_str().unwrap_or("?"),
        out.display(),
        result["receipt"]["worker_peer_id"].as_str().unwrap_or("?"),
        result["receipt"]["price_usd"]
    );
    if let Some(r) = result.get("replicas") {
        println!(
            "replicas: {} of {} agreed (tolerance {}), {} dropped; ${} in total",
            r["agreeing"].as_array().map_or(0, Vec::len),
            r["requested"],
            r["tolerance"],
            r["outliers"].as_array().map_or(0, Vec::len),
            r["price_usd_total"]
        );
    }
    println!("use it:  c0mpute infernet text chat --adapter {} \"your question\"", out.display());
    Ok(())
}

/// What the buyer is agreeing to pay: one cap, or one cap per replica.
pub(crate) fn price_note(max_price: f64, replicas: u32) -> String {
    if replicas > 1 {
        format!("{replicas} replicas on separate workers, up to ${max_price} each, up to ${} in total", max_price * replicas as f64)
    } else {
        format!("max ${max_price}")
    }
}
