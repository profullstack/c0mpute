//! Gateway side of git hosting ([`crate::git`]): a repo is a hosting site,
//! so reads are plain site reads and a push is a signed site version handed
//! to this node over HTTP instead of from a publisher's own libp2p node.
//!
//! Routes (merged into [`Hosting::router`]):
//! * `GET  /git/v1/repos`                       repos this gateway knows
//! * `GET  /git/v1/repos/{owner}/{repo}`        signed record + manifest
//! * `POST /git/v1/repos/{owner}/{repo}`        push (body: [`crate::git::encode_push`])
//! * `POST /git/v1/repos/{owner}/{repo}/staged...` a push in parts, for repos
//!   over 1 GiB ([`super::git_staged`])
//! * `GET  /git/{owner}/{repo}.git/{*path}`     the repo's files, for git's
//!   dumb HTTP protocol (`git clone https://<gateway>/git/<owner>/<repo>.git`)

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use anyhow::{Context, Result, anyhow, bail};
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path as AxPath, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use c0mpute_proto::Hash;
use tracing::info;

use super::site::{BuiltSite, FILE_CHUNK_BYTES, FileEntry, Manifest, SiteManifest, SiteRecord};
use super::{Hosting, TARGET_REPLICAS};
use crate::git::{self, RepoDoc, RepoState};

static ACCEPT_PUSHES: AtomicBool = AtomicBool::new(true);
/// When set, only this owner key may push here (private mode).
static ONLY_OWNER: std::sync::RwLock<Option<String>> = std::sync::RwLock::new(None);
/// One push at a time per node: the stale-view check and the record swap
/// must not interleave.
pub(super) static PUSH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// `[hosting] git_pushes = false` turns pushes off on this node (reads
/// stay); `only_owner` restricts them to one key (private mode).
pub fn set_push_policy(on: bool, only_owner: Option<String>) {
    ACCEPT_PUSHES.store(on, Ordering::Relaxed);
    if let Ok(mut o) = ONLY_OWNER.write() {
        *o = only_owner;
    }
}

/// Whether this node takes a push from `owner` at all.
pub(super) fn may_push(owner: &str) -> std::result::Result<(), Refused> {
    if !ACCEPT_PUSHES.load(Ordering::Relaxed) || !owner_allowed(owner) {
        return Err(Refused(
            StatusCode::FORBIDDEN,
            "this gateway does not accept pushes".into(),
        ));
    }
    Ok(())
}

fn owner_allowed(owner: &str) -> bool {
    match ONLY_OWNER.read().ok().and_then(|o| o.clone()) {
        Some(only) => only == owner,
        None => true,
    }
}

/// A refused push: HTTP status + reason.
#[derive(Clone, Debug)]
pub struct Refused(pub StatusCode, pub String);

impl Refused {
    pub(super) fn bad(e: impl std::fmt::Display) -> Self {
        Refused(StatusCode::BAD_REQUEST, format!("{e:#}"))
    }
}

/// Holder TTLs a repo's current version must have gone without any source,
/// as this node sees it, before its owner's push may replace it unread
/// ([`Hosting::git_lost`]): twenty minutes with the default timing. Long
/// enough that a node which just started (and has heard no holder yet), or
/// a repo whose only holder is restarting, is never taken for lost. It is
/// also well past the longest time a live holder was seen to drop out of a
/// peer's map on v0.3.236 (12 minutes, see `Hosting::spawn_announcer`).
pub const LOST_AFTER_TTLS: u32 = 6;
/// Lost versions remembered at once (each is a hash and a time).
const MAX_LOST: usize = 10_000;

/// A repo's current version, as a push finds it on this node.
pub(super) enum Current {
    /// Read: its record, manifest and ref map.
    Read(SiteRecord, SiteManifest, RepoDoc),
    /// Known by its record only: no node can serve it any more.
    Lost(SiteRecord),
    /// Emptied by its owner (`c0mpute hosting rm --name git-<repo>`): a
    /// site with no files, so nothing of a repo to keep.
    Emptied(SiteRecord),
}

impl Current {
    /// The version a push replaces without anything of it to keep.
    fn gone(&self) -> Option<&SiteRecord> {
        match self {
            Current::Lost(r) | Current::Emptied(r) => Some(r),
            Current::Read(..) => None,
        }
    }
}

/// Why the current version of a repo could not be read for a push.
enum Unread {
    /// It was read, and the push cannot go over it.
    Refused(Refused),
    /// Its manifest or ref map could not be fetched.
    Unavailable(String),
}

/// What an accepted push produced.
#[derive(Clone, Debug, serde::Serialize)]
pub struct Accepted {
    pub site_id: String,
    pub seq: u64,
    /// Live holders of the new version right now (it spreads from here).
    pub holders: usize,
}

impl Hosting {
    /// A repo's current record + manifest, when this node knows it.
    pub async fn git_state(&self, owner: &str, repo: &str) -> Option<RepoState> {
        let rec = self.record_for(&git::site_id(owner, repo)).await?;
        if rec.owner != owner || rec.name != git::site_name(repo) {
            return None;
        }
        self.git_state_of(rec).await
    }

    /// A repo's state by site id (old `c0mpute://<site id>` URLs): the
    /// record names its owner and repo, and the client checks the id.
    pub async fn git_state_by_site(&self, site_id: &str) -> Option<RepoState> {
        let rec = self.record_for(site_id).await?;
        git::repo_of_site(&rec.name)?;
        self.git_state_of(rec).await
    }

    async fn git_state_of(&self, rec: SiteRecord) -> Option<RepoState> {
        let m = match self.manifest(&rec).await {
            Ok(m) => m,
            Err(_) => {
                // Every push starts by asking for the state: note when a
                // version was first found with no source at all.
                let _ = self.git_lost(&rec).await;
                return None;
            }
        };
        // One chunk (v1) up to 1 GiB, a root and its parts above.
        let (manifest, parts) = match &*m {
            Manifest::Inline(m) => (m.to_bytes(), Vec::new()),
            Manifest::Parted(r) => {
                if r.files > git::MAX_REPO_FILES as u64 {
                    return None;
                }
                let mut parts = Vec::with_capacity(r.parts.len());
                for pr in &r.parts {
                    let part = self.part(&rec.site_id, pr).await.ok()?;
                    parts.push(serde_json::to_string(&*part).ok()?);
                }
                (serde_json::to_vec(r).ok()?, parts)
            }
        };
        let manifest = String::from_utf8(manifest).ok()?;
        let holders = self.holders(&rec.site_id).await;
        Some(RepoState {
            record: rec,
            manifest,
            parts,
            holders,
        })
    }

    /// A repo version's manifest in one piece, its parts fetched when it has
    /// any. `None` for a site no repo can be (too many files).
    pub(super) async fn repo_manifest(&self, rec: &SiteRecord, m: &Manifest) -> Result<Option<SiteManifest>> {
        match m {
            Manifest::Inline(m) => Ok(Some(m.clone())),
            Manifest::Parted(r) => {
                if r.files > git::MAX_REPO_FILES as u64 {
                    return Ok(None);
                }
                let mut files = std::collections::BTreeMap::new();
                for pr in &r.parts {
                    let part = self.part(&rec.site_id, pr).await?;
                    files.extend(part.files.iter().map(|(k, v)| (k.clone(), v.clone())));
                }
                Ok(Some(SiteManifest {
                    v: 1,
                    name: r.name.clone(),
                    files,
                }))
            }
        }
    }

    /// The manifest and ref map of a repo's current version `cur`, for a
    /// push that goes over it. `Ok(None)`: the site is empty (its owner
    /// removed it), which a push starts afresh. Before, such a repo could
    /// never be pushed to again ("a non-git site already has this name").
    async fn git_current(
        &self,
        cur: &SiteRecord,
        repo: &str,
    ) -> std::result::Result<Option<(SiteManifest, RepoDoc)>, Unread> {
        let conflict = |why: String| Unread::Refused(Refused(StatusCode::CONFLICT, why));
        let stored = self
            .manifest(cur)
            .await
            .map_err(|e| Unread::Unavailable(format!("current version unavailable: {e}")))?;
        let m = self
            .repo_manifest(cur, &stored)
            .await
            .map_err(|e| Unread::Unavailable(format!("current version unavailable: {e}")))?;
        let Some(m) = m else {
            return Err(conflict("a non-git site already has this name".into()));
        };
        if m.files.is_empty() {
            return Ok(None);
        }
        let d = match self.read_file(cur, git::DOC_PATH).await {
            Ok(Some((_, b))) => {
                RepoDoc::from_bytes(&b).map_err(|e| conflict(format!("current version: {e}")))?
            }
            // The old bundle layout: the push replaces it (a full
            // pack, checked by the client); refs.json is the ref map.
            Ok(None) if git::is_legacy(&m) => match self.read_file(cur, git::LEGACY_REFS).await {
                Ok(Some((_, b))) => RepoDoc::from_legacy(repo, &b)
                    .map_err(|e| conflict(format!("current version: {e}")))?,
                Ok(None) => return Err(conflict("current version has no refs.json".into())),
                Err(e) => {
                    return Err(Unread::Unavailable(format!(
                        "current ref map unavailable: {e}"
                    )));
                }
            },
            Ok(None) => return Err(conflict("a non-git site already has this name".into())),
            Err(e) => {
                return Err(Unread::Unavailable(format!(
                    "current ref map unavailable: {e}"
                )));
            }
        };
        Ok(Some((m, d)))
    }

    /// Whether `cur`, a repo version this node could not read just now, is
    /// lost: no node holds it, announces any version of the repo, or was
    /// lately heard publishing it, and that has been so without a break for
    /// [`LOST_AFTER_TTLS`] holder TTLs since this node first noticed (a push
    /// or a read that found it so starts the clock; a source seen here or
    /// by any repair pass in between, every 30 s, stops it). `Err` says what
    /// to tell the pusher meanwhile.
    ///
    /// Only then may the owner's push replace the version without reading
    /// it ([`git::check_replace`]). Before this, such a repo could not be
    /// repaired by anyone: every push was refused with "current version
    /// unavailable", for good (c0mpute#1032). The wait is what keeps a
    /// healthy repo safe from a push built on nothing: a version with any
    /// live source is read, and the usual rules apply to it.
    pub(super) async fn git_lost(&self, cur: &SiteRecord) -> std::result::Result<(), String> {
        let sources = self.0.map.read().await.fetch_sources(&cur.site_id);
        let held = self
            .0
            .catalog
            .read()
            .await
            .sites
            .get(&cur.site_id)
            .is_some_and(|r| r.manifest == cur.manifest);
        let mut lost = self.0.git_lost.lock().unwrap_or_else(|e| e.into_inner());
        if held || sources.iter().any(|p| *p != self.0.me) {
            lost.remove(&cur.manifest);
            return Err(String::new());
        }
        if lost.len() >= MAX_LOST && !lost.contains_key(&cur.manifest) {
            lost.clear();
        }
        let since = lost
            .entry(cur.manifest.clone())
            .or_insert_with(|| (cur.site_id.clone(), Instant::now()))
            .1;
        let grace = self.0.timing.holder_ttl * LOST_AFTER_TTLS;
        let waited = since.elapsed();
        if waited >= grace {
            return Ok(());
        }
        Err(format!(
            "; no node holds it. If none comes back, a push from the repo's owner replaces it: push again in {} s",
            (grace - waited).as_secs().max(1)
        ))
    }

    /// For the error text of a repo version nobody serves: how many
    /// replicas refuse it under their operators' content policy, and under
    /// which label (DIP-0036). Empty when none does.
    async fn git_refused_note(&self, site_id: &str) -> String {
        let refused = self.refusals(site_id).await;
        if refused.is_empty() {
            return String::new();
        }
        let n: usize = refused.iter().map(|t| t.count).sum();
        let why: Vec<String> = refused
            .iter()
            .map(|t| format!("{} by {}", t.val, t.labeler))
            .collect();
        format!(
            " ({n} replica{} refused this version under a content policy: {})",
            if n == 1 { "" } else { "s" },
            why.join(", ")
        )
    }

    /// The version of the repo a push of `rec` goes over, as this node finds
    /// it. Read it under [`PUSH_LOCK`] when the push is about to be published.
    pub(super) async fn git_old(&self, rec: &SiteRecord, repo: &str) -> std::result::Result<Option<Current>, Refused> {
        let Some(cur) = self.record_for(&rec.site_id).await else {
            return Ok(None);
        };
        match self.git_current(&cur, repo).await {
            Ok(read) => {
                self.0
                    .git_lost
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&cur.manifest);
                Ok(Some(match read {
                    Some((m, d)) => Current::Read(cur, m, d),
                    None => Current::Emptied(cur),
                }))
            }
            Err(Unread::Refused(r)) => Err(r),
            Err(Unread::Unavailable(why)) => match self.git_lost(&cur).await {
                Ok(()) => Ok(Some(Current::Lost(cur))),
                Err(wait) => {
                    let refused = self.git_refused_note(&cur.site_id).await;
                    Err(Refused(
                        StatusCode::BAD_GATEWAY,
                        format!("{why}{refused}{wait}"),
                    ))
                }
            },
        }
    }

    /// The ref-update rules for a push over `old`.
    pub(super) fn git_rules(
        old: Option<&Current>,
        rec: &SiteRecord,
        manifest: &SiteManifest,
        doc: &RepoDoc,
    ) -> std::result::Result<(), Refused> {
        let rules = match old {
            Some(Current::Read(r, m, d)) => git::check_update(Some((r, m, d)), rec, manifest, doc),
            Some(gone) => match gone.gone() {
                Some(r) => git::check_replace(r, rec, manifest, doc),
                None => Ok(()),
            },
            None => git::check_update(None, rec, manifest, doc),
        };
        rules.map_err(|e| Refused(StatusCode::CONFLICT, format!("{e:#}")))
    }

    /// The push is held: let go of what only the version before it used.
    pub(super) async fn git_replaced(&self, old: Option<&Current>, keep: &Manifest, repo: &str) {
        match old {
            Some(Current::Read(old_rec, _, _)) | Some(Current::Emptied(old_rec)) => {
                self.collect_garbage(old_rec, Some(keep)).await;
            }
            // Nothing of it was here to collect.
            Some(Current::Lost(lost)) => {
                self.0
                    .git_lost
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&lost.manifest);
                info!(site = %lost.site_id, repo = %repo, lost_seq = lost.seq, "git: the owner's push replaced a version no node held any more");
            }
            None => {}
        }
    }

    /// Verify and accept a push: owner signature, this node's content
    /// policy, ref-update rules against the version this node knows, size
    /// budgets, every chunk present (sent, already local, or fetched from
    /// the current holders). Then hold it and gossip the record like a
    /// publisher would. A push is acknowledged only once this node holds the
    /// version: stored, in its catalog, and not refused by its own policy.
    pub async fn git_push(
        &self,
        owner: &str,
        repo: &str,
        body: &[u8],
    ) -> std::result::Result<Accepted, Refused> {
        may_push(owner)?;
        let (header, sent) = git::decode_push(body).map_err(Refused::bad)?;
        let rec = header.record;
        // Before anything is sized from it: the record's size is the
        // pusher's word (any key signs one).
        if rec.size > git::MAX_SINGLE_PUSH_BYTES {
            return Err(Refused(
                StatusCode::PAYLOAD_TOO_LARGE,
                format!(
                    "a repo over {} MiB is pushed in parts (update c0mpute)",
                    git::MAX_SINGLE_PUSH_BYTES >> 20
                ),
            ));
        }
        if !rec.verify() {
            return Err(Refused(
                StatusCode::FORBIDDEN,
                "record signature does not verify".into(),
            ));
        }
        if rec.owner != owner || rec.name != git::site_name(repo) {
            return Err(Refused::bad("record is for another repo"));
        }
        if Hash::of(header.manifest.as_bytes()).to_hex() != rec.manifest {
            return Err(Refused::bad("manifest does not match the record"));
        }
        let manifest =
            SiteManifest::from_bytes(header.manifest.as_bytes()).map_err(Refused::bad)?;
        // publish_site re-serializes it; the bytes must round-trip exactly.
        if manifest.to_bytes() != header.manifest.as_bytes()
            || manifest.total_bytes() != rec.size
            || manifest.name != rec.name
        {
            return Err(Refused::bad(
                "manifest is not canonical or does not match its record",
            ));
        }
        let mut sent_by_hash: HashMap<String, Vec<u8>> = HashMap::new();
        for c in sent {
            sent_by_hash.insert(Hash::of(&c).to_hex(), c);
        }
        let wanted: std::collections::HashSet<String> =
            manifest.chunk_hashes().into_iter().collect();
        if let Some(extra) = sent_by_hash.keys().find(|h| !wanted.contains(*h)) {
            return Err(Refused::bad(format!(
                "push carries chunk {extra} the manifest does not use"
            )));
        }
        let doc_bytes = file_bytes(&manifest, git::DOC_PATH, &sent_by_hash, self)
            .await
            .map_err(|e| Refused::bad(format!("ref map: {e}")))?;
        let doc = RepoDoc::from_bytes(&doc_bytes).map_err(Refused::bad)?;
        if doc.repo != repo {
            return Err(Refused::bad("ref map names another repo"));
        }

        // This node's own content policy, before anything is stored: the
        // gateway a push lands on holds the first copy, and a copy it would
        // let go on its next policy check must not be acknowledged first
        // (c0mpute#1032). Only the owner's signed pushes get this far.
        let judged = self
            .policy_admit_pushed(&rec, &Manifest::Inline(manifest.clone()), &sent_by_hash)
            .await
            .map_err(|e| Refused(StatusCode::FORBIDDEN, e.to_string()))?;

        let _guard = PUSH_LOCK.lock().await;
        let old = self.git_old(&rec, repo).await?;
        Self::git_rules(old.as_ref(), &rec, &manifest, &doc)?;

        // Budgets, as a hosting node applies them to any copy it takes: the
        // node's budget (automatic unless `[hosting] max_bytes` is set), the
        // free-disk floor and the per-owner limit.
        // Nothing of a lost version is here to be counted as already held.
        let already = match &old {
            Some(Current::Read(r, _, _)) => r.size,
            _ => 0,
        };
        if let Err(e) = self
            .check_room(&rec, rec.size.saturating_sub(already), 0)
            .await
        {
            return Err(Refused(
                StatusCode::INSUFFICIENT_STORAGE,
                format!("{e:#}"),
            ));
        }

        // Every chunk: sent, already here, or fetched from the current holders.
        let holders = self.0.map.read().await.fetch_sources(&rec.site_id);
        let mut chunks = Vec::new();
        for h in &wanted {
            if let Some(c) = sent_by_hash.remove(h) {
                chunks.push(c);
                continue;
            }
            let hash = Hash::from_hex(h).map_err(|_| Refused::bad("bad chunk hash"))?;
            if self.0.store.has(&hash).await {
                continue;
            }
            // A lost version has no holder to fetch from (that is what lost
            // means): the push that replaces it carries every file.
            if matches!(old, Some(Current::Lost(_))) {
                return Err(Refused(
                    StatusCode::BAD_GATEWAY,
                    format!(
                        "chunk {h} is not in the push, and the version it would come from has no holder left: push the whole repo"
                    ),
                ));
            }
            // Holder announcements can lag a version that just landed (or
            // lapse under load); refresh them and retry briefly before refusing.
            let mut tries = 0;
            let bytes = loop {
                let from = if tries == 0 {
                    holders.clone()
                } else {
                    self.0.map.read().await.fetch_sources(&rec.site_id)
                };
                match self.fetch_chunk(&hash, &from).await {
                    Ok(b) => break b,
                    Err(e) if tries >= 4 => {
                        return Err(Refused(
                            StatusCode::BAD_GATEWAY,
                            format!("chunk {h} is neither in the push nor reachable: {e}"),
                        ));
                    }
                    Err(_) => {
                        tries += 1;
                        tokio::time::sleep(std::time::Duration::from_millis(500 * tries)).await;
                    }
                }
            };
            chunks.push(bytes);
        }
        let built = BuiltSite { manifest, chunks };
        self.publish_site(&built, rec.clone())
            .await
            .map_err(|e| Refused(StatusCode::CONFLICT, format!("{e:#}")))?;
        if let Some(digests) = judged {
            self.policy_note_checked(&rec, digests);
        }
        self.git_replaced(old.as_ref(), &Manifest::Inline(built.manifest.clone()), repo).await;
        info!(site = %rec.site_id, repo = %repo, seq = rec.seq, refs = doc.refs.len(), packs = doc.packs.len(), "git: accepted a push");
        let holders = self.holders(&rec.site_id).await.len();
        Ok(Accepted {
            site_id: rec.site_id,
            seq: rec.seq,
            holders,
        })
    }
}

/// A repo file on its way out ([`Hosting::git_file`]).
struct Sending {
    entry: FileEntry,
    /// First byte and length of what `body` carries. `None`: the range asked
    /// for is outside the file.
    span: Option<(u64, u64)>,
    partial: bool,
    body: Body,
}

/// Files up to this size are read before the answer starts, so a missing
/// chunk is a clean 502. A bigger one is streamed, a few chunks at a time.
const READ_FIRST_BYTES: u64 = 8 * 1024 * 1024;

impl Hosting {
    /// A repo file, or the byte `range` of it, never held whole in memory
    /// when it is large: a pack may be gigabytes. `Ok(None)`: no such file.
    async fn git_file(&self, rec: &SiteRecord, path: &str, range: Option<&str>) -> Result<Option<Sending>> {
        let manifest = self.manifest(rec).await?;
        let Some(entry) = self.lookup(rec, &manifest, path).await? else {
            return Ok(None);
        };
        let whole = (0, entry.size.saturating_sub(1));
        let (partial, start, end) = match range.filter(|_| entry.size > 0).map(|v| super::parse_range(v, entry.size)) {
            None | Some(super::RangeSpec::Ignore) => (false, whole.0, whole.1),
            Some(super::RangeSpec::Bytes(a, b)) => (true, a, b),
            Some(super::RangeSpec::Unsatisfiable) => {
                return Ok(Some(Sending { entry, span: None, partial: false, body: Body::empty() }));
            }
        };
        let len = if entry.size == 0 { 0 } else { end - start + 1 };
        let cb = FILE_CHUNK_BYTES as u64;
        let (first, last) = (start / cb, end / cb);
        let wanted: Vec<(u64, Hash)> = entry
            .chunks
            .iter()
            .enumerate()
            .skip(first as usize)
            .take((last - first + 1) as usize)
            .map(|(i, h)| Hash::from_hex(h).map(|h| (i as u64, h)).context("bad chunk hash"))
            .collect::<Result<_>>()?;
        let sources = std::sync::Arc::new(self.chunk_sources(rec).await);
        let body = if len <= READ_FIRST_BYTES {
            Body::from(self.read_range(rec, &sources, &wanted, start, end).await?)
        } else {
            let (i, h) = *wanted.first().context("file has no chunks")?;
            let bytes = self.fetch_chunk(&h, sources.for_chunk(&h)).await?;
            Body::from_stream(self.stream_range(sources, wanted, (i, bytes), start, end))
        };
        Ok(Some(Sending { entry, span: Some((start, len)), partial, body }))
    }
}

/// Largest ref map ([`git::DOC_PATH`]) a push may carry.
const MAX_PUSHED_DOC_BYTES: u64 = 4 * 1024 * 1024;

/// A file of a pushed manifest, from the pushed chunks or the local store.
async fn file_bytes(
    m: &SiteManifest,
    path: &str,
    sent: &HashMap<String, Vec<u8>>,
    h: &Hosting,
) -> Result<Vec<u8>> {
    let entry = m.files.get(path).with_context(|| format!("no {path}"))?;
    // The ref map is small; its stated size and chunk list are the pusher's
    // word (one chunk may be listed any number of times), so neither sizes
    // an allocation and the file is cut off the moment it runs over.
    if entry.size > MAX_PUSHED_DOC_BYTES {
        bail!("{path} is {} bytes, over the {MAX_PUSHED_DOC_BYTES} allowed", entry.size);
    }
    let mut out = Vec::new();
    for c in &entry.chunks {
        match sent.get(c) {
            Some(b) => out.extend_from_slice(b),
            None => {
                let hash = Hash::from_hex(c).map_err(|_| anyhow!("bad hash"))?;
                out.extend_from_slice(&h.0.store.get(&hash).await.context("chunk not sent")?);
            }
        }
        if out.len() as u64 > entry.size {
            bail!("{path} has the wrong size");
        }
    }
    if out.len() as u64 != entry.size {
        bail!("{path} has the wrong size");
    }
    Ok(out)
}

/// The git routes, merged into the hosting router.
pub fn router() -> Router<Hosting> {
    Router::new()
        .route("/git/v1/repos", get(list_repos))
        .route(
            "/git/v1/repos/{owner}/{repo}",
            get(get_repo).post(post_push).layer(DefaultBodyLimit::max(
                git::MAX_SINGLE_PUSH_BYTES as usize + 64 * 1024 * 1024,
            )),
        )
        .merge(super::git_staged::router())
        .route("/git/v1/sites/{site_id}", get(get_repo_by_site))
        .route("/git/{owner}/{repo}", get(browse_home))
        .route("/git/{owner}/{repo}/{*path}", get(get_file))
}

/// The repo's web page ([`super::git_browse`]); `<repo>.git` redirects there.
async fn browse_home(
    State(h): State<Hosting>,
    AxPath((owner, repo)): AxPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    super::git_browse::home(&h, &owner, &repo, &headers).await
}

async fn get_repo_by_site(State(h): State<Hosting>, AxPath(site_id): AxPath<String>) -> Response {
    let site_id = site_id.to_ascii_lowercase();
    if !git::valid_site_id(&site_id) {
        return (
            StatusCode::BAD_REQUEST,
            "expected /git/v1/sites/<20-hex site id>",
        )
            .into_response();
    }
    match h.git_state_by_site(&site_id).await {
        Some(s) => axum::Json(s).into_response(),
        None => (StatusCode::NOT_FOUND, "no such repo on the network (yet)").into_response(),
    }
}

pub(super) fn parse(owner: &str, repo: &str) -> Option<(String, String)> {
    let owner = owner.to_ascii_lowercase();
    let repo = git::strip_dot_git(repo).to_string();
    (git::valid_owner(&owner) && git::valid_repo(&repo)).then_some((owner, repo))
}

async fn list_repos(State(h): State<Hosting>) -> Response {
    let repos: Vec<serde_json::Value> = h
        .sites()
        .await
        .into_iter()
        .filter_map(|(r, copies)| {
            let repo = git::repo_of_site(&r.name)?.to_string();
            Some(serde_json::json!({
                "owner": r.owner,
                "repo": repo,
                "url": git::url_for(&r.owner, &repo),
                "clone_path": format!("/git/{}/{}.git", r.owner, repo),
                "site_id": r.site_id,
                "seq": r.seq,
                "size": r.size,
                "copies": copies,
            }))
        })
        .collect();
    // DIP-0036: replicas that refuse a repo's current version under their
    // own content policy, per labeler and value (never which peers), as
    // `/hosting/v1/sites` says it. A repo with no copy for that reason was
    // listed as plain "0 copies", with nothing to tell it from an outage.
    let mut repos = repos;
    for v in &mut repos {
        let Some(site) = v["site_id"].as_str().map(String::from) else {
            continue;
        };
        let refused = h.refusals(&site).await;
        if !refused.is_empty() {
            v["refused"] = serde_json::json!(refused.iter().map(|t| t.count).sum::<usize>());
            v["refused_by"] = serde_json::json!(refused);
        }
    }
    axum::Json(serde_json::json!({ "target_copies": TARGET_REPLICAS, "repos": repos }))
        .into_response()
}

async fn get_repo(
    State(h): State<Hosting>,
    AxPath((owner, repo)): AxPath<(String, String)>,
) -> Response {
    let Some((owner, repo)) = parse(&owner, &repo) else {
        return (
            StatusCode::BAD_REQUEST,
            "expected /git/v1/repos/<64-hex owner>/<repo>",
        )
            .into_response();
    };
    match h.git_state(&owner, &repo).await {
        Some(s) => axum::Json(s).into_response(),
        None => (StatusCode::NOT_FOUND, "no such repo on the network (yet)").into_response(),
    }
}

async fn post_push(
    State(h): State<Hosting>,
    AxPath((owner, repo)): AxPath<(String, String)>,
    body: Bytes,
) -> Response {
    let Some((owner, repo)) = parse(&owner, &repo) else {
        return (
            StatusCode::BAD_REQUEST,
            "expected /git/v1/repos/<64-hex owner>/<repo>",
        )
            .into_response();
    };
    match h.git_push(&owner, &repo, &body).await {
        Ok(a) => axum::Json(a).into_response(),
        Err(Refused(code, why)) => (code, why).into_response(),
    }
}

async fn get_file(
    State(h): State<Hosting>,
    AxPath((owner, repo, path)): AxPath<(String, String, String)>,
    headers: HeaderMap,
) -> Response {
    // `<repo>/tree/...` and friends are web pages; `<repo>.git/...` and
    // every other path are git's dumb HTTP files.
    if !repo.ends_with(".git")
        && let Some(resp) = super::git_browse::page(&h, &owner, &repo, &path, &headers).await
    {
        return resp;
    }
    let Some((owner, repo)) = parse(&owner, &repo) else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let Some(rec) = h.record_for(&git::site_id(&owner, &repo)).await else {
        return (StatusCode::NOT_FOUND, "no such repo on the network (yet)").into_response();
    };
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let mut read = h.git_file(&rec, &path, range).await;
    if read.is_err() {
        // Right after a push the record can arrive here before any holder's
        // announcement of the new version; give the announcements a moment.
        for _ in 0..12 {
            if !h.0.map.read().await.sources(&rec.site_id).is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        read = h.git_file(&rec, &path, range).await;
    }
    match read {
        Ok(Some(f)) => {
            let entry = &f.entry;
            let Some((start, len)) = f.span else {
                let mut resp = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                if let Ok(v) = HeaderValue::from_str(&format!("bytes */{}", entry.size)) {
                    resp.headers_mut().insert(header::CONTENT_RANGE, v);
                }
                return resp;
            };
            let mut resp = f.body.into_response();
            if f.partial {
                *resp.status_mut() = StatusCode::PARTIAL_CONTENT;
                if let Ok(v) = HeaderValue::from_str(&format!("bytes {start}-{}/{}", start + len - 1, entry.size)) {
                    resp.headers_mut().insert(header::CONTENT_RANGE, v);
                }
            }
            let hdr = resp.headers_mut();
            hdr.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            hdr.insert(header::CONTENT_LENGTH, HeaderValue::from(len));
            if let Ok(v) = HeaderValue::from_str(&entry.content_type) {
                hdr.insert(header::CONTENT_TYPE, v);
            }
            // Packs are immutable (named by content); refs change on push.
            let cache = if path.starts_with("objects/pack/") {
                "public, max-age=31536000, immutable"
            } else {
                "no-cache"
            };
            hdr.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
            resp
        }
        // Loose objects git probes for over dumb HTTP: never stored.
        Ok(None) => (StatusCode::NOT_FOUND, "not found").into_response(),
        Err(e) => {
            // A read that finds no source at all starts the clock after
            // which the owner's push may replace the version.
            let _ = h.git_lost(&rec).await;
            let refused = h.git_refused_note(&rec.site_id).await;
            (
                StatusCode::BAD_GATEWAY,
                format!("repo is unavailable right now: {e}{refused}"),
            )
                .into_response()
        }
    }
}
