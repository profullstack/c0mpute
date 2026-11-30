//! How busy the whole host is, for chat bids (#503).
//!
//! A chat bid used to see only this worker's own slots: vienna (16 cores,
//! load average 22 to 28, `kswapd0` at 86%, a shared Ollama other local
//! clients kept busy) bid `load=0.0 eta=131`, won 21 of 34 auctions in two
//! hours and then timed out reaching its own runtime. bonita ran a CPU
//! `sd-cli` render at 648% CPU beside the 9B chat on the same cores.
//!
//! [`HostPressure::verdict`] folds in what is cheap to read: the 1-minute
//! load average over the logical CPUs, available memory, a CPU render or
//! song running here (they share the cores with a CPU chat), and whether the
//! local runtime recently stopped answering. A host past the limits does not
//! bid; a busy one bids with an honest load and a stretched ETA.
//!
//! `C0MPUTE_BID_MAX_LOAD_PER_CPU` sets the load ceiling (default
//! [`DEFAULT_MAX_LOAD_PER_CPU`]); `off` turns the host gate off.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// Load average per logical CPU at which a CPU chat stops bidding. Above 1.0
/// the run queue is already longer than the box has cores: vienna sat at
/// 1.4 to 1.75 and bonita at 1.25 while their chats timed out.
pub const DEFAULT_MAX_LOAD_PER_CPU: f64 = 1.25;
pub const MAX_LOAD_ENV: &str = "C0MPUTE_BID_MAX_LOAD_PER_CPU";
/// Under this share of memory available the host is swapping (`kswapd`
/// busy) and a chat on it crawls: no bid.
pub const MIN_AVAILABLE_MEM_FRACTION: f64 = 0.05;
/// Load per CPU up to which a chat's ETA is quoted as measured; past it the
/// ETA stretches in step with the extra load (1.5x at a full run queue).
pub const ETA_STRETCH_FROM: f64 = 0.5;
/// How long this node stops bidding on chats after its runtime timed out or
/// dropped a request: the node that just timed out must not win the next one.
pub const RUNTIME_STALL_COOLDOWN: Duration = Duration::from_secs(90);

/// Unix ms until which the local runtime counts as stalled (0: not stalled).
static STALLED_UNTIL_MS: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The local runtime timed out, dropped a request or did not answer a probe:
/// no chat bids for `for_` (an earlier, longer stall is kept).
pub fn note_runtime_stall(for_: Duration) {
    let until = now_ms().saturating_add(for_.as_millis() as u64);
    STALLED_UNTIL_MS.fetch_max(until, Ordering::Relaxed);
}

/// How much longer the local runtime counts as stalled.
pub fn runtime_stalled_for() -> Option<Duration> {
    let until = STALLED_UNTIL_MS.load(Ordering::Relaxed);
    let now = now_ms();
    (until > now).then(|| Duration::from_millis(until - now))
}

/// The load ceiling per CPU from the environment: `None` means the gate is off.
fn max_load_per_cpu() -> Option<f64> {
    match std::env::var(MAX_LOAD_ENV) {
        Ok(v) if v.trim().eq_ignore_ascii_case("off") => None,
        Ok(v) => Some(v.trim().parse::<f64>().ok().filter(|x| x.is_finite() && *x > 0.0).unwrap_or(DEFAULT_MAX_LOAD_PER_CPU)),
        Err(_) => Some(DEFAULT_MAX_LOAD_PER_CPU),
    }
}

/// A snapshot of the host, as a chat bid sees it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HostPressure {
    pub load_1m: f64,
    pub cpus: usize,
    /// Bytes; 0 when unknown.
    pub mem_total: u64,
    pub mem_available: u64,
    /// A CPU render (image, clip) or song is running on this node.
    pub heavy_local_job: bool,
    /// The local runtime timed out or stopped answering a moment ago.
    pub runtime_stalled: bool,
    /// Chats run on a GPU here: the CPU's load and renders matter less.
    pub on_gpu: bool,
    /// Load per CPU at which a CPU chat declines; `None` turns the host
    /// gate off (the load still shows on the bid).
    pub max_load_per_cpu: Option<f64>,
}

/// What a chat bid should do on this host.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Verdict {
    /// Bid, saying `load` (0.0 idle .. 1.0 saturated) and with the ETA
    /// multiplied by `eta_factor` (>= 1.0).
    Bid { load: f32, eta_factor: f64 },
    /// Do not bid, for this reason.
    Decline(&'static str),
}

impl HostPressure {
    /// Read the host now (cheap: `/proc/loadavg` and `/proc/meminfo`).
    pub fn probe(on_gpu: bool) -> Self {
        let mem = crate::diffusion::memory();
        Self {
            load_1m: crate::diffusion::load_avg_1m(),
            cpus: crate::diffusion::logical_cpus(),
            mem_total: mem.total,
            mem_available: mem.available,
            heavy_local_job: crate::diffusion::busy() || crate::music::busy(),
            runtime_stalled: runtime_stalled_for().is_some(),
            on_gpu,
            max_load_per_cpu: max_load_per_cpu(),
        }
    }

    /// Load average per logical CPU (0 when either is unknown).
    pub fn load_per_cpu(&self) -> f64 {
        if self.cpus == 0 || !self.load_1m.is_finite() || self.load_1m < 0.0 {
            return 0.0;
        }
        self.load_1m / self.cpus as f64
    }

    pub fn verdict(&self) -> Verdict {
        if self.runtime_stalled {
            return Verdict::Decline("the local runtime timed out a moment ago");
        }
        let per_cpu = self.load_per_cpu();
        let load = per_cpu.clamp(0.0, 1.0) as f32;
        let Some(max) = self.max_load_per_cpu else {
            return Verdict::Bid { load, eta_factor: 1.0 };
        };
        if self.mem_total > 0 && (self.mem_available as f64) < self.mem_total as f64 * MIN_AVAILABLE_MEM_FRACTION {
            return Verdict::Decline("the host is out of memory (swapping)");
        }
        if self.on_gpu {
            return Verdict::Bid { load, eta_factor: 1.0 };
        }
        if self.heavy_local_job {
            return Verdict::Decline("a CPU render or song is running on these cores");
        }
        if per_cpu >= max {
            return Verdict::Decline("the host's load average is over its cores");
        }
        Verdict::Bid { load, eta_factor: 1.0 + (per_cpu - ETA_STRETCH_FROM).max(0.0) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIB: u64 = 1024 * 1024 * 1024;

    fn idle() -> HostPressure {
        HostPressure {
            load_1m: 0.5,
            cpus: 16,
            mem_total: 64 * GIB,
            mem_available: 40 * GIB,
            heavy_local_job: false,
            runtime_stalled: false,
            on_gpu: false,
            max_load_per_cpu: Some(DEFAULT_MAX_LOAD_PER_CPU),
        }
    }

    #[test]
    fn an_idle_host_bids_with_its_measured_eta() {
        match idle().verdict() {
            Verdict::Bid { load, eta_factor } => {
                assert!(load < 0.05, "{load}");
                assert_eq!(eta_factor, 1.0);
            }
            v => panic!("{v:?}"),
        }
    }

    #[test]
    fn vienna_at_load_22_on_16_cores_does_not_bid() {
        // #503: load 22 to 28 on 16 cores bid `load=0.0` and timed out.
        for load_1m in [22.0, 28.0] {
            let v = HostPressure { load_1m, ..idle() }.verdict();
            assert!(matches!(v, Verdict::Decline(_)), "{load_1m}: {v:?}");
        }
    }

    #[test]
    fn a_busy_host_bids_with_an_honest_load_and_a_longer_eta() {
        let v = HostPressure { load_1m: 12.0, ..idle() }.verdict();
        match v {
            Verdict::Bid { load, eta_factor } => {
                assert!((load - 0.75).abs() < 1e-6, "{load}");
                assert!((eta_factor - 1.25).abs() < 1e-9, "{eta_factor}");
            }
            v => panic!("{v:?}"),
        }
        // A full run queue reports saturated and quotes 1.5x.
        match (HostPressure { load_1m: 16.0, ..idle() }).verdict() {
            Verdict::Bid { load, eta_factor } => {
                assert_eq!(load, 1.0);
                assert!((eta_factor - 1.5).abs() < 1e-9);
            }
            v => panic!("{v:?}"),
        }
    }

    #[test]
    fn a_cpu_render_on_the_same_cores_stops_cpu_chat_bids() {
        // bonita: sd-cli at 648% CPU beside the 9B.
        let v = HostPressure { heavy_local_job: true, ..idle() }.verdict();
        assert!(matches!(v, Verdict::Decline(_)), "{v:?}");
        // A GPU chat does not share those cores.
        let v = HostPressure { heavy_local_job: true, on_gpu: true, ..idle() }.verdict();
        assert!(matches!(v, Verdict::Bid { .. }), "{v:?}");
    }

    #[test]
    fn swapping_or_a_stalled_runtime_never_bids() {
        let v = HostPressure { mem_available: GIB, ..idle() }.verdict();
        assert!(matches!(v, Verdict::Decline(_)), "{v:?}");
        let v = HostPressure { runtime_stalled: true, on_gpu: true, ..idle() }.verdict();
        assert!(matches!(v, Verdict::Decline(_)), "{v:?}");
        // Unknown memory is no reason to refuse.
        let v = HostPressure { mem_total: 0, mem_available: 0, ..idle() }.verdict();
        assert!(matches!(v, Verdict::Bid { .. }), "{v:?}");
    }

    #[test]
    fn the_gate_can_be_turned_off_but_the_load_still_shows() {
        let v = HostPressure { load_1m: 40.0, heavy_local_job: true, max_load_per_cpu: None, ..idle() }.verdict();
        assert_eq!(v, Verdict::Bid { load: 1.0, eta_factor: 1.0 });
    }

    #[test]
    fn unknown_cpus_or_load_count_as_idle() {
        assert_eq!(HostPressure { cpus: 0, ..idle() }.load_per_cpu(), 0.0);
        assert_eq!(HostPressure { load_1m: f64::NAN, ..idle() }.load_per_cpu(), 0.0);
    }

    #[test]
    fn a_runtime_stall_lasts_its_cooldown() {
        note_runtime_stall(Duration::from_secs(60));
        let left = runtime_stalled_for().expect("stalled");
        assert!(left <= Duration::from_secs(60) && left > Duration::from_secs(50), "{left:?}");
        // A shorter stall never cuts a longer one short.
        note_runtime_stall(Duration::from_millis(1));
        assert!(runtime_stalled_for().expect("still stalled") > Duration::from_secs(50));
        STALLED_UNTIL_MS.store(0, Ordering::Relaxed);
        assert!(runtime_stalled_for().is_none());
    }
}
