//! The pushing/fetching side: talks to gateways over HTTP and to the local
//! repository through the `git` binary. Gateways are untrusted: every state
//! is checked against the owner key and every file against its chunk hashes.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use c0mpute_proto::Hash;

use super::*;
use crate::hosting::sha_chain;
use crate::hosting::site::{SiteManifest, SiteRecord};
use c0mpute_sealed::{DataKey, Kind, SealParams, StoragePublic, StorageSecret};
use std::sync::Arc;

/// Gateways to read from and push to, in order of preference.
#[derive(Clone, Debug)]
pub struct Gateways(pub Vec<String>);

impl Gateways {
    pub fn new(list: impl IntoIterator<Item = String>) -> Self {
        let v: Vec<String> = list
            .into_iter()
            .map(|g| g.trim().trim_end_matches('/').to_string())
            .filter(|g| !g.is_empty())
            .collect();
        if v.is_empty() {
            Gateways(vec![
                DEFAULT_GATEWAY.to_string(),
                PUBLIC_GATEWAY.to_string(),
            ])
        } else {
            Gateways(v)
        }
    }

    /// `C0MPUTE_GIT_GATEWAY` (comma-separated), else `git config c0mpute.gateway`
    /// (may repeat), else the local node and then the public gateway.
    pub fn discover(git_dir: Option<&Path>) -> Self {
        if let Ok(v) = std::env::var("C0MPUTE_GIT_GATEWAY")
            && !v.trim().is_empty()
        {
            return Self::new(v.split(',').map(String::from));
        }
        let mut cmd = Command::new("git");
        if let Some(d) = git_dir {
            cmd.arg("--git-dir").arg(d);
        }
        if let Ok(out) = cmd
            .args(["config", "--get-all", "c0mpute.gateway"])
            .output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout).to_string();
            return Self::new(text.lines().flat_map(|l| l.split(',')).map(String::from));
        }
        Self::new(Vec::new())
    }
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .expect("http client")
}

/// The newest verified version of `<owner>/<repo>` any gateway knows, with
/// the gateway that served it. `Ok(None)` when every reachable gateway says
/// the repo does not exist.
pub async fn fetch_state(
    gws: &Gateways,
    owner: &str,
    repo: &str,
) -> Result<Option<(Verified, String)>> {
    let client = http();
    let mut best: Option<(Verified, String)> = None;
    let mut errors = Vec::new();
    let mut answered = false;
    for gw in &gws.0 {
        let url = format!("{gw}/git/v1/repos/{owner}/{repo}");
        let resp = match client.get(&url).send().await {
            Ok(r) => r,
            Err(e) => {
                errors.push(format!("{gw}: {e}"));
                continue;
            }
        };
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            answered = true;
            continue;
        }
        if !resp.status().is_success() {
            errors.push(format!("{gw}: HTTP {}", resp.status()));
            continue;
        }
        let state: RepoState = match resp.json().await {
            Ok(s) => s,
            Err(e) => {
                errors.push(format!("{gw}: {e}"));
                continue;
            }
        };
        let manifest = match state.verify(owner, repo) {
            Ok(m) => m,
            Err(e) => {
                errors.push(format!("{gw}: {e}"));
                continue;
            }
        };
        answered = true;
        if best
            .as_ref()
            .is_some_and(|(b, _)| b.record.seq >= state.record.seq)
        {
            continue;
        }
        let legacy = is_legacy(&manifest);
        let path = if legacy { LEGACY_REFS } else { DOC_PATH };
        let Some(entry) = manifest.files.get(path) else {
            errors.push(format!("{gw}: site is not a git repo (no {DOC_PATH})"));
            continue;
        };
        let doc = match download(&client, gw, owner, repo, path, entry).await {
            Ok(b) => match if legacy {
                RepoDoc::from_legacy(repo, &b)
            } else {
                RepoDoc::from_bytes(&b)
            } {
                Ok(d) if d.repo == repo => d,
                Ok(_) => {
                    errors.push(format!("{gw}: ref map names another repo"));
                    continue;
                }
                Err(e) => {
                    errors.push(format!("{gw}: {e}"));
                    continue;
                }
            },
            Err(e) => {
                errors.push(format!("{gw}: {e}"));
                continue;
            }
        };
        best = Some((
            Verified {
                record: state.record,
                manifest,
                doc,
                key: None,
                sealed_refs: None,
            },
            gw.clone(),
        ));
    }
    if best.is_none() && !answered {
        bail!("no gateway reachable: {}", errors.join("; "));
    }
    Ok(best)
}

/// Loads this machine's storage identity (the one `c0mpute storage` and `dm`
/// use). Only called for private repos; the CLI caches it, so the password
/// is asked at most once per command.
pub type SecretLoader<'a> = &'a (dyn Fn() -> Result<Arc<StorageSecret>> + Sync);

/// For a private repo: download the sealed ref map, open it with `secret`
/// and fill in refs, head and the repo key. A no-op for public repos.
pub async fn unseal(
    gws: &Gateways,
    state: &mut (Verified, String),
    owner: &str,
    repo: &str,
    secret: &StorageSecret,
) -> Result<()> {
    let (v, gw) = state;
    if !v.doc.sealed || v.key.is_some() {
        return Ok(());
    }
    let entry = v
        .manifest
        .files
        .get(SEALED_REFS)
        .with_context(|| format!("private repo has no {SEALED_REFS}"))?;
    let blob = download_any(gws, gw, owner, repo, SEALED_REFS, entry).await?;
    let (opened, dek) = c0mpute_sealed::open_with_secret(&blob, secret, None).map_err(|_| {
        anyhow!(
            "{} is private and this machine's identity is not one of its readers. Send the owner \
             your `c0mpute storage key show` (c0ps1...) and ask for `c0mpute git share {repo} --with <it>`",
            url_for(owner, repo)
        )
    })?;
    let r: SealedRefs = serde_json::from_slice(&opened.content).context("sealed ref map")?;
    for (name, oid) in &r.refs {
        if !valid_ref_name(name) || !valid_oid(oid) {
            bail!("bad ref {name:?} -> {oid:?} in the sealed ref map");
        }
    }
    if let Some(h) = &r.head
        && !valid_ref_name(h)
    {
        bail!("bad HEAD {h:?} in the sealed ref map");
    }
    v.doc.refs = r.refs;
    v.doc.head = r.head;
    v.key = Some(Arc::new(dek));
    v.sealed_refs = Some(blob);
    Ok(())
}

/// The sealed copy of a pack or index git just wrote, beside it. Never over it:
/// git makes those files read-only, so opening one for writing fails for
/// everybody but root ("Permission denied", every private push in v0.3.238).
fn write_sealed(plain: &Path, sealed: &[u8]) -> Result<PathBuf> {
    let mut name = plain.as_os_str().to_owned();
    name.push(".sealed");
    let to = PathBuf::from(name);
    std::fs::write(&to, sealed).with_context(|| format!("write {}", to.display()))?;
    Ok(to)
}

/// Plaintext of one sealed pack or index.
fn open_sealed(blob: &[u8], key: &DataKey) -> Result<Vec<u8>> {
    let o = c0mpute_sealed::open(blob, key, None)
        .map_err(|e| anyhow!("a sealed pack does not open with the repo key: {e}"))?;
    Ok(o.content.to_vec())
}

/// `(owner, repo)` of the repo with hosting site id `site_id`, from the
/// first gateway whose signed record checks out (the id is a hash of owner
/// and site name, so a gateway cannot substitute another repo).
pub async fn resolve_site(gws: &Gateways, site_id: &str) -> Result<(String, String)> {
    let client = http();
    let mut errors = Vec::new();
    for gw in &gws.0 {
        let url = format!("{gw}/git/v1/sites/{site_id}");
        let state: RepoState = match client.get(&url).send().await {
            Ok(r) if r.status().is_success() => match r.json().await {
                Ok(s) => s,
                Err(e) => {
                    errors.push(format!("{gw}: {e}"));
                    continue;
                }
            },
            Ok(r) => {
                errors.push(format!("{gw}: HTTP {}", r.status()));
                continue;
            }
            Err(e) => {
                errors.push(format!("{gw}: {e}"));
                continue;
            }
        };
        let r = &state.record;
        let Some(repo) = repo_of_site(&r.name) else {
            errors.push(format!("{gw}: site {site_id} is not a git repo"));
            continue;
        };
        if !r.verify() || site::site_id_for(&r.owner, &r.name) != site_id {
            errors.push(format!("{gw}: record does not match site {site_id}"));
            continue;
        }
        return Ok((r.owner.clone(), repo.to_string()));
    }
    bail!(
        "repository {site_id} was not found on the network ({})",
        errors.join("; ")
    )
}

/// One file of a repo, checked against its manifest entry.
async fn download(
    client: &reqwest::Client,
    gw: &str,
    owner: &str,
    repo: &str,
    path: &str,
    entry: &FileEntry,
) -> Result<Vec<u8>> {
    let url = format!("{gw}/git/{owner}/{repo}.git/{path}");
    let resp = client
        .get(&url)
        .send()
        .await
        .with_context(|| format!("GET {url}"))?;
    if !resp.status().is_success() {
        bail!("GET {url}: HTTP {}", resp.status());
    }
    let bytes = resp.bytes().await?.to_vec();
    if !matches_entry(entry, &bytes) {
        bail!("{path} from {gw} does not match its signed hash");
    }
    Ok(bytes)
}

/// Download from the preferred gateway, failing over to the rest.
async fn download_any(
    gws: &Gateways,
    first: &str,
    owner: &str,
    repo: &str,
    path: &str,
    entry: &FileEntry,
) -> Result<Vec<u8>> {
    let client = http();
    let mut last = anyhow!("no gateways");
    for gw in std::iter::once(first).chain(gws.0.iter().map(|s| s.as_str()).filter(|g| *g != first))
    {
        match download(&client, gw, owner, repo, path, entry).await {
            Ok(b) => return Ok(b),
            Err(e) => last = e,
        }
    }
    Err(last)
}

// ── the local repository ──────────────────────────────────────────────────

/// Scratch files inside a repository, deleted when dropped.
struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A written pack: base name (`pack-<sha>`), pack file, index file.
type Pack = (String, PathBuf, PathBuf);

/// What goes into the packs of a push.
enum PackOf<'a> {
    /// Every object reachable from `wants` and not from `haves`.
    Revs { wants: &'a [String], haves: &'a [String] },
    /// The objects a file lists, one `<oid> <path>` a line.
    List(&'a Path),
}

/// A local repository, driven through the `git` binary.
pub struct Local {
    pub git_dir: PathBuf,
}

impl Local {
    /// `$GIT_DIR` (git sets it for remote helpers), else `git rev-parse --git-dir`.
    pub fn discover() -> Result<Self> {
        if let Ok(d) = std::env::var("GIT_DIR")
            && !d.is_empty()
        {
            return Ok(Self {
                git_dir: PathBuf::from(d),
            });
        }
        let out = Command::new("git")
            .args(["rev-parse", "--absolute-git-dir"])
            .output()
            .context("run git")?;
        if !out.status.success() {
            bail!("not inside a git repository");
        }
        Ok(Self {
            git_dir: PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()),
        })
    }

    fn cmd(&self) -> Command {
        let mut c = Command::new("git");
        c.arg("--git-dir").arg(&self.git_dir);
        c
    }

    /// Run git, returning trimmed stdout; error with stderr on failure.
    pub fn git(&self, args: &[&str]) -> Result<String> {
        let out = self
            .cmd()
            .args(args)
            .stderr(Stdio::piped())
            .output()
            .context("run git")?;
        if !out.status.success() {
            bail!(
                "git {}: {}",
                args.join(" "),
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    fn quiet_ok(&self, args: &[&str]) -> bool {
        self.cmd()
            .args(args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    /// Every object reachable from `wants` is present locally.
    pub fn complete(&self, wants: &[String]) -> bool {
        if wants.is_empty() {
            return true;
        }
        let mut args = vec!["rev-list", "--objects", "--quiet"];
        args.extend(wants.iter().map(|s| s.as_str()));
        args.extend(["--not", "--all"]);
        self.quiet_ok(&args)
    }

    pub fn has_pack(&self, base: &str) -> bool {
        self.git_dir
            .join("objects/pack")
            .join(format!("{base}.idx"))
            .exists()
    }

    pub fn rev_parse(&self, rev: &str) -> Result<String> {
        self.git(&["rev-parse", "--verify", &format!("{rev}^{{object}}")])
    }

    pub fn is_ancestor(&self, old: &str, new: &str) -> bool {
        self.quiet_ok(&["merge-base", "--is-ancestor", old, new])
    }

    fn object_type(&self, oid: &str) -> Option<String> {
        self.git(&["cat-file", "-t", oid]).ok()
    }

    /// Install a downloaded pack + index (pack first: git finds packs by index).
    fn install_pack(&self, base: &str, pack: &[u8], idx: &[u8]) -> Result<()> {
        let dir = self.git_dir.join("objects/pack");
        std::fs::create_dir_all(&dir)?;
        for (ext, bytes) in [("pack", pack), ("idx", idx)] {
            let tmp = dir.join(format!("tmp_c0mpute_{base}.{ext}"));
            std::fs::write(&tmp, bytes)?;
            std::fs::rename(&tmp, dir.join(format!("{base}.{ext}")))?;
        }
        Ok(())
    }

    /// Install a pack downloaded to files in this repo's scratch directory.
    fn install_pack_files(&self, base: &str, pack: &Path, idx: &Path) -> Result<()> {
        let dir = self.git_dir.join("objects/pack");
        std::fs::create_dir_all(&dir)?;
        for (ext, from) in [("pack", pack), ("idx", idx)] {
            std::fs::rename(from, dir.join(format!("{base}.{ext}")))?;
        }
        Ok(())
    }

    /// Unpack a `git bundle` (old repo layout) into the object store.
    pub fn unbundle(&self, bundle: &[u8]) -> Result<()> {
        let dir = self.scratch()?;
        let path = dir.0.join("repo.bundle");
        std::fs::write(&path, bundle)?;
        self.git(&["bundle", "unbundle", &path.to_string_lossy()])?;
        Ok(())
    }

    /// A scratch directory of its own inside the repo (never the system temp
    /// dir, which may be small and is another filesystem).
    fn scratch(&self) -> Result<Scratch> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let d = self.git_dir.join(format!(
            "c0mpute-tmp-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&d)?;
        Ok(Scratch(d))
    }

    /// Write the packs of `what` into `dir`: one, or several when they would
    /// go over [`pack_bytes`]. Empty when there is nothing to send.
    fn pack(&self, what: PackOf<'_>, dir: &Path) -> Result<Vec<Pack>> {
        let input = dir.join("objects.in");
        let mut args = vec!["pack-objects".to_string()];
        let input = match what {
            PackOf::Revs { wants, haves } => {
                let mut text = String::new();
                for w in wants {
                    text.push_str(&format!("{w}\n"));
                }
                for h in haves {
                    text.push_str(&format!("^{h}\n"));
                }
                std::fs::write(&input, text)?;
                args.push("--revs".into());
                input.as_path()
            }
            PackOf::List(p) => p,
        };
        args.extend([
            "--delta-base-offset".into(),
            "-q".into(),
            format!("--max-pack-size={}", pack_bytes()),
            dir.join("pack").to_string_lossy().into_owned(),
        ]);
        let out = self
            .cmd()
            .args(&args)
            .stdin(std::fs::File::open(input)?)
            .stderr(Stdio::piped())
            .output()
            .context("run git")?;
        if !out.status.success() {
            bail!("git pack-objects: {}", String::from_utf8_lossy(&out.stderr).trim());
        }
        let mut packs = Vec::new();
        // One name a line, one line a pack.
        for sha in String::from_utf8_lossy(&out.stdout).lines().map(str::trim).filter(|l| !l.is_empty()) {
            if !valid_oid(sha) {
                bail!("git pack-objects printed no pack name");
            }
            let name = format!("pack-{sha}");
            let pack = dir.join(format!("{name}.pack"));
            let idx = dir.join(format!("{name}.idx"));
            // Header: "PACK", version, object count (big endian).
            let mut head = [0u8; 12];
            std::io::Read::read_exact(&mut std::fs::File::open(&pack)?, &mut head)?;
            if u32::from_be_bytes([head[8], head[9], head[10], head[11]]) > 0 {
                packs.push((name, pack, idx));
            }
        }
        Ok(packs)
    }

    /// Ids of the objects in the pack `idx` indexes, added to `into`.
    fn objects_of(&self, idx: &Path, into: &mut HashSet<[u8; 20]>) -> Result<()> {
        use std::io::BufRead;
        let mut child = Command::new("git")
            .arg("show-index")
            .stdin(std::fs::File::open(idx)?)
            .stdout(Stdio::piped())
            .spawn()
            .context("run git")?;
        let out = std::io::BufReader::new(child.stdout.take().expect("stdout"));
        for line in out.lines() {
            // "<offset> <oid> (<crc>)"
            if let Some(id) = line?.split(' ').nth(1).and_then(short_oid) {
                into.insert(id);
            }
        }
        if !child.wait()?.success() {
            bail!("git show-index failed on {}", idx.display());
        }
        Ok(())
    }

    /// List into `to` the objects reachable from `wants` that are not in `have`.
    fn list_objects(&self, wants: &[String], have: &HashSet<[u8; 20]>, to: &Path) -> Result<()> {
        use std::io::{BufRead, Write};
        let mut child = self
            .cmd()
            .args(["rev-list", "--objects"])
            .args(wants)
            .stdout(Stdio::piped())
            .spawn()
            .context("run git")?;
        let mut file = std::io::BufWriter::new(std::fs::File::create(to)?);
        // Paths are bytes, not always UTF-8.
        for line in std::io::BufReader::new(child.stdout.take().expect("stdout")).split(b'\n') {
            let line = line?;
            let oid = line.split(|b| *b == b' ').next().unwrap_or(&[]);
            let known = std::str::from_utf8(oid).ok().and_then(short_oid).is_some_and(|id| have.contains(&id));
            if !known {
                file.write_all(&line)?;
                file.write_all(b"\n")?;
            }
        }
        file.flush()?;
        if !child.wait()?.success() {
            bail!("git rev-list failed");
        }
        Ok(())
    }
}

/// The first 20 bytes of an object id: all of a SHA-1 one.
fn short_oid(hex_id: &str) -> Option<[u8; 20]> {
    hex::decode(hex_id.get(..40)?).ok()?.try_into().ok()
}

/// Bytes asked for in one request of a large download. A link that breaks
/// loses at most this much, however large the pack is.
const RANGE_BYTES: u64 = 8 * 1024 * 1024;

/// One file of a repo into `dest`, a part at a time, each chunk checked
/// against the signed manifest before it is written. Moves on to the next
/// gateway when one stops answering, keeping what has arrived.
async fn download_file(
    gws: &Gateways,
    first: &str,
    owner: &str,
    repo: &str,
    path: &str,
    entry: &FileEntry,
    dest: &Path,
) -> Result<()> {
    use std::io::Write;
    let client = http();
    let mut out = std::fs::File::create(dest)?;
    let mut done = 0usize;
    let mut last = anyhow!("no gateways");
    let mut stuck = 0;
    while done < entry.chunks.len() && stuck < 3 {
        let before = done;
        for gw in std::iter::once(first).chain(gws.0.iter().map(|s| s.as_str()).filter(|g| *g != first)) {
            while done < entry.chunks.len() {
                let at = done;
                if let Err(e) = download_range(&client, gw, owner, repo, path, entry, &mut done, &mut out).await {
                    last = e;
                    break;
                }
                if done == at {
                    last = anyhow!("{gw} sent nothing of {path}");
                    break;
                }
            }
        }
        stuck = if done > before { 0 } else { stuck + 1 };
        if done < entry.chunks.len() {
            tokio::time::sleep(Duration::from_secs(1 + 2 * stuck)).await;
        }
    }
    if done < entry.chunks.len() {
        return Err(last);
    }
    out.flush()?;
    Ok(())
}

/// Chunks of `entry` from `done` on, up to [`RANGE_BYTES`] of them.
#[allow(clippy::too_many_arguments)]
async fn download_range(
    client: &reqwest::Client,
    gw: &str,
    owner: &str,
    repo: &str,
    path: &str,
    entry: &FileEntry,
    done: &mut usize,
    out: &mut std::fs::File,
) -> Result<()> {
    use std::io::Write;
    let url = format!("{gw}/git/{owner}/{repo}.git/{path}");
    let start = *done as u64 * FILE_CHUNK_BYTES as u64;
    let end = (start + RANGE_BYTES).min(entry.size);
    let mut resp = client
        .get(&url)
        .header(reqwest::header::RANGE, format!("bytes={start}-{}", end.saturating_sub(1)))
        .send()
        .await
        .with_context(|| format!("GET {url}"))?;
    // A gateway that does not know ranges sends the file from the start.
    let mut skip = match resp.status() {
        reqwest::StatusCode::PARTIAL_CONTENT => 0,
        reqwest::StatusCode::OK => start,
        s => bail!("GET {url}: HTTP {s}"),
    };
    let mut buf: Vec<u8> = Vec::with_capacity(2 * FILE_CHUNK_BYTES);
    while let Some(b) = resp.chunk().await? {
        let drop = skip.min(b.len() as u64);
        skip -= drop;
        buf.extend_from_slice(&b[drop as usize..]);
        while *done < entry.chunks.len() {
            let want = (entry.size - *done as u64 * FILE_CHUNK_BYTES as u64).min(FILE_CHUNK_BYTES as u64) as usize;
            if buf.len() < want {
                break;
            }
            if Hash::of(&buf[..want]).to_hex() != entry.chunks[*done] {
                bail!("{path} from {gw} does not match its signed hash");
            }
            out.write_all(&buf[..want])?;
            buf.drain(..want);
            *done += 1;
        }
    }
    Ok(())
}

/// Make every object reachable from `wants` local, downloading the repo's
/// packs newest first until nothing is missing.
pub async fn fetch_objects(
    local: &Local,
    gws: &Gateways,
    state: &(Verified, String),
    owner: &str,
    repo: &str,
    wants: &[String],
) -> Result<usize> {
    let (v, gw) = state;
    let mut downloaded = 0;
    if local.complete(wants) {
        return Ok(0);
    }
    if v.doc.sealed && v.key.is_none() {
        bail!("private repo: unseal it before fetching");
    }
    for base in v.doc.packs.iter().rev() {
        if local.has_pack(base) {
            continue;
        }
        let (pp, ip) = (pack_path(base), idx_path(base));
        let (Some(pe), Some(ie)) = (v.manifest.files.get(&pp), v.manifest.files.get(&ip)) else {
            bail!("ref map names {base} but the repo has no such pack");
        };
        if pe.size > RANGE_BYTES {
            // To disk, in parts: a pack may be larger than memory, and a
            // break near its end must not start it over.
            let dir = local.scratch()?;
            let (pf, xf) = (dir.0.join("pack"), dir.0.join("idx"));
            download_file(gws, gw, owner, repo, &pp, pe, &pf).await?;
            download_file(gws, gw, owner, repo, &ip, ie, &xf).await?;
            if let Some(k) = &v.key {
                for f in [&pf, &xf] {
                    let open = open_sealed(&std::fs::read(f)?, k)?;
                    std::fs::write(f, open)?;
                }
            }
            local.install_pack_files(base, &pf, &xf)?;
        } else {
            let mut pack = download_any(gws, gw, owner, repo, &pp, pe).await?;
            let mut idx = download_any(gws, gw, owner, repo, &ip, ie).await?;
            if let Some(k) = &v.key {
                pack = open_sealed(&pack, k)?;
                idx = open_sealed(&idx, k)?;
            }
            local.install_pack(base, &pack, &idx)?;
        }
        downloaded += 1;
        if local.complete(wants) {
            return Ok(downloaded);
        }
    }
    // The old bundle layout: one bundle holds every object.
    if let Some(be) = v.manifest.files.get(LEGACY_BUNDLE)
        && !local.complete(wants)
    {
        let bundle = download_any(gws, gw, owner, repo, LEGACY_BUNDLE, be).await?;
        local.unbundle(&bundle)?;
        downloaded += 1;
    }
    if !local.complete(wants) {
        bail!("the repo's packs do not contain every object its refs need");
    }
    Ok(downloaded)
}

/// One `[+]<src>:<dst>` of a push.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushSpec {
    pub force: bool,
    /// Empty = delete `dst`.
    pub src: String,
    pub dst: String,
}

impl PushSpec {
    pub fn parse(s: &str) -> Result<Self> {
        let (force, rest) = match s.strip_prefix('+') {
            Some(r) => (true, r),
            None => (false, s),
        };
        let (src, dst) = rest
            .split_once(':')
            .with_context(|| format!("bad refspec {s:?}"))?;
        if !valid_ref_name(dst) {
            bail!("bad destination ref {dst:?}");
        }
        Ok(Self {
            force,
            src: src.to_string(),
            dst: dst.to_string(),
        })
    }
}

/// What a push did.
#[derive(Debug)]
pub struct PushReport {
    /// Per destination ref: `Ok` or the reason it was refused.
    pub results: Vec<(String, std::result::Result<(), String>)>,
    pub site_id: String,
    /// The gateway that accepted it (`None` when nothing needed sending).
    pub gateway: Option<String>,
    pub seq: u64,
    pub holders: usize,
    /// The commit HEAD's branch now points at, when this push moved it.
    pub head_moved: Option<String>,
}

/// Private/public mode and readers for [`push`].
#[derive(Default)]
pub struct PushOptions<'a> {
    /// This machine's storage identity, for private repos.
    pub secret: Option<SecretLoader<'a>>,
    /// Mode for a NEW repo: `Some(true)` public, otherwise private. An
    /// existing repo keeps its mode; asking for the other one is an error.
    pub public: Option<bool>,
    /// Private repos: identities to add as readers (key header only).
    pub add_readers: Vec<StoragePublic>,
    /// Private repos: identities to remove. Re-keys the repo and re-seals
    /// every pack, since a removed reader may already hold the old key.
    pub remove_readers: Vec<StoragePublic>,
}

/// Push `specs` from `local` to `<owner>/<repo>`, signed with `keypair`
/// (which must be the owner's).
pub async fn push(
    local: &Local,
    gws: &Gateways,
    keypair: &c0mpute_net::libp2p::identity::Keypair,
    owner: &str,
    repo: &str,
    specs: &[PushSpec],
    opts: &PushOptions<'_>,
) -> Result<PushReport> {
    let me = crate::hosting::site::owner_hex(keypair)
        .context("an ed25519 identity is needed to push")?;
    let site_id = site_id(owner, repo);
    if me != owner {
        bail!(
            "{} belongs to key {owner}; this machine's key is {me}. To push from here: run \
             `c0mpute git key export` on the machine that owns it, then `c0mpute git key import` here",
            url_for(owner, repo)
        );
    }
    let t0 = std::time::Instant::now();
    let mut state = fetch_state(gws, owner, repo).await?;
    trace(&format!("state fetched in {:?}", t0.elapsed()));
    if specs.is_empty() && state.is_none() {
        bail!("{} does not exist (push something first)", url_for(owner, repo));
    }
    let private = match &state {
        Some((v, _)) => {
            if opts.public == Some(v.doc.sealed) {
                if v.doc.sealed {
                    bail!(
                        "{} is private; making it public would publish its whole history. \
                         Push to a new repo with `git config c0mpute.public true` instead",
                        url_for(owner, repo)
                    );
                }
                bail!(
                    "{} is public; its history is already readable. Push to a new repo \
                     (private by default) instead",
                    url_for(owner, repo)
                );
            }
            v.doc.sealed
        }
        None => opts.public != Some(true),
    };
    if !private && !(opts.add_readers.is_empty() && opts.remove_readers.is_empty()) {
        bail!("{} is public: there are no readers to change", url_for(owner, repo));
    }
    let secret: Option<Arc<StorageSecret>> = if private {
        let load = opts.secret.context(
            "private repos need this machine's c0mpute identity (run `c0mpute storage key init`)",
        )?;
        Some(load()?)
    } else {
        None
    };
    if let (Some(st), Some(sec)) = (state.as_mut(), secret.as_ref()) {
        unseal(gws, st, owner, repo, sec).await?;
        // A reader can open the ref map but must not re-seal it: the repo's
        // files are named and signed by the owner's storage identity. (A
        // machine with the owner's signing key from `c0mpute git key import`
        // still needs that identity for private repos.)
        if let (Some(blob), Some(k)) = (&st.0.sealed_refs, &st.0.key) {
            let opened = c0mpute_sealed::open(blob, k, None)
                .map_err(|e| anyhow!("open the ref map: {e}"))?;
            if opened.meta.name != sealed_name(sec, repo) {
                bail!(
                    "{} is private and this machine has a reader's identity, not its owner's, so it \
                     can clone but not push. Push from the owner's machine, or restore the owner's \
                     identity here with `c0mpute dm restore`",
                    url_for(owner, repo)
                );
            }
        }
    }
    let rekey = !opts.remove_readers.is_empty();
    let readers_change = !opts.add_readers.is_empty() || rekey;
    let remote_refs: BTreeMap<String, String> = state
        .as_ref()
        .map(|(v, _)| v.doc.refs.clone())
        .unwrap_or_default();
    let tips: Vec<String> = {
        let mut t: Vec<String> = remote_refs.values().cloned().collect();
        t.sort();
        t.dedup();
        t
    };
    if let Some(s) = &state
        && (!specs.is_empty() || rekey)
        && !local.complete(&tips)
    {
        fetch_objects(local, gws, s, owner, repo, &tips).await?;
    }

    let mut new_refs = remote_refs.clone();
    let mut results = Vec::new();
    let mut forced = false;
    for spec in specs {
        if spec.src.is_empty() {
            new_refs.remove(&spec.dst);
            results.push((spec.dst.clone(), Ok(())));
            continue;
        }
        let new = match local.rev_parse(&spec.src) {
            Ok(n) => n,
            Err(e) => {
                results.push((spec.dst.clone(), Err(format!("{e}"))));
                continue;
            }
        };
        if let Some(old) = remote_refs.get(&spec.dst)
            && *old != new
        {
            if spec.force {
                forced = true;
            } else if spec.dst.starts_with("refs/tags/") {
                results.push((spec.dst.clone(), Err("already exists".into())));
                continue;
            } else if !local.is_ancestor(old, &new) {
                results.push((spec.dst.clone(), Err("non-fast-forward".into())));
                continue;
            }
        }
        new_refs.insert(spec.dst.clone(), new);
        results.push((spec.dst.clone(), Ok(())));
    }
    let report = |gateway, seq, holders, results| PushReport {
        results,
        site_id: site_id.clone(),
        gateway,
        seq,
        holders,
        head_moved: None,
    };
    if new_refs == remote_refs && state.is_some() && !readers_change {
        let seq = state.as_ref().map(|(v, _)| v.record.seq).unwrap_or(0);
        return Ok(report(None, seq, 0, results));
    }
    if !results.is_empty() && results.iter().all(|(_, r)| r.is_err()) {
        return Ok(report(None, 0, 0, results));
    }

    // Files carried over from the current version, and the new ones.
    let (old_packs, mut files, prev, old_seq, domains) = match &state {
        Some((v, _)) => (
            v.doc.packs.clone(),
            v.manifest.files.clone(),
            Some(v.record.manifest.clone()),
            v.record.seq,
            v.record.domains.clone(),
        ),
        None => (Vec::new(), BTreeMap::new(), None, 0, Vec::new()),
    };
    files.retain(|p, _| p.starts_with("objects/pack/"));
    let wants: Vec<String> = {
        let mut w: Vec<String> = new_refs.values().cloned().collect();
        w.sort();
        w.dedup();
        w
    };
    let head = state
        .as_ref()
        .and_then(|(v, _)| v.doc.head.clone())
        .filter(|h| new_refs.contains_key(h))
        .or_else(|| {
            ["refs/heads/main", "refs/heads/master"]
                .iter()
                .find(|h| new_refs.contains_key(**h))
                .map(|h| h.to_string())
        })
        .or_else(|| {
            new_refs
                .keys()
                .find(|k| k.starts_with("refs/heads/"))
                .cloned()
        });

    // A private repo: seal the ref map first, which fixes the repo key (new
    // on the first push and on a re-key), then seal every new pack with it.
    let mut sealed_refs_blob: Option<Vec<u8>> = None;
    let mut key: Option<DataKey> = None;
    if let Some(sec) = &secret {
        let mut readers: Vec<StoragePublic> = vec![sec.public()];
        if let Some(old) = state.as_ref().and_then(|(v, _)| v.sealed_refs.as_deref()) {
            for r in c0mpute_sealed::roster(old, sec).map_err(|e| anyhow!("reader list: {e}"))? {
                if !readers.contains(&r) {
                    readers.push(r);
                }
            }
        }
        for r in &opts.add_readers {
            if !readers.contains(r) {
                readers.push(*r);
            }
        }
        readers.retain(|r| *r == sec.public() || !opts.remove_readers.contains(r));
        let refs_json = serde_json::to_vec(&SealedRefs {
            head: head.clone(),
            refs: new_refs.clone(),
        })?;
        let name = sealed_name(sec, repo);
        let params = SealParams {
            kind: Kind::File,
            name: &name,
            owner: sec,
            file_name: None,
            content_type: None,
            files: BTreeMap::new(),
            parts: Vec::new(),
            recipients: &readers,
            created: now_ms() / 1000,
            version: 0,
        };
        let existing = state.as_ref().and_then(|(v, _)| v.key.clone());
        let sealed = match existing {
            Some(k) if !rekey => c0mpute_sealed::seal_with_key(&refs_json, &params, k.duplicate()),
            _ => c0mpute_sealed::seal(&refs_json, &params),
        }
        .map_err(|e| anyhow!("seal the ref map: {e}"))?;
        sealed_refs_blob = Some(sealed.blob);
        key = Some(sealed.dek);
    }
    let seal_file = |bytes: &[u8]| -> Result<Vec<u8>> {
        let (Some(sec), Some(k)) = (&secret, &key) else {
            return Ok(bytes.to_vec());
        };
        let name = sealed_name(sec, repo);
        let params = SealParams {
            kind: Kind::File,
            name: &name,
            owner: sec,
            file_name: None,
            content_type: None,
            files: BTreeMap::new(),
            parts: Vec::new(),
            recipients: &[],
            created: now_ms() / 1000,
            version: 0,
        };
        Ok(c0mpute_sealed::seal_with_key(bytes, &params, k.duplicate())
            .map_err(|e| anyhow!("seal a pack: {e}"))?
            .blob)
    };
    let mut packs = old_packs.clone();
    let mut new_files: Vec<(String, NewFile)> = Vec::new();
    // New packs stay in here, on disk, until they are sent.
    let scratch = local.scratch()?;
    // An old bundle-layout repo becomes one full pack (its bundle is dropped).
    let legacy = state.as_ref().is_some_and(|(v, _)| is_legacy(&v.manifest));
    // A re-key re-seals everything: one full pack under the new key.
    // Otherwise only the small packs are rewritten, once there are many:
    // rewriting the big ones too would send a large repo again in full every
    // few pushes.
    let (big, small): (Vec<String>, Vec<String>) = old_packs
        .iter()
        .cloned()
        .partition(|p| files.get(&pack_path(p)).is_some_and(|e| is_big_pack(e.size)));
    let whole = legacy || rekey;
    let repack = whole || small.len() + 1 > REPACK_AFTER;
    let made = if whole || (repack && big.is_empty()) {
        files.clear();
        packs.clear();
        local.pack(PackOf::Revs { wants: &wants, haves: &[] }, &scratch.0)?
    } else if repack {
        let mut kept = HashSet::new();
        for p in &big {
            let installed = local.git_dir.join("objects/pack").join(format!("{p}.idx"));
            if installed.exists() {
                local.objects_of(&installed, &mut kept)?;
                continue;
            }
            let (ip, (v, gw)) = (idx_path(p), state.as_ref().context("big packs of no version")?);
            let entry = files.get(&ip).with_context(|| format!("the repo has no {ip}"))?;
            let f = scratch.0.join("kept.idx");
            download_file(gws, gw, owner, repo, &ip, entry, &f).await?;
            if let Some(k) = &v.key {
                let open = open_sealed(&std::fs::read(&f)?, k)?;
                std::fs::write(&f, open)?;
            }
            local.objects_of(&f, &mut kept)?;
        }
        for p in &small {
            files.remove(&pack_path(p));
            files.remove(&idx_path(p));
        }
        packs = big;
        let list = scratch.0.join("objects.list");
        local.list_objects(&wants, &kept, &list)?;
        local.pack(PackOf::List(&list), &scratch.0)?
    } else if new_refs == remote_refs {
        Vec::new() // readers changed, objects did not
    } else {
        local.pack(PackOf::Revs { wants: &wants, haves: &tips }, &scratch.0)?
    };
    for (real, pack, idx) in made {
        let name = if private { random_pack_name() } else { real };
        if packs.contains(&name) {
            continue;
        }
        for (path, mut file) in [(pack_path(&name), pack), (idx_path(&name), idx)] {
            if private {
                // Sealing works on a whole file in memory. Git cuts packs at
                // [`PACK_BYTES`], so only one huge object gets near this.
                let size = std::fs::metadata(&file)?.len();
                if size > MAX_SEALED_FILE_BYTES {
                    bail!(
                        "a pack of this private repo is {} MiB: one file in its history is too large to encrypt (limit {} MiB)",
                        size >> 20,
                        MAX_SEALED_FILE_BYTES >> 20
                    );
                }
                file = write_sealed(&file, &seal_file(&std::fs::read(&file)?)?)?;
            }
            new_files.push((path, NewFile::on_disk(file)?));
        }
        packs.push(name);
    }

    let mut peeled = BTreeMap::new();
    for (name, oid) in &new_refs {
        if name.starts_with("refs/tags/") && local.object_type(oid).as_deref() == Some("tag") {
            peeled.insert(oid.clone(), local.rev_parse(&format!("{oid}^{{}}"))?);
        }
    }
    let head_moved = head
        .as_ref()
        .and_then(|h| new_refs.get(h).filter(|n| remote_refs.get(h) != Some(*n)))
        .cloned();
    let doc = if let Some(blob) = sealed_refs_blob {
        // Gateways see pack names, `prev` and `force`; refs only sealed.
        new_files.push((SEALED_REFS.into(), NewFile::Bytes(blob)));
        RepoDoc {
            v: 2,
            repo: repo.to_string(),
            head: None,
            refs: BTreeMap::new(),
            packs,
            prev,
            force: forced || repack,
            pushed_at: now_ms(),
            sealed: true,
        }
    } else {
        let doc = RepoDoc {
            v: 1,
            repo: repo.to_string(),
            head,
            refs: new_refs,
            packs,
            prev,
            force: forced || repack,
            pushed_at: now_ms(),
            sealed: false,
        };
        new_files.push(("HEAD".into(), NewFile::Bytes(doc.head_file().into_bytes())));
        new_files.push(("info/refs".into(), NewFile::Bytes(doc.info_refs(&peeled).into_bytes())));
        new_files.push(("objects/info/packs".into(), NewFile::Bytes(doc.packs_file().into_bytes())));
        doc
    };
    let doc_bytes = doc.to_bytes();
    new_files.push((DOC_PATH.into(), NewFile::Bytes(doc_bytes.clone())));

    let total = files.values().map(|f| f.size).sum::<u64>() + new_files.iter().map(|(_, f)| f.size()).sum::<u64>();
    if total > MAX_REPO_BYTES {
        bail!(
            "repo would be {} MiB, over the {} GiB limit for a repo (keep large binaries out of git)",
            total >> 20,
            MAX_REPO_BYTES >> 30
        );
    }
    // Above this the site is striped, its manifest has parts, and it states
    // each file's SHA-256 for the nodes that hold only pieces (DIP-0036).
    let large = crate::hosting::stripe::is_striped(total);
    if !large {
        for f in files.values_mut() {
            f.sha256 = None;
            f.sha256_mid = None;
        }
    }
    let mut from: HashMap<String, Piece> = HashMap::new();
    for (i, (path, file)) in new_files.iter().enumerate() {
        let entry = file.entry(path, large)?;
        for (n, h) in entry.chunks.iter().enumerate() {
            let at = n as u64 * FILE_CHUNK_BYTES as u64;
            from.entry(h.clone()).or_insert(Piece {
                file: i,
                at,
                len: (entry.size - at).min(FILE_CHUNK_BYTES as u64) as usize,
            });
        }
        files.insert(path.clone(), entry);
    }
    if files.len() > MAX_REPO_FILES {
        bail!("repo would have {} files, over the {MAX_REPO_FILES} a repo may have", files.len());
    }
    let manifest = SiteManifest {
        v: 1,
        name: site_name(repo),
        files,
    };
    let stored = manifest.stored();
    let seq = now_ms().max(old_seq + 1);
    let record = SiteRecord::sign(
        keypair,
        &site_name(repo),
        &stored.hash(),
        seq,
        total,
        domains,
    )?;
    let root = String::from_utf8(stored.root).expect("manifest is JSON");
    let single = if large {
        None
    } else {
        // One request, as every gateway takes it.
        let mut order: Vec<&Piece> = from.values().collect();
        order.sort_by_key(|p| (p.file, p.at));
        let chunks = order.into_iter().map(|p| p.read(&new_files)).collect::<Result<Vec<_>>>()?;
        let header = PushHeader {
            record: record.clone(),
            manifest: root.clone(),
        };
        Some(encode_push(&header, &chunks))
    };
    trace(&format!(
        "packed and signed at {:?} ({} bytes to send)",
        t0.elapsed(),
        single.as_ref().map(|b| b.len() as u64).unwrap_or_else(|| from.values().map(|p| p.len as u64).sum())
    ));
    let staged = StagedPush {
        header: serde_json::to_vec(&StagedHeader {
            record,
            manifest: root,
            parts: stored
                .parts
                .into_iter()
                .map(|p| String::from_utf8(p).expect("manifest part is JSON"))
                .collect(),
            doc: String::from_utf8(doc_bytes).expect("ref map is JSON"),
        })?,
        files: &new_files,
        from: &from,
        total,
    };

    let client = http();
    let mut errors = Vec::new();
    for gw in &gws.0 {
        let url = format!("{gw}/git/v1/repos/{owner}/{repo}");
        let sent = match &single {
            Some(body) => send_single(&client, &url, body.clone()).await,
            None => staged.send(&client, &url).await,
        };
        match sent {
            Ok(holders) => {
                trace(&format!("accepted by {gw} at {:?}", t0.elapsed()));
                let mut r = report(Some(gw.clone()), seq, holders, results);
                r.head_moved = head_moved;
                return Ok(r);
            }
            Err(e) => errors.push(format!("{gw}: {e:#}")),
        }
    }
    let why = errors.join("; ");
    if results.is_empty() {
        bail!("no gateway accepted the change: {why}");
    }
    let results = results
        .into_iter()
        .map(|(d, r)| (d, r.and(Err(why.clone()))))
        .collect();
    Ok(report(None, seq, 0, results))
}

/// Largest pack or index of a private repo: it is encrypted in memory.
const MAX_SEALED_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// A file of the version being pushed that the gateway may not have.
enum NewFile {
    Bytes(Vec<u8>),
    Disk(PathBuf, u64),
}

impl NewFile {
    fn on_disk(path: PathBuf) -> Result<Self> {
        let size = std::fs::metadata(&path)?.len();
        Ok(NewFile::Disk(path, size))
    }

    fn size(&self) -> u64 {
        match self {
            NewFile::Bytes(b) => b.len() as u64,
            NewFile::Disk(_, n) => *n,
        }
    }

    /// Its manifest entry, read a chunk at a time. `declare`: with the file's
    /// SHA-256, as striped sites state it.
    fn entry(&self, path: &str, declare: bool) -> Result<FileEntry> {
        use std::io::Read;
        let size = self.size();
        let count = size.div_ceil(FILE_CHUNK_BYTES as u64).max(1) as usize;
        let mut chain = (declare && count <= sha_chain::MAX_DECLARED_CHUNKS).then(sha_chain::Chain::new);
        let mut from: Box<dyn Read> = match self {
            NewFile::Bytes(b) => Box::new(b.as_slice()),
            NewFile::Disk(p, _) => Box::new(std::fs::File::open(p)?),
        };
        // The type and the empty file's one chunk.
        let mut entry = file_entry(path, &[]).0;
        entry.size = size;
        if size > 0 {
            entry.chunks.clear();
        }
        let mut buf = vec![0u8; FILE_CHUNK_BYTES];
        let mut left = size;
        while left > 0 {
            let n = left.min(FILE_CHUNK_BYTES as u64) as usize;
            from.read_exact(&mut buf[..n])?;
            left -= n as u64;
            entry.chunks.push(Hash::of(&buf[..n]).to_hex());
            if let Some(c) = &mut chain {
                c.push(&buf[..n], left == 0);
            }
        }
        if let Some(c) = chain {
            let (sha256, mid) = c.declare();
            entry.sha256 = Some(sha256);
            entry.sha256_mid = mid;
        }
        Ok(entry)
    }
}

/// Where the bytes of one chunk are among the new files.
struct Piece {
    file: usize,
    at: u64,
    len: usize,
}

impl Piece {
    fn read(&self, files: &[(String, NewFile)]) -> Result<Vec<u8>> {
        use std::io::{Read, Seek, SeekFrom};
        match &files[self.file].1 {
            NewFile::Bytes(b) => Ok(b[self.at as usize..self.at as usize + self.len].to_vec()),
            NewFile::Disk(p, _) => {
                let mut f = std::fs::File::open(p)?;
                f.seek(SeekFrom::Start(self.at))?;
                let mut out = vec![0u8; self.len];
                f.read_exact(&mut out)?;
                Ok(out)
            }
        }
    }
}

/// Holders of a version from a gateway's answer to an accepted push.
fn holders_of(v: &serde_json::Value) -> usize {
    v["holders"].as_u64().unwrap_or(0) as usize
}

async fn send_single(client: &reqwest::Client, url: &str, body: Vec<u8>) -> Result<usize> {
    let r = client
        .post(url)
        .header("content-type", "application/x-c0mpute-git-push")
        .body(body)
        .send()
        .await?;
    let status = r.status();
    if !status.is_success() {
        bail!("HTTP {status}: {}", r.text().await.unwrap_or_default().trim());
    }
    Ok(holders_of(&r.json().await.unwrap_or_default()))
}

/// A push sent in parts: see [`StagedHeader`].
struct StagedPush<'a> {
    header: Vec<u8>,
    files: &'a [(String, NewFile)],
    from: &'a HashMap<String, Piece>,
    total: u64,
}

impl StagedPush<'_> {
    /// Send it to one gateway. A part that fails is sent again, and a gateway
    /// that forgot the push (it restarted) is asked what it still needs.
    async fn send(&self, client: &reqwest::Client, url: &str) -> Result<usize> {
        let mut last = anyhow!("not sent");
        for attempt in 0..5u64 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_secs(2 * attempt)).await;
            }
            match self.attempt(client, url).await? {
                Ok(holders) => return Ok(holders),
                Err(e) => last = e,
            }
        }
        Err(last)
    }

    /// `Ok(Err(..))`: worth opening the push again.
    async fn attempt(&self, client: &reqwest::Client, url: &str) -> Result<Result<usize>> {
        use reqwest::StatusCode as S;
        let r = client
            .post(format!("{url}/staged"))
            .header("content-type", "application/json")
            .body(self.header.clone())
            .send()
            .await?;
        let status = r.status();
        if status == S::NOT_FOUND || status == S::METHOD_NOT_ALLOWED {
            bail!(
                "this repo is {} MiB and the gateway runs a c0mpute that takes repos up to {} MiB: it has to be updated first",
                self.total >> 20,
                MAX_SINGLE_PUSH_BYTES >> 20
            );
        }
        if !status.is_success() {
            let e = anyhow!("HTTP {status}: {}", r.text().await.unwrap_or_default().trim());
            return if status == S::BAD_GATEWAY || status == S::SERVICE_UNAVAILABLE { Ok(Err(e)) } else { Err(e) };
        }
        let open: StagedOpen = r.json().await.context("the gateway's answer")?;
        // In file order, so the disk is read forwards. What is missing there
        // and not new here, the gateway fetches from the repo's holders.
        let mut todo: Vec<&Piece> = open.missing.iter().filter_map(|h| self.from.get(h)).collect();
        todo.sort_by_key(|p| (p.file, p.at));
        let all: u64 = todo.iter().map(|p| p.len as u64).sum();
        let (mut sent, mut told) = (0u64, 0u64);
        for batch in todo.chunks((STAGED_PART_BYTES / FILE_CHUNK_BYTES).max(1)) {
            let chunks = batch.iter().map(|p| p.read(self.files)).collect::<Result<Vec<_>>>()?;
            let body = encode_chunks(&chunks);
            drop(chunks);
            let mut tries = 0u64;
            loop {
                let err = match client.post(format!("{url}/staged/{}", open.id)).body(body.clone()).send().await {
                    Ok(r) if r.status().is_success() => break,
                    Ok(r) => {
                        let status = r.status();
                        let e = anyhow!("HTTP {status}: {}", r.text().await.unwrap_or_default().trim());
                        if status == S::GONE {
                            return Ok(Err(e));
                        }
                        if !(status.is_server_error() && status != S::INSUFFICIENT_STORAGE) {
                            return Err(e);
                        }
                        e
                    }
                    Err(e) => e.into(),
                };
                tries += 1;
                if tries > 5 {
                    return Err(err);
                }
                tokio::time::sleep(Duration::from_secs(2 * tries)).await;
            }
            sent += batch.iter().map(|p| p.len as u64).sum::<u64>();
            if sent - told >= 256 * 1024 * 1024 || sent == all {
                told = sent;
                eprintln!("c0mpute: sent {} of {} MiB", sent >> 20, all >> 20);
            }
        }
        // The gateway checks and publishes in the background: ask until done.
        let mut lost = 0;
        loop {
            match client.post(format!("{url}/staged/{}/commit", open.id)).send().await {
                Ok(r) if r.status() == S::ACCEPTED => lost = 0,
                Ok(r) if r.status().is_success() => return Ok(Ok(holders_of(&r.json().await.unwrap_or_default()))),
                Ok(r) => {
                    let status = r.status();
                    let e = anyhow!("HTTP {status}: {}", r.text().await.unwrap_or_default().trim());
                    return if status == S::GONE || status == S::BAD_GATEWAY { Ok(Err(e)) } else { Err(e) };
                }
                Err(e) => {
                    lost += 1;
                    if lost > 10 {
                        return Err(e.into());
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
}

/// Phase timings on stderr when `C0MPUTE_GIT_TRACE` is set.
fn trace(msg: &str) {
    if std::env::var_os("C0MPUTE_GIT_TRACE").is_some() {
        eprintln!("c0mpute: {msg}");
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Repos a gateway knows: `(owner, repo, site_id, seq, copies)`.
pub async fn list(gw: &str) -> Result<Vec<serde_json::Value>> {
    let url = format!("{}/git/v1/repos", gw.trim_end_matches('/'));
    let v: serde_json::Value = http()
        .get(&url)
        .send()
        .await
        .with_context(|| format!("GET {url}"))?
        .json()
        .await?;
    Ok(v["repos"].as_array().cloned().unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tests run as root in CI, where writing over a read-only file works, so
    /// this checks that the file git wrote is left alone.
    #[test]
    fn a_sealed_pack_is_written_beside_the_read_only_one() {
        let dir = std::env::temp_dir().join(format!("c0-sealed-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pack = dir.join("pack-1.pack");
        std::fs::write(&pack, b"plain").unwrap();
        let mut mode = std::fs::metadata(&pack).unwrap().permissions();
        mode.set_readonly(true);
        std::fs::set_permissions(&pack, mode).unwrap();
        let sealed = write_sealed(&pack, b"sealed").unwrap();
        assert_ne!(sealed, pack);
        assert_eq!(std::fs::read(&pack).unwrap(), b"plain");
        assert_eq!(std::fs::read(&sealed).unwrap(), b"sealed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_specs() {
        let s = PushSpec::parse("+refs/heads/a:refs/heads/b").unwrap();
        assert!(s.force);
        assert_eq!(s.src, "refs/heads/a");
        let d = PushSpec::parse(":refs/heads/gone").unwrap();
        assert!(d.src.is_empty() && !d.force);
        assert!(PushSpec::parse("refs/heads/a").is_err());
        assert!(PushSpec::parse("a:HEAD").is_err());
    }

    #[test]
    fn gateways_default_and_trim() {
        assert_eq!(
            Gateways::new(Vec::new()).0,
            vec![DEFAULT_GATEWAY.to_string(), PUBLIC_GATEWAY.to_string()]
        );
        assert_eq!(
            Gateways::new(vec![" http://a:1/ ".into(), "".into()]).0,
            vec!["http://a:1".to_string()]
        );
    }
}
