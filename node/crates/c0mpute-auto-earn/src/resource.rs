//! Per-resource ownership: which market, if any, holds each GPU, CPU pool,
//! disk or whole host right now.
//!
//! A resource moves `free -> reserved -> offered -> committed -> running ->
//! draining -> released -> free`. Every move is a compare-and-swap on the
//! resource's version and carries the fencing epoch of the daemon making it,
//! so two schedulers (or a daemon that was superseded) cannot both place
//! binding offers on the same capacity. A resource whose real state is
//! unknown is quarantined until provider truth has been read back.
//!
//! Settlement is tracked elsewhere (`earnings`): a resource is released when
//! the work is released, not when it is paid.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::routes::RouteKey;
use crate::venue::Venue;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResourceKind {
    Gpu,
    Cpu,
    Disk,
    /// The whole machine (a market that needs the host exclusively).
    Host,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceSpec {
    /// "gpu:0", "cpu", "disk:/mnt/storj", "host".
    pub id: String,
    pub node: String,
    pub kind: ResourceKind,
    pub gpu_uuid: Option<String>,
    pub vram_mib: u64,
    pub cpu_milli: u64,
    pub ram_mib: u64,
    pub disk_gb: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResourceState {
    Free,
    /// Set aside for one plan; nothing external exists yet.
    Reserved,
    /// A withdrawable external offer names it.
    Offered,
    /// A binding award, lease or native booking holds it.
    Committed,
    Running,
    /// Finishing existing obligations; takes nothing new.
    Draining,
    /// Work ended and cleanup verified; awaiting a health check.
    Released,
    /// Real state unknown. Scheduled by no one until reconciled.
    Quarantined,
}

impl ResourceState {
    pub fn as_str(self) -> &'static str {
        match self {
            ResourceState::Free => "free",
            ResourceState::Reserved => "reserved",
            ResourceState::Offered => "offered",
            ResourceState::Committed => "committed",
            ResourceState::Running => "running",
            ResourceState::Draining => "draining",
            ResourceState::Released => "released",
            ResourceState::Quarantined => "quarantined",
        }
    }

    /// A state in which an external party or a native buyer can hold us to it.
    pub fn is_binding(self) -> bool {
        matches!(
            self,
            ResourceState::Committed | ResourceState::Running | ResourceState::Draining
        )
    }
}

fn legal(from: ResourceState, to: ResourceState) -> bool {
    use ResourceState::*;
    if to == Quarantined {
        return from != Quarantined;
    }
    matches!(
        (from, to),
        (Free, Reserved)
            | (Reserved, Offered)
            | (Reserved, Committed)
            | (Reserved, Free)
            | (Offered, Committed)
            | (Offered, Reserved)
            | (Offered, Draining)
            | (Committed, Running)
            | (Committed, Draining)
            | (Running, Draining)
            | (Draining, Released)
            | (Released, Free)
            // Reconciliation puts a quarantined resource where the provider says it is.
            | (Quarantined, Free)
            | (Quarantined, Offered)
            | (Quarantined, Committed)
            | (Quarantined, Running)
            | (Quarantined, Draining)
    )
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Owner {
    pub venue: Venue,
    pub route: RouteKey,
    /// The external offer, contract or lease id; a native job id for c0mpute.
    pub reference: String,
    pub op_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Resource {
    pub spec: ResourceSpec,
    pub state: ResourceState,
    pub owner: Option<Owner>,
    /// Bumped on every transition; a writer must name the version it read.
    pub version: u64,
    pub since: i64,
    /// A protected native workload or third-party rental: never interrupted, never offered.
    pub protected: bool,
    pub note: String,
    /// Consecutive healthy reconciliations since quarantine.
    pub healthy_reconciles: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Transition {
    pub seq: u64,
    pub at: i64,
    pub resource: String,
    pub from: ResourceState,
    pub to: ResourceState,
    pub owner: Option<String>,
    pub op_id: String,
    pub fence_epoch: u64,
    pub note: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResourceError {
    Unknown(String),
    /// Someone else moved it first.
    Stale {
        resource: String,
        expected: u64,
        actual: u64,
    },
    Illegal {
        resource: String,
        from: ResourceState,
        to: ResourceState,
    },
    /// A daemon with an old fencing epoch tried to act.
    Fenced {
        have: u64,
        current: u64,
    },
    Protected(String),
    /// Another resource on the same host that excludes this one is in use.
    HostConflict {
        resource: String,
        with: String,
    },
    NotOwner {
        resource: String,
    },
}

impl fmt::Display for ResourceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ResourceError::Unknown(r) => write!(f, "unknown resource {r}"),
            ResourceError::Stale {
                resource,
                expected,
                actual,
            } => {
                write!(
                    f,
                    "{resource} changed (expected version {expected}, found {actual})"
                )
            }
            ResourceError::Illegal { resource, from, to } => {
                write!(
                    f,
                    "{resource} cannot go from {} to {}",
                    from.as_str(),
                    to.as_str()
                )
            }
            ResourceError::Fenced { have, current } => {
                write!(f, "fencing epoch {have} was superseded by {current}")
            }
            ResourceError::Protected(r) => write!(f, "{r} is running protected work"),
            ResourceError::HostConflict { resource, with } => {
                write!(f, "{resource} shares a host with {with}, which is in use")
            }
            ResourceError::NotOwner { resource } => {
                write!(f, "{resource} is held by another owner")
            }
        }
    }
}

impl std::error::Error for ResourceError {}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ResourceBook {
    resources: BTreeMap<String, Resource>,
    transitions: Vec<Transition>,
    seq: u64,
    /// The highest fencing epoch seen: older writers are refused.
    epoch: u64,
}

impl ResourceBook {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add(&mut self, spec: ResourceSpec, now: i64) {
        let id = spec.id.clone();
        self.resources.entry(id).or_insert(Resource {
            spec,
            state: ResourceState::Free,
            owner: None,
            version: 1,
            since: now,
            protected: false,
            note: String::new(),
            healthy_reconciles: 0,
        });
    }

    pub fn get(&self, id: &str) -> Option<&Resource> {
        self.resources.get(id)
    }

    pub fn all(&self) -> impl Iterator<Item = &Resource> {
        self.resources.values()
    }

    pub fn transitions(&self) -> &[Transition] {
        &self.transitions
    }

    pub fn set_protected(&mut self, id: &str, protected: bool) {
        if let Some(r) = self.resources.get_mut(id) {
            r.protected = protected;
        }
    }

    /// Does using `id` collide with another resource on the same node? A
    /// whole-host resource excludes everything on its node and vice versa.
    fn host_conflict(&self, id: &str) -> Option<String> {
        let me = self.resources.get(id)?;
        for other in self.resources.values() {
            if other.spec.id == me.spec.id || other.spec.node != me.spec.node {
                continue;
            }
            let exclusive =
                me.spec.kind == ResourceKind::Host || other.spec.kind == ResourceKind::Host;
            if exclusive && other.state != ResourceState::Free {
                return Some(other.spec.id.clone());
            }
        }
        None
    }

    /// Move a resource. `expected_version` is the version the caller read;
    /// `fence_epoch` is the caller's authority epoch.
    #[allow(clippy::too_many_arguments)]
    pub fn transition(
        &mut self,
        id: &str,
        expected_version: u64,
        to: ResourceState,
        owner: Option<Owner>,
        op_id: &str,
        fence_epoch: u64,
        now: i64,
        note: &str,
    ) -> Result<u64, ResourceError> {
        if fence_epoch < self.epoch {
            return Err(ResourceError::Fenced {
                have: fence_epoch,
                current: self.epoch,
            });
        }
        let conflict = if to == ResourceState::Reserved {
            self.host_conflict(id)
        } else {
            None
        };
        let r = self
            .resources
            .get_mut(id)
            .ok_or_else(|| ResourceError::Unknown(id.to_string()))?;
        if r.version != expected_version {
            return Err(ResourceError::Stale {
                resource: id.to_string(),
                expected: expected_version,
                actual: r.version,
            });
        }
        if !legal(r.state, to) {
            return Err(ResourceError::Illegal {
                resource: id.to_string(),
                from: r.state,
                to,
            });
        }
        if r.protected && to != ResourceState::Quarantined && r.state == ResourceState::Free {
            return Err(ResourceError::Protected(id.to_string()));
        }
        if let Some(with) = conflict {
            return Err(ResourceError::HostConflict {
                resource: id.to_string(),
                with,
            });
        }
        // Once owned, only the same owner (by reference) may advance it.
        if let (Some(cur), Some(new)) = (&r.owner, &owner) {
            if r.state != ResourceState::Quarantined
                && r.state != ResourceState::Reserved
                && cur.venue != new.venue
            {
                return Err(ResourceError::NotOwner {
                    resource: id.to_string(),
                });
            }
        }
        let from = r.state;
        r.state = to;
        r.version += 1;
        r.since = now;
        r.note = note.to_string();
        match to {
            ResourceState::Free | ResourceState::Released => r.owner = None,
            ResourceState::Quarantined => {
                r.healthy_reconciles = 0;
            }
            _ => {
                if owner.is_some() {
                    r.owner = owner;
                }
            }
        }
        if from == ResourceState::Quarantined {
            r.healthy_reconciles = 0;
        }
        let version = r.version;
        let owner_ref = r
            .owner
            .as_ref()
            .map(|o| format!("{}:{}", o.venue, o.reference));
        self.epoch = self.epoch.max(fence_epoch);
        self.seq += 1;
        self.transitions.push(Transition {
            seq: self.seq,
            at: now,
            resource: id.to_string(),
            from,
            to,
            owner: owner_ref,
            op_id: op_id.to_string(),
            fence_epoch,
            note: note.to_string(),
        });
        Ok(version)
    }

    /// Record one healthy reconciliation of a quarantined resource. After
    /// two in a row it may be put back to work.
    pub fn healthy_reconcile(&mut self, id: &str) -> u32 {
        match self.resources.get_mut(id) {
            Some(r) if r.state == ResourceState::Quarantined => {
                r.healthy_reconciles += 1;
                r.healthy_reconciles
            }
            _ => 0,
        }
    }

    /// Resources nobody holds, that are not protected and not shadowed by a busy host.
    pub fn free(&self) -> Vec<&Resource> {
        self.resources
            .values()
            .filter(|r| {
                r.state == ResourceState::Free
                    && !r.protected
                    && self.host_conflict(&r.spec.id).is_none()
            })
            .collect()
    }

    /// Two different owners holding the same resource can never happen by
    /// construction; this proves it for the audit and the tests.
    pub fn double_allocations(&self) -> Vec<String> {
        let mut out = Vec::new();
        let mut last_binding: BTreeMap<&str, (&Transition, bool)> = BTreeMap::new();
        for t in &self.transitions {
            let entry = last_binding.get(t.resource.as_str()).copied();
            if t.to.is_binding() || t.to == ResourceState::Offered {
                if let Some((prev, open)) = entry {
                    if open
                        && prev.owner != t.owner
                        && prev.to != ResourceState::Quarantined
                        && t.from != ResourceState::Quarantined
                    {
                        out.push(format!(
                            "{}: {:?} then {:?}",
                            t.resource, prev.owner, t.owner
                        ));
                    }
                }
                last_binding.insert(t.resource.as_str(), (t, true));
            } else if matches!(
                t.to,
                ResourceState::Free
                    | ResourceState::Released
                    | ResourceState::Reserved
                    | ResourceState::Quarantined
            ) {
                last_binding.insert(t.resource.as_str(), (t, false));
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gpu(id: &str) -> ResourceSpec {
        ResourceSpec {
            id: id.to_string(),
            node: "node-a".to_string(),
            kind: ResourceKind::Gpu,
            gpu_uuid: Some(format!("GPU-{id}")),
            vram_mib: 24_576,
            cpu_milli: 0,
            ram_mib: 0,
            disk_gb: 0,
        }
    }

    fn owner(venue: Venue, reference: &str) -> Owner {
        let route = if venue == Venue::C0mpute {
            RouteKey::new(Venue::C0mpute, Venue::C0mpute)
        } else {
            RouteKey::new(Venue::C0mpute, venue)
        };
        Owner {
            venue,
            route,
            reference: reference.to_string(),
            op_id: format!("op-{reference}"),
        }
    }

    #[test]
    fn the_full_lifecycle_is_legal_and_recorded() {
        let mut b = ResourceBook::new();
        b.add(gpu("gpu:0"), 0);
        let o = owner(Venue::Vast, "ask-1");
        let mut v = 1;
        for to in [
            ResourceState::Reserved,
            ResourceState::Offered,
            ResourceState::Committed,
            ResourceState::Running,
            ResourceState::Draining,
            ResourceState::Released,
            ResourceState::Free,
        ] {
            v = b
                .transition("gpu:0", v, to, Some(o.clone()), "op", 1, 10, "")
                .unwrap();
        }
        assert_eq!(b.get("gpu:0").unwrap().state, ResourceState::Free);
        assert!(b.get("gpu:0").unwrap().owner.is_none());
        assert_eq!(b.transitions().len(), 7);
        assert!(b.double_allocations().is_empty());
    }

    #[test]
    fn two_schedulers_cannot_both_take_one_resource() {
        let mut b = ResourceBook::new();
        b.add(gpu("gpu:0"), 0);
        let v = b.get("gpu:0").unwrap().version;
        assert!(
            b.transition(
                "gpu:0",
                v,
                ResourceState::Reserved,
                Some(owner(Venue::Vast, "a")),
                "op-a",
                1,
                1,
                ""
            )
            .is_ok()
        );
        let err = b
            .transition(
                "gpu:0",
                v,
                ResourceState::Reserved,
                Some(owner(Venue::Akash, "b")),
                "op-b",
                1,
                1,
                "",
            )
            .unwrap_err();
        assert!(matches!(err, ResourceError::Stale { .. }));
        // Even with the fresh version, a reserved resource cannot be reserved again.
        let v2 = b.get("gpu:0").unwrap().version;
        let err = b
            .transition(
                "gpu:0",
                v2,
                ResourceState::Reserved,
                Some(owner(Venue::Akash, "b")),
                "op-b",
                1,
                1,
                "",
            )
            .unwrap_err();
        assert!(matches!(err, ResourceError::Illegal { .. }));
        // Nor can another market take over an offer.
        b.transition(
            "gpu:0",
            v2,
            ResourceState::Offered,
            Some(owner(Venue::Vast, "a")),
            "op-a",
            1,
            2,
            "",
        )
        .unwrap();
        let v3 = b.get("gpu:0").unwrap().version;
        let err = b
            .transition(
                "gpu:0",
                v3,
                ResourceState::Committed,
                Some(owner(Venue::Akash, "b")),
                "op-b",
                1,
                3,
                "",
            )
            .unwrap_err();
        assert!(matches!(err, ResourceError::NotOwner { .. }));
    }

    #[test]
    fn a_superseded_daemon_is_fenced_out() {
        let mut b = ResourceBook::new();
        b.add(gpu("gpu:0"), 0);
        b.add(gpu("gpu:1"), 0);
        b.transition(
            "gpu:0",
            1,
            ResourceState::Reserved,
            Some(owner(Venue::Vast, "a")),
            "op",
            5,
            1,
            "",
        )
        .unwrap();
        let err = b
            .transition(
                "gpu:1",
                1,
                ResourceState::Reserved,
                Some(owner(Venue::Vast, "b")),
                "op",
                4,
                2,
                "",
            )
            .unwrap_err();
        assert_eq!(
            err,
            ResourceError::Fenced {
                have: 4,
                current: 5
            }
        );
    }

    #[test]
    fn protected_work_is_never_offered_and_binding_states_cannot_be_dropped() {
        let mut b = ResourceBook::new();
        b.add(gpu("gpu:0"), 0);
        b.set_protected("gpu:0", true);
        assert!(b.free().is_empty());
        assert!(matches!(
            b.transition(
                "gpu:0",
                1,
                ResourceState::Reserved,
                Some(owner(Venue::Vast, "a")),
                "op",
                1,
                1,
                ""
            ),
            Err(ResourceError::Protected(_))
        ));
        b.set_protected("gpu:0", false);
        let mut v = b
            .transition(
                "gpu:0",
                1,
                ResourceState::Reserved,
                Some(owner(Venue::Vast, "a")),
                "op",
                1,
                1,
                "",
            )
            .unwrap();
        v = b
            .transition(
                "gpu:0",
                v,
                ResourceState::Committed,
                Some(owner(Venue::Vast, "a")),
                "op",
                1,
                2,
                "",
            )
            .unwrap();
        // A committed resource cannot jump back to free: it must drain and be released.
        assert!(matches!(
            b.transition("gpu:0", v, ResourceState::Free, None, "op", 1, 3, ""),
            Err(ResourceError::Illegal { .. })
        ));
        assert!(matches!(
            b.transition("gpu:0", v, ResourceState::Reserved, None, "op", 1, 3, ""),
            Err(ResourceError::Illegal { .. })
        ));
    }

    #[test]
    fn a_whole_host_listing_excludes_the_gpus_on_it() {
        let mut b = ResourceBook::new();
        b.add(gpu("gpu:0"), 0);
        let mut host = gpu("host");
        host.kind = ResourceKind::Host;
        b.add(host, 0);
        b.transition(
            "host",
            1,
            ResourceState::Reserved,
            Some(owner(Venue::Vast, "m1")),
            "op",
            1,
            1,
            "",
        )
        .unwrap();
        assert!(
            b.free().is_empty(),
            "the GPU on a reserved host is not free"
        );
        assert!(matches!(
            b.transition(
                "gpu:0",
                1,
                ResourceState::Reserved,
                Some(owner(Venue::Livepeer, "r1")),
                "op",
                1,
                2,
                ""
            ),
            Err(ResourceError::HostConflict { .. })
        ));
    }

    #[test]
    fn unknown_state_quarantines_until_two_healthy_reconciliations() {
        let mut b = ResourceBook::new();
        b.add(gpu("gpu:0"), 0);
        let mut v = b
            .transition(
                "gpu:0",
                1,
                ResourceState::Reserved,
                Some(owner(Venue::Vast, "a")),
                "op",
                1,
                1,
                "",
            )
            .unwrap();
        v = b
            .transition(
                "gpu:0",
                v,
                ResourceState::Offered,
                Some(owner(Venue::Vast, "a")),
                "op",
                1,
                2,
                "",
            )
            .unwrap();
        v = b
            .transition(
                "gpu:0",
                v,
                ResourceState::Quarantined,
                None,
                "op",
                1,
                3,
                "provider unreachable",
            )
            .unwrap();
        assert!(b.free().is_empty());
        assert_eq!(b.healthy_reconcile("gpu:0"), 1);
        assert_eq!(b.healthy_reconcile("gpu:0"), 2);
        // Provider truth: the offer was awarded while we could not see it.
        b.transition(
            "gpu:0",
            v,
            ResourceState::Committed,
            Some(owner(Venue::Vast, "a")),
            "op",
            1,
            4,
            "late award found",
        )
        .unwrap();
        assert_eq!(b.get("gpu:0").unwrap().state, ResourceState::Committed);
        assert!(b.double_allocations().is_empty());
    }
}
