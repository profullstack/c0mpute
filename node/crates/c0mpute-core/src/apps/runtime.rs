//! The container side of an app: load or pull its image, create the container
//! with hard limits, move state in and out, probe health.
//!
//! Everything goes through [`crate::container::command`] (docker, or whatever
//! `C0MPUTE_DOCKER` names) with argv only, never a shell. Containers get no
//! restart policy on purpose: the apps supervisor decides what runs, so a node
//! that comes back after losing primary never restarts a stale copy by itself.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail};

use super::record::AppRecord;
use super::snapshot::{self, SnapManifest};
use c0mpute_store::ChunkStore;

/// Label every app container and volume carries (value: the app id).
pub const LABEL: &str = "c0mpute.app";

pub fn container_name(app_id: &str) -> String {
    format!("c0mpute-app-{app_id}")
}

pub fn volume_name(app_id: &str) -> String {
    format!("c0mpute-app-{app_id}-state")
}

async fn docker(args: &[String], stdin: Option<&[u8]>, timeout: Duration) -> Result<Vec<u8>> {
    use tokio::io::AsyncWriteExt;
    let mut cmd = crate::container::command();
    cmd.args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .stdin(if stdin.is_some() {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        })
        .kill_on_drop(true);
    let mut child = cmd.spawn().context("run the container CLI")?;
    if let Some(input) = stdin
        && let Some(mut w) = child.stdin.take()
    {
        let input = input.to_vec();
        tokio::spawn(async move {
            let _ = w.write_all(&input).await;
            let _ = w.shutdown().await;
        });
    }
    let out = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .with_context(|| {
            format!(
                "docker {} timed out",
                args.first().map(String::as_str).unwrap_or("")
            )
        })??;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        bail!(
            "docker {}: {}",
            args.first().map(String::as_str).unwrap_or(""),
            err.trim()
        );
    }
    Ok(out.stdout)
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

/// Is `docker info` answering?
pub async fn available() -> bool {
    docker(
        &s(&["info", "--format", "{{.ServerVersion}}"]),
        None,
        Duration::from_secs(10),
    )
    .await
    .is_ok()
}

pub async fn image_present(reference: &str) -> bool {
    docker(
        &s(&["image", "inspect", "--format", "{{.Id}}", reference]),
        None,
        Duration::from_secs(20),
    )
    .await
    .is_ok()
}

pub async fn pull(reference: &str) -> Result<()> {
    docker(
        &s(&["pull", "--quiet", reference]),
        None,
        Duration::from_secs(900),
    )
    .await
    .map(|_| ())
}

/// `docker load` a (gzipped or plain) image tarball from a file.
pub async fn load(tar: &Path) -> Result<()> {
    docker(
        &[
            "load".into(),
            "--quiet".into(),
            "--input".into(),
            tar.display().to_string(),
        ],
        None,
        Duration::from_secs(900),
    )
    .await
    .map(|_| ())
}

/// The docker network guarded app containers join, and its Linux interface.
/// Not `container.run`'s jobs network: that one drops everything a container
/// sends to the host, replies included, and an app must answer the node's
/// proxy on its loopback-published port.
pub const APPS_NETWORK: &str = "c0mpute-apps";
pub const APPS_BRIDGE: &str = "c0apps0";

/// The egress guard for the apps bridge: `container.run`'s rules for private,
/// loopback, link-local (metadata), CGNAT and reserved ranges, and for the
/// host itself everything except replies to connections the host opened
/// (docker's loopback port publishing, which is how the proxy and the health
/// probe reach the app).
pub fn guard_rules(bridge: &str) -> Vec<Vec<String>> {
    let mut rules = crate::container_run::guard_rules(bridge);
    rules.retain(|r| r.first().map(String::as_str) != Some("INPUT"));
    rules.push(s(&["INPUT", "-i", bridge, "-m", "conntrack", "!", "--ctstate", "ESTABLISHED", "-j", "DROP"]));
    // No outbound mail from apps or rented boxes (DIP 0038): spam from our IPs.
    rules.push(s(&["DOCKER-USER", "-i", bridge, "-p", "tcp", "-m", "multiport", "--dports", MAIL_PORTS, "-j", "DROP"]));
    rules
}

/// Outbound SMTP / submission ports the guard drops.
pub const MAIL_PORTS: &str = "25,465,587";

/// Accept only the exact Docker bridge we created. An existing network
/// with the same name can otherwise be attached to a different interface,
/// bypassing the iptables rules on c0apps0. Since our rules are IPv4-only,
/// reject any IPv6-enabled bridge instead of falsely claiming isolation.
pub fn inspect_guarded_network(value: &serde_json::Value) -> Result<()> {
    use anyhow::ensure;

    let network = value.as_array()
        .and_then(|entries| entries.first())
        .ok_or_else(|| anyhow::anyhow!("missing Docker network description"))?;
    ensure!(network["Name"].as_str() == Some(APPS_NETWORK), "wrong Docker network name");
    ensure!(network["Driver"].as_str() == Some("bridge"), "apps require a Docker bridge");
    ensure!(network["EnableIPv6"].as_bool() == Some(false), "IPv6-enabled bridge has no verified egress firewall");
    ensure!(
        network["Options"]["com.docker.network.bridge.name"].as_str() == Some(APPS_BRIDGE),
        "apps network uses unexpected bridge; IPv4 firewall cannot protect it"
    );
    ensure!(
        network["Options"]["com.docker.network.bridge.enable_icc"].as_str() == Some("false"),
        "apps network allows inter-container communication"
    );
    ensure!(
        network["Labels"]["c0mpute.apps"].as_str() == Some("1"),
        "apps network ownership label is missing"
    );
    Ok(())
}

/// `docker network inspect` of the apps network, parsed.
pub(crate) async fn inspect_apps_network() -> Result<serde_json::Value> {
    let bytes = docker(
        &["network".into(), "inspect".into(), APPS_NETWORK.into()],
        None,
        Duration::from_secs(15),
    )
    .await?;
    Ok(serde_json::from_slice(&bytes)?)
}

/// Whether the last non-root guard check passed, so the log says when it
/// changes rather than on every check.
static ATTESTED_OK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// Make sure the apps network exists with the egress guard on it. True when
/// app containers can be put behind the guard. A root worker puts it in
/// place itself; a non-root worker cannot change the firewall, so it trusts
/// a guard root installed only while that guard is attested, fresh and
/// matches this binary's rules ([`super::guard`]). False when docker or
/// iptables refuse, or the attestation does not hold.
pub async fn ensure_guarded_network() -> bool {
    if !crate::container_run::is_root() {
        use std::sync::atomic::Ordering;
        return match super::guard::verify_attested().await {
            Ok(_) => {
                if !ATTESTED_OK.swap(true, Ordering::Relaxed) {
                    tracing::info!("apps: the root-installed egress guard is attested again");
                }
                true
            }
            Err(e) => {
                if ATTESTED_OK.swap(false, Ordering::Relaxed) {
                    tracing::warn!(
                        err = %format!("{e:#}"),
                        "apps: this worker is not root and the root-installed egress guard is not attested; to fix: {}",
                        super::guard::FIX_HINT
                    );
                }
                false
            }
        };
    }
    if let Err(e) = crate::container_run::ensure_bridge_network(APPS_NETWORK, APPS_BRIDGE, "c0mpute.apps=1").await {
        tracing::warn!(err = %format!("{e:#}"), "apps: could not create the apps network");
        return false;
    }
    // Check the effective Docker network settings (including preexisting
    // networks), not just whether docker network inspect returned success.
    let verified = inspect_apps_network().await.and_then(|value| inspect_guarded_network(&value));
    if let Err(e) = verified {
        tracing::warn!(err = %format!("{e:#}"), "apps: refusing unverified bridge or IPv6 egress");
        return false;
    }
    crate::container_run::ensure_rules(guard_rules(APPS_BRIDGE)).await
}

/// Which network an app container joins: the guarded apps network when the
/// guard is in, docker's default bridge (`None`) when it is not, or an error
/// when the operator runs apps only behind the guard.
pub fn network_for(guarded: bool, required: bool) -> std::result::Result<Option<&'static str>, String> {
    match (guarded, required) {
        (true, _) => Ok(Some(APPS_NETWORK)),
        (false, true) => Err(
            "[apps] require_egress_guard is set and the egress guard is not in place (it needs a root worker, or on a non-root worker the root c0mpute-apps-guard service; see docs/apps.md)".into(),
        ),
        (false, false) => Ok(None),
    }
}

/// How an app is kept apart from the node that runs it (`[apps] isolation`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Isolation {
    /// A VM per app when docker has a VM runtime ([`VM_RUNTIMES`]), else a
    /// plain container.
    #[default]
    Auto,
    /// A VM per app, always: with no VM runtime this node runs no apps.
    Vm,
    /// A plain container sharing this host's kernel (docker's default runtime).
    Container,
}

impl Isolation {
    /// `[apps] isolation`: "auto" (or blank), "vm" or "container", and
    /// whether the value was understood. Anything else is read as "vm": a
    /// typo never weakens what the operator meant.
    pub fn parse(value: &str) -> (Self, bool) {
        match value.trim().to_ascii_lowercase().as_str() {
            "" | "auto" => (Self::Auto, true),
            "vm" | "kvm" | "microvm" => (Self::Vm, true),
            "container" | "runc" | "none" => (Self::Container, true),
            _ => (Self::Vm, false),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Vm => "vm",
            Self::Container => "container",
        }
    }
}

/// Docker runtimes that run each container in its own KVM virtual machine
/// (Kata Containers, as its installers name them), best first. A VM puts a
/// guest kernel between the app and this host's kernel, so a kernel exploit
/// inside the app no longer owns the node; the container flags below still
/// apply inside it.
pub const VM_RUNTIMES: &[&str] = &["kata", "kata-qemu", "kata-runtime", "kata-clh", "kata-fc"];

/// The VM runtime to use from the runtimes docker has: `preferred` when the
/// operator named one (`[apps] vm_runtime`) and docker has it, else the first
/// of [`VM_RUNTIMES`] docker has, else any other `kata*` runtime.
pub fn pick_vm_runtime(available: &[String], preferred: &str) -> Option<String> {
    let preferred = preferred.trim();
    if !preferred.is_empty() {
        return available.iter().find(|r| *r == preferred).cloned();
    }
    VM_RUNTIMES
        .iter()
        .find(|want| available.iter().any(|r| r == *want))
        .map(|r| r.to_string())
        .or_else(|| available.iter().filter(|r| r.starts_with("kata")).min().cloned())
}

/// The `docker create --runtime` for an app, from the isolation asked for and
/// the VM runtime found (if any): `None` is docker's default runtime. An error
/// when a VM is required and there is none, so nothing starts.
pub fn runtime_for(isolation: Isolation, vm: Option<&str>) -> std::result::Result<Option<String>, String> {
    match (isolation, vm) {
        (Isolation::Container, _) => Ok(None),
        (_, Some(vm)) => Ok(Some(vm.to_string())),
        (Isolation::Auto, None) => Ok(None),
        (Isolation::Vm, None) => Err(
            "[apps] isolation = \"vm\" and docker has no VM runtime (Kata Containers), so this node runs no apps; install one (docs/apps.md) or set [apps] vm_runtime to the runtime's name in docker's daemon.json".into(),
        ),
    }
}

/// The runtimes docker has registered (`docker info` .Runtimes), by name.
/// Asked at each app start, not once: installing Kata and reloading docker
/// takes effect without restarting the node.
pub async fn docker_runtimes() -> Vec<String> {
    let Ok(out) = docker(&s(&["info", "--format", "{{json .Runtimes}}"]), None, Duration::from_secs(20)).await else {
        return Vec::new();
    };
    parse_runtimes(&String::from_utf8_lossy(&out))
}

pub fn parse_runtimes(json: &str) -> Vec<String> {
    let mut names: Vec<String> = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(json.trim())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    names.sort();
    names
}

/// Where and how tightly an app's container is created.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CreateOpts {
    /// The docker network to join; `None` is docker's default bridge.
    pub network: Option<&'static str>,
    /// A hard quota on the container's writable layer, MiB, where the
    /// storage driver has one ([`quota_supported`]).
    pub layer_quota_mb: Option<u64>,
    /// The docker runtime (`--runtime`): a VM runtime from [`runtime_for`],
    /// or `None` for docker's default.
    pub runtime: Option<String>,
    /// More `docker create` arguments (the control directory mounts of a
    /// streaming app, [`super::sock::CtlDir::mount_args`]).
    pub extra_args: Vec<String>,
    /// More environment, set after the record's and the secrets' (so the
    /// node's `C0MPUTE_ROLE` and friends cannot be overridden by either).
    pub extra_env: BTreeMap<String, String>,
}

/// The `docker create` argv for an app. Pure, so it is tested without docker.
pub fn create_args(rec: &AppRecord, secret_env: &BTreeMap<String, String>, opts: &CreateOpts) -> Vec<String> {
    let name = container_name(&rec.app_id);
    let mut a: Vec<String> = vec![
        "create".into(),
        "--name".into(),
        name,
        "--init".into(),
        "--label".into(),
        format!("{LABEL}={}", rec.app_id),
        "--label".into(),
        format!("c0mpute.app.seq={}", rec.seq),
        "--memory".into(),
        format!("{}m", rec.memory_mb),
        "--memory-swap".into(),
        format!("{}m", rec.memory_mb),
        "--cpus".into(),
        format!("{:.3}", rec.millicpus as f64 / 1000.0),
        "--pids-limit".into(),
        "512".into(),
        "--security-opt".into(),
        "no-new-privileges".into(),
        "--cap-drop".into(),
        "ALL".into(),
    ];
    if let Some(runtime) = &opts.runtime {
        a.push("--runtime".into());
        a.push(runtime.clone());
    }
    // What ordinary images need to drop privileges and bind low ports, and
    // nothing that reaches the host.
    for cap in [
        "CHOWN",
        "SETUID",
        "SETGID",
        "DAC_OVERRIDE",
        "FOWNER",
        "NET_BIND_SERVICE",
    ] {
        a.push("--cap-add".into());
        a.push(cap.into());
    }
    a.extend(s(&[
        "--tmpfs",
        "/tmp:rw,nosuid,size=64m",
        "--log-opt",
        "max-size=10m",
        "--log-opt",
        "max-file=2",
        // Loopback only: the gateway is the way in.
        "--publish",
    ]));
    a.push(format!("127.0.0.1::{}", rec.port));
    if let Some(network) = opts.network {
        a.push("--network".into());
        a.push(network.into());
    }
    if let Some(mb) = opts.layer_quota_mb {
        a.push("--storage-opt".into());
        a.push(format!("size={mb}m"));
    }
    if let Some(p) = &rec.state_path {
        a.push("--volume".into());
        a.push(format!("{}:{}", volume_name(&rec.app_id), p));
    }
    a.push("--env".into());
    a.push(format!("PORT={}", rec.port));
    a.push("--env".into());
    a.push(format!("C0MPUTE_APP_ID={}", rec.app_id));
    for (k, v) in rec.env.iter().chain(secret_env.iter()).chain(opts.extra_env.iter()) {
        a.push("--env".into());
        a.push(format!("{k}={v}"));
    }
    a.extend(opts.extra_args.iter().cloned());
    a.push(rec.image_ref().to_string());
    a
}

pub async fn create(rec: &AppRecord, secret_env: &BTreeMap<String, String>, opts: &CreateOpts) -> Result<()> {
    let _ = remove(&rec.app_id).await;
    let made = docker(&create_args(rec, secret_env, opts), None, Duration::from_secs(60)).await;
    if made.is_err() && opts.layer_quota_mb.is_some() {
        // The quota was detected, not promised: a daemon that refuses it
        // still runs the app, and the disk watchdog stays the limit.
        let _ = remove(&rec.app_id).await;
        let without = CreateOpts { layer_quota_mb: None, ..opts.clone() };
        return docker(&create_args(rec, secret_env, &without), None, Duration::from_secs(60)).await.map(|_| ());
    }
    made.map(|_| ())
}

/// Does `docker create --storage-opt size=` work here? Only overlay2 on an
/// xfs filesystem mounted with project quotas enforces it; on ext4 (most
/// hosts) docker refuses the flag. `mount_options` are those of the
/// filesystem that holds docker's root directory.
pub fn quota_supported(driver: &str, backing_fs: &str, mount_options: &str) -> bool {
    driver == "overlay2"
        && backing_fs == "xfs"
        && mount_options.split(',').any(|o| matches!(o.trim(), "pquota" | "prjquota"))
}

/// The mount options of the filesystem holding `path`, from a
/// `/proc/self/mounts` listing (the longest mount point that is a prefix).
pub fn mount_options<'a>(mounts: &'a str, path: &Path) -> Option<&'a str> {
    mounts
        .lines()
        .filter_map(|l| {
            let mut f = l.split_whitespace();
            let (_dev, point, _fs, options) = (f.next()?, f.next()?, f.next()?, f.next()?);
            path.starts_with(point).then_some((point.len(), options))
        })
        .max_by_key(|(len, _)| *len)
        .map(|(_, options)| options)
}

/// What `docker info` says about where and how containers are stored.
#[derive(Clone, Debug, Default)]
struct Storage {
    root: Option<std::path::PathBuf>,
    quota: bool,
}

/// Asked once per process: the storage driver does not change under a
/// running node.
async fn storage() -> &'static Storage {
    static STORAGE: tokio::sync::OnceCell<Storage> = tokio::sync::OnceCell::const_new();
    STORAGE
        .get_or_init(|| async {
            let format = "{{.DockerRootDir}}\n{{.Driver}}\n{{range .DriverStatus}}{{index . 0}}={{index . 1}}\n{{end}}";
            let Ok(out) = docker(&s(&["info", "--format", format]), None, Duration::from_secs(20)).await else {
                return Storage::default();
            };
            let text = String::from_utf8_lossy(&out).into_owned();
            let mut lines = text.lines().map(str::trim);
            let root = lines.next().filter(|r| r.starts_with('/')).map(std::path::PathBuf::from);
            let driver = lines.next().unwrap_or("").to_string();
            let backing = lines.find_map(|l| l.strip_prefix("Backing Filesystem=")).unwrap_or("").to_string();
            let mounts = std::fs::read_to_string("/proc/self/mounts").unwrap_or_default();
            let quota = root
                .as_deref()
                .and_then(|r| mount_options(&mounts, r))
                .is_some_and(|o| quota_supported(&driver, &backing, o));
            Storage { root, quota }
        })
        .await
}

/// The writable-layer quota to create an app with, MiB: its disk limit where
/// the storage driver enforces one, else none (the watchdog is the limit).
pub async fn layer_quota_mb(limit_bytes: u64) -> Option<u64> {
    (limit_bytes > 0 && storage().await.quota).then_some((limit_bytes >> 20).max(1))
}

/// CPU, memory and network counters of the app's container right now
/// (`docker stats --no-stream`), or None when docker cannot say.
pub async fn stats(app_id: &str) -> Option<super::usage::Stats> {
    let out = docker(
        &["stats".into(), "--no-stream".into(), "--format".into(), "{{json .}}".into(), container_name(app_id)],
        None,
        Duration::from_secs(30),
    )
    .await
    .ok()?;
    super::usage::parse_stats(String::from_utf8_lossy(&out).lines().next()?)
}

/// Bytes the app has written inside its container (docker's own count of
/// the writable layer; the state volume is not in it).
pub async fn layer_bytes(app_id: &str) -> Option<u64> {
    let out = docker(
        &["inspect".into(), "--size".into(), "--format".into(), "{{.SizeRw}}".into(), container_name(app_id)],
        None,
        Duration::from_secs(60),
    )
    .await
    .ok()?;
    String::from_utf8_lossy(&out).trim().parse().ok()
}

/// Free bytes on the disk docker stores containers and volumes on, and the
/// free space `container.run` keeps on such a disk (its default floor).
pub async fn host_free() -> (u64, u64) {
    let Some(root) = storage().await.root.as_deref() else {
        return (u64::MAX, 0);
    };
    let (free, total) = c0mpute_store::free_space_at(root);
    (free, crate::container_run::min_free_bytes(&crate::container_run::ContainersConfig::default(), total))
}

/// Why an app is being stopped for the disk it uses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiskStop {
    pub reason: String,
    /// Remove the state volume as well. No rule asks for it today: an app
    /// over its cap is stopped with its data left on this node, because the
    /// part written since the last snapshot exists nowhere else and deleting
    /// it is the owner's call, not the node's.
    pub drop_state: bool,
}

/// The disk rule for one running app. `layer` is what it wrote inside its
/// container, `state` the size of its state directory (the last snapshot's
/// tar). A zero limit leaves only the host free-space floor.
pub fn disk_verdict(layer: u64, state: u64, limit: u64, free: u64, floor: u64) -> Option<DiskStop> {
    let mib = |b: u64| b >> 20;
    if limit > 0 && layer.saturating_add(state) > limit {
        return Some(DiskStop {
            reason: format!(
                "it uses {} MiB of disk, over its {} MiB limit ({} MiB written inside the container, {} MiB of state)",
                mib(layer.saturating_add(state)),
                mib(limit),
                mib(layer),
                mib(state)
            ),
            drop_state: false,
        });
    }
    if free < floor {
        return Some(DiskStop {
            reason: format!("this node's docker disk is down to {} GiB free (it keeps {} GiB)", free >> 30, floor >> 30),
            drop_state: false,
        });
    }
    None
}

pub async fn start(app_id: &str) -> Result<()> {
    docker(
        &["start".into(), container_name(app_id)],
        None,
        Duration::from_secs(60),
    )
    .await
    .map(|_| ())
}

/// Stop the container gracefully: SIGTERM, then SIGKILL after `grace`.
pub async fn stop(app_id: &str, grace: Duration) -> Result<()> {
    docker(
        &["stop".into(), "--time".into(), grace.as_secs().max(1).to_string(), container_name(app_id)],
        None,
        grace + Duration::from_secs(30),
    )
    .await
    .map(|_| ())
}

pub async fn remove(app_id: &str) -> Result<()> {
    docker(
        &["rm".into(), "--force".into(), container_name(app_id)],
        None,
        Duration::from_secs(60),
    )
    .await
    .map(|_| ())
}

pub async fn remove_volume(app_id: &str) -> Result<()> {
    docker(
        &[
            "volume".into(),
            "rm".into(),
            "--force".into(),
            volume_name(app_id),
        ],
        None,
        Duration::from_secs(60),
    )
    .await
    .map(|_| ())
}

pub async fn running(app_id: &str) -> bool {
    docker(
        &[
            "inspect".into(),
            "--format".into(),
            "{{.State.Running}}".into(),
            container_name(app_id),
        ],
        None,
        Duration::from_secs(20),
    )
    .await
    .map(|o| String::from_utf8_lossy(&o).trim() == "true")
    .unwrap_or(false)
}

/// The loopback port docker published for the app's port.
pub async fn host_port(app_id: &str, port: u16) -> Result<u16> {
    let out = docker(
        &["port".into(), container_name(app_id), format!("{port}/tcp")],
        None,
        Duration::from_secs(20),
    )
    .await?;
    parse_host_port(&String::from_utf8_lossy(&out)).context("docker published no loopback port")
}

pub fn parse_host_port(out: &str) -> Option<u16> {
    out.lines()
        .filter_map(|l| l.trim().rsplit_once(':'))
        .filter(|(h, _)| *h == "127.0.0.1" || *h == "0.0.0.0")
        .find_map(|(_, p)| p.trim().parse().ok())
}

/// The name is reusable. Pin a snapshot pause to the exact container so a
/// later worker never resumes a replacement or an operator's existing pause.
async fn pause_state(name: &str) -> Result<(String, bool)> {
    let out = docker(
        &["inspect".into(), "--format".into(), "{{.Id}} {{.State.Paused}}".into(), name.into()],
        None, Duration::from_secs(10),
    ).await?;
    let text = String::from_utf8(out)?;
    let (id, paused) = text.trim().split_once(' ').context("bad container pause state")?;
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("invalid container id");
    }
    Ok((id.into(), paused.parse()?))
}

/// What [`snapshot_state`] fails with when it finds the container paused
/// before pausing it itself.
pub const ALREADY_PAUSED: &str = "container was already paused";

/// Is the app's container paused right now?
pub async fn paused(app_id: &str) -> Result<bool> {
    Ok(pause_state(&container_name(app_id)).await?.1)
}

/// Resume the app's container.
pub async fn unpause(app_id: &str) -> Result<()> {
    docker(&["unpause".into(), container_name(app_id)], None, Duration::from_secs(30)).await?;
    Ok(())
}

/// Only called outside an active snapshot, after a worker restart or a
/// failed unpause. A missing marker is left to the supervisor, which resumes
/// a container it finds paused while no snapshot of this node is running.
pub async fn recover_pause(app_id: &str, marker: &Path) -> Result<()> {
    let expected = match std::fs::read_to_string(marker) {
        Ok(id) => id,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    let (id, paused) = pause_state(&container_name(app_id)).await?;
    if paused && id == expected {
        docker(&["unpause".into(), id], None, Duration::from_secs(30)).await?;
        tracing::warn!(app = %app_id, "apps: resumed an interrupted snapshot");
    }
    std::fs::remove_file(marker)?;
    Ok(())
}

/// Stream the paused container's state to the encrypted chunk store. Do not
/// publish the result unless both the pipe and docker cp finished successfully.
pub async fn snapshot_state(
    path: &str, store: &ChunkStore, key: &[u8; 32], manifest: SnapManifest, limit: u64,
    marker: Option<&Path>,
) -> Result<(String, u64)> {
    use std::process::Stdio;
    let (name, paused) = pause_state(&container_name(&manifest.app_id)).await?;
    if paused { bail!("{ALREADY_PAUSED}"); }
    let control = Duration::from_secs(30);
    if let Some(file) = marker {
        std::fs::write(file, &name).context("save snapshot pause owner")?;
    }
    if let Err(e) = docker(&["pause".into(), name.clone()], None, control).await {
        // A pause that timed out here can still land in the daemon. Look before
        // forgetting it: resume the container if it is paused, and keep the
        // marker when that cannot be established, so the next pass recovers it.
        match pause_state(&name).await {
            Ok((_, false)) => {
                if let Some(file) = marker { let _ = std::fs::remove_file(file); }
            }
            Ok((id, true)) => {
                if docker(&["unpause".into(), id], None, control).await.is_ok()
                    && let Some(file) = marker
                {
                    let _ = std::fs::remove_file(file);
                }
            }
            Err(_) => {}
        }
        return Err(e);
    }
    let mut batch = snapshot::WriteBatch::default();
    let result = async {
        let mut child = crate::container::command()
            .args(["cp", &format!("{name}:{path}"), "-"])
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
            .kill_on_drop(true).spawn().context("run docker cp")?;
        let stdout = child.stdout.take().context("docker cp stdout")?;
        let saved = batch.save(store, key, manifest, stdout, limit).await?;
        let status = tokio::time::timeout(control, child.wait()).await.context("finish docker cp")??;
        if !status.success() { bail!("docker cp exited with {status}"); }
        Ok(saved)
    }.await;
    let resume = docker(&["unpause".into(), name], None, control).await;
    if result.is_err() || resume.is_err() {
        batch.rollback(store).await;
    }
    resume.context("unpause after snapshot")?;
    if let Some(file) = marker { let _ = std::fs::remove_file(file); }
    result
}

/// The image that unpacks a snapshot into an app's state volume: busybox
/// 1.36, pinned by its multi-arch index digest.
pub const RESTORE_HELPER: &str =
    "busybox@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662";

/// The `docker run` argv that unpacks a state tar (from [`snapshot_state`],
/// whose entries start with the state directory's own name) into the app's
/// volume. Pure, so it is tested without docker.
pub fn restore_args(app_id: &str) -> Vec<String> {
    vec![
        "run".into(),
        "--rm".into(),
        "--interactive".into(),
        "--network".into(),
        "none".into(),
        "--label".into(),
        format!("{LABEL}.restore={app_id}"),
        "--volume".into(),
        format!("{}:/restore", volume_name(app_id)),
        RESTORE_HELPER.into(),
        "tar".into(),
        "-x".into(),
        "-f".into(),
        "-".into(),
        "-C".into(),
        "/restore".into(),
        "--strip-components=1".into(),
        // Owners as the numbers the snapshot recorded: a name is not looked
        // up in the helper's own /etc/passwd, where it can mean another uid.
        "--numeric-owner".into(),
    ]
}

/// Owner and permission bits of a directory.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DirMeta {
    pub uid: u32,
    pub gid: u32,
    pub mode: u32,
}

fn tar_octal(field: &[u8]) -> Option<u64> {
    let s = std::str::from_utf8(field).ok()?;
    let s = s.trim_matches(|c| c == '\0' || c == ' ');
    u64::from_str_radix(s, 8).ok()
}

/// The owner and mode of the state directory itself, from the first header
/// of its snapshot tar. `docker cp` writes the directory as the first entry
/// (`data/`); unpacking with `--strip-components=1` drops that entry, so the
/// volume's own directory would stay root-owned, and an app that runs as
/// another user could not create a file in it (issue 924). None when the
/// first entry is not a plain top-level directory header (an extended
/// header, numbers too large for the octal fields): the caller then leaves
/// the owner to [`prepare_state_dir`]'s other rule.
pub fn tar_top_dir(header: &[u8]) -> Option<DirMeta> {
    if header.len() < 512 || header[156] != b'5' {
        return None;
    }
    let name = header[..100].split(|b| *b == 0).next()?;
    let name = name.strip_suffix(b"/").unwrap_or(name);
    if name.is_empty() || name.contains(&b'/') {
        return None;
    }
    Some(DirMeta {
        uid: u32::try_from(tar_octal(&header[108..116])?).ok()?,
        gid: u32::try_from(tar_octal(&header[116..124])?).ok()?,
        mode: (tar_octal(&header[100..108])? & 0o7777) as u32,
    })
}

/// The contents of the first entry of a tar, when it is a regular file of at
/// most 1 MiB (what `docker cp container:/etc/passwd -` writes).
pub fn tar_first_file(tar: &[u8]) -> Option<String> {
    if tar.len() < 512 || !matches!(tar[156], b'0' | 0) {
        return None;
    }
    let size = usize::try_from(tar_octal(&tar[124..136])?).ok()?;
    if size > 1 << 20 {
        return None;
    }
    let body = tar.get(512..512 + size)?;
    Some(String::from_utf8_lossy(body).into_owned())
}

/// Does `Config.User` need the image's `/etc/passwd` or `/etc/group` to
/// become numbers? Not when it is empty (root) or `uid:gid` in digits.
pub fn user_needs_lookup(spec: &str) -> bool {
    let spec = spec.trim();
    if spec.is_empty() {
        return false;
    }
    match spec.split_once(':') {
        Some((u, g)) => u.parse::<u32>().is_err() || g.parse::<u32>().is_err(),
        // A bare uid takes its group from /etc/passwd when it is listed there.
        None => true,
    }
}

/// An image's `Config.User` (`node`, `1000`, `1000:1000`, `node:staff`) as
/// uid and gid, the way docker resolves it against the image's own
/// `/etc/passwd` and `/etc/group`. None for an empty user (root, nothing to
/// do) and for a name those files do not list.
pub fn resolve_user(spec: &str, passwd: &str, group: &str) -> Option<(u32, u32)> {
    let spec = spec.trim();
    if spec.is_empty() {
        return None;
    }
    let (user, grp) = match spec.split_once(':') {
        Some((u, g)) => (u, Some(g)),
        None => (spec, None),
    };
    // name:x:uid:gid:...
    let entries = || {
        passwd.lines().filter_map(|l| {
            let mut f = l.split(':');
            let name = f.next()?;
            let (uid, gid) = (f.nth(1)?.parse::<u32>().ok()?, f.next()?.parse::<u32>().ok()?);
            Some((name, uid, gid))
        })
    };
    let (uid, primary) = match user.parse::<u32>() {
        // A uid /etc/passwd does not list runs with group 0.
        Ok(uid) => (uid, entries().find(|e| e.1 == uid).map(|e| e.2).unwrap_or(0)),
        Err(_) => entries().find(|e| e.0 == user).map(|e| (e.1, e.2))?,
    };
    let gid = match grp {
        None => primary,
        Some(g) => match g.parse::<u32>() {
            Ok(gid) => gid,
            // name:x:gid:members
            Err(_) => group.lines().find_map(|l| {
                let mut f = l.split(':');
                (f.next()? == g).then(|| f.nth(1)?.parse::<u32>().ok()).flatten()
            })?,
        },
    };
    Some((uid, gid))
}

/// The shell lines that give a state volume's own directory (mounted at
/// `/restore` in the helper) its owner: first what the snapshot recorded for
/// it, then, when it is still root's and the app runs as another user, that
/// user. Only numbers go into the script. None: nothing to do.
pub fn state_dir_script(meta: Option<DirMeta>, user: Option<(u32, u32)>) -> Option<String> {
    let mut lines = Vec::new();
    if let Some(m) = meta {
        lines.push(format!("chown {}:{} /restore && chmod {:o} /restore", m.uid, m.gid, m.mode));
    }
    if let Some((uid, gid)) = user.filter(|(uid, _)| *uid != 0) {
        lines.push(format!("if [ \"$(stat -c %u /restore)\" = 0 ]; then chown {uid}:{gid} /restore; fi"));
    }
    (!lines.is_empty()).then(|| lines.join("\n"))
}

/// The file the write probe creates and removes in the state directory.
pub const WRITE_PROBE_FILE: &str = ".c0mpute-write-probe";

/// The helper `docker run` argv over an app's state volume (mounted at
/// `/restore`, no network), as `user` when given, running `script`.
pub fn state_helper_args(app_id: &str, user: Option<(u32, u32)>, script: &str) -> Vec<String> {
    let mut a: Vec<String> = vec![
        "run".into(),
        "--rm".into(),
        "--network".into(),
        "none".into(),
        "--label".into(),
        format!("{LABEL}.restore={app_id}"),
    ];
    if let Some((uid, gid)) = user {
        a.push("--user".into());
        a.push(format!("{uid}:{gid}"));
    }
    a.extend([
        "--volume".into(),
        format!("{}:/restore", volume_name(app_id)),
        RESTORE_HELPER.into(),
        "sh".into(),
        "-c".into(),
        script.into(),
    ]);
    a
}

/// The uid and gid the app's (created) container runs as, when that is not
/// root: its `Config.User` (the image's `USER`), resolved against the
/// container's own `/etc/passwd` and `/etc/group` when it is a name.
async fn container_user(app_id: &str) -> Option<(u32, u32)> {
    let name = container_name(app_id);
    let out = docker(
        &["inspect".into(), "--format".into(), "{{.Config.User}}".into(), name.clone()],
        None,
        Duration::from_secs(20),
    )
    .await
    .ok()?;
    let spec = String::from_utf8_lossy(&out).trim().to_string();
    if spec.is_empty() {
        return None;
    }
    let (mut passwd, mut group) = (String::new(), String::new());
    if user_needs_lookup(&spec) {
        for (file, into) in [("/etc/passwd", &mut passwd), ("/etc/group", &mut group)] {
            if let Ok(tar) = docker(&["cp".into(), format!("{name}:{file}"), "-".into()], None, Duration::from_secs(30)).await {
                *into = tar_first_file(&tar).unwrap_or_default();
            }
        }
    }
    resolve_user(&spec, &passwd, &group).filter(|(uid, _)| *uid != 0)
}

/// Before a stateful app's container starts (it is created, so its volume
/// exists): make the state directory itself belong to who the snapshot says
/// (`meta`), or to the user the container runs as when it is still root's,
/// then check that user can create a file in it. Returns what is wrong when
/// it cannot, for `apps status`; None when it can, or when nothing could be
/// checked (the app runs as root, or the helper did not run). Never fails
/// the start: an app that only reads its state still serves.
pub async fn prepare_state_dir(app_id: &str, state_path: &str, meta: Option<DirMeta>) -> Option<String> {
    let user = container_user(app_id).await;
    if meta.is_none() && user.is_none() {
        return None;
    }
    if !image_present(RESTORE_HELPER).await
        && let Err(e) = pull(RESTORE_HELPER).await
    {
        tracing::warn!(app = %app_id, err = %format!("{e:#}"), "apps: no helper image to check the state directory's owner");
        return None;
    }
    if let Some(script) = state_dir_script(meta, user)
        && let Err(e) = docker(&state_helper_args(app_id, None, &script), None, Duration::from_secs(60)).await
    {
        tracing::warn!(app = %app_id, err = %format!("{e:#}"), "apps: could not set the state directory's owner");
    }
    let (uid, gid) = user?;
    let probe = format!("f=/restore/{WRITE_PROBE_FILE}; : > \"$f\" && rm -f \"$f\"");
    match docker(&state_helper_args(app_id, Some((uid, gid)), &probe), None, Duration::from_secs(60)).await {
        Ok(_) => None,
        Err(e) => {
            let msg = format!("{e:#}");
            // Only a refusal by the filesystem is a finding; a helper that
            // could not run says nothing about the directory.
            if !(msg.contains("Permission denied") || msg.contains("Read-only file system")) {
                tracing::warn!(app = %app_id, err = %msg, "apps: the state write probe did not run");
                return None;
            }
            tracing::warn!(app = %app_id, uid, gid, path = %state_path, "apps: the app's user cannot write to its state directory");
            Some(format!(
                "state directory {state_path} is not writable by the user the app runs as (uid {uid}, gid {gid}): it cannot create files there, so writes fail (a database cannot make its journal)"
            ))
        }
    }
}

/// Put a state tar back into the app's (fresh) state volume before its
/// container is created. Not `docker cp` into a created container: with the
/// containerd image store (Docker 29) a container that never started has no
/// filesystem to copy into ("destination must be a directory"). Docker
/// leaves a non-empty named volume alone when the app container mounts it,
/// so the app starts on exactly this state.
///
/// Returns the owner and mode the snapshot recorded for the state directory
/// itself ([`tar_top_dir`]); [`prepare_state_dir`] puts them on the volume.
pub async fn restore_state(
    app_id: &str, store: &ChunkStore, key: &[u8; 32], index: &snapshot::Index,
) -> Result<Option<DirMeta>> {
    use std::process::Stdio;
    if !image_present(RESTORE_HELPER).await {
        pull(RESTORE_HELPER).await.context("pull the restore helper image")?;
    }
    let mut child = crate::container::command()
        .args(restore_args(app_id))
        .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
        .kill_on_drop(true).spawn().context("start snapshot restore")?;
    let stdin = child.stdin.take().context("snapshot restore stdin")?;
    let mut stdin = HeadTee { inner: stdin, head: Vec::with_capacity(512) };
    snapshot::load_into(store, key, index, &mut stdin).await?;
    let meta = tar_top_dir(&stdin.head);
    drop(stdin);
    let status = tokio::time::timeout(Duration::from_secs(300), child.wait()).await
        .context("finish snapshot restore")??;
    if !status.success() { bail!("snapshot restore exited with {status}"); }
    Ok(meta)
}

/// A writer that also keeps the first 512 bytes written through it (the
/// first tar header of a state snapshot).
struct HeadTee<W> {
    inner: W,
    head: Vec<u8>,
}

impl<W: tokio::io::AsyncWrite + Unpin> tokio::io::AsyncWrite for HeadTee<W> {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let this = &mut *self;
        let polled = std::pin::Pin::new(&mut this.inner).poll_write(cx, buf);
        if let std::task::Poll::Ready(Ok(n)) = &polled {
            let want = 512usize.saturating_sub(this.head.len()).min(*n);
            this.head.extend_from_slice(&buf[..want]);
        }
        polled
    }

    fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

pub async fn logs(app_id: &str, tail: u32) -> Result<String> {
    let mut cmd = crate::container::command();
    cmd.args([
        "logs",
        "--tail",
        &tail.min(5000).to_string(),
        "--timestamps",
        &container_name(app_id),
    ])
    .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output()).await??;
    // docker logs writes the app's stdout and stderr to ours.
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    Ok(text)
}

/// Every app container on this box (by label), for sweeping.
pub async fn labelled() -> Vec<String> {
    docker(
        &s(&[
            "ps",
            "--all",
            "--filter",
            &format!("label={LABEL}"),
            "--format",
            &format!("{{{{.Label \"{LABEL}\"}}}}"),
        ]),
        None,
        Duration::from_secs(20),
    )
    .await
    .map(|o| {
        String::from_utf8_lossy(&o)
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect()
    })
    .unwrap_or_default()
}

/// Probe `health_path` on the loopback port: any answer below 500 is healthy.
pub async fn healthy(host_port: u16, path: &str) -> bool {
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return false;
    };
    match client
        .get(format!("http://127.0.0.1:{host_port}{path}"))
        .send()
        .await
    {
        Ok(r) => r.status().as_u16() < 500,
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apps::record::{AppRecord, tests::spec};

    #[test]
    fn create_args_are_locked_down() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let rec = AppRecord::sign(&kp, spec("demo"), 1).unwrap();
        let secret = BTreeMap::from([("DB_PASSWORD".to_string(), "hunter2".to_string())]);
        let a = create_args(&rec, &secret, &CreateOpts::default());
        let pair = |k: &str, v: &str| a.windows(2).any(|w| w[0] == k && w[1] == v);
        assert_eq!(a[0], "create");
        // Without the guard: docker's default bridge, as before, and no quota flag.
        assert!(!a.iter().any(|x| x == "--network" || x == "--storage-opt" || x == "--runtime"));
        assert!(pair("--memory", "256m") && pair("--memory-swap", "256m"));
        assert!(pair("--cpus", "0.500"));
        assert!(pair("--cap-drop", "ALL"));
        assert!(pair("--security-opt", "no-new-privileges"));
        assert!(
            pair("--publish", "127.0.0.1::8080"),
            "only loopback is published"
        );
        assert!(pair(
            "--volume",
            &format!("{}:/data", volume_name(&rec.app_id))
        ));
        assert!(pair("--env", "DB_PASSWORD=hunter2"));
        assert!(pair("--env", "NODE_ENV=production"));
        assert_eq!(a.last().unwrap(), rec.image_ref());
        assert!(!a.iter().any(|x| x == "--privileged"
            || x.contains("network=host")
            || x == "--restart"
            || x == "sh"));
        assert!(!a.iter().any(|x| x.starts_with("SYS_") || x == "NET_ADMIN"));
    }

    #[test]
    fn a_streaming_copy_gets_its_mounts_and_the_nodes_env_last() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let mut sp = spec("demo");
        sp.env.insert("C0MPUTE_ROLE".into(), "primary".into());
        let rec = AppRecord::sign(&kp, sp, 1).unwrap();
        let secret = BTreeMap::from([("C0MPUTE_ROLE".to_string(), "primary".to_string())]);
        let ctl = super::super::sock::CtlDir::new(std::path::Path::new("/srv/apps"), &rec.app_id);
        let opts = CreateOpts {
            extra_args: ctl.mount_args(),
            extra_env: BTreeMap::from([("C0MPUTE_ROLE".to_string(), "standby".to_string())]),
            ..Default::default()
        };
        let a = create_args(&rec, &secret, &opts);
        let last_role = a.iter().rposition(|x| x.starts_with("C0MPUTE_ROLE=")).unwrap();
        assert_eq!(a[last_role], "C0MPUTE_ROLE=standby", "docker keeps the last --env: the node's");
        assert!(a.windows(2).any(|w| w[0] == "--volume" && w[1].ends_with(":/run/c0mpute/up:ro")));
        assert_eq!(a.last().unwrap(), rec.image_ref(), "the image stays last");
        assert!(!create_args(&rec, &secret, &CreateOpts::default()).iter().any(|x| x.contains("/run/c0mpute")));
    }

    #[test]
    fn a_vm_runtime_wraps_the_same_locked_down_container() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let rec = AppRecord::sign(&kp, spec("demo"), 1).unwrap();
        let opts = CreateOpts { network: Some(APPS_NETWORK), layer_quota_mb: None, runtime: Some("kata".into()), ..Default::default() };
        let a = create_args(&rec, &BTreeMap::new(), &opts);
        let pair = |k: &str, v: &str| a.windows(2).any(|w| w[0] == k && w[1] == v);
        assert!(pair("--runtime", "kata"));
        assert_eq!(a.iter().filter(|x| *x == "--runtime").count(), 1);
        // Still capped, guarded and published on loopback only.
        assert!(pair("--cap-drop", "ALL") && pair("--memory", "256m"));
        assert!(pair("--network", "c0mpute-apps") && pair("--publish", "127.0.0.1::8080"));
        assert_eq!(a.last().unwrap(), rec.image_ref());
    }

    #[test]
    fn vm_runtimes_are_found_and_chosen() {
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let found = parse_runtimes(r#"{"io.containerd.runc.v2":{"path":"runc"},"kata-qemu":{"runtimeType":"io.containerd.kata-qemu.v2"},"runc":{"path":"runc"}}"#);
        assert_eq!(found, names(&["io.containerd.runc.v2", "kata-qemu", "runc"]));
        assert_eq!(pick_vm_runtime(&found, ""), Some("kata-qemu".into()));
        assert_eq!(pick_vm_runtime(&names(&["kata-fc", "kata"]), ""), Some("kata".into()), "best first");
        assert_eq!(pick_vm_runtime(&names(&["kata-stratovirt"]), ""), Some("kata-stratovirt".into()));
        assert_eq!(pick_vm_runtime(&names(&["runc", "runsc"]), ""), None, "gVisor is not a VM");
        // A named runtime is used only when docker has it.
        assert_eq!(pick_vm_runtime(&found, "kata-clh"), None);
        assert_eq!(pick_vm_runtime(&names(&["kata", "kata-clh"]), "kata-clh"), Some("kata-clh".into()));
        assert!(parse_runtimes("").is_empty() && parse_runtimes("null").is_empty());
    }

    #[test]
    fn isolation_decides_the_runtime_and_fails_closed() {
        assert_eq!(Isolation::parse(""), (Isolation::Auto, true));
        assert_eq!(Isolation::parse(" VM "), (Isolation::Vm, true));
        assert_eq!(Isolation::parse("container"), (Isolation::Container, true));
        assert_eq!(Isolation::parse("vmm"), (Isolation::Vm, false), "a typo is read as the strict choice");
        assert_eq!(runtime_for(Isolation::Auto, Some("kata")), Ok(Some("kata".into())));
        assert_eq!(runtime_for(Isolation::Auto, None), Ok(None));
        assert_eq!(runtime_for(Isolation::Vm, Some("kata")), Ok(Some("kata".into())));
        assert!(runtime_for(Isolation::Vm, None).is_err());
        assert_eq!(runtime_for(Isolation::Container, Some("kata")), Ok(None));
    }

    #[test]
    fn guarded_apps_join_the_apps_network_and_stay_published_on_loopback() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let rec = AppRecord::sign(&kp, spec("demo"), 1).unwrap();
        let opts = CreateOpts { network: Some(APPS_NETWORK), layer_quota_mb: Some(2048), runtime: None, ..Default::default() };
        let a = create_args(&rec, &BTreeMap::new(), &opts);
        let pair = |k: &str, v: &str| a.windows(2).any(|w| w[0] == k && w[1] == v);
        assert!(pair("--network", "c0mpute-apps"));
        assert!(pair("--storage-opt", "size=2048m"));
        // The proxy still reaches it the same way, and the image is still last.
        assert!(pair("--publish", "127.0.0.1::8080"));
        assert_eq!(a.last().unwrap(), rec.image_ref());
        assert_eq!(a.iter().filter(|x| *x == "--network").count(), 1);
    }

    #[test]
    fn a_reused_or_ipv6_enabled_docker_bridge_is_not_considered_guarded() {
        let safe = serde_json::json!([{
            "Name": "c0mpute-apps",
            "Driver": "bridge",
            "EnableIPv6": false,
            "Options": {
                "com.docker.network.bridge.name": "c0apps0",
                "com.docker.network.bridge.enable_icc": "false"
            },
            "Labels": {"c0mpute.apps": "1"}
        }]);
        assert!(inspect_guarded_network(&safe).is_ok());

        for (path, unsafe_value) in [
            (vec!["0", "EnableIPv6"], serde_json::json!(true)),
            (vec!["0", "Driver"], serde_json::json!("macvlan")),
            (vec!["0", "Name"], serde_json::json!("bridge")),
            (vec!["0", "Options", "com.docker.network.bridge.name"], serde_json::json!("br0")),
            (vec!["0", "Options", "com.docker.network.bridge.enable_icc"], serde_json::json!("true")),
            (vec!["0", "Labels", "c0mpute.apps"], serde_json::json!("0")),
        ] {
            let mut network = safe.clone();
            let mut current = &mut network[0];
            for segment in &path[1..path.len() - 1] {
                current = &mut current[*segment];
            }
            current[path[path.len() - 1]] = unsafe_value;
            assert!(inspect_guarded_network(&network).is_err(), "{path:?}");
        }
        assert!(inspect_guarded_network(&serde_json::json!([])).is_err());
    }

    #[test]
    fn the_guard_decides_the_network_and_require_refuses_without_it() {
        assert_eq!(network_for(true, false), Ok(Some(APPS_NETWORK)));
        assert_eq!(network_for(true, true), Ok(Some(APPS_NETWORK)));
        // No guard (a non-root worker): the default bridge, as before.
        assert_eq!(network_for(false, false), Ok(None));
        let err = network_for(false, true).unwrap_err();
        assert!(err.contains("require_egress_guard"), "{err}");
    }

    #[test]
    fn apps_guard_blocks_private_ranges_and_the_host_but_lets_replies_back() {
        let rules = guard_rules(APPS_BRIDGE);
        let has = |needle: &[&str]| rules.iter().any(|r| r.iter().map(String::as_str).eq(needle.iter().copied()));
        // The same forward rules container.run puts on its bridge.
        for range in crate::container_run::GUARDED_RANGES {
            assert!(has(&["DOCKER-USER", "-i", "c0apps0", "-d", range, "-j", "DROP"]), "{range}");
        }
        assert!(crate::container_run::GUARDED_RANGES.contains(&"169.254.0.0/16"), "cloud metadata");
        // To the host: only replies to connections the host opened (the
        // published loopback port); a blanket drop would cut the proxy off.
        assert!(has(&["INPUT", "-i", "c0apps0", "-m", "conntrack", "!", "--ctstate", "ESTABLISHED", "-j", "DROP"]));
        assert!(!has(&["INPUT", "-i", "c0apps0", "-j", "DROP"]));
        assert_eq!(rules.iter().filter(|r| r[0] == "INPUT").count(), 1);
        assert!(has(&["DOCKER-USER", "-i", "c0apps0", "-p", "tcp", "-m", "multiport", "--dports", "25,465,587", "-j", "DROP"]), "no outbound mail");
        assert!(rules.iter().all(|r| r.contains(&"c0apps0".to_string()) && r.last().unwrap() == "DROP"));
    }

    #[test]
    fn layer_quota_only_on_overlay2_over_xfs_with_project_quotas() {
        assert!(quota_supported("overlay2", "xfs", "rw,relatime,attr2,inode64,prjquota"));
        assert!(quota_supported("overlay2", "xfs", "rw,pquota"));
        assert!(!quota_supported("overlay2", "xfs", "rw,relatime,noquota"));
        assert!(!quota_supported("overlay2", "extfs", "rw,relatime,prjquota"), "ext4, like most hosts");
        assert!(!quota_supported("overlayfs", "xfs", "rw,prjquota"), "the containerd image store");
        assert!(!quota_supported("", "", ""));
        let mounts = "/dev/sda1 / ext4 rw,relatime 0 0\n/dev/sdb1 /var/lib/docker xfs rw,noatime,prjquota 0 0\nproc /proc proc rw 0 0\n";
        assert_eq!(mount_options(mounts, Path::new("/var/lib/docker")), Some("rw,noatime,prjquota"));
        assert_eq!(mount_options(mounts, Path::new("/var/lib/docker/overlay2")), Some("rw,noatime,prjquota"));
        assert_eq!(mount_options(mounts, Path::new("/var/lib/dockerx")), Some("rw,relatime"), "a prefix of the name is not the mount");
        assert_eq!(mount_options("", Path::new("/var/lib/docker")), None);
    }

    #[test]
    fn disk_limit_arithmetic() {
        const MIB: u64 = 1 << 20;
        const GIB: u64 = 1 << 30;
        let limit = 2048 * MIB;
        let (free, floor) = (100 * GIB, 20 * GIB);
        // Under the limit with room on the host: nothing to do.
        assert_eq!(disk_verdict(500 * MIB, 900 * MIB, limit, free, floor), None);
        assert_eq!(disk_verdict(1024 * MIB, 1024 * MIB, limit, free, floor), None, "exactly the limit is fine");
        // Layer plus state over the limit: stopped, state kept.
        let stop = disk_verdict(1500 * MIB, 600 * MIB, limit, free, floor).unwrap();
        assert!(!stop.drop_state);
        assert!(stop.reason.contains("2100 MiB") && stop.reason.contains("2048 MiB limit"), "{}", stop.reason);
        // State larger than the old ceiling is valid, up to any operator quota.
        assert_eq!(disk_verdict(0, 2 * GIB, limit, free, floor), None);
        assert!(!disk_verdict(0, limit + 1, limit, free, floor).unwrap().drop_state);
        assert!(!disk_verdict(0, 300 * MIB, 256 * MIB, free, floor).unwrap().drop_state);
        assert_eq!(crate::apps::DEFAULT_MAX_DISK_MB, 0);
        assert_eq!(disk_verdict(5 * GIB, 60 * GIB, 0, free, floor), None);
        assert!(disk_verdict(0, 2 * GIB, 0, floor - 1, floor).is_some());
        // The host under the floor container.run keeps: stopped, state kept.
        let stop = disk_verdict(MIB, MIB, limit, 19 * GIB, floor).unwrap();
        assert!(!stop.drop_state && stop.reason.contains("19 GiB free"), "{}", stop.reason);
        // Sizes that would overflow do not wrap into "fine".
        assert!(disk_verdict(u64::MAX, 1, limit, free, floor).is_some());
        // An unknown docker disk (free MAX, floor 0) never stops an app by itself.
        assert_eq!(disk_verdict(0, 0, limit, u64::MAX, 0), None);
    }

    #[test]
    fn restore_unpacks_into_the_volume_offline() {
        let a = restore_args("abc");
        let pair = |k: &str, v: &str| a.windows(2).any(|w| w[0] == k && w[1] == v);
        assert_eq!(a[0], "run");
        assert!(pair(
            "--volume",
            &format!("{}:/restore", volume_name("abc"))
        ));
        assert!(pair("--network", "none"), "the helper has no network");
        assert!(a.iter().any(|x| x == RESTORE_HELPER) && RESTORE_HELPER.contains("@sha256:"));
        assert!(a.iter().any(|x| x == "--strip-components=1"));
        assert_eq!(a.last().unwrap(), "--numeric-owner", "owners are restored as numbers");
    }

    /// A ustar header as `docker cp` writes it.
    fn tar_header(name: &str, kind: u8, mode: u32, uid: u32, gid: u32, size: usize) -> Vec<u8> {
        let mut h = vec![0u8; 512];
        h[..name.len()].copy_from_slice(name.as_bytes());
        h[100..108].copy_from_slice(format!("{mode:07o}\0").as_bytes());
        h[108..116].copy_from_slice(format!("{uid:07o}\0").as_bytes());
        h[116..124].copy_from_slice(format!("{gid:07o}\0").as_bytes());
        h[124..136].copy_from_slice(format!("{size:011o}\0").as_bytes());
        h[156] = kind;
        h[257..262].copy_from_slice(b"ustar");
        h
    }

    #[test]
    fn the_state_directory_owner_is_read_from_the_snapshot() {
        // Issue 924: /data owned by node (1000), mode 0750, is the first entry.
        let h = tar_header("data/", b'5', 0o40750, 1000, 1000, 0);
        assert_eq!(tar_top_dir(&h), Some(DirMeta { uid: 1000, gid: 1000, mode: 0o750 }));
        // Not a directory, not the top directory, too short, or numbers that
        // are not octal text (a base-256 uid): nothing is guessed.
        assert_eq!(tar_top_dir(&tar_header("data/f", b'0', 0o644, 1000, 1000, 3)), None);
        assert_eq!(tar_top_dir(&tar_header("data/sub/", b'5', 0o755, 1000, 1000, 0)), None);
        assert_eq!(tar_top_dir(&tar_header("PaxHeaders/x", b'x', 0o644, 0, 0, 10)), None);
        assert_eq!(tar_top_dir(&h[..500]), None);
        let mut big = h.clone();
        big[108] = 0x80;
        assert_eq!(tar_top_dir(&big), None);
    }

    #[test]
    fn image_users_resolve_like_docker() {
        let passwd = "root:x:0:0:root:/root:/bin/sh\nnode:x:1000:1000::/home/node:/bin/sh\nweb:x:33:34::/var/www:/bin/false\n";
        let group = "root:x:0:\nstaff:x:50:node\nnode:x:1000:\n";
        assert_eq!(resolve_user("", passwd, group), None);
        assert_eq!(resolve_user("node", passwd, group), Some((1000, 1000)));
        assert_eq!(resolve_user("web", passwd, group), Some((33, 34)));
        assert_eq!(resolve_user("1000", passwd, group), Some((1000, 1000)));
        assert_eq!(resolve_user("4242", passwd, group), Some((4242, 0)), "an unlisted uid runs with group 0");
        assert_eq!(resolve_user("1000:50", "", ""), Some((1000, 50)));
        assert_eq!(resolve_user("node:staff", passwd, group), Some((1000, 50)));
        assert_eq!(resolve_user("nobody", passwd, group), None, "an unknown name is not guessed");
        assert_eq!(resolve_user("node:wheel", passwd, group), None);
        assert_eq!(resolve_user("root", passwd, group), Some((0, 0)));
        assert!(!user_needs_lookup("") && !user_needs_lookup("1000:1000"));
        assert!(user_needs_lookup("node") && user_needs_lookup("1000") && user_needs_lookup("1000:staff"));
    }

    #[test]
    fn passwd_is_read_from_a_docker_cp_tar() {
        let body = b"node:x:1000:1000::/home/node:/bin/sh\n";
        let mut tar = tar_header("passwd", b'0', 0o644, 0, 0, body.len());
        tar.extend_from_slice(body);
        tar.resize(2048, 0);
        assert_eq!(tar_first_file(&tar).as_deref(), Some(std::str::from_utf8(body).unwrap()));
        assert_eq!(tar_first_file(&tar_header("etc/", b'5', 0o755, 0, 0, 0)), None);
        assert_eq!(tar_first_file(&tar_header("passwd", b'0', 0o644, 0, 0, 4096)), None, "truncated");
    }

    #[test]
    fn the_state_directory_gets_its_owner_back() {
        // What the snapshot recorded comes first; a directory still root's
        // then goes to the user the app runs as. Only numbers are written.
        let s = state_dir_script(Some(DirMeta { uid: 1000, gid: 1000, mode: 0o750 }), Some((1000, 1000))).unwrap();
        let mut lines = s.lines();
        assert_eq!(lines.next(), Some("chown 1000:1000 /restore && chmod 750 /restore"));
        assert_eq!(lines.next(), Some("if [ \"$(stat -c %u /restore)\" = 0 ]; then chown 1000:1000 /restore; fi"));
        // An app that runs as root and has no snapshot: nothing to do.
        assert_eq!(state_dir_script(None, None), None);
        assert_eq!(state_dir_script(None, Some((0, 0))), None);
        // A fresh volume for a non-root app: only the conditional chown.
        assert!(state_dir_script(None, Some((1000, 1000))).unwrap().starts_with("if ["));

        let a = state_helper_args("abc", Some((1000, 1000)), "true");
        let pair = |k: &str, v: &str| a.windows(2).any(|w| w[0] == k && w[1] == v);
        assert!(pair("--network", "none") && pair("--user", "1000:1000"));
        assert!(pair("--volume", &format!("{}:/restore", volume_name("abc"))));
        assert_eq!(&a[a.len() - 3..], ["sh", "-c", "true"]);
        assert!(!state_helper_args("abc", None, "true").iter().any(|x| x == "--user"));
    }

    #[test]
    fn parses_docker_port_output() {
        assert_eq!(parse_host_port("127.0.0.1:49153\n"), Some(49153));
        assert_eq!(parse_host_port("0.0.0.0:3000\n[::]:3000\n"), Some(3000));
        assert_eq!(parse_host_port(""), None);
    }
}
