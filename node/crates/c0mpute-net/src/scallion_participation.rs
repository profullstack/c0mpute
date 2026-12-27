//! Scallion relay participation: which relay roles a node ADVERTISES, and a
//! small directory of the descriptors other nodes advertise.
//!
//! Nothing here carries traffic. A node that participates builds a signed
//! [`RelayDescriptor`] saying "I would act as guard and middle" (and, only
//! when its operator opted in, "as an exit to these ports") and publishes it.
//! Nodes that hear one check it with [`SignedRelayDescriptor::verify`] and
//! remember it. No circuit is built from the directory yet: link messages
//! between real nodes, the stream layer and the exit are not implemented
//! (see docs/protocol/scallion-participation.md). This is not a VPN.
//!
//! The rules this module enforces:
//!
//! - Relay participation (guard + middle) is the default for a worker.
//! - Exit is never implied. [`Participation::with_exit`] is the only way to
//!   get the exit role, it needs an explicit port list, and a node without
//!   it builds a descriptor with `exit = false` and no exit ports.
//! - [`Participation::off`] builds no descriptor at all.
//! - A directory entry exists only for a descriptor that verified and that
//!   names the peer it arrived from.
//! - The operator label is display only. Two relays are one family only when
//!   each one's signed [`RelayFamily`] declaration lists the other (mutual,
//!   the way Tor families work), so no relay can join or split someone
//!   else's family by copying a label.

use std::collections::{BTreeSet, HashMap};

use anyhow::{Result, anyhow, bail, ensure};
use libp2p::identity::{Keypair, PublicKey};

use crate::scallion_exit::ExitPolicy;
use crate::scallion_handshake::{
    MAX_CLOCK_SKEW_MS, MAX_DESCRIPTOR_LIFETIME_MS, MAX_EXIT_PORTS, RelayDescriptor, RelayRoles,
    SignedRelayDescriptor, VerifiedRelay,
};

/// The ports an exit allows when its operator opts in without naming any:
/// plain web traffic only. Chosen here, conservatively; an operator can list
/// others.
pub const DEFAULT_EXIT_PORTS: [u16; 2] = [80, 443];

/// How long a node's descriptor is valid for. Short, so a node that changes
/// its roles (or disappears) stops being listed soon.
pub const DESCRIPTOR_LIFETIME_MS: u64 = 6 * 60 * 60 * 1000;

/// A node signs a fresh descriptor once less than this much validity is left.
pub const DESCRIPTOR_REFRESH_BEFORE_MS: u64 = 3 * 60 * 60 * 1000;

/// Most relays a directory remembers.
pub const MAX_DIRECTORY_RELAYS: usize = 4096;

/// Most other relays one family declaration may list.
pub const MAX_FAMILY_MEMBERS: usize = 8;

/// What this node offers to do for Scallion. Fields are private so the exit
/// role cannot be switched on except through [`Participation::with_exit`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Participation {
    relay: bool,
    exit_ports: Vec<u16>,
}

impl Default for Participation {
    /// Guard and middle, never exit.
    fn default() -> Self {
        Self::relay_only()
    }
}

impl Participation {
    /// Not participating: no descriptor is built or published.
    pub fn off() -> Self {
        Self {
            relay: false,
            exit_ports: Vec::new(),
        }
    }

    /// Guard and middle. The default for every worker.
    pub fn relay_only() -> Self {
        Self {
            relay: true,
            exit_ports: Vec::new(),
        }
    }

    /// Guard, middle and exit, to `ports` only. The explicit opt-in: the
    /// ports go through the same checks as [`ExitPolicy::opt_in`] (at least
    /// one, never port 0) and the descriptor limit.
    pub fn with_exit(ports: impl IntoIterator<Item = u16>) -> Result<Self> {
        let ports: BTreeSet<u16> = ports.into_iter().collect();
        ExitPolicy::opt_in(ports.iter().copied())?;
        ensure!(
            ports.len() <= MAX_EXIT_PORTS,
            "a Scallion exit may list at most {MAX_EXIT_PORTS} ports"
        );
        Ok(Self {
            relay: true,
            exit_ports: ports.into_iter().collect(),
        })
    }

    /// Whether the node advertises any role.
    pub fn relays(&self) -> bool {
        self.relay
    }

    /// Whether the node advertises the exit role.
    pub fn exits(&self) -> bool {
        self.relay && !self.exit_ports.is_empty()
    }

    /// The advertised exit ports, sorted. Empty unless [`Self::exits`]: the
    /// only constructor that fills them is [`Self::with_exit`].
    pub fn exit_ports(&self) -> &[u16] {
        &self.exit_ports
    }

    /// The roles a descriptor would carry, or `None` when not participating.
    pub fn roles(&self) -> Option<RelayRoles> {
        self.relay.then(|| RelayRoles {
            guard: true,
            middle: true,
            exit: self.exits(),
        })
    }

    /// The descriptor this node would publish at `now_ms`, unsigned. `None`
    /// when not participating: such a node publishes nothing.
    pub fn descriptor(
        &self,
        peer_id: &str,
        noise_static: [u8; 32],
        operator: &str,
        now_ms: u64,
    ) -> Option<RelayDescriptor> {
        let roles = self.roles()?;
        Some(RelayDescriptor {
            peer_id: peer_id.to_string(),
            noise_static,
            roles,
            exit_ports: self.exit_ports().to_vec(),
            operator: operator.to_string(),
            issued_at_ms: now_ms,
            expires_at_ms: now_ms.saturating_add(DESCRIPTOR_LIFETIME_MS),
            // The builder does not know the node's reachability; the publish
            // path sets it before signing a v2 descriptor.
            reachable: false,
        })
    }
}

/// The role names of a descriptor, in circuit order. `guard` is the entry.
pub fn role_names(roles: RelayRoles) -> Vec<&'static str> {
    let mut names = Vec::with_capacity(3);
    if roles.guard {
        names.push("guard");
    }
    if roles.middle {
        names.push("middle");
    }
    if roles.exit {
        names.push("exit");
    }
    names
}

/// An operator label a descriptor accepts: printable ASCII, at most 64
/// bytes, trimmed. `None` when `raw` is empty or does not fit.
pub fn sanitize_operator(raw: &str) -> Option<String> {
    let s = raw.trim();
    (!s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_graphic() || b == b' '))
        .then(|| s.to_string())
}

// ---------------------------------------------------------------------------
// Family declarations
// ---------------------------------------------------------------------------

const FAMILY_DOMAIN: &[u8] = b"c0mpute/scallion/relay-family/v1\0";
const FAMILY_MAGIC: &[u8; 4] = b"SC1F";
const SIGNED_FAMILY_MAGIC: &[u8; 4] = b"SC1G";
const FAMILY_VERSION: u8 = 1;
const MAX_FAMILY_PEER_ID: usize = 128;
const MAX_FAMILY_BODY: usize = 2048;
const MAX_FAMILY_KEY: usize = 512;
const MAX_FAMILY_SIG: usize = 512;

/// A relay's statement of which other relays its operator also runs. It is
/// signed by the relay's own libp2p identity, separately from the relay
/// descriptor, so descriptors keep their existing format and verify exactly
/// as before; a relay that publishes no declaration has no family.
///
/// One declaration proves nothing about the relays it lists. Two relays are
/// treated as one family only when each lists the other
/// ([`RelayDirectory::same_family`], and the path planner's checks): an
/// attacker can name an honest relay in its own declaration but cannot make
/// the honest relay name it back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayFamily {
    pub peer_id: String,
    /// The other relays, by peer id. Sorted, distinct, never `peer_id`.
    pub members: Vec<String>,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
}

/// A configured family list (`[scallion] family`): trimmed, deduplicated,
/// sorted, without `own` peer id. Fails on a malformed peer id or more than
/// [`MAX_FAMILY_MEMBERS`] entries.
pub fn sanitize_family(raw: &[String], own: Option<&str>) -> Result<Vec<String>> {
    let members: BTreeSet<String> =
        raw.iter().map(|m| m.trim().to_string()).filter(|m| !m.is_empty() && Some(m.as_str()) != own).collect();
    for m in &members {
        check_family_peer(m)?;
    }
    ensure!(members.len() <= MAX_FAMILY_MEMBERS, "a Scallion family may list at most {MAX_FAMILY_MEMBERS} relays");
    Ok(members.into_iter().collect())
}

fn check_family_peer(peer: &str) -> Result<()> {
    ensure!(!peer.is_empty() && peer.len() <= MAX_FAMILY_PEER_ID, "invalid Scallion family peer id length");
    ensure!(peer.bytes().all(|b| b.is_ascii_alphanumeric()), "invalid Scallion family peer id");
    Ok(())
}

impl RelayFamily {
    /// A declaration for `peer_id` listing `members`, valid as long as a
    /// descriptor. Members are sorted and deduplicated; `peer_id` itself is
    /// left out. Fails on more than [`MAX_FAMILY_MEMBERS`] or a malformed id.
    pub fn new(peer_id: &str, members: impl IntoIterator<Item = String>, now_ms: u64) -> Result<Self> {
        let members: BTreeSet<String> = members.into_iter().filter(|m| m != peer_id).collect();
        let family = Self {
            peer_id: peer_id.to_string(),
            members: members.into_iter().collect(),
            issued_at_ms: now_ms,
            expires_at_ms: now_ms.saturating_add(DESCRIPTOR_LIFETIME_MS),
        };
        family.check()?;
        Ok(family)
    }

    fn check(&self) -> Result<()> {
        check_family_peer(&self.peer_id)?;
        ensure!(
            self.members.len() <= MAX_FAMILY_MEMBERS,
            "a Scallion family may list at most {MAX_FAMILY_MEMBERS} relays"
        );
        for m in &self.members {
            check_family_peer(m)?;
            ensure!(m != &self.peer_id, "a Scallion family must not list its own relay");
        }
        ensure!(
            self.members.windows(2).all(|w| w[0] < w[1]),
            "Scallion family members must be sorted and distinct"
        );
        ensure!(self.expires_at_ms > self.issued_at_ms, "Scallion family expires before it is issued");
        ensure!(
            self.expires_at_ms - self.issued_at_ms <= MAX_DESCRIPTOR_LIFETIME_MS,
            "Scallion family lifetime too long"
        );
        Ok(())
    }

    fn encode(&self) -> Result<Vec<u8>> {
        self.check()?;
        let mut out = Vec::with_capacity(64 + 53 * self.members.len());
        out.extend_from_slice(FAMILY_MAGIC);
        out.push(FAMILY_VERSION);
        out.push(self.peer_id.len() as u8);
        out.extend_from_slice(self.peer_id.as_bytes());
        out.push(self.members.len() as u8);
        for m in &self.members {
            out.push(m.len() as u8);
            out.extend_from_slice(m.as_bytes());
        }
        out.extend_from_slice(&self.issued_at_ms.to_be_bytes());
        out.extend_from_slice(&self.expires_at_ms.to_be_bytes());
        Ok(out)
    }

    fn decode(bytes: &[u8]) -> Result<Self> {
        ensure!(bytes.len() <= MAX_FAMILY_BODY, "Scallion family too large");
        let mut r = Reader(bytes);
        ensure!(r.take(4)? == FAMILY_MAGIC, "not a Scallion family declaration");
        ensure!(r.u8()? == FAMILY_VERSION, "unsupported Scallion family version");
        let peer_id = r.string()?;
        let n = r.u8()? as usize;
        ensure!(n <= MAX_FAMILY_MEMBERS, "a Scallion family may list at most {MAX_FAMILY_MEMBERS} relays");
        let mut members = Vec::with_capacity(n);
        for _ in 0..n {
            members.push(r.string()?);
        }
        let issued_at_ms = r.u64()?;
        let expires_at_ms = r.u64()?;
        ensure!(r.0.is_empty(), "trailing bytes in Scallion family declaration");
        let family = Self { peer_id, members, issued_at_ms, expires_at_ms };
        family.check()?;
        Ok(family)
    }

    /// Sign with the relay's libp2p identity, which must be the one
    /// `peer_id` names.
    pub fn sign(&self, identity: &Keypair) -> Result<SignedRelayFamily> {
        ensure!(
            identity.public().to_peer_id().to_string() == self.peer_id,
            "Scallion family peer id does not match the signing identity"
        );
        let body = self.encode()?;
        let signature = identity
            .sign(&family_signing_input(&body))
            .map_err(|e| anyhow!("sign Scallion family: {e}"))?;
        Ok(SignedRelayFamily { public_key: identity.public().encode_protobuf(), body, signature })
    }
}

fn family_signing_input(body: &[u8]) -> Vec<u8> {
    let mut input = Vec::with_capacity(FAMILY_DOMAIN.len() + body.len());
    input.extend_from_slice(FAMILY_DOMAIN);
    input.extend_from_slice(body);
    input
}

/// A family declaration as it travels. Untrusted until [`Self::verify`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedRelayFamily {
    public_key: Vec<u8>,
    body: Vec<u8>,
    signature: Vec<u8>,
}

impl SignedRelayFamily {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(10 + self.public_key.len() + self.body.len() + self.signature.len());
        out.extend_from_slice(SIGNED_FAMILY_MAGIC);
        for part in [&self.public_key, &self.body, &self.signature] {
            out.extend_from_slice(&(part.len() as u16).to_be_bytes());
            out.extend_from_slice(part);
        }
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        ensure!(
            bytes.len() <= 4 + 6 + MAX_FAMILY_KEY + MAX_FAMILY_BODY + MAX_FAMILY_SIG,
            "signed Scallion family too large"
        );
        let mut r = Reader(bytes);
        ensure!(r.take(4)? == SIGNED_FAMILY_MAGIC, "not a signed Scallion family declaration");
        let public_key = r.part(MAX_FAMILY_KEY)?;
        let body = r.part(MAX_FAMILY_BODY)?;
        let signature = r.part(MAX_FAMILY_SIG)?;
        ensure!(r.0.is_empty(), "trailing bytes in signed Scallion family declaration");
        Ok(Self { public_key, body, signature })
    }

    /// Check the signature, that the signer is the relay the declaration
    /// names and that it is inside its validity period at `now_ms`. Success
    /// proves only what that relay claims, not that the listed relays agree.
    pub fn verify(&self, now_ms: u64) -> Result<RelayFamily> {
        let public = PublicKey::try_decode_protobuf(&self.public_key)
            .map_err(|_| anyhow!("Scallion family public key is malformed"))?;
        let family = RelayFamily::decode(&self.body)?;
        ensure!(
            public.to_peer_id().to_string() == family.peer_id,
            "Scallion family is not signed by the relay it names"
        );
        ensure!(
            public.verify(&family_signing_input(&self.body), &self.signature),
            "Scallion family signature is invalid"
        );
        ensure!(
            family.issued_at_ms <= now_ms.saturating_add(MAX_CLOCK_SKEW_MS),
            "Scallion family is dated in the future"
        );
        ensure!(family.expires_at_ms > now_ms, "Scallion family has expired");
        Ok(family)
    }
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        ensure!(self.0.len() >= n, "truncated Scallion family declaration");
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        Ok(head)
    }

    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }

    fn u64(&mut self) -> Result<u64> {
        let mut b = [0u8; 8];
        b.copy_from_slice(self.take(8)?);
        Ok(u64::from_be_bytes(b))
    }

    fn part(&mut self, max: usize) -> Result<Vec<u8>> {
        let b = self.take(2)?;
        let len = u16::from_be_bytes([b[0], b[1]]) as usize;
        ensure!(len <= max, "Scallion family field too large");
        Ok(self.take(len)?.to_vec())
    }

    fn string(&mut self) -> Result<String> {
        let n = self.u8()? as usize;
        std::str::from_utf8(self.take(n)?)
            .map(str::to_string)
            .map_err(|_| anyhow!("Scallion family peer id is not UTF-8"))
    }
}

/// A relay in the directory.
#[derive(Clone, Debug)]
pub struct RelayRecord {
    pub relay: VerifiedRelay,
    /// When this node last heard the relay advertise this descriptor.
    pub last_seen_ms: u64,
    /// The relay said, in the ad that carried the descriptor, that it
    /// actually carries circuits (the operator's carry opt-in). A descriptor
    /// alone only says which roles a node WOULD take: every worker
    /// advertises guard and middle by default and carries nothing, so a
    /// client must only build circuits through relays with this set.
    pub carries: bool,
    /// The other relays this one declares as its family, from a verified,
    /// unexpired [`RelayFamily`]. Empty when it declared none. One-sided:
    /// two relays are one family only when each lists the other.
    pub family: Vec<String>,
}

struct Entry {
    relay: VerifiedRelay,
    encoded: Vec<u8>,
    last_seen_ms: u64,
    carries: bool,
    family: Option<RelayFamily>,
}

impl Entry {
    fn family_at(&self, now_ms: u64) -> &[String] {
        match &self.family {
            Some(f) if f.expires_at_ms > now_ms => &f.members,
            _ => &[],
        }
    }
}

/// Verified relay descriptors heard from peers, in memory only. It is a
/// list of who advertises what; nothing routes through it yet.
#[derive(Default)]
pub struct RelayDirectory {
    relays: HashMap<String, Entry>,
}

impl RelayDirectory {
    pub fn new() -> Self {
        Self::default()
    }

    /// Take a signed descriptor that arrived from `source_peer`. It is kept
    /// only if it verifies at `now_ms` and names `source_peer`; a descriptor
    /// older than the one already held for that peer is refused, so an old
    /// one (say, from before the operator turned exit off) cannot be played
    /// back. `carries` is what the same ad says about carrying (see
    /// [`RelayRecord::carries`]); the latest ad always wins. Returns whether
    /// the directory changed its entry for the peer.
    pub fn accept(&mut self, source_peer: &str, encoded: &[u8], now_ms: u64, carries: bool) -> Result<bool> {
        if let Some(held) = self.relays.get_mut(source_peer)
            && held.encoded == encoded
        {
            // The same bytes verified before; only the expiry can have changed.
            if held.relay.expires_at_ms() > now_ms {
                held.last_seen_ms = now_ms;
                let changed = held.carries != carries;
                held.carries = carries;
                return Ok(changed);
            }
            self.relays.remove(source_peer);
            bail!("Scallion descriptor has expired");
        }
        let relay = SignedRelayDescriptor::decode(encoded)?.verify(now_ms)?;
        ensure!(
            relay.peer_id() == source_peer,
            "Scallion descriptor names a different peer than the one that sent it"
        );
        let mut family = None;
        if let Some(held) = self.relays.get_mut(source_peer) {
            ensure!(
                relay.issued_at_ms() >= held.relay.issued_at_ms(),
                "Scallion descriptor is older than the one already held"
            );
            family = held.family.take();
        } else if self.relays.len() >= MAX_DIRECTORY_RELAYS {
            self.relays.retain(|_, e| e.relay.expires_at_ms() > now_ms);
            if self.relays.len() >= MAX_DIRECTORY_RELAYS {
                self.evict_one();
            }
        }
        self.relays.insert(
            source_peer.to_string(),
            Entry {
                relay,
                encoded: encoded.to_vec(),
                last_seen_ms: now_ms,
                carries,
                family,
            },
        );
        Ok(true)
    }

    /// Make room in a full directory: forget the relay heard least recently,
    /// preferring one whose ad does not say it carries circuits (a client
    /// cannot use those anyway). Honest relays re-advertise, so one pushed
    /// out by a flood of new identities comes back with its next ad, instead
    /// of new honest relays being refused for as long as the flood lasts.
    fn evict_one(&mut self) {
        let victim = self
            .relays
            .iter()
            .min_by(|(ka, a), (kb, b)| (a.carries, a.last_seen_ms, ka).cmp(&(b.carries, b.last_seen_ms, kb)))
            .map(|(k, _)| k.clone());
        if let Some(k) = victim {
            self.relays.remove(&k);
        }
    }

    /// Take a signed family declaration ([`RelayFamily`]) that arrived from
    /// `source_peer`. Kept only if it verifies at `now_ms`, names
    /// `source_peer`, the directory already holds a descriptor for that
    /// relay, and it is not older than the declaration already held.
    /// Returns whether the relay's family changed.
    pub fn accept_family(&mut self, source_peer: &str, encoded: &[u8], now_ms: u64) -> Result<bool> {
        let family = SignedRelayFamily::decode(encoded)?.verify(now_ms)?;
        ensure!(
            family.peer_id == source_peer,
            "Scallion family names a different relay than the one that sent it"
        );
        let Some(held) = self.relays.get_mut(source_peer) else {
            bail!("no Scallion descriptor is held for this relay");
        };
        if let Some(old) = &held.family {
            ensure!(
                family.issued_at_ms >= old.issued_at_ms,
                "Scallion family is older than the one already held"
            );
        }
        let changed = held.family_at(now_ms) != family.members.as_slice();
        held.family = Some(family);
        Ok(changed)
    }

    /// Forget `peer`'s family declaration: its latest ad carried none (the
    /// operator removed the family). Returns whether it had one.
    pub fn clear_family(&mut self, peer: &str) -> bool {
        self.relays.get_mut(peer).is_some_and(|e| e.family.take().is_some())
    }

    /// Whether `a` and `b` each declare the other as family, both with a
    /// verified, unexpired declaration. One side alone is not enough.
    pub fn same_family(&self, a: &str, b: &str, now_ms: u64) -> bool {
        let lists = |x: &str, y: &str| self.relays.get(x).is_some_and(|e| e.family_at(now_ms).iter().any(|m| m == y));
        a != b && lists(a, b) && lists(b, a)
    }

    /// Forget `peer` (it advertised without a descriptor: it stopped
    /// participating). Returns whether it was listed.
    pub fn remove(&mut self, peer: &str) -> bool {
        self.relays.remove(peer).is_some()
    }

    /// Drop expired descriptors and relays not heard from for `max_unseen_ms`.
    pub fn prune(&mut self, now_ms: u64, max_unseen_ms: u64) {
        self.relays.retain(|_, e| {
            e.relay.expires_at_ms() > now_ms
                && now_ms.saturating_sub(e.last_seen_ms) <= max_unseen_ms
        });
    }

    /// The relays whose descriptors are still valid at `now_ms`, by peer id.
    pub fn list(&self, now_ms: u64) -> Vec<RelayRecord> {
        let mut out: Vec<RelayRecord> = self
            .relays
            .values()
            .filter(|e| e.relay.expires_at_ms() > now_ms)
            .map(|e| RelayRecord {
                relay: e.relay.clone(),
                last_seen_ms: e.last_seen_ms,
                carries: e.carries,
                family: e.family_at(now_ms).to_vec(),
            })
            .collect();
        out.sort_by(|a, b| a.relay.peer_id().cmp(b.relay.peer_id()));
        out
    }

    pub fn len(&self) -> usize {
        self.relays.len()
    }

    pub fn is_empty(&self) -> bool {
        self.relays.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use libp2p::identity::Keypair;

    use super::*;
    use crate::scallion_handshake::RelayStaticKey;

    const NOW: u64 = 1_800_000_000_000;

    fn signed(identity: &Keypair, participation: &Participation, now_ms: u64) -> Vec<u8> {
        let peer = identity.public().to_peer_id().to_string();
        participation
            .descriptor(&peer, RelayStaticKey::generate().public(), "", now_ms)
            .expect("participating")
            .sign(identity)
            .expect("sign")
            .encode()
    }

    #[test]
    fn the_default_is_relay_on_and_exit_off() {
        let p = Participation::default();
        assert!(p.relays());
        assert!(!p.exits());
        assert!(p.exit_ports().is_empty());
        assert_eq!(
            p.roles(),
            Some(RelayRoles {
                guard: true,
                middle: true,
                exit: false
            })
        );
        assert_eq!(role_names(p.roles().unwrap()), ["guard", "middle"]);
    }

    #[test]
    fn exit_off_never_advertises_exit() {
        let id = Keypair::generate_ed25519();
        let peer = id.public().to_peer_id().to_string();
        let d = Participation::relay_only()
            .descriptor(&peer, RelayStaticKey::generate().public(), "", NOW)
            .unwrap();
        assert!(d.roles.guard && d.roles.middle);
        assert!(!d.roles.exit);
        assert!(d.exit_ports.is_empty());
        // And what a peer verifies says the same.
        let relay = d.sign(&id).unwrap().verify(NOW).unwrap();
        assert!(!relay.roles().exit);
        assert!(relay.exit_ports().is_empty());
    }

    #[test]
    fn exit_opt_in_advertises_the_exit_role_and_its_ports() {
        let id = Keypair::generate_ed25519();
        let peer = id.public().to_peer_id().to_string();
        let p = Participation::with_exit([443, 80, 443]).unwrap();
        assert!(p.exits());
        assert_eq!(p.exit_ports(), [80, 443]);
        let d = p
            .descriptor(
                &peer,
                RelayStaticKey::generate().public(),
                "example operator",
                NOW,
            )
            .unwrap();
        assert_eq!(
            d.roles,
            RelayRoles {
                guard: true,
                middle: true,
                exit: true
            }
        );
        assert_eq!(d.exit_ports, [80, 443]);
        assert_eq!(d.expires_at_ms - d.issued_at_ms, DESCRIPTOR_LIFETIME_MS);
        let relay = d.sign(&id).unwrap().verify(NOW).unwrap();
        assert_eq!(role_names(relay.roles()), ["guard", "middle", "exit"]);
        assert_eq!(relay.exit_ports(), [80, 443]);
        assert_eq!(relay.operator(), "example operator");
    }

    #[test]
    fn exit_needs_valid_ports() {
        assert!(Participation::with_exit([]).is_err());
        assert!(Participation::with_exit([0, 443]).is_err());
        assert!(Participation::with_exit(1..=(MAX_EXIT_PORTS as u16 + 1)).is_err());
        assert!(Participation::with_exit(DEFAULT_EXIT_PORTS).is_ok());
    }

    #[test]
    fn participation_off_publishes_nothing() {
        let id = Keypair::generate_ed25519();
        let peer = id.public().to_peer_id().to_string();
        let p = Participation::off();
        assert!(!p.relays() && !p.exits());
        assert_eq!(p.roles(), None);
        assert!(
            p.descriptor(&peer, RelayStaticKey::generate().public(), "", NOW)
                .is_none()
        );
    }

    #[test]
    fn a_descriptor_round_trips_through_sign_and_verify() {
        let id = Keypair::generate_ed25519();
        let peer = id.public().to_peer_id().to_string();
        let key = RelayStaticKey::generate();
        let wire = Participation::relay_only()
            .descriptor(&peer, key.public(), "", NOW)
            .unwrap()
            .sign(&id)
            .unwrap()
            .encode();
        let relay = SignedRelayDescriptor::decode(&wire)
            .unwrap()
            .verify(NOW + 1)
            .unwrap();
        assert_eq!(relay.peer_id(), peer);
        assert_eq!(relay.noise_static(), &key.public());
        assert_eq!(relay.issued_at_ms(), NOW);
        // Past its lifetime it no longer verifies.
        assert!(
            SignedRelayDescriptor::decode(&wire)
                .unwrap()
                .verify(NOW + DESCRIPTOR_LIFETIME_MS)
                .is_err()
        );
        // Nor does a tampered copy.
        let mut bad = wire.clone();
        let last = bad.len() - 1;
        bad[last] ^= 1;
        assert!(
            SignedRelayDescriptor::decode(&bad)
                .and_then(|s| s.verify(NOW))
                .is_err()
        );
    }

    #[test]
    fn the_directory_keeps_only_verified_descriptors_from_their_own_peer() {
        let a = Keypair::generate_ed25519();
        let b = Keypair::generate_ed25519();
        let a_peer = a.public().to_peer_id().to_string();
        let b_peer = b.public().to_peer_id().to_string();
        let mut dir = RelayDirectory::new();

        let a_wire = signed(&a, &Participation::relay_only(), NOW);
        assert!(dir.accept(&a_peer, &a_wire, NOW, false).unwrap());
        // Hearing the same bytes again only refreshes last-seen.
        assert!(!dir.accept(&a_peer, &a_wire, NOW + 60_000, false).unwrap());
        assert_eq!(dir.list(NOW + 60_000)[0].last_seen_ms, NOW + 60_000);

        // A's descriptor relayed by B is refused, as is garbage.
        assert!(dir.accept(&b_peer, &a_wire, NOW, false).is_err());
        assert!(dir.accept(&b_peer, b"not a descriptor", NOW, false).is_err());
        assert_eq!(dir.len(), 1);

        let b_wire = signed(&b, &Participation::with_exit([443]).unwrap(), NOW);
        assert!(dir.accept(&b_peer, &b_wire, NOW, false).unwrap());
        let listed = dir.list(NOW);
        assert_eq!(listed.len(), 2);
        let exit = listed.iter().find(|r| r.relay.peer_id() == b_peer).unwrap();
        assert!(exit.relay.roles().exit);
        assert_eq!(exit.relay.exit_ports(), [443]);
        let plain = listed.iter().find(|r| r.relay.peer_id() == a_peer).unwrap();
        assert!(!plain.relay.roles().exit);
    }

    #[test]
    fn the_directory_records_whether_each_relay_carries_and_the_latest_ad_wins() {
        let a = Keypair::generate_ed25519();
        let a_peer = a.public().to_peer_id().to_string();
        let mut dir = RelayDirectory::new();
        let wire = signed(&a, &Participation::relay_only(), NOW);
        assert!(dir.accept(&a_peer, &wire, NOW, false).unwrap());
        assert!(!dir.list(NOW)[0].carries, "a descriptor alone never means carrying");
        // Same descriptor, the ad now says it carries: the entry changes.
        assert!(dir.accept(&a_peer, &wire, NOW + 1_000, true).unwrap());
        assert!(dir.list(NOW + 1_000)[0].carries);
        assert!(!dir.accept(&a_peer, &wire, NOW + 2_000, true).unwrap());
        // And back off again (the operator turned carrying off).
        assert!(dir.accept(&a_peer, &wire, NOW + 3_000, false).unwrap());
        assert!(!dir.list(NOW + 3_000)[0].carries);
    }

    #[test]
    fn a_newer_descriptor_replaces_an_older_one_and_not_the_reverse() {
        let id = Keypair::generate_ed25519();
        let peer = id.public().to_peer_id().to_string();
        let mut dir = RelayDirectory::new();
        let with_exit = signed(&id, &Participation::with_exit([443]).unwrap(), NOW);
        let without = signed(&id, &Participation::relay_only(), NOW + 1_000);
        assert!(dir.accept(&peer, &with_exit, NOW, false).unwrap());
        // The operator turned exit off: the new descriptor wins.
        assert!(dir.accept(&peer, &without, NOW + 1_000, false).unwrap());
        assert!(!dir.list(NOW + 1_000)[0].relay.roles().exit);
        // The old exit descriptor cannot be played back over it.
        assert!(dir.accept(&peer, &with_exit, NOW + 2_000, false).is_err());
        assert!(!dir.list(NOW + 2_000)[0].relay.roles().exit);
    }

    #[test]
    fn the_directory_forgets_expired_silent_and_withdrawn_relays() {
        let a = Keypair::generate_ed25519();
        let b = Keypair::generate_ed25519();
        let a_peer = a.public().to_peer_id().to_string();
        let b_peer = b.public().to_peer_id().to_string();
        let mut dir = RelayDirectory::new();
        let a_wire = signed(&a, &Participation::relay_only(), NOW);
        dir.accept(&a_peer, &a_wire, NOW, false).unwrap();
        dir.accept(&b_peer, &signed(&b, &Participation::relay_only(), NOW), NOW, false)
            .unwrap();

        // B advertises without a descriptor: it turned participation off.
        assert!(dir.remove(&b_peer));
        assert!(!dir.remove(&b_peer));

        // A goes silent for longer than allowed.
        dir.prune(NOW + 10 * 60_000, 5 * 60_000);
        assert!(dir.is_empty());

        // An expired descriptor is neither listed nor accepted again.
        dir.accept(&a_peer, &a_wire, NOW, false).unwrap();
        assert!(dir.list(NOW + DESCRIPTOR_LIFETIME_MS).is_empty());
        assert!(
            dir.accept(&a_peer, &a_wire, NOW + DESCRIPTOR_LIFETIME_MS, false)
                .is_err()
        );
        assert!(dir.is_empty());
    }

    fn family(identity: &Keypair, members: &[&Keypair], now_ms: u64) -> Vec<u8> {
        let peer = identity.public().to_peer_id().to_string();
        let members = members.iter().map(|k| k.public().to_peer_id().to_string());
        RelayFamily::new(&peer, members, now_ms).unwrap().sign(identity).unwrap().encode()
    }

    #[test]
    fn a_family_declaration_round_trips_and_is_bounded() {
        let a = Keypair::generate_ed25519();
        let b = Keypair::generate_ed25519();
        let a_peer = a.public().to_peer_id().to_string();
        let wire = family(&a, &[&b, &b, &a], NOW);
        let f = SignedRelayFamily::decode(&wire).unwrap().verify(NOW + 1).unwrap();
        assert_eq!(f.peer_id, a_peer);
        assert_eq!(f.members, [b.public().to_peer_id().to_string()], "deduplicated, never itself");
        assert!(SignedRelayFamily::decode(&wire).unwrap().verify(NOW + DESCRIPTOR_LIFETIME_MS).is_err());
        let mut bad = wire.clone();
        let last = bad.len() - 1;
        bad[last] ^= 1;
        assert!(SignedRelayFamily::decode(&bad).and_then(|s| s.verify(NOW)).is_err());
        // Signed by someone other than the relay it names: refused.
        let forged = RelayFamily::new(&a_peer, [], NOW).unwrap();
        assert!(forged.sign(&b).is_err());
        let too_many: Vec<String> =
            (0..=MAX_FAMILY_MEMBERS).map(|_| Keypair::generate_ed25519().public().to_peer_id().to_string()).collect();
        assert!(RelayFamily::new(&a_peer, too_many, NOW).is_err());
        assert!(RelayFamily::new(&a_peer, ["not-alnum!".to_string()], NOW).is_err());
    }

    #[test]
    fn family_is_mutual_and_only_from_the_relay_itself() {
        let a = Keypair::generate_ed25519();
        let b = Keypair::generate_ed25519();
        let x = Keypair::generate_ed25519();
        let [a_peer, b_peer, x_peer] = [&a, &b, &x].map(|k| k.public().to_peer_id().to_string());
        let mut dir = RelayDirectory::new();
        for k in [&a, &b, &x] {
            let peer = k.public().to_peer_id().to_string();
            dir.accept(&peer, &signed(k, &Participation::relay_only(), NOW), NOW, true).unwrap();
        }
        // X claims A as family; A never says so: not one family.
        assert!(dir.accept_family(&x_peer, &family(&x, &[&a], NOW), NOW).unwrap());
        assert!(!dir.same_family(&x_peer, &a_peer, NOW));
        // A and B list each other: one family, both ways.
        dir.accept_family(&a_peer, &family(&a, &[&b], NOW), NOW).unwrap();
        assert!(!dir.same_family(&a_peer, &b_peer, NOW), "one side is not enough");
        dir.accept_family(&b_peer, &family(&b, &[&a], NOW), NOW).unwrap();
        assert!(dir.same_family(&a_peer, &b_peer, NOW) && dir.same_family(&b_peer, &a_peer, NOW));
        let listed = dir.list(NOW);
        assert_eq!(listed.iter().find(|r| r.relay.peer_id() == a_peer).unwrap().family, [b_peer.clone()]);
        // A declaration relayed by another peer, or for an unknown relay, is refused.
        assert!(dir.accept_family(&x_peer, &family(&a, &[&b], NOW), NOW).is_err());
        let stranger = Keypair::generate_ed25519();
        let s_peer = stranger.public().to_peer_id().to_string();
        assert!(dir.accept_family(&s_peer, &family(&stranger, &[&a], NOW), NOW).is_err());
        // An older declaration cannot replace a newer one.
        dir.accept_family(&a_peer, &family(&a, &[], NOW + 10), NOW + 10).unwrap();
        assert!(dir.accept_family(&a_peer, &family(&a, &[&b], NOW), NOW + 20).is_err());
        assert!(!dir.same_family(&a_peer, &b_peer, NOW + 20));
        // A refreshed descriptor keeps the family declaration.
        dir.accept_family(&a_peer, &family(&a, &[&b], NOW + 30), NOW + 30).unwrap();
        dir.accept(&a_peer, &signed(&a, &Participation::relay_only(), NOW + 40), NOW + 40, true).unwrap();
        assert!(dir.same_family(&a_peer, &b_peer, NOW + 40));
    }

    #[test]
    fn a_full_directory_evicts_the_least_recently_seen_instead_of_refusing() {
        let mut dir = RelayDirectory::new();
        let keys: Vec<Keypair> = (0..MAX_DIRECTORY_RELAYS).map(|_| Keypair::generate_ed25519()).collect();
        for (i, k) in keys.iter().enumerate() {
            let peer = k.public().to_peer_id().to_string();
            // Every other relay says it carries; the first non-carrier is heard first.
            dir.accept(&peer, &signed(k, &Participation::relay_only(), NOW), NOW + i as u64, i % 2 == 1).unwrap();
        }
        assert_eq!(dir.len(), MAX_DIRECTORY_RELAYS);
        let oldest_carrier = keys[1].public().to_peer_id().to_string();
        let oldest_idle = keys[0].public().to_peer_id().to_string();
        let second_idle = keys[2].public().to_peer_id().to_string();
        // A new honest relay is taken, not refused.
        let newcomer = Keypair::generate_ed25519();
        let n_peer = newcomer.public().to_peer_id().to_string();
        let at = NOW + MAX_DIRECTORY_RELAYS as u64;
        assert!(dir.accept(&n_peer, &signed(&newcomer, &Participation::relay_only(), NOW), at, true).unwrap());
        assert_eq!(dir.len(), MAX_DIRECTORY_RELAYS);
        let listed: BTreeSet<String> = dir.list(at).iter().map(|r| r.relay.peer_id().to_string()).collect();
        assert!(listed.contains(&n_peer));
        assert!(!listed.contains(&oldest_idle), "the least recently seen non-carrier goes first");
        assert!(listed.contains(&oldest_carrier), "a carrier outlives older idle relays");
        // Hearing a relay again protects it.
        let k2 = &keys[2];
        dir.accept(&second_idle, &signed(k2, &Participation::relay_only(), NOW), at + 1, false).unwrap();
        let another = Keypair::generate_ed25519();
        let a_peer = another.public().to_peer_id().to_string();
        dir.accept(&a_peer, &signed(&another, &Participation::relay_only(), NOW), at + 2, false).unwrap();
        let listed: BTreeSet<String> = dir.list(at + 2).iter().map(|r| r.relay.peer_id().to_string()).collect();
        assert!(listed.contains(&second_idle) && listed.contains(&a_peer));
        assert!(!listed.contains(&keys[4].public().to_peer_id().to_string()));
    }

    #[test]
    fn operator_labels_are_sanitized() {
        assert_eq!(
            sanitize_operator("  example operator "),
            Some("example operator".to_string())
        );
        assert_eq!(sanitize_operator(""), None);
        assert_eq!(sanitize_operator("tab\there"), None);
        assert_eq!(sanitize_operator(&"x".repeat(65)), None);
    }
}
