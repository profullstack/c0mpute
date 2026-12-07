//! Which copies a node lets go of when its disk is under the free-space floor
//! (see `Hosting::relieve_disk_pressure`). Pure, so the rule is tested on its
//! own.

/// One thing held here: a whole site, or one group of a striped site.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Held {
    pub site: String,
    /// `None`: the whole site. `Some(g)`: group `g` of a striped site.
    pub group: Option<u32>,
    pub bytes: u64,
    /// Other nodes known to hold it too.
    pub others: usize,
}

/// The copies to let go of to get `need` bytes back.
///
/// Only copies some other node also holds: the last copy of anything is never
/// given up, even if that leaves the disk short. Among the rest, the ones with
/// the most other holders go first (the network loses the least), then the
/// largest (fewest things are disturbed). It stops as soon as enough is freed.
pub fn plan(need: u64, held: &[Held]) -> Vec<Held> {
    plan_keeping(need, held, 1)
}

/// [`plan`], letting go only of copies at least `min_others` other nodes
/// hold. A node over its hosting budget (not short of disk) asks for two:
/// the site is then one copy short of three, never down to one
/// (`Hosting::shed_over_budget`).
pub fn plan_keeping(need: u64, held: &[Held], min_others: usize) -> Vec<Held> {
    let mut spare: Vec<&Held> = held.iter().filter(|h| h.others >= min_others.max(1) && h.bytes > 0).collect();
    spare.sort_by(|a, b| b.others.cmp(&a.others).then(b.bytes.cmp(&a.bytes)).then(a.site.cmp(&b.site)).then(a.group.cmp(&b.group)));
    let mut out = Vec::new();
    let mut freed = 0u64;
    for h in spare {
        if freed >= need {
            break;
        }
        freed = freed.saturating_add(h.bytes);
        out.push(h.clone());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const G: u64 = 1 << 30;
    fn site(id: &str, gib: u64, others: usize) -> Held {
        Held { site: id.into(), group: None, bytes: gib * G, others }
    }
    fn group(id: &str, g: u32, gib: u64, others: usize) -> Held {
        Held { site: id.into(), group: Some(g), bytes: gib * G, others }
    }
    fn ids(v: &[Held]) -> Vec<String> {
        v.iter().map(|h| match h.group { Some(g) => format!("{}#{g}", h.site), None => h.site.clone() }).collect()
    }

    #[test]
    fn the_last_copy_of_anything_is_never_given_up() {
        let held = vec![site("only-here", 50, 0), group("striped", 3, 40, 0)];
        assert!(plan(30 * G, &held).is_empty(), "nothing else holds these: keep them and stay short");
        // With one spare copy among them, only that one goes, however short it leaves the disk.
        let held = vec![site("only-here", 50, 0), site("spare", 2, 1)];
        assert_eq!(ids(&plan(30 * G, &held)), ["spare"]);
    }

    #[test]
    fn the_most_held_go_first_then_the_largest_and_it_stops_when_enough_is_freed() {
        let held = vec![site("a", 5, 1), site("b", 3, 3), site("c", 8, 3), group("s", 0, 4, 2), group("s", 1, 4, 2), site("d", 100, 1)];
        // 3 other holders first, largest of those first: c (8) then b (3) = 11 GiB.
        assert_eq!(ids(&plan(10 * G, &held)), ["c", "b"]);
        // More needed: then the 2-holder groups, then the 1-holder sites, largest first.
        assert_eq!(ids(&plan(20 * G, &held)), ["c", "b", "s#0", "s#1", "d"]);
        // A small shortfall takes one copy, not all of them.
        assert_eq!(ids(&plan(G, &held)), ["c"]);
        assert!(plan(0, &held).is_empty());
    }

    #[test]
    fn a_node_over_its_budget_only_lets_go_of_what_two_others_hold() {
        let held = vec![site("one-other", 50, 1), site("two-others", 4, 2), group("s", 0, 6, 3), group("s", 1, 6, 1)];
        assert_eq!(ids(&plan_keeping(100 * G, &held, 2)), ["s#0", "two-others"]);
        // Disk pressure (one other is enough) would take them all.
        assert_eq!(plan(100 * G, &held).len(), 4);
        // Zero is read as one: the last copy never goes.
        assert!(plan_keeping(G, &[site("last", 5, 0)], 0).is_empty());
    }

    #[test]
    fn empty_sites_and_ties_are_stable() {
        let held = vec![site("zero", 0, 5), site("y", 2, 2), site("x", 2, 2)];
        assert_eq!(ids(&plan(3 * G, &held)), ["x", "y"], "same holders and size: by site id, and nothing empty");
    }
}
