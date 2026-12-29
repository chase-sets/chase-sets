//! What this process may use. Its parent has a limit of time of its own.

/// A card takes about 70 MB and a picture of 22 megapixels about 600.
const MEMORY: libc::rlim_t = 1 << 30;
/// Seconds of work, should the parent be gone.
const WORK: libc::rlim_t = 90;

/// Whether every limit holds. Nothing a picture leaves in memory is written to a disk.
pub fn set() -> bool {
    let limits = [
        (libc::RLIMIT_AS, MEMORY),
        (libc::RLIMIT_CPU, WORK),
        (libc::RLIMIT_CORE, 0),
    ];
    limits.into_iter().all(|(what, most)| {
        let limit = libc::rlimit {
            rlim_cur: most,
            rlim_max: most,
        };
        // SAFETY: it reads the limit it is given and nothing else.
        unsafe { libc::setrlimit(what, &raw const limit) == 0 }
    })
}
