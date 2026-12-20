//! Per-container restart pacing. A successful Docker start is not a health check.
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Notify;

const MAX_SECONDS: u64 = 300;

fn delay(failures: u32, peer: &str, app: &str) -> Duration {
    let (mut seconds, mut next) = (1, 1);
    for _ in 1..failures {
        if seconds >= MAX_SECONDS {
            break;
        }
        (seconds, next) = (next, (seconds + next).min(MAX_SECONDS));
    }
    // Keep the first two waits close to one second. Spread even capped
    // retries among holders, without a shared random generator.
    let mut h = DefaultHasher::new();
    (peer, app, failures).hash(&mut h);
    let ms = seconds * 1000;
    let jitter = h.finish() % (ms / 8);
    Duration::from_millis(if seconds == MAX_SECONDS {
        ms - jitter
    } else {
        ms + jitter
    })
}

#[derive(Clone, Debug, Default)]
pub(super) struct Backoff {
    failures: u32,
    deadline: Option<Instant>,
}

impl Backoff {
    pub fn failed(&mut self, peer: &str, app: &str, wake: &Arc<Notify>) -> Duration {
        self.failures = self.failures.saturating_add(1);
        let wait = delay(self.failures, peer, app);
        self.deadline = Some(Instant::now() + wait);
        // The normal supervision tick is five seconds. Wake it for just
        // due apps, and recheck ownership instead of starting from a timer.
        let wake = Arc::clone(wake);
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            wake.notify_one();
        });
        wait
    }

    pub fn waiting(&self) -> bool {
        self.deadline.is_some_and(|t| Instant::now() < t)
    }

    pub fn due(&self) -> bool {
        self.deadline.is_some() && !self.waiting()
    }

    pub fn started(&mut self) {
        self.deadline = None;
    }

    pub fn healthy(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fibonacci_staggers_hosts_and_caps_without_overflow() {
        for (i, secs) in [1, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233]
            .into_iter()
            .enumerate()
        {
            let ms = delay(i as u32 + 1, "node-a", "a").as_millis();
            assert!((secs * 1000..secs * 1125).contains(&ms));
        }
        assert_ne!(delay(9, "node-a", "a"), delay(9, "node-b", "a"));
        for n in [14, 40, u32::MAX] {
            assert!((262..=300).contains(&delay(n, "node-b", "a").as_secs()));
        }
    }

    #[tokio::test]
    async fn a_crash_loop_backs_off_until_a_healthy_probe() {
        let wake = Arc::new(Notify::new());
        let mut b = Backoff::default();
        for secs in [1, 1, 2, 3, 5] {
            assert_eq!(b.failed("node", "app", &wake).as_secs(), secs);
            assert!(b.waiting());
            b.started();
            assert!(!b.due());
        }
        b.healthy();
        assert_eq!(b.failed("node", "app", &wake).as_secs(), 1);
        b.deadline = Some(Instant::now());
        assert!(b.due());
    }
}
