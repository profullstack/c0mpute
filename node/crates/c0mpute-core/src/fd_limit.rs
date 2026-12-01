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

#[cfg(test)]
mod tests {
    use super::*;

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
