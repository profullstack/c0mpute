//! DIP-0036 step 4: a hosting worker's own content policy.
//!
//! A node with the hosting role and a `[moderation]` table (the one its
//! gateway uses, see [`crate::moderation`]) does not hold a copy of a site
//! that has a file a subscribed labeler labelled with a `refuse` action:
//!
//! * a new copy is checked once its chunks are here and before it is held
//!   ([`Hosting::policy_admit`]): a refused one is never announced and its
//!   chunks are deleted;
//! * copies already held are checked again every `recheck_secs`
//!   ([`Hosting::policy_round`]), since a label can arrive after the copy
//!   was taken: a refused one is let go the way a surplus copy is (announce
//!   first, delete once peers have seen it);
//! * a refusal is lifted the same way, when the labels behind it are
//!   retracted or expire.
//!
//! Workers store blake3 chunks, and labels name a file's SHA-256, so the
//! worker puts each file back together from its local chunks and hashes it.
//! Hashes go to the labelers' `/query` in batches; with a scan token, web
//! files small enough are sent to `/scan` first, as the gateway does.
//!
//! The node says what it refuses on the hosting gossip
//! ([`super::HostingMsg::PolicyRefusal`]), with every holding announcement.
//! To the others a refusing peer is not a holder of that version, not a
//! candidate for it (the next ranked node takes the copy) and so not
//! challenged for it: a refusal is never a failed proof. Site owners see how
//! many replicas refused, and under which labeler and value, never which
//! peers ([`Hosting::refusals`]).
//!
//! Striped sites (over [`super::site::STRIPE_ABOVE`]) are held a group of
//! chunks at a time, so a worker cannot put most files back together. Their
//! publisher states each file's SHA-256 with the hash state after every
//! chunk ([`super::sha_chain`]); every hosting node checks the chunks it
//! holds against that chain ([`Hosting::striped_check`]), and a node with a
//! policy asks its labelers about the stated hashes. A chain that breaks is
//! a manifest that lies about its files: the node that finds it refuses the
//! site ([`MISMATCH_VAL`]) and names the chunk, and a node with a policy
//! that hears the claim checks that one chunk itself and refuses too
//! ([`Hosting::policy_hear`]). A striped manifest from before the stated
//! hashes is judged on the files a node holds whole, as far as it goes.
//!
//! Refusals are kept on disk (`refusals.json` beside the catalog), so a
//! restarted node does not fetch a refused site again to refuse it again.
//!
//! Not covered: sites this node's own key owns or pays for.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result, bail};
use c0mpute_proto::Hash;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tracing::{debug, info, warn};

use super::replicas::RefusalTally;
use super::site::{FileEntry, Manifest, SiteRecord};
use super::{Hosting, HostingMsg, stripe};
use crate::moderation::{self, Gate, Hit};

/// Refusals one node announces (and keeps from any one peer): one gossip
/// message, well under gossipsub's 64 KiB.
pub const MAX_REFUSALS: usize = 128;
/// Refusals a node remembers itself. Past [`MAX_REFUSALS`] the most recent
/// are the ones announced.
const MAX_REFUSED: usize = 10_000;
/// Web files of one site sent to a labeler's `/scan` (the rest, and every
/// other file, are asked about by hash).
const SCANS_PER_SITE: usize = 64;
/// Held sites checked per round.
const CHECKS_PER_ROUND: usize = 16;
/// The "labeler" of a refusal this node makes because a striped site's
/// stated SHA-256 does not match its chunks (no labeler is involved).
pub const MISMATCH_LABELER: &str = "c0mpute:manifest";
/// The value of such a refusal.
pub const MISMATCH_VAL: &str = "sha256-mismatch";
/// Mismatch claims from peers remembered as checked, as (manifest, chunk).
const MAX_CLAIMS: usize = 4096;
/// Mismatch claims checked at once (each fetches one chunk).
const CLAIMS_AT_ONCE: usize = 4;

/// "I will not hold this version of this site: `labeler` labelled a file of
/// it `val`, and my policy refuses that." Gossiped by the refusing node
/// itself (gossip messages are signed by their source).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Refusal {
    pub site_id: String,
    /// Manifest (version) refused. A new version is judged afresh.
    pub manifest: String,
    /// DID of the labeler whose label caused it.
    pub labeler: String,
    /// The label value.
    pub val: String,
    /// For a [`MISMATCH_VAL`] refusal, the chunk (blake3, hex) at which the
    /// publisher's stated SHA-256 chain breaks: anyone can check the claim
    /// by fetching that one chunk. Absent otherwise (and older nodes never
    /// send or read it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk: Option<String>,
}

impl Refusal {
    /// Fields a peer may put in the map.
    pub fn sane(&self) -> bool {
        let printable =
            |s: &str, max: usize| !s.is_empty() && s.len() <= max && s.bytes().all(|b| (0x21..=0x7e).contains(&b));
        self.site_id.len() == 20
            && self.site_id.bytes().all(|b| b.is_ascii_hexdigit())
            && Hash::from_hex(&self.manifest).is_ok()
            && printable(&self.labeler, 128)
            && printable(&self.val, 64)
            && self.chunk.as_deref().is_none_or(|c| Hash::from_hex(c).is_ok())
    }
}

/// Why [`Hosting::replicate`] did not hold a copy: not a failure to retry.
#[derive(Debug)]
pub struct PolicyRefused {
    pub labeler: String,
    pub val: String,
}

impl std::fmt::Display for PolicyRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "refused under this node's content policy: a file is labelled {} by {}",
            self.val, self.labeler
        )
    }
}

impl std::error::Error for PolicyRefused {}

struct Refused {
    refusal: Refusal,
    /// SHA-256 of the files the refusing labels name: what is asked about
    /// again to see whether the refusal still stands.
    flagged: Vec<[u8; 32]>,
    since: Instant,
    checked: Instant,
}

struct Checked {
    manifest: String,
    /// SHA-256 of every file, kept so a re-check does not read the site
    /// again. Empty when the site could not be read.
    digests: Arc<Vec<[u8; 32]>>,
    at: Instant,
}

/// What a striped site's groups held here have shown so far.
struct Striped {
    manifest: String,
    /// Groups whose chunks were checked against the stated hashes.
    groups: BTreeSet<u32>,
    /// SHA-256 to ask the labelers about: the stated ones of files with a
    /// chunk here, and the real ones of files held whole that state none.
    digests: BTreeSet<[u8; 32]>,
    /// When the labelers were last asked about them.
    asked: Option<Instant>,
}

/// What this node refuses, and what it has checked.
#[derive(Default)]
pub(super) struct State {
    refused: HashMap<String, Refused>,
    checked: HashMap<String, Checked>,
    striped: HashMap<String, Striped>,
    /// Mismatch claims from peers already checked (or being checked).
    claims: HashSet<(String, String)>,
    claims_running: usize,
    /// A non-empty refusal list is out on the gossip (so an empty one must
    /// follow once it is lifted).
    announced: bool,
}

/// One refusal as kept on disk.
#[derive(Serialize, Deserialize)]
struct Saved {
    refusal: Refusal,
    /// [`Refused::flagged`], hex.
    #[serde(default)]
    flagged: Vec<String>,
}

impl State {
    /// The refusals saved at `path` before a restart. Without a policy
    /// (`policy` false) only [`MISMATCH_VAL`] ones are kept: nothing would
    /// ask about the labels behind the others, so they would never lift.
    pub(super) fn load(path: Option<&Path>, policy: bool) -> Self {
        let mut st = State::default();
        let Some(path) = path else {
            return st;
        };
        let saved: Vec<Saved> = std::fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let now = Instant::now();
        for s in saved.into_iter().take(MAX_REFUSED) {
            if !s.refusal.sane() || (!policy && s.refusal.val != MISMATCH_VAL) {
                continue;
            }
            let flagged: Vec<[u8; 32]> = s
                .flagged
                .iter()
                .filter_map(|h| hex::decode(h).ok()?.try_into().ok())
                .collect();
            st.refused.insert(
                s.refusal.site_id.clone(),
                Refused {
                    refusal: s.refusal,
                    flagged,
                    since: now,
                    checked: now,
                },
            );
        }
        st
    }

    fn saved(&self) -> Vec<Saved> {
        let mut v: Vec<(&Instant, Saved)> = self
            .refused
            .values()
            .map(|r| {
                (
                    &r.since,
                    Saved {
                        refusal: r.refusal.clone(),
                        flagged: r.flagged.iter().map(hex::encode).collect(),
                    },
                )
            })
            .collect();
        v.sort_by(|a, b| b.0.cmp(a.0));
        v.into_iter().map(|(_, s)| s).collect()
    }
}

/// Where a node keeps its refusals: beside its catalog.
pub(super) fn refusals_path(catalog: &Path) -> PathBuf {
    catalog.with_file_name("refusals.json")
}

/// What one pass over a striped site's new groups found.
struct Scan {
    digests: Vec<[u8; 32]>,
    /// The first chunk that breaks its file's stated chain.
    lie: Option<String>,
}

/// A site's files, hashed.
struct Hashed {
    digests: Vec<[u8; 32]>,
    /// (name for the labeler, bytes) of the files to send to `/scan`.
    scans: Vec<(&'static str, Vec<u8>)>,
    /// Every file's path with its SHA-256, to name the file a label is about.
    paths: Vec<(String, [u8; 32])>,
}

/// Why a gateway did not take a pushed version ([`Hosting::policy_admit_pushed`]):
/// the label its operator's policy refuses, and the files it names.
#[derive(Debug)]
pub struct PushRefused {
    pub hit: Hit,
    /// Paths of the labelled files, in manifest order.
    pub paths: Vec<String>,
}

impl std::fmt::Display for PushRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let files = match self.paths.as_slice() {
            [] => "a file".to_string(),
            [one] => one.clone(),
            [first, rest @ ..] => format!("{first} (and {} more)", rest.len()),
        };
        write!(
            f,
            "refused under this gateway's content policy (DIP-0036): {files} is labelled {} by {}",
            self.hit.val, self.hit.labeler
        )?;
        if let Some(e) = &self.hit.evidence {
            write!(f, " ({e})")?;
        }
        if !self.hit.appeal.is_empty() {
            write!(f, "; appeal: {}", self.hit.appeal)?;
        }
        write!(f, ". Nothing was stored; another gateway may take it")
    }
}

/// The label this node refuses a site for, and the files it names.
async fn verdict(gate: &Arc<Gate>, digests: &[[u8; 32]], scans: &[(&'static str, Vec<u8>)]) -> Option<(Hit, Vec<[u8; 32]>)> {
    // Scanned files land in the gate's cache by SHA-256; the hash pass
    // below reads them from there.
    for (name, bytes) in scans {
        let _ = gate.decide_patiently(name, bytes).await;
    }
    let decisions = gate.decide_hashes(digests).await;
    let mut first: Option<Hit> = None;
    let mut flagged = Vec::new();
    for (d, decision) in digests.iter().zip(&decisions) {
        if let Some(hit) = moderation::refusing(decision) {
            flagged.push(*d);
            first.get_or_insert_with(|| hit.clone());
        }
    }
    first.map(|h| (h, flagged))
}

impl Hosting {
    /// This node's policy for the copies it holds, if it has one: only a
    /// node that holds copies for the network has copies to refuse, and the
    /// operator can keep `[moderation]` to the gateway (`refuse_replicas`).
    fn policy(&self) -> Option<Arc<Gate>> {
        if !self.0.hosts {
            return None;
        }
        self.0.moderation.clone().filter(|g| g.refuses_replicas())
    }

    /// The policy that applies to a copy of `rec` on this node, if any.
    fn policy_gate(&self, rec: &SiteRecord) -> Option<Arc<Gate>> {
        if self.policy_exempt(rec) {
            return None;
        }
        self.policy()
    }

    /// Sites this node's own key owns or pays for: an operator's policy is
    /// about what it holds for others.
    fn policy_exempt(&self, rec: &SiteRecord) -> bool {
        let mine = |k: &str| rec.owner == k || rec.payer_key() == k;
        self.0.challenger_hex.as_deref().is_some_and(mine) || self.0.extra_challengers.iter().any(|(_, k)| mine(k))
    }

    /// The operator's `[moderation]` gate this node was started with (the
    /// gateway layers the same one over what it serves).
    pub fn moderation(&self) -> Option<Arc<Gate>> {
        self.0.moderation.clone()
    }

    /// Whether this node refuses this version of the site right now.
    pub(super) fn policy_refuses(&self, rec: &SiteRecord) -> bool {
        self.0
            .policy
            .lock()
            .expect("policy")
            .refused
            .get(&rec.site_id)
            .is_some_and(|r| r.refusal.manifest == rec.manifest)
    }

    /// How many replicas refused the current version of `site_id` under
    /// their operators' policy, per labeler and label value, as far as this
    /// node has heard. Which peers refused is not given out.
    pub async fn refusals(&self, site_id: &str) -> Vec<RefusalTally> {
        self.0.map.read().await.refusal_tally(site_id)
    }

    /// Every file of a site as (path, entry).
    async fn policy_files(&self, rec: &SiteRecord, m: &Manifest) -> Result<Vec<(String, FileEntry)>> {
        match m {
            Manifest::Inline(m) => Ok(m.files.iter().map(|(p, f)| (p.clone(), f.clone())).collect()),
            Manifest::Parted(r) => {
                let mut out = Vec::new();
                for pr in &r.parts {
                    let part = self.part(&rec.site_id, pr).await?;
                    out.extend(part.files.iter().map(|(p, f)| (p.clone(), f.clone())));
                }
                Ok(out)
            }
        }
    }

    /// SHA-256 of every file of a site, from the chunks in the local store
    /// (and, for a version being pushed, the chunks `pushed` with it, by
    /// blake3 hex).
    async fn policy_hash(
        &self,
        gate: &Gate,
        rec: &SiteRecord,
        m: &Manifest,
        pushed: Option<&HashMap<String, Vec<u8>>>,
    ) -> Result<Hashed> {
        let files = self.policy_files(rec, m).await?;
        let (scans, max) = (gate.scans(), gate.max_scan_bytes());
        let mut out = Hashed {
            digests: Vec::with_capacity(files.len()),
            scans: Vec::new(),
            paths: Vec::with_capacity(files.len()),
        };
        for (path, f) in files {
            if f.chunks.is_empty() {
                continue;
            }
            let name = moderation::judged_name(&f.content_type)
                .filter(|_| scans && out.scans.len() < SCANS_PER_SITE && f.size <= max as u64);
            let mut keep = name.map(|_| Vec::new());
            let mut hasher = Sha256::new();
            for c in &f.chunks {
                let stored: Vec<u8>;
                let bytes: &[u8] = match pushed.and_then(|p| p.get(c)) {
                    Some(b) => b.as_slice(),
                    None => {
                        let hash = Hash::from_hex(c).with_context(|| format!("chunk hash of {path}"))?;
                        stored = self
                            .0
                            .store
                            .get(&hash)
                            .await
                            .with_context(|| format!("chunk of {path}"))?;
                        stored.as_slice()
                    }
                };
                hasher.update(bytes);
                if let Some(k) = &mut keep {
                    k.extend_from_slice(bytes);
                }
                // The size is the publisher's word.
                if keep.as_ref().is_some_and(|k| k.len() > max) {
                    keep = None;
                }
            }
            let digest: [u8; 32] = hasher.finalize().into();
            out.digests.push(digest);
            out.paths.push((path, digest));
            if let (Some(name), Some(bytes)) = (name, keep) {
                out.scans.push((name, bytes));
            }
        }
        out.digests.sort();
        out.digests.dedup();
        Ok(out)
    }

    /// The check a new copy passes before it is held: every chunk of `rec`
    /// is in the store. A refused copy is recorded, announced and deleted,
    /// and the error is a [`PolicyRefused`]. Fails open: a site that cannot
    /// be read back, or labelers that do not answer, do not stop the copy
    /// (the periodic check asks again).
    pub(super) async fn policy_admit(&self, rec: &SiteRecord, manifest: &Manifest) -> Result<()> {
        let Some(gate) = self.policy_gate(rec) else {
            return Ok(());
        };
        let hashed = match self.policy_hash(&gate, rec, manifest, None).await {
            Ok(h) => h,
            Err(e) => {
                debug!(site = %rec.site_id, err = %e, "hosting: policy check could not read the site; holding it unchecked");
                return Ok(());
            }
        };
        match verdict(&gate, &hashed.digests, &hashed.scans).await {
            Some((hit, flagged)) => {
                self.policy_refuse(rec, &hit.labeler, &hit.val, flagged, None).await;
                Err(PolicyRefused {
                    labeler: hit.labeler,
                    val: hit.val,
                }
                .into())
            }
            None => {
                self.policy_note_checked(rec, Arc::new(hashed.digests));
                Ok(())
            }
        }
    }

    /// The check a version handed to this node over HTTP (a git push) passes
    /// before the node takes it: the same policy a copy fetched from a peer
    /// passes in [`Self::policy_admit`], asked before anything is stored or
    /// acknowledged. `pushed` are the chunks that came with the push; the
    /// rest are read from the store.
    ///
    /// Without this a gateway acknowledged a push, held the first and only
    /// copy, and let it go seconds later on its own periodic check: the
    /// pusher had been told "accepted", the repo had no holder, and nothing
    /// said why (c0mpute#1032).
    ///
    /// Nothing is recorded or announced for a refusal: the version never
    /// became this node's record, so there is no copy of it to speak of.
    /// Fails open like every policy check: a file that cannot be read here,
    /// or labelers that do not answer, do not stop the push (the periodic
    /// check judges the copy again).
    ///
    /// `Ok` carries the files' SHA-256 when the version was judged, for
    /// [`Self::policy_note_checked`] once the push is held.
    pub(super) async fn policy_admit_pushed(
        &self,
        rec: &SiteRecord,
        manifest: &Manifest,
        pushed: &HashMap<String, Vec<u8>>,
    ) -> std::result::Result<Option<Arc<Vec<[u8; 32]>>>, PushRefused> {
        let Some(gate) = self.policy_gate(rec) else {
            return Ok(None);
        };
        let hashed = match self.policy_hash(&gate, rec, manifest, Some(pushed)).await {
            Ok(h) => h,
            Err(e) => {
                debug!(site = %rec.site_id, err = %e, "hosting: policy check could not read a pushed version; taking it unchecked");
                return Ok(None);
            }
        };
        match verdict(&gate, &hashed.digests, &hashed.scans).await {
            Some((hit, flagged)) => {
                let paths: Vec<String> = hashed
                    .paths
                    .iter()
                    .filter(|(_, d)| flagged.contains(d))
                    .map(|(p, _)| p.clone())
                    .collect();
                info!(
                    site = %rec.site_id,
                    name = %rec.name,
                    labeler = %hit.labeler,
                    label = %hit.val,
                    files = ?paths,
                    "hosting: refusing a pushed version under this node's content policy (DIP-0036)"
                );
                Err(PushRefused { hit, paths })
            }
            None => Ok(Some(Arc::new(hashed.digests))),
        }
    }

    /// `rec` was judged just now and nothing in it is refused: the periodic
    /// check need not read it again before its next re-check.
    pub(super) fn policy_note_checked(&self, rec: &SiteRecord, digests: Arc<Vec<[u8; 32]>>) {
        self.0.policy.lock().expect("policy").checked.insert(
            rec.site_id.clone(),
            Checked {
                manifest: rec.manifest.clone(),
                digests,
                at: Instant::now(),
            },
        );
    }

    /// Stop holding (or never start holding) `rec`: remember why, tell the
    /// network, delete the chunks. A copy that was held and announced keeps
    /// its chunks for one holder TTL, as a released surplus copy does, so a
    /// challenger that still lists this node is answered meanwhile.
    async fn policy_refuse(&self, rec: &SiteRecord, labeler: &str, val: &str, flagged: Vec<[u8; 32]>, chunk: Option<String>) {
        // A refused copy is no longer under way: its fetch's pin must not
        // keep the very chunks this deletes. Other copies under way still
        // pin the chunks they share with it.
        self.0
            .inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, (r, _)| r.site_id != rec.site_id);
        let held = {
            let mut cat = self.0.catalog.write().await;
            cat.stripes.remove(&rec.site_id);
            cat.shared.remove(&rec.site_id);
            cat.sites.remove(&rec.site_id)
        };
        {
            let mut st = self.0.policy.lock().expect("policy");
            st.checked.remove(&rec.site_id);
            st.striped.remove(&rec.site_id);
            if st.refused.len() >= MAX_REFUSED && !st.refused.contains_key(&rec.site_id) {
                let oldest = st.refused.iter().min_by_key(|(_, r)| r.since).map(|(k, _)| k.clone());
                if let Some(k) = oldest {
                    st.refused.remove(&k);
                }
            }
            let now = Instant::now();
            st.refused.insert(
                rec.site_id.clone(),
                Refused {
                    refusal: Refusal {
                        site_id: rec.site_id.clone(),
                        manifest: rec.manifest.clone(),
                        labeler: labeler.to_string(),
                        val: val.to_string(),
                        chunk,
                    },
                    flagged,
                    since: now,
                    checked: now,
                },
            );
        }
        info!(
            site = %rec.site_id,
            name = %rec.name,
            %labeler,
            label = %val,
            held = held.is_some(),
            "hosting: refusing a copy under this node's content policy (DIP-0036)"
        );
        self.save_refusals();
        if held.is_some() {
            self.save_catalog().await;
        }
        self.announce_holding().await;
        self.announce_refusals().await;
        match held {
            Some(old) => {
                let h = self.clone();
                let rec = rec.clone();
                let grace = self.0.timing.holder_ttl;
                tokio::spawn(async move {
                    tokio::time::sleep(grace).await;
                    // Taken back in the meantime (the refusal was lifted).
                    if h.0.catalog.read().await.sites.contains_key(&rec.site_id) {
                        return;
                    }
                    h.collect_garbage(&old, None).await;
                    if old.manifest != rec.manifest {
                        h.collect_garbage(&rec, None).await;
                    }
                });
            }
            None => {
                self.collect_garbage(rec, None).await;
            }
        }
    }

    /// Keep the refusals on disk (beside the catalog), so a restart does not
    /// fetch a refused site again only to refuse it again.
    fn save_refusals(&self) {
        let Some(path) = self.0.catalog_path.as_deref().map(refusals_path) else {
            return;
        };
        let saved = self.0.policy.lock().expect("policy").saved();
        let Ok(bytes) = serde_json::to_vec(&saved) else {
            return;
        };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = path.with_extension("tmp");
        if std::fs::write(&tmp, &bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }

    /// Gossip what this node refuses (and count it in its own map). Sent
    /// with every holding announcement while there is something to say, and
    /// once more, empty, when there no longer is.
    pub(super) async fn announce_refusals(&self) {
        let list: Vec<Refusal> = {
            let mut st = self.0.policy.lock().expect("policy");
            if st.refused.is_empty() && !st.announced {
                return;
            }
            let mut v: Vec<(Instant, Refusal)> = st.refused.values().map(|r| (r.since, r.refusal.clone())).collect();
            v.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.site_id.cmp(&b.1.site_id)));
            v.truncate(MAX_REFUSALS);
            st.announced = !v.is_empty();
            v.into_iter().map(|(_, r)| r).collect()
        };
        self.0
            .map
            .write()
            .await
            .apply_refusals(&self.0.me, list.clone(), Instant::now());
        self.publish(&HostingMsg::PolicyRefusal { refusals: list }).await;
    }

    pub(super) fn spawn_policy(&self) {
        // Every hosting node checks the stated hashes of the striped sites
        // it holds; only one with a policy asks labelers.
        if !self.0.hosts {
            return;
        }
        if self.policy().is_some() {
            info!("hosting: this node refuses copies of sites its [moderation] labelers flag (DIP-0036)");
        }
        let h = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(super::jitter(h.0.timing.repair_every)).await;
                if h.is_stopped() {
                    return;
                }
                h.policy_round().await;
            }
        });
    }

    /// One pass: lift refusals whose labels are gone, check the groups of
    /// striped sites that are new here, then check held whole sites that
    /// are due (never checked, or last checked `recheck_secs` ago).
    pub async fn policy_round(&self) {
        if !self.0.hosts {
            return;
        }
        let gate = self.policy();
        if let Some(gate) = &gate {
            self.policy_lift(gate).await;
        }
        let striped: Vec<SiteRecord> = {
            let cat = self.0.catalog.read().await;
            cat.sites
                .values()
                .filter(|r| cat.stripes.contains_key(&r.site_id))
                .cloned()
                .collect()
        };
        {
            let ids: HashSet<&String> = striped.iter().map(|r| &r.site_id).collect();
            self.0
                .policy
                .lock()
                .expect("policy")
                .striped
                .retain(|s, _| ids.contains(s));
        }
        // A site still being copied is checked once the copy is done
        // ([`Self::policy_after_groups`]).
        let busy: HashSet<String> = self.0.replicating.read().await.clone();
        let mut checks = 0;
        for rec in striped {
            if checks >= CHECKS_PER_ROUND || self.is_stopped() {
                break;
            }
            if busy.contains(&rec.site_id) {
                continue;
            }
            if self.striped_check(&rec, gate.as_ref()).await {
                checks += 1;
            }
        }
        if let Some(gate) = gate {
            self.policy_whole_round(&gate).await;
        }
    }

    /// Lift the refusals whose labels are gone. A [`MISMATCH_VAL`] refusal
    /// is never lifted: a version's chunks and stated hashes do not change.
    async fn policy_lift(&self, gate: &Arc<Gate>) {
        let every = gate.recheck();
        let due: Vec<(String, Vec<[u8; 32]>)> = {
            let st = self.0.policy.lock().expect("policy");
            st.refused
                .iter()
                .filter(|(_, r)| r.refusal.val != MISMATCH_VAL && r.checked.elapsed() >= every)
                .map(|(s, r)| (s.clone(), r.flagged.clone()))
                .collect()
        };
        let mut lifted = false;
        for (site, flagged) in due {
            let still = gate
                .decide_hashes(&flagged)
                .await
                .iter()
                .any(|d| moderation::refusing(d).is_some());
            let mut st = self.0.policy.lock().expect("policy");
            if still {
                if let Some(r) = st.refused.get_mut(&site) {
                    r.checked = Instant::now();
                }
            } else if st.refused.remove(&site).is_some() {
                lifted = true;
                info!(%site, "hosting: content-policy refusal lifted (its labels are gone)");
            }
        }
        if lifted {
            self.save_refusals();
            self.announce_refusals().await;
        }
    }

    /// Check held whole copies that are due.
    async fn policy_whole_round(&self, gate: &Arc<Gate>) {
        let every = gate.recheck();
        let held: Vec<SiteRecord> = {
            let cat = self.0.catalog.read().await;
            cat.sites
                .values()
                .filter(|r| !cat.stripes.contains_key(&r.site_id))
                .cloned()
                .collect()
        };
        {
            let ids: HashSet<&String> = held.iter().map(|r| &r.site_id).collect();
            self.0
                .policy
                .lock()
                .expect("policy")
                .checked
                .retain(|s, _| ids.contains(s));
        }
        let mut checks = 0;
        for rec in held {
            if checks >= CHECKS_PER_ROUND || self.is_stopped() {
                break;
            }
            let Some(gate) = self.policy_gate(&rec) else {
                continue;
            };
            let known = self
                .0
                .policy
                .lock()
                .expect("policy")
                .checked
                .get(&rec.site_id)
                .filter(|c| c.manifest == rec.manifest)
                .map(|c| (c.digests.clone(), c.at));
            let (digests, scans) = match known {
                Some((_, at)) if at.elapsed() < every => continue,
                Some((digests, _)) => (digests, Vec::new()),
                None => {
                    let hashed = match self.manifest(&rec).await {
                        Ok(m) => self.policy_hash(&gate, &rec, &m, None).await,
                        Err(e) => Err(e),
                    };
                    match hashed {
                        Ok(h) => (Arc::new(h.digests), h.scans),
                        Err(e) => {
                            debug!(site = %rec.site_id, err = %e, "hosting: policy check could not read a held site");
                            // Not again until the next re-check is due.
                            self.policy_note_checked(&rec, Arc::new(Vec::new()));
                            continue;
                        }
                    }
                }
            };
            checks += 1;
            match verdict(&gate, &digests, &scans).await {
                Some((hit, flagged)) => self.policy_refuse(&rec, &hit.labeler, &hit.val, flagged, None).await,
                None => self.policy_note_checked(&rec, digests),
            }
        }
    }

    /// Check a striped site's groups right after this node took some.
    pub(super) async fn policy_after_groups(&self, rec: &SiteRecord) {
        if self.0.hosts {
            self.striped_check(rec, self.policy().as_ref()).await;
        }
    }

    /// Check the groups of a striped site held here that are new since the
    /// last check: every chunk in them against the SHA-256 chain its file
    /// states ([`sha_chain`](super::sha_chain)). With a policy, also ask the
    /// labelers about the stated hashes of every file with a chunk here
    /// (again every `recheck_secs`). A broken chain, or a label this policy
    /// refuses, and the site is refused. True when it did any work.
    async fn striped_check(&self, rec: &SiteRecord, gate: Option<&Arc<Gate>>) -> bool {
        if self.policy_exempt(rec) {
            return false;
        }
        let groups = {
            let cat = self.0.catalog.read().await;
            match (cat.sites.get(&rec.site_id), cat.stripes.get(&rec.site_id)) {
                (Some(r), Some(gs)) if r.manifest == rec.manifest => gs.clone(),
                _ => return false,
            }
        };
        let (done, mut digests, asked) = {
            let st = self.0.policy.lock().expect("policy");
            st.striped
                .get(&rec.site_id)
                .filter(|s| s.manifest == rec.manifest && s.groups.is_subset(&groups))
                .map(|s| (s.groups.clone(), s.digests.clone(), s.asked))
                .unwrap_or_default()
        };
        let fresh: BTreeSet<u32> = groups.difference(&done).copied().collect();
        let ask_due = gate.is_some_and(|g| asked.is_none_or(|a| a.elapsed() >= g.recheck()));
        if fresh.is_empty() && !ask_due {
            return false;
        }
        if !fresh.is_empty() {
            match self.striped_scan(rec, &groups, &fresh, gate.is_some()).await {
                Ok(Scan { lie: Some(chunk), .. }) => {
                    warn!(
                        site = %rec.site_id,
                        name = %rec.name,
                        %chunk,
                        "hosting: a striped site's stated SHA-256 does not match its chunks; refusing it (DIP-0036)"
                    );
                    self.policy_refuse(rec, MISMATCH_LABELER, MISMATCH_VAL, Vec::new(), Some(chunk))
                        .await;
                    return true;
                }
                Ok(scan) => digests.extend(scan.digests),
                // Fails open, as a whole copy does: these groups are not
                // read again, the labelers are asked about what is known.
                Err(e) => debug!(site = %rec.site_id, err = %e, "hosting: could not check a striped site's groups"),
            }
        }
        let mut hit = None;
        let mut asked_now = asked;
        if let Some(gate) = gate {
            let list: Vec<[u8; 32]> = digests.iter().copied().collect();
            hit = verdict(gate, &list, &[]).await;
            asked_now = Some(Instant::now());
        }
        self.0.policy.lock().expect("policy").striped.insert(
            rec.site_id.clone(),
            Striped {
                manifest: rec.manifest.clone(),
                groups,
                digests,
                asked: asked_now,
            },
        );
        if let Some((hit, flagged)) = hit {
            self.policy_refuse(rec, &hit.labeler, &hit.val, flagged, None).await;
        }
        true
    }

    /// Read the chunks of the `fresh` groups (of the `held` ones) of a
    /// striped site and check each against its file's stated chain. With
    /// `labels` (a policy), also hash the files that state nothing and are
    /// held whole, for the labelers.
    async fn striped_scan(&self, rec: &SiteRecord, held: &BTreeSet<u32>, fresh: &BTreeSet<u32>, labels: bool) -> Result<Scan> {
        let m = self.manifest(rec).await?;
        let files = self.policy_files(rec, &m).await?;
        let n = stripe::group_count(rec.size);
        let mut out = Scan {
            digests: Vec::new(),
            lie: None,
        };
        for (path, f) in files {
            let mut hashes = Vec::with_capacity(f.chunks.len());
            for c in &f.chunks {
                hashes.push(Hash::from_hex(c).with_context(|| format!("chunk hash of {path}"))?);
            }
            let gs: Vec<u32> = hashes.iter().map(|h| stripe::group_of_hash(h, n)).collect();
            if !gs.iter().any(|g| held.contains(g)) {
                continue;
            }
            let new_here = gs.iter().any(|g| fresh.contains(g));
            match f.declared() {
                Some(d) => {
                    if new_here {
                        for (i, h) in hashes.iter().enumerate() {
                            if !fresh.contains(&gs[i]) {
                                continue;
                            }
                            let bytes = self.0.store.get(h).await.with_context(|| format!("chunk of {path}"))?;
                            if !d.check(i, &bytes, f.size) {
                                out.lie = Some(h.to_hex());
                                return Ok(out);
                            }
                        }
                    }
                    out.digests.push(d.sha256);
                }
                // No stated hash (a manifest from before them): only a file
                // whose every chunk is here can be judged.
                None if labels && new_here && gs.iter().all(|g| held.contains(g)) => {
                    let mut hasher = Sha256::new();
                    for h in &hashes {
                        hasher.update(self.0.store.get(h).await.with_context(|| format!("chunk of {path}"))?);
                    }
                    out.digests.push(hasher.finalize().into());
                }
                None => {}
            }
        }
        Ok(out)
    }

    /// Refusals a peer gossiped. A [`MISMATCH_VAL`] one names the chunk at
    /// which a striped site's stated SHA-256 breaks: a node with a policy
    /// that holds groups of that version checks the claim itself (one
    /// chunk) and, if it stands, refuses too. Never taken on the peer's
    /// word.
    pub(super) async fn policy_hear(&self, refusals: &[Refusal]) {
        if self.policy().is_none() {
            return;
        }
        for r in refusals {
            let Some(chunk) = r.chunk.as_deref().and_then(|c| Hash::from_hex(c).ok()) else {
                continue;
            };
            if r.labeler != MISMATCH_LABELER || r.val != MISMATCH_VAL || !r.sane() {
                continue;
            }
            let rec = {
                let cat = self.0.catalog.read().await;
                match cat.sites.get(&r.site_id) {
                    Some(rec) if rec.manifest == r.manifest && cat.stripes.contains_key(&r.site_id) => rec.clone(),
                    _ => continue,
                }
            };
            if self.policy_exempt(&rec) || self.policy_refuses(&rec) {
                continue;
            }
            let key = (rec.manifest.clone(), chunk.to_hex());
            {
                let mut st = self.0.policy.lock().expect("policy");
                if st.claims_running >= CLAIMS_AT_ONCE {
                    // Heard again with the next announcement.
                    return;
                }
                if st.claims.len() >= MAX_CLAIMS {
                    st.claims.clear();
                }
                if !st.claims.insert(key.clone()) {
                    continue;
                }
                st.claims_running += 1;
            }
            let h = self.clone();
            tokio::spawn(async move {
                let found = h.check_claim(&rec, &chunk).await;
                {
                    let mut st = h.0.policy.lock().expect("policy");
                    st.claims_running = st.claims_running.saturating_sub(1);
                    if found.is_err() {
                        // Could not fetch the chunk: try again when the
                        // claim is repeated.
                        st.claims.remove(&key);
                    }
                }
                match found {
                    Ok(true) => {
                        warn!(
                            site = %rec.site_id,
                            name = %rec.name,
                            chunk = %key.1,
                            "hosting: checked a peer's claim that a striped site's stated SHA-256 is false: it is; refusing it (DIP-0036)"
                        );
                        h.policy_refuse(&rec, MISMATCH_LABELER, MISMATCH_VAL, Vec::new(), Some(key.1.clone()))
                            .await;
                    }
                    Ok(false) => debug!(site = %rec.site_id, chunk = %key.1, "hosting: a peer's mismatch claim does not hold"),
                    Err(e) => debug!(site = %rec.site_id, err = %e, "hosting: could not check a peer's mismatch claim"),
                }
            });
        }
    }

    /// Whether `chunk` breaks the stated chain of a file of `rec` that uses
    /// it.
    async fn check_claim(&self, rec: &SiteRecord, chunk: &Hash) -> Result<bool> {
        let hex = chunk.to_hex();
        let m = self.manifest(rec).await?;
        let files = self.policy_files(rec, &m).await?;
        let mut uses = Vec::new();
        for (_, f) in files {
            let at: Vec<usize> = f
                .chunks
                .iter()
                .enumerate()
                .filter(|(_, c)| **c == hex)
                .map(|(i, _)| i)
                .collect();
            if at.is_empty() {
                continue;
            }
            if let Some(d) = f.declared() {
                uses.extend(at.into_iter().map(|i| (d.clone(), i, f.size)));
            }
        }
        if uses.is_empty() {
            return Ok(false);
        }
        let g = stripe::group_of_hash(chunk, stripe::group_count(rec.size));
        let sources = self.0.map.read().await.group_sources(&rec.site_id, g);
        let bytes = self.fetch_chunk(chunk, &sources).await?;
        if Hash::of(&bytes) != *chunk {
            bail!("chunk {hex} came back with other bytes");
        }
        Ok(uses.iter().any(|(d, i, size)| !d.check(*i, &bytes, *size)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_sane_refusals_are_kept_and_the_error_is_typed() {
        let good = Refusal {
            site_id: "0123456789abcdef0123".into(),
            manifest: Hash::of(b"m").to_hex(),
            labeler: "did:web:threatcrush.com".into(),
            val: "phishing".into(),
            chunk: None,
        };
        assert!(good.sane());
        let bad = |f: &dyn Fn(&mut Refusal)| {
            let mut r = good.clone();
            f(&mut r);
            r.sane()
        };
        assert!(!bad(&|r| r.site_id = "short".into()));
        assert!(!bad(&|r| r.site_id = "0123456789abcdef012/".into()));
        assert!(!bad(&|r| r.manifest = "nothex".into()));
        assert!(!bad(&|r| r.labeler = String::new()));
        assert!(!bad(&|r| r.labeler = "did web".into()));
        assert!(!bad(&|r| r.val = "x\ny".into()));
        assert!(!bad(&|r| r.val = "v".repeat(65)));
        // A mismatch refusal names a chunk, which must be a hash.
        assert!(!bad(&|r| r.chunk = Some("nothex".into())));
        assert!(bad(&|r| r.chunk = Some(Hash::of(b"c").to_hex())));

        // What `replicate` returns is told apart from a failed copy.
        let e: anyhow::Error = PolicyRefused {
            labeler: good.labeler.clone(),
            val: good.val.clone(),
        }
        .into();
        assert!(e.is::<PolicyRefused>());
        assert!(e.to_string().contains("phishing") && e.to_string().contains("did:web:threatcrush.com"));
        assert!(!anyhow::anyhow!("no holders").is::<PolicyRefused>());
    }

    #[test]
    fn a_refusal_is_one_small_gossip_message_old_nodes_skip() {
        let r = Refusal {
            site_id: "0123456789abcdef0123".into(),
            manifest: Hash::of(b"m").to_hex(),
            labeler: format!("did:web:{}", "l".repeat(120)),
            val: "v".repeat(64),
            chunk: None,
        };
        assert!(r.sane());
        let msg = HostingMsg::PolicyRefusal {
            refusals: vec![r.clone(); MAX_REFUSALS],
        };
        let bytes = serde_json::to_vec(&msg).unwrap();
        assert!(bytes.len() < 64 * 1024, "{} bytes", bytes.len());
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["t"], "policy_refusal");
        match serde_json::from_slice::<HostingMsg>(&bytes).unwrap() {
            HostingMsg::PolicyRefusal { refusals } => {
                assert_eq!(refusals.len(), MAX_REFUSALS);
                assert_eq!(refusals[0], r);
            }
            other => panic!("{other:?}"),
        }
        // A node that predates the variant fails to parse it and moves on
        // (the gossip reader skips what it cannot read), as with any tag it
        // does not know.
        assert!(serde_json::from_slice::<HostingMsg>(br#"{"t":"something_newer","x":1}"#).is_err());
    }

    #[test]
    fn refusals_survive_a_restart_and_mismatches_outlive_the_policy() {
        let dir = tempfile::tempdir().unwrap();
        let path = refusals_path(&dir.path().join("catalog.json"));
        assert_eq!(path.file_name().unwrap(), "refusals.json");
        let refusal = |site: &str, labeler: &str, val: &str, chunk: Option<String>| Refusal {
            site_id: site.into(),
            manifest: Hash::of(site.as_bytes()).to_hex(),
            labeler: labeler.into(),
            val: val.into(),
            chunk,
        };
        let now = Instant::now();
        let mut st = State::default();
        let labelled = refusal("0123456789abcdef0123", "did:web:labeler.test", "phishing", None);
        let lie = refusal(
            "abcdef0123456789abcd",
            MISMATCH_LABELER,
            MISMATCH_VAL,
            Some(Hash::of(b"chunk").to_hex()),
        );
        assert!(labelled.sane() && lie.sane());
        for (r, flagged) in [(labelled.clone(), vec![[7u8; 32]]), (lie.clone(), Vec::new())] {
            st.refused.insert(
                r.site_id.clone(),
                Refused {
                    refusal: r,
                    flagged,
                    since: now,
                    checked: now,
                },
            );
        }
        std::fs::write(&path, serde_json::to_vec(&st.saved()).unwrap()).unwrap();

        // With the policy still on: both come back, with what they flagged.
        let back = State::load(Some(&path), true);
        assert_eq!(back.refused.len(), 2);
        assert_eq!(back.refused[&labelled.site_id].refusal, labelled);
        assert_eq!(back.refused[&labelled.site_id].flagged, vec![[7u8; 32]]);
        assert_eq!(back.refused[&lie.site_id].refusal, lie);
        // Labelers removed: only the mismatch stays (nothing would lift the other).
        let back = State::load(Some(&path), false);
        assert_eq!(back.refused.keys().collect::<Vec<_>>(), vec![&lie.site_id]);
        // Nothing saved, or junk: nothing refused.
        assert!(State::load(None, true).refused.is_empty());
        std::fs::write(&path, b"not json").unwrap();
        assert!(State::load(Some(&path), true).refused.is_empty());
        // A refusal a peer could not send is not loaded either.
        let mut insane = labelled.clone();
        insane.site_id = "short".into();
        std::fs::write(
            &path,
            serde_json::to_vec(&vec![Saved {
                refusal: insane,
                flagged: Vec::new(),
            }])
            .unwrap(),
        )
        .unwrap();
        assert!(State::load(Some(&path), true).refused.is_empty());
    }

    #[test]
    fn a_mismatch_refusal_carries_its_chunk_and_an_old_one_reads_without() {
        let r = Refusal {
            site_id: "0123456789abcdef0123".into(),
            manifest: Hash::of(b"m").to_hex(),
            labeler: MISMATCH_LABELER.into(),
            val: MISMATCH_VAL.into(),
            chunk: Some(Hash::of(b"c").to_hex()),
        };
        assert!(r.sane());
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["chunk"], Hash::of(b"c").to_hex());
        // What 0.3.113 sends: no chunk field.
        let old: Refusal = serde_json::from_str(&format!(
            r#"{{"site_id":"0123456789abcdef0123","manifest":"{}","labeler":"did:web:x","val":"phishing"}}"#,
            Hash::of(b"m").to_hex()
        ))
        .unwrap();
        assert_eq!(old.chunk, None);
        assert!(!serde_json::to_string(&old).unwrap().contains("chunk"));
    }
}
