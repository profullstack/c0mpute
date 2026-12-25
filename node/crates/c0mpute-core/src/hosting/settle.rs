//! Settlement for marketplace sites: what a payer owes each holder for a
//! window of time, from the availability receipts it trusts.
//!
//! Pure functions, no I/O. The node runs them over its own receipts and
//! hands the result to a [`crate::payments::Rail`]; with payments off
//! (the default) it only logs what it would pay.
//!
//! The rule, per holder of a site whose payer is this node:
//!
//! ```text
//! owed = price_per_gib_month × held_GiB × (window / 30 days) × passed / challenged
//! ```
//!
//! A preferred host's `held_GiB` is its agreed share ([`paid_share`]). Any
//! other hosting node holding part of a paid site (a striped site spreads its
//! groups over whatever nodes have room) is paid for the bytes it holds now.
//!
//! counting only receipts in the window signed by the site's owner or payer.
//! A holder that passed fewer than half its challenges, or was never
//! challenged, is owed nothing for the window. Nor is one that refused the
//! site under its own content policy (DIP-0036 `policy_refusal`) at any time
//! in the window: what it earned in the window before the refusal is
//! forfeited. Amounts round down to the micro-USD.

use std::collections::{HashMap, HashSet};

use super::proof::Receipt;
use super::site::SiteRecord;
use crate::payments::{Micros, Payee, Transfer};

/// The lowest price any site settles at: $0.004 per GiB-month, micro-USD.
/// A site published without terms (the free tier, or before the
/// marketplace) or at a lower price pays this; its owner is the payer and
/// every holder is paid for the bytes it holds.
pub const FLOOR_PER_GIB_MONTH: Micros = 4_000;

/// What `rec` settles at per GiB-month: its agreed price, never below
/// [`FLOOR_PER_GIB_MONTH`].
pub fn effective_price(rec: &SiteRecord) -> Micros {
    rec.terms().map(|t| t.price_per_gib_month).unwrap_or(0).max(FLOOR_PER_GIB_MONTH)
}

/// The month in GiB-month: 30 days.
pub const MONTH_SECS: u64 = 30 * 24 * 60 * 60;
const GIB: u128 = 1024 * 1024 * 1024;

/// Owed for holding `size` bytes at `price` micro-USD per GiB-month for
/// `secs` seconds, having passed `passed` of `challenged` challenges.
pub fn owed(price: Micros, size: u64, secs: u64, passed: u64, challenged: u64) -> Micros {
    if challenged == 0 || passed * 2 < challenged {
        return 0;
    }
    let full = (price as u128 * size as u128).saturating_mul(secs as u128) / (GIB * MONTH_SECS as u128);
    let earned = full.saturating_mul(passed as u128) / challenged as u128;
    earned.min(u64::MAX as u128) as Micros
}

/// Where settlement resumes: the saved cursor, or (none yet, or one from the
/// future) the start of the period `now` falls in.
pub fn window_start(cursor: Option<u64>, now: u64, every: u64) -> u64 {
    let every = every.max(1);
    match cursor {
        Some(c) if c <= now => c,
        _ => now / every * every,
    }
}

/// The finished windows to settle, oldest first, at most `max`: from `start`
/// to the next multiple of `every` (unix seconds), then whole periods, each
/// ending at or before `now`.
///
/// The bounds depend only on the saved cursor and the configured period,
/// never on when the round happens to run, so a window's idempotency key
/// ([`Due::key`]) is the same on every attempt. Windows used to end at "now":
/// a crash, or a failed cursor write, after paying meant the next round paid
/// the same time again under new keys the ledger had never seen.
///
/// A cursor that is not on a boundary (written by an older version, or the
/// period was reconfigured) gets one short first window up to the next
/// boundary, so no time is paid twice and none is skipped.
pub fn windows(start: u64, now: u64, every: u64, max: usize) -> Vec<(u64, u64)> {
    let every = every.max(1);
    let mut out = Vec::new();
    let mut from = start;
    while out.len() < max {
        let Some(to) = (from / every).checked_add(1).and_then(|n| n.checked_mul(every)) else { break };
        if to > now {
            break;
        }
        out.push((from, to));
        from = to;
    }
    out
}

/// One holder's due for one site and window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Due {
    pub site_id: String,
    pub holder: String,
    pub payee: Option<Payee>,
    /// Bytes the holder is paid for: a preferred host's agreed share, or
    /// what another holder holds now.
    pub bytes: u64,
    /// The site's price, micro-USD per GiB-month.
    pub price: Micros,
    pub amount: Micros,
    pub passed: u64,
    pub challenged: u64,
    /// The holder refused the site in this window: owed nothing, whatever
    /// it passed.
    pub forfeited: bool,
    /// Idempotency key: same site, holder and window, same payment.
    pub key: String,
}

/// Bytes each preferred host of `rec` is paid for. A striped site with more
/// preferred hosts than the copy target spreads its groups over them, so each
/// holds (and is paid for) `target / preferred` of it; otherwise each holds
/// the whole site.
pub fn paid_share(rec: &SiteRecord) -> u64 {
    let n = rec.preferred_hosts.len() as u64;
    let t = super::TARGET_REPLICAS as u64;
    if super::stripe::is_striped(rec.size) && n > t {
        rec.size / n * t
    } else {
        rec.size
    }
}

/// Everything `payer` owes for `[from, to)` (unix seconds). `held` is the
/// bytes each (site id, holder) holds now, for holders that are not preferred
/// hosts; they are paid for those bytes. `refused` is when each (site id,
/// holder) was first and last heard refusing the site
/// ([`super::replicas::ReplicaMap::refused_at`]): a holder whose refusal
/// overlaps the window forfeits the window.
#[allow(clippy::too_many_arguments)]
pub fn dues(
    records: &[SiteRecord],
    receipts: &[Receipt],
    payouts: &HashMap<String, Payee>,
    held: &HashMap<(String, String), u64>,
    refused: &HashMap<(String, String), (u64, u64)>,
    payer: &str,
    from: u64,
    to: u64,
) -> Vec<Due> {
    let payers = HashSet::from([payer.to_string()]);
    dues_of(records, receipts, payouts, held, refused, &payers, from, to)
        .into_iter()
        .map(|(_, d)| d)
        .collect()
}

/// [`dues`] for several payers in one pass, each due paired with its payer's
/// key, sorted by payer, site and holder.
///
/// Receipts and holdings are indexed once, so the cost grows with their
/// number, not with sites × receipts: a public gateway prices thousands of
/// sites and tens of thousands of holdings every hour.
#[allow(clippy::too_many_arguments)]
pub fn dues_of(
    records: &[SiteRecord],
    receipts: &[Receipt],
    payouts: &HashMap<String, Payee>,
    held: &HashMap<(String, String), u64>,
    refused: &HashMap<(String, String), (u64, u64)>,
    payers: &HashSet<String>,
    from: u64,
    to: u64,
) -> Vec<(String, Due)> {
    if to <= from {
        return Vec::new();
    }
    let mut receipts_by: HashMap<(&str, &str), Vec<&Receipt>> = HashMap::new();
    for r in receipts.iter().filter(|r| (from..to).contains(&r.at)) {
        receipts_by.entry((r.site_id.as_str(), r.holder.as_str())).or_default().push(r);
    }
    let mut held_by: HashMap<&str, Vec<(&str, u64)>> = HashMap::new();
    for ((site, holder), bytes) in held.iter().filter(|(_, b)| **b > 0) {
        held_by.entry(site.as_str()).or_default().push((holder.as_str(), *bytes));
    }
    let mut out = Vec::new();
    for rec in records {
        // No terms (a free-tier site) settles like a paid one at the floor,
        // with no preferred hosts: every holder is paid for what it holds.
        let terms = rec.terms().unwrap_or_default();
        let price = effective_price(rec);
        if !payers.contains(rec.payer_key()) || !rec.verify() {
            continue;
        }
        let trusted = [rec.owner.as_str(), rec.payer_key()];
        let mut holders: Vec<(String, u64)> = terms
            .preferred_hosts
            .iter()
            .map(|h| (h.clone(), paid_share(rec)))
            .collect();
        holders.extend(
            held_by
                .get(rec.site_id.as_str())
                .into_iter()
                .flatten()
                .filter(|(h, _)| !rec.prefers(h))
                .map(|(h, bytes)| (h.to_string(), *bytes)),
        );
        for (holder, bytes) in &holders {
            let mut seen = HashSet::new();
            let (mut passed, mut challenged) = (0u64, 0u64);
            for r in receipts_by.get(&(rec.site_id.as_str(), holder.as_str())).into_iter().flatten() {
                if trusted.contains(&r.challenger.as_str()) && seen.insert(r.sig.as_str()) && r.verify() {
                    challenged += 1;
                    if r.ok {
                        passed += 1;
                    }
                }
            }
            let forfeited = refused
                .get(&(rec.site_id.clone(), holder.clone()))
                .is_some_and(|(first, last)| *first < to && *last >= from);
            let amount = if forfeited { 0 } else { owed(price, *bytes, to - from, passed, challenged) };
            out.push((
                rec.payer_key().to_string(),
                Due {
                    site_id: rec.site_id.clone(),
                    holder: holder.clone(),
                    payee: payouts.get(holder).cloned(),
                    bytes: *bytes,
                    price,
                    amount,
                    passed,
                    challenged,
                    forfeited,
                    key: format!("c0mpute-hosting:{}:{}:{from}:{to}", rec.site_id, holder),
                },
            ));
        }
    }
    out.sort_by(|(pa, a), (pb, b)| {
        pa.cmp(pb).then_with(|| a.site_id.cmp(&b.site_id)).then_with(|| a.holder.cmp(&b.holder))
    });
    out
}

/// The transfers to make: dues with something owed and a payout address.
pub fn transfers(dues: &[Due], payer: &str) -> Vec<Transfer> {
    dues.iter()
        .filter(|d| d.amount > 0)
        .filter_map(|d| {
            let payee = d.payee.clone().filter(|p| p.valid())?;
            Some(Transfer {
                key: d.key.clone(),
                payer: payer.to_string(),
                payee,
                amount: d.amount,
                memo: format!(
                    "c0mpute hosting: site {} held by {} ({}/{} challenges passed)",
                    d.site_id, d.holder, d.passed, d.challenged
                ),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hosting::proof::Challenge;
    use crate::hosting::site::HostingTerms;
    use c0mpute_proto::Hash;

    const MIB: u64 = 1024 * 1024;

    #[test]
    fn windows_are_fixed_periods_whatever_time_the_round_runs() {
        const DAY: u64 = 24 * 60 * 60;
        let day0 = 20_000 * DAY;
        // No cursor: settlement starts with the period we are in; nothing is
        // finished yet.
        assert_eq!(window_start(None, day0 + 5, DAY), day0);
        assert!(windows(day0, day0 + 5, DAY, 10).is_empty());
        assert!(windows(day0, day0 + DAY - 1, DAY, 10).is_empty());
        // The same window comes out whether the round runs right at the
        // boundary or hours later: same bounds, same idempotency key.
        assert_eq!(windows(day0, day0 + DAY, DAY, 10), vec![(day0, day0 + DAY)]);
        assert_eq!(windows(day0, day0 + DAY + 7_000, DAY, 10), vec![(day0, day0 + DAY)]);
        // Catching up after downtime: whole periods, oldest first, capped.
        assert_eq!(
            windows(day0, day0 + 3 * DAY + 1, DAY, 10),
            vec![(day0, day0 + DAY), (day0 + DAY, day0 + 2 * DAY), (day0 + 2 * DAY, day0 + 3 * DAY)]
        );
        assert_eq!(windows(day0, day0 + 3 * DAY + 1, DAY, 2).len(), 2);
        // A cursor from the future (clock stepped back) starts over.
        assert_eq!(window_start(Some(day0 + 10 * DAY), day0 + 5, DAY), day0);
        // No overflow at the end of time, no division by a zero period.
        assert!(windows(u64::MAX - 5, u64::MAX, DAY, 3).is_empty());
        assert_eq!(windows(10, 12, 0, 5), vec![(10, 11), (11, 12)]);
    }

    #[test]
    fn an_unaligned_cursor_from_an_older_version_is_neither_repaid_nor_skipped() {
        const DAY: u64 = 24 * 60 * 60;
        let day0 = 20_000 * DAY;
        // 0.3.63 wrote "now" as the cursor: everything before it is paid.
        let old_cursor = day0 + 37_123;
        let start = window_start(Some(old_cursor), day0 + 40_000, DAY);
        assert_eq!(start, old_cursor, "nothing before the old cursor is settled again");
        assert!(windows(start, day0 + 40_000, DAY, 10).is_empty());
        // One short window up to the boundary, then whole days: contiguous.
        let w = windows(start, day0 + 2 * DAY + 60, DAY, 10);
        assert_eq!(w, vec![(old_cursor, day0 + DAY), (day0 + DAY, day0 + 2 * DAY)]);
        // Retried after a crash (the cursor did not move): identical bounds.
        assert_eq!(windows(start, day0 + 2 * DAY + 9_999, DAY, 10), w);
    }

    #[test]
    fn owed_follows_price_size_time_and_passes() {
        // $1/GiB-month, 1 GiB, a whole month, every challenge passed = $1.
        assert_eq!(owed(1_000_000, 1024 * MIB, MONTH_SECS, 10, 10), 1_000_000);
        // Half the size, half the time = a quarter.
        assert_eq!(owed(1_000_000, 512 * MIB, MONTH_SECS / 2, 4, 4), 250_000);
        // 3 of 4 passed = three quarters.
        assert_eq!(owed(1_000_000, 1024 * MIB, MONTH_SECS, 3, 4), 750_000);
        // Under half passed, or never challenged: nothing.
        assert_eq!(owed(1_000_000, 1024 * MIB, MONTH_SECS, 1, 3), 0);
        assert_eq!(owed(1_000_000, 1024 * MIB, MONTH_SECS, 0, 0), 0);
        // Exactly half passes.
        assert_eq!(owed(1_000_000, 1024 * MIB, MONTH_SECS, 2, 4), 500_000);
        // Small sites round down, never up.
        assert_eq!(owed(4_000, MIB, 3600, 1, 1), 0);
        // No overflow at the extremes.
        assert!(owed(u64::MAX, u64::MAX, u64::MAX, 1, 1) > 0);
    }

    fn pid() -> String {
        c0mpute_net::libp2p::identity::Keypair::generate_ed25519()
            .public()
            .to_peer_id()
            .to_base58()
    }

    #[test]
    fn dues_count_only_trusted_receipts_in_the_window() {
        let owner = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let owner_hex = crate::hosting::site::owner_hex(&owner).unwrap();
        let stranger = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let (a, b) = (pid(), pid());
        let rec = SiteRecord::sign_with_terms(
            &owner,
            "paid",
            &Hash::of(b"m"),
            1,
            256 * MIB,
            vec![],
            Some(HostingTerms {
                preferred_hosts: vec![a.clone(), b.clone()],
                price_per_gib_month: 8_000_000,
                payer: None,
            }),
        )
        .unwrap();
        let chunk = Hash::of(b"c").to_hex();
        let r = |kp: &c0mpute_net::libp2p::identity::Keypair, holder: &str, ok: bool, at: u64| {
            Receipt::sign(
                kp,
                Challenge {
                    site_id: &rec.site_id,
                    manifest: &rec.manifest,
                    holder,
                    chunk: &chunk,
                    ok,
                    rtt_ms: 1,
                    at,
                },
            )
            .unwrap()
        };
        let mut receipts = vec![
            r(&owner, &a, true, 100),
            r(&owner, &a, true, 200),
            r(&owner, &b, true, 100),
            r(&owner, &b, false, 200),
            r(&owner, &b, false, 300),
            // Outside the window, or not trusted: ignored.
            r(&owner, &a, false, 5_000_000),
            r(&stranger, &a, false, 150),
            r(&stranger, &b, true, 150),
        ];
        receipts.push(receipts[0].clone()); // a duplicate counts once
        let mut payouts = HashMap::new();
        payouts.insert(
            a.clone(),
            Payee {
                wallet: "0xaaaaaaaaaaaaaaaa".into(),
                coin: "USDC_POL".into(),
            },
        );
        let ds = dues(&[rec.clone()], &receipts, &payouts, &HashMap::new(), &HashMap::new(), &owner_hex, 0, MONTH_SECS);
        assert_eq!(ds.len(), 2);
        let da = ds.iter().find(|d| d.holder == a).unwrap();
        let db = ds.iter().find(|d| d.holder == b).unwrap();
        assert_eq!((da.passed, da.challenged), (2, 2));
        assert_eq!(da.amount, 2_000_000, "a quarter GiB, a month, $8/GiB-month, all passed");
        assert_eq!((db.passed, db.challenged), (1, 3));
        assert_eq!(db.amount, 0, "under half passed");
        // Only `a` is owed and has a payout address.
        let ts = transfers(&ds, &owner_hex);
        assert_eq!(ts.len(), 1);
        assert_eq!(ts[0].amount, 2_000_000);
        assert_eq!(ts[0].key, da.key);
        // Somebody else's sites are not ours to pay.
        assert!(dues(&[rec], &receipts, &payouts, &HashMap::new(), &HashMap::new(), &"c".repeat(64), 0, MONTH_SECS).is_empty());
    }

    #[test]
    fn any_holder_of_a_paid_site_is_paid_for_what_it_holds() {
        let owner = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let owner_hex = crate::hosting::site::owner_hex(&owner).unwrap();
        let (pref, spare, idle) = (pid(), pid(), pid());
        let rec = SiteRecord::sign_with_terms(
            &owner,
            "spread",
            &Hash::of(b"m"),
            1,
            4096 * MIB,
            vec![],
            Some(HostingTerms {
                preferred_hosts: vec![pref.clone()],
                price_per_gib_month: 1_000_000,
                payer: None,
            }),
        )
        .unwrap();
        let chunk = Hash::of(b"c").to_hex();
        let r = |holder: &str| {
            Receipt::sign(
                &owner,
                Challenge {
                    site_id: &rec.site_id,
                    manifest: &rec.manifest,
                    holder,
                    chunk: &chunk,
                    ok: true,
                    rtt_ms: 1,
                    at: 10,
                },
            )
            .unwrap()
        };
        let receipts = vec![r(&pref), r(&spare), r(&idle)];
        let mut held = HashMap::new();
        // `spare` holds a quarter GiB of groups; `idle` holds nothing now.
        held.insert((rec.site_id.clone(), spare.clone()), 256 * MIB);
        held.insert((rec.site_id.clone(), idle.clone()), 0);
        // A preferred host listed in `held` is still paid its agreed share.
        held.insert((rec.site_id.clone(), pref.clone()), MIB);
        // Another site's holding is not this site's.
        held.insert(("other".into(), spare.clone()), 1024 * MIB);
        let ds = dues(&[rec.clone()], &receipts, &HashMap::new(), &held, &HashMap::new(), &owner_hex, 0, MONTH_SECS);
        assert_eq!(ds.len(), 2, "the preferred host and the spare holder");
        let dp = ds.iter().find(|d| d.holder == pref).unwrap();
        let dsp = ds.iter().find(|d| d.holder == spare).unwrap();
        assert_eq!(dp.amount, 4_000_000, "whole 4 GiB site at $1/GiB-month");
        assert_eq!(dsp.amount, 250_000, "a quarter GiB at $1/GiB-month");
        assert_ne!(dp.key, dsp.key);
    }

    /// A public gateway prices thousands of sites in one call. When every
    /// site and holder rescanned every receipt this never finished, and the
    /// disk ledger recorded nothing from 2026-12-22.
    #[test]
    fn thousands_of_sites_are_priced_in_one_pass() {
        const SITES: usize = 3_000;
        const HOLDERS: usize = 4;
        let owners: Vec<_> = (0..3).map(|_| c0mpute_net::libp2p::identity::Keypair::generate_ed25519()).collect();
        let hexes: Vec<String> = owners.iter().map(|o| crate::hosting::site::owner_hex(o).unwrap()).collect();
        let holders: Vec<String> = (0..HOLDERS).map(|_| pid()).collect();
        let chunk = Hash::of(b"c").to_hex();
        let (mut records, mut receipts, mut held) = (Vec::new(), Vec::new(), HashMap::new());
        for i in 0..SITES {
            let owner = &owners[i % owners.len()];
            let rec =
                SiteRecord::sign_with_terms(owner, &format!("s{i}"), &Hash::of(b"m"), 1, 1024 * MIB, vec![], None).unwrap();
            for h in &holders {
                held.insert((rec.site_id.clone(), h.clone()), 1024 * MIB);
                // Sixteen kept per holder, one of them in the window, which
                // is what is signature-checked.
                let one = Receipt::sign(
                    owner,
                    Challenge { site_id: &rec.site_id, manifest: &rec.manifest, holder: h, chunk: &chunk, ok: true, rtt_ms: 1, at: 10 },
                )
                .unwrap();
                receipts.extend((0..15).map(|k| Receipt { at: MONTH_SECS + k, ..one.clone() }));
                receipts.push(one);
            }
            records.push(rec);
        }
        let payers: HashSet<String> = hexes[..2].iter().cloned().collect();
        let t = std::time::Instant::now();
        let all = dues_of(&records, &receipts, &HashMap::new(), &held, &HashMap::new(), &payers, 0, MONTH_SECS);
        assert!(t.elapsed() < std::time::Duration::from_secs(60), "took {:?}", t.elapsed());
        assert_eq!(all.len(), SITES / 3 * 2 * HOLDERS, "two of the three payers were asked for");
        assert!(all.iter().all(|(p, d)| payers.contains(p) && d.amount == 4_000 && d.challenged == 1));
        // The same dues, in the same order, as asking payer by payer.
        let mut sorted: Vec<&String> = payers.iter().collect();
        sorted.sort();
        let one_by_one: Vec<Due> = sorted
            .into_iter()
            .flat_map(|p| dues(&records, &receipts, &HashMap::new(), &held, &HashMap::new(), p, 0, MONTH_SECS))
            .collect();
        assert_eq!(all.into_iter().map(|(_, d)| d).collect::<Vec<_>>(), one_by_one);
    }

    #[test]
    fn free_and_underpriced_sites_settle_at_the_floor() {
        let owner = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let owner_hex = crate::hosting::site::owner_hex(&owner).unwrap();
        let holder = pid();
        let free = SiteRecord::sign_with_terms(&owner, "free", &Hash::of(b"m"), 1, 1024 * MIB, vec![], None).unwrap();
        assert!(free.terms().is_none());
        assert_eq!(effective_price(&free), FLOOR_PER_GIB_MONTH);
        let cheap = SiteRecord::sign_with_terms(
            &owner,
            "cheap",
            &Hash::of(b"m2"),
            1,
            1024 * MIB,
            vec![],
            Some(HostingTerms { preferred_hosts: vec![holder.clone()], price_per_gib_month: 1, payer: None }),
        )
        .unwrap();
        assert_eq!(effective_price(&cheap), FLOOR_PER_GIB_MONTH);
        let chunk = Hash::of(b"c").to_hex();
        let r = |rec: &SiteRecord| {
            Receipt::sign(
                &owner,
                Challenge { site_id: &rec.site_id, manifest: &rec.manifest, holder: &holder, chunk: &chunk, ok: true, rtt_ms: 1, at: 10 },
            )
            .unwrap()
        };
        let receipts = vec![r(&free), r(&cheap)];
        let mut held = HashMap::new();
        held.insert((free.site_id.clone(), holder.clone()), 1024 * MIB);
        held.insert((cheap.site_id.clone(), holder.clone()), 1024 * MIB);
        let ds = dues(&[free.clone(), cheap.clone()], &receipts, &HashMap::new(), &held, &HashMap::new(), &owner_hex, 0, MONTH_SECS);
        assert_eq!(ds.len(), 2, "{ds:?}");
        for d in &ds {
            assert_eq!(d.amount, 4_000, "1 GiB for a month at the $0.004 floor: {d:?}");
            assert_eq!(d.price, FLOOR_PER_GIB_MONTH);
        }
    }

    #[test]
    fn a_holder_that_refuses_a_site_forfeits_the_window_it_refused_in() {
        let owner = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let owner_hex = crate::hosting::site::owner_hex(&owner).unwrap();
        let (refuser, steady) = (pid(), pid());
        let rec = SiteRecord::sign_with_terms(
            &owner,
            "labelled",
            &Hash::of(b"m"),
            1,
            1024 * MIB,
            vec![],
            Some(HostingTerms {
                preferred_hosts: vec![refuser.clone(), steady.clone()],
                price_per_gib_month: 1_000_000,
                payer: None,
            }),
        )
        .unwrap();
        let chunk = Hash::of(b"c").to_hex();
        let r = |holder: &str, at: u64| {
            Receipt::sign(
                &owner,
                Challenge {
                    site_id: &rec.site_id,
                    manifest: &rec.manifest,
                    holder,
                    chunk: &chunk,
                    ok: true,
                    rtt_ms: 1,
                    at,
                },
            )
            .unwrap()
        };
        const DAY: u64 = 24 * 60 * 60;
        // Both pass every challenge on day 0 and day 1; the refuser refuses
        // the site at noon on day 1, after it had passed that morning.
        let receipts = vec![r(&refuser, 100), r(&steady, 100), r(&refuser, DAY + 100), r(&steady, DAY + 100)];
        let mut refused = HashMap::new();
        refused.insert((rec.site_id.clone(), refuser.clone()), (DAY + DAY / 2, DAY + DAY / 2 + 600));
        let pay = |from: u64, to: u64, refused: &HashMap<(String, String), (u64, u64)>| {
            dues(&[rec.clone()], &receipts, &HashMap::new(), &HashMap::new(), refused, &owner_hex, from, to)
        };
        let day_pay = owed(1_000_000, 1024 * MIB, DAY, 1, 1);
        assert!(day_pay > 0);

        // Day 1: the refuser's morning passes are not paid; the other holder's are.
        let d1 = pay(DAY, 2 * DAY, &refused);
        let dr = d1.iter().find(|d| d.holder == refuser).unwrap();
        let ds = d1.iter().find(|d| d.holder == steady).unwrap();
        assert!(dr.forfeited && dr.amount == 0, "{dr:?}");
        assert_eq!((dr.passed, dr.challenged), (1, 1), "the passes are still reported");
        assert!(!ds.forfeited && ds.amount == day_pay);
        assert!(transfers(&d1, &owner_hex).is_empty(), "no payout addresses, and nothing to the refuser");

        // Day 0, before the refusal: paid in full (settled windows are not
        // clawed back, and one settled late is not either).
        let d0 = pay(0, DAY, &refused);
        assert!(d0.iter().all(|d| !d.forfeited && d.amount == day_pay), "{d0:?}");

        // A refusal still standing reaches into the next window too; one
        // heard only after the window ends does not reach back.
        refused.insert((rec.site_id.clone(), refuser.clone()), (DAY + DAY / 2, 3 * DAY));
        assert!(pay(2 * DAY, 3 * DAY, &refused).iter().any(|d| d.holder == refuser && d.forfeited));
        refused.insert((rec.site_id.clone(), refuser.clone()), (2 * DAY, 2 * DAY + 5));
        assert!(pay(DAY, 2 * DAY, &refused).iter().all(|d| !d.forfeited));
        // Another site's refusal is not this site's.
        let mut other = HashMap::new();
        other.insert(("someothersite".to_string(), refuser.clone()), (DAY, 2 * DAY));
        assert!(pay(DAY, 2 * DAY, &other).iter().all(|d| !d.forfeited));
    }
}
