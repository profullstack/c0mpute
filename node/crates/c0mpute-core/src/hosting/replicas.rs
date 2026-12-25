//! The replica map every node keeps: which sites exist (their latest signed
//! record), which peers hold which version, and which peers host at all.
//!
//! Built only from gossip, so every node converges on the same picture with
//! no coordinator. Decisions made from it are deterministic: when a site has
//! too few live copies, every node ranks the candidate peers the same way
//! (rendezvous hashing on site id + peer id) and the top-ranked ones take a
//! copy. Nobody is elected; everybody computes the same answer.
//!
//! Marketplace sites (v2 records) name preferred hosts. A preferred host that
//! is live, asks no more than the agreed price and has not lost preference
//! through failed challenges replicates whether or not the site already has
//! three copies; the rendezvous fill still brings every site to three copies
//! on its own, and once preferred hosts hold copies the surplus free copies
//! are released one at a time. A site never drops below three copies.
//!
//! Free sites settle at three too: a copy beyond the target (two nodes
//! filling the same gap from views a moment apart) is released by the
//! lowest-ranked free holder once the site has been over the target for a
//! grace period, and at once above the hard ceiling ([`releases`]).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::{Duration, Instant};

use c0mpute_proto::Hash;

use super::policy::Refusal;
use super::proof::{self, Receipt};
use super::site::SiteRecord;
use crate::payments::{Micros, Payee};

/// What one peer says it holds: site id -> (manifest hash, seq).
#[derive(Clone, Debug, Default)]
pub struct Holding {
    pub sites: HashMap<String, (String, u64)>,
    pub seen: Option<Instant>,
    /// A hosting node (its copies count toward the target). A publisher that
    /// is only seeding its own site until the network has copies does not.
    pub hosts: bool,
    /// The hosting price it asks (micro-USD per GiB-month), when it says.
    pub price: Option<Micros>,
    /// Where it wants marketplace payments, when it says.
    pub payout: Option<Payee>,
    /// It hosts but cannot take another copy right now; left out of the
    /// rendezvous fill (its existing copies still count).
    pub full: bool,
    /// Free disk above its floor, GiB, when it says. More room ranks higher
    /// in the fill (see [`space_tier`]).
    pub room_gib: Option<u64>,
    /// Striped sites it holds only some groups of: site id -> groups. A site
    /// in `sites` but not here is held whole.
    pub groups: HashMap<String, BTreeSet<u32>>,
    /// Bytes it can still take. Present only from nodes that place striped
    /// sites, so older nodes are never counted on for a group.
    pub room: Option<u64>,
    /// Bytes of `room` it will give to groups of striped sites (it keeps
    /// part of its budget for whole sites, see `striped_room`). Absent from
    /// older nodes: they give striped sites all of `room`.
    pub room_striped: Option<u64>,
    /// Where to dial it (announced multiaddrs).
    pub addrs: Vec<String>,
    /// Its failure-domain id (machine + disk), when it says.
    pub machine: Option<String>,
    /// Sites whose copy here rides on bytes it keeps for another site (see
    /// [`releases_keeping`]): letting one go frees no disk, so these are
    /// released last. Absent from older nodes.
    pub shared: HashSet<String>,
}

/// Site records and receipt lists a node keeps. Both come signed, but keys
/// are free, so neither table is open-ended: past the cap, entries for sites
/// nobody announces go first, and then new ones are refused.
pub const MAX_RECORDS: usize = 200_000;
pub const MAX_RECEIPT_LISTS: usize = 200_000;
/// Proofs (see [`Proof`]) a node remembers. Past the cap the one passed
/// longest ago makes room.
pub const MAX_PROOFS: usize = 200_000;

/// What this node has itself seen one holder of one site prove: it asked the
/// holder for chunks it picked at random and got the right bytes back. A
/// holding announcement is only a claim (any key can gossip one); this is
/// what makes a claimed copy count.
#[derive(Clone, Debug)]
pub struct Proof {
    /// The version the passes were for. A new version starts over.
    pub manifest: String,
    /// The first pass of this run of passes, and the latest.
    pub first: Instant,
    pub last: Instant,
    /// Passes counted in the run. At most one is counted per gap (see
    /// [`ReplicaMap::note_pass`]), so three passes are three separate times.
    pub passes: u32,
    /// When a pass was last counted.
    counted: Instant,
}

#[derive(Debug, Default)]
pub struct ReplicaMap {
    /// Latest verified record per site id.
    pub records: HashMap<String, SiteRecord>,
    /// Per hosting peer (base58 peer id): what it holds and when it last said so.
    pub peers: HashMap<String, Holding>,
    /// Smoothed fetch round-trip per peer, in ms.
    pub rtt_ms: HashMap<String, f64>,
    /// Recent availability receipts per (site id, holder), newest last.
    pub receipts: HashMap<(String, String), Vec<Receipt>>,
    /// Challenges this node saw pass, per (site id, holder).
    pub proofs: HashMap<(String, String), Proof>,
    /// Count a holder on its announcement alone, as every version up to
    /// 0.3.64 did (`[hosting] require_proofs` off, the default). With it
    /// false a holder counts only once proven ([`Self::proven`]) and may only
    /// be relied on for a drop once it has standing ([`Self::has_standing`]).
    pub count_claims: bool,
    /// Who each site's newest record was first heard from on gossip, and
    /// when: for a site nobody has announced holding yet, the peer that
    /// published the record is the one place its chunks certainly are
    /// (see [`Self::fetch_sources`]).
    pub heard_from: HashMap<String, (String, Instant)>,
    /// Site versions each hosting peer says it will not hold under its own
    /// policy (DIP-0036 `policy_refusal`), by peer then site id, and when it
    /// last said so. Kept only for peers in [`Self::peers`], and goes when
    /// the peer does.
    pub refusals: HashMap<String, (Instant, HashMap<String, Refusal>)>,
    /// When each (site id, peer) was first and last heard refusing the
    /// then-current version of the site, unix seconds. Kept for
    /// [`REFUSAL_LOG_SECS`] after the peer stops, whether or not it is still
    /// around: settlement forfeits what a refuser earned in any window its
    /// refusal falls in ([`super::settle::dues`]).
    pub refused_at: HashMap<(String, String), (u64, u64)>,
}

/// How long a refusal counts against a holder's pay after it was last heard:
/// longer than any settlement window a payer catches up on.
pub const REFUSAL_LOG_SECS: u64 = 35 * 24 * 60 * 60;
/// How long the peer a record was first heard from stays a place to ask
/// for the site's chunks: long enough for a publisher to hand over its
/// first copies, short enough that a peer that only passed the record on
/// is not asked for long.
pub const HEARD_FROM_FOR: Duration = Duration::from_secs(15 * 60);
/// Most sites remembered in [`ReplicaMap::heard_from`].
pub const MAX_HEARD_FROM: usize = 20_000;
/// Most (site, peer) refusals remembered for settlement.
const MAX_REFUSAL_LOG: usize = 100_000;

/// How many replicas refused a site, per labeler and label value. Which
/// workers refused is not part of it (DIP-0036: they are not named).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RefusalTally {
    pub labeler: String,
    pub val: String,
    pub count: usize,
}

impl ReplicaMap {
    /// What `peer` refuses to hold right now (replaces what it said before;
    /// an empty list clears it). Ignored from a peer that has not announced
    /// itself as a host: the table is bounded by the peers table.
    pub fn apply_refusals(&mut self, peer: &str, list: Vec<Refusal>, now: Instant) {
        if !self.peers.get(peer).is_some_and(|h| h.hosts) {
            return;
        }
        let sites: HashMap<String, Refusal> = list
            .into_iter()
            .take(super::policy::MAX_REFUSALS)
            .filter(|r| r.sane())
            .map(|r| (r.site_id.clone(), r))
            .collect();
        let at = crate::payments::now_secs();
        for r in sites.values() {
            if self.records.get(&r.site_id).is_some_and(|rec| rec.manifest == r.manifest) {
                let e = self
                    .refused_at
                    .entry((r.site_id.clone(), peer.to_string()))
                    .or_insert((at, at));
                e.1 = e.1.max(at);
            }
        }
        if sites.is_empty() {
            self.refusals.remove(peer);
        } else {
            self.refusals.insert(peer.to_string(), (now, sites));
        }
    }

    /// Whether `peer` refuses the current version of `site_id`. Such a peer
    /// is not a holder of it, not a candidate for it, and not challenged
    /// for it.
    pub fn refuses(&self, site_id: &str, peer: &str) -> bool {
        let Some(rec) = self.records.get(site_id) else {
            return false;
        };
        self.refusals
            .get(peer)
            .and_then(|(_, sites)| sites.get(site_id))
            .is_some_and(|r| r.manifest == rec.manifest)
    }

    /// Replicas that refused the current version of `site_id`, counted per
    /// labeler and value, most first.
    pub fn refusal_tally(&self, site_id: &str) -> Vec<RefusalTally> {
        let Some(rec) = self.records.get(site_id) else {
            return Vec::new();
        };
        let mut counts: std::collections::BTreeMap<(String, String), usize> = Default::default();
        for (_, sites) in self.refusals.values() {
            if let Some(r) = sites.get(site_id).filter(|r| r.manifest == rec.manifest) {
                *counts.entry((r.labeler.clone(), r.val.clone())).or_default() += 1;
            }
        }
        let mut v: Vec<RefusalTally> = counts
            .into_iter()
            .map(|((labeler, val), count)| RefusalTally { labeler, val, count })
            .collect();
        v.sort_by(|a, b| b.count.cmp(&a.count));
        v
    }

    /// Keep a record if it verifies and is newer than what we have. Returns
    /// true when it changed the map.
    pub fn apply_record(&mut self, rec: SiteRecord) -> bool {
        self.apply_record_capped(rec, MAX_RECORDS)
    }

    /// [`Self::apply_record`] with the table's cap given (tests use a small one).
    pub(crate) fn apply_record_capped(&mut self, rec: SiteRecord, max: usize) -> bool {
        if !rec.verify() {
            return false;
        }
        match self.records.get(&rec.site_id) {
            Some(cur) if cur.seq >= rec.seq => false,
            Some(_) => {
                self.records.insert(rec.site_id.clone(), rec);
                true
            }
            None => {
                if self.records.len() >= max {
                    // Make room from the sites no live peer announces.
                    let announced: std::collections::HashSet<&String> =
                        self.peers.values().flat_map(|h| h.sites.keys()).collect();
                    let unheld: Vec<String> =
                        self.records.keys().filter(|s| !announced.contains(s)).cloned().collect();
                    for s in unheld {
                        self.records.remove(&s);
                    }
                    if self.records.len() >= max {
                        return false;
                    }
                }
                self.records.insert(rec.site_id.clone(), rec);
                true
            }
        }
    }

    /// A peer's full holding list (replaces what it said before).
    pub fn apply_holding(&mut self, peer: &str, sites: HashMap<String, (String, u64)>, now: Instant) {
        self.apply_holding_as(peer, sites, now, true);
    }

    pub fn apply_holding_as(
        &mut self,
        peer: &str,
        sites: HashMap<String, (String, u64)>,
        now: Instant,
        hosts: bool,
    ) {
        self.apply_holding_meta(peer, sites, now, hosts, None, None);
    }

    /// A holding list plus what the peer asks for and where it is paid.
    pub fn apply_holding_meta(
        &mut self,
        peer: &str,
        sites: HashMap<String, (String, u64)>,
        now: Instant,
        hosts: bool,
        price: Option<Micros>,
        payout: Option<Payee>,
    ) {
        self.apply_holding_full(peer, sites, HashMap::new(), now, hosts, price, payout, None, Vec::new());
    }

    /// A holding list with everything a current node announces.
    #[allow(clippy::too_many_arguments)]
    pub fn apply_holding_full(
        &mut self,
        peer: &str,
        sites: HashMap<String, (String, u64)>,
        groups: HashMap<String, BTreeSet<u32>>,
        now: Instant,
        hosts: bool,
        price: Option<Micros>,
        payout: Option<Payee>,
        room: Option<u64>,
        addrs: Vec<String>,
    ) {
        self.peers.insert(
            peer.to_string(),
            Holding {
                sites,
                seen: Some(now),
                hosts,
                price,
                payout,
                full: false,
                room_gib: None,
                groups,
                room,
                room_striped: None,
                addrs,
                machine: None,
                shared: HashSet::new(),
            },
        );
    }

    /// Apply a change to the list `peer` announced before. A peer whose list
    /// was never heard is left out (its next whole list says it all), and the
    /// change does not renew the list: only a whole one does.
    pub fn apply_holding_delta(&mut self, peer: &str, took: Vec<super::Held>, gone: &[String]) {
        let Some(h) = self.peers.get_mut(peer) else { return };
        for id in gone {
            h.sites.remove(id);
            h.groups.remove(id);
            h.shared.remove(id);
        }
        for t in took {
            match t.groups.as_deref().map(super::stripe::decode_groups) {
                // Unreadable: skip it rather than count the whole site.
                Some(None) => continue,
                Some(Some(gs)) => h.groups.insert(t.site_id.clone(), gs),
                None => h.groups.remove(&t.site_id),
            };
            if t.shared {
                h.shared.insert(t.site_id.clone());
            } else {
                h.shared.remove(&t.site_id);
            }
            h.sites.insert(t.site_id, (t.manifest, t.seq));
        }
    }

    /// Record which of `peer`'s copies ride on bytes it keeps for another
    /// site (see [`Holding::shared`]).
    pub fn set_shared(&mut self, peer: &str, shared: HashSet<String>) {
        if let Some(h) = self.peers.get_mut(peer) {
            h.shared = shared;
        }
    }

    /// Whether `peer` said its copy of `site_id` rides on bytes it keeps for
    /// another site.
    pub fn is_shared(&self, site_id: &str, peer: &str) -> bool {
        self.peers.get(peer).is_some_and(|h| h.shared.contains(site_id))
    }

    /// Record the failure domain `peer` announced (see [`Holding::machine`]).
    pub fn set_machine(&mut self, peer: &str, machine: Option<String>) {
        if let Some(h) = self.peers.get_mut(peer) {
            h.machine = machine;
        }
    }

    /// Record how much room `peer` says it has (see [`Holding::room_gib`]).
    pub fn set_room(&mut self, peer: &str, room_gib: Option<u64>) {
        if let Some(h) = self.peers.get_mut(peer) {
            h.room_gib = room_gib;
        }
    }

    /// Mark whether `peer` can take new copies (see [`Holding::full`]).
    pub fn set_full(&mut self, peer: &str, full: bool) {
        if let Some(h) = self.peers.get_mut(peer) {
            h.full = full;
        }
    }

    /// Live hosting peers that place striped sites (they announce `room`),
    /// sorted.
    pub fn striping_peers(&self) -> Vec<String> {
        let mut v: Vec<String> = self
            .peers
            .iter()
            .filter(|(_, h)| h.hosts && h.room.is_some())
            .map(|(p, _)| p.clone())
            .collect();
        v.sort();
        v
    }

    /// The room a peer announced.
    pub fn room_of(&self, peer: &str) -> Option<u64> {
        self.peers.get(peer).and_then(|h| h.room)
    }

    /// For each of a striped site's `n` groups, the peers holding it in the
    /// current version, sorted. `hosting_only` = copies that count (else
    /// every source, seeding publishers included). A peer that holds the site
    /// whole holds every group.
    pub fn group_holders(&self, site_id: &str, n: usize, hosting_only: bool) -> Vec<Vec<String>> {
        let mut out = vec![Vec::new(); n];
        let Some(rec) = self.records.get(site_id) else {
            return out;
        };
        let mut peers: Vec<(&String, &Holding)> = self.peers.iter().collect();
        peers.sort_by(|a, b| a.0.cmp(b.0));
        for (p, h) in peers {
            if hosting_only && !h.hosts {
                continue;
            }
            if !h.sites.get(site_id).is_some_and(|(m, _)| *m == rec.manifest) {
                continue;
            }
            match h.groups.get(site_id) {
                Some(gs) => {
                    for g in gs {
                        if let Some(v) = out.get_mut(*g as usize) {
                            v.push(p.clone());
                        }
                    }
                }
                None => {
                    for v in out.iter_mut() {
                        v.push(p.clone());
                    }
                }
            }
        }
        out
    }

    /// Every source of one group of a striped site (holders and seeding
    /// publishers), sorted.
    pub fn group_sources(&self, site_id: &str, g: u32) -> Vec<String> {
        self.sources(site_id)
            .into_iter()
            .filter(|p| {
                self.peers
                    .get(p)
                    .is_some_and(|h| h.groups.get(site_id).is_none_or(|gs| gs.contains(&g)))
            })
            .collect()
    }

    /// Announced addresses of a peer.
    pub fn addrs_of(&self, peer: &str) -> &[String] {
        self.peers.get(peer).map(|h| h.addrs.as_slice()).unwrap_or(&[])
    }

    /// Keep a verified receipt (deduplicated, newest [`proof::KEEP_PER_HOLDER`]
    /// per holder). Returns true when it was new.
    pub fn apply_receipt(&mut self, r: Receipt) -> bool {
        if !r.verify() {
            return false;
        }
        let key = (r.site_id.clone(), r.holder.clone());
        if !self.receipts.contains_key(&key) && self.receipts.len() >= MAX_RECEIPT_LISTS {
            // Make room from the sites we have no record of.
            let records = &self.records;
            self.receipts.retain(|(site, _), _| records.contains_key(site));
            if self.receipts.len() >= MAX_RECEIPT_LISTS {
                return false;
            }
        }
        let list = self.receipts.entry(key).or_default();
        if list.iter().any(|x| x.sig == r.sig) {
            return false;
        }
        list.push(r);
        list.sort_by(|a, b| a.at.cmp(&b.at).then(a.sig.cmp(&b.sig)));
        if list.len() > proof::KEEP_PER_HOLDER {
            let extra = list.len() - proof::KEEP_PER_HOLDER;
            list.drain(..extra);
        }
        true
    }

    /// Receipts kept for one holder of one site, oldest first.
    pub fn receipts_for(&self, site_id: &str, holder: &str) -> &[Receipt] {
        self.receipts
            .get(&(site_id.to_string(), holder.to_string()))
            .map(|v| v.as_slice())
            .unwrap_or(&[])
    }

    /// True when `holder` failed too many recent challenges by the site's
    /// owner or payer (see [`proof::demoted`]).
    pub fn is_demoted(&self, site_id: &str, holder: &str) -> bool {
        let Some(rec) = self.records.get(site_id) else {
            return false;
        };
        let trusted = [rec.owner.as_str(), rec.payer_key()];
        proof::demoted(self.receipts_for(site_id, holder), &trusted)
    }

    /// The preferred hosts that count right now, in the record's order: live
    /// hosting peers that ask no more than the agreed price and have not lost
    /// preference.
    pub fn effective_preferred(&self, site_id: &str) -> Vec<String> {
        let Some(rec) = self.records.get(site_id) else {
            return Vec::new();
        };
        let Some(terms) = rec.terms() else {
            return Vec::new();
        };
        terms
            .preferred_hosts
            .into_iter()
            .filter(|p| {
                self.peers.get(p).is_some_and(|h| {
                    h.hosts && h.price.is_none_or(|ask| ask <= terms.price_per_gib_month)
                })
            })
            .filter(|p| !self.is_demoted(site_id, p))
            // A preferred host that refuses the site under its own policy
            // will never hold it: the rendezvous fill covers for it.
            .filter(|p| !self.refuses(site_id, p))
            .take(super::site::MAX_PREFERRED_HOSTS)
            .collect()
    }

    /// `holder` just passed a challenge by this node for `manifest` of
    /// `site_id`. A pass less than `gap` after the last counted one renews
    /// the proof without adding to the count; a run with no pass for `lapse`
    /// (or for another version) starts over.
    pub fn note_pass(&mut self, site_id: &str, holder: &str, manifest: &str, now: Instant, gap: Duration, lapse: Duration) {
        self.note_pass_capped(site_id, holder, manifest, now, gap, lapse, MAX_PROOFS);
    }

    /// [`Self::note_pass`] with the table's cap given (tests use a small one).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn note_pass_capped(
        &mut self,
        site_id: &str,
        holder: &str,
        manifest: &str,
        now: Instant,
        gap: Duration,
        lapse: Duration,
        max: usize,
    ) {
        let key = (site_id.to_string(), holder.to_string());
        if let Some(p) = self.proofs.get_mut(&key)
            && p.manifest == manifest
            && now.duration_since(p.last) <= lapse
        {
            p.last = now;
            if now.duration_since(p.counted) >= gap {
                p.passes += 1;
                p.counted = now;
            }
            return;
        }
        if !self.proofs.contains_key(&key) && self.proofs.len() >= max {
            let oldest = self.proofs.iter().min_by_key(|(_, p)| p.last).map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                self.proofs.remove(&k);
            }
        }
        self.proofs.insert(
            key,
            Proof {
                manifest: manifest.to_string(),
                first: now,
                last: now,
                passes: 1,
                counted: now,
            },
        );
    }

    /// Forget proofs with no pass for `lapse`, and those of sites no longer
    /// known.
    pub fn prune_proofs(&mut self, now: Instant, lapse: Duration) {
        let records = &self.records;
        self.proofs
            .retain(|(site, _), p| now.duration_since(p.last) <= lapse && records.contains_key(site));
    }

    /// Whether `holder`'s copy of the current version of `site_id` counts
    /// toward the copies the site needs: this node saw it pass a challenge
    /// within `ttl`, or the latest receipt for it signed by the site's owner
    /// or payer (the keys [`proof::demoted`] trusts) is a pass no older than
    /// `ttl`. `now_secs` is the wall clock receipts are dated with.
    pub fn proven(&self, site_id: &str, holder: &str, now: Instant, now_secs: u64, ttl: Duration) -> bool {
        if self.count_claims {
            return true;
        }
        let Some(rec) = self.records.get(site_id) else {
            return false;
        };
        if self
            .proofs
            .get(&(site_id.to_string(), holder.to_string()))
            .is_some_and(|p| p.manifest == rec.manifest && now.duration_since(p.last) <= ttl)
        {
            return true;
        }
        let trusted = [rec.owner.as_str(), rec.payer_key()];
        self.receipts_for(site_id, holder)
            .iter()
            .filter(|r| r.manifest == rec.manifest && trusted.contains(&r.challenger.as_str()))
            // A receipt dated ahead of this node's clock is not fresher
            // than one dated now.
            .filter(|r| r.at <= now_secs.saturating_add(proof::CLOCK_SKEW_SECS))
            .max_by(|a, b| a.at.cmp(&b.at).then(a.sig.cmp(&b.sig)))
            .is_some_and(|r| r.ok && now_secs.saturating_sub(r.at) <= ttl.as_secs())
    }

    /// Whether `holder` has the standing a copy needs before this node gives
    /// up its own on the strength of it: this node saw it pass at least
    /// `passes` challenges at separate times, the first at least `span` ago,
    /// with no gap of `span` between passes since. Receipts from other keys
    /// do not count here: only what this node asked for itself.
    pub fn has_standing(&self, site_id: &str, holder: &str, now: Instant, passes: u32, span: Duration) -> bool {
        if self.count_claims {
            return true;
        }
        let Some(rec) = self.records.get(site_id) else {
            return false;
        };
        self.proofs
            .get(&(site_id.to_string(), holder.to_string()))
            .is_some_and(|p| {
                p.manifest == rec.manifest
                    && p.passes >= passes
                    && now.duration_since(p.first) >= span
                    && now.duration_since(p.last) <= span
            })
    }

    /// Whether a pass by `holder` now would be counted (see
    /// [`Self::note_pass`]): nothing counted for the current version within
    /// `gap`. Asking sooner proves nothing new.
    pub fn pass_due(&self, site_id: &str, holder: &str, now: Instant, gap: Duration) -> bool {
        let Some(rec) = self.records.get(site_id) else {
            return false;
        };
        self.proofs
            .get(&(site_id.to_string(), holder.to_string()))
            .is_none_or(|p| p.manifest != rec.manifest || now.duration_since(p.counted) >= gap)
    }

    /// Forget peers not heard from within `ttl`.
    pub fn prune(&mut self, now: Instant, ttl: Duration) {
        self.heard_from.retain(|_, (_, at)| now.duration_since(*at) <= HEARD_FROM_FOR);
        self.peers
            .retain(|_, h| h.seen.is_some_and(|t| now.duration_since(t) <= ttl));
        // A refusal is repeated with every holding announcement: one not
        // repeated was lifted, and one from a peer that left means nothing.
        let peers = &self.peers;
        self.refusals
            .retain(|p, (t, _)| now.duration_since(*t) <= ttl && peers.contains_key(p));
        let cutoff = crate::payments::now_secs().saturating_sub(REFUSAL_LOG_SECS);
        self.refused_at.retain(|_, (_, last)| *last >= cutoff);
        if self.refused_at.len() > MAX_REFUSAL_LOG {
            let mut lasts: Vec<u64> = self.refused_at.values().map(|(_, l)| *l).collect();
            lasts.sort_unstable();
            let floor = lasts[lasts.len() - MAX_REFUSAL_LOG];
            self.refused_at.retain(|_, (_, l)| *l >= floor);
        }
    }

    /// Whether `peer` hosts and has said it can take `size` more bytes.
    ///
    /// A node that announces its room in bytes is judged on that, for this
    /// site: its `full` flag only says the room is under a fixed headroom,
    /// and a node with 30 MiB left is still a home for a 64 KiB object.
    /// (Counting such nodes out left every small object two copies when all
    /// but two nodes of the network were "full".) A node with no room at
    /// all is never one. An older node that does not say is taken at its
    /// `full` flag.
    pub fn has_room_for(&self, peer: &str, size: u64) -> bool {
        self.peers.get(peer).is_some_and(|h| {
            h.hosts
                && match h.room {
                    Some(r) => r >= size.max(1),
                    None => !h.full,
                }
        })
    }

    /// Live hosting peers that can take a copy of `size` bytes
    /// ([`Self::has_room_for`]), sorted.
    pub fn candidates_for(&self, size: u64) -> Vec<String> {
        let mut v: Vec<String> = self.peers.keys().filter(|p| self.has_room_for(p, size)).cloned().collect();
        v.sort();
        v
    }

    /// Holders of the current version of `site_id` with at most one per
    /// machine ([`one_per_machine`]), sorted: what a copy count means. Two
    /// nodes on one box are one copy (the box going away takes both).
    pub fn distinct_holders(&self, site_id: &str) -> Vec<String> {
        let holders = self.holders(site_id);
        if holders.len() < 2 {
            return holders;
        }
        one_per_machine(&self.machines(), site_id, &holders, &self.effective_preferred(site_id)).0
    }

    /// Record what `peer` can still take, in bytes (see [`Holding::room`]).
    pub fn set_room_bytes(&mut self, peer: &str, room: Option<u64>) {
        if let Some(h) = self.peers.get_mut(peer) {
            h.room = room;
        }
    }

    /// Record what `peer` can still take of striped sites, in bytes (see
    /// [`Holding::room_striped`]).
    pub fn set_room_striped(&mut self, peer: &str, room: Option<u64>) {
        if let Some(h) = self.peers.get_mut(peer) {
            h.room_striped = room;
        }
    }

    /// The room `peer` announced for groups of striped sites: what it says
    /// it keeps for them, else (an older node) all its room.
    pub fn striped_room_of(&self, peer: &str) -> Option<u64> {
        self.peers.get(peer).and_then(|h| h.room_striped.or(h.room))
    }

    /// Live hosting peers, sorted.
    pub fn live_peers(&self) -> Vec<String> {
        let mut v: Vec<String> = self
            .peers
            .iter()
            .filter(|(_, h)| h.hosts)
            .map(|(p, _)| p.clone())
            .collect();
        v.sort();
        v
    }

    /// Hosting peers holding the current version of `site_id`, sorted: the
    /// copies that count.
    pub fn holders(&self, site_id: &str) -> Vec<String> {
        self.with_current(site_id, true)
    }

    /// Every peer that can serve the current version (holders plus seeding
    /// publishers), sorted: where to fetch from.
    pub fn sources(&self, site_id: &str) -> Vec<String> {
        self.with_current(site_id, false)
    }

    /// Where to fetch a site's chunks from by hash: [`Self::sources`] first,
    /// then every peer announcing any other version of the site. Right after
    /// a new version lands nobody has announced it yet, but the holders of
    /// the previous version still have every chunk the two share; fetched
    /// bytes are checked against their hash, so a stale holder is safe.
    pub fn fetch_sources(&self, site_id: &str) -> Vec<String> {
        self.fetch_sources_at(site_id, Instant::now())
    }

    /// [`Self::fetch_sources`] as of `now`. Last of all comes the peer the
    /// site's record was first heard from ([`Self::note_heard_from`]), while
    /// that is recent: a record travels faster than its publisher's holding
    /// list, and a host that asked right away found "no holders" for a site
    /// whose publisher it was connected to (c0mpute#919).
    pub fn fetch_sources_at(&self, site_id: &str, now: Instant) -> Vec<String> {
        let mut v = self.sources(site_id);
        let mut rest: Vec<String> = self
            .peers
            .iter()
            .filter(|(p, h)| h.sites.contains_key(site_id) && !v.contains(p))
            .map(|(p, _)| p.clone())
            .collect();
        rest.sort();
        v.extend(rest);
        if let Some((p, at)) = self.heard_from.get(site_id)
            && now.duration_since(*at) <= HEARD_FROM_FOR
            && !v.contains(p)
        {
            v.push(p.clone());
        }
        v
    }

    /// Remember that the newest record of `site_id` was first heard from
    /// `peer` (the gossip message's author). Capped: past
    /// [`MAX_HEARD_FROM`] the oldest entries go.
    pub fn note_heard_from(&mut self, site_id: &str, peer: &str, now: Instant) {
        if self.heard_from.len() >= MAX_HEARD_FROM && !self.heard_from.contains_key(site_id) {
            self.heard_from.retain(|_, (_, at)| now.duration_since(*at) <= HEARD_FROM_FOR);
            if self.heard_from.len() >= MAX_HEARD_FROM {
                self.heard_from.clear();
            }
        }
        self.heard_from.insert(site_id.to_string(), (peer.to_string(), now));
    }

    fn with_current(&self, site_id: &str, hosting_only: bool) -> Vec<String> {
        let Some(rec) = self.records.get(site_id) else {
            return Vec::new();
        };
        let mut v: Vec<String> = self
            .peers
            .iter()
            .filter(|(_, h)| !hosting_only || h.hosts)
            .filter(|(_, h)| {
                h.sites
                    .get(site_id)
                    .is_some_and(|(m, _)| *m == rec.manifest)
            })
            // A peer that refuses this version is letting it go (it keeps
            // the chunks only until everyone has seen that): not a copy.
            .filter(|(p, _)| !self.refuses(site_id, p))
            .map(|(p, _)| p.clone())
            .collect();
        v.sort();
        v
    }

    /// Record a fetch round-trip to `peer` (exponential moving average).
    pub fn observe_rtt(&mut self, peer: &str, ms: f64) {
        let e = self.rtt_ms.entry(peer.to_string()).or_insert(ms);
        *e = *e * 0.7 + ms * 0.3;
    }

    /// The order to try holders in: fastest first by measured round-trip,
    /// unmeasured peers in the middle, rotated by `turn` among peers of
    /// similar speed so load spreads (round-robin within a speed band).
    pub fn proxy_order(&self, holders: &[String], turn: usize) -> Vec<String> {
        if holders.is_empty() {
            return Vec::new();
        }
        let known: Vec<f64> = holders.iter().filter_map(|p| self.rtt_ms.get(p).copied()).collect();
        let median = if known.is_empty() {
            100.0
        } else {
            let mut k = known.clone();
            k.sort_by(|a, b| a.total_cmp(b));
            k[k.len() / 2]
        };
        // Band = round-trip bucketed to 25 ms; within a band, rotate.
        let mut v: Vec<(u64, String)> = holders
            .iter()
            .map(|p| {
                let ms = self.rtt_ms.get(p).copied().unwrap_or(median);
                ((ms / 25.0).floor() as u64, p.clone())
            })
            .collect();
        v.sort();
        let mut out = Vec::with_capacity(v.len());
        let mut i = 0;
        while i < v.len() {
            let band = v[i].0;
            let mut j = i;
            while j < v.len() && v[j].0 == band {
                j += 1;
            }
            let group: Vec<String> = v[i..j].iter().map(|(_, p)| p.clone()).collect();
            let r = turn % group.len();
            out.extend(group[r..].iter().cloned());
            out.extend(group[..r].iter().cloned());
            i = j;
        }
        out
    }
}

/// Where a peer's copies live: the failure-domain id it announced, and the
/// globally unique IPs it announced for direct dials (relayed `p2p-circuit`
/// addresses name the relay, not the peer, and private ones repeat across
/// machines).
#[derive(Clone, Debug, Default)]
pub struct Machine {
    pub domain: Option<String>,
    pub ips: Vec<std::net::IpAddr>,
}

/// [`Machine`] per peer.
pub type Machines = HashMap<String, Machine>;

impl ReplicaMap {
    /// [`Machines`] for every known peer.
    pub fn machines(&self) -> Machines {
        self.peers
            .iter()
            .map(|(p, h)| {
                let mut ips: Vec<std::net::IpAddr> = h
                    .addrs
                    .iter()
                    .filter(|a| !a.contains("p2p-circuit"))
                    .filter_map(|a| a.parse::<c0mpute_net::Multiaddr>().ok())
                    .filter_map(|m| super::unique_ip(&m))
                    .collect();
                ips.sort();
                ips.dedup();
                (p.clone(), Machine { domain: h.machine.clone(), ips })
            })
            .collect()
    }

    /// Per group of a striped site, its holders with at most one per
    /// machine (see [`one_per_machine`]): what a copy count means. Two
    /// nodes on one box are one copy: the box going away takes both.
    pub fn distinct_group_holders(&self, site_id: &str, n: usize) -> Vec<Vec<String>> {
        let machines = self.machines();
        let preferred = self.effective_preferred(site_id);
        self.group_holders(site_id, n, true)
            .into_iter()
            .enumerate()
            .map(|(g, hs)| one_per_machine(&machines, &super::stripe::group_key(site_id, g as u32), &hs, &preferred).0)
            .collect()
    }
}

/// Whether `a` and `b` run on one machine (they share a unique IP).
pub fn same_machine(machines: &Machines, a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    match (machines.get(a), machines.get(b)) {
        // Both say which machine and disk: that settles it (two homes
        // behind one NAT address are still two copies).
        (Some(Machine { domain: Some(x), .. }), Some(Machine { domain: Some(y), .. })) => x == y,
        (Some(x), Some(y)) => x.ips.iter().any(|ip| y.ips.contains(ip)),
        _ => false,
    }
}

/// Split `holders` of one site or group (`key`) into one holder per machine
/// and the extra holders on a machine already counted. Per machine the
/// keeper is a `keep_first` peer (a paid host) if there is one, else the
/// one ranking highest for `key`, so every node picks the same keeper.
pub fn one_per_machine(
    machines: &Machines,
    key: &str,
    holders: &[String],
    keep_first: &[String],
) -> (Vec<String>, Vec<String>) {
    if holders.len() < 2 {
        return (holders.to_vec(), Vec::new());
    }
    let mut ranked: Vec<&String> = holders.iter().collect();
    ranked.sort_by(|a, b| {
        let pa = keep_first.contains(*a);
        let pb = keep_first.contains(*b);
        pb.cmp(&pa).then(score(key, b).cmp(&score(key, a))).then(a.cmp(b))
    });
    let mut keep: Vec<String> = Vec::new();
    let mut extra: Vec<String> = Vec::new();
    for p in ranked {
        if keep.iter().any(|k| same_machine(machines, k, p)) {
            extra.push(p.clone());
        } else {
            keep.push(p.clone());
        }
    }
    keep.sort();
    extra.sort();
    (keep, extra)
}

/// Rendezvous score: higher ranks first. Same inputs, same answer, on every
/// node.
pub fn score(site_id: &str, peer: &str) -> [u8; 32] {
    Hash::of(format!("c0mpute-hosting-rank\n{site_id}\n{peer}").as_bytes()).0
}

/// Of `candidates` (peers that host but do not hold the site), the `need`
/// that should take a copy.
pub fn chosen(site_id: &str, candidates: &[String], need: usize) -> Vec<String> {
    let mut ranked: Vec<(&String, [u8; 32])> =
        candidates.iter().map(|p| (p, score(site_id, p))).collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
    ranked.into_iter().take(need).map(|(p, _)| p.clone()).collect()
}

/// A peer's priority tier from the room it reports: the bit length of its
/// free GiB, so a node with about twice the room ranks one tier higher. A
/// peer that does not say (an older node) sits at the 64 GiB tier. Integer
/// only, so every node computes the same tiers.
pub fn space_tier(room_gib: Option<u64>) -> u32 {
    let gib = room_gib.unwrap_or(64);
    64 - gib.leading_zeros()
}

/// Like [`chosen`], but nodes with more free disk come first: candidates are
/// ordered by [`space_tier`], then by rendezvous score within a tier, so the
/// biggest disks take copies first while load still spreads among equals.
pub fn chosen_by_space(map: &ReplicaMap, site_id: &str, candidates: &[String], need: usize) -> Vec<String> {
    let tier = |p: &String| space_tier(map.peers.get(p).and_then(|h| h.room_gib));
    let mut ranked: Vec<(&String, u32, [u8; 32])> =
        candidates.iter().map(|p| (p, tier(p), score(site_id, p))).collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then(b.2.cmp(&a.2)).then(a.0.cmp(b.0)));
    ranked.into_iter().take(need).map(|(p, _, _)| p.clone()).collect()
}

/// When a site has more than `max` live copies, the lowest-ranked holder
/// lets its copy go. Returns that holder.
pub fn surplus(site_id: &str, holders: &[String], max: usize) -> Option<String> {
    if holders.len() <= max {
        return None;
    }
    holders
        .iter()
        .min_by(|a, b| score(site_id, a).cmp(&score(site_id, b)).then(b.cmp(a)))
        .cloned()
}

/// Whether `me`, one of the `free` holders (copies nobody is paid to keep),
/// lets its copy go. `holders` counts every current copy, paid ones included.
///
/// Free copies are released lowest rendezvous rank first, one per round, and
/// never below `target` copies in total; a paid copy is never released. Above
/// `max` copies the release is immediate (the hard ceiling). Between `target`
/// and `max` it waits for `trim`: the caller sets it once the site (or group)
/// has been over `target` without a break for a grace period, so a copy that
/// is only briefly extra (two nodes filling the same gap, a view that has not
/// caught up yet) does not churn.
pub fn releases(key: &str, holders: usize, free: &[String], me: &str, target: usize, max: usize, trim: bool) -> bool {
    releases_keeping(key, holders, free, me, target, max, trim, &|_| false)
}

/// [`releases`], where a free copy that is `shared` (it rides on bytes its
/// holder keeps for another site, so letting it go frees no disk) is
/// released only once no unshared free copy is left. This is how the same
/// bytes published as different sites settle on the same few nodes: the
/// copies that cost a disk something go first.
#[allow(clippy::too_many_arguments)]
pub fn releases_keeping(
    key: &str,
    holders: usize,
    free: &[String],
    me: &str,
    target: usize,
    max: usize,
    trim: bool,
    shared: &dyn Fn(&str) -> bool,
) -> bool {
    let paid = holders.saturating_sub(free.len());
    if free.len() <= target.saturating_sub(paid) {
        return false;
    }
    if holders <= max && !trim {
        return false;
    }
    let unshared: Vec<String> = free.iter().filter(|p| !shared(p)).cloned().collect();
    let pool = if unshared.is_empty() { free } else { &unshared[..] };
    surplus(key, pool, 0).as_deref() == Some(me)
}

/// What this node should do about one site, given the map.
#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    Nothing,
    /// Fetch the current version and start holding it.
    Replicate,
    /// Drop our copy (more copies than needed, and ours is the lowest-ranked
    /// free one).
    Drop,
}

/// Decide for `me` (which may or may not host), taking every announced
/// holder at its word. `trim`: the site has had more than `target` copies for
/// the whole grace period (see [`releases`]).
pub fn decide(
    map: &ReplicaMap,
    site_id: &str,
    me: &str,
    i_host: bool,
    target: usize,
    max: usize,
    trim: bool,
) -> Action {
    decide_counting(map, site_id, me, i_host, target, max, trim, &|_| true)
}

/// [`decide`], where an announced holder fills one of the `target` copies
/// only when `counts` says so (it proved its copy, see
/// [`ReplicaMap::proven`]). Announcing is free, so three keys that only
/// announce would otherwise keep a site from ever being copied.
///
/// A holder that does not count is still left out of the candidates and is
/// still a source to fetch from. The fill takes the `target` minus counted
/// top-ranked candidates, so however many nodes doubt the announced holders,
/// the same few (never more than `target`) are the ones to act.
#[allow(clippy::too_many_arguments)]
pub fn decide_counting(
    map: &ReplicaMap,
    site_id: &str,
    me: &str,
    i_host: bool,
    target: usize,
    max: usize,
    trim: bool,
    counts: &dyn Fn(&str) -> bool,
) -> Action {
    decide_widening(map, site_id, me, i_host, target, max, trim, 0, counts)
}

/// [`decide_counting`], with `widen` more candidates let in than the site is
/// short of. The caller raises it by one for every stretch a site has stayed
/// short: a chosen node that never takes its copy (it cannot reach a source,
/// it runs a version that counts itself full, it is switched off but still
/// heard through a relay) would otherwise hold its slot from the next ranked
/// node for good.
///
/// Copies count per machine ([`one_per_machine`]): a second node on a box
/// that already holds the site adds nothing, is not a candidate, and is the
/// first to let go once the site is over the target.
#[allow(clippy::too_many_arguments)]
pub fn decide_widening(
    map: &ReplicaMap,
    site_id: &str,
    me: &str,
    i_host: bool,
    target: usize,
    max: usize,
    trim: bool,
    widen: usize,
    counts: &dyn Fn(&str) -> bool,
) -> Action {
    let all = map.holders(site_id);
    let i_hold = all.iter().any(|p| p == me);
    let preferred = map.effective_preferred(site_id);
    let machines = map.machines();
    let (holders, extra) = one_per_machine(&machines, site_id, &all, &preferred);
    if i_hold {
        // Free copies make room for paid ones and settle at `target` in
        // total; a preferred host keeps its copy whatever the count.
        if preferred.iter().any(|p| p == me) {
            return Action::Nothing;
        }
        if extra.iter().any(|p| p == me) {
            // A duplicate on a machine already counted: it goes once the
            // site has been over the target for the grace period (so a real
            // copy elsewhere is in place first).
            return if trim { Action::Drop } else { Action::Nothing };
        }
        let free: Vec<String> = holders.iter().filter(|p| !preferred.contains(p)).cloned().collect();
        let shared = |p: &str| map.is_shared(site_id, p);
        if releases_keeping(site_id, holders.len(), &free, me, target, max, trim, &shared) {
            return Action::Drop;
        }
        return Action::Nothing;
    }
    if !i_host {
        return Action::Nothing;
    }
    // This node's own policy refuses this version (DIP-0036): never take it.
    if map.refuses(site_id, me) {
        return Action::Nothing;
    }
    // A preferred host takes its copy whatever the count: it is paid to.
    if preferred.iter().any(|p| p == me) {
        return Action::Replicate;
    }
    let counted = holders.iter().filter(|p| counts(p)).count();
    if counted >= target {
        return Action::Nothing;
    }
    // This box already holds the site.
    if all.iter().any(|h| same_machine(&machines, h, me)) {
        return Action::Nothing;
    }
    // The rendezvous fill. Preferred hosts that do not hold yet are left out:
    // they replicate on their own, and counting on them would leave the site
    // short if one never manages to.
    // Peers without room for this site are left out too ([`ReplicaMap::has_room_for`]):
    // one that ranks first but cannot take the copy would otherwise hold the
    // slot from the next ranked node. So are peers on a machine that holds
    // the site already, and all but one peer per machine.
    let size = map.records.get(site_id).map(|r| r.size).unwrap_or(0);
    let mut candidates: Vec<String> = map
        .candidates_for(size)
        .into_iter()
        .filter(|p| !all.contains(p) && !preferred.contains(p))
        // A peer that refuses the site under its own policy would be chosen
        // and never take the copy: the next ranked node takes it instead.
        .filter(|p| !map.refuses(site_id, p))
        .filter(|p| !all.iter().any(|h| same_machine(&machines, h, p)))
        .collect();
    candidates = one_per_machine(&machines, site_id, &candidates, &[]).0;
    if !candidates.iter().any(|p| p == me) {
        // Announced and still left out: it said it has no room for this
        // site, or another node on this box stands for it.
        if map.peers.contains_key(me) {
            return Action::Nothing;
        }
        candidates.push(me.to_string());
    }
    if chosen_by_space(map, site_id, &candidates, target - counted + widen)
        .iter()
        .any(|p| p == me)
    {
        Action::Replicate
    } else {
        Action::Nothing
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unshared_free_copies_are_released_before_shared_ones() {
        let free: Vec<String> = ["a", "b", "c", "d", "e", "f"].iter().map(|s| s.to_string()).collect();
        let shared = |p: &str| matches!(p, "a" | "b" | "c");
        // Six copies, three riding on bytes their nodes keep anyway: exactly
        // one node lets go, and it is one of the three that cost a disk.
        let going: Vec<&String> = free
            .iter()
            .filter(|me| releases_keeping("site", 6, &free, me, 3, 5, true, &shared))
            .collect();
        assert_eq!(going.len(), 1);
        assert!(!shared(going[0]), "a shared copy was released while unshared ones remain");
        // Only shared copies over the target: the plain rendezvous order.
        let all_shared = |_: &str| true;
        let going: Vec<&String> = free
            .iter()
            .filter(|me| releases_keeping("site", 6, &free, me, 3, 5, true, &all_shared))
            .collect();
        assert_eq!(going, free.iter().filter(|me| releases("site", 6, &free, me, 3, 5, true)).collect::<Vec<_>>());
        // Never below the target, shared or not.
        let three = &free[..3];
        assert!(!three.iter().any(|me| releases_keeping("site", 3, three, me, 3, 5, true, &|_| false)));
    }

    #[test]
    fn a_holder_drops_by_the_shared_flags_it_heard() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut map = ReplicaMap::default();
        map.apply_record(r.clone());
        let now = Instant::now();
        for p in ["a", "b", "c", "d", "e", "f"] {
            map.apply_holding(p, HashMap::from([(site.clone(), (r.manifest.clone(), 1))]), now);
        }
        for p in ["a", "b", "c"] {
            map.set_shared(p, HashSet::from([site.clone()]));
        }
        assert!(map.is_shared(&site, "a") && !map.is_shared(&site, "d") && !map.is_shared("other", "a"));
        let dropping: Vec<&str> = ["a", "b", "c", "d", "e", "f"]
            .into_iter()
            .filter(|me| decide(&map, &site, me, true, 3, 5, true) == Action::Drop)
            .collect();
        assert_eq!(dropping.len(), 1);
        assert!(["d", "e", "f"].contains(&dropping[0]));
    }

    #[test]
    fn the_record_table_is_capped_and_sheds_unannounced_sites_first() {
        let key = || c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let mut m = ReplicaMap::default();
        let (a, b, c) = (rec(&key(), 1), rec(&key(), 1), rec(&key(), 1));
        assert!(m.apply_record_capped(a.clone(), 2));
        assert!(m.apply_record_capped(b.clone(), 2));
        // `a` is announced by a live peer, `b` by nobody.
        let held: HashMap<String, (String, u64)> = [(a.site_id.clone(), (a.manifest.clone(), a.seq))].into();
        m.apply_holding_meta("h1", held, Instant::now(), true, None, None);
        assert!(m.apply_record_capped(c.clone(), 2), "room is made from the unannounced site");
        assert!(m.records.contains_key(&a.site_id) && m.records.contains_key(&c.site_id));
        assert!(!m.records.contains_key(&b.site_id));
        // Everything left is announced or new: with no room, a new site is refused.
        let held: HashMap<String, (String, u64)> = [
            (a.site_id.clone(), (a.manifest.clone(), a.seq)),
            (c.site_id.clone(), (c.manifest.clone(), c.seq)),
        ]
        .into();
        m.apply_holding_meta("h1", held, Instant::now(), true, None, None);
        assert!(!m.apply_record_capped(rec(&key(), 1), 2));
        assert_eq!(m.records.len(), 2);
    }

    #[test]
    fn a_full_peer_that_ranks_first_does_not_hold_the_slot() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r);
        let now = Instant::now();
        let peers: Vec<String> = (0..6).map(|i| format!("h{i}")).collect();
        for p in &peers {
            m.apply_holding_meta(p, HashMap::new(), now, true, None, None);
        }
        // Whoever ranks first for this site is full.
        let first = chosen(&site, &peers, 1)[0].clone();
        m.set_full(&first, true);
        let takers: Vec<String> = peers
            .iter()
            .filter(|p| decide(&m, &site, p, !m.peers[*p].full, 3, 5, true) == Action::Replicate)
            .cloned()
            .collect();
        assert_eq!(takers.len(), 3, "three other nodes fill the site: {takers:?}");
        assert!(!takers.contains(&first));
    }

    #[test]
    fn a_peer_that_refuses_a_site_is_no_holder_and_no_candidate_and_is_counted() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let now = Instant::now();
        let peers: Vec<String> = (0..6).map(|i| format!("h{i}")).collect();
        for p in &peers {
            m.apply_holding_meta(p, HashMap::new(), now, true, None, None);
        }
        let refusal = |manifest: &str, val: &str| Refusal {
            site_id: site.clone(),
            manifest: manifest.to_string(),
            labeler: "did:web:labeler.test".into(),
            val: val.to_string(),
            chunk: None,
        };
        // Whoever ranks first for this site refuses it under its own policy.
        let first = chosen(&site, &peers, 1)[0].clone();
        // A refusal from a key that never announced itself as a host is
        // ignored (the table is bounded by the peers table), as is junk.
        m.apply_refusals("stranger", vec![refusal(&r.manifest, "phishing")], now);
        m.apply_refusals(&first, vec![refusal("not a hash", "phishing")], now);
        assert!(m.refusals.is_empty() && !m.refuses(&site, &first));
        m.apply_refusals(&first, vec![refusal(&r.manifest, "phishing")], now);
        assert!(m.refuses(&site, &first));
        // The next ranked nodes fill the site; the refuser never does, even
        // asked directly.
        let takers: Vec<String> = peers
            .iter()
            .filter(|p| decide(&m, &site, p, true, 3, 5, true) == Action::Replicate)
            .cloned()
            .collect();
        assert_eq!(takers.len(), 3, "three other nodes fill the site: {takers:?}");
        assert!(!takers.contains(&first));
        // The owner is told how many refused and why, not who.
        let second = takers[0].clone();
        m.apply_refusals(&second, vec![refusal(&r.manifest, "phishing")], now);
        let other = peers.iter().find(|p| **p != first && **p != second).unwrap().clone();
        m.apply_refusals(&other, vec![refusal(&r.manifest, "malware")], now);
        assert_eq!(
            m.refusal_tally(&site),
            vec![
                RefusalTally {
                    labeler: "did:web:labeler.test".into(),
                    val: "phishing".into(),
                    count: 2
                },
                RefusalTally {
                    labeler: "did:web:labeler.test".into(),
                    val: "malware".into(),
                    count: 1
                },
            ]
        );
        m.apply_refusals(&second, Vec::new(), now);
        m.apply_refusals(&other, Vec::new(), now);
        // A copy the refuser still announces while it lets it go is not a
        // copy: it is not counted, so never challenged for it.
        let held: HashMap<String, (String, u64)> = [(site.clone(), (r.manifest.clone(), r.seq))].into();
        m.apply_holding_meta(&first, held.clone(), now, true, None, None);
        assert!(m.holders(&site).is_empty() && m.sources(&site).is_empty());
        // A refusal of another version says nothing about this one.
        m.apply_refusals(&first, vec![refusal(&Hash::of(b"older").to_hex(), "phishing")], now);
        assert!(!m.refuses(&site, &first) && m.refusal_tally(&site).is_empty());
        assert_eq!(m.holders(&site), vec![first.clone()]);
        // A refusal the peer stops repeating is lifted after the holder TTL,
        // and one from a peer that left goes with it.
        m.apply_refusals(&first, vec![refusal(&r.manifest, "phishing")], now);
        let ttl = Duration::from_secs(200);
        m.apply_holding_meta(&first, held, now + Duration::from_secs(150), true, None, None);
        m.prune(now + Duration::from_secs(100), ttl);
        assert!(m.refuses(&site, &first));
        m.prune(now + Duration::from_secs(300), ttl);
        assert!(m.peers.contains_key(&first) && !m.refuses(&site, &first));
        m.apply_refusals(&first, vec![refusal(&r.manifest, "phishing")], now + Duration::from_secs(300));
        m.prune(now + Duration::from_secs(400), ttl);
        assert!(m.peers.is_empty() && m.refusals.is_empty());
    }

    #[test]
    fn a_refusal_of_the_current_version_is_logged_for_settlement_and_outlives_the_peer() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let now = Instant::now();
        m.apply_holding_meta("h0", HashMap::new(), now, true, None, None);
        let refusal = |manifest: &str| Refusal {
            site_id: site.clone(),
            manifest: manifest.to_string(),
            labeler: "did:web:labeler.test".into(),
            val: "phishing".into(),
            chunk: None,
        };
        let key = (site.clone(), "h0".to_string());
        // Not a host, or another version: nothing to forfeit.
        m.apply_refusals("stranger", vec![refusal(&r.manifest)], now);
        m.apply_refusals("h0", vec![refusal(&Hash::of(b"older").to_hex())], now);
        assert!(m.refused_at.is_empty());
        let before = crate::payments::now_secs();
        m.apply_refusals("h0", vec![refusal(&r.manifest)], now);
        let (first, last) = m.refused_at[&key];
        assert!(first >= before && last >= first);
        // Repeated: the first sighting stays, the last moves on.
        m.apply_refusals("h0", vec![refusal(&r.manifest)], now);
        assert_eq!(m.refused_at[&key].0, first);
        // Lifted, and the peer gone: the log stays for settlement.
        m.apply_refusals("h0", Vec::new(), now);
        m.prune(now + Duration::from_secs(1_000), Duration::from_secs(10));
        assert!(m.peers.is_empty() && m.refusals.is_empty());
        assert_eq!(m.refused_at[&key].0, first);
        // Only once it is older than any window still to settle.
        m.refused_at.insert(key.clone(), (1, 2));
        m.prune(now, Duration::from_secs(10));
        assert!(m.refused_at.is_empty());
    }

    #[test]
    fn a_node_never_takes_a_site_its_own_policy_refuses() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let now = Instant::now();
        m.apply_holding_meta("me", HashMap::new(), now, true, None, None);
        // The only host there is would take it; once its policy refuses the
        // version it is not a candidate even for itself.
        assert_eq!(decide(&m, &r.site_id, "me", true, 3, 5, false), Action::Replicate);
        m.apply_refusals(
            "me",
            vec![Refusal {
                site_id: r.site_id.clone(),
                manifest: r.manifest.clone(),
                labeler: "did:web:labeler.test".into(),
                val: "malware".into(),
                chunk: None,
            }],
            now,
        );
        assert_eq!(decide(&m, &r.site_id, "me", true, 3, 5, false), Action::Nothing);
    }

    #[test]
    fn nodes_with_more_room_take_copies_first() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r);
        let now = Instant::now();
        let peers: Vec<String> = (0..8).map(|i| format!("h{i}")).collect();
        for p in &peers {
            m.apply_holding_meta(p, HashMap::new(), now, true, None, None);
            m.set_room(p, Some(20));
        }
        // The three that rank LAST by hash have the big disks.
        let mut by_hash = chosen(&site, &peers, peers.len());
        let big: Vec<String> = by_hash.split_off(peers.len() - 3);
        for p in &big {
            m.set_room(p, Some(3000));
        }
        let takers: Vec<String> = peers
            .iter()
            .filter(|p| decide(&m, &site, p, true, 3, 5, true) == Action::Replicate)
            .cloned()
            .collect();
        let mut want = big.clone();
        want.sort();
        assert_eq!(takers, want, "the roomiest disks fill the site");
        assert_eq!(space_tier(Some(0)), 0);
        assert_eq!(space_tier(Some(1)), 1);
        assert_eq!(space_tier(Some(3000)), 12);
        assert_eq!(space_tier(None), space_tier(Some(64)));
    }

    fn rec(kp: &c0mpute_net::libp2p::identity::Keypair, seq: u64) -> SiteRecord {
        SiteRecord::sign(kp, "site", &Hash::of(&seq.to_le_bytes()), seq, 10, vec![]).unwrap()
    }

    #[test]
    fn newer_signed_records_win() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let mut m = ReplicaMap::default();
        assert!(m.apply_record(rec(&kp, 2)));
        assert!(!m.apply_record(rec(&kp, 1)), "older seq is ignored");
        assert!(m.apply_record(rec(&kp, 3)));
        let mut forged = rec(&kp, 9);
        forged.manifest = Hash::of(b"evil").to_hex();
        assert!(!m.apply_record(forged), "bad signature is ignored");
        assert_eq!(m.records.values().next().unwrap().seq, 3);
    }

    #[test]
    fn every_node_agrees_who_replicates() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let now = Instant::now();
        let peers: Vec<String> = (0..8).map(|i| format!("peer{i}")).collect();
        // peer0 holds it; the rest host nothing yet.
        for p in &peers {
            let mut sites = HashMap::new();
            if p == "peer0" {
                sites.insert(site.clone(), (r.manifest.clone(), 1));
            }
            m.apply_holding(p, sites, now);
        }
        let takers: Vec<&String> = peers
            .iter()
            .filter(|p| decide(&m, &site, p, true, 3, 5, true) == Action::Replicate)
            .collect();
        assert_eq!(takers.len(), 2, "exactly the missing two take a copy: {takers:?}");
        assert!(!takers.iter().any(|p| *p == "peer0"));
        // A node that does not host never takes one.
        assert_eq!(decide(&m, &site, "outsider", false, 3, 5, true), Action::Nothing);
    }

    /// A hosting peer as the gossip reports it: what it holds, the bytes it
    /// can still take, and its machine.
    fn host(m: &mut ReplicaMap, peer: &str, holds: Option<&SiteRecord>, room: u64, machine: Option<&str>) {
        let sites: HashMap<String, (String, u64)> =
            holds.map(|r| (r.site_id.clone(), (r.manifest.clone(), r.seq))).into_iter().collect();
        m.apply_holding_full(peer, sites, HashMap::new(), Instant::now(), true, None, None, Some(room), vec![]);
        // What a node announces with its room: full under 256 MiB, whole GiB.
        m.set_full(peer, room < 256 << 20);
        m.set_room(peer, Some(room >> 30));
        m.set_machine(peer, machine.map(|s| s.to_string()));
    }

    fn takers_of(m: &ReplicaMap, site: &str, widen: usize) -> Vec<String> {
        let mut v: Vec<String> = m
            .peers
            .keys()
            .filter(|p| decide_widening(m, site, p, true, 3, 5, false, widen, &|_| true) == Action::Replicate)
            .cloned()
            .collect();
        v.sort();
        v
    }

    /// c0mpute#751, the network of 2026-12-06: two nodes with hundreds of
    /// GiB, every other node within MiB of its budget and so announcing
    /// `full`. A 64 KiB object stayed at two copies for good, because a
    /// "full" node was no candidate whatever the size.
    #[test]
    fn a_small_site_gets_its_third_copy_from_a_node_with_little_room() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let small = SiteRecord::sign(&kp, "object", &Hash::of(b"o"), 1, 69_497, vec![]).unwrap();
        let site = small.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(small.clone());
        host(&mut m, "seed", Some(&small), 199 << 30, Some("m-seed"));
        host(&mut m, "inference", Some(&small), 2634 << 30, Some("m-inference"));
        host(&mut m, "wiley", None, 34_703_932, Some("m-wiley"));
        host(&mut m, "cappy", None, 8_388_600, Some("m-cappy"));
        host(&mut m, "bonita", None, 0, Some("m-bonita"));
        host(&mut m, "buffalo", None, 0, Some("m-buffalo"));
        assert!(m.peers["wiley"].full, "under the headroom, so it says full");
        let takers = takers_of(&m, &site, 0);
        assert_eq!(takers.len(), 1, "one node takes the third copy: {takers:?}");
        assert!(["wiley", "cappy"].contains(&takers[0].as_str()), "{takers:?}");
        assert!(!m.has_room_for("bonita", 69_497), "no room at all is no candidate");
        assert!(!m.has_room_for("bonita", 0));

        // A 37 MiB object fits none of them: nobody is chosen for a copy it
        // would fail to take, and a node with the room gets it.
        let big = SiteRecord::sign(&kp, "big", &Hash::of(b"b"), 1, 37 << 20, vec![]).unwrap();
        m.apply_record(big.clone());
        for p in ["seed", "inference"] {
            let h = m.peers.get_mut(p).unwrap();
            h.sites.insert(big.site_id.clone(), (big.manifest.clone(), big.seq));
        }
        assert!(takers_of(&m, &big.site_id, 0).is_empty());
        host(&mut m, "roomy", None, 64 << 20, Some("m-roomy"));
        assert_eq!(takers_of(&m, &big.site_id, 0), vec!["roomy".to_string()]);
    }

    /// c0mpute#919, the network of 2026-12-21: nine hosts, five of them
    /// announcing no room at all, four with over 1000 GiB, and a small
    /// object whose only source is its publisher (a client that does not
    /// host). The three copies go to three of the four hosts with room, on
    /// three machines, and no full host is ever chosen, whatever its rank.
    #[test]
    fn a_new_object_is_placed_on_the_hosts_with_room_when_most_hosts_are_full() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let roomy = [("wiley", 3886u64), ("inference", 1396), ("iqh7", 1381), ("japan", 1017)];
        let full = ["bbs", "seed", "ceu2", "bonita", "buffalo"];
        for n in 0..50u64 {
            let obj = SiteRecord::sign(&kp, &format!("object-{n}"), &Hash::of(&n.to_le_bytes()), 1, 305 << 10, vec![]).unwrap();
            let site = obj.site_id.clone();
            let mut m = ReplicaMap::default();
            m.apply_record(obj.clone());
            for (p, gib) in roomy {
                host(&mut m, p, None, gib << 30, Some(format!("m-{p}").as_str()));
            }
            for p in full {
                host(&mut m, p, None, 0, Some(format!("m-{p}").as_str()));
            }
            // The publisher seeds its object and is no copy.
            let sites: HashMap<String, (String, u64)> =
                [(site.clone(), (obj.manifest.clone(), obj.seq))].into_iter().collect();
            m.apply_holding_as("client", sites, Instant::now(), false);
            assert!(m.holders(&site).is_empty());
            assert_eq!(m.sources(&site), vec!["client".to_string()]);

            let takers = takers_of(&m, &site, 0);
            assert_eq!(takers.len(), 3, "three nodes take a copy: {takers:?}");
            assert!(takers.iter().all(|t| roomy.iter().any(|(p, _)| *p == t.as_str())), "only hosts with room: {takers:?}");
            // One of them never manages to (it cannot reach the client):
            // widening lets in the fourth host with room, never a full one.
            let wider = takers_of(&m, &site, 5);
            assert_eq!(wider.len(), 4, "{wider:?}");
            assert!(wider.iter().all(|t| !full.contains(&t.as_str())), "{wider:?}");
            for p in full {
                assert_eq!(decide_widening(&m, &site, p, true, 3, 5, false, 5, &|_| true), Action::Nothing);
            }
        }
    }

    /// c0mpute#919: a host hears a new record seconds after its publisher
    /// came up, before the publisher's holding list. The peer the record
    /// came from is where to ask, for a while, and after real sources.
    #[test]
    fn the_peer_a_new_record_came_from_is_a_place_to_fetch_it() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let t0 = Instant::now();
        assert!(m.fetch_sources_at(&site, t0).is_empty(), "nobody announced it yet");
        m.note_heard_from(&site, "publisher", t0);
        assert_eq!(m.fetch_sources_at(&site, t0), vec!["publisher".to_string()]);
        // A holder that announced the site comes first, and the publisher
        // is listed once when it announces too.
        host(&mut m, "holder", Some(&r), 1 << 30, None);
        assert_eq!(m.fetch_sources_at(&site, t0), vec!["holder".to_string(), "publisher".to_string()]);
        let sites: HashMap<String, (String, u64)> = [(site.clone(), (r.manifest.clone(), r.seq))].into_iter().collect();
        m.apply_holding_as("publisher", sites, t0, false);
        assert_eq!(m.fetch_sources_at(&site, t0).iter().filter(|p| *p == "publisher").count(), 1);
        // It is a place to ask, never a copy.
        assert_eq!(m.holders(&site), vec!["holder".to_string()]);
        // Not for ever: a peer that only passed the record on is forgotten.
        let mut m2 = ReplicaMap::default();
        m2.apply_record(r.clone());
        m2.note_heard_from(&site, "passer-by", t0);
        let later = t0 + HEARD_FROM_FOR + Duration::from_secs(1);
        assert!(m2.fetch_sources_at(&site, later).is_empty());
        m2.prune(later, Duration::from_secs(200));
        assert!(m2.heard_from.is_empty());
    }

    /// Two nodes on one box are one copy: the box going away takes both.
    #[test]
    fn copies_of_a_whole_site_go_to_distinct_machines() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let g = 1u64 << 30;
        // Three announced holders, two of them on box A.
        host(&mut m, "a1", Some(&r), 10 * g, Some("box-a"));
        host(&mut m, "a2", Some(&r), 10 * g, Some("box-a"));
        host(&mut m, "b1", Some(&r), 10 * g, Some("box-b"));
        // Candidates: a third node on box A, one on box B, two on box C.
        host(&mut m, "a3", None, 10 * g, Some("box-a"));
        host(&mut m, "b2", None, 10 * g, Some("box-b"));
        host(&mut m, "c1", None, 10 * g, Some("box-c"));
        host(&mut m, "c2", None, 10 * g, Some("box-c"));
        assert_eq!(m.holders(&site).len(), 3);
        assert_eq!(m.distinct_holders(&site).len(), 2, "box A counts once");
        let takers = takers_of(&m, &site, 0);
        assert_eq!(takers.len(), 1, "one node of box C takes the third copy: {takers:?}");
        assert!(takers[0].starts_with('c'), "{takers:?}");
        // Widening lets in the next machine, never a second node of a box
        // that holds the site or is already chosen.
        assert_eq!(takers_of(&m, &site, 5), takers);

        // Box C took it: four announced holders on three machines. Once the
        // site has been over the target for the grace (`trim`), the node
        // that lets go is the duplicate on box A, not a real copy.
        let taker = takers[0].clone();
        host(&mut m, &taker, Some(&r), 10 * g, Some("box-c"));
        assert_eq!(m.distinct_holders(&site).len(), 3);
        fn drops(m: &ReplicaMap, site: &str, trim: bool) -> Vec<String> {
            let mut v: Vec<String> = m
                .holders(site)
                .into_iter()
                .filter(|p| decide(m, site, p, true, 3, 5, trim) == Action::Drop)
                .collect();
            v.sort();
            v
        }
        assert!(drops(&m, &site, false).is_empty());
        let d = drops(&m, &site, true);
        assert_eq!(d.len(), 1, "{d:?}");
        assert!(d[0] == "a1" || d[0] == "a2", "{d:?}");
        // With the duplicate gone nobody else lets go and nobody takes.
        let gone = d[0].clone();
        host(&mut m, &gone, None, 10 * g, Some("box-a"));
        assert!(drops(&m, &site, true).is_empty());
        assert!(takers_of(&m, &site, 0).is_empty());
    }

    /// A chosen node that never takes its copy (it cannot reach a source, it
    /// runs a version that counts itself full) held the slot for good.
    #[test]
    fn a_site_that_stays_short_lets_in_the_next_ranked_node() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let g = 1u64 << 30;
        host(&mut m, "h1", Some(&r), 10 * g, None);
        host(&mut m, "h2", Some(&r), 10 * g, None);
        let spare: Vec<String> = (0..4).map(|i| format!("s{i}")).collect();
        for p in &spare {
            host(&mut m, p, None, 10 * g, None);
        }
        let ranked = chosen(&site, &spare, spare.len());
        assert_eq!(takers_of(&m, &site, 0), vec![ranked[0].clone()]);
        let mut two = ranked[..2].to_vec();
        two.sort();
        assert_eq!(takers_of(&m, &site, 1), two, "the next ranked node joins after one period short");
        assert_eq!(takers_of(&m, &site, 9).len(), 4);
    }

    #[test]
    fn full_nodes_are_not_counted_on_for_a_copy() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let now = Instant::now();
        for (p, room) in [("a", Some(0)), ("b", Some(0)), ("c", Some(1 << 30)), ("d", None), ("e", Some(1 << 30))] {
            m.apply_holding_full(p, HashMap::new(), HashMap::new(), now, true, None, None, room, vec![]);
        }
        let takers: Vec<&str> = ["a", "b", "c", "d", "e"]
            .into_iter()
            .filter(|p| decide(&m, &site, p, true, 3, 5, true) == Action::Replicate)
            .collect();
        assert_eq!(takers, vec!["c", "d", "e"], "full a and b are skipped; d (no room field) is not");
    }

    #[test]
    fn fetch_sources_fall_back_to_holders_of_an_older_version() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let now = Instant::now();
        let mut cur = HashMap::new();
        cur.insert(site.clone(), (r.manifest.clone(), 1));
        m.apply_holding("fresh", cur, now);
        let mut old = HashMap::new();
        old.insert(site.clone(), ("an-older-manifest".to_string(), 1));
        m.apply_holding("stale", old, now);
        m.apply_holding("other", HashMap::new(), now);
        assert_eq!(m.sources(&site), vec!["fresh".to_string()]);
        assert_eq!(
            m.fetch_sources(&site),
            vec!["fresh".to_string(), "stale".to_string()],
            "current holders first, then holders of another version; never a peer without the site"
        );
    }

    #[test]
    fn a_seeding_publisher_is_a_source_not_a_copy() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let now = Instant::now();
        let mut sites = HashMap::new();
        sites.insert(site.clone(), (r.manifest.clone(), 1));
        m.apply_holding_as("publisher", sites, now, false);
        for i in 0..5 {
            m.apply_holding(&format!("h{i}"), HashMap::new(), now);
        }
        assert!(m.holders(&site).is_empty());
        assert_eq!(m.sources(&site), vec!["publisher".to_string()]);
        assert_eq!(m.fetch_sources(&site), vec!["publisher".to_string()]);
        let takers = (0..5)
            .filter(|i| decide(&m, &site, &format!("h{i}"), true, 3, 5, true) == Action::Replicate)
            .count();
        assert_eq!(takers, 3, "all three copies come from hosting nodes");
    }

    #[test]
    fn surplus_copy_is_dropped_by_exactly_one() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let now = Instant::now();
        for i in 0..7 {
            let mut sites = HashMap::new();
            sites.insert(site.clone(), (r.manifest.clone(), 1));
            m.apply_holding(&format!("p{i}"), sites, now);
        }
        let droppers: Vec<String> = (0..7)
            .map(|i| format!("p{i}"))
            .filter(|p| decide(&m, &site, p, true, 3, 5, true) == Action::Drop)
            .collect();
        assert_eq!(droppers.len(), 1);
    }

    /// Holders of `site` at its current version, one map entry each.
    fn holding(m: &mut ReplicaMap, site: &str, manifest: &str, peers: &[String]) {
        for p in peers {
            let mut sites = HashMap::new();
            sites.insert(site.to_string(), (manifest.to_string(), 1));
            m.apply_holding(p, sites, Instant::now());
        }
    }

    fn droppers(m: &ReplicaMap, site: &str, peers: &[String], trim: bool) -> Vec<String> {
        peers
            .iter()
            .filter(|p| decide(m, site, p, true, 3, 5, trim) == Action::Drop)
            .cloned()
            .collect()
    }

    #[test]
    fn extra_free_copies_wait_for_the_grace_then_trim_to_the_target() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let peers: Vec<String> = (0..5).map(|i| format!("p{i}")).collect();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        // Four and five copies: within the ceiling, nobody lets go before the
        // grace runs out.
        for n in [4, 5] {
            holding(&mut m, &site, &r.manifest, &peers[..n]);
            assert!(droppers(&m, &site, &peers, false).is_empty(), "{n} copies, in grace");
        }
        // After it, exactly one copy goes per round (the lowest-ranked) and
        // the site settles at three, never below.
        let mut held: Vec<String> = peers.clone();
        let mut counts = Vec::new();
        for _ in 0..6 {
            let d = droppers(&m, &site, &held, true);
            assert!(d.len() <= 1, "one release per round: {d:?}");
            let Some(gone) = d.first() else { break };
            assert_eq!(surplus(&site, &held, 0).as_ref(), Some(gone), "lowest rank goes first");
            m.apply_holding(gone, HashMap::new(), Instant::now());
            held.retain(|p| p != gone);
            counts.push(m.holders(&site).len());
        }
        assert_eq!(counts, vec![4, 3]);
        // At the target the grace no longer matters.
        assert!(droppers(&m, &site, &held, true).is_empty());
    }

    #[test]
    fn above_the_ceiling_a_free_copy_goes_without_waiting() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let site = r.site_id.clone();
        let peers: Vec<String> = (0..6).map(|i| format!("p{i}")).collect();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        holding(&mut m, &site, &r.manifest, &peers);
        let d = droppers(&m, &site, &peers, false);
        assert_eq!(d.len(), 1, "six copies: one goes now");
        m.apply_holding(&d[0], HashMap::new(), Instant::now());
        let rest: Vec<String> = peers.iter().filter(|p| **p != d[0]).cloned().collect();
        assert!(droppers(&m, &site, &rest, false).is_empty(), "five: wait for the grace");
    }

    #[test]
    fn trimming_never_releases_a_preferred_copy() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let peers: Vec<String> = (0..7).map(|_| pid()).collect();
        // Four preferred hosts, more than the target: all of them keep their
        // copies, and only the free ones are trimmed (down to none).
        let preferred: Vec<String> = peers[..4].to_vec();
        let r = paid_rec(&kp, preferred.clone(), 4_000);
        let site = r.site_id.clone();
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        holding(&mut m, &site, &r.manifest, &peers);
        assert_eq!(m.effective_preferred(&site), preferred);
        let mut held = peers.clone();
        loop {
            let d = droppers(&m, &site, &held, true);
            assert!(d.iter().all(|p| !preferred.contains(p)), "a preferred copy was released: {d:?}");
            let Some(gone) = d.first().cloned() else { break };
            m.apply_holding(&gone, HashMap::new(), Instant::now());
            held.retain(|p| *p != gone);
        }
        let mut holders = m.holders(&site);
        holders.sort();
        let mut want = preferred.clone();
        want.sort();
        assert_eq!(holders, want, "settles on the preferred hosts alone");
    }

    #[test]
    fn stale_peers_are_pruned_and_old_versions_do_not_count() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let mut m = ReplicaMap::default();
        let r1 = rec(&kp, 1);
        let site = r1.site_id.clone();
        m.apply_record(r1.clone());
        let t0 = Instant::now();
        let mut sites = HashMap::new();
        sites.insert(site.clone(), (r1.manifest.clone(), 1));
        m.apply_holding("a", sites, t0);
        assert_eq!(m.holders(&site), vec!["a".to_string()]);
        m.apply_record(rec(&kp, 2));
        assert!(m.holders(&site).is_empty(), "holding an old version is not a copy");
        m.prune(t0 + Duration::from_secs(500), Duration::from_secs(200));
        assert!(m.live_peers().is_empty());
    }

    /// A site with `claimants` announcing it and `spare` hosting nodes that
    /// do not hold it. Returns (map, site id, manifest, claimants, spares).
    fn claimed(claimants: usize, spare: usize) -> (ReplicaMap, String, String, Vec<String>, Vec<String>) {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&kp, 1);
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        let fake: Vec<String> = (0..claimants).map(|i| format!("claim{i}")).collect();
        holding(&mut m, &r.site_id, &r.manifest, &fake);
        let spares: Vec<String> = (0..spare).map(|i| format!("spare{i:02}")).collect();
        hosting_peers(&mut m, &spares);
        (m, r.site_id, r.manifest, fake, spares)
    }

    const TTL: Duration = Duration::from_secs(1800);
    const GAP: Duration = Duration::from_secs(7200);
    const SPAN: Duration = Duration::from_secs(6 * 3600);

    /// The `peers` that would take a copy when only proven holders count.
    fn takers(m: &ReplicaMap, site: &str, peers: &[String], now: Instant) -> Vec<String> {
        peers
            .iter()
            .filter(|p| {
                let counts = |h: &str| h == p.as_str() || m.proven(site, h, now, 1_000_000, TTL);
                decide_counting(m, site, p, true, 3, 5, false, &counts) == Action::Replicate
            })
            .cloned()
            .collect()
    }

    #[test]
    fn holders_that_only_announce_do_not_fill_the_target() {
        let (m, site, _, _, spares) = claimed(3, 6);
        let now = Instant::now();
        // Taken at their word, three announcements are three copies.
        assert!(spares.iter().all(|p| decide(&m, &site, p, true, 3, 5, false) == Action::Nothing));
        // Counted only once proven, the site still needs all three, and
        // exactly the three top-ranked spare nodes take them: not everyone
        // who doubts the claims.
        let t = takers(&m, &site, &spares, now);
        assert_eq!(t.len(), 3, "{t:?}");
        let mut want = chosen(&site, &spares, 3);
        want.sort();
        assert_eq!(t, want);
    }

    #[test]
    fn proven_holders_fill_the_target_and_a_stale_proof_expires() {
        let (mut m, site, manifest, fake, spares) = claimed(3, 6);
        let t0 = Instant::now();
        for p in &fake[..2] {
            m.note_pass(&site, p, &manifest, t0, GAP, SPAN);
        }
        // Two proven: one more copy, from the top-ranked spare node alone.
        assert_eq!(takers(&m, &site, &spares, t0), chosen(&site, &spares, 1));
        m.note_pass(&site, &fake[2], &manifest, t0, GAP, SPAN);
        assert!(takers(&m, &site, &spares, t0).is_empty(), "three proven copies: nothing to do");
        assert!(takers(&m, &site, &spares, t0 + TTL).is_empty());
        // Past the TTL the proofs no longer count.
        let late = t0 + TTL + Duration::from_secs(1);
        assert!(!m.proven(&site, &fake[0], late, 1_000_000, TTL));
        assert_eq!(takers(&m, &site, &spares, late).len(), 3);
        // A proof is for one version of the site.
        m.note_pass(&site, &fake[0], "another-manifest", t0, GAP, SPAN);
        assert!(!m.proven(&site, &fake[0], t0, 1_000_000, TTL));
    }

    #[test]
    fn the_ceiling_still_holds_when_claims_do_not_count() {
        // Eight keys announce a site none of them holds. The fill is still
        // three copies from the three top-ranked nodes, however many nodes
        // look, and once those three are proven nobody else takes one.
        let (mut m, site, manifest, fake, spares) = claimed(8, 12);
        let now = Instant::now();
        let first = takers(&m, &site, &spares, now);
        assert_eq!(first.len(), 3, "{first:?}");
        holding(&mut m, &site, &manifest, &first);
        for p in &first {
            m.note_pass(&site, p, &manifest, now, GAP, SPAN);
        }
        let rest: Vec<String> = spares.iter().filter(|p| !first.contains(p)).cloned().collect();
        assert!(takers(&m, &site, &rest, now).is_empty(), "three proven copies stop the fill");
        // With eleven announced copies the site is far over the ceiling, and
        // the rule above it is unchanged: one holder a round is named to let
        // go (whether it does is decided on proofs of the others, see
        // `Hosting::others_prove_whole`).
        let all: Vec<String> = fake.iter().chain(first.iter()).cloned().collect();
        assert_eq!(droppers(&m, &site, &all, false).len(), 1);
    }

    #[test]
    fn a_trusted_receipt_proves_a_holder_until_it_is_stale() {
        use super::super::proof::{Challenge, Receipt};
        let owner = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let stranger = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let r = rec(&owner, 1);
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        holding(&mut m, &r.site_id, &r.manifest, &["h".to_string()]);
        let chunk = Hash::of(b"c").to_hex();
        let receipt = |kp: &c0mpute_net::libp2p::identity::Keypair, ok: bool, at: u64| {
            Receipt::sign(
                kp,
                Challenge {
                    site_id: &r.site_id,
                    manifest: &r.manifest,
                    holder: "h",
                    chunk: &chunk,
                    ok,
                    rtt_ms: 1,
                    at,
                },
            )
            .unwrap()
        };
        let now = Instant::now();
        let proven = |m: &ReplicaMap, secs: u64| m.proven(&r.site_id, "h", now, secs, TTL);
        // Anyone can sign a receipt: a stranger's proves nothing.
        m.apply_receipt(receipt(&stranger, true, 1_000));
        assert!(!proven(&m, 1_000));
        m.apply_receipt(receipt(&owner, true, 1_000));
        assert!(proven(&m, 1_000) && proven(&m, 1_000 + TTL.as_secs()));
        assert!(!proven(&m, 1_001 + TTL.as_secs()), "an old pass is not a copy today");
        // The owner's latest word wins, and a date from the future is not one.
        m.apply_receipt(receipt(&owner, false, 1_100));
        assert!(!proven(&m, 1_200));
        m.apply_receipt(receipt(&owner, true, 900_000));
        assert!(!proven(&m, 1_200));
    }

    #[test]
    fn one_fresh_pass_counts_for_the_fill_but_dropping_needs_standing() {
        let (mut m, site, manifest, fake, _) = claimed(1, 0);
        let h = &fake[0];
        let t0 = Instant::now();
        let standing = |m: &ReplicaMap, at: Instant| m.has_standing(&site, h, at, 3, SPAN);
        assert!(m.pass_due(&site, h, t0, GAP), "never asked: a pass would count");
        m.note_pass(&site, h, &manifest, t0, GAP, SPAN);
        assert!(m.proven(&site, h, t0, 0, TTL), "one pass fills a slot");
        assert!(!standing(&m, t0));
        // Passes close together are one time, however many there are.
        for s in 1..50 {
            m.note_pass(&site, h, &manifest, t0 + Duration::from_secs(s), GAP, SPAN);
        }
        assert_eq!(m.proofs[&(site.clone(), h.clone())].passes, 1);
        assert!(!m.pass_due(&site, h, t0 + Duration::from_secs(60), GAP));
        assert!(!standing(&m, t0 + SPAN), "six hours since one pass is not three passes");
        // Three passes two hours apart, but only four hours in: not yet.
        m.note_pass(&site, h, &manifest, t0 + GAP, GAP, SPAN);
        m.note_pass(&site, h, &manifest, t0 + GAP * 2, GAP, SPAN);
        assert_eq!(m.proofs[&(site.clone(), h.clone())].passes, 3);
        assert!(!standing(&m, t0 + GAP * 2));
        // A pass at six hours: three or more separate times spanning six hours.
        m.note_pass(&site, h, &manifest, t0 + SPAN, GAP, SPAN);
        assert!(standing(&m, t0 + SPAN));
    }

    #[test]
    fn standing_lapses_and_the_count_starts_over() {
        let (mut m, site, manifest, fake, _) = claimed(1, 0);
        let h = &fake[0];
        let t0 = Instant::now();
        for i in 0..4 {
            m.note_pass(&site, h, &manifest, t0 + GAP * i, GAP, SPAN);
        }
        let end = t0 + GAP * 3;
        assert!(m.has_standing(&site, h, end, 3, SPAN));
        // No pass for a whole span: the standing is gone...
        let late = end + SPAN + Duration::from_secs(1);
        assert!(!m.has_standing(&site, h, late, 3, SPAN));
        // ...and the next pass is the first of a new run, not the fifth.
        m.note_pass(&site, h, &manifest, late, GAP, SPAN);
        let p = &m.proofs[&(site.clone(), h.clone())];
        assert_eq!((p.passes, p.first), (1, late));
        // A new version of the site starts over too.
        m.note_pass(&site, h, "next-version", late + GAP, GAP, SPAN);
        assert_eq!(m.proofs[&(site.clone(), h.clone())].passes, 1);
        // Pruning drops what lapsed, and proofs of sites no longer known.
        m.note_pass("gone-site", h, &manifest, late + GAP, GAP, SPAN);
        m.prune_proofs(late + GAP, SPAN);
        assert_eq!(m.proofs.len(), 1);
        m.prune_proofs(late + GAP + SPAN + Duration::from_secs(1), SPAN);
        assert!(m.proofs.is_empty());
    }

    #[test]
    fn the_proof_table_is_capped_and_the_oldest_pass_makes_room() {
        let mut m = ReplicaMap::default();
        let t0 = Instant::now();
        for i in 0..3u64 {
            m.note_pass_capped("s", &format!("h{i}"), "m", t0 + Duration::from_secs(i), GAP, SPAN, 3);
        }
        m.note_pass_capped("s", "h9", "m", t0 + Duration::from_secs(9), GAP, SPAN, 3);
        assert_eq!(m.proofs.len(), 3);
        assert!(!m.proofs.contains_key(&("s".to_string(), "h0".to_string())));
        assert!(m.proofs.contains_key(&("s".to_string(), "h9".to_string())));
    }

    fn pid() -> String {
        c0mpute_net::libp2p::identity::Keypair::generate_ed25519()
            .public()
            .to_peer_id()
            .to_base58()
    }

    fn paid_rec(kp: &c0mpute_net::libp2p::identity::Keypair, preferred: Vec<String>, price: u64) -> SiteRecord {
        SiteRecord::sign_with_terms(
            kp,
            "paid",
            &Hash::of(b"paid"),
            1,
            10,
            vec![],
            Some(super::super::site::HostingTerms {
                preferred_hosts: preferred,
                price_per_gib_month: price,
                payer: None,
            }),
        )
        .unwrap()
    }

    /// Run repair rounds over a shared map until nothing changes; every peer
    /// decides from the same map, like the real network once gossip settles.
    /// Returns the holder count after each round.
    fn settle(m: &mut ReplicaMap, site: &str, manifest: &str, peers: &[String]) -> Vec<usize> {
        let mut counts = Vec::new();
        for _ in 0..20 {
            let actions: Vec<(String, Action)> = peers
                .iter()
                .map(|p| (p.clone(), decide(m, site, p, true, 3, 5, true)))
                .collect();
            if actions.iter().all(|(_, a)| *a == Action::Nothing) {
                break;
            }
            let now = Instant::now();
            for (p, a) in actions {
                let mut h = m.peers.get(&p).cloned().unwrap_or_default();
                match a {
                    Action::Replicate => {
                        h.sites.insert(site.to_string(), (manifest.to_string(), 1));
                    }
                    Action::Drop => {
                        h.sites.remove(site);
                    }
                    Action::Nothing => {}
                }
                m.apply_holding_meta(&p, h.sites, now, true, h.price, h.payout);
            }
            counts.push(m.holders(site).len());
        }
        counts
    }

    fn hosting_peers(m: &mut ReplicaMap, peers: &[String]) {
        for p in peers {
            m.apply_holding(p, HashMap::new(), Instant::now());
        }
    }

    #[test]
    fn preferred_hosts_replicate_first_and_the_site_settles_at_three() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let peers: Vec<String> = (0..5).map(|_| pid()).collect();
        let preferred = vec![peers[1].clone(), peers[3].clone()];
        let r = paid_rec(&kp, preferred.clone(), 4_000);
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        hosting_peers(&mut m, &peers);
        assert_eq!(m.effective_preferred(&r.site_id), preferred);
        // Round one: both preferred hosts replicate, whatever their rank.
        for p in &preferred {
            assert_eq!(decide(&m, &r.site_id, p, true, 3, 5, true), Action::Replicate);
        }
        let counts = settle(&mut m, &r.site_id, &r.manifest, &peers);
        assert!(counts.iter().all(|c| *c >= 3), "never below three copies: {counts:?}");
        let holders = m.holders(&r.site_id);
        assert_eq!(holders.len(), 3, "settles at the target: {counts:?}");
        for p in &preferred {
            assert!(holders.contains(p), "preferred {p} holds a copy");
        }
    }

    #[test]
    fn preferred_placement_is_the_same_on_every_node() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let peers: Vec<String> = (0..7).map(|_| pid()).collect();
        let r = paid_rec(&kp, vec![peers[6].clone()], 4_000);
        let run = |order: Vec<String>| {
            let mut m = ReplicaMap::default();
            m.apply_record(r.clone());
            hosting_peers(&mut m, &order);
            settle(&mut m, &r.site_id, &r.manifest, &order);
            m.holders(&r.site_id)
        };
        let a = run(peers.clone());
        let mut rev = peers.clone();
        rev.reverse();
        let b = run(rev);
        assert_eq!(a, b, "same inputs, same copies, whatever order peers are seen in");
        assert_eq!(a.len(), 3);
        assert!(a.contains(&peers[6]));
    }

    #[test]
    fn without_live_preferred_hosts_the_fill_still_keeps_three() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let peers: Vec<String> = (0..5).map(|_| pid()).collect();
        // Both preferred hosts are offline (not in the map).
        let r = paid_rec(&kp, vec![pid(), pid()], 4_000);
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        hosting_peers(&mut m, &peers);
        assert!(m.effective_preferred(&r.site_id).is_empty());
        settle(&mut m, &r.site_id, &r.manifest, &peers);
        assert_eq!(m.holders(&r.site_id).len(), 3);
    }

    #[test]
    fn a_preferred_host_asking_more_than_the_agreed_price_is_not_preferred() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let peers: Vec<String> = (0..4).map(|_| pid()).collect();
        let r = paid_rec(&kp, vec![peers[0].clone(), peers[1].clone()], 4_000);
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        hosting_peers(&mut m, &peers);
        m.apply_holding_meta(&peers[0], HashMap::new(), Instant::now(), true, Some(9_000), None);
        m.apply_holding_meta(&peers[1], HashMap::new(), Instant::now(), true, Some(4_000), None);
        assert_eq!(m.effective_preferred(&r.site_id), vec![peers[1].clone()]);
    }

    #[test]
    fn a_preferred_host_that_fails_challenges_loses_preference() {
        use super::super::proof::{Challenge, Receipt};
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let peers: Vec<String> = (0..5).map(|_| pid()).collect();
        let bad = peers[2].clone();
        let r = paid_rec(&kp, vec![bad.clone()], 4_000);
        let mut m = ReplicaMap::default();
        m.apply_record(r.clone());
        hosting_peers(&mut m, &peers);
        settle(&mut m, &r.site_id, &r.manifest, &peers);
        assert!(m.holders(&r.site_id).contains(&bad));
        let chunk = Hash::of(b"c").to_hex();
        let fail = |signer: &c0mpute_net::libp2p::identity::Keypair, at: u64| {
            Receipt::sign(
                signer,
                Challenge {
                    site_id: &r.site_id,
                    manifest: &r.manifest,
                    holder: &bad,
                    chunk: &chunk,
                    ok: false,
                    rtt_ms: 0,
                    at,
                },
            )
            .unwrap()
        };
        // A stranger's failures change nothing.
        let stranger = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        for at in 0..5 {
            assert!(m.apply_receipt(fail(&stranger, at)));
        }
        assert_eq!(m.effective_preferred(&r.site_id), vec![bad.clone()]);
        // Three failures signed by the owner: demoted.
        for at in 10..13 {
            assert!(m.apply_receipt(fail(&kp, at)));
        }
        assert!(!m.apply_receipt(fail(&kp, 12)), "duplicates are ignored");
        assert!(m.is_demoted(&r.site_id, &bad));
        assert!(m.effective_preferred(&r.site_id).is_empty());
        // The site still has three copies; the demoted host is now an
        // ordinary holder.
        settle(&mut m, &r.site_id, &r.manifest, &peers);
        assert!(m.holders(&r.site_id).len() >= 3);
    }

    #[test]
    fn proxy_order_prefers_fast_and_rotates_ties() {
        let mut m = ReplicaMap::default();
        m.observe_rtt("slow", 400.0);
        m.observe_rtt("fast1", 10.0);
        m.observe_rtt("fast2", 12.0);
        let holders = vec!["slow".to_string(), "fast1".to_string(), "fast2".to_string()];
        let a = m.proxy_order(&holders, 0);
        let b = m.proxy_order(&holders, 1);
        assert_eq!(a.last().unwrap(), "slow");
        assert_eq!(b.last().unwrap(), "slow");
        assert_ne!(a[0], b[0], "equal-speed holders take turns");
    }
}
