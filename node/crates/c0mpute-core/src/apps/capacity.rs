//! Placement accounts for each primary and standby, including copies whose
//! containers have not started yet. Zero config values mean automatic sizing.

#[derive(Clone, Copy)]
pub(super) struct Capacity {
    pub total_mb: u64,
    pub available_mb: u64,
    pub max_apps: usize,
    pub max_memory_mb: u32,
}

impl Capacity {
    /// Bound new reservations by physical memory, current headroom and
    /// optional operator limits. Running containers are already reflected
    /// in the operating system's available memory.
    pub fn free_mb(&self, reservations: impl ExactSizeIterator<Item = u32>) -> u32 {
        if self.max_apps != 0 && reservations.len() >= self.max_apps {
            return 0;
        }
        let used = reservations.fold(0_u64, |sum, mb| sum.saturating_add(u64::from(mb)));
        let total = match self.max_memory_mb {
            0 => self.total_mb,
            limit => self.total_mb.min(u64::from(limit)),
        };
        total
            .saturating_sub(used)
            .min(self.available_mb)
            .min(u64::from(u32::MAX)) as u32
    }

    /// One reconciliation pass considers many apps from the same node
    /// announcement. Charge new copies immediately, before Docker starts.
    pub fn reserve(&mut self, reservations: impl ExactSizeIterator<Item = u32>, mb: u32) -> bool {
        if mb == 0 || mb > self.free_mb(reservations) {
            return false;
        }
        self.available_mb -= u64::from(mb);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host() -> Capacity {
        Capacity {
            total_mb: 62_055,
            available_mb: 49_520,
            max_apps: 0,
            max_memory_mb: 0,
        }
    }

    #[test]
    fn accepts_more_than_four_apps_and_two_gib() {
        let mut cap = host();
        let held = [512, 512, 384, 256, 512, 256, 512, 256];
        assert_eq!(cap.free_mb(held.into_iter()), 49_520);
        assert!(cap.reserve(held.into_iter(), 512));
        assert_eq!(cap.available_mb, 49_008);
    }

    #[test]
    fn reservations_cannot_exceed_physical_or_operator_limits() {
        let mut cap = Capacity {
            total_mb: 4096,
            ..host()
        };
        assert_eq!(cap.free_mb([3072].into_iter()), 1024);
        cap.max_memory_mb = 3328;
        assert_eq!(cap.free_mb([3072].into_iter()), 256);
        cap.max_apps = 1;
        assert_eq!(cap.free_mb([64].into_iter()), 0);
        assert_eq!(cap.free_mb([].into_iter()), 3328);
    }

    #[test]
    fn multiple_copies_cannot_spend_the_same_free_memory() {
        let mut cap = Capacity {
            available_mb: 768,
            ..host()
        };
        assert!(cap.reserve([].into_iter(), 512));
        assert!(!cap.reserve([512].into_iter(), 512));
        assert!(cap.reserve([512].into_iter(), 256));
        assert_eq!(cap.free_mb([512, 256].into_iter()), 0);
        assert!(!cap.reserve([].into_iter(), 0));
    }

    #[test]
    fn no_new_copies_if_memory_is_unknown_or_already_reserved() {
        assert_eq!(
            Capacity {
                total_mb: 0,
                ..host()
            }
            .free_mb([].into_iter()),
            0
        );
        assert_eq!(
            Capacity {
                available_mb: 0,
                ..host()
            }
            .free_mb([].into_iter()),
            0
        );
        assert_eq!(host().free_mb([u32::MAX, 1].into_iter()), 0);
    }
}
