//! Durable state on the node: one directory, JSON files replaced atomically
//! (write a sibling temp file, flush it to disk, rename it over the target),
//! and the file-backed budget ledger used when this node is the only spender
//! on its funding account (`[auto_earn.budget] authority = "local"`).
//!
//! The ledger file is re-read and re-written under a lock file on every
//! operation, so the daemon and an operator command (`c0mpute markets budget
//! set`) never overwrite each other, and a second daemon on the same node is
//! fenced out by the ledger's own lease.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::budget::{
    BudgetAuthority, BudgetLedger, BudgetPolicy, BudgetStatus, Fence, Hold, LedgerError,
    PolicyAuthor, Refusal, ReleaseEvidence, ReserveRequest,
};
use crate::money::Micros;
use crate::tz::Zone;

pub const STATE_FILE: &str = "state.json";
pub const BUDGET_FILE: &str = "budget.json";
pub const QUALIFICATIONS_FILE: &str = "qualifications.json";

#[derive(Clone, Debug)]
pub struct StateDir {
    root: PathBuf,
}

impl StateDir {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }

    /// Replace `name` with `value` in one step. A crash leaves either the old
    /// file or the new one, never a truncated one.
    pub fn write_json<T: Serialize>(&self, name: &str, value: &T) -> std::io::Result<()> {
        fs::create_dir_all(&self.root)?;
        let bytes = serde_json::to_vec(value).map_err(std::io::Error::other)?;
        let target = self.path(name);
        let tmp = self
            .root
            .join(format!(".{name}.tmp-{}", std::process::id()));
        let written = (|| {
            let mut f = fs::File::create(&tmp)?;
            f.write_all(&bytes)?;
            f.sync_all()?;
            fs::rename(&tmp, &target)
        })();
        if written.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        written
    }

    /// `Ok(None)` when the file does not exist; an unreadable file is an error.
    pub fn read_json<T: DeserializeOwned>(&self, name: &str) -> std::io::Result<Option<T>> {
        let path = self.path(name);
        let text = match fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        serde_json::from_str(&text).map(Some).map_err(|e| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("{}: {e}", path.display()),
            )
        })
    }
}

/// How long a lock file may sit before it is taken for a crashed holder.
const STALE_LOCK_SECS: u64 = 30;

struct LockFile {
    path: PathBuf,
}

impl LockFile {
    fn acquire(path: PathBuf) -> Option<LockFile> {
        for _ in 0..100 {
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(mut f) => {
                    let _ = writeln!(f, "{}", std::process::id());
                    return Some(LockFile { path });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let stale = fs::metadata(&path)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .map(|age| age.as_secs() > STALE_LOCK_SECS)
                        .unwrap_or(false);
                    if stale {
                        let _ = fs::remove_file(&path);
                    } else {
                        std::thread::sleep(std::time::Duration::from_millis(20));
                    }
                }
                Err(_) => return None,
            }
        }
        None
    }
}

impl Drop for LockFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// The local budget authority: a [`BudgetLedger`] kept in `budget.json`.
#[derive(Clone, Debug)]
pub struct FileLedger {
    dir: StateDir,
}

impl FileLedger {
    pub fn open(dir: StateDir) -> Self {
        Self { dir }
    }

    /// The ledger as stored, and whether it may be written back. A file that
    /// cannot be read comes back as a disabled ledger and is left untouched.
    fn load(&self) -> (BudgetLedger, bool) {
        let path = self.dir.path(BUDGET_FILE);
        match fs::read_to_string(&path) {
            Ok(text) => match BudgetLedger::restore(&text, &|name| Zone::load(name)) {
                Ok(l) => (l, true),
                Err(e) => (BudgetLedger::disabled(&e.to_string()), false),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (
                BudgetLedger::disabled("no budget policy has been set"),
                true,
            ),
            Err(e) => (
                BudgetLedger::disabled(&format!("budget ledger unreadable: {e}")),
                false,
            ),
        }
    }

    pub fn read(&self) -> BudgetLedger {
        self.load().0
    }

    /// Load, change, store, all under the lock. `None` when the lock or the
    /// write failed: the caller treats that as "no authority".
    fn with<T>(&self, f: impl FnOnce(&mut BudgetLedger) -> T) -> Option<T> {
        if fs::create_dir_all(self.dir.root()).is_err() {
            return None;
        }
        let _lock = LockFile::acquire(self.dir.path("budget.lock"))?;
        let (mut ledger, writable) = self.load();
        let out = f(&mut ledger);
        if writable {
            let json: serde_json::Value = serde_json::from_str(&ledger.to_json()).ok()?;
            self.dir.write_json(BUDGET_FILE, &json).ok()?;
        }
        Some(out)
    }

    /// Make the stored policy match the operator's config. The config file is
    /// the operator's authority on a local ledger: whoever can edit it can
    /// set the limits. Spend history is never touched.
    pub fn sync_policy(
        &self,
        policy: Result<BudgetPolicy, String>,
        now: i64,
    ) -> Result<(), String> {
        self.with(|l| match policy {
            Ok(p) => {
                let same = l.policy().map(|cur| {
                    let mut a = cur.clone();
                    a.version = p.version;
                    a == p
                });
                if same == Some(true) {
                    return Ok(());
                }
                let zone = Zone::load(&p.timezone).map_err(|e| e.to_string());
                match zone {
                    Ok(z) => l
                        .set_policy(p, z, PolicyAuthor::Operator, now)
                        .map(|_| ())
                        .map_err(|e| e.to_string()),
                    Err(e) => {
                        l.disable(&e, now);
                        Err(e)
                    }
                }
            }
            Err(e) => {
                l.disable(&e, now);
                Err(e)
            }
        })
        .unwrap_or_else(|| Err("the budget ledger is locked or cannot be written".to_string()))
    }
}

fn unavailable() -> Refusal {
    Refusal::NoPolicy {
        reason: "the budget ledger is locked or cannot be written".to_string(),
    }
}

impl BudgetAuthority for FileLedger {
    fn acquire(&mut self, holder: &str, now: i64, lease_secs: i64) -> Result<Fence, Refusal> {
        self.with(|l| l.acquire(holder, now, lease_secs))
            .unwrap_or_else(|| Err(unavailable()))
    }
    fn reserve(&mut self, req: &ReserveRequest, fence: &Fence, now: i64) -> Result<Hold, Refusal> {
        self.with(|l| l.reserve(req, fence, now))
            .unwrap_or_else(|| Err(unavailable()))
    }
    fn mark_uncertain(&mut self, op_id: &str, now: i64) -> Result<(), LedgerError> {
        self.with(|l| l.mark_uncertain(op_id, now))
            .unwrap_or_else(|| Err(LedgerError::Refused(unavailable())))
    }
    fn mark_confirmed(&mut self, op_id: &str, now: i64) -> Result<(), LedgerError> {
        self.with(|l| l.mark_confirmed(op_id, now))
            .unwrap_or_else(|| Err(LedgerError::Refused(unavailable())))
    }
    fn post(
        &mut self,
        op_id: &str,
        charge_id: &str,
        amount: Micros,
        finality: Option<ReleaseEvidence>,
        now: i64,
    ) -> Result<Micros, LedgerError> {
        self.with(|l| l.post(op_id, charge_id, amount, finality, now))
            .unwrap_or_else(|| Err(LedgerError::Refused(unavailable())))
    }
    fn post_unreserved(
        &mut self,
        charge_id: &str,
        amount: Micros,
        at_utc: i64,
        note: &str,
        now: i64,
    ) -> bool {
        self.with(|l| l.post_unreserved(charge_id, amount, at_utc, note, now))
            .unwrap_or(false)
    }
    fn release(
        &mut self,
        op_id: &str,
        evidence: ReleaseEvidence,
        fence: &Fence,
        now: i64,
    ) -> Result<Micros, LedgerError> {
        self.with(|l| l.release(op_id, evidence, fence, now))
            .unwrap_or_else(|| Err(LedgerError::Refused(unavailable())))
    }
    fn status(&self, now: i64) -> BudgetStatus {
        self.read().status(now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::budget::{ChargeKind, ChargeLine};
    use crate::tz::{Weekday, utc};

    fn temp(name: &str) -> StateDir {
        let root = std::env::temp_dir().join(format!(
            "c0mpute-auto-earn-test-{}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        StateDir::new(root)
    }

    fn policy(daily: Micros) -> BudgetPolicy {
        BudgetPolicy {
            version: 1,
            funding_account: "acct".to_string(),
            currency: "USD".to_string(),
            timezone: "UTC".to_string(),
            week_starts: Weekday::Monday,
            daily: Some(daily),
            weekly: None,
            monthly: None,
            max_locked_collateral: 0,
        }
    }

    fn req(op: &str, amount: Micros) -> ReserveRequest {
        ReserveRequest {
            op_id: op.to_string(),
            trade_id: op.to_string(),
            route: "akash->c0mpute".to_string(),
            node: "n1".to_string(),
            lines: vec![ChargeLine {
                at_utc: 0,
                amount,
                kind: ChargeKind::Prepaid,
            }],
            collateral: 0,
            available_cash: Some(1_000_000_000),
        }
    }

    #[test]
    fn json_files_are_replaced_whole_and_a_missing_one_is_none() {
        let dir = temp("json");
        assert_eq!(dir.read_json::<Vec<u32>>("a.json").unwrap(), None);
        dir.write_json("a.json", &vec![1u32, 2, 3]).unwrap();
        assert_eq!(
            dir.read_json::<Vec<u32>>("a.json").unwrap(),
            Some(vec![1, 2, 3])
        );
        dir.write_json("a.json", &vec![9u32]).unwrap();
        assert_eq!(dir.read_json::<Vec<u32>>("a.json").unwrap(), Some(vec![9]));
        fs::write(dir.path("bad.json"), "{").unwrap();
        assert!(dir.read_json::<Vec<u32>>("bad.json").is_err());
        let leftovers: Vec<_> = fs::read_dir(dir.root())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty());
        let _ = fs::remove_dir_all(dir.root());
    }

    #[test]
    fn the_file_ledger_survives_restarts_and_two_handles_share_one_budget() {
        let dir = temp("ledger");
        let now = utc(2026, 12, 23, 20, 0);
        let mut a = FileLedger::open(dir.clone());
        // No policy yet: nothing can be bought.
        let fence = a.acquire("n1#1", now, 600).unwrap();
        assert_eq!(
            a.reserve(&req("op-0", 1), &fence, now).unwrap_err().code(),
            "budget_no_policy"
        );
        a.sync_policy(Ok(policy(3_000_000)), now).unwrap();
        assert!(a.reserve(&req("op-1", 2_000_000), &fence, now).is_ok());
        // A second handle (an operator command, or the daemon after a restart) sees the same state.
        let mut b = FileLedger::open(dir.clone());
        assert_eq!(b.status(now).reserved_total, 2_000_000);
        let other = b.acquire("n2#1", now, 600).unwrap();
        assert_eq!(
            b.reserve(&req("op-2", 2_000_000), &other, now)
                .unwrap_err()
                .code(),
            "budget_daily_exhausted"
        );
        assert!(b.reserve(&req("op-2", 1_000_000), &other, now).is_ok());
        assert_eq!(a.status(now).remaining_authority, Some(0));
        // Syncing an unchanged policy does not bump the version; a changed one does.
        a.sync_policy(Ok(policy(3_000_000)), now).unwrap();
        assert_eq!(a.status(now).policy_version, 1);
        a.sync_policy(Ok(policy(5_000_000)), now).unwrap();
        assert_eq!(a.status(now).policy_version, 2);
        assert_eq!(
            a.status(now).remaining_authority,
            Some(2_000_000),
            "what was held is still held"
        );
        // A malformed config disables purchases and keeps the history.
        assert!(
            a.sync_policy(Err("budget.daily: not a USD amount".to_string()), now)
                .is_err()
        );
        assert!(!a.status(now).purchases_enabled);
        assert_eq!(a.status(now).reserved_total, 3_000_000);
        let _ = fs::remove_dir_all(dir.root());
    }

    #[test]
    fn a_corrupt_ledger_file_buys_nothing_and_is_not_overwritten() {
        let dir = temp("corrupt");
        fs::create_dir_all(dir.root()).unwrap();
        fs::write(dir.path(BUDGET_FILE), "not a ledger").unwrap();
        let mut l = FileLedger::open(dir.clone());
        let now = utc(2026, 12, 23, 20, 0);
        assert!(!l.status(now).purchases_enabled);
        let fence = l.acquire("n1#1", now, 600).unwrap();
        assert!(l.reserve(&req("op", 1), &fence, now).is_err());
        assert_eq!(
            fs::read_to_string(dir.path(BUDGET_FILE)).unwrap(),
            "not a ledger",
            "kept for the operator to inspect"
        );
        let _ = fs::remove_dir_all(dir.root());
    }
}
