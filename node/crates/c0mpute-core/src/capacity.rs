//! What this node has free right now, published in its capability ad
//! (`hardware.live`) twice a minute: CPU load, RAM, disk, download speed, GPU
//! memory and use, jobs running. Everything else in the ad says what the box
//! is; this says what it could take on now.
//!
//! All of it is measured on the node and is the node's own word: it ranks
//! nodes and is shown on c0mpute.com/nodes, and proves nothing.

use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

/// The field of the capability ad's `hardware` blob.
pub const AD_FIELD: &str = "live";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Gpu {
    pub vram_total_mib: u64,
    pub vram_free_mib: u64,
    /// The busiest card, percent.
    pub busy_pct: u64,
}

/// `nvidia-smi --query-gpu=memory.total,memory.free,utilization.gpu
/// --format=csv,noheader,nounits`, all cards together.
pub fn parse_gpu(text: &str) -> Option<Gpu> {
    let mut out: Option<Gpu> = None;
    for line in text.lines() {
        let mut n = line.split(',').map(|f| f.trim().parse::<u64>().ok());
        let (Some(Some(total)), Some(Some(free))) = (n.next(), n.next()) else {
            continue;
        };
        // Some cards do not report their use ("[N/A]").
        let busy = n.next().flatten().unwrap_or(0).min(100);
        let g = out.get_or_insert(Gpu { vram_total_mib: 0, vram_free_mib: 0, busy_pct: 0 });
        g.vram_total_mib += total;
        g.vram_free_mib += free.min(total);
        g.busy_pct = g.busy_pct.max(busy);
    }
    out
}

async fn gpu() -> Option<Gpu> {
    if !crate::speech::on_path("nvidia-smi") {
        return None;
    }
    let mut c = tokio::process::Command::new("nvidia-smi");
    c.args(["--query-gpu=memory.total,memory.free,utilization.gpu", "--format=csv,noheader,nounits"])
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(5), c.output()).await.ok()?.ok()?;
    out.status.success().then(|| parse_gpu(&String::from_utf8_lossy(&out.stdout)))?
}

/// How often the background sampler measures.
const EVERY: Duration = Duration::from_secs(10);

static LATEST: RwLock<Option<Value>> = RwLock::new(None);
/// The sampled load per CPU, as `f64` bits.
static LOAD: AtomicU64 = AtomicU64::new(0);

/// Measure in the background, once per process. Nothing that serves a job or
/// sends an ad ever measures or waits: they read the last sample.
pub fn spawn_sampler(storage: PathBuf) {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        loop {
            LOAD.store(sample_load().to_bits(), Ordering::Relaxed);
            let v = measure(&storage).await;
            if let Ok(mut l) = LATEST.write() {
                *l = Some(v);
            }
            tokio::time::sleep(EVERY).await;
        }
    });
}

/// The last sample; `None` in the first moments of a process.
pub fn latest() -> Option<Value> {
    LATEST.read().ok().and_then(|l| l.clone())
}

fn sample_load() -> f64 {
    crate::host_pressure::HostPressure::probe(false).load_per_cpu()
}

/// Load average over CPUs at the last sample: 1.0 means every core has work.
/// One atomic read, so a bid can ask on every offer.
pub fn load_per_cpu() -> f64 {
    f64::from_bits(LOAD.load(Ordering::Relaxed))
}

/// Measure now. `storage` is where this node keeps what it stores.
pub async fn measure(storage: &Path) -> Value {
    // Listing the disks can block on a dead network mount: off the runtime.
    let at = storage.to_path_buf();
    let read = tokio::task::spawn_blocking(move || {
        (sample_load(), crate::diffusion::memory(), crate::speech::free_bytes_for(&at))
    });
    let (load, mem, disk) = match read.await {
        Ok(r) => r,
        Err(_) => return json!({}),
    };
    let mut v = json!({
        "load": (load * 100.0).round() / 100.0,
        "ram_free_bytes": mem.available,
        "disk_free_bytes": disk,
        "jobs": crate::budget::node().jobs(),
    });
    if let Some(bps) = crate::link_speed::live_bytes_per_s() {
        v["down_bytes_per_s"] = json!(bps);
    }
    if let Some(g) = gpu().await {
        v["gpu"] = json!({
            "vram_total_bytes": g.vram_total_mib << 20,
            "vram_free_bytes": g.vram_free_mib << 20,
            "busy_pct": g.busy_pct,
        });
    }
    v
}

/// Another node's `live` block, checked: known fields and sane numbers only,
/// so nothing else it wrote reaches the public board.
pub fn checked(hardware: &Value) -> Option<Value> {
    const MAX: u64 = 1 << 53; // exact in JSON readers
    let l = hardware.get(AD_FIELD)?;
    let n = |v: &Value, k: &str| v.get(k).and_then(Value::as_u64).map(|x| x.min(MAX));
    let load = l.get("load")?.as_f64().filter(|x| x.is_finite() && *x >= 0.0)?.min(1000.0);
    let mut out = json!({ "load": load });
    for k in ["ram_free_bytes", "disk_free_bytes", "jobs", "down_bytes_per_s"] {
        if let Some(x) = n(l, k) {
            out[k] = json!(x);
        }
    }
    if let Some(g) = l.get("gpu")
        && let (Some(total), Some(free)) = (n(g, "vram_total_bytes"), n(g, "vram_free_bytes"))
    {
        out["gpu"] = json!({
            "vram_total_bytes": total,
            "vram_free_bytes": free.min(total),
            "busy_pct": n(g, "busy_pct").unwrap_or(0).min(100),
        });
    }
    Some(out)
}

/// What a bid on a CPU job says about the box: its load (0.0 idle .. 1.0
/// full), and how much longer the job takes once the cores are oversubscribed.
pub fn bid_pressure(load_per_cpu: f64) -> (f32, f64) {
    if !load_per_cpu.is_finite() || load_per_cpu <= 0.0 {
        return (0.0, 1.0);
    }
    (load_per_cpu.min(1.0) as f32, load_per_cpu.clamp(1.0, 10.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gpus_are_added_up() {
        assert_eq!(parse_gpu("12288, 9000, 7\n24576, 24000, 93\n"), Some(Gpu { vram_total_mib: 36864, vram_free_mib: 33000, busy_pct: 93 }));
        assert_eq!(parse_gpu("8192, 1561, [N/A]"), Some(Gpu { vram_total_mib: 8192, vram_free_mib: 1561, busy_pct: 0 }));
        assert_eq!(parse_gpu("NVIDIA-SMI has failed"), None);
        assert_eq!(parse_gpu(""), None);
    }

    #[test]
    fn a_node_cannot_put_anything_else_on_the_board() {
        let ok = json!({"live": {"load": 0.4, "ram_free_bytes": 5, "disk_free_bytes": 6, "jobs": 1, "down_bytes_per_s": 7,
            "gpu": {"vram_total_bytes": 10, "vram_free_bytes": 99, "busy_pct": 400, "x": "y"}, "html": "<b>"}});
        assert_eq!(checked(&ok), Some(json!({"load": 0.4, "ram_free_bytes": 5, "disk_free_bytes": 6, "jobs": 1, "down_bytes_per_s": 7,
            "gpu": {"vram_total_bytes": 10, "vram_free_bytes": 10, "busy_pct": 100}})));
        assert_eq!(checked(&json!({"live": {"load": 0.0, "ram_free_bytes": "lots"}})), Some(json!({"load": 0.0})));
        for bad in [json!({}), json!({"live": 3}), json!({"live": {"load": -1}}), json!({"live": {"load": "x"}})] {
            assert_eq!(checked(&bad), None, "{bad}");
        }
    }

    #[test]
    fn a_full_box_says_so_and_quotes_longer() {
        assert_eq!(bid_pressure(0.0), (0.0, 1.0));
        assert_eq!(bid_pressure(0.5), (0.5, 1.0));
        assert_eq!(bid_pressure(3.0), (1.0, 3.0));
        assert_eq!(bid_pressure(500.0), (1.0, 10.0));
        assert_eq!(bid_pressure(f64::NAN), (0.0, 1.0));
    }

    #[tokio::test]
    async fn this_box_can_be_measured() {
        let v = measure(Path::new(".")).await;
        let seen = checked(&json!({ "live": v.clone() })).expect("valid");
        assert_eq!(seen["load"], v["load"]);
        assert!(v["ram_free_bytes"].as_u64().unwrap() > 0);
        // The sampler fills in what ads and bids read.
        spawn_sampler(PathBuf::from("."));
        for _ in 0..100 {
            if latest().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(latest().is_some_and(|l| l["load"].is_number()));
        assert!(load_per_cpu() >= 0.0);
    }
}
