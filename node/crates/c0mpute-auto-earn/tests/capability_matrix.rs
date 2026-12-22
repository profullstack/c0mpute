//! The capability matrix in docs/auto-earn-providers.md is generated from the
//! adapters. This test keeps the published table and the code in step, and
//! holds the line that nothing is claimed live without canary evidence.

use c0mpute_auto_earn::adapter::{MarketSide, OpStatus, Operation};
use c0mpute_auto_earn::daemon::adapters;
use c0mpute_auto_earn::ops::capability_markdown;
use c0mpute_auto_earn::venue::{Venue, facts};

const START: &str = "<!-- capability-matrix:start -->";
const END: &str = "<!-- capability-matrix:end -->";

fn generated() -> String {
    let matrices: Vec<_> = adapters().iter().map(|a| a.capabilities(false)).collect();
    capability_markdown(&matrices)
}

#[test]
fn all_seven_adapters_publish_a_complete_matrix_and_none_is_live() {
    let list = adapters();
    let venues: Vec<Venue> = list.iter().map(|a| a.venue()).collect();
    assert_eq!(venues, Venue::EXTERNAL.to_vec());
    for a in &list {
        let v = a.venue();
        let m = a.capabilities(false);
        assert_eq!(m.venue, v);
        assert_eq!(
            m.entries.len(),
            26,
            "{v}: every operation on both sides has a status"
        );
        assert!(
            !m.verified && !m.any_live(),
            "{v}: nothing is live without canary evidence"
        );
        assert!(
            !m.pinned.is_empty(),
            "{v}: the adapter names the provider version it was written against"
        );
        for e in &m.entries {
            assert!(
                !e.reason.trim().is_empty(),
                "{v} {:?} {:?}: a status needs a reason",
                e.side,
                e.operation
            );
            if e.status == OpStatus::Blocked {
                assert_ne!(
                    e.reason,
                    "not implemented",
                    "{v} {:?} {}: a blocked operation says what is missing, not that nobody wrote it",
                    e.side,
                    e.operation.as_str()
                );
            }
        }
        // Probe and capabilities are the minimum every adapter answers.
        for op in [Operation::Probe, Operation::Capabilities] {
            let c = m.status(MarketSide::Supply, op).unwrap();
            assert_ne!(
                c.status,
                OpStatus::Blocked,
                "{v}: {} must work",
                op.as_str()
            );
        }
        assert!(facts(v).is_some());
    }
    // The markets whose terms or product rule a side out stay ruled out even
    // if someone records canary evidence.
    for a in &list {
        let v = a.venue();
        let q = a.capabilities(true);
        let demand_live = q
            .entries
            .iter()
            .any(|e| e.side == MarketSide::Demand && e.status == OpStatus::Live);
        let supply_live = q
            .entries
            .iter()
            .any(|e| e.side == MarketSide::Supply && e.status == OpStatus::Live);
        match v {
            Venue::Vast | Venue::Golem | Venue::Storj | Venue::Salad | Venue::Render => {
                assert!(!demand_live, "{v}: buying is blocked by terms or product")
            }
            _ => {}
        }
        if matches!(v, Venue::Render | Venue::Salad) {
            assert!(
                !supply_live,
                "{v}: no documented unattended control, so nothing ever writes"
            );
        }
    }
}

#[test]
fn the_published_matrix_matches_the_adapters() {
    let table = generated();
    if std::env::var("AE_PRINT_MATRIX").is_ok() {
        println!("{START}\n{table}{END}");
    }
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../docs/auto-earn-providers.md"
    );
    let Ok(doc) = std::fs::read_to_string(path) else {
        // The crate is being built outside the repository (an isolated check).
        return;
    };
    let start = doc
        .find(START)
        .expect("docs/auto-earn-providers.md has the matrix start marker")
        + START.len();
    let end = doc
        .find(END)
        .expect("docs/auto-earn-providers.md has the matrix end marker");
    let published = doc[start..end].trim();
    assert_eq!(
        published,
        table.trim(),
        "docs/auto-earn-providers.md is out of date: regenerate with AE_PRINT_MATRIX=1 cargo test -p c0mpute-auto-earn --test capability_matrix -- --nocapture"
    );
}
