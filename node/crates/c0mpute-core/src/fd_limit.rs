//! The worker's open-file limit, and telling "out of file descriptors" apart
//! from "the runtime is down".
//!
//! Every socket is a file descriptor. Most boxes start a process with a soft
//! limit of 1024, which a busy worker can reach: the Vast RTX 3060 held 1010
//! connections to the infernet gateway (a re-dial leak, fixed in
//! `c0mpute-net`), after which its 5 s runtime probe could not open a socket,
//! and the worker logged "runtime did not answer a probe" 720 times an hour
//! for 18 h while Ollama answered in 1 ms (2026-12-01).

/// The soft limit the worker raises itself to, when the hard limit allows.
pub const TARGET_NOFILE: u64 = 65536;

/// The soft limit to ask for: [`TARGET_NOFILE`], capped at the hard limit,
/// and never lower than what we already have.
pub fn wanted_soft_limit(soft: u64, hard: u64) -> u64 {
    soft.max(TARGET_NOFILE.min(hard))
}

/// Raise this process's RLIMIT_NOFILE soft limit to
/// `min(hard, TARGET_NOFILE)`, logging before and after.
/// Returns `(before, after)` soft limits.
#[cfg(unix)]
pub fn raise_nofile() -> Option<(u64, u64)> {
    let mut lim = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: getrlimit writes into the struct we pass.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) } != 0 {
        tracing::warn!(err = %std::io::Error::last_os_error(), "could not read the open-file limit");
        return None;
    }
    let before = lim.rlim_cur as u64;
    let hard = lim.rlim_max as u64;
    let want = wanted_soft_limit(before, hard);
    if want == before {
        tracing::info!(soft = before, hard, "open-file limit");
        return Some((before, before));
    }
    let new = libc::rlimit { rlim_cur: want as libc::rlim_t, rlim_max: lim.rlim_max };
    // SAFETY: setrlimit only reads the struct we pass.
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &new) } != 0 {
        tracing::warn!(soft = before, hard, want, err = %std::io::Error::last_os_error(), "could not raise the open-file limit");
        return Some((before, before));
    }
    tracing::info!(before, after = want, hard, "raised the open-file limit");
    Some((before, want))
}

#[cfg(not(unix))]
pub fn raise_nofile() -> Option<(u64, u64)> {
    None
}

/// Whether `err` (or anything in its source chain) is "too many open files"
/// (EMFILE, per process) or "file table overflow" (ENFILE, system-wide).
pub fn is_fd_exhaustion(err: &(dyn std::error::Error + 'static)) -> bool {
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = cur {
        if let Some(io) = e.downcast_ref::<std::io::Error>() {
            if is_fd_exhaustion_io(io) {
                return true;
            }
        }
        // hyper/reqwest do not always keep the io::Error as a typed source.
        if e.to_string().contains("Too many open files") {
            return true;
        }
        cur = e.source();
    }
    false
}

fn is_fd_exhaustion_io(io: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        matches!(io.raw_os_error(), Some(libc::EMFILE) | Some(libc::ENFILE))
    }
    #[cfg(not(unix))]
    {
        let _ = io;
        false
    }
}

/// Warn once open descriptors pass this share of the soft limit.
pub const WARN_PERCENT: u64 = 70;

/// Whether `open` of `limit` is at or past [`WARN_PERCENT`].
pub fn over_warn_line(open: u64, limit: u64) -> bool {
    limit > 0 && open * 100 >= limit * WARN_PERCENT
}

/// This process's soft RLIMIT_NOFILE.
#[cfg(unix)]
pub fn soft_limit() -> Option<u64> {
    let mut lim = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: getrlimit writes into the struct we pass.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) } != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)]
    Some(lim.rlim_cur as u64)
}

#[cfg(not(unix))]
pub fn soft_limit() -> Option<u64> {
    None
}

/// Descriptors open in this process.
pub fn open_count() -> Option<u64> {
    #[cfg(target_os = "linux")]
    let dir = "/proc/self/fd";
    #[cfg(not(target_os = "linux"))]
    let dir = "/dev/fd";
    // The listing holds one descriptor of its own while it runs.
    count_dir(dir).map(|n| n.saturating_sub(1))
}

fn count_dir(dir: &str) -> Option<u64> {
    Some(std::fs::read_dir(dir).ok()?.count() as u64)
}

/// Another process's open descriptors and soft limit, from `/proc` (Linux):
/// what `c0mpute status` and `doctor` show for the worker. The count needs the
/// worker's own user (or root); the limit is readable by anyone.
pub fn process_fds(pid: i32) -> (Option<u64>, Option<u64>) {
    let count = count_dir(&format!("/proc/{pid}/fd"));
    let limit = std::fs::read_to_string(format!("/proc/{pid}/limits")).ok().and_then(|s| soft_limit_from_proc(&s));
    (count, limit)
}

/// The soft "Max open files" value from a `/proc/<pid>/limits` text.
pub fn soft_limit_from_proc(limits: &str) -> Option<u64> {
    let line = limits.lines().find(|l| l.starts_with("Max open files"))?;
    line["Max open files".len()..].split_whitespace().next()?.parse().ok()
}

/// Count this process's descriptors every minute and warn while they are past
/// [`WARN_PERCENT`] of the soft limit: a leak shows in the log long before
/// sockets start failing (the 3060 went silent for 18 h at 1024/1024).
pub async fn watch() {
    let mut warned = false;
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        let (Some(open), Some(limit)) = (open_count(), soft_limit()) else {
            continue;
        };
        if over_warn_line(open, limit) {
            tracing::warn!(open, limit, "open files past {WARN_PERCENT}% of the soft limit: a connection or file leak? (`c0mpute status` shows the count)");
            warned = true;
        } else if warned {
            tracing::info!(open, limit, "open files back under {WARN_PERCENT}% of the soft limit");
            warned = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warns_at_seventy_percent() {
        assert!(!over_warn_line(716, 1024));
        assert!(over_warn_line(717, 1024));
        assert!(!over_warn_line(5, 0));
    }

    #[test]
    fn reads_the_soft_limit_from_proc() {
        let text = "Limit                     Soft Limit           Hard Limit           Units     \n\
                    Max processes             63443                63443                processes \n\
                    Max open files            1024                 524288               files     \n";
        assert_eq!(soft_limit_from_proc(text), Some(1024));
        assert_eq!(soft_limit_from_proc("nothing"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn counts_this_process() {
        let n = open_count().unwrap();
        assert!(n >= 3, "stdin, stdout, stderr at least: {n}");
        let (count, limit) = process_fds(std::process::id() as i32);
        assert!(count.unwrap() >= n);
        assert!(limit.unwrap() >= 1);
    }

    #[test]
    fn soft_limit_goes_to_the_target_within_the_hard_limit() {
        assert_eq!(wanted_soft_limit(1024, 1_048_576), TARGET_NOFILE);
        assert_eq!(wanted_soft_limit(1024, 4096), 4096);
        assert_eq!(wanted_soft_limit(1024, 1024), 1024);
        // Never lowered.
        assert_eq!(wanted_soft_limit(200_000, 1_048_576), 200_000);
    }

    #[cfg(unix)]
    #[test]
    fn emfile_is_fd_exhaustion_anywhere_in_the_chain() {
        let io = std::io::Error::from_raw_os_error(libc::EMFILE);
        assert!(is_fd_exhaustion(&io));
        let wrapped = anyhow::Error::new(std::io::Error::from_raw_os_error(libc::ENFILE)).context("connect");
        assert!(is_fd_exhaustion(wrapped.as_ref()));
        let refused = std::io::Error::from(std::io::ErrorKind::ConnectionRefused);
        assert!(!is_fd_exhaustion(&refused));
    }

    #[cfg(unix)]
    #[test]
    fn raising_the_limit_never_lowers_it() {
        let (before, after) = raise_nofile().expect("getrlimit works");
        assert!(after >= before);
    }
}
