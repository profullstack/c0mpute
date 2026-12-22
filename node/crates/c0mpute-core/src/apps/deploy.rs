//! The owner's side: build an image, publish it, sign the app record, hand
//! the secrets to the holders, and wait until a primary answers.
//!
//! The image never touches a registry: `docker save` → gzip → a hosting site
//! signed by the owner, so the network keeps three copies of it and any new
//! holder can load it while the owner is offline. A registry image pinned by
//! digest is the other option (`--pull`).
//!
//! The owner is the producer's account key ([`super::owner`]), so the same
//! name is the same app from any machine holding their c0mpute identity, and
//! the CLI joins the network as that key for owner-only calls. The app key
//! that encrypts state snapshots is derived from the identity per app name,
//! so every machine (and every redeploy) uses the same one and the network
//! can still read old snapshots.
//!
//! Secret env values live on the machine they were set on, in
//! `<data_dir>/apps/owner/<name>.json` (mode 0600), and sealed on the
//! holders; they are set again on another machine before deploying from it.
//! An app deployed under a machine key (before the account key) keeps its
//! random app key in that file, and its id, until `--move`.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use super::owner::{self, AppOwner, KeyChoice, OwnerKind, Unlock};
use super::record::{AppRecord, AppSpec, ImageSource};
use super::snapshot::AppSecrets;
use super::{Apps, Options};
use crate::hosting::{self, Hosting, site};

/// Where the image comes from.
#[derive(Clone, Debug)]
pub enum Source {
    /// `docker build` this directory (it needs a Dockerfile).
    Build(PathBuf),
    /// An image already in the local docker.
    Local(String),
    /// A registry image pinned by digest; holders pull it themselves.
    Pull(String),
}

#[derive(Clone, Debug)]
pub struct DeployOptions {
    pub name: String,
    pub source: Source,
    pub port: u16,
    pub health_path: String,
    pub env: BTreeMap<String, String>,
    pub state_path: Option<String>,
    pub snapshot_secs: u32,
    pub memory_mb: u32,
    pub millicpus: u32,
    pub replicas: u8,
    pub domains: Vec<String>,
    /// Peer ids allowed to hold the app. Empty keeps the list the app
    /// already has (a first deploy: any apps node), see [`deploy_hosts`].
    pub hosts: Vec<String>,
    /// Any apps node may hold it (`--any`): clears a list the app has.
    pub any_host: bool,
    pub wait: Duration,
    /// Which key signs (`--key`).
    pub key: KeyChoice,
    /// Hand an app owned by this machine's key to the account key (`--move`).
    pub moving: bool,
}

/// What the owner keeps per app.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct OwnerState {
    #[serde(default)]
    pub secrets: Option<AppSecrets>,
    #[serde(default)]
    pub record: Option<AppRecord>,
}

pub fn owner_dir() -> PathBuf {
    crate::config::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("apps")
        .join("owner")
}

fn owner_path(name: &str) -> PathBuf {
    owner_dir().join(format!("{name}.json"))
}

/// The machine-owned app a `--move` left running (an app name has no '.').
fn legacy_path(name: &str) -> PathBuf {
    owner_dir().join(format!("{name}.machine.json"))
}

fn load_state(path: &Path) -> OwnerState {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

pub fn load_owner(name: &str) -> OwnerState {
    load_state(&owner_path(name))
}

/// What this machine kept of the machine-owned app named `name` after it
/// was moved to the account key (empty once that app is destroyed).
pub fn load_legacy(name: &str) -> OwnerState {
    load_state(&legacy_path(name))
}

fn save_legacy(name: &str, st: &OwnerState) -> Result<()> {
    std::fs::create_dir_all(owner_dir())?;
    super::write_private(&legacy_path(name), &serde_json::to_vec_pretty(st)?)?;
    Ok(())
}

/// The secrets a deploy by `owner` hands to holders, updating `st` to match.
/// An account owner's app key is derived from the identity (the same on
/// every machine); a machine owner's is random and kept in `st`. The secret
/// env is whatever this machine has set.
fn plan_secrets(st: &mut OwnerState, owner: &AppOwner, name: &str, has_state: bool) -> Option<AppSecrets> {
    match owner.app_key(name) {
        Some(app_key) => {
            let env = st.secrets.take().map(|s| s.env).unwrap_or_default();
            if has_state || !env.is_empty() {
                st.secrets = Some(AppSecrets { app_key, env });
            }
        }
        // The app key outlives every deploy; secrets are whatever is set now.
        None if has_state && st.secrets.is_none() => {
            st.secrets = Some(AppSecrets::generate(BTreeMap::new()));
        }
        None => {}
    }
    st.secrets.clone().filter(|s| has_state || !s.env.is_empty())
}

/// Would deploying `ours` drop secret env the live app `live` has? True when
/// the live record names sealed secrets that are not the ones this machine
/// would send and this machine has no secret env of its own to send: they
/// were set on another machine and cannot be read back from the network.
fn drops_live_secrets(live: &AppRecord, ours: Option<&AppSecrets>, bare: &AppSecrets) -> bool {
    let Some(live_hash) = live.secrets_hash.as_deref() else {
        return false;
    };
    let has_env = ours.is_some_and(|s| !s.env.is_empty());
    !live.deleted && !has_env && live_hash != bare.hash()
}

pub fn save_owner(name: &str, st: &OwnerState) -> Result<()> {
    std::fs::create_dir_all(owner_dir())?;
    super::write_private(&owner_path(name), &serde_json::to_vec_pretty(st)?)?;
    Ok(())
}

/// Set (Some) or remove (None) a secret; takes effect on the next deploy.
pub fn set_secret(name: &str, key: &str, value: Option<&str>) -> Result<()> {
    if !site::valid_name(name) {
        bail!("app name must be 1-63 of a-z, 0-9 and '-'");
    }
    if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        bail!("secret names are letters, digits and '_'");
    }
    let mut st = load_owner(name);
    let s = st
        .secrets
        .get_or_insert_with(|| AppSecrets::generate(BTreeMap::new()));
    match value {
        Some(v) => s.env.insert(key.to_string(), v.to_string()),
        None => s.env.remove(key),
    };
    save_owner(name, &st)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn docker_status(args: &[&str]) -> Result<()> {
    let st = crate::container::command()
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::inherit())
        .stderr(std::process::Stdio::inherit())
        .status()
        .await
        .context("run docker (is it installed?)")?;
    if !st.success() {
        bail!("docker {} failed", args.first().unwrap_or(&""));
    }
    Ok(())
}

/// `docker save` an image, gzipped, into `dir/image.tar.gz`.
async fn save_image(tag: &str, dir: &Path) -> Result<u64> {
    let out = crate::container::command()
        .args(["save", tag])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::inherit())
        .output()
        .await
        .context("docker save")?;
    if !out.status.success() {
        bail!("docker save {tag} failed");
    }
    let path = dir.join("image.tar.gz");
    let f = std::fs::File::create(&path)?;
    let mut gz = flate2::write::GzEncoder::new(f, flate2::Compression::default());
    gz.write_all(&out.stdout)?;
    gz.finish()?;
    Ok(std::fs::metadata(&path)?.len())
}

/// Join the network as the owner (no app hosting), with hosting and apps.
///
/// Holders take sealed secrets and log requests only from the owner's
/// libp2p peer, so an account owner joins *as* the account key: the same
/// peer from every machine holding the identity, with nothing changed on
/// the holders. A machine owner joins as this machine's buyer identity.
pub async fn owner_node(owner: &AppOwner) -> Result<(crate::Supervisor, Hosting, Apps)> {
    let supervisor = match owner.kind {
        OwnerKind::Machine => crate::Supervisor::boot_buyer(crate::Config::default()).await?,
        OwnerKind::Account => {
            let dir = crate::config::data_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join("apps")
                .join("account-node");
            crate::Supervisor::boot_with_keypair(crate::Config::default(), dir, owner.keypair.clone()).await?
        }
    };
    // Capability ads: how the owner finds apps nodes to dial.
    supervisor.registry.run(supervisor.libp2p.clone());
    let h = Hosting::start(
        supervisor.libp2p.clone(),
        supervisor.store.clone(),
        hosting::Options::default(),
    )
    .await?;
    let a = Apps::start(
        supervisor.libp2p.clone(),
        supervisor.store.clone(),
        Options {
            hosting: Some(h.clone()),
            registry: Some(supervisor.registry.clone()),
            ..Default::default()
        },
    )
    .await?;
    // Let the swarm reach peers before the first gossip.
    tokio::time::sleep(Duration::from_secs(5)).await;
    Ok((supervisor, h, a))
}

/// Deploy (or redeploy) an app and wait until it answers. `unlock` opens the
/// c0mpute identity when the account key is needed.
pub async fn deploy(opts: DeployOptions, unlock: Unlock<'_>) -> Result<AppRecord> {
    if !site::valid_name(&opts.name) || opts.name.len() > 59 {
        bail!("app name must be 1-59 of a-z, 0-9 and '-'");
    }
    let mut st = load_owner(&opts.name);
    let owner = owner::choose(
        &opts.name,
        opts.key,
        opts.moving,
        st.record.as_ref(),
        AppOwner::machine()?,
        unlock,
    )?;
    // A move: the machine-owned app is set aside (it keeps running under its
    // own id until it is destroyed) and its secret env carries over.
    let first_here = st.record.is_none();
    let prev_here = st.record.clone();
    let moved_from = st.record.take().filter(|r| !owner.owns(r));
    let legacy = moved_from.as_ref().map(|r| OwnerState {
        secrets: st.secrets.clone(),
        record: Some(r.clone()),
    });
    let keypair = &owner.keypair;
    let seq = now_ms();
    let secrets = plan_secrets(&mut st, &owner, &opts.name, opts.state_path.is_some());

    let (_sup, h, apps) = owner_node(&owner).await?;
    // A redeploy keeps the host list the app has (narrowed earlier with
    // `apps hosts`, perhaps from another machine) unless this one names
    // hosts or asks for any: a rebuild must not move the app by accident.
    let hosts = if opts.any_host || !opts.hosts.is_empty() {
        deploy_hosts(&opts.hosts, opts.any_host, None)
    } else {
        let id = owner.app_id(&opts.name);
        let live = apps.lookup_record(&id).await;
        let prev = newest(live.into_iter().chain(prev_here), &id).or_else(|| moved_from.clone());
        let hosts = deploy_hosts(&opts.hosts, false, prev.as_ref());
        if !hosts.is_empty() {
            eprintln!(
                "note: keeping the host list {} already has ({} peer(s)); pass --host to replace it or --any to let any apps node hold it",
                opts.name,
                hosts.len()
            );
        }
        hosts
    };
    // Deploying an account-owned app from a machine that never deployed it:
    // never quietly drop the secret env another machine set.
    if first_here
        && let Some(app_key) = owner.app_key(&opts.name)
        && let Some(live) = apps.lookup_record(&owner.app_id(&opts.name)).await
    {
        let bare = AppSecrets { app_key, env: BTreeMap::new() };
        if drops_live_secrets(&live, secrets.as_ref(), &bare) {
            bail!(
                "{} ({}) is live with secrets that were set on another machine, and none are set here. \
                 Secret values cannot be read back from the network: set them on this machine first \
                 (`c0mpute apps secrets set {} KEY=VALUE ...`), then deploy; what is set here replaces them",
                opts.name,
                live.app_id,
                opts.name
            );
        }
        if live.secrets_hash.is_some() && live.secrets_hash != secrets.as_ref().map(|s| s.hash()) && !live.deleted {
            eprintln!(
                "note: the secrets set on this machine differ from the ones {} runs with; these replace them",
                opts.name
            );
        }
    }
    let mut image_site: Option<site::SiteRecord> = None;
    let image = match &opts.source {
        Source::Pull(reference) => ImageSource::Pull {
            reference: reference.clone(),
        },
        Source::Build(_) | Source::Local(_) => {
            let tag = format!("c0mpute-app/{}:{}", opts.name, seq);
            match &opts.source {
                Source::Build(dir) => {
                    eprintln!("building {} ...", dir.display());
                    docker_status(&["build", "--tag", &tag, &dir.display().to_string()]).await?;
                }
                Source::Local(img) => docker_status(&["tag", img, &tag]).await?,
                Source::Pull(_) => unreachable!(),
            }
            let tmp = std::env::temp_dir().join(format!("c0mpute-deploy-{}-{seq}", opts.name));
            std::fs::create_dir_all(&tmp)?;
            let size = save_image(&tag, &tmp).await?;
            if size > site::MAX_SMALL_SITE_BYTES {
                let _ = std::fs::remove_dir_all(&tmp);
                bail!(
                    "the image is {} MiB gzipped; the limit is {} MiB (use a slim base image, or --pull a pinned registry image)",
                    size >> 20,
                    site::MAX_SMALL_SITE_BYTES >> 20
                );
            }
            let site_name = format!("app-{}", opts.name);
            let built = site::build_from_dir(&tmp, &site_name)?;
            let _ = std::fs::remove_dir_all(&tmp);
            let manifest = built.manifest_hash();
            let rec = site::SiteRecord::sign(
                keypair,
                &site_name,
                &manifest,
                seq,
                built.manifest.total_bytes(),
                vec![],
            )?;
            h.publish_site(&built, rec.clone()).await?;
            eprintln!(
                "image {tag} ({} MiB gzipped) published as site {}",
                size >> 20,
                rec.site_id
            );
            image_site = Some(rec.clone());
            ImageSource::Site {
                site_id: rec.site_id,
                manifest: manifest.to_hex(),
                file: "image.tar.gz".into(),
                tag,
            }
        }
    };

    let spec = AppSpec {
        name: opts.name.clone(),
        image,
        port: opts.port,
        health_path: opts.health_path.clone(),
        env: opts.env.clone(),
        secrets_hash: secrets.as_ref().map(|s| s.hash()),
        state_path: opts.state_path.clone(),
        snapshot_secs: opts.snapshot_secs,
        memory_mb: opts.memory_mb,
        millicpus: opts.millicpus,
        replicas: opts.replicas,
        domains: opts.domains.clone(),
        hosts,
    };
    let rec = AppRecord::sign(keypair, spec, seq)?;
    if let Some(s) = &secrets {
        apps.own_secrets(&rec.app_id, s.clone()).await;
    }
    st.record = Some(rec.clone());
    if let Some(l) = &legacy {
        save_legacy(&opts.name, l)?;
    }
    save_owner(&opts.name, &st)?;
    apps.publish_record(rec.clone()).await?;
    eprintln!(
        "app {} is {} (seq {}), owned by {} ({}…)",
        rec.name,
        rec.app_id,
        rec.seq,
        owner.kind.label(),
        &rec.owner[..12.min(rec.owner.len())]
    );

    let up = wait_until_up(&apps, Some(&h), image_site.as_ref(), &rec, opts.wait).await;
    if let Some(old) = moved_from {
        retire_moved(&apps, &old, &rec, up).await;
    }
    Ok(rec)
}

/// After a `--move`: take the machine-owned app down, unless that would
/// lose something. State does not follow an app to a new id, and an app
/// that is not up yet has nothing to take over, so then the old one is left
/// running for the owner to delete (`apps destroy <name> --key machine`).
async fn retire_moved(apps: &Apps, old: &AppRecord, new: &AppRecord, up: bool) {
    let name = &new.name;
    eprintln!(
        "moved: {name} is now {} under your account key (was {}). Repoint its custom domains: \
         TXT _c0mpute-app.<domain> = \"app={}\". Node operators that list owner keys need the new one: {}",
        new.app_id, old.app_id, new.app_id, new.owner
    );
    let keep = if old.state_path.is_some() {
        Some("it holds state, and state does not move to a new app id by itself: copy your data over first")
    } else if !up {
        Some("the new app is not answering yet")
    } else {
        None
    };
    if let Some(why) = keep {
        eprintln!(
            "the old app {} is still running ({why}). When you are done with it: \
             `c0mpute apps destroy {name} --key machine --yes`",
            old.app_id
        );
        return;
    }
    let tomb = hosting::publisher_keypair().and_then(|k| AppRecord::tombstone(&k, old, now_ms()));
    match tomb {
        Ok(tomb) => {
            for _ in 0..3 {
                let _ = apps.publish_record(tomb.clone()).await;
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
            let _ = std::fs::remove_file(legacy_path(name));
            eprintln!("the old app {} is deleted", old.app_id);
        }
        Err(e) => eprintln!(
            "could not delete the old app {} ({e:#}); run `c0mpute apps destroy {name} --key machine --yes`",
            old.app_id
        ),
    }
}

/// Keep gossiping (records, secrets, the image) until a primary is healthy
/// on the current version with every copy in place, or `wait` passes.
/// Returns whether a healthy primary answered on this version.
pub async fn wait_until_up(
    apps: &Apps,
    h: Option<&Hosting>,
    site: Option<&site::SiteRecord>,
    rec: &AppRecord,
    wait: Duration,
) -> bool {
    let started = Instant::now();
    let mut last = String::new();
    let mut last_gossip = Instant::now();
    while started.elapsed() < wait {
        tokio::time::sleep(Duration::from_secs(3)).await;
        apps.tick().await;
        if last_gossip.elapsed() > Duration::from_secs(15) {
            last_gossip = Instant::now();
            apps.publish_record(rec.clone()).await.ok();
            if let (Some(h), Some(s)) = (h, site) {
                h.regossip(s).await;
            }
        }
        let view = apps.live_view().await;
        let info = apps.info(rec, &view).await;
        let current = info
            .primary
            .as_ref()
            .and_then(|p| view.get(p))
            .and_then(|n| n.apps.get(&rec.app_id))
            .map(|a| a.seq == rec.seq)
            .unwrap_or(false);
        let elsewhere = image_elsewhere(apps, h, site).await;
        let image_copies = match (h, site) {
            (Some(h), Some(s)) => format!(
                ", image {}/3 copies ({} besides this machine)",
                h.holders(&s.site_id).await.len(),
                elsewhere.unwrap_or(0)
            ),
            _ => String::new(),
        };
        let with_secrets = info.holder_states.iter().filter(|s| s.has_secrets).count();
        let line = format!(
            "  holders {}/{} ({} with the secrets), primary {}{}{}",
            info.holders.len(),
            rec.replicas,
            with_secrets,
            info.primary.as_deref().map(short).unwrap_or("none yet"),
            if info.healthy && current {
                " (healthy)"
            } else {
                ""
            },
            image_copies
        );
        if line != last {
            eprintln!("{line}");
            last = line;
        }
        // Done once it answers with every copy in place, every holder has the
        // secrets and the image lives on a node other than this one (the CLI
        // exits; until then holders fetch it from here only).
        let complete = info.holders.len() >= rec.replicas as usize
            && with_secrets >= info.holders.len()
            && elsewhere.is_none_or(|n| n > 0);
        if info.healthy && current && (complete || started.elapsed() > wait / 2) {
            eprintln!("up: /a/{}/ on any gateway", rec.app_id);
            finish_handoff(apps, h, site, rec).await;
            return true;
        }
    }
    eprintln!(
        "still converging after {} s; the network keeps going without this machine",
        wait.as_secs()
    );
    finish_handoff(apps, h, site, rec).await;
    false
}

/// Nodes other than this one holding the image site: `None` for an image
/// pulled from a registry (nothing to hand over).
async fn image_elsewhere(apps: &Apps, h: Option<&Hosting>, site: Option<&site::SiteRecord>) -> Option<usize> {
    let (h, s) = (h?, site?);
    Some(h.holders(&s.site_id).await.iter().filter(|p| *p != apps.peer_id()).count())
}

/// What still depends on this machine after the CLI exits, as warnings.
fn handoff_problems(states: &[super::HolderState], image_elsewhere: Option<usize>, name: &str) -> Vec<String> {
    let mut out = Vec::new();
    if states.is_empty() {
        out.push("no node holds the app yet".to_string());
    }
    let lacking: Vec<&str> = states
        .iter()
        .filter(|s| !s.has_secrets)
        .map(|s| short(&s.peer))
        .collect();
    if !lacking.is_empty() {
        out.push(format!(
            "holder(s) {} have not received the secrets yet; they cannot run {name} until they do (`c0mpute apps reseal {name}` hands them over again)",
            lacking.join(", ")
        ));
    }
    if image_elsewhere == Some(0) {
        out.push("no node besides this machine holds the image yet: holders that have not loaded it can only fetch it from here".to_string());
    }
    out
}

/// Before the CLI exits: one last seal (straight to each holder) to every
/// holder still lacking the secrets, then say loudly what still depends on
/// this machine. Never a silent success: an app whose only holder never got
/// its secrets or image stayed down for an hour this way.
pub async fn finish_handoff(apps: &Apps, h: Option<&Hosting>, site: Option<&site::SiteRecord>, rec: &AppRecord) -> Vec<String> {
    let sealed = apps.seal_now(&rec.app_id).await;
    if !sealed.is_empty() {
        eprintln!("  sealing the secrets to {} holder(s) that lack them ...", sealed.len());
        // Give the holders a few announcements to say they have them.
        for _ in 0..6 {
            tokio::time::sleep(Duration::from_secs(5)).await;
            apps.tick().await;
            if apps.holder_states(rec).await.iter().all(|s| s.has_secrets) {
                break;
            }
        }
    }
    let states = apps.holder_states(rec).await;
    let problems = handoff_problems(&states, image_elsewhere(apps, h, site).await, &rec.name);
    if !problems.is_empty() {
        eprintln!("WARNING: {} ({}) still depends on this machine:", rec.name, rec.app_id);
        for p in &problems {
            eprintln!("WARNING:   {p}");
        }
        eprintln!(
            "WARNING: a c0mpute worker running on this machine keeps handing over the secrets and the image \
             (it reads {}); without one, run `c0mpute apps reseal {}` later or deploy again",
            owner_dir().display(),
            rec.name
        );
    }
    problems
}

/// What `apps reseal` did.
#[derive(Clone, Debug)]
pub struct ResealOutcome {
    pub app_id: String,
    pub holders: Vec<super::HolderState>,
    /// Holders it sealed to.
    pub sealed: Vec<String>,
}

/// Owner only: push the current secrets to every holder of the app that
/// lacks them, now, from this machine (its owner file, or the identity's
/// derived app key). For a holder that lost or never got them; no redeploy,
/// no new version.
pub async fn reseal(app: &str, key: KeyChoice, wait: Duration, unlock: Unlock<'_>) -> Result<ResealOutcome> {
    let named = site::valid_name(app) && !super::record::valid_app_id(app);
    let st = if named { load_owner(app) } else { OwnerState::default() };
    let legacy = if named { load_legacy(app) } else { OwnerState::default() };
    let (owner, id) = owner::resolve(app, key, st.record.as_ref(), legacy.record.as_ref(), AppOwner::machine()?, unlock)?;
    let (_sup, _h, apps) = owner_node(&owner).await?;
    let rec = newest(apps.lookup_record(&id).await.into_iter().chain(st.record.clone()).chain(legacy.record.clone()), &id)
        .with_context(|| format!("no record for {app} ({id}) on the network or on this machine"))?;
    require_owner(&rec, &owner)?;
    let Some(want) = rec.secrets_hash.clone() else {
        bail!("{} ({id}) has no sealed secrets: nothing to hand over", rec.name);
    };
    let file = if legacy.record.as_ref().is_some_and(|r| r.app_id == id) { &legacy } else { &st };
    let secrets = secrets_for(&rec, file, &owner).with_context(|| {
        format!(
            "the secrets {} runs with (hash {}…) are not on this machine: run this where they were set, or set them here and deploy",
            rec.name,
            &want[..12.min(want.len())]
        )
    })?;
    apps.publish_record(rec.clone()).await?;
    apps.own_secrets(&rec.app_id, secrets).await;
    let started = Instant::now();
    let mut sealed: Vec<String> = Vec::new();
    loop {
        apps.tick().await;
        for p in apps.seal_now(&rec.app_id).await {
            if !sealed.contains(&p) {
                eprintln!("  sealing to {p}");
                sealed.push(p);
            }
        }
        let states = apps.holder_states(&rec).await;
        if (!states.is_empty() && states.iter().all(|s| s.has_secrets)) || started.elapsed() >= wait {
            return Ok(ResealOutcome { app_id: rec.app_id.clone(), holders: states, sealed });
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

fn short(p: &str) -> &str {
    &p[p.len().saturating_sub(8)..]
}

/// Delete an app: a signed tombstone, gossiped for a while. With the
/// account key this works from any machine holding the identity: the record
/// to tombstone is fetched from the network when this machine has none.
pub async fn destroy(name: &str, key: KeyChoice, unlock: Unlock<'_>) -> Result<String> {
    if !site::valid_name(name) {
        bail!("app name must be 1-63 of a-z, 0-9 and '-'");
    }
    let machine = AppOwner::machine()?;
    let current = load_owner(name).record;
    let legacy_rec = load_legacy(name).record.filter(|r| machine.owns(r));
    if key == KeyChoice::Auto && current.is_none() && legacy_rec.is_some() {
        bail!(
            "the only app named {name} deployed from here is the machine-owned one a --move left running: \
             pass --key machine to delete it"
        );
    }
    let (owner, app_id) = owner::resolve(name, key, current.as_ref(), legacy_rec.as_ref(), machine, unlock)?;
    // The file that goes with the app being deleted.
    let (prev, file) = match (legacy_rec, current) {
        (Some(r), _) if r.app_id == app_id => (Some(r), Some(legacy_path(name))),
        (_, Some(r)) if r.app_id == app_id => (Some(r), Some(owner_path(name))),
        _ => (None, None),
    };
    let (_sup, _h, apps) = owner_node(&owner).await?;
    let prev = match prev {
        Some(r) => r,
        None => apps
            .lookup_record(&app_id)
            .await
            .filter(|r| !r.deleted && owner.owns(r))
            .with_context(|| {
                format!(
                    "no live app named {name} is owned by {} ({app_id}), and none was deployed under that \
                     name from this machine",
                    owner.kind.label()
                )
            })?,
    };
    let tomb = AppRecord::tombstone(&owner.keypair, &prev, now_ms())?;
    for _ in 0..6 {
        apps.publish_record(tomb.clone()).await?;
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
    if let Some(f) = file {
        let _ = std::fs::remove_file(f);
    }
    Ok(tomb.app_id)
}

/// Owner: read the primary's logs. Holders answer the owner's peer only, so
/// the node joins as the key that owns the app ([`owner_node`]).
pub async fn logs(name_or_id: &str, tail: u32, key: KeyChoice, unlock: Unlock<'_>) -> Result<String> {
    let st = load_owner(name_or_id);
    let legacy = load_legacy(name_or_id);
    let (owner, id) = owner::resolve(
        name_or_id,
        key,
        st.record.as_ref(),
        legacy.record.as_ref(),
        AppOwner::machine()?,
        unlock,
    )?;
    let (_sup, _h, apps) = owner_node(&owner).await?;
    // Hear at least one round of node announcements first.
    let started = Instant::now();
    loop {
        match apps.logs(&id, tail).await {
            Ok(text) => return Ok(text),
            Err(e) if started.elapsed() > Duration::from_secs(40) => {
                // Say so when the refusal is about who is asking.
                return match apps.record(&id).await {
                    Some(r) if !owner.owns(&r) => Err(e.context(format!(
                        "{} ({id}) is owned by another key ({}…), not {} ({}…): only its owner reads its logs \
                         (--key account|machine picks the key)",
                        r.name,
                        &r.owner[..12.min(r.owner.len())],
                        owner.kind.label(),
                        &owner.owner_hex[..12.min(owner.owner_hex.len())]
                    ))),
                    _ => Err(e),
                };
            }
            Err(_) => tokio::time::sleep(Duration::from_secs(4)).await,
        }
    }
}

/// The app id `name_or_id` means on this machine, for read-only lookups
/// (`apps status`): what was deployed from here, else an id as given, else
/// the id the name has under the account key when the identity opens.
pub fn app_id_of(name_or_id: &str, unlock: Unlock<'_>) -> String {
    if let Some(r) = load_owner(name_or_id).record {
        return r.app_id;
    }
    if super::record::valid_app_id(name_or_id) || !site::valid_name(name_or_id) {
        return name_or_id.to_string();
    }
    match unlock() {
        Ok(Ok(k)) => AppOwner::account(k)
            .map(|a| a.app_id(name_or_id))
            .unwrap_or_else(|_| name_or_id.to_string()),
        _ => name_or_id.to_string(),
    }
}

/// How `apps hosts` changes an app's host allowlist.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HostsEdit {
    /// Replace the list with these peers (then `remove` and `add` apply).
    pub set: Option<Vec<String>>,
    pub add: Vec<String>,
    pub remove: Vec<String>,
    /// Clear the list: any apps node may hold the app.
    pub any: bool,
}

impl HostsEdit {
    pub fn is_empty(&self) -> bool {
        self.set.is_none() && self.add.is_empty() && self.remove.is_empty() && !self.any
    }
}

/// The host list `edit` makes of `current`: `--set` replaces it, then
/// `--remove` drops peers and `--add` appends them, keeping order and each
/// peer once. An empty result means "any apps node", so it takes `--any`.
pub fn edit_hosts(current: &[String], edit: &HostsEdit) -> Result<Vec<String>> {
    let given = edit
        .set
        .iter()
        .flatten()
        .chain(&edit.add)
        .chain(&edit.remove);
    for p in given {
        if !site::valid_peer_id(p) {
            bail!("{p:?} is not a peer id (12D3KooW...)");
        }
    }
    if edit.any {
        if edit.set.is_some() || !edit.add.is_empty() || !edit.remove.is_empty() {
            bail!("--any clears the host list: it does not go with --set, --add or --remove");
        }
        return Ok(vec![]);
    }
    let mut out: Vec<String> = vec![];
    let base = edit.set.as_deref().unwrap_or(current);
    for p in base.iter().chain(&edit.add) {
        if !edit.remove.contains(p) && !out.contains(p) {
            out.push(p.clone());
        }
    }
    if out.is_empty() {
        bail!(
            "that leaves no hosts, and an empty list means any apps node may hold the app (and receive its \
             secrets): pass --any if that is what you mean"
        );
    }
    if out.len() > super::record::MAX_HOSTS {
        bail!("at most {} hosts", super::record::MAX_HOSTS);
    }
    Ok(out)
}

/// Refuse to touch an app `owner` does not own, saying whose it is.
fn require_owner(rec: &AppRecord, owner: &AppOwner) -> Result<()> {
    if !owner.owns(rec) {
        bail!(
            "{} ({}) is owned by another key ({}…), not {} ({}…): only its owner can change its hosts \
             (--key account|machine picks the key)",
            rec.name,
            rec.app_id,
            &rec.owner[..12.min(rec.owner.len())],
            owner.kind.label(),
            &owner.owner_hex[..12.min(owner.owner_hex.len())]
        );
    }
    if rec.deleted {
        bail!("{} ({}) is deleted", rec.name, rec.app_id);
    }
    Ok(())
}

/// The host list a deploy signs: none with `any` (any apps node), else the
/// hosts asked for, else the ones the app's current record has (`prev`; a
/// deleted app has none to keep). Before this a deploy without `--host`
/// signed an empty list and so widened a narrowed app to every node.
pub fn deploy_hosts(asked: &[String], any: bool, prev: Option<&AppRecord>) -> Vec<String> {
    if any {
        return Vec::new();
    }
    if !asked.is_empty() {
        return asked.to_vec();
    }
    prev.filter(|r| !r.deleted).map(|r| r.hosts.clone()).unwrap_or_default()
}

/// The newest of the records that verify (the gateway's and this machine's).
fn newest(candidates: impl IntoIterator<Item = AppRecord>, app_id: &str) -> Option<AppRecord> {
    candidates
        .into_iter()
        .filter(|r| r.app_id == app_id && r.verify())
        .max_by_key(|r| r.seq)
}

/// The sealed secrets this machine can hand to new hosts: the ones kept in
/// its owner file, or (account key, state but no secret env) the derived
/// app key alone, whichever matches the record's hash.
fn secrets_for(rec: &AppRecord, st: &OwnerState, owner: &AppOwner) -> Option<AppSecrets> {
    let want = rec.secrets_hash.as_deref()?;
    let derived = owner.app_key(&rec.name).map(|app_key| AppSecrets {
        app_key,
        env: BTreeMap::new(),
    });
    st.secrets
        .clone()
        .into_iter()
        .chain(derived)
        .find(|s| s.hash() == want)
}

#[derive(Clone, Debug)]
pub struct HostsOptions {
    /// App name (deployed from here, or under the account key) or app id.
    pub app: String,
    pub edit: HostsEdit,
    pub replicas: Option<u8>,
    /// Gateway the current record is read from (and the new one posted to).
    pub gateway: String,
    pub key: KeyChoice,
    pub wait: Duration,
    /// Publish the new list at once, without first getting the app's state
    /// onto a host of the new list ([`hosts_plan`]). An app that keeps state
    /// can lose it this way.
    pub no_wait: bool,
}

/// How `apps hosts` gets an app from one host list to another.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostsPlan {
    /// Publish the new list: nothing can be lost by it.
    Direct,
    /// The primary is leaving and the app keeps state. First publish a list
    /// with the old holders and the new hosts (and room for both in
    /// `replicas`), wait until a host of the new list holds the primary's
    /// snapshot ([`handover_ready`]), and only then publish the new list.
    Handover { hosts: Vec<String>, replicas: u8 },
}

/// Decide how to move `prev` to `final_hosts` with `final_replicas` copies,
/// given who holds the app now (`holders`) and who runs it (`primary`).
///
/// A new host that never held the app knows nothing of the old holders once
/// they are off the list: it used to start the app empty while the old
/// primary, taken off the list, dropped the only copy of the state (#896).
/// So the list is never changed under a running stateful primary in one
/// step. Every node already understands the two records this makes; no node
/// has to be new for it to work.
pub fn hosts_plan(prev: &AppRecord, final_hosts: &[String], final_replicas: u8, holders: &[String], primary: Option<&str>) -> HostsPlan {
    use super::record::{MAX_REPLICAS, MIN_REPLICAS};
    let listed = |p: &str| final_hosts.is_empty() || final_hosts.iter().any(|h| h == p);
    let Some(primary) = primary else {
        return HostsPlan::Direct;
    };
    if prev.state_path.is_none() || listed(primary) {
        return HostsPlan::Direct;
    }
    let mut hosts: Vec<String> = final_hosts.to_vec();
    for h in holders {
        if !hosts.contains(h) {
            hosts.push(h.clone());
        }
    }
    if !hosts.iter().any(|h| h == primary) {
        hosts.push(primary.to_string());
    }
    // Room for every copy there is now, plus the listed hosts still to come
    // (at least one: the state has to land on the new list).
    let want = final_hosts.len().min(final_replicas as usize);
    let have = holders.iter().filter(|h| listed(h)).count();
    let need = want.saturating_sub(have).max(usize::from(have == 0));
    let copies = holders.len().max(1) + need;
    let replicas = copies.clamp(MIN_REPLICAS as usize, MAX_REPLICAS as usize) as u8;
    HostsPlan::Handover { hosts, replicas }
}

/// The host of the new list (`final_hosts`) that could take the app over
/// without losing anything, if there is one yet: it holds version `seq`
/// with the image loaded and the secrets, and a snapshot at least as new as
/// `target` (the primary's newest when the handover began).
pub fn handover_ready<'a>(final_hosts: &[String], target: Option<(u64, u64)>, seq: u64, states: &'a [super::HolderState]) -> Option<&'a str> {
    states
        .iter()
        .find(|h| {
            final_hosts.iter().any(|f| *f == h.peer)
                && h.seq == seq
                && h.ready
                && h.has_secrets
                && h.snapshot.is_some_and(|s| target.is_none_or(|t| s >= t))
        })
        .map(|h| h.peer.as_str())
}

/// One line on where a handover stands, for the person waiting on it.
fn handover_progress(final_hosts: &[String], target: Option<(u64, u64)>, states: &[super::HolderState]) -> String {
    let short = |p: &str| p[p.len().saturating_sub(8)..].to_string();
    let parts: Vec<String> = final_hosts
        .iter()
        .map(|f| match states.iter().find(|h| h.peer == *f) {
            None => format!("{} has not taken a copy yet", short(f)),
            Some(h) => match (&h.snapshot_error, h.snapshot) {
                (Some(e), _) => format!("{} cannot take snapshots: {e}", short(f)),
                (None, Some((e, n))) => format!(
                    "{} has snapshot {e}/{n}{}{}",
                    short(f),
                    if h.ready { "" } else { ", image loading" },
                    if h.has_secrets { "" } else { ", no secrets yet" }
                ),
                (None, None) => format!("{} holds a copy, no snapshot yet", short(f)),
            },
        })
        .collect();
    let want = match target {
        Some((e, n)) => format!("{e}/{n}"),
        None => "the primary's first".to_string(),
    };
    format!("  waiting for snapshot {want} on a new host: {}", parts.join("; "))
}

/// What `apps hosts` did.
#[derive(Clone, Debug)]
pub struct HostsOutcome {
    pub before: AppRecord,
    pub after: AppRecord,
    /// The new record was published (false: nothing to change).
    pub changed: bool,
    /// This machine sealed the secrets to new hosts itself.
    pub sealed_here: bool,
    pub up: bool,
}

/// Publish one owner-signed record of `apps hosts`: this machine's owner
/// file, gossip, and the gateway (which takes any owner-signed record too).
async fn publish_hosts_record(
    apps: &Apps,
    http: &reqwest::Client,
    gateway: &str,
    saved_here: bool,
    st: &mut OwnerState,
    rec: &AppRecord,
) -> Result<()> {
    if saved_here {
        st.record = Some(rec.clone());
        save_owner(&rec.name, st)?;
    }
    apps.publish_record(rec.clone()).await?;
    if let Ok(r) = http
        .post(format!("{gateway}/apps/v1/records"))
        .json(rec)
        .send()
        .await
        && !r.status().is_success()
    {
        eprintln!("note: the gateway refused the record ({}); gossip carries it", r.status());
    }
    Ok(())
}

/// Change where an app may run (and optionally how many copies) without
/// rebuilding or uploading anything: the live record re-signed with a new
/// host list and a higher seq, published the way `deploy` publishes.
///
/// Secrets: holders keep theirs (the hash does not change) and any holder
/// hands them to a newcomer, so a new host gets them as long as one current
/// holder stays on the list. This machine also seals them itself when it
/// holds them (deployed from here).
pub async fn hosts(opts: HostsOptions, unlock: Unlock<'_>) -> Result<HostsOutcome> {
    if opts.edit.is_empty() && opts.replicas.is_none() {
        bail!("nothing to change: give --set, --add, --remove, --any or --replicas");
    }
    let named = site::valid_name(&opts.app) && !super::record::valid_app_id(&opts.app);
    let mut st = if named { load_owner(&opts.app) } else { OwnerState::default() };
    let legacy = if named { load_legacy(&opts.app) } else { OwnerState::default() };
    let (owner, id) = owner::resolve(
        &opts.app,
        opts.key,
        st.record.as_ref(),
        legacy.record.as_ref(),
        AppOwner::machine()?,
        unlock,
    )?;
    let gateway = opts.gateway.trim_end_matches('/').to_string();
    let url = format!("{gateway}/apps/v1/apps/{id}");
    let http = reqwest::Client::builder().timeout(Duration::from_secs(20)).build()?;
    let live: Option<AppRecord> = match http.get(&url).send().await {
        Ok(r) if r.status().is_success() => r
            .json::<serde_json::Value>()
            .await
            .ok()
            .and_then(|v| serde_json::from_value(v["record"].clone()).ok()),
        Ok(r) => {
            eprintln!("note: GET {url}: {}", r.status());
            None
        }
        Err(e) => {
            eprintln!("note: GET {url}: {e}");
            None
        }
    };
    let prev = newest(live.into_iter().chain(st.record.clone()), &id).with_context(|| {
        format!("no record for {} ({id}) on {gateway} or on this machine", opts.app)
    })?;
    require_owner(&prev, &owner)?;
    let hosts = if opts.edit.is_empty() {
        prev.hosts.clone()
    } else {
        edit_hosts(&prev.hosts, &opts.edit)?
    };
    if hosts == prev.hosts && opts.replicas.is_none_or(|r| r == prev.replicas) {
        return Ok(HostsOutcome {
            after: prev.clone(),
            before: prev,
            changed: false,
            sealed_here: false,
            up: true,
        });
    }
    let final_replicas = opts.replicas.unwrap_or(prev.replicas);
    // Checked before anything is published: the final record must be valid.
    AppRecord::rehost(&owner.keypair, &prev, hosts.clone(), opts.replicas, now_ms())?;
    let secrets = secrets_for(&prev, &st, &owner);
    if prev.secrets_hash.is_some() && secrets.is_none() {
        let keeps = hosts.is_empty() || prev.hosts.iter().any(|h| hosts.contains(h)) || prev.hosts.is_empty();
        eprintln!(
            "note: the sealed secrets of {} are not on this machine, so it cannot seal them to new hosts itself. \
             Current holders keep theirs and hand them on to a new host{}",
            prev.name,
            if keeps {
                "."
            } else {
                "; no current host stays on the list, so a new host cannot run the app until \
                 `c0mpute apps deploy` from the machine that holds its secrets"
            }
        );
    }
    let (_sup, _h, apps) = owner_node(&owner).await?;
    if let Some(s) = &secrets {
        apps.own_secrets(&prev.app_id, s.clone()).await;
    }
    let saved_here = st.record.as_ref().is_some_and(|r| r.app_id == prev.app_id);
    // An app that keeps state does not change hosts under its running
    // primary in one step (see `hosts_plan`).
    let mut base = prev.clone();
    let moves = prev.state_path.is_some() && !hosts.is_empty() && hosts != prev.hosts;
    if moves && opts.no_wait {
        eprintln!(
            "warning: --no-wait: the new host list is published at once. If the host that runs {} now is not on it, \
             a new host that never held the app starts it with an empty state directory.",
            prev.name
        );
    } else if moves {
        // Who holds and who runs it, as this machine sees the network.
        apps.apply_record(prev.clone()).await;
        let mut info = None;
        let looked = Instant::now();
        while looked.elapsed() < Duration::from_secs(45) {
            tokio::time::sleep(Duration::from_secs(3)).await;
            apps.tick().await;
            let i = apps.info(&prev, &apps.live_view().await).await;
            if i.primary.is_some() {
                info = Some(i);
                break;
            }
        }
        let Some(info) = info else {
            bail!(
                "{} keeps state and this machine sees no node running it right now, so it cannot tell whether the new \
                 hosts would get its state. Nothing was changed. Try again when `c0mpute apps status {}` shows a \
                 primary, or pass --no-wait to publish the new list anyway (a new host may then start it empty).",
                prev.name,
                prev.name
            );
        };
        if let HostsPlan::Handover { hosts: both, replicas } =
            hosts_plan(&prev, &hosts, final_replicas, &info.holders, info.primary.as_deref())
        {
            let target = info
                .holder_states
                .iter()
                .find(|h| Some(&h.peer) == info.primary.as_ref())
                .and_then(|h| h.snapshot);
            let interim = AppRecord::rehost(&owner.keypair, &prev, both, Some(replicas), now_ms())?;
            eprintln!(
                "app {} keeps state and the host that runs it is leaving the list. Step 1 of 2: old and new hosts \
                 together (seq {}, {} copies) until a new host holds its state; then the new list.",
                interim.name, interim.seq, interim.replicas
            );
            publish_hosts_record(&apps, &http, &gateway, saved_here, &mut st, &interim).await?;
            let started = Instant::now();
            let mut last = String::new();
            let mut last_gossip = Instant::now();
            let mut ready = None;
            while started.elapsed() < opts.wait {
                tokio::time::sleep(Duration::from_secs(3)).await;
                apps.tick().await;
                if last_gossip.elapsed() > Duration::from_secs(15) {
                    last_gossip = Instant::now();
                    apps.publish_record(interim.clone()).await.ok();
                }
                let i = apps.info(&interim, &apps.live_view().await).await;
                if let Some(p) = handover_ready(&hosts, target, interim.seq, &i.holder_states) {
                    ready = Some(p.to_string());
                    break;
                }
                let line = handover_progress(&hosts, target, &i.holder_states);
                if line != last {
                    eprintln!("{line}");
                    last = line;
                }
            }
            let Some(ready) = ready else {
                bail!(
                    "no host of the new list took {}'s state within {} s, so the old hosts were NOT removed. \
                     The app still runs where it did; its list is now the old holders plus the new hosts (seq {}). \
                     {} Run the same command again to go on waiting, or pass --no-wait to remove the old hosts \
                     anyway (the app would start empty on the new host).",
                    interim.name,
                    opts.wait.as_secs(),
                    interim.seq,
                    if last.is_empty() { String::new() } else { format!("Last seen:{}.", last.trim_start_matches("  waiting for")) }
                );
            };
            eprintln!("  {} holds the state. Step 2 of 2: the new list.", &ready[ready.len().saturating_sub(8)..]);
            base = interim;
        }
    }

    let rec = AppRecord::rehost(&owner.keypair, &base, hosts, Some(final_replicas), now_ms())?;
    let added: Vec<&String> = rec.hosts.iter().filter(|h| !prev.allows(h)).collect();
    publish_hosts_record(&apps, &http, &gateway, saved_here, &mut st, &rec).await?;
    eprintln!(
        "app {} ({}) re-signed at seq {} by {}{}",
        rec.name,
        rec.app_id,
        rec.seq,
        owner.kind.label(),
        if added.is_empty() { "" } else { ", new hosts take a copy" }
    );
    let up = wait_until_up(&apps, None, None, &rec, opts.wait).await;
    Ok(HostsOutcome {
        before: prev,
        after: rec,
        changed: true,
        sealed_here: secrets.is_some(),
        up,
    })
}

/// `c0mpute.toml` in a repository: what `git push` deploys.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Manifest {
    pub app: Option<AppSection>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AppSection {
    pub name: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_health")]
    pub health: String,
    pub state: Option<String>,
    #[serde(default = "default_snapshot")]
    pub snapshot_secs: u32,
    #[serde(default = "default_memory")]
    pub memory_mb: u32,
    #[serde(default = "default_cpu")]
    pub cpus: f64,
    #[serde(default = "default_replicas")]
    pub replicas: u8,
    #[serde(default)]
    pub domains: Vec<String>,
    /// Peer ids allowed to hold the app (empty = any apps node).
    #[serde(default)]
    pub hosts: Vec<String>,
    /// A pinned registry image instead of building the repository.
    pub image: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

fn default_port() -> u16 {
    8080
}
fn default_health() -> String {
    "/".into()
}
fn default_snapshot() -> u32 {
    super::record::DEFAULT_SNAPSHOT_SECS
}
fn default_memory() -> u32 {
    256
}
fn default_cpu() -> f64 {
    0.5
}
fn default_replicas() -> u8 {
    super::record::DEFAULT_REPLICAS
}

impl AppSection {
    pub fn options(&self, dir: &Path, wait: Duration) -> DeployOptions {
        DeployOptions {
            name: self.name.clone(),
            source: match &self.image {
                Some(i) => Source::Pull(i.clone()),
                None => Source::Build(dir.to_path_buf()),
            },
            port: self.port,
            health_path: self.health.clone(),
            env: self.env.clone(),
            state_path: self.state.clone(),
            snapshot_secs: self.snapshot_secs,
            memory_mb: self.memory_mb,
            millicpus: (self.cpus * 1000.0).round() as u32,
            replicas: self.replicas,
            domains: self.domains.clone(),
            hosts: self.hosts.clone(),
            any_host: false,
            wait,
            key: KeyChoice::Auto,
            moving: false,
        }
    }
}

pub fn read_manifest(dir: &Path) -> Result<Option<AppSection>> {
    let p = dir.join("c0mpute.toml");
    if !p.exists() {
        return Ok(None);
    }
    let m: Manifest = toml::from_str(&std::fs::read_to_string(&p)?).context("c0mpute.toml")?;
    Ok(m.app)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stateful(hosts: &[&str], replicas: u8) -> AppRecord {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let mut spec = super::super::record::tests::spec("db");
        spec.hosts = hosts.iter().map(|h| h.to_string()).collect();
        spec.replicas = replicas;
        AppRecord::sign(&kp, spec, 1).unwrap()
    }

    fn named(p: &[&str]) -> Vec<String> {
        p.iter().map(|s| s.to_string()).collect()
    }

    /// #896, 2026-12-22: `apps hosts --set <a host that never held the app>`
    /// started the app empty there and the old primary dropped its state.
    #[test]
    fn hosts_are_not_changed_under_a_running_stateful_primary_in_one_step() {
        let prev = stateful(&[], 2);
        let holders = named(&["wiley", "seed"]);
        // The test's case: primary wiley, standby seed, moved to vienna alone.
        let plan = hosts_plan(&prev, &named(&["vienna"]), 2, &holders, Some("wiley"));
        assert_eq!(plan, HostsPlan::Handover { hosts: named(&["vienna", "wiley", "seed"]), replicas: 3 });
        // The primary stays on the list: its state stays with it.
        assert_eq!(hosts_plan(&prev, &named(&["wiley", "vienna"]), 2, &holders, Some("wiley")), HostsPlan::Direct);
        // Any node again: nobody is taken off.
        assert_eq!(hosts_plan(&prev, &[], 2, &holders, Some("wiley")), HostsPlan::Direct);
        // Nothing runs it: there is no primary to move away from.
        assert_eq!(hosts_plan(&prev, &named(&["vienna"]), 2, &holders, None), HostsPlan::Direct);
        // A listed standby already holds a copy: still a handover (it has to
        // hold the primary's snapshot first), with no extra copy needed
        // beyond the second listed host.
        let plan = hosts_plan(&prev, &named(&["seed", "vienna"]), 2, &holders, Some("wiley"));
        assert_eq!(plan, HostsPlan::Handover { hosts: named(&["seed", "vienna", "wiley"]), replicas: 3 });
        let plan = hosts_plan(&prev, &named(&["seed"]), 2, &holders, Some("wiley"));
        assert_eq!(plan, HostsPlan::Handover { hosts: named(&["seed", "wiley"]), replicas: 2 });
        // Never more copies than a record may ask for.
        let many = named(&["a", "b", "c", "d", "e"]);
        match hosts_plan(&prev, &named(&["x", "y", "z"]), 3, &many, Some("a")) {
            HostsPlan::Handover { replicas, hosts } => {
                assert_eq!(replicas, super::super::record::MAX_REPLICAS);
                assert_eq!(hosts.len(), 8);
            }
            other => panic!("{other:?}"),
        }
        // An app without state has nothing to hand over.
        let mut stateless = prev.clone();
        stateless.state_path = None;
        assert_eq!(hosts_plan(&stateless, &named(&["vienna"]), 2, &holders, Some("wiley")), HostsPlan::Direct);
        // Both records of a handover are ones every node accepts.
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let mut spec = super::super::record::tests::spec("db");
        spec.replicas = 2;
        let prev = AppRecord::sign(&kp, spec, 1).unwrap();
        let pid = || c0mpute_net::libp2p::identity::Keypair::generate_ed25519().public().to_peer_id().to_string();
        let (vienna, wiley, seed) = (pid(), pid(), pid());
        let HostsPlan::Handover { hosts, replicas } =
            hosts_plan(&prev, std::slice::from_ref(&vienna), 2, &[wiley.clone(), seed.clone()], Some(&wiley))
        else {
            panic!("a handover");
        };
        let interim = AppRecord::rehost(&kp, &prev, hosts, Some(replicas), 2).unwrap();
        let last = AppRecord::rehost(&kp, &interim, vec![vienna.clone()], Some(2), 3).unwrap();
        assert!(interim.verify() && last.verify());
        assert!(prev.same_container(&interim) && interim.same_container(&last), "no restart on the way");
        assert!(prev.seq < interim.seq && interim.seq < last.seq);
        assert_eq!((interim.replicas, last.replicas), (3, 2));
        assert!(interim.allows(&wiley) && interim.allows(&seed) && interim.allows(&vienna));
        assert!(last.allows(&vienna) && !last.allows(&wiley) && !last.allows(&seed));
    }

    #[test]
    fn the_old_hosts_go_only_once_a_new_host_holds_the_primarys_snapshot() {
        use super::super::{HolderState, placement::AppRole};
        let h = |peer: &str, snapshot: Option<(u64, u64)>, ready: bool, has_secrets: bool| HolderState {
            peer: peer.into(),
            seq: 2,
            role: AppRole::Standby,
            epoch: 1,
            ready,
            has_secrets,
            healthy: false,
            current: true,
            wal: None,
            lag_bytes: None,
            lag_ms: None,
            sync_state: None,
            snapshot,
            behind_secs: None,
            state_error: None,
            snapshot_error: None,
        };
        let new = named(&["vienna"]);
        let target = Some((1, 12));
        let old = h("wiley", Some((1, 12)), true, true);
        // Only the old holders have it.
        assert_eq!(handover_ready(&new, target, 2, &[old.clone(), h("seed", None, true, true)]), None);
        // The new host holds a copy but no snapshot, or an older one.
        assert_eq!(handover_ready(&new, target, 2, &[old.clone(), h("vienna", None, true, true)]), None);
        assert_eq!(handover_ready(&new, target, 2, &[old.clone(), h("vienna", Some((1, 11)), true, true)]), None);
        // It has the snapshot but could not run the app yet.
        assert_eq!(handover_ready(&new, target, 2, &[old.clone(), h("vienna", Some((1, 12)), false, true)]), None);
        assert_eq!(handover_ready(&new, target, 2, &[old.clone(), h("vienna", Some((1, 12)), true, false)]), None);
        // Still on the record before the handover's first step.
        let mut stale = h("vienna", Some((1, 12)), true, true);
        stale.seq = 1;
        assert_eq!(handover_ready(&new, target, 2, &[old.clone(), stale]), None);
        // Now it can take over: that snapshot, or a later one.
        assert_eq!(handover_ready(&new, target, 2, &[old.clone(), h("vienna", Some((1, 12)), true, true)]), Some("vienna"));
        assert_eq!(handover_ready(&new, target, 2, &[old.clone(), h("vienna", Some((1, 14)), true, true)]), Some("vienna"));
        // The primary had not snapshotted yet when it began: any snapshot will do, none will not.
        assert_eq!(handover_ready(&new, None, 2, &[h("vienna", None, true, true)]), None);
        assert_eq!(handover_ready(&new, None, 2, &[h("vienna", Some((1, 1)), true, true)]), Some("vienna"));
        // What the person waiting is told.
        let mut full = h("vienna", None, true, true);
        full.snapshot_error = Some("storage full: 49 GiB free".into());
        let line = handover_progress(&new, target, &[old.clone(), full]);
        assert!(line.contains("snapshot 1/12") && line.contains("cannot take snapshots: storage full"), "{line}");
        assert!(handover_progress(&new, target, &[old]).contains("has not taken a copy yet"));
    }

    #[test]
    fn manifest_defaults_and_options() {
        let m: Manifest = toml::from_str(
            r#"
            [app]
            name = "api"
            state = "/data"
            cpus = 1.5
            [app.env]
            NODE_ENV = "production"
        "#,
        )
        .unwrap();
        let a = m.app.unwrap();
        let o = a.options(Path::new("/src/api"), Duration::from_secs(60));
        assert_eq!(o.port, 8080);
        assert_eq!(o.millicpus, 1500);
        assert_eq!(o.replicas, 3);
        assert_eq!(o.state_path.as_deref(), Some("/data"));
        assert!(matches!(o.source, Source::Build(ref d) if d == Path::new("/src/api")));
        assert_eq!(
            o.env.get("NODE_ENV").map(String::as_str),
            Some("production")
        );
        assert_eq!((o.key, o.moving), (KeyChoice::Auto, false));
    }

    fn account(seed: u8) -> AppOwner {
        AppOwner::account(c0mpute_secure_chat::ChatKey::from_seed([seed; 32])).unwrap()
    }

    fn machine() -> AppOwner {
        AppOwner::from_machine_key(c0mpute_net::libp2p::identity::Keypair::generate_ed25519()).unwrap()
    }

    #[test]
    fn an_account_app_has_the_same_secrets_on_every_machine() {
        // Machine A and machine B hold the same identity and set the same
        // secret env: the sealed blob (and so the record's hash) is the same,
        // and the app key is never a random one.
        let env = BTreeMap::from([("DB".to_string(), "x".to_string())]);
        // Each once set the secret before deploying: a random key is on disk.
        let mut a = OwnerState {
            secrets: Some(AppSecrets::generate(env.clone())),
            record: None,
        };
        let mut b = OwnerState {
            secrets: Some(AppSecrets::generate(env.clone())),
            record: None,
        };
        let sa = plan_secrets(&mut a, &account(7), "api", true).unwrap();
        let sb = plan_secrets(&mut b, &account(7), "api", true).unwrap();
        assert_eq!(sa, sb);
        assert_eq!(sa.hash(), sb.hash());
        assert_eq!(Some(sa.app_key.clone()), account(7).app_key("api"));
        assert_eq!(sa.env, env);
        assert_eq!(a.secrets.as_ref(), Some(&sa), "what is kept is what was sent");
        // A machine with nothing set still rebuilds the app key for state.
        let mut c = OwnerState::default();
        let sc = plan_secrets(&mut c, &account(7), "api", true).unwrap();
        assert_eq!(sc.app_key, sa.app_key);
        assert!(sc.env.is_empty());
        // No state and no secret env: nothing sealed, nothing kept.
        let mut d = OwnerState::default();
        assert!(plan_secrets(&mut d, &account(7), "api", false).is_none());
        assert!(d.secrets.is_none());
    }

    #[test]
    fn a_machine_owned_app_keeps_its_stored_app_key() {
        let m = machine();
        let mut st = OwnerState::default();
        let first = plan_secrets(&mut st, &m, "api", true).unwrap();
        let again = plan_secrets(&mut st, &m, "api", true).unwrap();
        assert_eq!(first, again, "the random key outlives every deploy");
        // Without state or secret env there is nothing to seal.
        let mut none = OwnerState::default();
        assert!(plan_secrets(&mut none, &m, "api", false).is_none());
    }

    #[test]
    fn a_move_carries_the_secret_env_under_the_derived_key() {
        let env = BTreeMap::from([("TOKEN".to_string(), "t".to_string())]);
        let mut st = OwnerState {
            secrets: Some(AppSecrets::generate(env.clone())),
            record: None,
        };
        let old_key = st.secrets.as_ref().unwrap().app_key.clone();
        let s = plan_secrets(&mut st, &account(7), "api", false).unwrap();
        assert_eq!(s.env, env);
        assert_ne!(s.app_key, old_key);
        assert_eq!(Some(s.app_key), account(7).app_key("api"));
    }

    fn peers(n: usize) -> Vec<String> {
        (0..n)
            .map(|_| {
                c0mpute_net::libp2p::identity::Keypair::generate_ed25519()
                    .public()
                    .to_peer_id()
                    .to_base58()
            })
            .collect()
    }

    #[test]
    fn host_list_edits() {
        let p = peers(4);
        let (a, b, c, d) = (&p[0], &p[1], &p[2], &p[3]);
        let cur = vec![a.clone(), b.clone()];
        let e = |set: Option<Vec<&String>>, add: Vec<&String>, remove: Vec<&String>| HostsEdit {
            set: set.map(|v| v.into_iter().cloned().collect()),
            add: add.into_iter().cloned().collect(),
            remove: remove.into_iter().cloned().collect(),
            any: false,
        };
        // --add appends, keeping order, never twice.
        assert_eq!(edit_hosts(&cur, &e(None, vec![c, a, c], vec![])).unwrap(), vec![a.clone(), b.clone(), c.clone()]);
        // --remove drops (a peer not on the list is fine).
        assert_eq!(edit_hosts(&cur, &e(None, vec![], vec![b, d])).unwrap(), vec![a.clone()]);
        // --set replaces, deduped; then --remove and --add apply.
        assert_eq!(edit_hosts(&cur, &e(Some(vec![c, d, c]), vec![], vec![])).unwrap(), vec![c.clone(), d.clone()]);
        assert_eq!(edit_hosts(&cur, &e(Some(vec![c, d]), vec![a], vec![d])).unwrap(), vec![c.clone(), a.clone()]);
        // Remove and add the same peer: removed wins (it is never on the list).
        assert_eq!(edit_hosts(&cur, &e(None, vec![c], vec![c])).unwrap(), cur);
        // Emptying the list needs --any, which stands alone.
        assert!(edit_hosts(&cur, &e(None, vec![], vec![a, b])).is_err());
        let any = HostsEdit { any: true, ..Default::default() };
        assert_eq!(edit_hosts(&cur, &any).unwrap(), Vec::<String>::new());
        assert!(edit_hosts(&cur, &HostsEdit { any: true, add: vec![c.clone()], ..Default::default() }).is_err());
        assert!(edit_hosts(&cur, &HostsEdit { any: true, set: Some(vec![c.clone()]), ..Default::default() }).is_err());
        // An open app (empty list) gets one by --add.
        assert_eq!(edit_hosts(&[], &e(None, vec![c], vec![])).unwrap(), vec![c.clone()]);
        // Not a peer id: refused, by name.
        let err = edit_hosts(&cur, &HostsEdit { add: vec!["dev3".into()], ..Default::default() }).unwrap_err();
        assert!(format!("{err}").contains("dev3"));
        assert!(HostsEdit::default().is_empty() && !any.is_empty());
    }

    #[test]
    fn only_the_owner_changes_hosts_and_the_newest_record_is_the_base() {
        use super::super::record::tests::spec;
        let a = account(7);
        let rec = AppRecord::sign(&a.keypair, spec("api"), 10).unwrap();
        assert!(require_owner(&rec, &a).is_ok());
        let err = require_owner(&rec, &account(8)).unwrap_err();
        assert!(format!("{err}").contains("only its owner"));
        assert!(require_owner(&rec, &machine()).is_err());
        let tomb = AppRecord::tombstone(&a.keypair, &rec, 11).unwrap();
        assert!(require_owner(&tomb, &a).is_err(), "a deleted app is not re-hosted");
        // The higher seq wins; a record that does not verify never does.
        let newer = AppRecord::sign(&a.keypair, spec("api"), 20).unwrap();
        let mut forged = AppRecord::sign(&a.keypair, spec("api"), 30).unwrap();
        forged.port = 1;
        let id = rec.app_id.clone();
        assert_eq!(newest([rec.clone(), newer.clone(), forged], &id).unwrap().seq, 20);
        assert!(newest([rec.clone()], "someotherapp0000000a").is_none());
        // Re-hosting bumps past the live seq.
        let next = AppRecord::rehost(&a.keypair, &newer, peers(1), None, 5).unwrap();
        assert_eq!(next.seq, 21);
    }

    #[test]
    fn a_redeploy_keeps_the_host_list_unless_told_otherwise() {
        use super::super::record::tests::spec;
        let a = account(7);
        let mut sp = spec("api");
        sp.hosts = peers(2);
        let narrowed = AppRecord::sign(&a.keypair, sp, 10).unwrap();
        // Issue 924: no --host on a redeploy used to sign an empty list.
        assert_eq!(deploy_hosts(&[], false, Some(&narrowed)), narrowed.hosts);
        // --host replaces it, --any clears it.
        let other = peers(3)[2..].to_vec();
        assert_eq!(deploy_hosts(&other, false, Some(&narrowed)), other);
        assert!(deploy_hosts(&[], true, Some(&narrowed)).is_empty());
        assert!(deploy_hosts(&other, true, Some(&narrowed)).is_empty());
        // A first deploy, an app open to any node, a deleted app: nothing to keep.
        assert!(deploy_hosts(&[], false, None).is_empty());
        let open = AppRecord::sign(&a.keypair, spec("api"), 11).unwrap();
        assert!(deploy_hosts(&[], false, Some(&open)).is_empty());
        let tomb = AppRecord::tombstone(&a.keypair, &narrowed, 12).unwrap();
        assert!(deploy_hosts(&[], false, Some(&tomb)).is_empty());
    }

    #[test]
    fn secrets_to_reseal_come_from_this_machine_when_they_match() {
        use super::super::record::tests::spec;
        let a = account(7);
        let env = BTreeMap::from([("DB".to_string(), "x".to_string())]);
        let with_env = AppSecrets { app_key: a.app_key("api").unwrap(), env };
        let mut sp = spec("api");
        sp.secrets_hash = Some(with_env.hash());
        let rec = AppRecord::sign(&a.keypair, sp, 1).unwrap();
        let st = OwnerState { secrets: Some(with_env.clone()), record: None };
        assert_eq!(secrets_for(&rec, &st, &a), Some(with_env.clone()));
        // Set on another machine: nothing here matches.
        assert_eq!(secrets_for(&rec, &OwnerState::default(), &a), None);
        // State only (no secret env): the derived key alone matches.
        let bare = AppSecrets { app_key: a.app_key("api").unwrap(), env: BTreeMap::new() };
        let mut sp = spec("api");
        sp.secrets_hash = Some(bare.hash());
        let rec = AppRecord::sign(&a.keypair, sp, 1).unwrap();
        assert_eq!(secrets_for(&rec, &OwnerState::default(), &a), Some(bare));
        // No secrets at all: nothing to seal.
        let mut sp = spec("api");
        sp.secrets_hash = None;
        sp.state_path = None;
        let rec = AppRecord::sign(&a.keypair, sp, 1).unwrap();
        assert_eq!(secrets_for(&rec, &st, &a), None);
    }

    #[test]
    fn a_deploy_never_exits_silently_while_holders_depend_on_this_machine() {
        use super::super::{HolderState, placement::AppRole};
        let h = |peer: &str, has_secrets: bool| HolderState {
            peer: peer.into(),
            seq: 1,
            role: AppRole::Standby,
            epoch: 0,
            ready: true,
            has_secrets,
            healthy: false,
            current: true,
            wal: None,
            lag_bytes: None,
            lag_ms: None,
            sync_state: None,
            snapshot: None,
            behind_secs: None,
            state_error: None,
            snapshot_error: None,
        };
        // All good: holders have the secrets, the image lives elsewhere too.
        assert!(handoff_problems(&[h("12D3KooWaaaaaaaa", true)], Some(2), "api").is_empty());
        // A registry image has nothing to hand over.
        assert!(handoff_problems(&[h("12D3KooWaaaaaaaa", true)], None, "api").is_empty());
        // The incident: the only holder lacks the secrets and only this
        // machine has the image.
        let p = handoff_problems(&[h("12D3KooWJxgFtvuX", false)], Some(0), "api");
        assert_eq!(p.len(), 2, "{p:?}");
        assert!(p[0].contains("JxgFtvuX") && p[0].contains("apps reseal api"));
        assert!(p[1].contains("image"));
        // Nobody holds it at all.
        let p = handoff_problems(&[], Some(0), "api");
        assert!(p.iter().any(|m| m.contains("no node holds")));
    }

    #[test]
    fn a_first_deploy_from_another_machine_never_drops_live_secrets() {
        use super::super::record::tests::spec;
        let a = account(7);
        let key = a.app_key("api").unwrap();
        let bare = AppSecrets { app_key: key.clone(), env: BTreeMap::new() };
        let with_env = AppSecrets {
            app_key: key,
            env: BTreeMap::from([("DB".to_string(), "x".to_string())]),
        };
        let live = |s: &AppSecrets| {
            let mut sp = spec("api");
            sp.secrets_hash = Some(s.hash());
            AppRecord::sign(&a.keypair, sp, 1).unwrap()
        };
        // Live with secret env, none here: refused.
        assert!(drops_live_secrets(&live(&with_env), Some(&bare), &bare));
        assert!(drops_live_secrets(&live(&with_env), None, &bare));
        // The same env set here, or a different one on purpose: allowed.
        assert!(!drops_live_secrets(&live(&with_env), Some(&with_env), &bare));
        // Live with only the app key (state, no secret env): nothing to lose.
        assert!(!drops_live_secrets(&live(&bare), Some(&bare), &bare));
        // No sealed secrets at all, or a deleted app.
        let mut sp = spec("api");
        sp.secrets_hash = None;
        sp.state_path = None;
        assert!(!drops_live_secrets(&AppRecord::sign(&a.keypair, sp, 1).unwrap(), None, &bare));
        let tomb = AppRecord::tombstone(&a.keypair, &live(&with_env), 2).unwrap();
        assert!(!drops_live_secrets(&tomb, None, &bare));
    }
}
