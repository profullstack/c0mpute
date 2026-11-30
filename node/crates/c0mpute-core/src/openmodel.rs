//! OpenModel v1: how a model was trained, and how to train it again.
//!
//! Every successful `c0mpute train lora` / `c0mpute infernet text train` run
//! writes `openmodel.json` (this record) and `TRAINING.md` (the same thing for
//! people) beside the adapter. The record pins everything the result depends
//! on that the network can name: the base model and its Hub revision, the
//! exact job the worker ran with every hyperparameter filled in (seed
//! included), the corpus by sha256, the worker, the receipt and the evals.
//! Handing it back (`c0mpute train lora --from openmodel.json`, or `--job
//! openmodel.json` on `infernet text train`) re-runs that job, and refuses a
//! corpus whose hash differs. The format is specified in `docs/openmodel.md`;
//! the JSON Schema is served at [`SCHEMA`].

use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use serde_json::{Map, Value, json};

pub const VERSION: &str = "1";
pub const SCHEMA: &str = "https://c0mpute.com/schemas/openmodel/v1.json";
pub const SPEC_FILE: &str = "openmodel.json";
pub const CARD_FILE: &str = "TRAINING.md";
pub const WORKLOAD: &str = "infernet.text.train";

/// Model-card fields a job file may carry beside the job. They describe the
/// model, the trainer never reads them, and [`crate::text::validate_job`]
/// refuses them in a job, so they are lifted out before it is sent.
pub const CARD_KEYS: [&str; 6] = ["description", "example_question", "disclaimer", "tags", "license", "homepage"];

/// The peft runner's defaults (Infernet `runners/peft_train.py`) for what a
/// job leaves out. The record writes them into the job so a replay does not
/// depend on a later runner keeping the same defaults.
fn runner_defaults() -> [(&'static str, Value); 6] {
    [("lr", json!(2e-4)), ("batch_size", json!(4)), ("epochs", json!(1)), ("seq_len", json!(256)), ("lora_r", json!(8)), ("seed", json!(0))]
}

/// What the peft runner does that no job key controls (as of Infernet 0.1.79+).
fn method() -> Value {
    json!({
        "kind": "lora",
        "runtime": "peft",
        "adapter_format": "peft-lora",
        "precision": "float32",
        "lora_alpha": "2 x lora_r",
        "lora_dropout": 0.05,
        "target_modules": ["q_proj", "k_proj", "v_proj", "o_proj"],
        "gradient_checkpointing": true,
    })
}

pub fn is_spec(v: &Value) -> bool {
    v.get("openmodel").is_some()
}

/// A job file read for sending: the job itself, plus the card fields and
/// sources that belong in the record, and the record it came from when the
/// file was an `openmodel.json`.
#[derive(Clone, Debug, Default)]
pub struct JobFile {
    pub job: Value,
    pub card: Map<String, Value>,
    pub sources: Vec<String>,
    /// The `openmodel.json` being replayed, if the file was one.
    pub origin: Option<Value>,
}

/// Split a job file (a plain job or an `openmodel.json`) into what is sent
/// and what is kept for the record.
pub fn read_job_file(v: Value) -> Result<JobFile> {
    if is_spec(&v) {
        let version = v["openmodel"].as_str().unwrap_or("");
        if version != VERSION {
            bail!("openmodel {version:?} is not supported; this c0mpute reads openmodel {VERSION:?}");
        }
        let job = v.get("job").filter(|j| j.is_object()).cloned().context("openmodel.json has no job object")?;
        let card = CARD_KEYS.iter().filter_map(|k| v.get(*k).map(|x| (k.to_string(), x.clone()))).collect();
        let sources = strings(&v["dataset"]["sources"]);
        return Ok(JobFile { job, card, sources, origin: Some(v) });
    }
    let mut job = v;
    let mut card = Map::new();
    if let Some(o) = job.as_object_mut() {
        for k in CARD_KEYS {
            if let Some(x) = o.remove(k) {
                card.insert(k.to_string(), x);
            }
        }
    }
    let sources = match &job["dataset"]["source"] {
        Value::String(s) => vec![s.clone()],
        other => strings(other),
    };
    Ok(JobFile { job, card, sources, origin: None })
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_string)).collect()
}

/// A replay must train on the corpus the record names. `hashes` are the
/// candidate hashes of the corpus at hand (as given, and as sent when the
/// client normalized it); any one matching either recorded hash passes.
pub fn check_dataset(origin: &Value, hashes: &[&str]) -> Result<()> {
    let want: Vec<&str> = ["sha256", "input_sha256"].iter().filter_map(|k| origin["dataset"][*k].as_str()).collect();
    if want.is_empty() || hashes.iter().any(|h| want.contains(h)) {
        return Ok(());
    }
    bail!(
        "this corpus is {}, but {} was trained on {}. Reproducing needs the same data; to train the same recipe on other data, take the job out of the record: jq .job openmodel.json > job.json",
        hashes.first().copied().unwrap_or("?"),
        origin["name"].as_str().unwrap_or("the model"),
        want.join(" / ")
    )
}

/// The job with every hyperparameter the runner would default spelled out.
pub fn pin_job(job: &Value) -> Value {
    let mut job = job.clone();
    // Paths are the replayer's, not ours: the corpus sits beside the record.
    // (The worker rewrites both to its own job directory anyway.)
    job["dataset"] = json!({"url": "corpus.jsonl", "format": "jsonl"});
    job["output"] = json!({"destination_url": "adapter", "format": "peft-lora"});
    if !job["hyperparams"].is_object() {
        job["hyperparams"] = json!({});
    }
    for (k, v) in runner_defaults() {
        if job["hyperparams"].get(k).is_none() {
            job["hyperparams"][k] = v;
        }
    }
    job
}

/// Watches the live training events for what the record keeps.
#[derive(Clone, Debug, Default)]
pub struct Recorder {
    pub meta: Option<Value>,
    pub evals: Vec<Value>,
    pub done: Option<Value>,
    pub replicas: Option<Value>,
    pub started_at: String,
}

impl Recorder {
    pub fn new() -> Self {
        Self { started_at: rfc3339(SystemTime::now()), ..Default::default() }
    }

    pub fn observe(&mut self, ev: &Value) {
        match ev["type"].as_str() {
            Some("meta") if self.meta.is_none() => self.meta = Some(ev.clone()),
            Some("eval") => self.evals.push(ev.clone()),
            Some("done") => self.done = Some(ev.clone()),
            Some("replicas") => self.replicas = Some(ev.clone()),
            _ => {}
        }
    }

    fn perplexity(ev: Option<&Value>) -> Option<f64> {
        ev?["metrics"]["perplexity"].as_f64().map(|p| (p * 100.0).round() / 100.0)
    }
}

/// Everything [`build`] reads.
pub struct Build<'a> {
    pub job_file: &'a JobFile,
    /// The job as it went to the worker (`result["job"]`, else the file's).
    pub sent_job: &'a Value,
    pub base_revision: Option<String>,
    /// sha256 of the corpus bytes the worker received.
    pub dataset_sha256: &'a str,
    /// sha256 of the file given, when the client normalized it first.
    pub input_sha256: Option<&'a str>,
    pub records: usize,
    pub bytes: usize,
    /// Record shapes (`c0mpute train lora`'s dataset report), if known.
    pub shape: Option<Value>,
    /// What `text::train` returned.
    pub result: &'a Value,
    pub recorder: &'a Recorder,
    /// The front door: `c0mpute train lora` or `c0mpute infernet text train`.
    pub command: &'a str,
}

/// The OpenModel v1 record of a finished run.
pub fn build(b: &Build) -> Value {
    let job = pin_job(b.sent_job);
    let origin = b.job_file.origin.as_ref();
    let name = job["name"].as_str().or_else(|| origin.and_then(|o| o["name"].as_str())).unwrap_or("adapter").to_string();
    let base = job["base_model"].as_str().unwrap_or("").to_string();
    let r = b.recorder;
    let meta = r.meta.clone().unwrap_or(json!({}));
    let receipt = &b.result["receipt"];
    let adapter = b.result["adapter_hash"].as_str().unwrap_or("").to_string();
    let replicas = b.result.get("replicas").cloned();

    let mut spec = Map::new();
    spec.insert("openmodel".into(), json!(VERSION));
    spec.insert("$schema".into(), json!(SCHEMA));
    spec.insert("name".into(), json!(name));
    for (k, v) in &b.job_file.card {
        spec.insert(k.clone(), v.clone());
    }
    spec.insert("created_at".into(), json!(r.done.as_ref().and_then(|d| d["finished_at"].as_str()).map(str::to_string).unwrap_or_else(|| rfc3339(SystemTime::now()))));
    spec.insert("base_model".into(), json!({"hub": "huggingface", "id": base, "revision": b.base_revision}));
    spec.insert("method".into(), method());

    let mut dataset = json!({
        "format": "jsonl",
        "sha256": b.dataset_sha256,
        "records": b.records,
        "bytes": b.bytes,
        "sources": b.job_file.sources,
    });
    if let Some(h) = b.input_sha256.filter(|h| *h != b.dataset_sha256) {
        dataset["input_sha256"] = json!(h);
    }
    if let Some(s) = &b.shape {
        dataset["shape"] = s.clone();
    }
    // A replay keeps how the corpus was made and where it can be had.
    for k in ["build", "url", "license"] {
        if let Some(v) = origin.and_then(|o| o["dataset"].get(k)) {
            dataset[k] = v.clone();
        }
    }
    spec.insert("dataset".into(), dataset);
    spec.insert("job".into(), job.clone());

    let mut run = json!({
        "network": "c0mpute",
        "workload": WORKLOAD,
        "client": format!("c0mpute/{}", env!("CARGO_PKG_VERSION")),
        "command": b.command,
        "job_id": receipt["job_id"],
        "worker_peer_id": receipt["worker_peer_id"],
        "device": meta.get("device").cloned().unwrap_or(Value::Null),
        "total_steps": meta.get("total_steps").cloned().unwrap_or(Value::Null),
        "final_step": r.done.as_ref().map(|d| d["final_step"].clone()).unwrap_or(Value::Null),
        "price_usd": receipt["price_usd"],
        "started_at": r.started_at,
        "finished_at": r.done.as_ref().map(|d| d["finished_at"].clone()).unwrap_or(Value::Null),
    });
    if let Some(rep) = &replicas {
        run["replicas"] = json!({
            "requested": rep["requested"],
            "workers": rep["workers"],
            "agreeing": rep["agreeing"],
            "tolerance": rep["tolerance"],
            "distances": rep["distances"],
            "price_usd_total": rep["price_usd_total"],
        });
    }
    spec.insert("run".into(), run);

    let (before, after) = (Recorder::perplexity(r.evals.first()), Recorder::perplexity(r.evals.last()));
    spec.insert(
        "eval".into(),
        match (before, after) {
            (Some(b0), Some(a)) if r.evals.len() > 1 => json!({"metric": "perplexity", "split": "held-out", "before": b0, "after": a}),
            (_, Some(a)) => json!({"metric": "perplexity", "split": "held-out", "after": a}),
            _ => Value::Null,
        },
    );
    spec.insert(
        "artifacts".into(),
        json!({"adapter": {"files": crate::text::ARTIFACTS, "sha256": adapter, "receipt_output_hash": receipt["output_hash"]}}),
    );
    if let Some(o) = origin {
        spec.insert("reproduces".into(), json!({"name": o["name"], "adapter_sha256": o["artifacts"]["adapter"]["sha256"]}));
    }
    let mut spec = Value::Object(spec);
    spec["reproduce"] = reproduce(&spec);
    spec
}

/// The steps that train this again, and what counts as the same result.
pub fn reproduce(spec: &Value) -> Value {
    let name = spec["name"].as_str().unwrap_or("adapter");
    let ds = &spec["dataset"];
    let want = ds["input_sha256"].as_str().or(ds["sha256"].as_str()).unwrap_or("?");
    let mut steps = vec![json!({
        "title": "Install c0mpute",
        "run": "curl -fsSL https://c0mpute.com/install.sh | sh",
    })];
    let build = strings(&ds["build"]);
    if let Some(url) = ds["url"].as_str() {
        steps.push(json!({"title": "Download the corpus", "run": format!("curl -fL -o corpus.jsonl {url}")}));
    } else if !build.is_empty() {
        steps.push(json!({
            "title": "Build the corpus",
            "run": build.join("\n"),
            "note": "Sources change over time: a fresh build is new data and will not match the hash below. With the original corpus the run replays exactly.",
        }));
    } else {
        steps.push(json!({"title": "Get the corpus", "note": "The corpus is not published. Ask the model's owner for the file with the sha256 below."}));
    }
    steps.push(json!({"title": "Check the corpus", "run": "sha256sum corpus.jsonl", "expect": want.trim_start_matches("sha256:")}));
    let reps = spec["run"]["replicas"]["requested"].as_u64().filter(|n| *n > 1);
    let mut train = format!("c0mpute train lora --from openmodel.json --dataset corpus.jsonl --out {name} --yes");
    if let Some(n) = reps {
        train.push_str(&format!(" --replicas {n}"));
    }
    steps.push(json!({
        "title": "Train",
        "run": train,
        "note": "openmodel.json is this file. c0mpute refuses a corpus whose sha256 differs from the record. Add --replicas 3 to have three independent workers check each other.",
    }));
    let mut accept = json!({
        "same_base_revision": spec["base_model"]["revision"],
        "same_steps": spec["run"]["final_step"],
        "perplexity_within": 0.10,
        "adapter_distance_at_most": crate::train_verify::DEFAULT_TOLERANCE,
    });
    if let Some(p) = spec["eval"]["after"].as_f64() {
        accept["perplexity_after"] = json!(p);
    }
    json!({
        "steps": steps,
        "accept": accept,
        "note": "Adapters are never bit-identical across machines (CPU and CUDA draw different dropout masks, BLAS reduces in different orders), so a reproduction matches on base revision, step count, held-out perplexity within 10%, and LoRA weight-delta distance (DIP 0027), not on the adapter hash.",
    })
}

/// `TRAINING.md`: the record for people.
pub fn render_markdown(spec: &Value) -> String {
    let s = |v: &Value| match v {
        Value::String(x) => x.clone(),
        Value::Null => "not recorded".into(),
        other => other.to_string(),
    };
    let name = spec["name"].as_str().unwrap_or("adapter");
    let mut md = format!("# {name}: how it was trained\n\n");
    if let Some(d) = spec["description"].as_str() {
        md += &format!("{d}\n\n");
    }
    if let Some(d) = spec["disclaimer"].as_str() {
        md += &format!("> {d}\n\n");
    }
    md += "Machine-readable record: [`openmodel.json`](openmodel.json) (OpenModel v1, <https://github.com/profullstack/c0mpute/blob/master/docs/openmodel.md>).\n\n";
    let base = &spec["base_model"];
    let ds = &spec["dataset"];
    let run = &spec["run"];
    let job = &spec["job"];
    let hp = &job["hyperparams"];
    md += "| | |\n| --- | --- |\n";
    md += &format!("| base model | `{}` at revision `{}` |\n", s(&base["id"]), s(&base["revision"]));
    md += "| method | LoRA (peft, float32; alpha 2 x r, dropout 0.05, q/k/v/o projections) |\n";
    md += &format!("| corpus | {} records, {} bytes, `{}` |\n", s(&ds["records"]), s(&ds["bytes"]), s(&ds["sha256"]));
    let hps: Vec<String> = hp.as_object().into_iter().flatten().map(|(k, v)| format!("{k} {v}")).collect();
    md += &format!("| hyperparameters | {} |\n", hps.join(", "));
    md += &format!("| trained on | c0mpute `{}`, worker `{}`, {} |\n", WORKLOAD, s(&run["worker_peer_id"]), s(&run["device"]));
    md += &format!("| steps | {} |\n", s(&run["final_step"]));
    if let Some(r) = run.get("replicas") {
        md += &format!("| replicas | {} of {} agreed (tolerance {}) |\n", r["agreeing"].as_array().map_or(0, Vec::len), s(&r["requested"]), s(&r["tolerance"]));
    }
    if spec["eval"].is_object() {
        let e = &spec["eval"];
        md += &format!("| held-out perplexity | {} -> {} |\n", s(&e["before"]), s(&e["after"]));
    }
    md += &format!("| adapter | `{}` (receipt `{}`, job `{}`) |\n", s(&spec["artifacts"]["adapter"]["sha256"]), s(&spec["artifacts"]["adapter"]["receipt_output_hash"]), s(&run["job_id"]));
    md += &format!("| client | {} via `{}`, {} |\n\n", s(&run["client"]), s(&run["command"]), s(&spec["created_at"]));
    let sources = strings(&ds["sources"]);
    if !sources.is_empty() {
        md += "## Data sources\n\n";
        for src in sources {
            md += &format!("- {src}\n");
        }
        md += "\n";
    }
    if let Some(p) = job["system_prompt"].as_str() {
        md += &format!("## System prompt\n\n```text\n{p}\n```\n\n");
    }
    md += "## Reproduce\n\n";
    for (i, st) in spec["reproduce"]["steps"].as_array().into_iter().flatten().enumerate() {
        md += &format!("{}. **{}**\n", i + 1, s(&st["title"]));
        if let Some(r) = st["run"].as_str() {
            md += &format!("\n   ```sh\n   {}\n   ```\n", r.replace('\n', "\n   "));
        }
        if let Some(e) = st["expect"].as_str() {
            md += &format!("\n   expect `{e}`\n");
        }
        if let Some(n) = st["note"].as_str() {
            md += &format!("\n   {n}\n");
        }
        md += "\n";
    }
    let a = &spec["reproduce"]["accept"];
    md += "### Same result means\n\n";
    md += &format!("- base revision `{}`\n- {} steps\n", s(&a["same_base_revision"]), s(&a["same_steps"]));
    if let Some(p) = a["perplexity_after"].as_f64() {
        md += &format!("- held-out perplexity within 10% of {p}\n");
    }
    md += &format!("- LoRA weight-delta distance at most {} from the published adapter\n\n", s(&a["adapter_distance_at_most"]));
    if let Some(n) = spec["reproduce"]["note"].as_str() {
        md += &format!("{n}\n");
    }
    md
}

/// Write `openmodel.json` and `TRAINING.md` into `dir`.
pub fn write(dir: &Path, spec: &Value) -> Result<()> {
    std::fs::create_dir_all(dir)?;
    let mut json = serde_json::to_vec_pretty(spec)?;
    json.push(b'\n');
    std::fs::write(dir.join(SPEC_FILE), json)?;
    std::fs::write(dir.join(CARD_FILE), render_markdown(spec))?;
    Ok(())
}

/// The commit a Hub model id resolves to now (best effort, 5 s). Only the
/// public model id leaves the machine.
pub async fn hf_revision(id: &str) -> Option<String> {
    if !crate::text::valid_repo_id(id) {
        return None;
    }
    let c = reqwest::Client::builder().timeout(Duration::from_secs(5)).build().ok()?;
    let v: Value = c.get(format!("https://huggingface.co/api/models/{id}")).send().await.ok()?.error_for_status().ok()?.json().await.ok()?;
    v["sha"].as_str().filter(|s| s.len() == 40 && s.chars().all(|c| c.is_ascii_hexdigit())).map(str::to_string)
}

/// Warn (never fail) when the Hub has moved past the recorded revision: the
/// runner loads the base model's current revision.
pub async fn revision_drift(origin: &Value) -> Option<String> {
    let want = origin["base_model"]["revision"].as_str()?;
    let id = origin["base_model"]["id"].as_str()?;
    let now = hf_revision(id).await?;
    (now != want).then(|| format!("{id} is at revision {now} on the Hub; the record trained on {want}. The worker loads the current revision, so expect some drift."))
}

fn rfc3339(t: SystemTime) -> String {
    let secs = t.duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil date from days since 1970-01-01 (H. Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job_file() -> Value {
        json!({
            "name": "not-a-lawyer-agent", "kind": "lora", "base_model": "Qwen/Qwen2.5-0.5B-Instruct",
            "dataset": {"url": "data/legal.jsonl", "format": "jsonl", "source": "https://rssamplifier.com/topics/law"},
            "hyperparams": {"lr": 0.0002, "batch_size": 2, "max_steps": 400},
            "output": {"destination_url": "out/x", "format": "peft-lora"},
            "system_prompt": "You are not a lawyer.",
            "example_question": "Can my landlord keep my deposit?",
            "disclaimer": "Not legal advice.",
            "tags": ["legal"],
        })
    }

    fn finished(jf: &JobFile) -> Value {
        let mut rec = Recorder::new();
        for ev in [
            json!({"type": "meta", "device": "cpu", "total_steps": 400, "documents": 5963}),
            json!({"type": "step", "step": 1, "loss": 3.1}),
            json!({"type": "eval", "step": 0, "metrics": {"perplexity": 35.3612}}),
            json!({"type": "eval", "step": 400, "metrics": {"perplexity": 20.611}}),
            json!({"type": "done", "reason": "complete", "final_step": 400, "finished_at": "2026-11-02T19:53:52Z"}),
        ] {
            rec.observe(&ev);
        }
        let result = json!({
            "adapter_hash": "sha256:88140d7f", "job": jf.job,
            "receipt": {"job_id": "3088dff7", "worker_peer_id": "12D3KooWSB7L", "output_hash": "sha256:88140d7f", "price_usd": 1.0},
        });
        build(&Build {
            job_file: jf,
            sent_job: &jf.job,
            base_revision: Some("7ae557604adf67be50417f59c2c2f167def9a775".into()),
            dataset_sha256: "sha256:932ac669",
            input_sha256: None,
            records: 5963,
            bytes: 20_353_777,
            shape: None,
            result: &result,
            recorder: &rec,
            command: "c0mpute infernet text train",
        })
    }

    #[test]
    fn card_fields_leave_the_job_and_land_in_the_record() {
        let jf = read_job_file(job_file()).unwrap();
        crate::text::validate_job(&jf.job).unwrap();
        assert_eq!(jf.card["disclaimer"], "Not legal advice.");
        assert_eq!(jf.sources, ["https://rssamplifier.com/topics/law"]);
        let spec = finished(&jf);
        assert_eq!(spec["openmodel"], VERSION);
        assert_eq!(spec["example_question"], "Can my landlord keep my deposit?");
        assert_eq!(spec["base_model"]["revision"], "7ae557604adf67be50417f59c2c2f167def9a775");
        // Runner defaults are written in; what the job set is kept.
        let hp = &spec["job"]["hyperparams"];
        assert_eq!((hp["batch_size"].as_u64(), hp["seed"].as_u64(), hp["lora_r"].as_u64(), hp["epochs"].as_u64()), (Some(2), Some(0), Some(8), Some(1)));
        assert_eq!(spec["eval"], json!({"metric": "perplexity", "split": "held-out", "before": 35.36, "after": 20.61}));
        assert_eq!(spec["run"]["final_step"], 400);
        assert_eq!(spec["run"]["device"], "cpu");
        assert!(spec["reproduce"]["steps"].as_array().unwrap().iter().any(|s| s["expect"] == "932ac669"));
        crate::text::validate_job(&spec["job"]).unwrap();
    }

    #[test]
    fn a_record_reads_back_as_its_job_and_guards_its_corpus() {
        let spec = finished(&read_job_file(job_file()).unwrap());
        let back = read_job_file(spec.clone()).unwrap();
        assert_eq!(back.job, spec["job"]);
        assert_eq!(back.card["disclaimer"], "Not legal advice.");
        assert!(back.origin.is_some());
        check_dataset(&spec, &["sha256:932ac669"]).unwrap();
        check_dataset(&spec, &["sha256:other", "sha256:932ac669"]).unwrap();
        let e = check_dataset(&spec, &["sha256:other"]).unwrap_err().to_string();
        assert!(e.contains("jq .job"), "{e}");
        // A replay of a replay carries the corpus recipe and says what it reproduces.
        let mut with_build = spec.clone();
        with_build["dataset"]["build"] = json!(["node harvest.mjs https://rssamplifier.com/topics/law --full --out corpus.jsonl"]);
        let again = finished(&read_job_file(with_build).unwrap());
        assert_eq!(again["reproduces"]["adapter_sha256"], "sha256:88140d7f");
        assert_eq!(again["dataset"]["build"][0].as_str().unwrap().split(' ').next(), Some("node"));
        assert!(again["reproduce"]["steps"][1]["title"] == "Build the corpus");
        // Unknown versions are refused, not guessed at.
        let mut v2 = spec;
        v2["openmodel"] = json!("2");
        assert!(read_job_file(v2).is_err());
    }

    #[test]
    fn markdown_has_the_steps() {
        let md = render_markdown(&finished(&read_job_file(job_file()).unwrap()));
        assert!(md.starts_with("# not-a-lawyer-agent: how it was trained"));
        assert!(md.contains("c0mpute train lora --from openmodel.json --dataset corpus.jsonl --out not-a-lawyer-agent --yes"));
        assert!(md.contains("35.36 -> 20.61"));
        assert!(md.contains("> Not legal advice."));
    }

    /// The documented job files and the published records must be sendable
    /// as they are: model-card fields lifted out, nothing the trainer refuses.
    #[test]
    fn example_jobs_and_records_are_sendable() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../examples/business-strategist-agent");
        let mut seen = 0;
        for sub in [dir.clone(), dir.join("openmodel")] {
            for e in std::fs::read_dir(&sub).unwrap() {
                let p = e.unwrap().path();
                let name = p.file_name().unwrap().to_string_lossy().to_string();
                if !(name.starts_with("job") || name.ends_with(".openmodel.json")) || !name.ends_with(".json") {
                    continue;
                }
                let v: Value = serde_json::from_slice(&std::fs::read(&p).unwrap()).unwrap();
                let jf = read_job_file(v.clone()).unwrap_or_else(|e| panic!("{name}: {e}"));
                crate::text::validate_job(&jf.job).unwrap_or_else(|e| panic!("{name}: {e}"));
                if is_spec(&v) {
                    assert_eq!(v["reproduce"]["steps"][2]["expect"].as_str(), v["dataset"]["sha256"].as_str().map(|s| s.trim_start_matches("sha256:")), "{name}");
                    assert!(v["base_model"]["revision"].as_str().is_some_and(|r| r.len() == 40), "{name}");
                }
                seen += 1;
            }
        }
        assert!(seen >= 7, "found {seen} job files and records");
    }

    #[test]
    fn timestamps() {
        assert_eq!(rfc3339(UNIX_EPOCH), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(UNIX_EPOCH + Duration::from_secs(1_793_649_232)), "2026-11-02T19:53:52Z");
        assert_eq!(rfc3339(UNIX_EPOCH + Duration::from_secs(951_782_400)), "2000-02-29T00:00:00Z");
    }
}
