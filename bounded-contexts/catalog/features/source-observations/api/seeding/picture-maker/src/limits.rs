//! What this process may use. Its parent has a limit of time of its own.

/// A card takes about 70 MB and a picture of 22 megapixels about 600.
const MEMORY: libc::rlim_t = 1 << 30;
/// A picture of 24 megapixels that lets something through takes about 800 MB where nothing of it
/// may be lost.
const LOSSLESS: libc::rlim_t = 3 << 29;
/// Seconds of work, should the parent be gone.
const WORK: libc::rlim_t = 90;

/// Whether every limit holds. Nothing a picture leaves in memory is written to a disk.
pub fn set() -> bool {
    let limits = [
        (libc::RLIMIT_AS, MEMORY, LOSSLESS),
        (libc::RLIMIT_CPU, WORK, WORK),
        (libc::RLIMIT_CORE, 0, 0),
    ];
    limits.into_iter().all(|(what, now, most)| {
        let limit = libc::rlimit {
            rlim_cur: now,
            rlim_max: most,
        };
        // SAFETY: it reads the limit it is given and nothing else.
        unsafe { libc::setrlimit(what, &raw const limit) == 0 }
    })
}

/// As much memory as a lossless picture takes, once it is known that one is asked for.
pub fn for_lossless() -> bool {
    let limit = libc::rlimit {
        rlim_cur: LOSSLESS,
        rlim_max: LOSSLESS,
    };
    // SAFETY: it reads the limit it is given and nothing else.
    unsafe { libc::setrlimit(libc::RLIMIT_AS, &raw const limit) == 0 }
}
