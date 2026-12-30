//! Git pushes in parts, for repos larger than one request may carry
//! ([`git::MAX_SINGLE_PUSH_BYTES`]). A single `POST` is held whole in memory
//! by the gateway it lands on, which is what kept repos at 1 GiB; here a
//! gateway never holds more than one part ([`git::MAX_STAGED_PART_BYTES`]).
//!
//! 1. `POST .../staged` with a [`git::StagedHeader`]: the signed record, the
//!    whole manifest and the ref map. Everything a push is refused for (key,
//!    size, stale view, budget, disk) is checked now, before a byte of a pack
//!    is taken. The answer names the chunks this node does not have.
//! 2. `POST .../staged/<id>` with chunks ([`git::encode_chunks`]), as often as
//!    needed, in any order. They need no signature of their own: only chunks
//!    the signed manifest lists are taken. Each part is admitted against the
//!    budget, the free-disk floor and the per-owner limit before it is written.
//! 3. `POST .../staged/<id>/commit`: chunks carried over from the version
//!    before are fetched if they are not here, the node's content policy has
//!    its say, the update rules are checked again, and the version is held and
//!    gossiped. That can take minutes, so the answer is 202 until it is done
//!    and the client asks again.
//!
//! A push nobody continues is dropped after [`IDLE_TTLS`] and its chunks are
//! deleted. Opening one costs its sender nothing, so it reserves nothing: only
//! bytes that arrived count against the budget.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as AxPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use c0mpute_net::Network;
use c0mpute_proto::Hash;
use tracing::{info, warn};

use super::git::{Accepted, Current, PUSH_LOCK, Refused, may_push, parse};
use super::site::{FILE_CHUNK_BYTES, Manifest, SiteManifest, SiteRecord, StoredManifest};
use super::{Hosting, HostingMsg, Inflight, fetch, stripe};
use crate::git::{self, RepoDoc, StagedHeader, StagedOpen};

/// Holder TTLs without a request after which a staged push is dropped: ten
/// minutes with the default timing.
const IDLE_TTLS: u32 = 3;
/// Staged pushes one owner key, and all of them together, may have open.
const MAX_PER_OWNER: usize = 4;
const MAX_OPEN: usize = 64;

enum Stage {
    Open,
    Committing,
    Done(Result<Accepted, Refused>),
}

/// One push arriving in parts.
pub(super) struct Staged {
    h: Hosting,
    id: String,
    repo: String,
    rec: SiteRecord,
    manifest: SiteManifest,
    stored: StoredManifest,
    doc: RepoDoc,
    /// Every chunk of the version and its size.
    wanted: HashMap<Hash, usize>,
    /// Chunks written here for this push (its manifest included), which go
    /// again if it is dropped. Chunks that were here before are not in it.
    wrote: Mutex<HashMap<Hash, u64>>,
    stage: Mutex<Stage>,
    last: Mutex<Instant>,
    /// Keeps the chunks from garbage collection and the sweep.
    pin: Mutex<Option<Inflight>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Staged {
    fn bytes(&self) -> u64 {
        lock(&self.wrote).values().sum()
    }

    fn done(&self) -> bool {
        matches!(*lock(&self.stage), Stage::Done(_))
    }

    fn committing(&self) -> bool {
        matches!(*lock(&self.stage), Stage::Committing)
    }

    fn touch(&self) {
        *lock(&self.last) = Instant::now();
    }

    /// Stop counting its bytes as staged (they are in the catalog, or gone).
    fn settle(&self) -> Vec<Hash> {
        let wrote = std::mem::take(&mut *lock(&self.wrote));
        self.h.0.staged.fetch_sub(wrote.values().sum(), Ordering::Relaxed);
        lock(&self.pin).take();
        wrote.into_keys().collect()
    }
}

fn storage(e: impl std::fmt::Display) -> Refused {
    Refused(StatusCode::INSUFFICIENT_STORAGE, format!("{e:#}"))
}

fn gone() -> Refused {
    Refused(
        StatusCode::GONE,
        "no such push here any more: open it again".into(),
    )
}

impl Hosting {
    /// Open a push in parts, or find the one already open for this version.
    pub async fn git_stage(&self, owner: &str, repo: &str, body: &[u8]) -> Result<StagedOpen, Refused> {
        may_push(owner)?;
        let header: StagedHeader = serde_json::from_slice(body).map_err(|e| Refused::bad(format!("push header: {e}")))?;
        let rec = header.record;
        if rec.size > git::MAX_REPO_BYTES {
            return Err(Refused(
                StatusCode::PAYLOAD_TOO_LARGE,
                format!("repos are limited to {} GiB", git::MAX_REPO_BYTES >> 30),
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
        let id = rec.manifest.clone();
        let known = lock(&self.0.git_staged).get(&id).cloned();
        if let Some(s) = known {
            s.touch();
            return Ok(StagedOpen { id, missing: self.staged_missing(&s).await });
        }

        let manifest = git::assemble_manifest(header.manifest.as_bytes(), &header.parts).map_err(Refused::bad)?;
        // What a node stores is what it would write itself, byte for byte.
        let stored = manifest.stored();
        if stored.root != header.manifest.as_bytes()
            || stored.parts.len() != header.parts.len()
            || manifest.total_bytes() != rec.size
            || manifest.name != rec.name
        {
            return Err(Refused::bad(
                "manifest is not canonical or does not match its record",
            ));
        }
        let entry = manifest
            .files
            .get(git::DOC_PATH)
            .ok_or_else(|| Refused::bad(format!("no {}", git::DOC_PATH)))?;
        if !git::matches_entry(entry, header.doc.as_bytes()) {
            return Err(Refused::bad("ref map does not match the manifest"));
        }
        let doc = RepoDoc::from_bytes(header.doc.as_bytes()).map_err(Refused::bad)?;
        if doc.repo != repo {
            return Err(Refused::bad("ref map names another repo"));
        }
        let mut wanted: HashMap<Hash, usize> = HashMap::new();
        for f in manifest.files.values() {
            for (i, c) in f.chunks.iter().enumerate() {
                let hash = Hash::from_hex(c).map_err(|_| Refused::bad("bad chunk hash"))?;
                let at = i as u64 * FILE_CHUNK_BYTES as u64;
                let len = f.size.saturating_sub(at).min(FILE_CHUNK_BYTES as u64) as usize;
                if wanted.insert(hash, len).is_some_and(|other| other != len) {
                    return Err(Refused::bad("manifest gives one chunk two sizes"));
                }
            }
        }

        let old = self.git_old(&rec, repo).await?;
        Self::git_rules(old.as_ref(), &rec, &manifest, &doc)?;
        let already = match &old {
            Some(Current::Read(r, _, _)) => r.size,
            _ => 0,
        };
        self.check_room(&rec, rec.size.saturating_sub(already), 0)
            .await
            .map_err(storage)?;

        let staged = Arc::new(Staged {
            h: self.clone(),
            id: id.clone(),
            repo: repo.to_string(),
            rec: rec.clone(),
            manifest,
            stored,
            doc,
            wanted,
            wrote: Mutex::new(HashMap::new()),
            stage: Mutex::new(Stage::Open),
            last: Mutex::new(Instant::now()),
            pin: Mutex::new(None),
        });
        // A push started over (the ref map carries a time, so it is another
        // version) takes the place of the one it gave up on, and the next push
        // that of the last.
        let before: Vec<Arc<Staged>> = {
            let mut open = lock(&self.0.git_staged);
            if open.contains_key(&id) {
                return Err(Refused(StatusCode::CONFLICT, "this push is being opened already".into()));
            }
            let before: Vec<Arc<Staged>> = open
                .values()
                .filter(|s| s.rec.site_id == rec.site_id && !s.committing())
                .cloned()
                .collect();
            // One that is done is only kept to answer for: it is not under way.
            let under_way = |s: &&Arc<Staged>| s.rec.site_id != rec.site_id && !s.done();
            let all = open.values().filter(under_way).count();
            let of_owner = open.values().filter(under_way).filter(|s| s.rec.owner == rec.owner).count();
            if of_owner >= MAX_PER_OWNER || all >= MAX_OPEN {
                return Err(Refused(
                    StatusCode::TOO_MANY_REQUESTS,
                    "too many pushes are under way here: try again in a few minutes".into(),
                ));
            }
            for s in &before {
                open.remove(&s.id);
            }
            open.insert(id.clone(), staged.clone());
            before
        };
        // The manifest first: garbage collection reads a pinned version's
        // chunk list from it.
        let meta: Vec<&[u8]> = staged
            .stored
            .parts
            .iter()
            .chain([&staged.stored.root])
            .map(Vec::as_slice)
            .collect();
        if let Err(e) = self.staged_put(&staged, &meta).await {
            self.staged_drop(&staged).await;
            return Err(e);
        }
        *lock(&staged.pin) = Some(self.pin_inflight(&rec, None));
        for s in before {
            self.staged_drop(&s).await;
        }
        self.staged_expire(staged.clone());
        info!(site = %rec.site_id, repo = %repo, mib = rec.size >> 20, "git: a push in parts was opened");
        Ok(StagedOpen { id, missing: self.staged_missing(&staged).await })
    }

    /// Take chunks of an open push.
    pub async fn git_stage_part(&self, owner: &str, repo: &str, id: &str, body: &[u8]) -> Result<(), Refused> {
        let staged = self.staged(owner, repo, id)?;
        if !matches!(*lock(&staged.stage), Stage::Open) {
            return Err(Refused(StatusCode::CONFLICT, "this push is being committed".into()));
        }
        let chunks = git::decode_chunks(body).map_err(Refused::bad)?;
        for c in &chunks {
            let hash = Hash::of(c);
            match staged.wanted.get(&hash) {
                Some(len) if *len == c.len() => {}
                Some(_) => return Err(Refused::bad(format!("chunk {} has the wrong size", hash.to_hex()))),
                None => {
                    return Err(Refused::bad(format!(
                        "push carries chunk {} the manifest does not use",
                        hash.to_hex()
                    )));
                }
            }
        }
        self.staged_put(&staged, &chunks).await?;
        staged.touch();
        Ok(())
    }

    /// Make an open push the repo's version. `Ok(None)`: under way, ask again.
    pub async fn git_stage_commit(&self, owner: &str, repo: &str, id: &str) -> Result<Option<Accepted>, Refused> {
        let staged = self.staged(owner, repo, id)?;
        staged.touch();
        let mut stage = lock(&staged.stage);
        match &*stage {
            Stage::Committing => return Ok(None),
            Stage::Done(Ok(a)) => return Ok(Some(a.clone())),
            Stage::Done(Err(e)) => {
                let e = e.clone();
                // What a holder or the disk may give in a moment is worth
                // another try with the chunks already here.
                if matches!(e.0, StatusCode::BAD_GATEWAY | StatusCode::INSUFFICIENT_STORAGE) {
                    *stage = Stage::Open;
                }
                return Err(e);
            }
            Stage::Open => {}
        }
        *stage = Stage::Committing;
        drop(stage);
        let (h, s) = (self.clone(), staged.clone());
        tokio::spawn(async move {
            // In a task of its own, so that a panic is an answer too.
            let (h2, s2) = (h.clone(), s.clone());
            let done = tokio::spawn(async move { h2.staged_commit(&s2).await })
                .await
                .unwrap_or_else(|e| Err(Refused(StatusCode::INTERNAL_SERVER_ERROR, format!("commit failed: {e}"))));
            s.touch();
            if let Err(Refused(code, why)) = &done {
                warn!(site = %s.rec.site_id, repo = %s.repo, %code, %why, "git: a push in parts was not taken");
            }
            *lock(&s.stage) = Stage::Done(done);
        });
        Ok(None)
    }

    fn staged(&self, owner: &str, repo: &str, id: &str) -> Result<Arc<Staged>, Refused> {
        may_push(owner)?;
        lock(&self.0.git_staged)
            .get(id)
            .filter(|s| s.rec.owner == owner && s.repo == repo)
            .cloned()
            .ok_or_else(gone)
    }

    async fn staged_missing(&self, s: &Staged) -> Vec<String> {
        let mut out = Vec::new();
        for h in s.wanted.keys() {
            if !self.0.store.has(h).await {
                out.push(h.to_hex());
            }
        }
        out
    }

    /// Admit and write chunks of a push. Their hashes were checked, or are
    /// this node's own work (the manifest).
    async fn staged_put(&self, s: &Staged, chunks: &[&[u8]]) -> Result<(), Refused> {
        let mut new = Vec::new();
        for c in chunks {
            if !self.0.store.has(&Hash::of(c)).await {
                new.push(*c);
            }
        }
        let bytes: u64 = new.iter().map(|c| c.len() as u64).sum();
        // Counted from the check on, so parts arriving together cannot each
        // see the same room.
        let _reserved = {
            let _turn = self.0.admit.lock().await;
            self.check_room(&s.rec, bytes, s.bytes()).await.map_err(storage)?;
            self.0.reserving.fetch_add(bytes, Ordering::Relaxed);
            super::Reserved(self.clone(), bytes)
        };
        for c in new {
            let (hash, fresh) = self.0.store.put_new(c).await.map_err(storage)?;
            if fresh {
                let len = c.len() as u64;
                // Dropped while this part was being written: nobody else
                // would delete the chunk.
                // (Under the table's lock, as dropping it is.)
                let open = {
                    let table = lock(&self.0.git_staged);
                    let open = table.contains_key(&s.id);
                    if open {
                        lock(&s.wrote).insert(hash, len);
                        self.0.staged.fetch_add(len, Ordering::Relaxed);
                    }
                    open
                };
                if !open {
                    self.staged_delete(vec![hash]).await;
                    return Err(gone());
                }
            }
        }
        Ok(())
    }

    async fn staged_commit(&self, s: &Arc<Staged>) -> Result<Accepted, Refused> {
        let rec = &s.rec;
        // Chunks the push did not send: carried over from the version before.
        let mut missing: Vec<Hash> = Vec::new();
        for h in s.wanted.keys() {
            if !self.0.store.has(h).await {
                missing.push(*h);
            }
        }
        if !missing.is_empty() {
            let Some(cur) = self.record_for(&rec.site_id).await else {
                return Err(Refused::bad(format!("{} chunks were never sent", missing.len())));
            };
            for batch in missing.chunks(256) {
                let bytes: u64 = batch.iter().map(|h| s.wanted[h] as u64).sum();
                let _reserved = {
                    let _turn = self.0.admit.lock().await;
                    self.check_room(rec, bytes, s.bytes()).await.map_err(storage)?;
                    self.0.reserving.fetch_add(bytes, Ordering::Relaxed);
                    super::Reserved(self.clone(), bytes)
                };
                let from = self.chunk_sources(&cur).await;
                let wanted = batch.iter().map(|h| (*h, from.for_chunk(h).to_vec())).collect();
                let fetched = self.fetch_into_store(wanted, fetch::BULK_WINDOW).await;
                // Whatever arrived is this push's to delete, also when some did not.
                for h in batch {
                    if self.0.store.has(h).await {
                        let len = s.wanted[h] as u64;
                        lock(&s.wrote).insert(*h, len);
                        self.0.staged.fetch_add(len, Ordering::Relaxed);
                    }
                }
                s.touch();
                fetched.map_err(|e| {
                    Refused(
                        StatusCode::BAD_GATEWAY,
                        format!("chunks are neither in the push nor reachable: {e:#}"),
                    )
                })?;
            }
        }

        // The content policy, as for a push in one request: before the
        // version is this node's record (c0mpute#1032).
        let whole = Manifest::from_bytes(&s.stored.root).map_err(Refused::bad)?;
        let judged = self
            .policy_admit_pushed(rec, &whole, &HashMap::new())
            .await
            .map_err(|e| Refused(StatusCode::FORBIDDEN, e.to_string()))?;

        let _guard = PUSH_LOCK.lock().await;
        // Another push may have landed since this one was opened.
        let old = self.git_old(rec, &s.repo).await?;
        Self::git_rules(old.as_ref(), rec, &s.manifest, &s.doc)?;
        let applied = self.0.map.write().await.apply_record(rec.clone());
        if !applied && self.record_for(&rec.site_id).await.as_ref() != Some(rec) {
            return Err(Refused(
                StatusCode::CONFLICT,
                "record rejected (an equal or newer version exists)".into(),
            ));
        }
        {
            let mut cat = self.0.catalog.write().await;
            cat.sites.insert(rec.site_id.clone(), rec.clone());
            if stripe::is_striped(rec.size) {
                // Every group, held as groups: once other nodes have theirs
                // this one lets the surplus go like any holder. A whole copy
                // of a striped site is kept for good.
                let all = (0..stripe::group_count(rec.size) as u32).collect();
                cat.stripes.insert(rec.site_id.clone(), all);
            } else {
                cat.stripes.remove(&rec.site_id);
            }
        }
        // In the catalog now: counted, and kept, as a held site.
        s.settle();
        self.save_catalog().await;
        self.publish(&HostingMsg::Record { record: rec.clone() }).await;
        self.announce_holding().await;
        self.spread_new(rec.clone());
        if let Ok(mh) = Hash::from_hex(&rec.manifest) {
            let _ = self.0.net.announce(&mh).await;
        }
        if let Some(digests) = judged {
            self.policy_note_checked(rec, digests);
        }
        self.git_replaced(old.as_ref(), &whole, &s.repo).await;
        info!(site = %rec.site_id, repo = %s.repo, seq = rec.seq, mib = rec.size >> 20, refs = s.doc.refs.len(), packs = s.doc.packs.len(), "git: accepted a push in parts");
        Ok(Accepted {
            site_id: rec.site_id.clone(),
            seq: rec.seq,
            holders: self.holders(&rec.site_id).await.len(),
        })
    }

    /// Drop the push once nobody has asked about it for a while. A finished
    /// one is only forgotten; the chunks of any other go.
    fn staged_expire(&self, s: Arc<Staged>) {
        let h = self.clone();
        let idle = self.0.timing.holder_ttl * IDLE_TTLS;
        tokio::spawn(async move {
            loop {
                tokio::time::sleep((idle / 10).max(Duration::from_millis(200))).await;
                if h.is_stopped() {
                    lock(&h.0.git_staged).clear();
                    return;
                }
                if !lock(&h.0.git_staged).get(&s.id).is_some_and(|now| Arc::ptr_eq(now, &s)) {
                    return;
                }
                if lock(&s.last).elapsed() < idle || s.committing() {
                    continue;
                }
                lock(&h.0.git_staged).remove(&s.id);
                h.staged_drop(&s).await;
                return;
            }
        });
    }

    /// Forget a push and delete what it wrote, except chunks something held
    /// here uses. Nothing is left to delete after a commit.
    async fn staged_drop(&self, s: &Arc<Staged>) {
        {
            let mut open = lock(&self.0.git_staged);
            if open.get(&s.id).is_some_and(|now| Arc::ptr_eq(now, s)) {
                open.remove(&s.id);
            }
        }
        let wrote = s.settle();
        if wrote.is_empty() {
            return;
        }
        info!(site = %s.rec.site_id, repo = %s.repo, chunks = wrote.len(), "git: dropped a push that was not finished");
        self.staged_delete(wrote).await;
    }

    async fn staged_delete(&self, chunks: Vec<Hash>) {
        let mut live = HashSet::new();
        if !self.all_live_chunks(&mut live).await {
            // The sweep gets them once every chunk list is readable.
            warn!("git: chunks of an unfinished push stay for the sweep, a held site's chunk list is unreadable");
            return;
        }
        for h in chunks {
            if !live.contains(&h.to_hex()) {
                let _ = self.0.store.delete(&h).await;
            }
        }
    }
}

pub(super) fn router() -> Router<Hosting> {
    Router::new()
        .route(
            "/git/v1/repos/{owner}/{repo}/staged",
            post(open).layer(DefaultBodyLimit::max(git::MAX_STAGED_HEADER_BYTES)),
        )
        .route(
            "/git/v1/repos/{owner}/{repo}/staged/{id}",
            post(part).layer(DefaultBodyLimit::max(git::MAX_STAGED_PART_BYTES)),
        )
        .route("/git/v1/repos/{owner}/{repo}/staged/{id}/commit", post(commit))
}

fn bad_path() -> Response {
    (StatusCode::BAD_REQUEST, "expected /git/v1/repos/<64-hex owner>/<repo>/staged").into_response()
}

fn refusal(Refused(code, why): Refused) -> Response {
    (code, why).into_response()
}

async fn open(State(h): State<Hosting>, AxPath((owner, repo)): AxPath<(String, String)>, body: Bytes) -> Response {
    let Some((owner, repo)) = parse(&owner, &repo) else {
        return bad_path();
    };
    match h.git_stage(&owner, &repo, &body).await {
        Ok(o) => axum::Json(o).into_response(),
        Err(e) => refusal(e),
    }
}

async fn part(
    State(h): State<Hosting>,
    AxPath((owner, repo, id)): AxPath<(String, String, String)>,
    body: Bytes,
) -> Response {
    let Some((owner, repo)) = parse(&owner, &repo) else {
        return bad_path();
    };
    match h.git_stage_part(&owner, &repo, &id, &body).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => refusal(e),
    }
}

async fn commit(State(h): State<Hosting>, AxPath((owner, repo, id)): AxPath<(String, String, String)>) -> Response {
    let Some((owner, repo)) = parse(&owner, &repo) else {
        return bad_path();
    };
    match h.git_stage_commit(&owner, &repo, &id).await {
        Ok(Some(a)) => axum::Json(a).into_response(),
        Ok(None) => StatusCode::ACCEPTED.into_response(),
        Err(e) => refusal(e),
    }
}
