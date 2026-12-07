//! Keeping what a hosting node holds within its limits (c0mpute#760).
//!
//! Three things that used to be missing, found on a laptop that had 11 GiB
//! free of 460 two days after it joined:
//!
//! - **The sweep.** Garbage collection ran only for a site this node let go
//!   of, a holder TTL later, in a task a restart lost. Chunks fetched for a
//!   copy that never finished, or left by a site taken out of the catalog
//!   at startup, stayed for good. [`Hosting::sweep_once`] finds the chunks
//!   of sites this node knows and does not hold, and deletes the ones the
//!   network does not need from it.
//! - **Shedding.** A node over its hosting budget (the operator lowered it,
//!   or asked for copies to be given back) only stopped taking more.
//!   [`Hosting::shed_over_budget`] now lets copies go until it is back
//!   under, and only copies two other nodes prove they hold.
//! - **Saying so.** `hosting/usage.json` next to the catalog states what is
//!   held, the budget, and what the two above last did, for
//!   `c0mpute storage status` and `c0mpute hosting release`.
//!
//! The chunk store is shared: stored objects, job inputs and results, app
//! snapshots and sites all live under `shards/`, and only sites have a
//! catalog here. So nothing in this file walks the directory and deletes
//! what it does not recognise. It deletes only chunks a site manifest on
//! this disk names, and never one a stored object also names.

use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::AtomicU64;

use super::*;

/// Other nodes that must prove they hold a copy before a node over its
/// budget lets its own go: one short of the target. The site is then a copy
/// short and the network fills it from them, as it does when a node leaves.
pub const SHED_MIN_OTHERS: usize = TARGET_REPLICAS - 1;
/// Whole sites and striped sites looked at per shedding pass (each asks the
/// other holders for a chunk).
const SHED_SITES_PER_PASS: usize = 8;
const SHED_STRIPED_PER_PASS: usize = 4;

/// The request file `c0mpute hosting release` writes next to the catalog.
pub const RELEASE_FILE: &str = "release.json";
/// What the node last said about its own use, next to the catalog.
pub const USAGE_FILE: &str = "usage.json";

/// When the sweep runs. Tests shrink these; `None` in [`Options`] (the
/// default, and what a publisher or any short-lived process gets) means no
/// sweep at all.
#[derive(Clone, Copy, Debug)]
pub struct Sweep {
    pub every: Duration,
    /// A chunk written more recently than this is never swept, and neither
    /// is a site this node tried to copy more recently than this.
    pub grace: Duration,
    /// No sweep until the node has been up this long: by then it has heard
    /// who holds what, checked its own catalog and started the copies it
    /// wants.
    pub settle: Duration,
}

impl Default for Sweep {
    fn default() -> Self {
        Self {
            every: Duration::from_secs(6 * 3600),
            grace: Duration::from_secs(24 * 3600),
            settle: Duration::from_secs(30 * 60),
        }
    }
}

/// A copy this node let go of whose chunks are still to be collected. Kept
/// in the catalog file so a restart during the wait does not leave them.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Gone {
    rec: SiteRecord,
    /// Unix seconds.
    at: u64,
}

/// "Hold at most this much for the network", from the operator, without a
/// restart. Stands until it is cancelled.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleaseRequest {
    pub keep_bytes: u64,
    /// Unix seconds.
    pub at: u64,
}

impl ReleaseRequest {
    /// The request in `hosting_dir` (the directory of the catalog), if any.
    pub fn read(hosting_dir: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(hosting_dir.join(RELEASE_FILE)).ok()?).ok()
    }

    pub fn write(&self, hosting_dir: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(hosting_dir)?;
        let tmp = hosting_dir.join(format!("{RELEASE_FILE}.tmp"));
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).unwrap_or_default())?;
        std::fs::rename(tmp, hosting_dir.join(RELEASE_FILE))
    }

    /// Take the request back. True when there was one.
    pub fn clear(hosting_dir: &Path) -> bool {
        std::fs::remove_file(hosting_dir.join(RELEASE_FILE)).is_ok()
    }
}

/// What one shedding pass did.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Shed {
    /// Unix seconds.
    pub at: u64,
    /// Bytes over the budget when the pass started.
    pub over_bytes: u64,
    /// Let go in this pass (announced; the chunks go one holder TTL later).
    pub released_bytes: u64,
    pub released_copies: u64,
    /// Let go since the node started.
    pub released_total_bytes: u64,
    /// Picked, but the other holders did not prove their copies: asked
    /// again next pass.
    pub unproven_bytes: u64,
    /// Held by fewer than [`SHED_MIN_OTHERS`] other nodes: kept.
    pub too_few_bytes: u64,
    /// Copies this node is a paid (preferred) host for: kept.
    pub paid_bytes: u64,
}

/// What one sweep did.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SweepReport {
    /// Unix seconds.
    pub at: u64,
    /// Sites it deleted chunks of.
    pub sites: u64,
    pub chunks: u64,
    pub bytes: u64,
    /// Chunks left because they were written within the grace.
    pub kept_recent: u64,
    /// Sites or groups left because the network holds too few other copies.
    pub kept_short: u64,
    /// Why it stopped early, when it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped: Option<String>,
}

/// What a hosting node says about its own use (`hosting/usage.json`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Usage {
    /// Unix seconds.
    pub at: u64,
    pub held_bytes: u64,
    pub budget_bytes: u64,
    /// `config` (`[hosting] max_bytes`), `automatic` (from the disk) or
    /// `release` (`c0mpute hosting release`).
    pub budget_from: String,
    pub disk_free_bytes: u64,
    pub disk_total_bytes: u64,
    /// Held beyond the budget (0: within it).
    pub over_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shed: Option<Shed>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sweep: Option<SweepReport>,
}

impl Usage {
    /// What the worker using `hosting_dir` last wrote, if anything.
    pub fn read(hosting_dir: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(hosting_dir.join(USAGE_FILE)).ok()?).ok()
    }
}

pub(super) struct State {
    started: Instant,
    sweep: Option<Sweep>,
    sweeping: std::sync::atomic::AtomicBool,
    /// When a copy of each site was last under way here.
    attempted: Mutex<HashMap<String, Instant>>,
    /// The operator's release request (`u64::MAX`: none).
    keep: AtomicU64,
    shed_at: Mutex<Option<Instant>>,
    /// Sites not to try shedding again before the given time: a release
    /// that was taken back because another holder let go at the same moment.
    shed_backoff: Mutex<HashMap<String, Instant>>,
    shed: Mutex<Option<Shed>>,
    released_total: AtomicU64,
    last_sweep: Mutex<Option<SweepReport>>,
    usage_at: Mutex<Option<Instant>>,
}

impl State {
    pub(super) fn new(sweep: Option<Sweep>) -> Self {
        Self {
            started: Instant::now(),
            sweep,
            sweeping: std::sync::atomic::AtomicBool::new(false),
            attempted: Mutex::new(HashMap::new()),
            keep: AtomicU64::new(u64::MAX),
            shed_at: Mutex::new(None),
            shed_backoff: Mutex::new(HashMap::new()),
            shed: Mutex::new(None),
            released_total: AtomicU64::new(0),
            last_sweep: Mutex::new(None),
            usage_at: Mutex::new(None),
        }
    }

    /// The most the operator asked this node to keep (`u64::MAX`: no ask).
    pub(super) fn keep(&self) -> u64 {
        self.keep.load(Ordering::Relaxed)
    }

    /// A copy of `site_id` is under way, or just ended.
    pub(super) fn note_attempt(&self, site_id: &str) {
        let mut m = self.attempted.lock().unwrap_or_else(|e| e.into_inner());
        if m.len() > 50_000 {
            m.clear();
        }
        m.insert(site_id.to_string(), Instant::now());
    }

    fn attempted_within(&self, site_id: &str, d: Duration) -> bool {
        self.attempted
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(site_id)
            .is_some_and(|t| t.elapsed() < d)
    }
}

fn unix_now() -> u64 {
    crate::payments::now_secs()
}

impl Hosting {
    fn hosting_dir(&self) -> Option<PathBuf> {
        self.0.catalog_path.as_ref().and_then(|p| p.parent()).map(Path::to_path_buf)
    }

    /// Whether the sweep is on (so copies let go of are journaled for it).
    fn sweeps(&self) -> bool {
        self.0.upkeep.sweep.is_some()
    }

    /// Other nodes announcing the current version of a whole site, one per
    /// machine, not counting this node or another node on its machine.
    async fn others_holding(&self, site_id: &str) -> usize {
        let map = self.0.map.read().await;
        let machines = map.machines();
        map.distinct_holders(site_id)
            .iter()
            .filter(|p| **p != self.0.me && !replicas::same_machine(&machines, p, &self.0.me))
            .count()
    }

    /// As [`Self::others_holding`], for each of the `n` groups of a striped site.
    async fn others_holding_groups(&self, site_id: &str, n: usize) -> Vec<usize> {
        let map = self.0.map.read().await;
        let machines = map.machines();
        map.distinct_group_holders(site_id, n)
            .iter()
            .map(|hs| {
                hs.iter()
                    .filter(|p| **p != self.0.me && !replicas::same_machine(&machines, p, &self.0.me))
                    .count()
            })
            .collect()
    }

    // ── the journal of copies let go ─────────────────────────────────────

    /// Note that `rec`'s copy (or some groups of it) was let go and its
    /// chunks are still here. The caller saves the catalog.
    pub(super) async fn gone_add(&self, rec: &SiteRecord) {
        if !self.sweeps() {
            return;
        }
        let mut cat = self.0.catalog.write().await;
        cat.gone.retain(|g| g.rec.manifest != rec.manifest);
        cat.gone.push(Gone { rec: rec.clone(), at: unix_now() });
    }

    /// The chunks of a copy let go were collected (or it was taken back).
    pub(super) async fn gone_done(&self, rec: &SiteRecord) {
        let had = {
            let mut cat = self.0.catalog.write().await;
            let n = cat.gone.len();
            cat.gone.retain(|g| g.rec.manifest != rec.manifest);
            cat.gone.len() != n
        };
        if had {
            self.save_catalog().await;
        }
    }

    /// Collect what a restart left: copies let go whose wait was cut short.
    async fn sweep_journal(&self) {
        let wait = self.0.timing.holder_ttl.as_secs();
        let due: Vec<SiteRecord> = {
            let cat = self.0.catalog.read().await;
            let now = unix_now();
            cat.gone.iter().filter(|g| now.saturating_sub(g.at) > wait.saturating_mul(2)).map(|g| g.rec.clone()).collect()
        };
        for rec in due {
            if self.is_stopped() {
                return;
            }
            let held_whole = {
                let cat = self.0.catalog.read().await;
                cat.sites.get(&rec.site_id).is_some_and(|r| r.manifest == rec.manifest) && !cat.stripes.contains_key(&rec.site_id)
            };
            let local = match Hash::from_hex(&rec.manifest) {
                Ok(h) => self.0.store.has(&h).await,
                Err(_) => false,
            };
            // Held whole again, or its manifest is not on this disk (so no
            // chunk here can be said to be its): nothing to collect.
            if held_whole || !local || self.collect_garbage(&rec, None).await {
                self.gone_done(&rec).await;
            }
        }
    }

    // ── the sweep ────────────────────────────────────────────────────────

    pub(super) fn spawn_sweeper(&self) {
        let Some(sweep) = self.0.upkeep.sweep else {
            return;
        };
        if !self.0.hosts {
            return;
        }
        let h = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(jitter(sweep.settle)).await;
            loop {
                if h.is_stopped() {
                    return;
                }
                h.sweep_once().await;
                tokio::time::sleep(jitter(sweep.every)).await;
            }
        });
    }

    /// One sweep: collect the copies a restart left half let go, then
    /// delete the chunks of sites this node knows and does not hold, where
    /// the network does not need them from it.
    ///
    /// A chunk goes only when all of this is true:
    /// - a site manifest on this disk names it, and that site (for a
    ///   striped site: that group) is not held here;
    /// - no site held here and no copy under way uses it (the same pin the
    ///   per-site collection respects);
    /// - no copy of that site was tried here within the grace, and this
    ///   node is not a paid host for it;
    /// - at least [`TARGET_REPLICAS`] other nodes announce the site (the
    ///   group): a site the network is short of may yet be copied here, and
    ///   the chunks already on this disk are then not fetched again;
    /// - it was written longer ago than the grace;
    /// - no stored object names it.
    pub async fn sweep_once(&self) -> SweepReport {
        let mut report = SweepReport { at: unix_now(), ..Default::default() };
        let Some(sweep) = self.0.upkeep.sweep else {
            report.stopped = Some("the sweep is off".into());
            return report;
        };
        if self.0.upkeep.sweeping.swap(true, Ordering::SeqCst) {
            report.stopped = Some("a sweep is already running".into());
            return report;
        }
        self.sweep_journal().await;
        self.sweep_records(sweep, &mut report).await;
        self.0.upkeep.sweeping.store(false, Ordering::SeqCst);
        match &report.stopped {
            Some(why) => warn!(%why, chunks = report.chunks, "hosting: sweep stopped early"),
            None if report.chunks > 0 => info!(
                chunks = report.chunks,
                mib = report.bytes / (1024 * 1024),
                sites = report.sites,
                kept_recent = report.kept_recent,
                kept_short = report.kept_short,
                "hosting: swept chunks no site held here uses"
            ),
            None => debug!(kept_recent = report.kept_recent, kept_short = report.kept_short, "hosting: sweep found nothing to delete"),
        }
        *self.0.upkeep.last_sweep.lock().unwrap_or_else(|e| e.into_inner()) = Some(report.clone());
        self.write_usage(true).await;
        report
    }

    /// The manifest parts and file entries of `rec`, read from this disk
    /// only. `None` when any of it is not here or does not parse.
    async fn site_on_disk(&self, rec: &SiteRecord) -> Option<(Vec<Hash>, Vec<site::FileEntry>)> {
        let mh = Hash::from_hex(&rec.manifest).ok()?;
        if !self.0.store.has(&mh).await {
            return None;
        }
        let bytes = self.0.store.get(&mh).await.ok()?;
        match Manifest::from_bytes(&bytes).ok()? {
            Manifest::Inline(m) => Some((Vec::new(), m.files.into_values().collect())),
            Manifest::Parted(r) => {
                let mut parts = Vec::with_capacity(r.parts.len());
                let mut files = Vec::new();
                for pr in &r.parts {
                    let ph = Hash::from_hex(&pr.hash).ok()?;
                    if !self.0.store.has(&ph).await {
                        return None;
                    }
                    let pb = self.0.store.get(&ph).await.ok()?;
                    files.extend(ManifestPart::from_bytes(&pb, pr).ok()?.files.into_values());
                    parts.push(ph);
                }
                Some((parts, files))
            }
        }
    }

    /// Add to `live` every chunk the copy of `rec` (whole, or `groups`)
    /// needs. False when they cannot all be named from this disk: the
    /// caller must then delete nothing.
    async fn mark_live(&self, rec: &SiteRecord, groups: Option<&BTreeSet<u32>>, live: &mut HashSet<Hash>) -> bool {
        let Ok(mh) = Hash::from_hex(&rec.manifest) else {
            return false;
        };
        let Some((parts, files)) = self.site_on_disk(rec).await else {
            return false;
        };
        live.insert(mh);
        live.extend(parts);
        match groups {
            None => {
                for f in &files {
                    for c in &f.chunks {
                        match Hash::from_hex(c) {
                            Ok(h) => live.insert(h),
                            Err(_) => return false,
                        };
                    }
                }
            }
            Some(gs) => {
                let layout = stripe::Layout::new(stripe::group_count(rec.size), files.iter());
                for g in gs {
                    live.extend(layout.group(*g).iter().copied());
                }
            }
        }
        true
    }

    /// Bring `live` up to date with the catalog and the copies under way:
    /// whatever was added to either since `seen` was last filled. False
    /// when something held or under way cannot be read (a copy that has
    /// only just started and has no manifest yet is waited for briefly).
    async fn mark_new(&self, seen: &mut HashSet<String>, live: &mut HashSet<Hash>) -> bool {
        for attempt in 0..5 {
            let mut todo: Vec<(String, SiteRecord, Option<BTreeSet<u32>>)> = Vec::new();
            {
                let cat = self.0.catalog.read().await;
                for r in cat.sites.values() {
                    let gs = cat.stripes.get(&r.site_id).cloned();
                    let key = format!("held:{}:{}:{}", r.site_id, r.manifest, gs.as_ref().map_or(0, |g| g.len()));
                    if !seen.contains(&key) {
                        todo.push((key, r.clone(), gs));
                    }
                }
            }
            for (id, (r, gs)) in self.0.inflight.lock().unwrap_or_else(|e| e.into_inner()).iter() {
                let key = format!("pin:{id}");
                if !seen.contains(&key) {
                    todo.push((key, r.clone(), gs.clone()));
                }
            }
            let mut unread = 0;
            for (key, rec, gs) in todo {
                if self.mark_live(&rec, gs.as_ref(), live).await {
                    seen.insert(key);
                } else {
                    unread += 1;
                }
            }
            if unread == 0 {
                return true;
            }
            if attempt < 4 {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
        false
    }

    async fn sweep_records(&self, sweep: Sweep, report: &mut SweepReport) {
        // Until the node has been up a while it does not know who holds
        // what, and has not started the copies it wants.
        if self.0.upkeep.started.elapsed() < sweep.settle {
            return;
        }
        let mut seen: HashSet<String> = HashSet::new();
        let mut live: HashSet<Hash> = HashSet::new();
        if !self.mark_new(&mut seen, &mut live).await {
            report.stopped = Some("a site held here has a chunk list that cannot be read, so nothing was deleted".into());
            return;
        }
        let records: Vec<SiteRecord> = self.0.map.read().await.records.values().cloned().collect();
        let objects = c0mpute_store::Storage::new(self.0.store.clone());
        for rec in records {
            if self.is_stopped() {
                return;
            }
            let (held, my_groups) = {
                let cat = self.0.catalog.read().await;
                (cat.sites.get(&rec.site_id).cloned(), cat.stripes.get(&rec.site_id).cloned())
            };
            // A site held whole has nothing to sweep; one held in another
            // version is being moved over by the repair loop.
            match (&held, &my_groups) {
                (Some(h), Some(_)) if h.manifest == rec.manifest => {}
                (Some(_), _) => continue,
                (None, _) => {}
            }
            // A copy of it is being taken, was tried lately, or is one this
            // node is paid to take: its chunks are not leftovers.
            let replicating = self.0.replicating.read().await.contains(&rec.site_id);
            let volunteering = self.0.volunteering.lock().unwrap_or_else(|e| e.into_inner()).contains(&rec.site_id);
            let pinned = self.0.inflight.lock().unwrap_or_else(|e| e.into_inner()).values().any(|(r, _)| r.site_id == rec.site_id);
            let tried = self.0.upkeep.attempted_within(&rec.site_id, sweep.grace);
            let paid = self.0.map.read().await.effective_preferred(&rec.site_id).contains(&self.0.me);
            if replicating || volunteering || pinned || tried || paid {
                continue;
            }
            let Some((parts, files)) = self.site_on_disk(&rec).await else {
                continue;
            };
            // The chunks that may go, and whether anything of the site was
            // left for the network's sake.
            let mut doomed: Vec<Hash> = Vec::new();
            let mut short = 0u64;
            if stripe::is_striped(rec.size) {
                let layout = stripe::Layout::new(stripe::group_count(rec.size), files.iter());
                let others = self.others_holding_groups(&rec.site_id, layout.len()).await;
                for g in 0..layout.len() as u32 {
                    if my_groups.as_ref().is_some_and(|m| m.contains(&g)) {
                        continue;
                    }
                    if others.get(g as usize).copied().unwrap_or(0) < TARGET_REPLICAS {
                        // Only groups with something here count as kept.
                        let mut any = false;
                        for h in layout.group(g) {
                            if self.0.store.has(h).await {
                                any = true;
                                break;
                            }
                        }
                        if any {
                            short += 1;
                        }
                        continue;
                    }
                    doomed.extend(layout.group(g).iter().copied());
                }
            } else if held.is_none() {
                if self.others_holding(&rec.site_id).await < TARGET_REPLICAS {
                    short += 1;
                } else {
                    for f in &files {
                        doomed.extend(f.chunks.iter().filter_map(|c| Hash::from_hex(c).ok()));
                    }
                }
            }
            report.kept_short += short;
            doomed.sort_unstable_by_key(|h| h.0);
            doomed.dedup();
            let mut left = short > 0;
            let mut deleted = 0u64;
            for batch in doomed.chunks(4096) {
                if self.is_stopped() {
                    return;
                }
                // Copies that started, and sites published, since the last
                // batch: their chunks are live too.
                if !self.mark_new(&mut seen, &mut live).await {
                    report.stopped = Some("a copy under way has a chunk list that cannot be read yet".into());
                    return;
                }
                let (n, bytes, kept) = self.reclaim(&objects, batch, &live, sweep.grace).await;
                deleted += n;
                report.chunks += n;
                report.bytes += bytes;
                report.kept_recent += kept.0;
                left |= kept.0 > 0 || kept.1 > 0;
            }
            if deleted > 0 {
                report.sites += 1;
            }
            // Nothing of the site is left here: its manifest goes too, so it
            // is not looked at again. (While any chunk stays, so does the
            // manifest: without it the chunk could never be told apart.)
            if held.is_none() && !left {
                if !self.mark_new(&mut seen, &mut live).await {
                    report.stopped = Some("a copy under way has a chunk list that cannot be read yet".into());
                    return;
                }
                let mut meta = parts;
                if let Ok(mh) = Hash::from_hex(&rec.manifest) {
                    meta.push(mh);
                }
                let (n, bytes, _) = self.reclaim(&objects, &meta, &live, sweep.grace).await;
                report.chunks += n;
                report.bytes += bytes;
                if n > 0 {
                    self.0.manifests.write().await.remove(&rec.manifest);
                    self.0.layouts.write().await.remove(&rec.manifest);
                }
            }
        }
    }

    /// Delete the chunks of `batch` that are on disk, not in `live`, older
    /// than `grace` and not part of a stored object. Returns (chunks
    /// deleted, bytes, (left because recent, left for another reason)).
    async fn reclaim(
        &self,
        objects: &c0mpute_store::Storage,
        batch: &[Hash],
        live: &HashSet<Hash>,
        grace: Duration,
    ) -> (u64, u64, (u64, u64)) {
        let mut sizes: HashMap<Hash, u64> = HashMap::new();
        let (mut recent, mut other) = (0u64, 0u64);
        for h in batch {
            let Some((len, age)) = self.0.store.stat(h).await else {
                continue;
            };
            if live.contains(h) {
                continue;
            }
            if age < grace {
                recent += 1;
                continue;
            }
            sizes.insert(*h, len);
        }
        if sizes.is_empty() {
            return (0, 0, (recent, other));
        }
        let asked = sizes.len() as u64;
        let gone = objects.delete_unless_stored(sizes.keys().copied().collect()).await;
        let bytes = gone.iter().filter_map(|h| sizes.get(h)).sum();
        other += asked - gone.len() as u64;
        (gone.len() as u64, bytes, (recent, other))
    }

    // ── shedding ─────────────────────────────────────────────────────────

    /// Read the operator's release request, if the file changed.
    fn refresh_release(&self) {
        let keep = self
            .hosting_dir()
            .and_then(|d| ReleaseRequest::read(&d))
            .map_or(u64::MAX, |r| r.keep_bytes);
        let was = self.0.upkeep.keep.swap(keep, Ordering::Relaxed);
        if was != keep {
            match keep {
                u64::MAX => info!("hosting: the release request was cancelled; the budget is as configured again"),
                k => info!(keep_gib = k / GIB_BYTES, "hosting: asked to hold no more than this (c0mpute hosting release)"),
            }
        }
    }

    /// Where the budget in force comes from.
    fn budget_from(&self, held: u64) -> &'static str {
        let base = if self.0.max_bytes > 0 {
            self.0.max_bytes
        } else {
            let (free, total) = self.disk();
            auto_budget(held, free, total)
        };
        if self.0.upkeep.keep() < base {
            "release"
        } else if self.0.max_bytes > 0 {
            "config"
        } else {
            "automatic"
        }
    }

    /// The most this node holds before it gives copies back: its budget,
    /// and with an automatic budget no more than leaves the reserve
    /// ([`c0mpute_store::auto_reserve`]) free.
    ///
    /// The automatic budget itself never goes under what is held (it only
    /// stops new copies), so on its own a node that filled its disk before
    /// the reserve existed would stay full. This is the line that brings
    /// it back: only when the disk has less than the reserve free, and only
    /// by what is missing. It does not move as copies go (what is held
    /// plus what is free stays the same), so it does not see-saw.
    pub(super) fn shed_limit(&self, held: u64) -> u64 {
        let budget = self.budget_with(held);
        if self.0.max_bytes > 0 {
            return budget;
        }
        let (free, total) = self.disk();
        if total == 0 || total == u64::MAX || free == u64::MAX {
            return budget;
        }
        budget.min(held.saturating_add(free).saturating_sub(c0mpute_store::auto_reserve(total)))
    }

    /// Let copies go while this node holds more than it should.
    ///
    /// That happens when the operator lowers `[hosting] max_bytes`, asks
    /// for copies back with `c0mpute hosting release`, or, with the
    /// automatic budget, when the disk has less than the reserve free
    /// ([`Self::shed_limit`]). A disk under its write floor is also
    /// [`Self::relieve_disk_pressure`]'s business. Until now such a node
    /// only stopped taking more: "used 117.3 GiB of 2.0 GiB", for good.
    ///
    /// A copy goes only when at least [`SHED_MIN_OTHERS`] other nodes hand
    /// over a chunk of it this node picks, there and then. It is announced
    /// first and its chunks are deleted one holder TTL later; if by then
    /// fewer than that many others still announce it (another holder let go
    /// at the same moment), it is taken back instead. Copies the network
    /// holds too few of, and copies this node is paid to hold, are kept,
    /// however far over the budget that leaves it. The usage file says how
    /// much of each.
    pub(super) async fn shed_over_budget(&self) {
        if !self.0.hosts {
            return;
        }
        self.refresh_release();
        let held = self.held_bytes().await;
        let budget = self.shed_limit(held);
        if held <= budget {
            *self.0.upkeep.shed.lock().unwrap_or_else(|e| e.into_inner()) = None;
            return;
        }
        let over = held - budget;
        // One pass, then wait for its copies to be gone from the network's
        // view before counting again.
        let wait = self.0.timing.holder_ttl * 2;
        if self.0.upkeep.shed_at.lock().unwrap_or_else(|e| e.into_inner()).is_some_and(|t| t.elapsed() < wait) {
            return;
        }
        *self.0.upkeep.shed_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
        let now = Instant::now();
        let held_back: HashSet<String> = {
            let mut b = self.0.upkeep.shed_backoff.lock().unwrap_or_else(|e| e.into_inner());
            b.retain(|_, t| *t > now);
            b.keys().cloned().collect()
        };
        let (recs, stripes): (Vec<SiteRecord>, HashMap<String, BTreeSet<u32>>) = {
            let cat = self.0.catalog.read().await;
            (cat.sites.values().cloned().collect(), cat.stripes.clone())
        };
        let mut list: Vec<pressure::Held> = Vec::new();
        let mut by_id: HashMap<String, SiteRecord> = HashMap::new();
        let mut pass = Shed { at: unix_now(), over_bytes: over, ..Default::default() };
        for rec in &recs {
            let paid = self.0.map.read().await.effective_preferred(&rec.site_id).contains(&self.0.me);
            match stripes.get(&rec.site_id) {
                None => {
                    if paid {
                        pass.paid_bytes += rec.size;
                        continue;
                    }
                    if held_back.contains(&rec.site_id) {
                        pass.unproven_bytes += rec.size;
                        continue;
                    }
                    let others = self.others_holding(&rec.site_id).await;
                    list.push(pressure::Held { site: rec.site_id.clone(), group: None, bytes: rec.size, others });
                }
                Some(mine) => {
                    let Ok(layout) = self.layout(rec).await else { continue };
                    if paid {
                        pass.paid_bytes += layout.bytes_of(mine);
                        continue;
                    }
                    if held_back.contains(&rec.site_id) {
                        pass.unproven_bytes += layout.bytes_of(mine);
                        continue;
                    }
                    let others = self.others_holding_groups(&rec.site_id, layout.len()).await;
                    for g in mine {
                        list.push(pressure::Held {
                            site: rec.site_id.clone(),
                            group: Some(*g),
                            bytes: layout.bytes_of([g]),
                            others: others.get(*g as usize).copied().unwrap_or(0),
                        });
                    }
                }
            }
            by_id.insert(rec.site_id.clone(), rec.clone());
        }
        pass.too_few_bytes = list.iter().filter(|h| h.others < SHED_MIN_OTHERS).map(|h| h.bytes).sum();
        let picks = pressure::plan_keeping(over, &list, SHED_MIN_OTHERS);
        let mut whole: Vec<pressure::Held> = Vec::new();
        let mut groups: Vec<(String, Vec<(u32, u64)>)> = Vec::new();
        for h in picks {
            match h.group {
                None => whole.push(h),
                Some(g) => match groups.iter_mut().find(|(s, _)| *s == h.site) {
                    Some((_, gs)) => gs.push((g, h.bytes)),
                    None => groups.push((h.site.clone(), vec![(g, h.bytes)])),
                },
            }
        }
        for (i, h) in whole.iter().enumerate() {
            let Some(rec) = by_id.get(&h.site) else { continue };
            if i >= SHED_SITES_PER_PASS || self.is_stopped() {
                pass.unproven_bytes += h.bytes;
                continue;
            }
            if self.others_prove_whole(rec, SHED_MIN_OTHERS).await {
                self.release_site(&h.site, SHED_MIN_OTHERS).await;
                pass.released_bytes += h.bytes;
                pass.released_copies += 1;
            } else {
                pass.unproven_bytes += h.bytes;
            }
        }
        for (i, (site_id, gs)) in groups.iter().enumerate() {
            let Some(rec) = by_id.get(site_id) else { continue };
            let all: u64 = gs.iter().map(|(_, b)| b).sum();
            if i >= SHED_STRIPED_PER_PASS || self.is_stopped() {
                pass.unproven_bytes += all;
                continue;
            }
            let asked: Vec<u32> = gs.iter().map(|(g, _)| *g).collect();
            let proven = self.groups_others_prove(rec, &asked, SHED_MIN_OTHERS).await;
            let freed: u64 = gs.iter().filter(|(g, _)| proven.contains(g)).map(|(_, b)| b).sum();
            if !proven.is_empty() {
                self.release_groups(site_id, &proven, SHED_MIN_OTHERS).await;
                pass.released_bytes += freed;
                pass.released_copies += proven.len() as u64;
            }
            pass.unproven_bytes += all - freed;
        }
        pass.released_total_bytes = self.0.upkeep.released_total.fetch_add(pass.released_bytes, Ordering::Relaxed) + pass.released_bytes;
        if pass.released_bytes > 0 {
            info!(
                over_mib = over / (1024 * 1024),
                released_mib = pass.released_bytes / (1024 * 1024),
                copies = pass.released_copies,
                "hosting: over the hosting budget; letting go of copies two other nodes proved they hold"
            );
        } else {
            warn!(
                over_mib = over / (1024 * 1024),
                unproven_mib = pass.unproven_bytes / (1024 * 1024),
                too_few_mib = pass.too_few_bytes / (1024 * 1024),
                paid_mib = pass.paid_bytes / (1024 * 1024),
                "hosting: over the hosting budget, and nothing can be let go right now (the network holds too few other copies of what is here, or they were not proven yet)"
            );
        }
        *self.0.upkeep.shed.lock().unwrap_or_else(|e| e.into_inner()) = Some(pass);
        self.write_usage(true).await;
    }

    /// Do not try to shed `site_id` again for a while: between two and six
    /// passes, picked at random, so two nodes that let go of the same copy
    /// at the same moment do not keep doing it in step.
    fn shed_back_off(&self, site_id: &str) {
        let pass = self.0.timing.holder_ttl * 2;
        let wait = pass * (2 + rand::random::<u32>() % 5);
        self.0
            .upkeep
            .shed_backoff
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(site_id.to_string(), Instant::now() + wait);
    }

    /// Let go of a whole site, as [`Self::drop_site`] does (announce, then
    /// delete a holder TTL later), unless fewer than `min_others` other
    /// nodes still announce it when the wait is over: then it is held again.
    async fn release_site(&self, site_id: &str, min_others: usize) {
        let (rec, shared) = {
            let mut cat = self.0.catalog.write().await;
            let Some(rec) = cat.sites.remove(site_id) else {
                return;
            };
            cat.stripes.remove(site_id);
            (rec, cat.shared.remove(site_id))
        };
        self.gone_add(&rec).await;
        self.save_catalog().await;
        self.announce_holding().await;
        info!(site = %site_id, "hosting: gave a copy back (over the hosting budget)");
        let h = self.clone();
        let grace = self.0.timing.holder_ttl;
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            if h.0.catalog.read().await.sites.contains_key(&rec.site_id) {
                h.gone_done(&rec).await;
                return;
            }
            let current = h.0.map.read().await.records.get(&rec.site_id).is_some_and(|r| r.manifest == rec.manifest);
            if current && h.others_holding(&rec.site_id).await < min_others && h.has_complete_copy(&rec).await {
                {
                    let mut cat = h.0.catalog.write().await;
                    cat.sites.insert(rec.site_id.clone(), rec.clone());
                    if shared {
                        cat.shared.insert(rec.site_id.clone());
                    }
                }
                h.gone_done(&rec).await;
                h.save_catalog().await;
                h.announce_holding().await;
                h.shed_back_off(&rec.site_id);
                warn!(site = %rec.site_id, "hosting: took a copy back: too few other nodes still hold it");
                return;
            }
            if h.collect_garbage(&rec, None).await {
                h.gone_done(&rec).await;
            }
        });
    }

    /// [`Self::release_site`] for some groups of a striped site.
    async fn release_groups(&self, site_id: &str, groups: &[u32], min_others: usize) {
        let rec = {
            let mut cat = self.0.catalog.write().await;
            let Some(rec) = cat.sites.get(site_id).cloned() else {
                return;
            };
            let Some(mine) = cat.stripes.get_mut(site_id) else {
                return;
            };
            for g in groups {
                mine.remove(g);
            }
            if mine.is_empty() {
                cat.stripes.remove(site_id);
                cat.sites.remove(site_id);
                cat.shared.remove(site_id);
            }
            rec
        };
        self.gone_add(&rec).await;
        self.save_catalog().await;
        self.announce_holding().await;
        info!(site = %site_id, groups = groups.len(), "hosting: gave groups back (over the hosting budget)");
        let h = self.clone();
        let grace = self.0.timing.holder_ttl;
        let groups: BTreeSet<u32> = groups.iter().copied().collect();
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            let current = h.0.map.read().await.records.get(&rec.site_id).is_some_and(|r| r.manifest == rec.manifest);
            if current && let Ok(layout) = h.layout(&rec).await {
                let others = h.others_holding_groups(&rec.site_id, layout.len()).await;
                let short: BTreeSet<u32> = groups
                    .iter()
                    .copied()
                    .filter(|g| others.get(*g as usize).copied().unwrap_or(0) < min_others)
                    .collect();
                let back = if short.is_empty() { BTreeSet::new() } else { h.complete_groups(&rec, &short).await };
                if !back.is_empty() {
                    {
                        let mut cat = h.0.catalog.write().await;
                        // Not when another version of the site is held now.
                        let other_version = cat.sites.get(&rec.site_id).is_some_and(|r| r.manifest != rec.manifest);
                        let whole = cat.sites.contains_key(&rec.site_id) && !cat.stripes.contains_key(&rec.site_id);
                        if !other_version && !whole {
                            cat.sites.entry(rec.site_id.clone()).or_insert_with(|| rec.clone());
                            cat.stripes.entry(rec.site_id.clone()).or_default().extend(back.iter().copied());
                        }
                    }
                    h.save_catalog().await;
                    h.announce_holding().await;
                    h.shed_back_off(&rec.site_id);
                    warn!(site = %rec.site_id, groups = back.len(), "hosting: took groups back: too few other nodes still hold them");
                }
            }
            if h.collect_garbage(&rec, None).await {
                h.gone_done(&rec).await;
            }
        });
    }

    // ── saying so ────────────────────────────────────────────────────────

    /// What this node holds against its budget, right now.
    pub async fn usage(&self) -> Usage {
        let held = self.held_bytes().await;
        let budget = self.shed_limit(held);
        let (free, total) = self.disk();
        Usage {
            at: unix_now(),
            held_bytes: held,
            budget_bytes: budget,
            budget_from: self.budget_from(held).to_string(),
            disk_free_bytes: free,
            disk_total_bytes: total,
            over_bytes: held.saturating_sub(budget),
            shed: self.0.upkeep.shed.lock().unwrap_or_else(|e| e.into_inner()).clone(),
            sweep: self.0.upkeep.last_sweep.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        }
    }

    /// Write [`Usage`] next to the catalog: at most once per announce
    /// interval, or now when `force`.
    pub(super) async fn write_usage(&self, force: bool) {
        if !self.0.hosts {
            return;
        }
        let Some(dir) = self.hosting_dir() else {
            return;
        };
        {
            let mut at = self.0.upkeep.usage_at.lock().unwrap_or_else(|e| e.into_inner());
            if !force && at.is_some_and(|t| t.elapsed() < self.0.timing.announce_every) {
                return;
            }
            *at = Some(Instant::now());
        }
        let usage = self.usage().await;
        let Ok(bytes) = serde_json::to_vec_pretty(&usage) else {
            return;
        };
        let tmp = dir.join(format!("{USAGE_FILE}.tmp"));
        if std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(tmp, dir.join(USAGE_FILE));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const M: usize = 1024 * 1024;

    async fn node(tmp: &Path, name: &str, opts: Options) -> (Hosting, ChunkStore) {
        unsafe { std::env::set_var("C0MPUTE_DISABLE_MDNS", "1") };
        let store = ChunkStore::open(tmp.join(format!("store-{name}"))).await.unwrap().with_min_free_bytes(0);
        let net = Arc::new(
            Libp2pNetwork::spawn(
                c0mpute_net::NetworkConfig::for_dir(tmp.join(format!("id-{name}")))
                    .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
            )
            .await
            .unwrap(),
        );
        (Hosting::start(net, store.clone(), opts).await.unwrap(), store)
    }

    fn sweeping(tmp: &Path, grace: Duration) -> Options {
        Options {
            hosts: true,
            disk_override: Some((1 << 40, 2 << 40)),
            catalog_path: Some(tmp.join("hosting").join("catalog.json")),
            sweep: Some(Sweep { every: Duration::from_secs(3600), grace, settle: Duration::ZERO }),
            ..Default::default()
        }
    }

    fn build(tmp: &Path, name: &str, files: &[(&str, Vec<u8>)]) -> (site::BuiltSite, SiteRecord) {
        let d = tmp.join(format!("src-{name}"));
        std::fs::create_dir_all(&d).unwrap();
        for (path, bytes) in files {
            std::fs::write(d.join(path), bytes).unwrap();
        }
        let built = site::build_from_dir(&d, name).unwrap();
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let rec = SiteRecord::sign(&kp, name, &built.manifest_hash(), 1, built.manifest.total_bytes(), vec![]).unwrap();
        (built, rec)
    }

    fn chunks(built: &site::BuiltSite, path: &str) -> Vec<Hash> {
        built.manifest.files[path].chunks.iter().map(|c| Hash::from_hex(c).unwrap()).collect()
    }

    /// Put a site's chunks and manifest on disk the way a copy that never
    /// finished leaves them: nothing in the catalog.
    async fn leave_on_disk(h: &Hosting, store: &ChunkStore, built: &site::BuiltSite, rec: &SiteRecord) {
        for c in &built.chunks {
            store.put(c).await.unwrap();
        }
        store.put(&built.stored().root).await.unwrap();
        assert!(h.0.map.write().await.apply_record(rec.clone()));
    }

    /// `n` other nodes announce that they hold `rec`.
    async fn others_announce(h: &Hosting, rec: &SiteRecord, n: usize) {
        let mut map = h.0.map.write().await;
        for i in 0..n {
            // One peer per site: an announcement lists everything a peer
            // holds, so reusing a name would take back an earlier site.
            let peer = format!("other-{}-{i}", rec.site_id);
            let sites: HashMap<String, (String, u64)> = [(rec.site_id.clone(), (rec.manifest.clone(), rec.seq))].into();
            map.apply_holding(&peer, sites, Instant::now());
        }
    }

    fn bytes(seed: u8, len: usize) -> Vec<u8> {
        (0..len).map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed)).collect()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_sweep_deletes_chunks_of_a_site_not_held_once_the_network_has_its_copies() {
        let tmp = tempfile::tempdir().unwrap();
        let (h, store) = node(tmp.path(), "a", sweeping(tmp.path(), Duration::ZERO)).await;
        let (orphan, orphan_rec) = build(tmp.path(), "orphan", &[("a.bin", bytes(1, M + 99)), ("b.txt", b"only the orphan".to_vec())]);
        let (kept, kept_rec) = build(tmp.path(), "kept", &[("k.bin", bytes(2, M + 5))]);
        leave_on_disk(&h, &store, &orphan, &orphan_rec).await;
        h.publish_site(&kept, kept_rec.clone()).await.unwrap();
        // A chunk nothing here can attribute to a site: not the sweep's to touch.
        let stranger = store.put(b"a job result, an app snapshot, somebody's shard").await.unwrap();

        // The network holds only two other copies: the chunks on this disk
        // may still be wanted, so they stay.
        others_announce(&h, &orphan_rec, 2).await;
        let r = h.sweep_once().await;
        assert_eq!((r.chunks, r.kept_short), (0, 1), "{r:?}");
        for c in chunks(&orphan, "a.bin") {
            assert!(store.has(&c).await);
        }

        // Three others hold it: this node's leftovers are garbage.
        others_announce(&h, &orphan_rec, 3).await;
        let r = h.sweep_once().await;
        assert!(r.stopped.is_none(), "{r:?}");
        assert_eq!(r.sites, 1);
        // Two chunks of a.bin, one of b.txt, and the manifest.
        assert_eq!(r.chunks, 4, "{r:?}");
        assert!(r.bytes > M as u64);
        for c in chunks(&orphan, "a.bin").into_iter().chain(chunks(&orphan, "b.txt")) {
            assert!(!store.has(&c).await, "an orphan chunk was left");
        }
        assert!(!store.has(&Hash::from_hex(&orphan_rec.manifest).unwrap()).await, "the orphan's manifest was left");
        for c in chunks(&kept, "k.bin") {
            assert!(store.has(&c).await, "a chunk of a held site was deleted");
        }
        assert!(store.has(&Hash::from_hex(&kept_rec.manifest).unwrap()).await);
        assert!(store.has(&stranger).await, "a chunk no site names was deleted");
        // The usage file says what the sweep did.
        let usage = Usage::read(&tmp.path().join("hosting")).unwrap();
        assert_eq!(usage.sweep.unwrap().chunks, 4);
        // Nothing left to find.
        assert_eq!(h.sweep_once().await.chunks, 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_sweep_leaves_what_a_copy_under_way_or_a_held_site_shares() {
        let tmp = tempfile::tempdir().unwrap();
        let (h, store) = node(tmp.path(), "a", sweeping(tmp.path(), Duration::ZERO)).await;
        let shared = bytes(7, M + 4097);
        let (orphan, orphan_rec) = build(tmp.path(), "orphan", &[("shared.bin", shared.clone()), ("own.txt", b"orphan only".to_vec())]);
        let (incoming, incoming_rec) = build(tmp.path(), "incoming", &[("shared.bin", shared.clone()), ("new.txt", b"incoming only".to_vec())]);
        leave_on_disk(&h, &store, &orphan, &orphan_rec).await;
        others_announce(&h, &orphan_rec, 3).await;
        // A copy of another site with the same file is being received: its
        // manifest is here, the shared chunks were skipped as already
        // present, and it is not in the catalog yet.
        store.put(&incoming.stored().root).await.unwrap();
        assert!(h.0.map.write().await.apply_record(incoming_rec.clone()));
        others_announce(&h, &incoming_rec, 3).await;
        let pin = h.pin_inflight(&incoming_rec, None);

        let r = h.sweep_once().await;
        assert!(r.stopped.is_none(), "{r:?}");
        for c in chunks(&orphan, "shared.bin") {
            assert!(store.has(&c).await, "a chunk the copy under way counts on was deleted");
        }
        for c in chunks(&orphan, "own.txt") {
            assert!(!store.has(&c).await, "the orphan's own chunk was left");
        }
        assert!(store.has(&Hash::from_hex(&incoming_rec.manifest).unwrap()).await, "the manifest of the copy under way was deleted");

        // The copy failed and is not tried again: with no grace, its
        // leftovers go on the next sweep. (With the real grace they stay a
        // day: see the next test.)
        drop(pin);
        h.0.upkeep.attempted.lock().unwrap().clear();
        let r = h.sweep_once().await;
        assert!(r.chunks >= 2, "{r:?}");
        for c in chunks(&orphan, "shared.bin") {
            assert!(!store.has(&c).await);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_sweep_waits_out_the_grace() {
        let tmp = tempfile::tempdir().unwrap();
        let (h, store) = node(tmp.path(), "a", sweeping(tmp.path(), Duration::from_secs(3600))).await;
        let (orphan, orphan_rec) = build(tmp.path(), "orphan", &[("a.bin", bytes(3, M + 1))]);
        leave_on_disk(&h, &store, &orphan, &orphan_rec).await;
        others_announce(&h, &orphan_rec, 3).await;
        // Written a moment ago: left, and counted.
        let r = h.sweep_once().await;
        assert_eq!(r.chunks, 0, "{r:?}");
        assert_eq!(r.kept_recent, 2);
        assert!(store.has(&Hash::from_hex(&orphan_rec.manifest).unwrap()).await, "the manifest goes only with the last chunk");
        // A copy of the site was tried within the grace: not looked at.
        h.0.upkeep.note_attempt(&orphan_rec.site_id);
        let r = h.sweep_once().await;
        assert_eq!((r.chunks, r.kept_recent), (0, 0), "{r:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_sweep_never_deletes_a_chunk_a_stored_object_names() {
        let tmp = tempfile::tempdir().unwrap();
        let (h, store) = node(tmp.path(), "a", sweeping(tmp.path(), Duration::ZERO)).await;
        // An object in the storage role's keeping: its shards are chunks in
        // the same store.
        let objects = c0mpute_store::Storage::new(store.clone());
        let object = bytes(9, 300_000);
        let manifest = objects.put(&object).await.unwrap();
        let shard = manifest.blocks[0].shards[0].hash;
        let shard_bytes = store.get(&shard).await.unwrap();
        // A site with a file that is byte for byte that shard.
        let (orphan, orphan_rec) = build(tmp.path(), "orphan", &[("same.bin", shard_bytes), ("own.txt", b"mine".to_vec())]);
        assert_eq!(chunks(&orphan, "same.bin"), vec![shard]);
        leave_on_disk(&h, &store, &orphan, &orphan_rec).await;
        others_announce(&h, &orphan_rec, 3).await;

        let r = h.sweep_once().await;
        assert!(r.stopped.is_none(), "{r:?}");
        assert!(store.has(&shard).await, "the sweep deleted a shard of a stored object");
        assert_eq!(objects.get(&manifest.object_hash).await.unwrap(), object);
        for c in chunks(&orphan, "own.txt") {
            assert!(!store.has(&c).await);
        }
        // The chunk stays, so the manifest that names it stays too.
        assert!(store.has(&Hash::from_hex(&orphan_rec.manifest).unwrap()).await);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_copy_let_go_before_a_restart_is_collected_after_it() {
        let tmp = tempfile::tempdir().unwrap();
        let mut opts = sweeping(tmp.path(), Duration::ZERO);
        opts.timing.holder_ttl = Duration::from_millis(200);
        let (h, store) = node(tmp.path(), "a", opts).await;
        let (a, rec) = build(tmp.path(), "a", &[("a.bin", bytes(4, M + 7))]);
        h.publish_site(&a, rec.clone()).await.unwrap();
        // Let go, and the process ends before the wait is over: the catalog
        // file remembers.
        {
            let mut cat = h.0.catalog.write().await;
            cat.sites.remove(&rec.site_id);
        }
        h.gone_add(&rec).await;
        h.save_catalog().await;
        h.stop();
        let saved: Catalog = serde_json::from_slice(&std::fs::read(tmp.path().join("hosting/catalog.json")).unwrap()).unwrap();
        assert_eq!(saved.gone.len(), 1);

        let mut opts = sweeping(tmp.path(), Duration::ZERO);
        opts.timing.holder_ttl = Duration::from_millis(200);
        // The same store, as after a restart.
        let net = Arc::new(
            Libp2pNetwork::spawn(
                c0mpute_net::NetworkConfig::for_dir(tmp.path().join("id-b")).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
            )
            .await
            .unwrap(),
        );
        let h2 = Hosting::start(net, store.clone(), opts).await.unwrap();
        assert_eq!(h2.0.catalog.read().await.gone.len(), 1, "the journal came back with the catalog");
        tokio::time::sleep(Duration::from_millis(1200)).await;
        h2.sweep_once().await;
        for c in chunks(&a, "a.bin") {
            assert!(!store.has(&c).await, "a chunk of the copy let go was left");
        }
        assert!(h2.0.catalog.read().await.gone.is_empty());
    }

    /// c0mpute#760: a node that filled its disk under the old automatic
    /// budget has to come back to the reserve, not just stop taking more.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_automatic_budget_gives_back_what_eats_into_the_reserve() {
        const G: u64 = 1 << 30;
        let tmp = tempfile::tempdir().unwrap();
        let mut opts = sweeping(tmp.path(), Duration::ZERO);
        // A 100 GiB disk: the reserve is 20 GiB, and 1 MiB of it is not free.
        opts.disk_override = Some((20 * G - M as u64, 100 * G));
        let (h, _store) = node(tmp.path(), "a", opts).await;
        let (a, rec) = build(tmp.path(), "a", &[("a.bin", bytes(6, 2 * M))]);
        h.publish_site(&a, rec.clone()).await.unwrap();
        h.shed_over_budget().await;
        let u = Usage::read(&tmp.path().join("hosting")).unwrap();
        assert_eq!(u.budget_from, "automatic");
        assert_eq!(u.over_bytes, M as u64, "{u:?}");
        assert_eq!(u.budget_bytes, rec.size - M as u64);
        // Nobody else holds it: the last copy stays, however short the reserve.
        assert_eq!(u.shed.unwrap().too_few_bytes, rec.size);
        assert!(h.0.catalog.read().await.sites.contains_key(&rec.site_id));

        // With the reserve free there is nothing to give back.
        let tmp2 = tempfile::tempdir().unwrap();
        let mut opts = sweeping(tmp2.path(), Duration::ZERO);
        opts.disk_override = Some((20 * G, 100 * G));
        let (h2, _store) = node(tmp2.path(), "b", opts).await;
        h2.publish_site(&a, rec.clone()).await.unwrap();
        let u = h2.usage().await;
        assert_eq!(u.over_bytes, 0, "{u:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_release_request_lowers_the_budget_and_is_reported() {
        let tmp = tempfile::tempdir().unwrap();
        let (h, _store) = node(tmp.path(), "a", sweeping(tmp.path(), Duration::ZERO)).await;
        let (a, rec) = build(tmp.path(), "a", &[("a.bin", bytes(5, 2 * M))]);
        h.publish_site(&a, rec.clone()).await.unwrap();
        let dir = tmp.path().join("hosting");
        let before = h.usage().await;
        assert_eq!((before.over_bytes, before.budget_from.as_str()), (0, "automatic"));
        assert!(before.budget_bytes > before.held_bytes);

        ReleaseRequest { keep_bytes: M as u64, at: 1 }.write(&dir).unwrap();
        h.shed_over_budget().await;
        let u = Usage::read(&dir).unwrap();
        assert_eq!(u.budget_from, "release");
        assert_eq!(u.budget_bytes, M as u64);
        assert_eq!(u.over_bytes, rec.size - M as u64);
        // Nobody else holds the site: it is the last copy, and it stays.
        let shed = u.shed.unwrap();
        assert_eq!((shed.released_bytes, shed.too_few_bytes), (0, rec.size));
        assert!(h.0.catalog.read().await.sites.contains_key(&rec.site_id));
        assert!(h.is_full().await, "a node over its budget takes nothing new");

        assert!(ReleaseRequest::clear(&dir));
        h.shed_over_budget().await;
        let u = h.usage().await;
        assert_eq!((u.over_bytes, u.budget_from.as_str()), (0, "automatic"));
        assert!(u.shed.is_none());
    }
}
