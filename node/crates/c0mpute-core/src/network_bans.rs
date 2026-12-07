//! The network operator's kick and ban list, enforced on this node.
//!
//! c0mpute.com's network operators (`c0mpute op kick|ban`, `/kick` and
//! `/ban` in the TUI, the API and the MCP tools) publish the list at
//! `GET /api/v1/network/bans/active`. Every node polls it over HTTPS every
//! [`POLL`] and:
//!
//! - closes connections to listed peers and refuses new ones (the swarm's
//!   connection gate, [`c0mpute_net::Libp2pNetwork::set_bans`]) and drops
//!   their gossip;
//! - ignores their bids, so a banned node wins no jobs ([`is_banned`], checked
//!   by the buyer);
//! - when it finds ITSELF banned, says so in the reconnect loop's log line.
//!
//! A kick is a ban that lapses after a short cooldown (60 s by default): the
//! kicked node is dropped, backs off, and comes back by itself, re-registering
//! as it reconnects. `C0MPUTE_NETWORK_BANS=0` turns enforcement off on this
//! node; `C0MPUTE_URL` points it at another site.

use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use c0mpute_net::Libp2pNetwork;
use c0mpute_net::reconnect::ban_matches;
use serde::Deserialize;
use tracing::{debug, info, warn};

/// How often the list is fetched.
pub const POLL: Duration = Duration::from_secs(30);
const PATH: &str = "/api/v1/network/bans/active";

/// One entry of the published list.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Entry {
    /// The 8-character board id (last 8 of the peer id).
    pub node: String,
    /// The full peer id, when the operator gave one.
    #[serde(default)]
    pub peer_id: Option<String>,
    /// "ban" or "kick".
    #[serde(default = "ban")]
    pub kind: String,
    /// Unix seconds it lapses; none for a ban until lifted.
    #[serde(default)]
    pub expires_s: Option<u64>,
    #[serde(default)]
    pub reason: Option<String>,
}
fn ban() -> String {
    "ban".into()
}

#[derive(Debug, Deserialize)]
struct Payload {
    #[serde(default)]
    entries: Vec<Entry>,
}

impl Entry {
    /// What the swarm matches: the full peer id when known, else the board id.
    pub fn pattern(&self) -> String {
        self.peer_id.clone().filter(|p| p.len() > 8).unwrap_or_else(|| self.node.clone())
    }
    pub fn live_at(&self, now: u64) -> bool {
        self.expires_s.is_none_or(|e| e > now)
    }
    pub fn matches(&self, peer: &str) -> bool {
        ban_matches(&self.pattern(), peer) || ban_matches(&self.node, peer)
    }
}

static LIST: OnceLock<RwLock<Vec<Entry>>> = OnceLock::new();
fn list() -> &'static RwLock<Vec<Entry>> {
    LIST.get_or_init(|| RwLock::new(Vec::new()))
}

fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Is `peer` (base58 peer id) banned or kicked right now?
pub fn is_banned(peer: &str) -> bool {
    let now = unix_now();
    list().read().map(|l| l.iter().any(|e| e.live_at(now) && e.matches(peer))).unwrap_or(false)
}

/// The live patterns at `now`, deduplicated and sorted (what the swarm gets).
pub fn live_patterns(entries: &[Entry], now: u64) -> Vec<String> {
    let mut v: Vec<String> = entries.iter().filter(|e| e.live_at(now)).map(Entry::pattern).collect();
    v.sort();
    v.dedup();
    v
}

/// Why `me` is banned, if it is (kicks are not reported: they lapse).
pub fn own_ban(entries: &[Entry], me: &str, now: u64) -> Option<String> {
    entries
        .iter()
        .find(|e| e.kind == "ban" && e.live_at(now) && e.matches(me))
        .map(|e| e.reason.clone().filter(|r| !r.trim().is_empty()).unwrap_or_else(|| "no reason given".into()))
}

fn site() -> String {
    std::env::var("C0MPUTE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "https://c0mpute.com".into())
        .trim_end_matches('/')
        .to_string()
}

async fn fetch(client: &reqwest::Client, url: &str) -> anyhow::Result<Vec<Entry>> {
    let r = client.get(url).timeout(Duration::from_secs(10)).send().await?.error_for_status()?;
    let p: Payload = r.json().await?;
    Ok(p.entries.into_iter().take(10_000).collect())
}

/// Poll the list and enforce it on `net` until the process exits. A failed
/// fetch keeps the last list (expiries still apply), so a c0mpute.com outage
/// neither lifts bans nor bans anyone.
pub fn start(net: Arc<Libp2pNetwork>) {
    if std::env::var("C0MPUTE_NETWORK_BANS").is_ok_and(|v| v == "0" || v.eq_ignore_ascii_case("off")) {
        info!("network operator bans: enforcement off (C0MPUTE_NETWORK_BANS=0)");
        return;
    }
    tokio::spawn(async move {
        let url = format!("{}{PATH}", site());
        let client = match reqwest::Client::builder().user_agent(concat!("c0mpute-node/", env!("CARGO_PKG_VERSION"))).build() {
            Ok(c) => c,
            Err(e) => {
                warn!(err = %e, "network operator bans: no HTTP client");
                return;
            }
        };
        let me = net.peer_id().to_base58();
        let mut applied: Vec<String> = Vec::new();
        let mut was_banned: Option<String> = None;
        let mut ticker = tokio::time::interval(POLL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match fetch(&client, &url).await {
                Ok(entries) => {
                    if let Ok(mut l) = list().write() {
                        *l = entries;
                    }
                }
                Err(e) => debug!(err = %e, "network operator bans: list not fetched; keeping the last one"),
            }
            let entries = list().read().map(|l| l.clone()).unwrap_or_default();
            let now = unix_now();
            let patterns = live_patterns(&entries, now);
            if patterns != applied {
                let dropped = net.set_bans(patterns.clone()).await;
                info!(entries = patterns.len(), dropped, "network operator bans: list applied");
                applied = patterns;
            }
            let mine = own_ban(&entries, &me, now);
            if mine != was_banned {
                match &mine {
                    Some(r) => warn!("banned by network operator: {r}"),
                    None if was_banned.is_some() => info!("network operator ban on this node lifted"),
                    None => {}
                }
                net.set_ban_note(mine.clone());
                was_banned = mine;
            }
        }
    });
}

/// Re-register after the swarm reconnects to the seeds (a kick, a seed
/// restart, a blip): re-advertise capabilities at once (the ad is this
/// node's heartbeat on the board and in auctions). The DM key re-publish
/// watches the same signal in [`crate::dm`].
pub fn reregister_on_reconnect(net: Arc<Libp2pNetwork>) {
    let mut rx = net.reconnects();
    tokio::spawn(async move {
        while rx.changed().await.is_ok() {
            // Give gossipsub a moment to rebuild the mesh before publishing.
            tokio::time::sleep(Duration::from_secs(3)).await;
            info!("reconnected: re-advertising capabilities");
            crate::capabilities::readvertise_now();
        }
    });
}

/// Test hook: replace the in-memory list.
#[cfg(test)]
pub(crate) fn set_for_test(entries: Vec<Entry>) {
    if let Ok(mut l) = list().write() {
        *l = entries;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PEER: &str = "12D3KooWAbCdEfGhJkLmNoPqRsTuVwXyZ123456789abcdCeu2zLno";

    fn e(node: &str, kind: &str, exp: Option<u64>) -> Entry {
        Entry { node: node.into(), peer_id: None, kind: kind.into(), expires_s: exp, reason: Some("spam".into()) }
    }

    #[test]
    fn parses_the_published_list() {
        let p: Payload = serde_json::from_str(
            r#"{"entries":[{"node":"Ceu2zLno","peer_id":null,"kind":"kick","expires_s":1900000000},{"node":"AmaKBdpB"}],"generated_at":"x"}"#,
        )
        .unwrap();
        assert_eq!(p.entries.len(), 2);
        assert_eq!(p.entries[0].kind, "kick");
        assert_eq!(p.entries[1].kind, "ban");
        assert_eq!(p.entries[1].expires_s, None);
    }

    #[test]
    fn expired_entries_are_not_enforced() {
        let list = vec![e("Ceu2zLno", "kick", Some(100)), e("AmaKBdpB", "ban", None)];
        assert_eq!(live_patterns(&list, 50), vec!["AmaKBdpB".to_string(), "Ceu2zLno".to_string()]);
        assert_eq!(live_patterns(&list, 100), vec!["AmaKBdpB".to_string()]);
    }

    #[test]
    fn full_peer_ids_are_matched_exactly() {
        let mut x = e("Ceu2zLno", "ban", None);
        x.peer_id = Some(PEER.into());
        assert_eq!(x.pattern(), PEER);
        assert!(x.matches(PEER));
        assert!(!x.matches("12D3KooWsomethingelseCeu2zLnX"));
    }

    #[test]
    fn a_node_learns_it_is_banned_but_not_kicked() {
        let list = vec![e("Ceu2zLno", "kick", Some(200))];
        assert_eq!(own_ban(&list, PEER, 100), None);
        let list = vec![e("Ceu2zLno", "ban", Some(200))];
        assert_eq!(own_ban(&list, PEER, 100).as_deref(), Some("spam"));
        assert_eq!(own_ban(&list, PEER, 300), None);
    }

    #[test]
    fn is_banned_reads_the_live_list() {
        set_for_test(vec![e("Ceu2zLno", "ban", None)]);
        assert!(is_banned(PEER));
        assert!(!is_banned("12D3KooWnotbannedAAAAAAAA"));
        set_for_test(vec![]);
        assert!(!is_banned(PEER));
    }
}
