//! `c0mpute rag ...`: retrieval-augmented answers over a `c0mpute db`.
//!
//! ```text
//! c0mpute rag ingest notes ./docs README.md        # chunk, embed (embed.text), upsert
//! c0mpute rag ask notes "how do I rotate keys?"    # embed, top-k, answer with [n] citations
//! c0mpute rag search notes "key rotation"          # the top-k chunks only
//! ```
//!
//! Embeddings run as `embed.text` jobs on c0mpute workers and answers as
//! `infernet.inference` jobs (or through c0mpute.com when signed in, as
//! `c0mpute chat` does): c0mpute end to end, no outside AI provider. One
//! buyer node is booted per command and reused for every job.
//!
//! Chunks live in the database's vector collection (`--collection`, default
//! `docs`) with id = hex(blake3(path "\n" chunk))[..32], so re-ingesting a
//! file replaces its chunks in place; chunks past a file's new end are
//! pruned. Each chunk's metadata records the embedding model, which `ask`
//! reads back so the question is embedded the same way.

use std::ops::Range;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use c0mpute_core::{embed, inference};
use clap::Subcommand;
use serde_json::{Value, json};

use crate::db_cli::{DEFAULT_GATEWAY, DbConn};

/// A row's metadata as an object. Templates before the `$n::text::jsonb`
/// fix stored it as a JSON string holding the object (Bun JSON-encodes a
/// string bound to a jsonb parameter), so unwrap that case.
const META: &str =
    "CASE jsonb_typeof(metadata) WHEN 'string' THEN (metadata#>>'{}')::jsonb ELSE metadata END";
const TMETA: &str =
    "CASE jsonb_typeof(t.metadata) WHEN 'string' THEN (t.metadata#>>'{}')::jsonb ELSE t.metadata END";
/// Answers stick to the sources: low sampling temperature.
const ANSWER_TEMPERATURE: f32 = 0.2;
/// Texts per `embed.text` job (the workload takes up to [`embed::MAX_TEXTS`]).
const EMBED_BATCH_TEXTS: usize = 64;
/// JSON bytes of texts per `embed.text` job, under its 1 MiB spec limit.
const EMBED_BATCH_BYTES: usize = 900 * 1024;
/// Upsert body cap, under the gateway's 700 KiB request limit.
pub const UPSERT_MAX_BYTES: usize = 600 * 1024;
/// Items per upsert (the API takes up to 1000; fewer keeps each call well
/// inside the gateway's 15 s).
const UPSERT_MAX_ITEMS: usize = 250;
/// Files bigger than this are skipped.
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const TEXT_EXTENSIONS: &[&str] = &[
    "txt",
    "md",
    "mdx",
    "markdown",
    "rst",
    "adoc",
    "org",
    "html",
    "htm",
    "xml",
    "json",
    "jsonl",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "csv",
    "tsv",
    "rs",
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "py",
    "go",
    "java",
    "kt",
    "kts",
    "scala",
    "rb",
    "php",
    "c",
    "h",
    "cc",
    "cpp",
    "cxx",
    "hpp",
    "hh",
    "cs",
    "swift",
    "m",
    "mm",
    "sh",
    "bash",
    "zsh",
    "fish",
    "ps1",
    "sql",
    "graphql",
    "proto",
    "css",
    "scss",
    "sass",
    "less",
    "vue",
    "svelte",
    "astro",
    "lua",
    "ex",
    "exs",
    "erl",
    "hs",
    "ml",
    "clj",
    "dart",
    "r",
    "jl",
    "zig",
    "nim",
    "tf",
    "hcl",
    "dockerfile",
    "makefile",
    "gradle",
];
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "vendor",
    "__pycache__",
    "venv",
];

#[derive(Subcommand, Debug)]
pub enum RagCmd {
    /// Chunk text files, embed them on c0mpute and store them in a db.
    ///
    ///   c0mpute rag ingest notes ./docs README.md
    ///   c0mpute rag ingest notes ./src --collection code --chunk-chars 1200
    #[command(verbatim_doc_comment)]
    Ingest {
        /// Database name (from `c0mpute db create`), or its URL with
        /// C0MPUTE_DB_TOKEN set.
        db: String,
        /// Files and directories (walked recursively; hidden, .git,
        /// node_modules, target and binary files are skipped).
        #[arg(required = true)]
        paths: Vec<PathBuf>,
        #[arg(long, default_value = "docs")]
        collection: String,
        /// Embedding model: bge-small-en-v1.5 (384 dims) or nomic-embed-text-v1.5 (768).
        #[arg(long, default_value = "bge-small-en-v1.5")]
        model: String,
        /// Largest chunk, in characters (200-8192).
        #[arg(long, default_value_t = 1500)]
        chunk_chars: usize,
        /// Characters carried over from the end of one chunk to the next.
        #[arg(long, default_value_t = 200)]
        overlap: usize,
        /// Most you pay for one embedding job, in USD.
        #[arg(long, default_value_t = 0.01)]
        max_price: f64,
        #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
        gateway: String,
    },
    /// Answer a question from a collection, citing the chunks used.
    ///
    ///   c0mpute rag ask notes "how do I rotate the token?"
    ///   c0mpute rag ask notes "..." -k 8 --model qwen2.5:7b
    #[command(verbatim_doc_comment)]
    Ask(AskArgs),
    /// The chunks nearest a text, without an answer (`ask --no-llm`).
    Search {
        db: String,
        text: String,
        #[arg(long, default_value = "docs")]
        collection: String,
        #[arg(short, long, default_value_t = 5)]
        k: u32,
        /// Embedding model, when the collection's chunks do not record one.
        #[arg(long)]
        embed_model: Option<String>,
        #[arg(long, default_value_t = 0.01)]
        max_price: f64,
        #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
        gateway: String,
    },
}

#[derive(clap::Args, Debug)]
pub struct AskArgs {
    db: String,
    question: String,
    #[arg(long, default_value = "docs")]
    collection: String,
    /// Chunks to retrieve.
    #[arg(short, long, default_value_t = 5)]
    k: u32,
    /// Chat model (see `c0mpute chat models`); default: any served model.
    #[arg(long, short)]
    model: Option<String>,
    /// Embedding model, when the collection's chunks do not record one.
    #[arg(long)]
    embed_model: Option<String>,
    /// Print the retrieved chunks only.
    #[arg(long)]
    no_llm: bool,
    /// Answer through a worker over libp2p even when signed in to c0mpute.com
    /// (the default when not signed in).
    #[arg(long)]
    p2p: bool,
    /// Cap on the answer's tokens.
    #[arg(long, default_value_t = 800)]
    max_tokens: u32,
    /// Most you pay for one job (embedding, and the answer over p2p), in USD.
    #[arg(long, default_value_t = 0.01)]
    max_price: f64,
    #[arg(long, default_value_t = 300)]
    timeout_secs: u64,
    #[arg(long, env = "C0MPUTE_GATEWAY", default_value = DEFAULT_GATEWAY)]
    gateway: String,
}

// ---------------------------------------------------------------- chunking

/// Pieces of `text`, each at most `max` characters, cut at the coarsest
/// boundary that fits: paragraphs, then lines, then words, then characters.
/// Concatenated they give back `text` exactly.
fn units(text: &str, max: usize) -> Vec<&str> {
    fn hard_split<'a>(s: &'a str, max: usize, out: &mut Vec<&'a str>) {
        let mut start = 0;
        let mut n = 0;
        for (i, _) in s.char_indices() {
            if n == max {
                out.push(&s[start..i]);
                start = i;
                n = 0;
            }
            n += 1;
        }
        if start < s.len() {
            out.push(&s[start..]);
        }
    }
    let fits = |s: &str| s.chars().count() <= max;
    let mut out = Vec::new();
    for para in text.split_inclusive("\n\n") {
        if fits(para) {
            out.push(para);
            continue;
        }
        for line in para.split_inclusive('\n') {
            if fits(line) {
                out.push(line);
                continue;
            }
            for word in line.split_inclusive(' ') {
                if fits(word) {
                    out.push(word);
                } else {
                    hard_split(word, max, &mut out);
                }
            }
        }
    }
    out
}

/// The last `n` characters of `s`, started at a word boundary when there is
/// one (so an overlap does not begin mid-word).
fn tail(s: &str, n: usize) -> &str {
    let count = s.chars().count();
    if n == 0 || count == 0 {
        return "";
    }
    let start = s
        .char_indices()
        .nth(count.saturating_sub(n))
        .map_or(0, |(i, _)| i);
    let t = &s[start..];
    if start == 0 {
        return t;
    }
    match t.find(char::is_whitespace) {
        Some(ws) => t[ws..].trim_start(),
        None => t,
    }
}

/// Split `text` into chunks of at most `max_chars` characters on
/// paragraph/line/word boundaries, each chunk after the first starting with
/// up to `overlap` characters from the end of the one before. Whitespace-only
/// chunks are dropped; chunks are trimmed.
pub fn chunk_text(text: &str, max_chars: usize, overlap: usize) -> Vec<String> {
    let max = max_chars.max(1);
    let overlap = overlap.min(max / 2);
    let mut chunks = Vec::new();
    let mut cur = String::new();
    let mut cur_len = 0usize;
    // Whether `cur` holds anything beyond the overlap it was seeded with.
    let mut fresh = false;
    for u in units(text, max) {
        let ul = u.chars().count();
        if cur_len + ul > max && fresh {
            let done = std::mem::take(&mut cur);
            let t = tail(&done, overlap).to_string();
            if !done.trim().is_empty() {
                chunks.push(done.trim().to_string());
            }
            let tl = t.chars().count();
            if tl + ul <= max && !t.is_empty() {
                cur = t;
                cur_len = tl;
            } else {
                cur_len = 0;
            }
            fresh = false;
        } else if cur_len + ul > max {
            // Only overlap so far and it does not leave room: drop it.
            cur.clear();
            cur_len = 0;
        }
        cur.push_str(u);
        cur_len += ul;
        if !u.trim().is_empty() {
            fresh = true;
        }
    }
    if fresh && !cur.trim().is_empty() {
        chunks.push(cur.trim().to_string());
    }
    chunks
}

/// Stable id of chunk `index` of `path`: hex(blake3(path "\n" index))[..32].
pub fn chunk_id(path: &str, index: usize) -> String {
    let h = blake3::hash(format!("{path}\n{index}").as_bytes());
    h.to_hex()[..32].to_string()
}

/// Greedy batches over items of the given sizes: at most `max_count` items
/// and `max_bytes` (the sum of sizes) each. An item over `max_bytes` alone
/// gets a batch of its own.
pub fn batches(sizes: &[usize], max_count: usize, max_bytes: usize) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut bytes = 0;
    for (i, &s) in sizes.iter().enumerate() {
        if i > start && (i - start >= max_count || bytes + s > max_bytes) {
            out.push(start..i);
            start = i;
            bytes = 0;
        }
        bytes += s;
    }
    if start < sizes.len() {
        out.push(start..sizes.len());
    }
    out
}

/// `{"items":[...]}` bodies of at most `max_bytes` (and `max_items` items)
/// from already serialized items.
pub fn upsert_bodies(items: &[Vec<u8>], max_items: usize, max_bytes: usize) -> Vec<Vec<u8>> {
    const ENVELOPE: usize = r#"{"items":[]}"#.len();
    // Each item costs its bytes plus a comma.
    let sizes: Vec<usize> = items.iter().map(|i| i.len() + 1).collect();
    batches(&sizes, max_items, max_bytes.saturating_sub(ENVELOPE))
        .into_iter()
        .map(|r| {
            let mut body = Vec::with_capacity(sizes[r.clone()].iter().sum::<usize>() + ENVELOPE);
            body.extend_from_slice(br#"{"items":["#);
            for (n, i) in items[r].iter().enumerate() {
                if n > 0 {
                    body.push(b',');
                }
                body.extend_from_slice(i);
            }
            body.extend_from_slice(b"]}");
            body
        })
        .collect()
}

// ------------------------------------------------------------------ files

fn is_text_name(p: &Path) -> bool {
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        name.as_str(),
        "dockerfile" | "makefile" | "readme" | "license" | "changelog"
    ) {
        return true;
    }
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| TEXT_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
}

fn hidden(p: &Path) -> bool {
    p.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with('.') && n != "." && n != "..")
}

/// Text files under `paths`: given files as they are (if they read as text),
/// directories walked for text extensions. Sorted, deduplicated.
pub fn collect_files(paths: &[PathBuf]) -> Result<Vec<PathBuf>> {
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
        let mut entries: Vec<_> = std::fs::read_dir(dir)
            .with_context(|| format!("read {}", dir.display()))?
            .flatten()
            .collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let p = e.path();
            if hidden(&p) {
                continue;
            }
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                let name = e.file_name();
                if !SKIP_DIRS.contains(&name.to_string_lossy().as_ref()) {
                    walk(&p, out)?;
                }
            } else if ft.is_file() && is_text_name(&p) {
                out.push(p);
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    for p in paths {
        let meta = std::fs::metadata(p).with_context(|| format!("{}", p.display()))?;
        if meta.is_dir() {
            walk(p, &mut out)?;
        } else {
            out.push(p.clone());
        }
    }
    out.sort();
    out.dedup();
    Ok(out)
}

/// The file as UTF-8 text, or None for binary, non-UTF-8 or oversized files.
fn read_text(p: &Path) -> Option<String> {
    if std::fs::metadata(p).ok()?.len() > MAX_FILE_BYTES {
        return None;
    }
    let bytes = std::fs::read(p).ok()?;
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

// ------------------------------------------------------------- the network

/// One buyer node for the command's jobs.
struct Net {
    bridge: c0mpute_core::jobs_gateway::JobsBridge,
    spent: f64,
}

impl Net {
    async fn boot(max_price: f64) -> Result<Self> {
        let sup = c0mpute_core::Supervisor::boot_buyer(c0mpute_core::Config::default()).await?;
        // Any token: the bridge's HTTP side is never mounted here.
        let token: String = std::iter::repeat_n('x', 32).collect();
        let bridge = c0mpute_core::jobs_gateway::JobsBridge::new(
            sup.libp2p,
            sup.store,
            token,
            max_price,
            Vec::new(),
        )?;
        // Let the swarm reach peers before the first auction.
        tokio::time::sleep(Duration::from_secs(5)).await;
        Ok(Self { bridge, spent: 0.0 })
    }

    async fn embed(&mut self, model: &embed::Model, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        let spec = json!({"v": 1, "model": model.slug, "texts": texts});
        embed::parse_spec(&spec).map_err(anyhow::Error::msg)?;
        let r = self
            .bridge
            .submit_once(embed::WORKLOAD, spec, Duration::from_secs(300))
            .await
            .context("no worker embedded the batch (none serving embed.text for this model, or all over --max-price)")?;
        self.spent += r["price"].as_f64().unwrap_or(0.0);
        let res = r.get("result").unwrap_or(&r);
        if res["ok"] == json!(false) {
            bail!(
                "the embedding worker failed: {}",
                res["error"].as_str().unwrap_or("?")
            );
        }
        let vectors: Vec<Vec<f32>> = serde_json::from_value(res["vectors"].clone())
            .context("embedding result has no vectors")?;
        if vectors.len() != texts.len() {
            bail!("{} vectors for {} texts", vectors.len(), texts.len());
        }
        Ok(vectors)
    }

    async fn answer(
        &mut self,
        model: Option<&str>,
        messages: &[Value],
        max_tokens: u32,
        timeout: Duration,
    ) -> Result<String> {
        let mut spec = json!({"v": 1, "messages": messages, "max_tokens": max_tokens.clamp(1, inference::MAX_TOKENS), "temperature": ANSWER_TEMPERATURE});
        if let Some(m) = model {
            spec["model"] = json!(m);
        }
        inference::parse_spec(&spec).map_err(anyhow::Error::msg)?;
        let r = self
            .bridge
            .submit_once(inference::WORKLOAD, spec, timeout)
            .await
            .context("no worker answered (none serving infernet.inference for this model, or all over --max-price)")?;
        self.spent += r["price"].as_f64().unwrap_or(0.0);
        let v = r.get("result").unwrap_or(&r);
        if v["ok"] != json!(true) {
            bail!(
                "the worker could not answer: {}",
                v["error"].as_str().unwrap_or("?")
            );
        }
        Ok(v["text"].as_str().unwrap_or_default().to_string())
    }
}

/// An answer through c0mpute.com with the signed-in key (`c0mpute chat`'s
/// default route), non-streaming.
async fn answer_signed_in(
    key: &str,
    model: Option<&str>,
    messages: &[Value],
    max_tokens: u32,
) -> Result<String> {
    let url = crate::ai_chat::base_url(None);
    let mut body = json!({"messages": messages, "stream": false, "max_tokens": max_tokens, "temperature": ANSWER_TEMPERATURE});
    if let Some(m) = model {
        body["model"] = json!(m);
    }
    let res = crate::ai_chat::client()?
        .post(format!("{url}/api/v1/chat/completions"))
        .bearer_auth(key)
        .json(&body)
        .timeout(Duration::from_secs(600))
        .send()
        .await
        .with_context(|| format!("could not reach {url}"))?;
    let status = res.status();
    let text = res.text().await?;
    if !status.is_success() {
        return Err(crate::ai_chat::api_error(status, &text));
    }
    let v: Value = serde_json::from_str(&text).context("bad response from c0mpute.com")?;
    Ok(v.pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string())
}

// ---------------------------------------------------------------- helpers

fn check_collection(name: &str) -> Result<()> {
    let ok = name.len() <= 41
        && name.chars().next().is_some_and(|c| c.is_ascii_lowercase())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
    if !ok {
        bail!(
            "collection names are lowercase letters, digits and _, starting with a letter, at most 41 characters"
        );
    }
    Ok(())
}

fn resolve_model(name: &str) -> Result<&'static embed::Model> {
    embed::resolve_model(Some(name)).with_context(|| {
        let known: Vec<&str> = embed::MODELS.iter().map(|m| m.slug).collect();
        format!(
            "unknown embedding model {name}; known: {}",
            known.join(", ")
        )
    })
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The embedding model a collection was built with: `--embed-model`, else
/// what its chunks record, else the known model with the collection's dims.
async fn collection_model(
    conn: &DbConn,
    collection: &str,
    flag: Option<&str>,
) -> Result<&'static embed::Model> {
    if let Some(m) = flag {
        return resolve_model(m);
    }
    let q = format!(
        "SELECT m->>'model' AS model FROM (SELECT {META} AS m FROM \"vec_{collection}\") s \
         WHERE m->>'model' IS NOT NULL LIMIT 1"
    );
    match conn.sql(&q, &[]).await {
        Ok(v) => {
            if let Some(m) = v.pointer("/rows/0/model").and_then(Value::as_str) {
                return resolve_model(m);
            }
        }
        Err(e) if format!("{e:#}").contains("does not exist") => {
            bail!(
                "{} has no collection {collection} (c0mpute rag ingest first)",
                conn.base
            )
        }
        Err(e) => return Err(e),
    }
    let cols = conn.get("/v1/collections").await?;
    let dim = cols["collections"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|c| c["name"] == json!(collection))
        .and_then(|c| c["dim"].as_u64())
        .with_context(|| format!("no collection {collection}"))?;
    embed::MODELS
        .iter()
        .find(|m| m.dims as u64 == dim)
        .with_context(|| format!("collection {collection} has {dim}-dim vectors from an unknown model: pass --embed-model"))
}

/// A chunk found by a query.
#[derive(Debug, Clone)]
pub struct Source {
    pub path: String,
    pub chunk: String,
    pub text: String,
    pub distance: f64,
}

fn sources_of(v: &Value) -> Vec<Source> {
    v["matches"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|m| {
            // Older templates hand metadata back as a JSON string.
            let meta = match &m["metadata"] {
                Value::String(s) => serde_json::from_str(s).unwrap_or(Value::Null),
                other => other.clone(),
            };
            Source {
                path: meta["path"].as_str().unwrap_or("?").to_string(),
                chunk: match &meta["chunk"] {
                    Value::Null => m["id"].as_str().unwrap_or("").to_string(),
                    c => c.to_string(),
                },
                text: m["text"].as_str().unwrap_or("").to_string(),
                distance: m["distance"]
                    .as_f64()
                    .or_else(|| m["distance"].as_str().and_then(|s| s.parse().ok()))
                    .unwrap_or(f64::NAN),
            }
        })
        .collect()
}

/// The chat messages that ask for an answer from numbered sources.
pub fn rag_messages(question: &str, sources: &[Source]) -> Vec<Value> {
    let mut ctx = String::new();
    for (i, s) in sources.iter().enumerate() {
        ctx.push_str(&format!(
            "[{}] {}#{}\n{}\n\n",
            i + 1,
            s.path,
            s.chunk,
            s.text.trim()
        ));
    }
    vec![
        json!({"role": "system", "content":
            "Answer the question using only the numbered sources provided. Cite the sources you use \
             inline with their numbers in square brackets, like [1] or [2][3]. If the sources do not \
             contain the answer, say that they do not, and do not make one up. Be concise."}),
        json!({"role": "user", "content": format!("Sources:\n\n{ctx}Question: {question}")}),
    ]
}

fn print_sources(sources: &[Source]) {
    for (i, s) in sources.iter().enumerate() {
        println!(
            "[{}] {}#{}  (distance {:.4})",
            i + 1,
            s.path,
            s.chunk,
            s.distance
        );
    }
}

// -------------------------------------------------------------------- run

pub async fn run(cmd: RagCmd) -> Result<()> {
    match cmd {
        RagCmd::Ingest {
            db,
            paths,
            collection,
            model,
            chunk_chars,
            overlap,
            max_price,
            gateway,
        } => {
            ingest(
                db,
                paths,
                collection,
                model,
                chunk_chars,
                overlap,
                max_price,
                gateway,
            )
            .await
        }
        RagCmd::Ask(a) => ask(a).await,
        RagCmd::Search {
            db,
            text,
            collection,
            k,
            embed_model,
            max_price,
            gateway,
        } => {
            ask(AskArgs {
                db,
                question: text,
                collection,
                k,
                model: None,
                embed_model,
                no_llm: true,
                p2p: false,
                max_tokens: 800,
                max_price,
                timeout_secs: 300,
                gateway,
            })
            .await
        }
    }
}

struct Chunk {
    path: String,
    index: usize,
    text: String,
}

#[allow(clippy::too_many_arguments)]
async fn ingest(
    db: String,
    paths: Vec<PathBuf>,
    collection: String,
    model: String,
    chunk_chars: usize,
    overlap: usize,
    max_price: f64,
    gateway: String,
) -> Result<()> {
    check_collection(&collection)?;
    let model = resolve_model(&model)?;
    let chunk_chars = chunk_chars.clamp(200, embed::MAX_TEXT_CHARS);
    let conn = DbConn::open(&db, &gateway)?;
    let files = collect_files(&paths)?;
    let mut chunks = Vec::new();
    // (path, chunk count) for pruning chunks past a file's new end.
    let mut counts = Vec::new();
    let (mut skipped, mut chars) = (0usize, 0usize);
    for f in &files {
        let Some(text) = read_text(f) else {
            skipped += 1;
            continue;
        };
        let path = f.display().to_string();
        let parts = chunk_text(&text, chunk_chars, overlap);
        chars += text.chars().count();
        counts.push(json!({"path": path, "n": parts.len()}));
        chunks.extend(parts.into_iter().enumerate().map(|(index, text)| Chunk {
            path: path.clone(),
            index,
            text,
        }));
    }
    eprintln!(
        "{} files ({} skipped as binary/large), {} chars, {} chunks; embedding with {} ({} dims)",
        counts.len(),
        skipped,
        chars,
        chunks.len(),
        model.slug,
        model.dims
    );
    let mut net = Net::boot(max_price).await?;
    let ingested_at = now_secs();
    let sizes: Vec<usize> = chunks
        .iter()
        .map(|c| serde_json::to_string(&c.text).map_or(c.text.len(), |s| s.len()) + 1)
        .collect();
    let (mut embedded, mut upserted) = (0usize, 0usize);
    for r in batches(&sizes, EMBED_BATCH_TEXTS, EMBED_BATCH_BYTES) {
        let batch = &chunks[r];
        let texts: Vec<String> = batch.iter().map(|c| c.text.clone()).collect();
        let vectors = net.embed(model, &texts).await?;
        embedded += batch.len();
        let items: Vec<Vec<u8>> = batch
            .iter()
            .zip(vectors)
            .map(|(c, v)| {
                serde_json::to_vec(&json!({
                    "id": chunk_id(&c.path, c.index),
                    "vector": v,
                    "text": c.text,
                    "metadata": {"path": c.path, "chunk": c.index, "model": model.slug, "ingested_at": ingested_at},
                }))
            })
            .collect::<std::result::Result<_, _>>()?;
        for body in upsert_bodies(&items, UPSERT_MAX_ITEMS, UPSERT_MAX_BYTES) {
            let v = conn
                .post_raw(&format!("/v1/collections/{collection}/upsert"), body)
                .await?;
            upserted += v["upserted"].as_u64().unwrap_or(0) as usize;
        }
        eprintln!(
            "  embedded {embedded}/{}  upserted {upserted}",
            chunks.len()
        );
    }
    // Chunks a file no longer has (it got shorter since the last ingest).
    let mut pruned = 0u64;
    if !chunks.is_empty() {
        let q = format!(
            "DELETE FROM \"vec_{collection}\" t USING jsonb_to_recordset($1::text::jsonb) AS x(path text, n int) \
             WHERE ({TMETA})->>'path' = x.path AND (({TMETA})->>'chunk')::int >= x.n"
        );
        for part in counts.chunks(2000) {
            let v = conn.sql(&q, &[json!(serde_json::to_string(part)?)]).await?;
            pruned += v["count"].as_u64().unwrap_or(0);
        }
    }
    println!(
        "ingested {} files, {} chunks into {}/{collection} ({} upserted, {} stale chunks pruned), ${:.4} spent",
        counts.len(),
        chunks.len(),
        db,
        upserted,
        pruned,
        net.spent
    );
    Ok(())
}

async fn ask(a: AskArgs) -> Result<()> {
    check_collection(&a.collection)?;
    if a.question.trim().is_empty() {
        bail!("give a question");
    }
    let conn = DbConn::open(&a.db, &a.gateway)?;
    let model = collection_model(&conn, &a.collection, a.embed_model.as_deref()).await?;
    let mut net = Net::boot(a.max_price).await?;
    let mut q = a.question.clone();
    if q.chars().count() > embed::MAX_TEXT_CHARS {
        q = q.chars().take(embed::MAX_TEXT_CHARS).collect();
    }
    let vector = net
        .embed(model, &[q])
        .await?
        .pop()
        .context("no vector for the question")?;
    let v = conn
        .post(
            &format!("/v1/collections/{}/query", a.collection),
            &json!({"vector": vector, "k": a.k.clamp(1, 100)}),
        )
        .await?;
    let sources = sources_of(&v);
    if sources.is_empty() {
        println!("no matches in {}", a.collection);
        return Ok(());
    }
    if a.no_llm {
        for (i, s) in sources.iter().enumerate() {
            println!(
                "[{}] {}#{}  (distance {:.4})",
                i + 1,
                s.path,
                s.chunk,
                s.distance
            );
            let preview: String = s.text.chars().take(300).collect();
            println!("    {}", preview.replace('\n', "\n    "));
            println!();
        }
        return Ok(());
    }
    let messages = rag_messages(&a.question, &sources);
    let key = crate::ai_chat::api_key();
    let answer = match key {
        Some(k) if !a.p2p => {
            answer_signed_in(&k, a.model.as_deref(), &messages, a.max_tokens).await?
        }
        _ => {
            net.answer(
                a.model.as_deref(),
                &messages,
                a.max_tokens,
                Duration::from_secs(a.timeout_secs.clamp(10, 900)),
            )
            .await?
        }
    };
    println!("{}", answer.trim());
    println!();
    println!("Sources:");
    print_sources(&sources);
    if net.spent > 0.0 {
        eprintln!("(${:.4} spent on c0mpute jobs)", net.spent);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn para(word: &str, n: usize) -> String {
        vec![word; n].join(" ")
    }

    #[test]
    fn chunks_fit_and_split_on_paragraphs() {
        // Two paragraphs of ~600 chars each; 1000 fits one, not both.
        let a = para("alpha", 100);
        let b = para("bravo", 100);
        let text = format!("{a}\n\n{b}\n");
        let chunks = chunk_text(&text, 1000, 0);
        assert_eq!(
            chunks,
            vec![a.clone(), b.clone()],
            "cut at the paragraph boundary"
        );
        // Everything fits in one chunk.
        assert_eq!(chunk_text(&text, 5000, 200), vec![text.trim().to_string()]);
    }

    #[test]
    fn chunks_never_exceed_the_max_and_cover_every_word() {
        let mut text = String::new();
        for i in 0..40 {
            text.push_str(&format!("line {i} {}\n", para("w", i % 17)));
            if i % 7 == 0 {
                text.push('\n');
            }
        }
        text.push_str(&"x".repeat(950)); // one word longer than a chunk
        for (max, overlap) in [(200usize, 50usize), (300, 0), (250, 200)] {
            let chunks = chunk_text(&text, max, overlap);
            assert!(chunks.len() > 2);
            for c in &chunks {
                assert!(
                    c.chars().count() <= max,
                    "chunk of {} > {max}",
                    c.chars().count()
                );
                assert!(!c.trim().is_empty());
            }
            let joined = chunks.join(" ");
            for i in 0..40 {
                assert!(
                    joined.contains(&format!("line {i} ")),
                    "line {i} lost (max {max})"
                );
            }
            assert!(joined.matches('x').count() >= 950);
        }
    }

    #[test]
    fn chunks_overlap_by_the_tail_of_the_previous_one() {
        let text: String = (0..200)
            .map(|i| format!("sentence number {i}.\n"))
            .collect();
        let chunks = chunk_text(&text, 300, 60);
        assert!(chunks.len() > 5);
        for w in chunks.windows(2) {
            // The next chunk starts with text from the end of this one.
            let head: String = w[1].chars().take(20).collect();
            assert!(w[0].contains(&head), "{head:?} not in the previous chunk");
            // ...from its last stretch: the overlap is (part of) its tail.
            let end: String = w[0]
                .chars()
                .skip(w[0].chars().count().saturating_sub(80))
                .collect();
            assert!(
                end.contains(w[1].lines().next().unwrap()),
                "overlap comes from the end"
            );
        }
        // No overlap: chunks are disjoint and in order.
        let plain = chunk_text(&text, 300, 0);
        let rejoined = plain.join("\n");
        assert_eq!(rejoined.matches("sentence").count(), 200);
    }

    #[test]
    fn overlap_starts_on_a_word_boundary() {
        assert_eq!(tail("hello wonderful world", 8), "world");
        assert_eq!(tail("abc", 10), "abc");
        assert_eq!(tail("abc", 0), "");
        assert_eq!(tail("ééé ààà", 4), "ààà");
    }

    #[test]
    fn units_reassemble_the_text_and_respect_the_max() {
        let text = "one two\n\nthree\nfour five six seven eight\n\nééééééééééééééé";
        for max in [3, 5, 8, 100] {
            let u = units(text, max);
            assert_eq!(u.concat(), text);
            assert!(u.iter().all(|s| s.chars().count() <= max));
        }
    }

    #[test]
    fn empty_text_has_no_chunks() {
        assert!(chunk_text("", 100, 10).is_empty());
        assert!(chunk_text("\n\n   \n", 100, 10).is_empty());
    }

    #[test]
    fn chunk_ids_are_stable_and_distinct() {
        let a = chunk_id("docs/a.md", 0);
        assert_eq!(a, chunk_id("docs/a.md", 0));
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(a, blake3::hash(b"docs/a.md\n0").to_hex()[..32].to_string());
        assert_ne!(a, chunk_id("docs/a.md", 1));
        assert_ne!(a, chunk_id("docs/b.md", 0));
        // The separator keeps "a" + "10" apart from "a1" + "0".
        assert_ne!(chunk_id("a", 10), chunk_id("a1", 0));
    }

    #[test]
    fn batches_respect_count_and_bytes() {
        assert!(batches(&[], 10, 100).is_empty());
        assert_eq!(batches(&[10; 5], 2, 1000), vec![0..2, 2..4, 4..5]);
        assert_eq!(batches(&[40, 40, 40, 10], 10, 100), vec![0..2, 2..4]);
        // An oversized item stands alone.
        assert_eq!(batches(&[10, 500, 10], 10, 100), vec![0..1, 1..2, 2..3]);
    }

    #[test]
    fn upsert_bodies_stay_under_the_byte_cap_and_parse() {
        let item = |i: usize| {
            serde_json::to_vec(&json!({
                "id": chunk_id("f", i),
                "vector": vec![0.123_456_78f32; 384],
                "text": "t".repeat(1500),
                "metadata": {"path": "f", "chunk": i, "model": "bge-small-en-v1.5", "ingested_at": 1},
            }))
            .unwrap()
        };
        let items: Vec<Vec<u8>> = (0..300).map(item).collect();
        let bodies = upsert_bodies(&items, UPSERT_MAX_ITEMS, UPSERT_MAX_BYTES);
        assert!(bodies.len() > 1);
        let mut total = 0;
        for b in &bodies {
            assert!(b.len() <= UPSERT_MAX_BYTES, "{} bytes", b.len());
            let v: Value = serde_json::from_slice(b).unwrap();
            let n = v["items"].as_array().unwrap().len();
            assert!((1..=UPSERT_MAX_ITEMS).contains(&n));
            total += n;
        }
        assert_eq!(total, 300);
        // The item count cap applies too.
        let small: Vec<Vec<u8>> = (0..600).map(|i| format!("{i}").into_bytes()).collect();
        let bodies = upsert_bodies(&small, UPSERT_MAX_ITEMS, UPSERT_MAX_BYTES);
        assert_eq!(bodies.len(), 3);
    }

    #[test]
    fn collection_names_match_the_server() {
        assert!(check_collection("docs").is_ok());
        assert!(check_collection("my_docs2").is_ok());
        for bad in ["", "Docs", "2docs", "my-docs", &"a".repeat(42)] {
            assert!(check_collection(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn files_are_collected_skipping_hidden_vendor_and_binary() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        std::fs::create_dir_all(p.join("docs/sub")).unwrap();
        std::fs::create_dir_all(p.join(".git")).unwrap();
        std::fs::create_dir_all(p.join("node_modules/x")).unwrap();
        std::fs::write(p.join("docs/a.md"), "# a").unwrap();
        std::fs::write(p.join("docs/sub/b.rs"), "fn b() {}").unwrap();
        std::fs::write(p.join("docs/img.png"), [0u8, 1, 2]).unwrap();
        std::fs::write(p.join("docs/.hidden.md"), "x").unwrap();
        std::fs::write(p.join(".git/config.md"), "x").unwrap();
        std::fs::write(p.join("node_modules/x/c.md"), "x").unwrap();
        std::fs::write(p.join("bin.txt"), [b'a', 0, b'b']).unwrap();
        let files = collect_files(&[p.to_path_buf()]).unwrap();
        let rel: Vec<String> = files
            .iter()
            .map(|f| f.strip_prefix(p).unwrap().display().to_string())
            .collect();
        assert_eq!(rel, vec!["bin.txt", "docs/a.md", "docs/sub/b.rs"]);
        assert!(
            read_text(&p.join("bin.txt")).is_none(),
            "NUL bytes mean binary"
        );
        assert_eq!(read_text(&p.join("docs/a.md")).as_deref(), Some("# a"));
    }

    #[test]
    fn prompt_numbers_the_sources() {
        let s = vec![
            Source {
                path: "a.md".into(),
                chunk: "0".into(),
                text: "Alpha.".into(),
                distance: 0.1,
            },
            Source {
                path: "b.md".into(),
                chunk: "3".into(),
                text: "Bravo.".into(),
                distance: 0.2,
            },
        ];
        let m = rag_messages("what?", &s);
        assert_eq!(m.len(), 2);
        let user = m[1]["content"].as_str().unwrap();
        assert!(user.contains("[1] a.md#0\nAlpha."));
        assert!(user.contains("[2] b.md#3\nBravo."));
        assert!(user.ends_with("Question: what?"));
        assert!(m[0]["content"].as_str().unwrap().contains("[1]"));
        assert!(inference::parse_spec(&json!({"v": 1, "messages": m})).is_ok());
    }

    #[test]
    fn sources_read_query_matches() {
        let v = json!({"matches": [
            {"id": "x", "text": "t", "metadata": {"path": "a.md", "chunk": 2}, "distance": 0.25},
            {"id": "y", "text": "u", "metadata": {}, "distance": "0.5"},
            {"id": "z", "text": "v", "metadata": "{\"path\":\"c.md\",\"chunk\":1}", "distance": 0.75}
        ]});
        let s = sources_of(&v);
        assert_eq!(
            (s[0].path.as_str(), s[0].chunk.as_str(), s[0].distance),
            ("a.md", "2", 0.25)
        );
        assert_eq!(
            (s[1].path.as_str(), s[1].chunk.as_str(), s[1].distance),
            ("?", "y", 0.5)
        );
        assert_eq!(
            (s[2].path.as_str(), s[2].chunk.as_str()),
            ("c.md", "1"),
            "metadata handed back as a JSON string"
        );
    }
}
