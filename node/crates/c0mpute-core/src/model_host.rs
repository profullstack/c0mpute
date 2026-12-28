//! `models.encode`, `models.score`, `models.load`: c0mpute hosts the open
//! models of its catalog (c0mpute.com/models) itself (DIP 0058).
//!
//! The catalog (`models_catalog.json`, compiled in) lists every model c0mpute
//! sells, its family and the phase that serves it. Phase 1 serves three
//! families on CPU with one runtime: dense text embeddings
//! (SentenceTransformer), rerankers / cross-encoders (CrossEncoder) and sparse
//! SPLADE encoders (SparseEncoder), all from `sentence-transformers` in a
//! per-user virtualenv (pinned versions, CPU torch). Models whose repository
//! needs `trust_remote_code` are refused: a node never runs a model repo's
//! own Python.
//!
//! **Weights live on c0mpute storage.** A maintainer mirrors a model once
//! (`c0mpute models mirror <id>`): the snapshot is published as a hosting
//! site (the network keeps three copies, every gateway serves it) and each
//! file's blake3 is committed in `models_mirrors.json`. A node downloads the
//! files from a gateway (`/s/<site>/<path>`) and checks every one against
//! its committed hash before loading it. A model with no mirror yet (or
//! whose mirror no gateway can serve) falls back to Hugging Face at a pinned
//! revision, and its status says so.
//!
//! **Runtime.** One long-lived Python process ([`model_worker.py`]) holds the
//! warm models; the node speaks JSON lines to it. Per model the node tracks
//! cold / cached (weights on disk) / loading (with download progress) /
//! warm, keeps a small default warm set, and unloads the least recently used
//! warm models to stay under a RAM cap. A model too big for that cap is
//! refused with the reason. The node gossips its model states and its free
//! RAM / disk on [`STATE_TOPIC`]; the jobs bridge uses that to pick which
//! node installs a model (see [`select_node`]) and to route calls to the
//! nodes that hold it warm.
//!
//! On by default in the >= 8 GiB tier of default roles; opt out with
//! `C0MPUTE_MODELS=0` or `[models] enabled = false`.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use c0mpute_net::Libp2pNetwork;
use c0mpute_net::topics::JobStatus;
use c0mpute_store::ChunkStore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::runner::{AcceptedJob, WorkerLoad, publish_receipt};

pub const WORKLOAD_ENCODE: &str = "models.encode";
pub const WORKLOAD_SCORE: &str = "models.score";
/// Download and load a model on this node without running it (c0mpute.com's
/// `POST /v1/models/{id}/load`; the bridge picks the node). Answers once the
/// model is warm.
pub const WORKLOAD_LOAD: &str = "models.load";
/// Spans (GLiNER) or labels (zero-shot) found in texts.
pub const WORKLOAD_EXTRACT: &str = "models.extract";
/// A task model (background removal, upscaling, 3D, speakers, ...) on one input.
pub const WORKLOAD_RUN: &str = "models.run";
pub const WORKLOADS: &[&str] = &[
    WORKLOAD_ENCODE,
    WORKLOAD_SCORE,
    WORKLOAD_EXTRACT,
    WORKLOAD_RUN,
    WORKLOAD_LOAD,
];
/// Gossip topic: each model-host node's model states, free RAM and disk.
pub const STATE_TOPIC: &str = "c0mpute/models/state/1";
/// Capability tag: this node runs the model host runtime.
pub const ROLE_TAG: &str = "c0mpute:role:model-host";
/// Prefix of the per-task tags (`c0mpute:models:task:encode`, ...).
pub const TASK_TAG_PREFIX: &str = "c0mpute:models:task:";
/// Per-model tags in the capability ad (non-cold models only).
pub const WARM_TAG_PREFIX: &str = "c0mpute:models:warm:";
pub const CACHED_TAG_PREFIX: &str = "c0mpute:models:cached:";

/// Kept warm on every model-host node that has the room: one small
/// embedder and one small reranker, so common calls never cold-start.
pub const DEFAULT_WARM: &[&str] = &[
    "sentence-transformers/all-MiniLM-L6-v2",
    "Alibaba-NLP/gte-reranker-modernbert-base",
];

/// Kept warm too on a node that is set up for task models, smallest first,
/// each only where it fits beside everything already loaded: a caller waits
/// seconds for these, and minutes for one that has to load first.
pub const TASK_WARM: &[&str] = &[
    "PekingU/rtdetr_v2_r18vd",
    "autogluon/chronos-2-small",
    "csukuangfj/sherpa-onnx-pyannote-segmentation-3-0",
    "caidas/swin2SR-classical-sr-x2-64",
    "stabilityai/TripoSR",
    "onnx-community/BiRefNet_lite-ONNX",
];

/// Pinned runtime. torch comes from the CPU wheel index on Linux.
pub const TORCH: &str = "torch==2.9.1";
pub const TORCH_CPU_INDEX: &str = "https://download.pytorch.org/whl/cpu";
pub const PACKAGES: &[&str] = &[
    "sentence-transformers==5.1.2",
    "transformers==4.57.1",
    "safetensors==0.6.2",
    "gliner==0.2.30",
    "gliclass==0.1.16",
    "gliner2==2.2.0",
    "peft==0.22.0",
    "sentencepiece==0.2.3",
    "protobuf==7.37.0",
];

/// The task models' own virtualenv, built in the background once the text one works.
pub const TASK_PACKAGES: &[&str] = &[
    "transformers==4.57.1",
    "safetensors==0.6.2",
    "numpy==2.5.5",
    "onnxruntime==1.32.0",
    "pillow==13.0.0",
    "chronos-forecasting==2.3.2",
    "sherpa-onnx==2.0.4",
    "trimesh==5.2.6",
    "PyMCubes==0.1.6",
    "imageio-ffmpeg==0.8.2",
];

pub const MAX_ENCODE_ITEMS: usize = 256;
pub const MAX_SCORE_ITEMS: usize = 1000;
pub const MAX_EXTRACT_ITEMS: usize = 32;
pub const MAX_LABELS: usize = 50;
pub const MAX_LABEL_CHARS: usize = 200;
pub const MAX_TEXT_CHARS: usize = 32_768;
/// 256 x 1024 dims as JSON is ~5 MB; sparse rows are smaller.
pub const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;
/// A job's budget on the worker: a cold model downloads first.
/// Files at least this big are fetched over several connections at once.
const RANGED_MIN: u64 = 32 * MIB;
const RANGE_BYTES: u64 = 8 * MIB;
const RANGE_CONNECTIONS: usize = 6;
/// A download slower than this, measured over [`SLOW_WINDOW_MS`], moves to another node.
const SLOW_BYTES_PER_S: u64 = 150 * 1024;
const SLOW_WINDOW_MS: u64 = 60_000;
/// How long a node that was too slow, or failed, is passed over for that model.
const AVOID_TTL_MS: u64 = 30 * 60_000;

const JOB_TIMEOUT: Duration = Duration::from_secs(14 * 60);
/// One call into the Python worker (a load reads up to a few GB).
const CALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(45 * 60);
/// In the background nobody waits: a slow link gets the time it needs.
const TASK_INSTALL_TIMEOUT: Duration = Duration::from_secs(6 * 60 * 60);
const RETRY_BACKOFF: Duration = Duration::from_secs(6 * 60 * 60);
/// Free RAM a node keeps beside a model it loads.
pub const RAM_MARGIN: u64 = 2 * GIB;
/// Free disk a node keeps beside the weights it downloads: the 20 GiB every
/// c0mpute node leaves free, the same reserve storage and hosting stop at.
pub const DISK_MARGIN: u64 = c0mpute_store::DEFAULT_MIN_FREE_BYTES;
const GIB: u64 = 1024 * 1024 * 1024;
const MIB: u64 = 1024 * 1024;
/// How long a failed load is reported before the model shows cold again.
const ERROR_TTL: Duration = Duration::from_secs(120);

const CATALOG_JSON: &str = include_str!("models_catalog.json");
const MIRRORS_JSON: &str = include_str!("models_mirrors.json");
const WORKER: &str = include_str!("model_worker.py");
const TASK_WORKER: &str = include_str!("task_worker.py");

// ─── catalog ─────────────────────────────────────────────────────────────

/// What a caller asks a model to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Task {
    Encode,
    Score,
    /// Extraction: GLiNER spans, zero-shot labels (OCR, detection, speech later).
    Extract,
    /// A task model: an image, a sound or numbers in, a file or a list out.
    Run,
}

impl Task {
    /// The tasks this release serves.
    pub const SERVED: [Task; 4] = [Task::Encode, Task::Score, Task::Extract, Task::Run];

    pub fn name(self) -> &'static str {
        match self {
            Task::Encode => "encode",
            Task::Score => "score",
            Task::Extract => "extract",
            Task::Run => "run",
        }
    }

    pub fn workload(self) -> &'static str {
        match self {
            Task::Encode => WORKLOAD_ENCODE,
            Task::Score => WORKLOAD_SCORE,
            Task::Extract => WORKLOAD_EXTRACT,
            Task::Run => WORKLOAD_RUN,
        }
    }

    pub fn from_workload(workload: &str) -> Option<Task> {
        Task::SERVED.into_iter().find(|t| t.workload() == workload)
    }

    pub fn tag(self) -> String {
        format!("{TASK_TAG_PREFIX}{}", self.name())
    }

    fn max_items(self) -> usize {
        match self {
            Task::Score => MAX_SCORE_ITEMS,
            Task::Extract => MAX_EXTRACT_ITEMS,
            _ => MAX_ENCODE_ITEMS,
        }
    }
}

/// A model family: what runtime serves it, and in which phase.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Family {
    Dense,
    Rerank,
    Sparse,
    Colbert,
    Image,
    Gliner,
    ZeroShot,
    VisualDocument,
    Detection,
    Ocr,
    Speech,
    /// Background removal.
    Cutout,
    Upscale,
    /// Boxes around everyday objects.
    Detect,
    /// A photo to a 3D model.
    Mesh,
    /// Who speaks when.
    Diarize,
    Forecast,
}

impl Family {
    /// The DIP 0058 phase that serves this family.
    pub fn phase(self) -> u8 {
        match self {
            Family::Dense | Family::Rerank | Family::Sparse => 1,
            Family::Colbert | Family::Image | Family::Gliner | Family::ZeroShot => 2,
            Family::VisualDocument | Family::Detection | Family::Ocr | Family::Speech => 3,
            Family::Cutout
            | Family::Upscale
            | Family::Detect
            | Family::Mesh
            | Family::Diarize
            | Family::Forecast => 4,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Family::Dense => "dense",
            Family::Rerank => "rerank",
            Family::Sparse => "sparse",
            Family::Colbert => "colbert",
            Family::Image => "image",
            Family::Gliner => "gliner",
            Family::ZeroShot => "zero-shot",
            Family::VisualDocument => "visual-document",
            Family::Detection => "detection",
            Family::Ocr => "ocr",
            Family::Speech => "speech",
            Family::Cutout => "cutout",
            Family::Upscale => "upscale",
            Family::Detect => "detect",
            Family::Mesh => "mesh",
            Family::Diarize => "diarize",
            Family::Forecast => "forecast",
        }
    }

    /// Served by this release's runtime.
    pub fn built(self) -> bool {
        self.phase() == 1
            || self.is_task()
            || matches!(self, Family::Colbert | Family::Gliner | Family::ZeroShot)
    }

    /// Run by the task worker (`task_worker.py`), not the text one.
    pub fn is_task(self) -> bool {
        self.phase() == 4
    }
}

/// One file of a model that names its files instead of taking the whole repo.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct ModelFile {
    pub path: String,
    /// The Hugging Face commit it is taken from.
    pub revision: String,
    /// Another repository than the model's.
    #[serde(default)]
    pub hf: Option<String>,
    /// The name it gets on disk, when not `path`.
    #[serde(default, rename = "as")]
    pub to: Option<String>,
}

/// A catalog model.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Model {
    /// The id a call names (and the URL path uses).
    pub id: String,
    /// The Hugging Face repository the weights were first published in.
    pub hf: String,
    pub license: String,
    pub tasks: Vec<Task>,
    pub family: Family,
    /// Bytes of the files a node downloads (the weights in one format, the
    /// tokenizer and configs).
    #[serde(default)]
    pub bytes: u64,
    /// Why this model is not hosted even though its family is (for example
    /// it needs `trust_remote_code`). Shown on /models.
    #[serde(default)]
    pub refused: Option<String>,
    /// Exactly these files, each at its commit. Empty: what [`wanted_files`] picks.
    #[serde(default)]
    pub files: Vec<ModelFile>,
}

impl Model {
    pub fn serves(&self, task: Task) -> bool {
        self.tasks.contains(&task)
    }

    /// Whether this release hosts the model, or why not.
    pub fn hostable(&self) -> std::result::Result<(), String> {
        if let Some(r) = &self.refused {
            return Err(format!("{} is not hosted: {r}", self.id));
        }
        if !self.family.built() {
            return Err(format!(
                "{} is a {} model; c0mpute hosts that family from phase {} (coming soon)",
                self.id,
                self.family.name(),
                self.family.phase()
            ));
        }
        Ok(())
    }

    /// RAM the model takes once loaded: its weights as fp32 in memory plus
    /// the runtime's working set for a batch (measured on CPU: 1.3x the
    /// weight bytes plus 200 MiB covers every phase-1 model trialled).
    pub fn ram_estimate(&self) -> u64 {
        match self.family {
            // Measured on CPU: these load a full-precision copy next to the
            // file's, and some files are half precision.
            Family::Gliner | Family::ZeroShot => self.bytes.saturating_mul(22) / 10 + 500 * MIB,
            Family::Colbert => self.bytes.saturating_mul(3) + 500 * MIB,
            // Task models: the peak of one call, measured on CPU. The working
            // set of a picture outweighs the file.
            Family::Cutout => self.bytes.saturating_mul(2) + 13 * GIB / 2,
            Family::Mesh => self.bytes.saturating_mul(2) + GIB,
            Family::Upscale => self.bytes.saturating_mul(2) + 2 * GIB,
            Family::Detect | Family::Diarize | Family::Forecast => {
                self.bytes.saturating_mul(2) + GIB
            }
            _ => ram_estimate(self.bytes),
        }
    }
}

pub fn ram_estimate(bytes: u64) -> u64 {
    bytes.saturating_mul(13) / 10 + 200 * MIB
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct Excluded {
    pub hf: String,
    #[serde(default)]
    pub license: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Catalog {
    pub version: u32,
    pub models: Vec<Model>,
    /// Models deliberately not sold (non-commercial or gated licenses).
    #[serde(default)]
    pub excluded: Vec<Excluded>,
}

/// The compiled-in catalog.
pub fn catalog() -> &'static Catalog {
    static C: OnceLock<Catalog> = OnceLock::new();
    C.get_or_init(|| serde_json::from_str(CATALOG_JSON).expect("models_catalog.json is valid"))
}

/// A catalog model by its exact id.
pub fn model(id: &str) -> Option<&'static Model> {
    catalog().models.iter().find(|m| m.id == id)
}

/// Models this release hosts.
pub fn hosted() -> impl Iterator<Item = &'static Model> {
    catalog().models.iter().filter(|m| m.hostable().is_ok())
}

/// Licenses c0mpute may sell inference on. Anything else stays out.
pub fn license_is_commercial(license: &str) -> bool {
    const OK: &[&str] = &[
        "apache-2.0",
        "mit",
        "bsd-2-clause",
        "bsd-3-clause",
        "cc-by-4.0",
        "cdla-permissive-2.0",
    ];
    let l = license.trim().to_ascii_lowercase();
    !l.is_empty() && l.split('+').all(|part| OK.contains(&part.trim()))
}

// ─── mirrors: weights on c0mpute storage ─────────────────────────────────

/// One file of a mirrored snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MirrorFile {
    pub path: String,
    pub size: u64,
    /// blake3 of the file, hex. A node refuses a file that does not match.
    pub blake3: String,
}

/// A model's weights as published on c0mpute storage.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mirror {
    /// The Hugging Face commit the snapshot was taken from.
    pub revision: String,
    /// The hosting site that holds the files (`/s/<site>/<path>` on any gateway).
    pub site: String,
    /// blake3 of the canonical file list ([`set_hash`]): the snapshot's content address.
    pub hash: String,
    pub files: Vec<MirrorFile>,
    #[serde(default)]
    pub mirrored_at: Option<String>,
}

impl Mirror {
    pub fn bytes(&self) -> u64 {
        self.files.iter().map(|f| f.size).sum()
    }
}

#[derive(Debug, Deserialize, Serialize, Default)]
pub struct Mirrors {
    #[serde(default, rename = "_comment", skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    pub models: BTreeMap<String, Mirror>,
}

/// The compiled-in mirror manifest.
pub fn mirrors() -> &'static Mirrors {
    static M: OnceLock<Mirrors> = OnceLock::new();
    M.get_or_init(|| serde_json::from_str(MIRRORS_JSON).expect("models_mirrors.json is valid"))
}

pub fn mirror(id: &str) -> Option<&'static Mirror> {
    mirrors().models.get(id)
}

/// The content address of a snapshot: blake3 over its sorted file list
/// (`path\tsize\tblake3\n` per file).
pub fn set_hash(files: &[MirrorFile]) -> String {
    let mut sorted: Vec<&MirrorFile> = files.iter().collect();
    sorted.sort_by(|a, b| a.path.cmp(&b.path));
    let mut h = blake3::Hasher::new();
    for f in sorted {
        h.update(format!("{}\t{}\t{}\n", f.path, f.size, f.blake3).as_bytes());
    }
    h.finalize().to_hex().to_string()
}

/// A relative path inside a snapshot that is safe to write and to put in a URL.
pub fn safe_rel_path(p: &str) -> bool {
    !p.is_empty()
        && !p.starts_with('/')
        && !p.contains('\\')
        && p.split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
        && p.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-._/ ".contains(c))
}

/// A second copy of the weights in half precision, next to the full ones.
fn half_precision(p: &str) -> bool {
    p.ends_with(".fp16.safetensors") || p.ends_with(".bf16.safetensors")
}

/// The public encoders GLiNER models name in their config: the node fetches
/// their config and tokenizer (no weights) so the model loads offline.
const BACKBONES: &[&str] = &[
    "microsoft/deberta-v3-small",
    "microsoft/deberta-v3-base",
    "microsoft/deberta-v3-large",
    "microsoft/mdeberta-v3-base",
    "jhu-clsp/ettin-encoder-150m",
    "answerdotai/ModernBERT-base",
    "BAAI/bge-small-en-v1.5",
];

/// The allowed encoders a `gliner_config.json` names.
fn backbones(config: &Value) -> Vec<&'static str> {
    ["model_name", "labels_encoder"]
        .iter()
        .filter_map(|k| config.get(*k)?.as_str())
        .filter_map(|n| BACKBONES.iter().copied().find(|b| *b == n))
        .collect()
}

/// Which files of a Hugging Face repo a node downloads: one weight format
/// (safetensors when there are any), configs, tokenizer and
/// sentence-transformers module folders; no ONNX/OpenVINO exports, no
/// TF/Flax/GGUF weights, no docs or images. `siblings` is (path, size).
pub fn wanted_files(siblings: &[(String, u64)]) -> Vec<(String, u64)> {
    let has_safetensors = siblings
        .iter()
        .any(|(p, _)| p.ends_with(".safetensors") && !half_precision(p));
    siblings
        .iter()
        .filter(|(p, _)| {
            let l = p.to_ascii_lowercase();
            let skip = l.starts_with("onnx/")
                || l.starts_with("openvino/")
                || l.contains("/onnx/")
                || l.contains("/openvino/")
                || l.starts_with('.')
                || [
                    ".onnx",
                    ".onnx_data",
                    ".h5",
                    ".msgpack",
                    ".ot",
                    ".tflite",
                    ".gguf",
                    ".md",
                    ".png",
                    ".jpg",
                    ".jpeg",
                    ".gif",
                ]
                .iter()
                .any(|e| l.ends_with(e))
                || half_precision(&l)
                || [
                    "training_args.bin",
                    "rng_state.pth",
                    "scheduler.pt",
                    "optimizer.pt",
                    "trainer_state.json",
                ]
                .iter()
                .any(|e| l.ends_with(e))
                || (has_safetensors
                    && (l.ends_with(".bin") || l.ends_with(".pt") || l.ends_with(".pth")));
            !skip && safe_rel_path(p)
        })
        .cloned()
        .collect()
}

// ─── job specs and results ───────────────────────────────────────────────

/// What a call asks for.
#[derive(Clone, Debug, PartialEq)]
pub enum Request {
    Encode {
        texts: Vec<String>,
        /// `query` or `document`: picks the model's own prompt when it has one.
        input_type: Option<String>,
    },
    Score {
        query: String,
        documents: Vec<String>,
    },
    Extract {
        texts: Vec<String>,
        labels: Vec<String>,
        /// Leave out anything scored under this (0 to 1).
        threshold: Option<f64>,
        /// Zero-shot: labels are independent instead of one answer.
        multi_label: bool,
    },
    /// A task model's own input, checked by the worker.
    Run { input: Value },
}

#[derive(Clone, Debug)]
pub struct Spec {
    pub task: Task,
    pub model: &'static Model,
    pub request: Request,
}

fn strings(v: Option<&Value>, name: &str, max: usize) -> std::result::Result<Vec<String>, String> {
    let arr = v
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{name} must be an array of strings"))?;
    if arr.is_empty() || arr.len() > max {
        return Err(format!("{name} must hold 1 to {max} strings"));
    }
    arr.iter()
        .map(|t| {
            let s = t
                .as_str()
                .ok_or_else(|| format!("each of {name} must be a string"))?;
            if s.chars().count() > MAX_TEXT_CHARS {
                return Err(format!(
                    "each of {name} must be at most {MAX_TEXT_CHARS} characters"
                ));
            }
            Ok(s.to_string())
        })
        .collect()
}

/// Check a buyer's spec:
///   models.encode  `{"v":1, "model", "texts":[...], "input_type"?: "query"|"document"}`
///   models.score   `{"v":1, "model", "query", "documents":[...]}`
///   models.extract `{"v":1, "model", "texts":[...], "labels":[...], "threshold"?, "multi_label"?}`
///   models.run     `{"v":1, "model", "input": {...}}` (what each family takes: task_worker.py)
pub fn parse_spec(task: Task, spec: &Value) -> std::result::Result<Spec, String> {
    let obj = spec.as_object().ok_or("spec must be a JSON object")?;
    if obj.get("v").and_then(Value::as_u64) != Some(1) {
        return Err(format!(
            "unsupported {} spec version (want v: 1)",
            task.workload()
        ));
    }
    let id = obj
        .get("model")
        .and_then(Value::as_str)
        .ok_or("spec needs a model")?;
    let model = model(id).ok_or_else(|| {
        format!("model {id:?} is not served on c0mpute (see https://c0mpute.com/models)")
    })?;
    if !model.serves(task) {
        return Err(format!("model {id} does not do {}", task.name()));
    }
    model.hostable()?;
    let request = match task {
        Task::Encode => {
            if model.family == Family::Rerank {
                return Err(format!("{id} is a reranker; call it with models.score"));
            }
            if model.family == Family::Colbert {
                return Err(format!(
                    "{id} is a multi-vector model; call it with models.score"
                ));
            }
            let input_type = match obj.get("input_type") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if s == "query" || s == "document" => Some(s.clone()),
                Some(_) => return Err("input_type must be \"query\" or \"document\"".into()),
            };
            Request::Encode {
                texts: strings(obj.get("texts"), "texts", task.max_items())?,
                input_type,
            }
        }
        Task::Score => {
            if model.family == Family::Sparse {
                return Err(format!("{id} is a sparse encoder; it does not score"));
            }
            let query = obj
                .get("query")
                .and_then(Value::as_str)
                .filter(|q| !q.is_empty())
                .ok_or("query must be a non-empty string")?;
            if query.chars().count() > MAX_TEXT_CHARS {
                return Err(format!("query must be at most {MAX_TEXT_CHARS} characters"));
            }
            Request::Score {
                query: query.to_string(),
                documents: strings(obj.get("documents"), "documents", task.max_items())?,
            }
        }
        Task::Extract => {
            let labels = strings(obj.get("labels"), "labels", MAX_LABELS)?;
            if labels
                .iter()
                .any(|l| l.trim().is_empty() || l.chars().count() > MAX_LABEL_CHARS)
            {
                return Err(format!(
                    "each of labels must be 1 to {MAX_LABEL_CHARS} characters"
                ));
            }
            let threshold = match obj.get("threshold") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    v.as_f64()
                        .filter(|t| (0.0..=1.0).contains(t))
                        .ok_or("threshold must be a number from 0 to 1")?,
                ),
            };
            Request::Extract {
                texts: strings(obj.get("texts"), "texts", task.max_items())?,
                labels,
                threshold,
                multi_label: obj
                    .get("multi_label")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            }
        }
        Task::Run => Request::Run {
            input: obj
                .get("input")
                .filter(|i| i.is_object())
                .cloned()
                .ok_or("input must be an object")?,
        },
    };
    let size = serde_json::to_vec(spec)
        .map(|b| b.len())
        .unwrap_or(usize::MAX);
    if size > crate::workflow::MAX_SPEC_BYTES {
        return Err(format!(
            "spec is over the {}-byte limit",
            crate::workflow::MAX_SPEC_BYTES
        ));
    }
    Ok(Spec {
        task,
        model,
        request,
    })
}

/// The capability tags a call for `task` needs.
pub fn required_capabilities(task: Task) -> Vec<String> {
    vec![ROLE_TAG.to_string(), task.tag()]
}

/// A worker's answer: `ok` with the task's payload, or `ok: false` with an error.
pub fn valid_result(value: &Value) -> bool {
    if value.get("v").and_then(Value::as_u64) != Some(1) {
        return false;
    }
    match value.get("ok").and_then(Value::as_bool) {
        Some(true) => {
            value.get("vectors").is_some_and(Value::is_array)
                || value.get("scores").is_some_and(Value::is_array)
                || value.get("results").is_some_and(Value::is_array)
                || value.get("response").is_some_and(Value::is_object)
                || value.get("output").is_some_and(Value::is_object)
        }
        Some(false) => value.get("error").is_some_and(Value::is_string),
        None => false,
    }
}

/// A `models.load` job: `{"v": 1, "model": "<catalog id>"}`.
pub fn parse_load_spec(spec: &Value) -> std::result::Result<&'static Model, String> {
    if spec.get("v").and_then(Value::as_u64) != Some(1) {
        return Err("unsupported models.load spec version (want v: 1)".into());
    }
    let id = spec
        .get("model")
        .and_then(Value::as_str)
        .ok_or("spec needs a model")?;
    let m = model(id).ok_or_else(|| format!("model {id:?} is not served on c0mpute"))?;
    m.hostable()?;
    Ok(m)
}

// ─── config ──────────────────────────────────────────────────────────────

/// `[models]`: the model host runtime.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ModelsConfig {
    /// On by default where the box can run it. `C0MPUTE_MODELS=0` turns it off.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Most RAM the warm models may take together; default 40% of the box,
    /// at most 24 GB. Least recently used models are unloaded to stay under it.
    #[serde(default)]
    pub ram_cap_gb: Option<f64>,
    /// Most disk the downloaded weights may take; least recently used go first.
    #[serde(default = "default_cache_max_gb")]
    pub cache_max_gb: u64,
    /// Do not install the runtime without this much free disk.
    #[serde(default = "default_min_free_disk_gb")]
    pub min_free_disk_gb: u64,
    /// Do not run on a box with less RAM than this.
    #[serde(default = "default_min_ram_gb")]
    pub min_ram_gb: u64,
    /// Models kept warm when they fit. `[]` for none.
    #[serde(default = "default_warm")]
    pub warm: Vec<String>,
    /// Gateways the weights are fetched from (`/s/<site>/<path>`), in order.
    #[serde(default = "default_gateways")]
    pub gateways: Vec<String>,
    /// Fetch from Hugging Face when a model has no mirror or no gateway serves it.
    #[serde(default = "default_true")]
    pub hf_fallback: bool,
}

fn default_true() -> bool {
    true
}
fn default_cache_max_gb() -> u64 {
    30
}
/// The free disk the model host keeps in reserve, plus room for the Python
/// runtime. A small GPU rental (storage and hosting off) only needs room for
/// the weights it serves, so this is modest; a node with a big disk is free
/// to raise it in `[models] min_free_disk_gb`.
fn default_min_free_disk_gb() -> u64 {
    5
}
fn default_min_ram_gb() -> u64 {
    8
}
fn default_warm() -> Vec<String> {
    DEFAULT_WARM.iter().map(|s| s.to_string()).collect()
}
fn default_gateways() -> Vec<String> {
    vec![crate::sealed_store::DEFAULT_GATEWAY.to_string()]
}

impl Default for ModelsConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            ram_cap_gb: None,
            cache_max_gb: default_cache_max_gb(),
            min_free_disk_gb: default_min_free_disk_gb(),
            min_ram_gb: default_min_ram_gb(),
            warm: default_warm(),
            gateways: default_gateways(),
            hf_fallback: true,
        }
    }
}

impl ModelsConfig {
    /// The config, with `C0MPUTE_MODELS` (0/false/no/off) able to turn it off.
    pub fn enabled_now(&self) -> bool {
        crate::config::auto_install_enabled_with(self.enabled, std::env::var("C0MPUTE_MODELS").ok())
    }

    /// The RAM cap in bytes for a box with `total_ram` bytes
    /// (`C0MPUTE_MODELS_RAM_CAP_GB` overrides the config).
    pub fn ram_cap(&self, total_ram: u64) -> u64 {
        let env = std::env::var("C0MPUTE_MODELS_RAM_CAP_GB")
            .ok()
            .and_then(|v| v.trim().parse::<f64>().ok());
        match env.or(self.ram_cap_gb) {
            Some(gb) if gb > 0.0 => (gb * GIB as f64) as u64,
            _ => (total_ram / 10 * 4).min(24 * GIB).max(GIB),
        }
    }

    /// Gateways from `C0MPUTE_MODELS_GATEWAYS` (comma-separated) or the config.
    pub fn gateways_now(&self) -> Vec<String> {
        match std::env::var("C0MPUTE_MODELS_GATEWAYS") {
            Ok(v) if !v.trim().is_empty() => v
                .split(',')
                .map(|s| s.trim().trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            _ => self
                .gateways
                .iter()
                .map(|g| g.trim_end_matches('/').to_string())
                .collect(),
        }
    }
}

pub fn root() -> PathBuf {
    if let Some(d) = std::env::var_os("C0MPUTE_MODELS_DIR") {
        return PathBuf::from(d);
    }
    crate::config::data_dir()
        .unwrap_or_else(|| PathBuf::from("./c0mpute-data"))
        .join("models")
}

/// The two worker processes, each with its own virtualenv: a slow image must
/// not hold up embeddings, and the task models' packages stay out of theirs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Runtime {
    Text,
    Tasks,
}

impl Runtime {
    fn of(family: Family) -> Runtime {
        if family.is_task() {
            Runtime::Tasks
        } else {
            Runtime::Text
        }
    }
    fn of_id(id: &str) -> Runtime {
        model(id).map_or(Runtime::Text, |m| Runtime::of(m.family))
    }
    fn packages(self) -> &'static [&'static str] {
        match self {
            Runtime::Text => PACKAGES,
            Runtime::Tasks => TASK_PACKAGES,
        }
    }
    fn venv_dir(self) -> PathBuf {
        root().join(match self {
            Runtime::Text => "venv",
            Runtime::Tasks => "venv-tasks",
        })
    }
    fn python(self) -> PathBuf {
        crate::speech::venv_python(&self.venv_dir())
    }
    /// The pinned package set; a venv built for another set is rebuilt.
    fn marker(self) -> PathBuf {
        root().join(format!(
            ".runtime-{}",
            &blake3::hash(format!("{TORCH} {}", self.packages().join(" ")).as_bytes()).to_hex()
                [..12]
        ))
    }
    /// The task models' pinned numpy has no build for 3.10 and 3.11.
    fn python_ok(self, v: (u32, u32)) -> bool {
        python_supported(v) && (self == Runtime::Text || v >= (3, 12))
    }
    fn script(self) -> &'static str {
        match self {
            Runtime::Text => WORKER,
            Runtime::Tasks => TASK_WORKER,
        }
    }
}

pub fn python_path() -> PathBuf {
    Runtime::Text.python()
}
pub fn weights_root() -> PathBuf {
    root().join("weights")
}
/// `<root>/weights/BAAI--bge-m3`.
pub fn weights_dir(id: &str) -> PathBuf {
    weights_root().join(id.replace('/', "--"))
}
fn complete_marker(dir: &Path) -> PathBuf {
    dir.join(".c0mpute-complete.json")
}
fn tmp_dir() -> PathBuf {
    root().join("tmp")
}
fn state_path() -> PathBuf {
    root().join("state.json")
}

// ─── node state (what `c0mpute node status` and the gossip show) ─────────

static RUNTIME_OK: AtomicBool = AtomicBool::new(false);
static ACTIVE_JOBS: AtomicUsize = AtomicUsize::new(0);

fn config_cell() -> &'static std::sync::RwLock<ModelsConfig> {
    static C: OnceLock<std::sync::RwLock<ModelsConfig>> = OnceLock::new();
    C.get_or_init(|| std::sync::RwLock::new(ModelsConfig::default()))
}
fn config_now() -> ModelsConfig {
    config_cell().read().map(|c| c.clone()).unwrap_or_default()
}
/// Use `config` for this process's model host.
pub fn configure(config: &ModelsConfig) {
    if let Ok(mut c) = config_cell().write() {
        *c = config.clone();
    }
}

pub fn healthy() -> bool {
    RUNTIME_OK.load(Ordering::Relaxed)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct State {
    pub healthy: bool,
    pub reason: Option<String>,
    pub updated_unix: u64,
    #[serde(default)]
    pub warm: Vec<String>,
    #[serde(default)]
    pub ram_cap: u64,
}

pub fn read_state() -> Option<State> {
    serde_json::from_slice(&std::fs::read(state_path()).ok()?).ok()
}

fn write_state(healthy: bool, reason: Option<String>) {
    RUNTIME_OK.store(healthy, Ordering::Relaxed);
    let state = State {
        healthy,
        reason,
        updated_unix: now_secs(),
        warm: host()
            .lock()
            .map(|h| h.warm.keys().cloned().collect())
            .unwrap_or_default(),
        ram_cap: config_now().ram_cap(total_ram()),
    };
    let _ = std::fs::create_dir_all(root());
    if let Ok(bytes) = serde_json::to_vec_pretty(&state) {
        let _ = std::fs::write(state_path(), bytes);
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn total_ram() -> u64 {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    sys.total_memory()
}

fn available_ram() -> u64 {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    sys.available_memory()
}

fn free_disk() -> u64 {
    let r = weights_root();
    let at = if r.exists() { r } else { root() };
    let at = if at.exists() {
        at
    } else {
        at.parent().map(Path::to_path_buf).unwrap_or(at)
    };
    crate::speech::free_bytes_for(&at)
}

// ─── gates and install ───────────────────────────────────────────────────

/// Why this box cannot run the model host, or `None` when it can.
pub fn gate_reason(config: &ModelsConfig, total_ram: u64, free_disk: u64) -> Option<String> {
    if !config.enabled_now() {
        return Some("turned off (C0MPUTE_MODELS=0 or [models] enabled = false)".into());
    }
    if total_ram > 0 && total_ram < config.min_ram_gb.saturating_mul(GIB) {
        return Some(format!(
            "{} GB RAM, the model host needs {} GB",
            total_ram / GIB,
            config.min_ram_gb
        ));
    }
    if free_disk < config.min_free_disk_gb.saturating_mul(GIB) {
        return Some(format!(
            "{} GB free disk, the model host needs {} GB",
            free_disk / GIB,
            config.min_free_disk_gb
        ));
    }
    None
}

fn install_lock() -> &'static tokio::sync::Mutex<Option<Instant>> {
    static L: OnceLock<tokio::sync::Mutex<Option<Instant>>> = OnceLock::new();
    L.get_or_init(|| tokio::sync::Mutex::new(None))
}

/// Install the runtime (once) and start the worker process. Idempotent,
/// serialized, never fatal: false means this node does not host models now.
pub async fn ensure(config: &ModelsConfig) -> bool {
    configure(config);
    let mut last_failure = install_lock().lock().await;
    if healthy() {
        return true;
    }
    if last_failure.is_some_and(|t| t.elapsed() < RETRY_BACKOFF) {
        return false;
    }
    let result = async {
        // Once the runtime is here it takes no more disk, and each download
        // keeps DISK_MARGIN free: a disk filled since must not stop it.
        let disk = if python_path().exists() { u64::MAX } else { free_disk() };
        if let Some(reason) = gate_reason(config, total_ram(), disk) {
            bail!(reason);
        }
        install_runtime().await?;
        let pong = worker_call(Runtime::Text, json!({"op": "ping"}), Duration::from_secs(120)).await?;
        info!(versions = %pong["versions"], "models: runtime ready; serving models.encode, models.score");
        Ok(())
    }
    .await;
    match result {
        Ok(()) => {
            *last_failure = None;
            write_state(true, None);
            true
        }
        Err(e) => {
            let reason = format!("{e:#}");
            warn!(err = %reason, "models: not hosting models (opt out with C0MPUTE_MODELS=0)");
            write_state(false, Some(reason));
            *last_failure = Some(Instant::now());
            false
        }
    }
}

const PYTHONS: &[&str] = &["python3.13", "python3.12", "python3.11", "python3.10"];

/// Pythons the pinned runtime works on. Not 3.14: torch 2.9 refuses
/// `torch.compile` there ("torch.compile is not supported on Python 3.14+")
/// and transformers' ModernBERT applies it at import, so every ModernBERT
/// model (gte-modernbert, granite r2, the default reranker) fails to load.
pub fn python_supported(v: (u32, u32)) -> bool {
    v >= (3, 10) && v <= (3, 13)
}

fn interpreter(runtime: Runtime) -> Option<std::ffi::OsString> {
    let fits = |p: &Path| crate::speech::python_version(p).is_some_and(|v| runtime.python_ok(v));
    if let Some(python) = std::env::var_os("C0MPUTE_PYTHON")
        && fits(Path::new(&python))
    {
        return Some(python);
    }
    if fits(Path::new("python3")) {
        return Some("python3".into());
    }
    PYTHONS
        .iter()
        .find(|name| crate::speech::on_path(name) && fits(Path::new(name)))
        .map(|name| (*name).into())
}

async fn ensure_venv(runtime: Runtime) -> Result<PathBuf> {
    let python = runtime.python();
    if python.is_file()
        && crate::speech::python_version(&python).is_some_and(|v| runtime.python_ok(v))
        && crate::speech::python_has_pip_at(&python).await
    {
        return Ok(python);
    }
    let dir = runtime.venv_dir();
    if dir.exists() {
        tokio::fs::remove_dir_all(&dir).await?;
    }
    tokio::fs::create_dir_all(root()).await?;
    if let Some(interp) = interpreter(runtime) {
        let mut command = Command::new(interp);
        command.args(["-m", "venv"]).arg(&dir);
        if crate::speech::run_checked(command, "create the model host Python environment")
            .await
            .is_ok()
            && crate::speech::python_has_pip_at(&python).await
        {
            return Ok(python);
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
    if let Some(uv) = crate::speech::find_uv() {
        let mut command = Command::new(uv);
        command
            .args(["venv", "--seed", "--python", "3.12"])
            .arg(&dir);
        crate::speech::run_checked(command, "create the model host Python environment with uv")
            .await?;
        return Ok(python);
    }
    bail!(
        "the model host needs Python 3.10 to 3.13 with venv support (Debian/Ubuntu: apt install python3-venv), \
         or uv (it fetches 3.12), or C0MPUTE_PYTHON pointing at one"
    )
}

/// Build the per-user venv with the pinned packages (`c0mpute models setup`).
pub async fn install_runtime() -> Result<()> {
    install(Runtime::Text).await
}

/// The task models' virtualenv: about 2 GB.
async fn ensure_task_runtime() -> Result<()> {
    static L: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let _g = L
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    install(Runtime::Tasks).await
}

async fn install(runtime: Runtime) -> Result<()> {
    let python = runtime.python();
    let marker = runtime.marker();
    let limit = match runtime {
        Runtime::Text => INSTALL_TIMEOUT,
        Runtime::Tasks => TASK_INSTALL_TIMEOUT,
    };
    if marker.is_file() && python.is_file() {
        if crate::speech::python_version(&python).is_some_and(|v| runtime.python_ok(v)) {
            return Ok(());
        }
        // Built on a Python the runtime does not support: start over.
        warn!("models: rebuilding the runtime venv on a supported Python (3.10 to 3.13)");
        let _ = tokio::fs::remove_file(&marker).await;
        let _ = tokio::fs::remove_dir_all(runtime.venv_dir()).await;
    }
    let python = ensure_venv(runtime).await?;
    tokio::fs::create_dir_all(tmp_dir()).await?;
    let pip = |args: &[&str]| {
        let mut c = Command::new(&python);
        c.args([
            "-m",
            "pip",
            "install",
            "--disable-pip-version-check",
            "--no-input",
        ])
        .args(args);
        c.env("TMPDIR", tmp_dir()).env("PIP_NO_CACHE_DIR", "1");
        c
    };
    let torch = if cfg!(target_os = "linux") {
        pip(&["--index-url", TORCH_CPU_INDEX, TORCH])
    } else {
        pip(&[TORCH])
    };
    tokio::time::timeout(
        limit,
        crate::speech::run_checked(torch, "install CPU torch"),
    )
    .await
    .context("installing torch timed out")??;
    tokio::time::timeout(
        limit,
        crate::speech::run_checked(pip(runtime.packages()), "install the model packages"),
    )
    .await
    .context("installing the model packages timed out")??;
    tokio::fs::write(
        marker,
        format!("{TORCH} {}\n", runtime.packages().join(" ")),
    )
    .await?;
    Ok(())
}

// ─── the Python worker process ───────────────────────────────────────────

struct Worker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

fn worker_cell(runtime: Runtime) -> &'static tokio::sync::Mutex<Option<Worker>> {
    static TEXT: OnceLock<tokio::sync::Mutex<Option<Worker>>> = OnceLock::new();
    static TASKS: OnceLock<tokio::sync::Mutex<Option<Worker>>> = OnceLock::new();
    match runtime {
        Runtime::Text => &TEXT,
        Runtime::Tasks => &TASKS,
    }
    .get_or_init(|| tokio::sync::Mutex::new(None))
}

async fn spawn_worker(runtime: Runtime) -> Result<Worker> {
    tokio::fs::create_dir_all(tmp_dir()).await?;
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(root().join("worker.log"))
        .context("open the model worker log")?;
    let mut command = Command::new(runtime.python());
    command.arg("-u").arg("-c").arg(runtime.script());
    let threads = crate::resources::apply_job_limits(&mut command);
    command
        .env("HF_HUB_OFFLINE", "1")
        .env("TRANSFORMERS_OFFLINE", "1")
        .env("HF_HUB_DISABLE_TELEMETRY", "1")
        .env("HF_HOME", root().join("hf"))
        .env("TOKENIZERS_PARALLELISM", "false")
        .env("TMPDIR", tmp_dir())
        .env("C0MPUTE_JOB_CPU_THREADS", threads.max(1).to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log))
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .context("start the model worker; run `c0mpute models setup`")?;
    let stdin = child.stdin.take().context("worker stdin")?;
    let stdout = BufReader::new(child.stdout.take().context("worker stdout")?);
    Ok(Worker {
        child,
        stdin,
        stdout,
    })
}

/// One request to the worker, in order. A worker that dies or times out is
/// killed; its models are gone, so every warm model is marked cold.
async fn worker_call(runtime: Runtime, req: Value, timeout: Duration) -> Result<Value> {
    let mut guard = worker_cell(runtime).lock().await;
    if guard
        .as_mut()
        .is_some_and(|w| w.child.try_wait().ok().flatten().is_some())
    {
        *guard = None;
        forget_warm(runtime);
    }
    if guard.is_none() {
        *guard = Some(spawn_worker(runtime).await?);
    }
    let w = guard.as_mut().expect("worker");
    let mut line = serde_json::to_vec(&req)?;
    line.push(b'\n');
    let run = async {
        w.stdin.write_all(&line).await?;
        w.stdin.flush().await?;
        let mut out = String::new();
        let n = w.stdout.read_line(&mut out).await?;
        if n == 0 {
            bail!(
                "the model worker exited (see {})",
                root().join("worker.log").display()
            );
        }
        Ok::<Value, anyhow::Error>(
            serde_json::from_str(&out).context("the model worker answered invalid JSON")?,
        )
    };
    match tokio::time::timeout(timeout, run).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => {
            *guard = None;
            forget_warm(runtime);
            Err(e)
        }
        Err(_) => {
            *guard = None;
            forget_warm(runtime);
            bail!("the model worker did not answer in {}s", timeout.as_secs())
        }
    }
}

/// The worker's answer as a result, or its error.
fn worker_ok(v: Value) -> std::result::Result<Value, (u16, String)> {
    if v.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(v)
    } else {
        let status = v.get("status").and_then(Value::as_u64).unwrap_or(500) as u16;
        Err((
            status,
            v.get("error")
                .and_then(Value::as_str)
                .unwrap_or("model worker error")
                .to_string(),
        ))
    }
}

// ─── per-model state: cold / cached / loading / warm ─────────────────────

/// Where a model stands on a node.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelStatus {
    /// In memory: answers at once.
    Warm,
    /// Downloading or loading into memory.
    Loading,
    /// Weights on disk, not in memory.
    Cached,
    /// Not on this node.
    Cold,
}

/// Where the weights of a load come from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    /// c0mpute storage, every file checked against its committed blake3.
    C0mputeStorage,
    /// Hugging Face, because the model has no mirror yet or no gateway served it.
    HuggingFace { reason: String },
    /// Already on this node's disk.
    Disk,
}

impl Source {
    pub fn label(&self) -> String {
        match self {
            Source::C0mputeStorage => "c0mpute storage".into(),
            Source::HuggingFace { reason } => format!("Hugging Face ({reason})"),
            Source::Disk => "this node's disk".into(),
        }
    }
}

/// One non-cold model on a node, as gossiped and shown on c0mpute.com.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ModelState {
    pub id: String,
    pub state: ModelStatus,
    /// While loading: `downloading` or `loading` (into memory).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    /// While downloading: where the weights come from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_done: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eta_s: Option<u64>,
    /// The last load failed (shown for two minutes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ModelState {
    fn plain(id: &str, state: ModelStatus) -> Self {
        Self {
            id: id.to_string(),
            state,
            phase: None,
            source: None,
            bytes_done: None,
            bytes_total: None,
            percent: None,
            eta_s: None,
            error: None,
        }
    }
}

/// Percent done (0..=99 until the model is warm: it still has to load into
/// memory) and seconds left at the recent rate. `samples` are (seconds since
/// start, bytes done), oldest first.
pub fn progress(
    done: u64,
    total: Option<u64>,
    samples: &[(f64, u64)],
) -> (Option<f64>, Option<u64>) {
    let Some(total) = total.filter(|t| *t > 0) else {
        return (None, None);
    };
    let pct = ((done as f64 / total as f64) * 100.0).clamp(0.0, 99.0);
    let pct = (pct * 10.0).round() / 10.0;
    let eta = match (samples.first(), samples.last()) {
        (Some(a), Some(b)) if b.0 > a.0 && b.1 > a.1 => {
            let rate = (b.1 - a.1) as f64 / (b.0 - a.0);
            Some((total.saturating_sub(done) as f64 / rate).ceil() as u64)
        }
        _ => None,
    };
    (Some(pct), eta)
}

struct Tracker {
    started: Instant,
    phase: &'static str,
    source: Option<Source>,
    done: Arc<AtomicU64>,
    total: Option<u64>,
    samples: VecDeque<(f64, u64)>,
}

struct Warm {
    last_used: Instant,
    ram: u64,
}

#[derive(Default)]
struct Host {
    warm: HashMap<String, Warm>,
    loading: HashMap<String, Tracker>,
    errors: HashMap<String, (String, Instant)>,
    /// How long a call takes here, measured: a moving average, in ms.
    run_ms: HashMap<String, u64>,
}

/// Fold a finished call into the model's average on this node.
fn note_run(id: &str, took: Duration) {
    let ms = took.as_millis() as u64;
    if let Ok(mut h) = host().lock() {
        h.run_ms
            .entry(id.to_string())
            .and_modify(|avg| *avg = (*avg * 3 + ms) / 4)
            .or_insert(ms);
    }
}

fn host() -> &'static std::sync::Mutex<Host> {
    static H: OnceLock<std::sync::Mutex<Host>> = OnceLock::new();
    H.get_or_init(Default::default)
}

fn forget_warm(runtime: Runtime) {
    if let Ok(mut h) = host().lock() {
        h.warm.retain(|id, _| Runtime::of_id(id) != runtime);
    }
}

fn load_lock(id: &str) -> Arc<tokio::sync::Mutex<()>> {
    static L: OnceLock<std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    let map = L.get_or_init(Default::default);
    let mut m = map.lock().expect("load locks");
    m.entry(id.to_string()).or_default().clone()
}

/// RAM the warm models take now.
pub fn ram_used() -> u64 {
    host()
        .lock()
        .map(|h| h.warm.values().map(|w| w.ram).sum())
        .unwrap_or(0)
}

fn is_cached(id: &str) -> bool {
    complete_marker(&weights_dir(id)).is_file()
}

/// Every hosted model that is not cold on this node.
pub fn model_states() -> Vec<ModelState> {
    let mut out = Vec::new();
    let Ok(mut h) = host().lock() else {
        return out;
    };
    h.errors.retain(|_, (_, at)| at.elapsed() < ERROR_TTL);
    for m in hosted() {
        if h.warm.contains_key(&m.id) {
            out.push(ModelState::plain(&m.id, ModelStatus::Warm));
        } else if let Some(t) = h.loading.get_mut(&m.id) {
            let done = t.done.load(Ordering::Relaxed);
            t.samples
                .push_back((t.started.elapsed().as_secs_f64(), done));
            while t.samples.len() > 8 {
                t.samples.pop_front();
            }
            let samples: Vec<(f64, u64)> = t.samples.iter().copied().collect();
            let (percent, eta) = if t.phase == "downloading" {
                progress(done, t.total, &samples)
            } else {
                (Some(99.0), None)
            };
            out.push(ModelState {
                id: m.id.clone(),
                state: ModelStatus::Loading,
                phase: Some(t.phase.to_string()),
                source: t.source.as_ref().map(Source::label),
                bytes_done: Some(done),
                bytes_total: t.total,
                percent,
                eta_s: eta,
                error: None,
            });
        } else {
            let cached = is_cached(&m.id);
            let error = h.errors.get(&m.id).map(|(e, _)| e.clone());
            if cached || error.is_some() {
                let mut s = ModelState::plain(
                    &m.id,
                    if cached {
                        ModelStatus::Cached
                    } else {
                        ModelStatus::Cold
                    },
                );
                s.error = error;
                out.push(s);
            }
        }
    }
    out
}

/// This node's view of one model (cold when absent).
pub fn local_state(id: &str) -> ModelState {
    model_states()
        .into_iter()
        .find(|s| s.id == id)
        .unwrap_or_else(|| ModelState::plain(id, ModelStatus::Cold))
}

/// Tags this node adds for the model host role right now.
pub fn role_tags() -> Vec<String> {
    if !healthy() {
        return Vec::new();
    }
    let mut tags = vec![ROLE_TAG.to_string()];
    tags.extend(Task::SERVED.iter().map(|t| t.tag()));
    for m in model_states() {
        match m.state {
            ModelStatus::Warm => tags.push(format!("{WARM_TAG_PREFIX}{}", m.id)),
            ModelStatus::Cached => tags.push(format!("{CACHED_TAG_PREFIX}{}", m.id)),
            _ => {}
        }
    }
    tags
}

// ─── downloads ───────────────────────────────────────────────────────────

fn http() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .user_agent(concat!("c0mpute-model-host/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("reqwest client")
    })
}

fn url_path(p: &str) -> String {
    p.split('/')
        .map(|s| s.replace(' ', "%20"))
        .collect::<Vec<_>>()
        .join("/")
}

/// One byte range of `url` into the same range of `dest`. `false`: the server
/// does not do ranges.
async fn fetch_range(
    url: &str,
    dest: &Path,
    start: u64,
    end: u64,
    done: &AtomicU64,
    mine: &AtomicU64,
) -> Result<bool> {
    use tokio::io::AsyncSeekExt;
    if free_disk() < DISK_MARGIN {
        bail!("the disk is down to the space this node keeps free");
    }
    let mut pos = start;
    let mut attempt = 0u32;
    loop {
        attempt += 1;
        let streamed: Result<Option<bool>> = async {
            let mut resp = tokio::time::timeout(
                Duration::from_secs(30),
                http()
                    .get(url)
                    .header("range", format!("bytes={pos}-{}", end - 1))
                    .send(),
            )
            .await
            .with_context(|| format!("{url} stalled"))?
            .with_context(|| format!("GET {url}"))?;
            let status = resp.status();
            if status == reqwest::StatusCode::OK {
                return Ok(Some(false));
            }
            if status != reqwest::StatusCode::PARTIAL_CONTENT {
                bail!("GET {url}: HTTP {status}");
            }
            let mut file = tokio::fs::OpenOptions::new().write(true).open(dest).await?;
            file.seek(std::io::SeekFrom::Start(pos)).await?;
            while pos < end {
                let chunk = tokio::time::timeout(Duration::from_secs(30), resp.chunk())
                    .await
                    .with_context(|| format!("{url} stalled"))??;
                let Some(chunk) = chunk else { break };
                let n = (chunk.len() as u64).min(end - pos);
                file.write_all(&chunk[..n as usize]).await?;
                // Tokio buffers: the bytes count once they are in the file.
                file.flush().await?;
                pos += n;
                done.fetch_add(n, Ordering::Relaxed);
                mine.fetch_add(n, Ordering::Relaxed);
                crate::link_speed::pulled(n as usize);
            }
            Ok((pos >= end).then_some(true))
        }
        .await;
        match streamed {
            Ok(Some(ranged)) => return Ok(ranged),
            Err(e) => {
                let m = format!("{e:#}");
                if attempt >= 8 || (m.contains("HTTP 4") && !m.contains("HTTP 429")) {
                    return Err(e);
                }
            }
            Ok(None) if attempt >= 8 => bail!("{url}: the stream kept ending early"),
            Ok(None) => {}
        }
        tokio::time::sleep(Duration::from_secs(u64::from(attempt.min(5)))).await;
    }
}

/// `url` into `dest` over [`RANGE_CONNECTIONS`] connections (many hosts cap
/// each connection). `false`: the server does not do ranges; nothing counted.
async fn download_ranged(url: &str, dest: &Path, size: u64, done: &AtomicU64) -> Result<bool> {
    use futures::StreamExt;
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    tokio::fs::File::create(dest).await?.set_len(size).await?;
    let mine = AtomicU64::new(0);
    let counted = &mine;
    let out: Result<bool> = async {
        // The first range alone, to learn whether the server does ranges.
        let first = RANGE_BYTES.min(size);
        if !fetch_range(url, dest, 0, first, done, counted).await? {
            return Ok(false);
        }
        let starts: Vec<u64> = (first..size).step_by(RANGE_BYTES as usize).collect();
        let mut parts = futures::stream::iter(
            starts
                .into_iter()
                .map(|a| fetch_range(url, dest, a, (a + RANGE_BYTES).min(size), done, counted)),
        )
        .buffer_unordered(RANGE_CONNECTIONS);
        while let Some(r) = parts.next().await {
            if !r? {
                return Ok(false);
            }
        }
        Ok(true)
    }
    .await;
    if !matches!(out, Ok(true)) {
        done.fetch_sub(mine.load(Ordering::Relaxed), Ordering::Relaxed);
    }
    out
}

async fn sha256_file(path: &Path) -> Result<String> {
    let p = path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<String> {
        use sha2::Digest;
        let mut h = sha2::Sha256::new();
        let mut f = std::fs::File::open(&p)?;
        std::io::copy(&mut f, &mut h)?;
        Ok(hex::encode(h.finalize()))
    })
    .await?
}

/// Stream `url` to `dest`, adding to `done`; checks the size and, when
/// given, the blake3 or sha256 of the bytes.
async fn download(
    url: &str,
    dest: &Path,
    size: Option<u64>,
    blake3_hex: Option<&str>,
    sha256_hex: Option<&str>,
    done: &AtomicU64,
) -> Result<u64> {
    use sha2::Digest;
    if let Some(size) = size.filter(|s| *s >= RANGED_MIN)
        && download_ranged(url, dest, size, done).await?
    {
        if let Some(want) = blake3_hex
            && blake3_file(dest).await? != want
        {
            bail!("{url}: blake3 does not match the committed hash");
        }
        if let Some(want) = sha256_hex
            && sha256_file(dest).await? != want
        {
            bail!("{url}: sha256 does not match Hugging Face's");
        }
        return Ok(size);
    }
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let mut file = tokio::fs::File::create(dest).await?;
    let mut b3 = blake3::Hasher::new();
    let mut s2 = sha2::Sha256::new();
    let mut n = 0u64;
    // A stream that breaks part way (a gateway proxying a slow holder) is
    // resumed with a Range request from the byte reached; the hashes carry on.
    let mut attempt = 0u32;
    loop {
        attempt += 1;
        let mut req = http().get(url);
        if n > 0 {
            req = req.header("range", format!("bytes={n}-"));
        }
        let streamed: Result<bool> = async {
            let mut resp = req.send().await.with_context(|| format!("GET {url}"))?;
            let status = resp.status();
            if n > 0 && status == reqwest::StatusCode::OK {
                // The server ignored the range: start the file over.
                file.set_len(0).await?;
                use tokio::io::AsyncSeekExt;
                file.seek(std::io::SeekFrom::Start(0)).await?;
                done.fetch_sub(n, Ordering::Relaxed);
                b3 = blake3::Hasher::new();
                s2 = sha2::Sha256::new();
                n = 0;
            } else if !status.is_success() {
                bail!("GET {url}: HTTP {status}");
            }
            loop {
                let chunk = tokio::time::timeout(Duration::from_secs(90), resp.chunk())
                    .await
                    .with_context(|| format!("{url} stalled"))??;
                let Some(chunk) = chunk else { return Ok(true) };
                n += chunk.len() as u64;
                if size.is_some_and(|s| n > s) {
                    bail!("{url} sent more than its {} bytes", size.unwrap_or(0));
                }
                b3.update(&chunk);
                if sha256_hex.is_some() {
                    s2.update(&chunk);
                }
                file.write_all(&chunk).await?;
                done.fetch_add(chunk.len() as u64, Ordering::Relaxed);
                crate::link_speed::pulled(chunk.len());
            }
        }
        .await;
        match streamed {
            Ok(_) if size.is_none_or(|s| n >= s) => break,
            Ok(_) if attempt < 8 => {}
            Err(e)
                if attempt < 8
                    && !format!("{e:#}").contains("sent more than")
                    && !format!("{e:#}").contains("HTTP 4") =>
            {
                warn!(url, got = n, attempt, err = %format!("{e:#}"), "models: download interrupted; resuming");
            }
            Ok(_) => bail!(
                "{url}: stream ended at {n} bytes, expected {}",
                size.unwrap_or(0)
            ),
            Err(e) => return Err(e),
        }
        tokio::time::sleep(Duration::from_secs(u64::from(attempt.min(5)))).await;
    }
    file.flush().await?;
    if let Some(s) = size
        && n != s
    {
        bail!("{url}: got {n} bytes, expected {s}");
    }
    if let Some(want) = blake3_hex
        && b3.finalize().to_hex().as_str() != want
    {
        bail!("{url}: blake3 does not match the committed hash");
    }
    if let Some(want) = sha256_hex
        && hex::encode(s2.finalize()) != want
    {
        bail!("{url}: sha256 does not match Hugging Face's");
    }
    Ok(n)
}

/// Fetch a mirrored snapshot from one gateway into `dir`.
async fn fetch_mirror(gateway: &str, m: &Mirror, dir: &Path, done: &AtomicU64) -> Result<()> {
    for f in &m.files {
        if !safe_rel_path(&f.path) {
            bail!("unsafe path {:?} in the mirror manifest", f.path);
        }
        let url = format!("{gateway}/s/{}/{}", m.site, url_path(&f.path));
        download(
            &url,
            &dir.join(&f.path),
            Some(f.size),
            Some(&f.blake3),
            None,
            done,
        )
        .await?;
    }
    Ok(())
}

/// A Hugging Face repo's files at a revision: (sha, [(path, size, lfs sha256)]).
pub async fn hf_listing(
    hf: &str,
    revision: &str,
) -> Result<(String, Vec<(String, u64, Option<String>)>)> {
    let url = format!("https://huggingface.co/api/models/{hf}/revision/{revision}?blobs=true");
    let v: Value = http()
        .get(&url)
        .timeout(Duration::from_secs(30))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let sha = v
        .get("sha")
        .and_then(Value::as_str)
        .context("no sha in the Hugging Face listing")?
        .to_string();
    let files = v
        .get("siblings")
        .and_then(Value::as_array)
        .context("no files in the Hugging Face listing")?
        .iter()
        .filter_map(|s| {
            let p = s.get("rfilename")?.as_str()?.to_string();
            let size = s.get("size").and_then(Value::as_u64).unwrap_or(0);
            let sha = s
                .pointer("/lfs/sha256")
                .and_then(Value::as_str)
                .map(str::to_string);
            Some((p, size, sha))
        })
        .collect();
    Ok((sha, files))
}

/// Download the snapshot of `hf` at `revision` into `dir` (the files
/// [`wanted_files`] keeps; LFS files checked against their sha256). Returns
/// the commit and the files with their blake3.
pub async fn fetch_hf(
    model: &Model,
    revision: &str,
    dir: &Path,
    done: &AtomicU64,
    total: Option<&AtomicU64>,
) -> Result<(String, Vec<MirrorFile>)> {
    let hf = model.hf.as_str();
    if !model.files.is_empty() {
        return fetch_named(model, dir, done, total).await;
    }
    let (sha, listing) = hf_listing(hf, revision).await?;
    let sizes: Vec<(String, u64)> = listing.iter().map(|(p, s, _)| (p.clone(), *s)).collect();
    let keep = wanted_files(&sizes);
    if let Some(t) = total {
        t.store(keep.iter().map(|(_, s)| s).sum(), Ordering::Relaxed);
    }
    let mut files = fetch_listed(hf, &sha, &listing, keep, dir, "", done).await?;
    if let Ok(bytes) = tokio::fs::read(dir.join("gliner_config.json")).await {
        let config: Value = serde_json::from_slice(&bytes).context("gliner_config.json")?;
        for b in backbones(&config) {
            let (bsha, blist) = hf_listing(b, "main").await?;
            let keep = blist
                .iter()
                .filter(|(p, _, _)| {
                    [
                        "config.json",
                        "tokenizer.json",
                        "tokenizer_config.json",
                        "special_tokens_map.json",
                        "spm.model",
                        "vocab.txt",
                    ]
                    .contains(&p.as_str())
                })
                .map(|(p, s, _)| (p.clone(), *s))
                .collect();
            let at = format!("backbone/{b}/");
            files.extend(fetch_listed(b, &bsha, &blist, keep, dir, &at, done).await?);
        }
    }
    Ok((sha, files))
}

/// The files a model names, each at its own commit, whatever `revision` says.
async fn fetch_named(
    model: &Model,
    dir: &Path,
    done: &AtomicU64,
    total: Option<&AtomicU64>,
) -> Result<(String, Vec<MirrorFile>)> {
    if let Some(t) = total {
        t.store(model.bytes, Ordering::Relaxed);
    }
    let mut out = Vec::new();
    for f in &model.files {
        let hf = f.hf.as_deref().unwrap_or(&model.hf);
        let to = f.to.as_deref().unwrap_or(&f.path);
        let (sha, listing) = hf_listing(hf, &f.revision).await?;
        let (_, size, sha256) = listing
            .iter()
            .find(|(p, _, _)| *p == f.path)
            .with_context(|| format!("{hf} has no {} at {sha}", f.path))?;
        let url = format!(
            "https://huggingface.co/{hf}/resolve/{sha}/{}",
            url_path(&f.path)
        );
        let dest = dir.join(to);
        download(&url, &dest, Some(*size), None, sha256.as_deref(), done).await?;
        out.push(MirrorFile {
            path: to.to_string(),
            size: *size,
            blake3: blake3_file(&dest).await?,
        });
    }
    Ok((model.files[0].revision.clone(), out))
}

/// Download `keep` from `hf` at commit `sha` into `dir/at`.
async fn fetch_listed(
    hf: &str,
    sha: &str,
    listing: &[(String, u64, Option<String>)],
    keep: Vec<(String, u64)>,
    dir: &Path,
    at: &str,
    done: &AtomicU64,
) -> Result<Vec<MirrorFile>> {
    let mut files = Vec::new();
    for (path, size) in keep {
        let lfs = listing
            .iter()
            .find(|(p, _, _)| *p == path)
            .and_then(|(_, _, s)| s.clone());
        let url = format!(
            "https://huggingface.co/{hf}/resolve/{sha}/{}",
            url_path(&path)
        );
        let path = format!("{at}{path}");
        let dest = dir.join(&path);
        download(
            &url,
            &dest,
            if size > 0 { Some(size) } else { None },
            None,
            lfs.as_deref(),
            done,
        )
        .await?;
        let hash = blake3_file(&dest).await?;
        let size = tokio::fs::metadata(&dest).await?.len();
        files.push(MirrorFile {
            path,
            size,
            blake3: hash,
        });
    }
    Ok(files)
}

pub async fn blake3_file(path: &Path) -> Result<String> {
    let p = path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<String> {
        let mut h = blake3::Hasher::new();
        let mut f = std::fs::File::open(&p)?;
        std::io::copy(&mut f, &mut h)?;
        Ok(h.finalize().to_hex().to_string())
    })
    .await?
}

#[derive(Serialize, Deserialize)]
struct Complete {
    source: Source,
    revision: Option<String>,
    bytes: u64,
    at: u64,
}

/// Weights directories on disk with their size and last use (the marker's mtime).
fn cached_models() -> Vec<(String, PathBuf, u64, std::time::SystemTime)> {
    let Ok(rd) = std::fs::read_dir(weights_root()) else {
        return Vec::new();
    };
    rd.flatten()
        .filter_map(|e| {
            let dir = e.path();
            let marker = complete_marker(&dir);
            let md = std::fs::metadata(&marker).ok()?;
            let c: Complete = serde_json::from_slice(&std::fs::read(&marker).ok()?).ok()?;
            let id = e.file_name().to_string_lossy().replacen("--", "/", 1);
            Some((
                id,
                dir,
                c.bytes,
                md.modified().unwrap_or(std::time::UNIX_EPOCH),
            ))
        })
        .collect()
}

/// Which cached models to delete so `need` more bytes fit under `cap`:
/// least recently used first, never one in `keep`. (id, size, last use).
pub fn prune_plan(
    mut cached: Vec<(String, u64, std::time::SystemTime)>,
    need: u64,
    cap: u64,
    keep: &[String],
) -> Vec<String> {
    let mut total: u64 = cached.iter().map(|c| c.1).sum::<u64>() + need;
    cached.sort_by_key(|c| c.2);
    let mut out = Vec::new();
    for (id, size, _) in cached {
        if total <= cap {
            break;
        }
        if keep.contains(&id) {
            continue;
        }
        total = total.saturating_sub(size);
        out.push(id);
    }
    out
}

fn touch(path: &Path) {
    if let Ok(f) = std::fs::File::options().write(true).open(path) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
}

/// Make sure `model`'s weights are on disk, downloading them with progress
/// into `tracker`. c0mpute storage first (every file checked against its
/// committed blake3), Hugging Face only when there is no mirror or no
/// gateway served it and `hf_fallback` is on.
async fn ensure_weights(
    model: &'static Model,
    config: &ModelsConfig,
    done: Arc<AtomicU64>,
) -> Result<(PathBuf, Source)> {
    let dir = weights_dir(&model.id);
    if is_cached(&model.id) {
        touch(&complete_marker(&dir));
        return Ok((dir, Source::Disk));
    }
    let mirror = mirror(&model.id);
    let need = mirror.map(Mirror::bytes).unwrap_or(model.bytes);
    // Room on disk: prune least recently used weights under the cache cap,
    // then insist on the bytes plus a margin actually being free.
    let keep: Vec<String> = host()
        .lock()
        .map(|h| h.warm.keys().chain(h.loading.keys()).cloned().collect())
        .unwrap_or_default();
    let cached: Vec<(String, u64, std::time::SystemTime)> = cached_models()
        .into_iter()
        .map(|(id, _, b, t)| (id, b, t))
        .collect();
    for id in prune_plan(cached, need, config.cache_max_gb.saturating_mul(GIB), &keep) {
        info!(model = %id, "models: pruning least recently used weights");
        let _ = tokio::fs::remove_dir_all(weights_dir(&id)).await;
    }
    // What the other installs running here have yet to write is already spoken for.
    let promised: u64 = host()
        .lock()
        .map(|h| {
            h.loading
                .iter()
                .filter(|(id, t)| **id != model.id && t.phase == "downloading")
                .map(|(id, t)| {
                    t.total
                        .or_else(|| self::model(id).map(|m| m.bytes))
                        .unwrap_or(0)
                        .saturating_sub(t.done.load(Ordering::Relaxed))
                })
                .sum()
        })
        .unwrap_or(0);
    let free = free_disk().saturating_sub(promised);
    if free < need.saturating_add(DISK_MARGIN) {
        bail!(
            "not enough disk for {}: it needs {:.1} GB and this node has {:.1} GB free",
            model.id,
            need as f64 / GIB as f64,
            free.saturating_sub(DISK_MARGIN) as f64 / GIB as f64
        );
    }
    tokio::fs::create_dir_all(tmp_dir()).await?;
    let staging = tmp_dir().join(format!("{}.partial", model.id.replace('/', "--")));
    let _ = tokio::fs::remove_dir_all(&staging).await;
    let mut source = None;
    let mut revision = None;
    let mut why_hf = "no c0mpute mirror yet".to_string();
    if let Some(m) = mirror {
        set_tracker(&model.id, |t| {
            t.total = Some(m.bytes());
            t.source = Some(Source::C0mputeStorage);
        });
        let mut errors = Vec::new();
        for gw in config.gateways_now() {
            done.store(0, Ordering::Relaxed);
            match fetch_mirror(&gw, m, &staging, &done).await {
                Ok(()) => {
                    source = Some(Source::C0mputeStorage);
                    revision = Some(m.revision.clone());
                    break;
                }
                Err(e) => {
                    warn!(model = %model.id, gateway = %gw, err = %format!("{e:#}"), "models: mirror fetch failed");
                    errors.push(format!("{gw}: {e:#}"));
                    let _ = tokio::fs::remove_dir_all(&staging).await;
                }
            }
        }
        if source.is_none() {
            why_hf = format!("c0mpute storage unreachable: {}", errors.join("; "));
        }
    }
    if source.is_none() {
        if !config.hf_fallback {
            bail!(
                "{} is not on c0mpute storage ({why_hf}) and the Hugging Face fallback is off",
                model.id
            );
        }
        let reason = if mirror.is_some() {
            "c0mpute storage unreachable".to_string()
        } else {
            "no c0mpute mirror yet".to_string()
        };
        set_tracker(&model.id, |t| {
            t.source = Some(Source::HuggingFace {
                reason: reason.clone(),
            })
        });
        done.store(0, Ordering::Relaxed);
        let total = Arc::new(AtomicU64::new(0));
        let rev = mirror
            .map(|m| m.revision.clone())
            .unwrap_or_else(|| "main".into());
        // The total is known once the listing is read.
        let t2 = total.clone();
        let id = model.id.clone();
        let watcher = tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                let t = t2.load(Ordering::Relaxed);
                if t > 0 {
                    set_tracker(&id, |tr| tr.total = Some(t));
                    return;
                }
            }
        });
        let fetched = fetch_hf(model, &rev, &staging, &done, Some(&total)).await;
        watcher.abort();
        let (sha, _) = fetched.inspect_err(|_| {
            let s = staging.clone();
            tokio::spawn(async move {
                let _ = tokio::fs::remove_dir_all(s).await;
            });
        })?;
        info!(model = %model.id, reason = %why_hf, "models: fetched weights from Hugging Face");
        source = Some(Source::HuggingFace { reason });
        revision = Some(sha);
    }
    let source = source.expect("source");
    let bytes = done.load(Ordering::Relaxed);
    let marker = Complete {
        source: source.clone(),
        revision,
        bytes,
        at: now_secs(),
    };
    tokio::fs::write(
        complete_marker(&staging),
        serde_json::to_vec_pretty(&marker)?,
    )
    .await?;
    tokio::fs::create_dir_all(weights_root()).await?;
    let _ = tokio::fs::remove_dir_all(&dir).await;
    tokio::fs::rename(&staging, &dir)
        .await
        .context("move the weights into place")?;
    Ok((dir, source))
}

fn set_tracker(id: &str, f: impl FnOnce(&mut Tracker)) {
    if let Ok(mut h) = host().lock()
        && let Some(t) = h.loading.get_mut(id)
    {
        f(t);
    }
}

// ─── loads and calls ─────────────────────────────────────────────────────

/// What a successful [`ensure_warm`] did.
#[derive(Clone, Debug, Serialize)]
pub struct Loaded {
    pub status: ModelStatus,
    pub source: Option<String>,
    pub duration_ms: u64,
}

/// Warm models to unload (least recently used first) so `need` more bytes
/// fit under `cap` given `used`. (id, ram, last use).
pub fn evict_plan(
    mut warm: Vec<(String, u64, Instant)>,
    used: u64,
    need: u64,
    cap: u64,
) -> Vec<String> {
    warm.sort_by_key(|w| w.2);
    let mut used = used;
    let mut out = Vec::new();
    for (id, ram, _) in warm {
        if used + need <= cap {
            break;
        }
        used = used.saturating_sub(ram);
        out.push(id);
    }
    out
}

async fn unload_warm(id: &str) {
    let _ = worker_call(
        Runtime::of_id(id),
        json!({"op": "unload", "id": id}),
        Duration::from_secs(60),
    )
    .await;
    if let Ok(mut h) = host().lock() {
        h.warm.remove(id);
    }
}

/// Takes a model off the loading list however its load ends, even when the
/// load is dropped part way: otherwise it would read "installing" for ever.
struct LoadingGuard(&'static str);
impl Drop for LoadingGuard {
    fn drop(&mut self) {
        if let Ok(mut h) = host().lock() {
            h.loading.remove(self.0);
        }
    }
}

/// Load `model` into the worker (downloading it first if needed). Single
/// flight: a second call for the same model waits for the first.
pub async fn ensure_warm(model: &'static Model) -> Result<Loaded> {
    model.hostable().map_err(anyhow::Error::msg)?;
    let started = Instant::now();
    let touch_warm = || {
        host().lock().ok().and_then(|mut h| {
            h.warm.get_mut(&model.id).map(|w| {
                w.last_used = Instant::now();
            })
        })
    };
    if touch_warm().is_some() {
        return Ok(Loaded {
            status: ModelStatus::Warm,
            source: None,
            duration_ms: 0,
        });
    }
    let lock = load_lock(&model.id);
    let _g = lock.lock().await;
    if touch_warm().is_some() {
        return Ok(Loaded {
            status: ModelStatus::Warm,
            source: None,
            duration_ms: started.elapsed().as_millis() as u64,
        });
    }
    let config = config_now();
    let cap = config.ram_cap(total_ram());
    let need = model.ram_estimate();
    if need > cap {
        let e = format!(
            "{} needs about {:.1} GB of RAM; this node holds models in up to {:.1} GB",
            model.id,
            need as f64 / GIB as f64,
            cap as f64 / GIB as f64
        );
        record_error(&model.id, &e);
        bail!(e);
    }
    let done = Arc::new(AtomicU64::new(0));
    if let Ok(mut h) = host().lock() {
        h.errors.remove(&model.id);
        h.loading.insert(
            model.id.clone(),
            Tracker {
                started: Instant::now(),
                phase: "downloading",
                source: None,
                done: done.clone(),
                total: None,
                samples: VecDeque::new(),
            },
        );
    }
    let _loading = LoadingGuard(&model.id);
    let result = async {
        let (dir, source) = ensure_weights(model, &config, done.clone()).await?;
        if model.family.is_task() {
            ensure_task_runtime()
                .await
                .context("install the task model runtime")?;
        }
        set_tracker(&model.id, |t| t.phase = "loading");
        // Make room: unload least recently used warm models.
        let (warm, used) = host()
            .lock()
            .map(|h| {
                (
                    h.warm
                        .iter()
                        .map(|(k, w)| (k.clone(), w.ram, w.last_used))
                        .collect::<Vec<_>>(),
                    h.warm.values().map(|w| w.ram).sum::<u64>(),
                )
            })
            .unwrap_or_default();
        for id in evict_plan(warm, used, need, cap) {
            info!(model = %id, "models: unloading least recently used model to make room");
            unload_warm(&id).await;
        }
        if available_ram() < need.saturating_add(RAM_MARGIN) {
            // The box itself is short (other roles): unload everything else first.
            let others: Vec<String> = host()
                .lock()
                .map(|h| h.warm.keys().cloned().collect())
                .unwrap_or_default();
            for id in others {
                unload_warm(&id).await;
            }
            let avail = available_ram();
            if avail < need.saturating_add(RAM_MARGIN) {
                bail!(
                    "{} needs about {:.1} GB of RAM and this node has {:.1} GB free right now",
                    model.id,
                    need as f64 / GIB as f64,
                    avail as f64 / GIB as f64
                );
            }
        }
        let v = worker_call(
            Runtime::of(model.family),
            json!({"op": "load", "id": model.id, "path": dir, "family": model.family.name()}),
            CALL_TIMEOUT,
        )
        .await?;
        worker_ok(v).map_err(|(_, e)| anyhow!("{} did not load: {e}", model.id))?;
        touch(&complete_marker(&dir));
        Ok::<Source, anyhow::Error>(source)
    }
    .await;
    if let Ok(mut h) = host().lock() {
        h.loading.remove(&model.id);
        if result.is_ok() {
            h.warm.insert(
                model.id.clone(),
                Warm {
                    last_used: Instant::now(),
                    ram: need,
                },
            );
        }
    }
    match result {
        Ok(source) => {
            info!(model = %model.id, source = %source.label(), took_ms = started.elapsed().as_millis() as u64, "models: warm");
            write_state(true, None);
            Ok(Loaded {
                status: ModelStatus::Warm,
                source: Some(source.label()),
                duration_ms: started.elapsed().as_millis() as u64,
            })
        }
        Err(e) => {
            record_error(&model.id, &format!("{e:#}"));
            Err(e)
        }
    }
}

fn record_error(id: &str, e: &str) {
    if let Ok(mut h) = host().lock() {
        h.errors.insert(
            id.to_string(),
            (e.chars().take(300).collect(), Instant::now()),
        );
    }
}

/// Run one call. Model errors (bad input) come back as `ok: false` results.
pub async fn call(spec: &Spec) -> Result<Value> {
    let started = Instant::now();
    if let Err(e) = ensure_warm(spec.model).await {
        return Ok(
            json!({"v": 1, "ok": false, "status": 503, "error": format!("{e:#}"), "model": spec.model.id}),
        );
    }
    let req = match &spec.request {
        Request::Encode { texts, input_type } => {
            json!({"op": "encode", "id": spec.model.id, "texts": texts, "input_type": input_type})
        }
        Request::Score { query, documents } => {
            json!({"op": "score", "id": spec.model.id, "query": query, "documents": documents})
        }
        Request::Extract {
            texts,
            labels,
            threshold,
            multi_label,
        } => {
            json!({"op": "extract", "id": spec.model.id, "texts": texts, "labels": labels, "threshold": threshold, "multi_label": multi_label})
        }
        Request::Run { input } => {
            json!({"op": "run", "id": spec.model.id, "input": input})
        }
    };
    let running = Instant::now();
    let out = worker_call(Runtime::of(spec.model.family), req, CALL_TIMEOUT).await?;
    let mut result = match worker_ok(out) {
        Ok(v) => v,
        Err((status, error)) if status < 500 => {
            return Ok(
                json!({"v": 1, "ok": false, "status": status, "error": error, "model": spec.model.id}),
            );
        }
        Err((_, error)) => bail!("the model worker failed: {error}"),
    };
    note_run(&spec.model.id, running.elapsed());
    let tokens = result.get("tokens").and_then(Value::as_u64).unwrap_or(0);
    let obj = result.as_object_mut().expect("object");
    obj.remove("tokens");
    let units = obj.remove("units");
    let unit = obj.remove("unit");
    obj.insert("v".into(), json!(1));
    obj.insert("task".into(), json!(spec.task.name()));
    obj.insert("model".into(), json!(spec.model.id));
    obj.insert(
        "usage".into(),
        match units {
            Some(n) => json!({"units": n, "unit": unit}),
            None => json!({"input_tokens": tokens}),
        },
    );
    obj.insert(
        "duration_ms".into(),
        json!(started.elapsed().as_millis() as u64),
    );
    Ok(result)
}

/// Free a model on this node: unload it and delete its weights.
pub async fn unload(id: &str) -> Result<String> {
    model(id).with_context(|| format!("{id} is not in the catalog"))?;
    let warm = host()
        .lock()
        .map(|h| h.warm.contains_key(id))
        .unwrap_or(false);
    let mut done = Vec::new();
    if warm {
        unload_warm(id).await;
        done.push("unloaded it");
    }
    let dir = weights_dir(id);
    if dir.is_dir() {
        tokio::fs::remove_dir_all(&dir)
            .await
            .with_context(|| format!("delete {}", dir.display()))?;
        done.push("deleted its weights");
    }
    Ok(if done.is_empty() {
        format!("{id} was not on this node")
    } else {
        format!("{id}: {}", done.join(", "))
    })
}

// ─── gossip: what each node holds and its room ───────────────────────────

/// What a node publishes on [`STATE_TOPIC`].
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct NodeState {
    pub v: u32,
    /// The node's public name (`c0mpute node name`), when it set one.
    #[serde(default)]
    pub name: Option<String>,
    pub models: Vec<ModelState>,
    /// The RAM cap its warm models live under, and what they take now.
    #[serde(default)]
    pub ram_cap: u64,
    #[serde(default)]
    pub ram_used: u64,
    /// RAM the box has free right now.
    #[serde(default)]
    pub ram_free: u64,
    /// Free disk where the weights go.
    #[serde(default)]
    pub disk_free: u64,
    /// Model calls running now.
    #[serde(default)]
    pub busy: u32,
    /// Runs task models (`models.run`) now; a node from before them does not say so.
    #[serde(default)]
    pub tasks: bool,
    /// Download speed measured on recent downloads, bytes per second.
    #[serde(default)]
    pub down_bps: Option<u64>,
    /// The box's 1-minute load average over its CPUs: 1.0 is full.
    #[serde(default)]
    pub load: Option<f32>,
    /// Model id -> how long a call takes here, in ms, waiting included.
    #[serde(default)]
    pub run_ms: BTreeMap<String, u64>,
    pub published_at_ms: u64,
}

impl NodeState {
    fn status_of(&self, id: &str) -> ModelStatus {
        self.models
            .iter()
            .find(|m| m.id == id)
            .map(|m| m.state)
            .unwrap_or(ModelStatus::Cold)
    }
}

impl NodeState {
    /// (RAM, disk) the installs running on it have yet to take.
    fn promised(&self) -> (u64, u64) {
        self.models
            .iter()
            .filter(|m| m.state == ModelStatus::Loading)
            .filter_map(|s| model(&s.id).map(|m| (s, m)))
            .fold((0, 0), |(ram, disk), (s, m)| {
                let left = if s.phase.as_deref() == Some("loading") {
                    0
                } else {
                    s.bytes_total
                        .unwrap_or(m.bytes)
                        .saturating_sub(s.bytes_done.unwrap_or(0))
                };
                (ram + m.ram_estimate(), disk + left)
            })
    }
}

/// Free disk the task models' virtualenv (about 2 GB) and one model want
/// beside the space every node keeps free.
const TASK_DISK: u64 = 6 * GIB;

/// Whether the task models' virtualenv is built. Only then does a node offer
/// them: on a slow link the build takes hours, and the first caller picked such
/// a node and waited (2026-12-25).
fn tasks_ready() -> bool {
    Runtime::Tasks.marker().is_file()
}

/// Build the task models' virtualenv in the background, off any caller's time.
fn spawn_task_runtime() {
    tokio::spawn(async move {
        while !tasks_ready() {
            let python = crate::speech::find_uv().is_some() || interpreter(Runtime::Tasks).is_some();
            if python && free_disk() >= DISK_MARGIN + TASK_DISK {
                match ensure_task_runtime().await {
                    Ok(()) => info!("models: task runtime ready; serving models.run"),
                    Err(e) => {
                        warn!(err = %format!("{e:#}"), "models: could not build the task runtime")
                    }
                }
            }
            if !tasks_ready() {
                tokio::time::sleep(RETRY_BACKOFF).await;
            }
        }
    });
}

/// Whether a model that needs `need` bytes fits without unloading anything.
fn fits_beside(need: u64, used: u64, cap: u64, free: u64) -> bool {
    used.saturating_add(need) <= cap && free >= need.saturating_add(RAM_MARGIN)
}

/// Load [`TASK_WARM`] one after the other, skipping what does not fit. An
/// operator who chose the warm set (`[models] warm`) keeps exactly that one.
fn spawn_task_warm() {
    static RUNNING: AtomicBool = AtomicBool::new(false);
    if config_now().warm != default_warm() || RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        for m in TASK_WARM.iter().filter_map(|id| model(id)) {
            let state = local_state(&m.id).state;
            if !matches!(state, ModelStatus::Cold | ModelStatus::Cached) {
                continue;
            }
            let cap = config_now().ram_cap(total_ram());
            if !fits_beside(m.ram_estimate(), ram_used(), cap, available_ram()) {
                continue;
            }
            if let Err(e) = ensure_warm(m).await {
                warn!(model = %m.id, err = %format!("{e:#}"), "models: could not warm a task model");
            }
        }
        RUNNING.store(false, Ordering::SeqCst);
    });
}

/// This node's state now.
pub fn node_state() -> NodeState {
    let cap = config_now().ram_cap(total_ram());
    NodeState {
        v: 1,
        name: crate::capabilities::node_name(),
        models: if healthy() {
            model_states()
        } else {
            Vec::new()
        },
        ram_cap: cap,
        ram_used: ram_used(),
        ram_free: available_ram(),
        disk_free: free_disk(),
        busy: ACTIVE_JOBS.load(Ordering::Relaxed) as u32,
        tasks: healthy() && tasks_ready(),
        down_bps: crate::link_speed::live_bytes_per_s(),
        load: Some(
            (crate::diffusion::load_avg_1m() / crate::diffusion::logical_cpus().max(1) as f64) as f32,
        ),
        run_ms: host()
            .lock()
            .map(|h| h.run_ms.iter().map(|(k, v)| (k.clone(), *v)).collect())
            .unwrap_or_default(),
        published_at_ms: now_secs() * 1000,
    }
}

/// Publish this node's state (every second while a model loads, every 30 s
/// otherwise) and keep the default warm set warm when it fits. Started once.
pub fn spawn_state_loop(net: Arc<Libp2pNetwork>) {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    spawn_task_runtime();
    tokio::spawn(async move {
        let _ = net.subscribe(STATE_TOPIC).await;
        let mut last_publish = Instant::now() - Duration::from_secs(3600);
        let mut last_warm = Instant::now() - Duration::from_secs(3600);
        let mut last_sig: Vec<(String, ModelStatus, bool)> = Vec::new();
        loop {
            if healthy() && last_warm.elapsed() >= Duration::from_secs(5 * 60) {
                last_warm = Instant::now();
                if tasks_ready() {
                    spawn_task_warm();
                }
                for id in config_now().warm {
                    let Some(m) = model(&id) else { continue };
                    if local_state(&id).state == ModelStatus::Cold
                        || local_state(&id).state == ModelStatus::Cached
                    {
                        tokio::spawn(async move {
                            if let Err(e) = ensure_warm(m).await {
                                warn!(model = %m.id, err = %format!("{e:#}"), "models: could not warm the default set");
                            }
                        });
                    }
                }
            }
            let loading = host()
                .lock()
                .map(|h| !h.loading.is_empty())
                .unwrap_or(false);
            // A model that changed state (warm, unloaded, failed) is told at
            // once, so an install's progress bar turns "ready" without waiting
            // for the 30 s heartbeat.
            let changed = if loading {
                false
            } else {
                let sig: Vec<(String, ModelStatus, bool)> = model_states()
                    .into_iter()
                    .map(|s| (s.id, s.state, s.error.is_some()))
                    .collect();
                let changed = sig != last_sig;
                last_sig = sig;
                changed
            };
            if loading || changed || last_publish.elapsed() >= Duration::from_secs(15) {
                last_publish = Instant::now();
                if let Ok(bytes) = serde_json::to_vec(&node_state()) {
                    let _ = net.publish(STATE_TOPIC, bytes).await;
                }
            }
            tokio::time::sleep(if loading {
                Duration::from_secs(1)
            } else {
                Duration::from_secs(2)
            })
            .await;
        }
    });
}

// ─── bridge side: the board and node selection ───────────────────────────

/// Which node gets a model.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Pick {
    /// Already warm there: nothing to install.
    Warm(String),
    /// Being installed there now: follow that load.
    Loading(String),
    /// Install it there.
    Install(String),
}

impl Pick {
    pub fn peer(&self) -> &str {
        match self {
            Pick::Warm(p) | Pick::Loading(p) | Pick::Install(p) => p,
        }
    }
}

fn gb(b: u64) -> String {
    format!("{:.1} GB", b as f64 / GIB as f64)
}

/// A node that never measured its link is taken for a slow home one.
const DOWN_UNKNOWN: u64 = 2 * MIB;
/// Weights read from disk into memory, with the runtime's own start-up.
const DISK_READ: u64 = 200 * MIB;

/// How much slower work goes on a box this busy: 1.0 until its CPUs are full.
/// The number is another node's word, so it is bounded.
fn slowdown(s: &NodeState) -> f64 {
    f64::from(s.load.filter(|l| l.is_finite()).unwrap_or(0.0)).clamp(1.0, 20.0)
}

/// Seconds until `model` could answer on this node, from what it measures now.
fn ready_secs(model: &Model, s: &NodeState) -> u64 {
    let load = 3 + model.bytes / DISK_READ;
    let secs = match s.status_of(&model.id) {
        ModelStatus::Warm => return 0,
        ModelStatus::Cached => load,
        _ => {
            let bytes = mirror(&model.id).map(Mirror::bytes).unwrap_or(model.bytes);
            load + bytes / s.down_bps.unwrap_or(DOWN_UNKNOWN).max(1024)
        }
    };
    (secs as f64 * slowdown(s)) as u64
}

/// Milliseconds until a call sent now would be done on this node.
fn finish_ms(model: &Model, s: &NodeState) -> u64 {
    let run = s.run_ms.get(&model.id).copied().unwrap_or(10_000).min(600_000);
    let calls = f64::from(s.busy.min(100)) + 1.0;
    ready_secs(model, s) * 1000 + (run as f64 * calls * slowdown(s)) as u64
}

/// Pick the node that installs (or already holds) `model`, from what the
/// model-host nodes gossip. Pure.
///
/// 1. A node that has it warm (least busy first).
/// 2. A node loading it now (a second request follows that load).
/// 3. Otherwise a node it fits on: the RAM cap holds the model and the box
///    has the model's RAM plus a margin free (counting warm models it may
///    unload), and the disk holds the weights (unless they are cached there).
///    Room other installs there will take counts as taken.
///    Ranked: ready soonest by its measured download speed and load (weights
///    already cached need no download), disk room to spare, fits without unloading anything, least
///    busy, most free RAM.
///
/// Errors say in plain words why nothing fits.
pub fn select_node(
    model: &Model,
    nodes: &[(String, NodeState)],
) -> std::result::Result<Pick, String> {
    let able: Vec<(String, NodeState)>;
    let nodes = if model.family.is_task() {
        able = nodes.iter().filter(|(_, s)| s.tasks).cloned().collect();
        &able[..]
    } else {
        nodes
    };
    if nodes.is_empty() {
        return Err("no model-host node is online right now; try again in a few minutes".into());
    }
    let id = model.id.as_str();
    if let Some((p, _)) = nodes
        .iter()
        .filter(|(_, s)| s.status_of(id) == ModelStatus::Warm)
        .min_by_key(|(p, s)| (finish_ms(model, s), p.clone()))
    {
        return Ok(Pick::Warm(p.clone()));
    }
    if let Some((p, _)) = nodes
        .iter()
        .find(|(_, s)| s.status_of(id) == ModelStatus::Loading)
    {
        return Ok(Pick::Loading(p.clone()));
    }
    let need = model.ram_estimate();
    let disk = mirror(id).map(Mirror::bytes).unwrap_or(model.bytes);
    let mut fits: Vec<(u64, bool, bool, u32, std::cmp::Reverse<u64>, &String)> = nodes
        .iter()
        .filter_map(|(p, s)| {
            // Room the installs already running there will take.
            let (ram_taken, disk_taken) = s.promised();
            let ram_free = s.ram_free.saturating_sub(ram_taken);
            let disk_free = s.disk_free.saturating_sub(disk_taken);
            let ram_used = s.ram_used.saturating_add(ram_taken);
            let cached = s.status_of(id) == ModelStatus::Cached;
            if s.ram_cap < need {
                return None;
            }
            // Unloading every warm model hands its RAM back.
            if ram_free.saturating_add(s.ram_used) < need.saturating_add(RAM_MARGIN) {
                return None;
            }
            if !cached && disk_free < disk.saturating_add(DISK_MARGIN) {
                return None;
            }
            let no_evict = s.ram_cap.saturating_sub(ram_used) >= need
                && ram_free >= need.saturating_add(RAM_MARGIN);
            // A disk close to the space it keeps free is the last choice.
            let disk_tight = !cached && disk_free < disk.saturating_add(2 * DISK_MARGIN);
            Some((
                // Half a minute sooner matters more than a roomier box.
                ready_secs(model, s) / 30,
                disk_tight,
                !no_evict,
                s.busy,
                std::cmp::Reverse(ram_free),
                p,
            ))
        })
        .collect();
    fits.sort();
    if let Some(best) = fits.first() {
        return Ok(Pick::Install(best.5.clone()));
    }
    let most_ram = nodes
        .iter()
        .map(|(_, s)| s.ram_free.saturating_add(s.ram_used).min(s.ram_cap))
        .max()
        .unwrap_or(0);
    let most_disk = nodes.iter().map(|(_, s)| s.disk_free).max().unwrap_or(0);
    Err(format!(
        "no node with {} free RAM and {} free disk is online right now for {id} (the roomiest has {} RAM and {} disk); try again later",
        gb(need.saturating_add(RAM_MARGIN)),
        gb(disk.saturating_add(DISK_MARGIN)),
        gb(most_ram),
        gb(most_disk.saturating_sub(DISK_MARGIN.min(most_disk)))
    ))
}

/// A load the bridge started and has not yet seen on the node's gossip.
#[derive(Clone, Debug)]
struct Pending {
    peer: String,
    at_ms: u64,
    error: Option<String>,
}

/// Bridge side: the latest state each model-host node gossiped, the loads
/// this bridge started, node selection and routing.
#[derive(Clone, Default)]
pub struct Board {
    nodes: Arc<std::sync::RwLock<HashMap<String, (NodeState, u64)>>>,
    pending: Arc<std::sync::RwLock<HashMap<String, Pending>>>,
    /// model -> the node this bridge's own running load is on.
    active: Arc<std::sync::RwLock<HashMap<String, String>>>,
    /// (node, model) -> when its download-speed window opened, the bytes then.
    speed: Arc<std::sync::RwLock<SpeedWindows>>,
    /// (node, model) -> when it was found too slow or failed.
    avoid: Arc<std::sync::RwLock<HashMap<(String, String), u64>>>,
}

type SpeedWindows = HashMap<(String, String), (u64, u64)>;

/// A node's state is dropped this long after its last message.
pub const BOARD_TTL_MS: u64 = 90_000;
/// A started load that never shows up on the node's gossip is given up after this.
const PENDING_TTL_MS: u64 = 15 * 60_000;
/// A failed load is reported this long.
const PENDING_ERROR_TTL_MS: u64 = 120_000;

impl Board {
    pub fn run(&self, net: Arc<Libp2pNetwork>) {
        let me = self.clone();
        tokio::spawn(async move {
            if let Err(e) = net.subscribe(STATE_TOPIC).await {
                warn!(err = %e, "models board: subscribe failed");
                return;
            }
            let mut rx = net.messages();
            loop {
                let msg = match rx.recv().await {
                    Ok(m) => m,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => return,
                };
                if msg.topic != STATE_TOPIC {
                    continue;
                }
                let (Some(source), Ok(state)) =
                    (msg.source, serde_json::from_slice::<NodeState>(&msg.data))
                else {
                    continue;
                };
                me.observe(&source.to_base58(), state, now_secs() * 1000);
            }
        });
    }

    pub fn observe(&self, peer: &str, mut state: NodeState, now_ms: u64) {
        state.models.retain(|m| model(&m.id).is_some());
        state.models.truncate(catalog().models.len());
        state.name = state
            .name
            .as_deref()
            .and_then(crate::capabilities::sanitize_node_name);
        self.watch_speed(peer, &state, now_ms);
        // The node now reports a load this bridge started: its own word wins.
        if let Ok(mut p) = self.pending.write() {
            p.retain(|id, pend| {
                !(pend.peer == peer
                    && pend.error.is_none()
                    && state.models.iter().any(|m| {
                        m.id == *id && matches!(m.state, ModelStatus::Warm | ModelStatus::Loading)
                    }))
            });
        }
        if let Ok(mut b) = self.nodes.write() {
            b.insert(peer.to_string(), (state, now_ms));
            b.retain(|_, (_, at)| now_ms.saturating_sub(*at) < BOARD_TTL_MS);
        }
    }

    /// Mark a node too slow for a model when its download crawls for a whole window.
    fn watch_speed(&self, peer: &str, state: &NodeState, now_ms: u64) {
        let mut slow = Vec::new();
        if let Ok(mut sp) = self.speed.write() {
            sp.retain(|(p, id), _| {
                p != peer
                    || state
                        .models
                        .iter()
                        .any(|m| m.id == *id && m.phase.as_deref() == Some("downloading"))
            });
            for m in &state.models {
                let (Some("downloading"), Some(done)) = (m.phase.as_deref(), m.bytes_done) else {
                    continue;
                };
                let win = sp
                    .entry((peer.to_string(), m.id.clone()))
                    .or_insert((now_ms, done));
                if done < win.1 {
                    *win = (now_ms, done); // started over from another source
                }
                let ms = now_ms.saturating_sub(win.0);
                if ms >= SLOW_WINDOW_MS {
                    let left = m.bytes_total.unwrap_or(u64::MAX).saturating_sub(done);
                    // One that is nearly there is left to finish.
                    if (done - win.1) * 1000 / ms < SLOW_BYTES_PER_S && left > SLOW_BYTES_PER_S * 60
                    {
                        slow.push(m.id.clone());
                    }
                    *win = (now_ms, done);
                }
            }
        }
        for id in slow {
            warn!(model = %id, peer, "models board: the download there is too slow");
            self.avoid(&id, peer, now_ms);
        }
    }

    /// Pass `peer` over for `model_id` for a while.
    pub fn avoid(&self, model_id: &str, peer: &str, now_ms: u64) {
        if let Ok(mut a) = self.avoid.write() {
            a.retain(|_, at| now_ms.saturating_sub(*at) < AVOID_TTL_MS);
            a.insert((peer.to_string(), model_id.to_string()), now_ms);
        }
    }

    pub fn avoided(&self, model_id: &str, peer: &str, now_ms: u64) -> bool {
        self.avoid.read().is_ok_and(|a| {
            a.get(&(peer.to_string(), model_id.to_string()))
                .is_some_and(|at| now_ms.saturating_sub(*at) < AVOID_TTL_MS)
        })
    }

    /// Another node to move `model_id` to, when one fits that was not slow and did not fail.
    pub fn alternative(&self, model_id: &str, now_ms: u64) -> Option<Pick> {
        let nodes: Vec<_> = self
            .nodes_for(model_id, now_ms)
            .into_iter()
            .filter(|(p, s)| {
                s.status_of(model_id) == ModelStatus::Warm || !self.avoided(model_id, p, now_ms)
            })
            .collect();
        select_node(model(model_id)?, &nodes).ok()
    }

    /// The fresh nodes, with the loads started here that they do not report yet.
    fn nodes_for(&self, model_id: &str, now_ms: u64) -> Vec<(String, NodeState)> {
        let mut nodes = self.fresh(now_ms);
        let ids: Vec<String> = self
            .pending
            .read()
            .map(|p| p.keys().filter(|id| *id != model_id).cloned().collect())
            .unwrap_or_default();
        for id in ids {
            if let Some(p) = self.pending(&id, now_ms)
                && p.error.is_none()
                && let Some((_, s)) = nodes.iter_mut().find(|(n, _)| *n == p.peer)
                && s.status_of(&id) == ModelStatus::Cold
            {
                s.models.push(ModelState::plain(&id, ModelStatus::Loading));
            }
        }
        nodes
    }

    fn fresh(&self, now_ms: u64) -> Vec<(String, NodeState)> {
        let mut v: Vec<(String, NodeState)> = self
            .nodes
            .read()
            .map(|b| {
                b.iter()
                    .filter(|(_, (_, at))| now_ms.saturating_sub(*at) < BOARD_TTL_MS)
                    .map(|(p, (s, _))| (p.clone(), s.clone()))
                    .collect()
            })
            .unwrap_or_default();
        v.sort_by(|a, b| a.0.cmp(&b.0));
        v
    }

    fn pending(&self, id: &str, now_ms: u64) -> Option<Pending> {
        let p = self.pending.read().ok()?.get(id).cloned()?;
        let ttl = if p.error.is_some() {
            PENDING_ERROR_TTL_MS
        } else {
            PENDING_TTL_MS
        };
        (now_ms.saturating_sub(p.at_ms) < ttl).then_some(p)
    }

    fn node_label(&self, peer: &str, now_ms: u64) -> String {
        self.fresh(now_ms)
            .into_iter()
            .find(|(p, _)| p == peer)
            .and_then(|(_, s)| s.name)
            .unwrap_or_else(|| format!("node {}", &peer[peer.len().saturating_sub(8)..]))
    }

    /// Pick the node for `model_id`, counting loads this bridge started as loading.
    pub fn select(&self, model_id: &str, now_ms: u64) -> std::result::Result<Pick, String> {
        let m = model(model_id).ok_or_else(|| format!("{model_id} is not in the catalog"))?;
        m.hostable()?;
        if let Some(p) = self.pending(model_id, now_ms)
            && p.error.is_none()
            && !self.avoided(model_id, &p.peer, now_ms)
        {
            let nodes = self.fresh(now_ms);
            if !nodes
                .iter()
                .any(|(_, s)| s.status_of(model_id) == ModelStatus::Warm)
            {
                return Ok(Pick::Loading(p.peer));
            }
        }
        // Nodes that were slow or failed only when nothing else fits.
        match self.alternative(model_id, now_ms) {
            Some(p) => Ok(p),
            None => select_node(m, &self.nodes_for(model_id, now_ms)),
        }
    }

    /// The bridge started a load of `model_id` on `peer`.
    pub fn begin_load(&self, model_id: &str, peer: &str, now_ms: u64) {
        if let Ok(mut a) = self.active.write() {
            a.insert(model_id.to_string(), peer.to_string());
        }
        if let Ok(mut p) = self.pending.write() {
            p.insert(
                model_id.to_string(),
                Pending {
                    peer: peer.to_string(),
                    at_ms: now_ms,
                    error: None,
                },
            );
        }
    }

    /// The load job ended: `Err` keeps the reason to show for a while.
    pub fn end_load(&self, model_id: &str, outcome: std::result::Result<(), String>, now_ms: u64) {
        let on = self
            .active
            .write()
            .ok()
            .and_then(|mut a| a.remove(model_id));
        // The job ended but the node says it is still installing: its own word wins.
        if outcome.is_err()
            && let Some(peer) = on
            && !self.avoided(model_id, &peer, now_ms)
            && self
                .fresh(now_ms)
                .iter()
                .any(|(p, s)| *p == peer && s.status_of(model_id) == ModelStatus::Loading)
        {
            if let Ok(mut p) = self.pending.write() {
                p.remove(model_id);
            }
            return;
        }
        if let Ok(mut p) = self.pending.write() {
            match outcome {
                Ok(()) => {
                    // The node answered "warm": count it so until its next
                    // gossip says so itself (no "cached" blip in between).
                    if let Some(pend) = p.remove(model_id)
                        && let Ok(mut nodes) = self.nodes.write()
                        && let Some((state, _)) = nodes.get_mut(&pend.peer)
                    {
                        state.models.retain(|m| m.id != model_id);
                        state
                            .models
                            .push(ModelState::plain(model_id, ModelStatus::Warm));
                    }
                }
                Err(e) => {
                    let peer = p.get(model_id).map(|x| x.peer.clone()).unwrap_or_default();
                    p.insert(
                        model_id.to_string(),
                        Pending {
                            peer,
                            at_ms: now_ms,
                            error: Some(e),
                        },
                    );
                }
            }
        }
    }

    /// Routing: peers holding `model_id` warm, the one that would finish first
    /// ahead (its measured time for this model, its queue, its load).
    pub fn warm_peers(&self, model_id: &str, now_ms: u64) -> Vec<String> {
        self.ranked(model_id, now_ms, |m, s| {
            s.status_of(&m.id) == ModelStatus::Warm
        })
    }

    /// Peers to prefer for `model_id`: whoever would finish first of those
    /// that hold it warm, are loading it or have it on disk.
    pub fn preferred(&self, model_id: &str, now_ms: u64) -> Vec<String> {
        self.ranked(model_id, now_ms, |m, s| {
            s.status_of(&m.id) != ModelStatus::Cold
        })
    }

    /// Peers that hold `model_id` warm or could have it loaded within
    /// `within_secs`. Where a call goes when the warm ones did not take it.
    pub fn soon_peers(&self, model_id: &str, within_secs: u64, now_ms: u64) -> Vec<String> {
        self.ranked(model_id, now_ms, |m, s| match s.status_of(&m.id) {
            ModelStatus::Warm => true,
            ModelStatus::Loading => false,
            _ => {
                ready_secs(m, s) <= within_secs
                    && select_node(m, &[(String::new(), s.clone())]).is_ok()
            }
        })
    }

    fn ranked(
        &self,
        model_id: &str,
        now_ms: u64,
        keep: impl Fn(&Model, &NodeState) -> bool,
    ) -> Vec<String> {
        let Some(m) = model(model_id) else {
            return Vec::new();
        };
        let mut v: Vec<(u64, String)> = self
            .fresh(now_ms)
            .into_iter()
            .filter(|(p, s)| {
                keep(m, s)
                    && (s.status_of(model_id) == ModelStatus::Warm
                        || !self.avoided(model_id, p, now_ms))
            })
            .map(|(p, s)| (finish_ms(m, &s), p))
            .collect();
        v.sort();
        v.into_iter().map(|(_, p)| p).collect()
    }

    /// `{ id, status, warm_nodes, warm_on, cached_nodes, loading: [...], error? }` for one model.
    pub fn model_view(&self, model_id: &str, now_ms: u64) -> Value {
        let mut warm = Vec::new();
        let mut cached = 0usize;
        let mut loading = Vec::new();
        let mut node_error = None;
        let mut slow_on = None;
        let active = self
            .active
            .read()
            .ok()
            .and_then(|a| a.get(model_id).cloned());
        for (peer, s) in self.fresh(now_ms) {
            let Some(m) = s.models.iter().find(|m| m.id == model_id) else {
                continue;
            };
            let node = s
                .name
                .clone()
                .unwrap_or_else(|| format!("node {}", &peer[peer.len().saturating_sub(8)..]));
            match m.state {
                ModelStatus::Warm => warm.push(node),
                ModelStatus::Cached => cached += 1,
                // Too slow and nobody is waiting on it: not an install to follow.
                ModelStatus::Loading
                    if self.avoided(model_id, &peer, now_ms)
                        && active.as_deref() != Some(peer.as_str()) =>
                {
                    slow_on = Some(format!(
                        "the download on {node} is too slow; try again to use another node"
                    ));
                }
                ModelStatus::Loading => loading.push(json!({
                    "node": node, "peer": peer, "phase": m.phase, "source": m.source,
                    "bytes_done": m.bytes_done, "bytes_total": m.bytes_total,
                    "percent": m.percent, "eta_s": m.eta_s,
                })),
                ModelStatus::Cold => {}
            }
            if m.error.is_some() {
                node_error = m.error.clone();
            }
        }
        let pending = self.pending(model_id, now_ms);
        if loading.is_empty()
            && warm.is_empty()
            && let Some(p) = &pending
            && p.error.is_none()
        {
            // Started here; the node has not reported it yet.
            loading.push(json!({"node": self.node_label(&p.peer, now_ms), "peer": p.peer, "phase": "starting"}));
        }
        let error = pending.and_then(|p| p.error).or(node_error).or(slow_on);
        let status = if !warm.is_empty() {
            "warm"
        } else if !loading.is_empty() {
            "loading"
        } else if error.is_some() {
            "error"
        } else if cached > 0 {
            "cached"
        } else {
            "cold"
        };
        let mut v = json!({ "id": model_id, "status": status, "warm_nodes": warm.len(), "warm_on": warm, "cached_nodes": cached, "loading": loading });
        if status == "error" {
            v["error"] = json!(error);
        }
        v
    }

    /// Every hosted model's status, and how many model-host nodes report.
    pub fn summary(&self, now_ms: u64) -> Value {
        let nodes = self.fresh(now_ms).len();
        let models: serde_json::Map<String, Value> = hosted()
            .map(|m| (m.id.clone(), self.model_view(&m.id, now_ms)))
            .collect();
        json!({ "nodes": nodes, "models": models })
    }
}

// ─── worker runners ──────────────────────────────────────────────────────

struct Busy;
impl Busy {
    fn new() -> Self {
        ACTIVE_JOBS.fetch_add(1, Ordering::Relaxed);
        Busy
    }
}
impl Drop for Busy {
    fn drop(&mut self) {
        ACTIVE_JOBS.fetch_sub(1, Ordering::Relaxed);
    }
}

pub fn spawn_runner(
    task: Task,
    net: Arc<Libp2pNetwork>,
    store: ChunkStore,
    load: WorkerLoad,
) -> mpsc::Sender<AcceptedJob> {
    let (tx, mut rx) = mpsc::channel::<AcceptedJob>(16);
    tokio::spawn(async move {
        while let Some(job) = rx.recv().await {
            let Some(slot) = load.acquire().await else {
                return;
            };
            let net = net.clone();
            let store = store.clone();
            let load = load.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let _busy = Busy::new();
                let started = Instant::now();
                let job_id = job.accept.job_id.clone();
                match crate::job_control::cancellable(
                    &job.accept.job_id,
                    run_job(task, &net, &store, &job),
                )
                .await
                {
                    Ok(hash) => {
                        load.record_job(started.elapsed());
                        info!(%job_id, %hash, task = task.name(), "models runner: job complete");
                        publish_receipt(&net, &job.accept, Some(hash), JobStatus::Completed).await;
                    }
                    Err(error) => {
                        warn!(%job_id, task = task.name(), err = %format!("{error:#}"), "models runner: job failed");
                        publish_receipt(&net, &job.accept, None, JobStatus::Failed).await;
                    }
                }
            });
        }
    });
    tx
}

async fn run_job(
    task: Task,
    net: &Libp2pNetwork,
    store: &ChunkStore,
    job: &AcceptedJob,
) -> Result<String> {
    let spec = crate::workflow::resolve_spec(net, job).await?;
    let spec = parse_spec(task, &spec).map_err(anyhow::Error::msg)?;
    if !healthy() {
        bail!("the model host runtime is not running on this node");
    }
    let result = tokio::time::timeout(JOB_TIMEOUT, call(&spec))
        .await
        .context("the call timed out")??;
    let bytes = serde_json::to_vec(&result)?;
    if bytes.len() > MAX_RESULT_BYTES {
        bail!("result is over the {MAX_RESULT_BYTES}-byte limit");
    }
    crate::pieces::publish_result_bytes(net, store, &job.accept, &bytes)
        .await
        .context("publish the model result")
}

pub fn spawn_load_runner(
    net: Arc<Libp2pNetwork>,
    store: ChunkStore,
) -> mpsc::Sender<AcceptedJob> {
    let (tx, mut rx) = mpsc::channel::<AcceptedJob>(16);
    tokio::spawn(async move {
        while let Some(job) = rx.recv().await {
            // No slot and no share of the node budget: an install is mostly a
            // download, and one that held them for many minutes on a slow link
            // kept this node from running the models it already had.
            let net = net.clone();
            let store = store.clone();
            tokio::spawn(async move {
                let run = async {
                    let spec = crate::workflow::resolve_spec(&net, &job).await?;
                    let m = parse_load_spec(&spec).map_err(anyhow::Error::msg)?;
                    if !healthy() {
                        bail!("the model host runtime is not running on this node");
                    }
                    let result = match tokio::time::timeout(
                        JOB_TIMEOUT,
                        // Its own task: a job that times out or is cancelled
                        // does not throw the download away.
                        tokio::spawn(ensure_warm(m)),
                    )
                    .await
                    .map(|r| r.unwrap_or_else(|e| Err(anyhow!("the load crashed: {e}"))))
                    {
                        Ok(Ok(l)) => json!({"v": 1, "ok": true, "model": m.id, "response": {
                            "status": l.status, "model": m.id, "source": l.source, "duration_ms": l.duration_ms,
                            "node": crate::capabilities::node_name(),
                        }}),
                        Ok(Err(e)) => {
                            json!({"v": 1, "ok": false, "status": 503, "model": m.id, "error": format!("{e:#}")})
                        }
                        Err(_) => {
                            json!({"v": 1, "ok": false, "status": 504, "model": m.id, "error": "the load did not finish in 14 minutes"})
                        }
                    };
                    crate::pieces::publish_result_bytes(
                        &net,
                        &store,
                        &job.accept,
                        &serde_json::to_vec(&result)?,
                    )
                    .await
                    .context("publish models.load result")
                };
                match crate::job_control::cancellable(&job.accept.job_id, run).await {
                    Ok(hash) => {
                        publish_receipt(&net, &job.accept, Some(hash), JobStatus::Completed).await
                    }
                    Err(e) => {
                        warn!(job_id = %job.accept.job_id, err = %format!("{e:#}"), "models load: failed");
                        publish_receipt(&net, &job.accept, None, JobStatus::Failed).await;
                    }
                }
            });
        }
    });
    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_is_commercial_and_complete() {
        let c = catalog();
        assert!(c.models.len() >= 100, "{} models", c.models.len());
        let mut ids = std::collections::HashSet::new();
        for m in &c.models {
            assert!(
                license_is_commercial(&m.license),
                "{} has license {:?}",
                m.id,
                m.license
            );
            assert!(!m.tasks.is_empty(), "{} has no tasks", m.id);
            assert!(ids.insert(m.id.as_str()), "{} is listed twice", m.id);
            assert!(
                m.id.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-._/".contains(c))
                    && !m.id.contains(".."),
                "{} is not URL-path safe",
                m.id
            );
            if m.family.built() && m.refused.is_none() {
                assert!(m.bytes > 0, "{} is hosted but has no size", m.id);
            }
        }
        for e in &c.excluded {
            assert!(
                !c.models.iter().any(|m| m.hf == e.hf || m.id == e.hf),
                "{} is excluded but listed",
                e.hf
            );
        }
        for l in ["cc-by-nc-4.0", "gemma", "other:customized-nscl-v1", "", "?"] {
            assert!(!license_is_commercial(l), "{l}");
        }
        assert!(license_is_commercial("Apache-2.0"));
        // Later families say coming soon.
        let fams: std::collections::HashSet<Family> = hosted().map(|m| m.family).collect();
        assert_eq!(
            fams,
            [
                Family::Dense,
                Family::Rerank,
                Family::Sparse,
                Family::Colbert,
                Family::Gliner,
                Family::ZeroShot,
                Family::Cutout,
                Family::Upscale,
                Family::Detect,
                Family::Mesh,
                Family::Diarize,
                Family::Forecast
            ]
            .into_iter()
            .collect()
        );
        assert!(
            model("openai/whisper-large-v3-turbo")
                .unwrap()
                .hostable()
                .unwrap_err()
                .contains("coming soon")
        );
        for id in DEFAULT_WARM {
            assert!(model(id).is_some_and(|m| m.hostable().is_ok()), "{id}");
        }
    }

    #[test]
    fn mirrors_are_consistent() {
        for (id, m) in &mirrors().models {
            let cm = model(id).unwrap_or_else(|| panic!("mirror for unknown model {id}"));
            assert!(cm.hostable().is_ok(), "{id} is mirrored but not hosted");
            assert_eq!(
                set_hash(&m.files),
                m.hash,
                "{id}: the set hash does not match its files"
            );
            assert!(
                m.files
                    .iter()
                    .all(|f| safe_rel_path(&f.path) && f.blake3.len() == 64),
                "{id}"
            );
            assert!(
                m.site.len() == 20 && m.site.bytes().all(|b| b.is_ascii_hexdigit()),
                "{id}: site id"
            );
        }
        for id in DEFAULT_WARM {
            assert!(
                mirror(id).is_some(),
                "default warm model {id} must be mirrored"
            );
        }
    }

    #[test]
    fn spec_validation() {
        let ok = json!({"v":1,"model":"sentence-transformers/all-MiniLM-L6-v2","texts":["hi"]});
        let s = parse_spec(Task::Encode, &ok).unwrap();
        assert_eq!(
            s.request,
            Request::Encode {
                texts: vec!["hi".into()],
                input_type: None
            }
        );
        assert!(
            parse_spec(Task::Score, &ok)
                .unwrap_err()
                .contains("does not do score")
        );
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":2,"model":"BAAI/bge-m3","texts":["x"]})
            )
            .is_err()
        );
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"nope/nope","texts":["x"]})
            )
            .unwrap_err()
            .contains("not served")
        );
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"BAAI/bge-m3","texts":[]})
            )
            .is_err()
        );
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"BAAI/bge-m3","texts":[1]})
            )
            .is_err()
        );
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"BAAI/bge-m3","texts":["x"],"input_type":"x"})
            )
            .is_err()
        );
        let q = parse_spec(
            Task::Encode,
            &json!({"v":1,"model":"BAAI/bge-m3","texts":["x"],"input_type":"query"}),
        )
        .unwrap();
        assert_eq!(
            q.request,
            Request::Encode {
                texts: vec!["x".into()],
                input_type: Some("query".into())
            }
        );
        let many: Vec<String> = (0..=MAX_ENCODE_ITEMS).map(|_| "x".into()).collect();
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"BAAI/bge-m3","texts":many})
            )
            .is_err()
        );
        // Extraction: GLiNER and zero-shot models, with labels.
        let x = json!({"v":1,"model":"urchade/gliner_small-v2.1","texts":["Marie Curie"],"labels":["person"],"threshold":0.3});
        assert_eq!(
            parse_spec(Task::Extract, &x).unwrap().request,
            Request::Extract {
                texts: vec!["Marie Curie".into()],
                labels: vec!["person".into()],
                threshold: Some(0.3),
                multi_label: false
            }
        );
        for bad in [
            json!({"v":1,"model":"urchade/gliner_small-v2.1","texts":["x"]}),
            json!({"v":1,"model":"urchade/gliner_small-v2.1","texts":["x"],"labels":[" "]}),
            json!({"v":1,"model":"urchade/gliner_small-v2.1","texts":["x"],"labels":["a"],"threshold":2}),
            json!({"v":1,"model":"BAAI/bge-m3","texts":["x"],"labels":["a"]}),
        ] {
            assert!(parse_spec(Task::Extract, &bad).is_err(), "{bad}");
        }
        // Multi-vector models score; they do not embed.
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"colbert-ir/colbertv2.0","texts":["x"]})
            )
            .unwrap_err()
            .contains("models.score")
        );
        assert!(
            parse_spec(
                Task::Score,
                &json!({"v":1,"model":"colbert-ir/colbertv2.0","query":"q","documents":["d"]})
            )
            .is_ok()
        );
        // A later-phase family is refused with "coming soon".
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"openai/clip-vit-base-patch32","texts":["x"]})
            )
            .unwrap_err()
            .contains("coming soon")
        );
        // Score: a reranker, or a dense model by cosine; never a sparse encoder.
        let r = json!({"v":1,"model":"Alibaba-NLP/gte-reranker-modernbert-base","query":"q","documents":["a","b"]});
        assert!(matches!(
            parse_spec(Task::Score, &r).unwrap().request,
            Request::Score { .. }
        ));
        assert!(
            parse_spec(
                Task::Score,
                &json!({"v":1,"model":"BAAI/bge-m3","query":"q","documents":["a"]})
            )
            .is_ok()
        );
        assert!(parse_spec(Task::Score, &json!({"v":1,"model":"Alibaba-NLP/gte-reranker-modernbert-base","query":"","documents":["a"]})).is_err());
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"Alibaba-NLP/gte-reranker-modernbert-base","texts":["a"]})
            )
            .is_err()
        );
        let big = "y".repeat(crate::workflow::MAX_SPEC_BYTES);
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"BAAI/bge-m3","texts":[big]})
            )
            .is_err()
        );
        assert!(parse_load_spec(&json!({"v":1,"model":"BAAI/bge-m3"})).is_ok());
        assert!(parse_load_spec(&json!({"v":1,"model":"nope"})).is_err());
    }

    #[test]
    fn task_models() {
        for m in hosted() {
            // A task model names its files and only runs; no other model does either.
            assert_eq!(m.family.is_task(), !m.files.is_empty(), "{}", m.id);
            assert_eq!(m.family.is_task(), m.tasks == [Task::Run], "{}", m.id);
            for f in &m.files {
                assert!(safe_rel_path(&f.path), "{}", m.id);
                assert!(f.to.as_deref().is_none_or(safe_rel_path), "{}", m.id);
                assert!(
                    f.revision.len() == 40 && f.revision.bytes().all(|b| b.is_ascii_hexdigit()),
                    "{} is not pinned to a commit",
                    m.id
                );
            }
        }
        let id = "onnx-community/BiRefNet_lite-ONNX";
        let ok = json!({"v":1,"model":id,"input":{"image":"aGk="}});
        let s = parse_spec(Task::Run, &ok).unwrap();
        assert_eq!(Runtime::of(s.model.family), Runtime::Tasks);
        assert!(parse_spec(Task::Run, &json!({"v":1,"model":id,"input":"x"})).is_err());
        assert!(parse_spec(Task::Encode, &json!({"v":1,"model":id,"texts":["x"]})).is_err());
        assert!(parse_spec(Task::Run, &json!({"v":1,"model":"BAAI/bge-m3","input":{}})).is_err());
        assert!(valid_result(&json!({"v":1,"ok":true,"output":{}})));
        assert_ne!(Runtime::Text.marker(), Runtime::Tasks.marker());
        // One of each family is kept warm, and all fit under the largest cap.
        let warm: Vec<&Model> = TASK_WARM.iter().map(|id| model(id).unwrap()).collect();
        let fams: std::collections::HashSet<Family> = warm.iter().map(|m| m.family).collect();
        assert_eq!(fams.len(), 6);
        assert!(warm.iter().all(|m| m.family.is_task() && m.hostable().is_ok()));
        assert!(warm.iter().map(|m| m.ram_estimate()).sum::<u64>() < 20 * GIB);
        assert!(fits_beside(4 * GIB, 6 * GIB, 10 * GIB, 6 * GIB));
        assert!(!fits_beside(4 * GIB, 7 * GIB, 10 * GIB, 60 * GIB));
        assert!(!fits_beside(4 * GIB, 0, 10 * GIB, 5 * GIB));
        assert!(Runtime::Text.python_ok((3, 10)) && !Runtime::Tasks.python_ok((3, 11)));
        assert!(Runtime::Tasks.python_ok((3, 12)) && !Runtime::Tasks.python_ok((3, 14)));

        // A node from before task models is never asked to install one.
        let state = |tasks| NodeState {
            tasks,
            ..node("n", 64 * GIB, 0, 60 * GIB, 500 * GIB, 0, vec![])
        };
        let old = vec![("old".to_string(), state(false))];
        assert!(select_node(s.model, &old).is_err());
        let both = vec![old[0].clone(), ("new".to_string(), state(true))];
        assert_eq!(select_node(s.model, &both), Ok(Pick::Install("new".into())));
        let was: NodeState =
            serde_json::from_value(json!({"v":1,"models":[],"published_at_ms":0})).unwrap();
        assert!(!was.tasks);
    }

    #[test]
    fn gliner_files() {
        // Half-precision copies are not the weights: the .bin is.
        let s = |v: &[&str]| v.iter().map(|p| (p.to_string(), 1)).collect::<Vec<_>>();
        let got: Vec<String> = wanted_files(&s(&[
            "gliner_config.json",
            "model.bf16.safetensors",
            "model.fp16.safetensors",
            "pytorch_model.bin",
            "rng_state.pth",
            "trainer_state.json",
        ]))
        .into_iter()
        .map(|(p, _)| p)
        .collect();
        assert_eq!(got, ["gliner_config.json", "pytorch_model.bin"]);
        // Only known encoders are fetched, whatever the config says.
        let c = json!({"model_name": "microsoft/deberta-v3-large", "labels_encoder": "BAAI/bge-small-en-v1.5"});
        assert_eq!(
            backbones(&c),
            ["microsoft/deberta-v3-large", "BAAI/bge-small-en-v1.5"]
        );
        assert!(backbones(&json!({"model_name": "evil/../x", "labels_encoder": null})).is_empty());
    }

    #[test]
    fn results_and_tags() {
        assert!(valid_result(&json!({"v":1,"ok":true,"vectors":[]})));
        assert!(valid_result(&json!({"v":1,"ok":true,"scores":[0.5]})));
        assert!(valid_result(
            &json!({"v":1,"ok":true,"response":{"status":"warm"}})
        ));
        assert!(valid_result(&json!({"v":1,"ok":false,"error":"bad"})));
        assert!(!valid_result(&json!({"v":1,"ok":true})));
        assert!(!valid_result(&json!({"v":2,"ok":true,"vectors":[]})));
        for t in Task::SERVED {
            assert_eq!(Task::from_workload(t.workload()), Some(t));
            assert_eq!(
                required_capabilities(t),
                vec![ROLE_TAG.to_string(), t.tag()]
            );
        }
        assert_eq!(Task::Score.tag(), "c0mpute:models:task:score");
        assert!(valid_result(&json!({"v":1,"ok":true,"results":[]})));
        assert_eq!(Task::from_workload("models.load"), None);
    }

    #[test]
    fn files_and_hashes() {
        let files: Vec<(String, u64)> = [
            ("model.safetensors", 1000),
            ("pytorch_model.bin", 1000),
            ("onnx/model.onnx", 500),
            ("openvino/openvino_model.xml", 5),
            ("tokenizer.json", 10),
            ("1_Pooling/config.json", 1),
            ("README.md", 3),
            (".gitattributes", 1),
            ("training_args.bin", 9),
            ("../escape", 1),
        ]
        .iter()
        .map(|(p, s)| (p.to_string(), *s))
        .collect();
        let keep: Vec<String> = wanted_files(&files).into_iter().map(|f| f.0).collect();
        assert_eq!(
            keep,
            vec![
                "model.safetensors",
                "tokenizer.json",
                "1_Pooling/config.json"
            ]
        );
        // No safetensors: the .bin is the weights.
        assert_eq!(wanted_files(&[("pytorch_model.bin".into(), 7)]).len(), 1);
        assert!(
            !safe_rel_path("/etc/passwd")
                && !safe_rel_path("a/../b")
                && !safe_rel_path("a\\b")
                && safe_rel_path("2_Dense/model.safetensors")
        );
        let f = |p: &str| MirrorFile {
            path: p.into(),
            size: 1,
            blake3: "0".repeat(64),
        };
        assert_eq!(
            set_hash(&[f("a"), f("b")]),
            set_hash(&[f("b"), f("a")]),
            "order does not matter"
        );
        assert_ne!(set_hash(&[f("a")]), set_hash(&[f("b")]));
    }

    #[test]
    fn progress_and_plans() {
        let (pct, eta) = progress(400, Some(1000), &[(1.0, 200), (3.0, 400)]);
        assert_eq!((pct, eta), (Some(40.0), Some(6)));
        assert_eq!(
            progress(1000, Some(1000), &[(0.0, 1000)]),
            (Some(99.0), None)
        );
        assert_eq!(progress(5, None, &[]), (None, None));
        let t = |s| std::time::UNIX_EPOCH + Duration::from_secs(s);
        let cached = vec![
            ("new".to_string(), 10 * GIB, t(300)),
            ("old".to_string(), 10 * GIB, t(100)),
            ("mid".to_string(), 10 * GIB, t(200)),
        ];
        assert!(prune_plan(cached.clone(), 0, 30 * GIB, &[]).is_empty());
        assert_eq!(
            prune_plan(cached.clone(), 5 * GIB, 30 * GIB, &[]),
            vec!["old"]
        );
        assert_eq!(
            prune_plan(cached, 5 * GIB, 30 * GIB, &["old".to_string()]),
            vec!["mid"],
            "a warm model is kept"
        );
        let now = Instant::now();
        let warm = vec![
            ("a".to_string(), 2 * GIB, now),
            ("b".to_string(), 2 * GIB, now - Duration::from_secs(60)),
        ];
        assert!(evict_plan(warm.clone(), 4 * GIB, GIB, 6 * GIB).is_empty());
        assert_eq!(
            evict_plan(warm.clone(), 4 * GIB, 3 * GIB, 6 * GIB),
            vec!["b"],
            "least recently used first"
        );
        assert_eq!(evict_plan(warm, 4 * GIB, 6 * GIB, 6 * GIB), vec!["b", "a"]);
        // 3.14 breaks ModernBERT (torch.compile is refused there).
        assert!(
            python_supported((3, 12)) && python_supported((3, 13)) && python_supported((3, 10))
        );
        assert!(!python_supported((3, 14)) && !python_supported((3, 9)));
        let c = ModelsConfig::default();
        assert_eq!(c.ram_cap(16 * GIB), 16 * GIB / 10 * 4);
        assert_eq!(c.ram_cap(128 * GIB), 24 * GIB);
        assert_eq!(
            ModelsConfig {
                ram_cap_gb: Some(3.0),
                ..c.clone()
            }
            .ram_cap(64 * GIB),
            3 * GIB
        );
        if std::env::var_os("C0MPUTE_MODELS").is_none() {
            assert_eq!(gate_reason(&c, 16 * GIB, 100 * GIB), None);
            assert!(gate_reason(&c, 4 * GIB, 100 * GIB).unwrap().contains("RAM"));
            // Below the 5 GB model-host free-disk floor: refused.
            assert!(gate_reason(&c, 16 * GIB, 2 * GIB).unwrap().contains("disk"));
        }
        assert!(
            gate_reason(
                &ModelsConfig {
                    enabled: false,
                    ..c
                },
                16 * GIB,
                100 * GIB
            )
            .unwrap()
            .contains("turned off")
        );
    }

    fn node(
        name: &str,
        ram_cap: u64,
        ram_used: u64,
        ram_free: u64,
        disk_free: u64,
        busy: u32,
        models: Vec<(&str, ModelStatus)>,
    ) -> NodeState {
        NodeState {
            v: 1,
            name: Some(name.into()),
            models: models
                .into_iter()
                .map(|(id, s)| ModelState::plain(id, s))
                .collect(),
            ram_cap,
            ram_used,
            ram_free,
            disk_free,
            busy,
            tasks: false,
            down_bps: None,
            load: None,
            run_ms: BTreeMap::new(),
            published_at_ms: 0,
        }
    }

    #[test]
    fn selector_picks_warm_then_loading_then_roomiest_fit() {
        let big = model("BAAI/bge-reranker-v2-m3").unwrap(); // ~2.2 GB weights, ~3 GB RAM
        let need = big.ram_estimate();
        assert!(need > 2 * GIB && need < 4 * GIB, "{need}");
        let roomy = node("roomy", 12 * GIB, 0, 20 * GIB, 200 * GIB, 0, vec![]);
        let small = node("small", 2 * GIB, 0, 20 * GIB, 200 * GIB, 0, vec![]);
        let full_disk = node("disk", 12 * GIB, 0, 20 * GIB, 3 * GIB, 0, vec![]);
        let busy = node("busy", 12 * GIB, 0, 20 * GIB, 200 * GIB, 5, vec![]);
        // Nothing online.
        assert!(
            select_node(big, &[])
                .unwrap_err()
                .contains("no model-host node is online")
        );
        // Only the node that fits is chosen; the busy one ranks after the idle one.
        let nodes = vec![
            ("pSmall".to_string(), small.clone()),
            ("pBusy".to_string(), busy.clone()),
            ("pRoomy".to_string(), roomy.clone()),
            ("pDisk".to_string(), full_disk.clone()),
        ];
        assert_eq!(select_node(big, &nodes), Ok(Pick::Install("pRoomy".into())));
        // Weights already cached on a node beat a roomier one, even with a full disk.
        let mut cached = full_disk.clone();
        cached.models = vec![ModelState::plain(&big.id, ModelStatus::Cached)];
        let mut n2 = nodes.clone();
        n2.push(("pCached".into(), cached));
        assert_eq!(select_node(big, &n2), Ok(Pick::Install("pCached".into())));
        // Loading somewhere: follow that load.
        let mut loading = roomy.clone();
        loading.models = vec![ModelState::plain(&big.id, ModelStatus::Loading)];
        n2.push(("pLoading".into(), loading));
        assert_eq!(select_node(big, &n2), Ok(Pick::Loading("pLoading".into())));
        // Warm somewhere: use it, least busy warm node first.
        let mut warm_busy = busy.clone();
        warm_busy.models = vec![ModelState::plain(&big.id, ModelStatus::Warm)];
        let mut warm_idle = roomy.clone();
        warm_idle.models = vec![ModelState::plain(&big.id, ModelStatus::Warm)];
        n2.push(("pWarmBusy".into(), warm_busy));
        n2.push(("pWarmIdle".into(), warm_idle));
        assert_eq!(select_node(big, &n2), Ok(Pick::Warm("pWarmIdle".into())));
        // A node whose free RAM only fits once it unloads its warm models still
        // fits, but ranks after one that fits as it is.
        let tight = node("tight", 12 * GIB, 6 * GIB, need - GIB, 200 * GIB, 0, vec![]);
        let loose = node("loose", 12 * GIB, 0, need + 3 * GIB, 200 * GIB, 3, vec![]);
        assert_eq!(
            select_node(big, &[("pTight".into(), tight.clone())]),
            Ok(Pick::Install("pTight".into()))
        );
        assert_eq!(
            select_node(big, &[("pTight".into(), tight), ("pLoose".into(), loose)]),
            Ok(Pick::Install("pLoose".into()))
        );
        // Nothing fits: say why, in plain words.
        let e = select_node(
            big,
            &[("pSmall".into(), small), ("pDisk".into(), full_disk)],
        )
        .unwrap_err();
        assert!(
            e.starts_with("no node with ") && e.contains("free RAM") && e.contains("free disk"),
            "{e}"
        );
        let tiny = node("tiny", 12 * GIB, 0, GIB, 200 * GIB, 0, vec![]);
        assert!(
            select_node(big, &[("pTiny".into(), tiny)]).is_err(),
            "not enough free RAM on the box"
        );
        // A download never takes a node under the 20 GiB it keeps free.
        let reserve = node("reserve", 12 * GIB, 0, 20 * GIB, 21 * GIB, 0, vec![]);
        assert!(select_node(big, &[("pReserve".into(), reserve)]).is_err());
    }

    #[test]
    fn live_numbers_pick_who_is_done_first() {
        let m = model("stabilityai/TripoSR").unwrap(); // 1.6 GB of weights
        let base = NodeState {
            tasks: true,
            ..node("n", 24 * GIB, 0, 50 * GIB, 500 * GIB, 0, vec![])
        };
        // The roomiest box is on a 0.1 MB/s link: it is not picked.
        let slow = NodeState { ram_free: 90 * GIB, down_bps: Some(110_000), ..base.clone() };
        let fast = NodeState { ram_free: 20 * GIB, down_bps: Some(60 * MIB), ..base.clone() };
        assert!(ready_secs(m, &slow) > 4 * 3600 && ready_secs(m, &fast) < 60);
        let nodes = vec![("slow".to_string(), slow.clone()), ("fast".to_string(), fast.clone())];
        assert_eq!(select_node(m, &nodes), Ok(Pick::Install("fast".into())));
        // Same link, but its CPUs are three times over.
        let loaded = NodeState { load: Some(3.0), ram_free: 90 * GIB, ..fast.clone() };
        let nodes = vec![("loaded".to_string(), loaded), ("fast".to_string(), fast.clone())];
        assert_eq!(select_node(m, &nodes), Ok(Pick::Install("fast".into())));
        // Nonsense from a node does not make it win or overflow.
        let odd = NodeState { load: Some(f32::NAN), down_bps: Some(0), busy: u32::MAX, run_ms: [(m.id.clone(), u64::MAX)].into(), ..base.clone() };
        assert!(finish_ms(m, &odd) > finish_ms(m, &fast));

        // Of two that hold it, the one measured faster comes first.
        let warm = |ms: u64, busy: u32| NodeState {
            busy,
            run_ms: [(m.id.clone(), ms)].into(),
            models: vec![ModelState::plain(&m.id, ModelStatus::Warm)],
            ..base.clone()
        };
        let b = Board::default();
        b.observe("a-slow", warm(60_000, 0), 1000);
        b.observe("b-quick", warm(8_000, 0), 1000);
        b.observe("c-queue", warm(8_000, 9), 1000);
        b.observe("d-fast-link", fast, 1000);
        b.observe("e-slow-link", slow, 1000);
        assert_eq!(b.warm_peers(&m.id, 1000), ["b-quick", "a-slow", "c-queue"]);
        // When those did not take it: whoever can load it soon joins, and the
        // slow link still does not.
        let mut soon = b.soon_peers(&m.id, 90, 1000);
        soon.sort();
        assert_eq!(soon, ["a-slow", "b-quick", "c-queue", "d-fast-link"]);
    }

    #[test]
    fn board_attaches_a_second_request_and_reports_errors() {
        let b = Board::default();
        let id = "sentence-transformers/all-MiniLM-L6-v2";
        assert!(b.select(id, 1_000).unwrap_err().contains("online"));
        b.observe(
            "peerA",
            node("a.example", 8 * GIB, 0, 10 * GIB, 100 * GIB, 0, vec![]),
            1_000,
        );
        b.observe(
            "peerB",
            node("b.example", 8 * GIB, 0, 12 * GIB, 100 * GIB, 0, vec![]),
            1_000,
        );
        let first = b.select(id, 1_000).unwrap();
        assert_eq!(first, Pick::Install("peerB".into()), "the most free RAM");
        b.begin_load(id, first.peer(), 1_000);
        // A second request while it runs follows the same load.
        assert_eq!(b.select(id, 2_000).unwrap(), Pick::Loading("peerB".into()));
        let v = b.model_view(id, 2_000);
        assert_eq!(v["status"], "loading");
        assert_eq!(v["loading"][0]["node"], "b.example");
        assert_eq!(v["loading"][0]["phase"], "starting");
        // The node reports progress, then warm.
        let mut st = ModelState::plain(id, ModelStatus::Loading);
        st.phase = Some("downloading".into());
        st.percent = Some(42.0);
        st.source = Some("c0mpute storage".into());
        let mut n = node("b.example", 8 * GIB, 0, 12 * GIB, 100 * GIB, 0, vec![]);
        n.models = vec![st];
        b.observe("peerB", n.clone(), 3_000);
        let v = b.model_view(id, 3_000);
        assert_eq!(v["loading"][0]["percent"], 42.0);
        assert_eq!(v["loading"][0]["source"], "c0mpute storage");
        n.models = vec![ModelState::plain(id, ModelStatus::Warm)];
        b.observe("peerB", n, 4_000);
        assert_eq!(b.model_view(id, 4_000)["status"], "warm");
        assert_eq!(b.warm_peers(id, 4_000), vec!["peerB"]);
        assert_eq!(b.select(id, 4_000).unwrap(), Pick::Warm("peerB".into()));
        assert_eq!(b.summary(4_000)["nodes"], 2);
        // A load that finished before the node's next gossip shows warm at
        // once (no "cached" blip) and calls route there.
        let quick = "BAAI/bge-reranker-base";
        b.begin_load(quick, "peerA", 4_500);
        b.end_load(quick, Ok(()), 4_600);
        assert_eq!(b.model_view(quick, 4_700)["status"], "warm");
        assert_eq!(b.warm_peers(quick, 4_700), vec!["peerA"]);
        // A failed load is shown as an error, then clears.
        let other = "intfloat/e5-small-v2";
        b.begin_load(other, "peerA", 5_000);
        b.end_load(other, Err("not enough disk".into()), 6_000);
        let v = b.model_view(other, 6_000);
        assert_eq!(
            (v["status"].as_str(), v["error"].as_str()),
            (Some("error"), Some("not enough disk"))
        );
        assert_eq!(
            b.model_view(other, 6_000 + PENDING_ERROR_TTL_MS + 1)["status"],
            "cold"
        );
        // Stale nodes drop out.
        assert!(b.warm_peers(id, 4_000 + BOARD_TTL_MS + 1).is_empty());
    }

    #[test]
    fn a_crawling_download_moves_to_another_node() {
        let b = Board::default();
        let id = "opensearch-project/opensearch-neural-sparse-encoding-v1";
        let mk = |n: &str, ram: u64| node(n, 8 * GIB, 0, ram * GIB, 100 * GIB, 0, vec![]);
        let crawl = |done: u64| {
            let mut st = ModelState::plain(id, ModelStatus::Loading);
            st.phase = Some("downloading".into());
            st.bytes_done = Some(done);
            st.bytes_total = Some(500 * MIB);
            let mut n = mk("slow.example", 20);
            n.models = vec![st];
            n
        };
        for t in [0, 30_000, 61_000] {
            b.observe("slow", crawl(MIB + t * 22), t); // 22 KB/s
            b.observe("other", mk("other.example", 10), t);
        }
        assert!(b.avoided(id, "slow", 61_000));
        assert_eq!(
            b.alternative(id, 61_000),
            Some(Pick::Install("other".into()))
        );
        assert_eq!(b.select(id, 61_000), Ok(Pick::Install("other".into())));
        // Nobody waits on the slow one: it reads as failed, so a person can retry.
        let v = b.model_view(id, 61_000);
        assert_eq!(v["status"], "error");
        assert!(v["error"].as_str().unwrap().contains("too slow"));
        // The retry shows the new node, not the old one's progress.
        b.begin_load(id, "other", 62_000);
        let v = b.model_view(id, 62_000);
        assert_eq!(v["loading"].as_array().unwrap().len(), 1);
        assert_eq!(v["loading"][0]["node"], "other.example");
        // A healthy download is left alone.
        let f = Board::default();
        for t in [0, 30_000, 61_000] {
            f.observe("slow", crawl(t * 1024), t); // 1 MB/s
        }
        assert!(!f.avoided(id, "slow", 61_000));
        // With no other node, the slow one is still better than none.
        let only = Board::default();
        only.observe("slow", crawl(0), 0);
        only.avoid(id, "slow", 0);
        assert_eq!(only.alternative(id, 1), None);
        assert_eq!(only.select(id, 1), Ok(Pick::Loading("slow".into())));
    }

    #[test]
    fn installs_already_running_count_as_room_taken() {
        let m = model("BAAI/bge-reranker-v2-m3").unwrap();
        let mut a = node("a", 12 * GIB, 0, 20 * GIB, 100 * GIB, 0, vec![]);
        // Room for one such download above the 20 GB kept free, not for two.
        a.disk_free = DISK_MARGIN + m.bytes + MIB;
        assert!(select_node(m, &[("a".into(), a.clone())]).is_ok());
        a.models = vec![ModelState::plain("BAAI/bge-m3", ModelStatus::Loading)];
        assert!(select_node(m, &[("a".into(), a)]).is_err());
        // A nearly full disk is the last choice, even with more RAM.
        let tight = node("t", 12 * GIB, 0, 30 * GIB, 25 * GIB, 0, vec![]);
        let spare = node("s", 12 * GIB, 0, 10 * GIB, 200 * GIB, 0, vec![]);
        assert_eq!(
            select_node(m, &[("t".into(), tight), ("s".into(), spare)]),
            Ok(Pick::Install("s".into()))
        );
    }

    #[tokio::test]
    async fn ranged_download_is_byte_exact_and_falls_back() {
        use axum::http::{HeaderMap, StatusCode};
        if free_disk() < DISK_MARGIN {
            return; // the download rightly refuses on a full disk
        }
        let data: Arc<Vec<u8>> = Arc::new(
            (0..40 * MIB as usize)
                .map(|i| ((i * 31) >> 3) as u8)
                .collect(),
        );
        let (d1, d2) = (data.clone(), data.clone());
        let app = axum::Router::new()
            .route(
                "/r",
                axum::routing::get(move |h: HeaderMap| async move {
                    let r = h["range"].to_str().unwrap().to_string();
                    let (a, b) = r.strip_prefix("bytes=").unwrap().split_once('-').unwrap();
                    let (a, b): (usize, usize) = (a.parse().unwrap(), b.parse().unwrap());
                    (StatusCode::PARTIAL_CONTENT, d1[a..=b].to_vec())
                }),
            )
            .route(
                "/plain",
                axum::routing::get(move || async move { d2.to_vec() }),
            );
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await });
        let dir = tempfile::tempdir().unwrap();
        let want = blake3::hash(&data).to_hex().to_string();
        let size = data.len() as u64;
        for p in ["r", "plain"] {
            let done = AtomicU64::new(0);
            let url = format!("http://{at}/{p}");
            let n = download(
                &url,
                &dir.path().join(p),
                Some(size),
                Some(&want),
                None,
                &done,
            )
            .await
            .unwrap();
            assert_eq!((n, done.load(Ordering::Relaxed)), (size, size), "{p}");
        }
    }

    /// The real runtime: installs the pinned venv, loads the default warm set
    /// FROM c0mpute storage (Hugging Face fallback off), embeds and reranks.
    /// Runs only with `C0MPUTE_TEST_MODELS_RUNTIME=1`; point
    /// `C0MPUTE_MODELS_DIR` at a scratch directory.
    #[tokio::test]
    async fn runtime_end_to_end() {
        if std::env::var("C0MPUTE_TEST_MODELS_RUNTIME").ok().as_deref() != Some("1") {
            eprintln!(
                "skipping: set C0MPUTE_TEST_MODELS_RUNTIME=1 to install and run the model host"
            );
            return;
        }
        let config = ModelsConfig {
            hf_fallback: false,
            min_free_disk_gb: 3,
            ..ModelsConfig::default()
        };
        assert!(ensure(&config).await, "{:?}", read_state());
        let emb = model(DEFAULT_WARM[0]).unwrap();
        let rr = model(DEFAULT_WARM[1]).unwrap();
        for m in [emb, rr] {
            let l = ensure_warm(m).await.expect("load");
            // Where the weights on disk came from, whether this run fetched them or not.
            let marker: Complete = serde_json::from_slice(
                &std::fs::read(complete_marker(&weights_dir(&m.id))).unwrap(),
            )
            .unwrap();
            let files = mirror(&m.id).unwrap();
            println!(
                "loaded {} ({} files, {} bytes, set {}) via {:?}, weights from {:?} @ {:?}, in {} ms",
                m.id,
                files.files.len(),
                files.bytes(),
                &files.hash[..16],
                l.source,
                marker.source,
                marker.revision,
                l.duration_ms
            );
            assert_eq!(marker.source, Source::C0mputeStorage);
            assert_eq!(marker.revision.as_deref(), Some(files.revision.as_str()));
        }
        let texts = [
            "The cat sat on the mat.",
            "A cat is sitting on a rug.",
            "Quarterly revenue grew eleven percent.",
        ];
        let spec = parse_spec(Task::Encode, &json!({"v":1,"model":emb.id,"texts":texts})).unwrap();
        let out = call(&spec).await.unwrap();
        assert!(valid_result(&out), "{out}");
        let v: Vec<Vec<f64>> = serde_json::from_value(out["vectors"].clone()).unwrap();
        let dot = |a: &[f64], b: &[f64]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f64>();
        println!(
            "embeddings: {} vectors x {} dims; cos(0,1)={:.3} cos(0,2)={:.3}; usage {}",
            v.len(),
            out["dims"],
            dot(&v[0], &v[1]),
            dot(&v[0], &v[2]),
            out["usage"]
        );
        assert!(dot(&v[0], &v[1]) > dot(&v[0], &v[2]));
        let docs = [
            "Stocks rose today.",
            "A cat is a small domesticated feline.",
            "Bonds fell on rate fears.",
        ];
        let spec = parse_spec(
            Task::Score,
            &json!({"v":1,"model":rr.id,"query":"what is a cat?","documents":docs}),
        )
        .unwrap();
        let out = call(&spec).await.unwrap();
        assert!(valid_result(&out), "{out}");
        let scores: Vec<f64> = serde_json::from_value(out["scores"].clone()).unwrap();
        let mut order: Vec<usize> = (0..scores.len()).collect();
        order.sort_by(|a, b| scores[*b].total_cmp(&scores[*a]));
        println!(
            "rerank: scores {scores:?} -> order {order:?} (top: {:?}); usage {}",
            docs[order[0]], out["usage"]
        );
        assert_eq!(order[0], 1);
        println!(
            "node state: {}",
            serde_json::to_string(&node_state()).unwrap()
        );
    }
}
