//! What this process may use. Its parent has a limit of time of its own.

/// The most memory for anything it makes but what is named below. A photo of a listing of 22
/// megapixels takes about 600 MB.
const MEMORY: libc::rlim_t = 1 << 30;
/// A picture of 24 megapixels that lets something through takes about 800 MB where nothing of it
/// may be lost.
const LOSSLESS: libc::rlim_t = 3 << 29;
/// The most for a picture of the Catalog, which the worker makes beside its other work. The largest
/// a provider sends, of 3 megapixels, takes up to 156 MiB, and one of 8 up to 323, whatever its
/// format.
const CATALOG: libc::rlim_t = 384 << 20;
/// Seconds of work, should the parent be gone.
const WORK: libc::rlim_t = 90;

/// Whether every limit holds. Nothing a picture leaves in memory is written to a disk.
pub fn set() -> bool {
    // The library's threads would each set aside 64 MiB of addresses, which count as memory here.
    #[cfg(target_env = "gnu")]
    // SAFETY: no other thread is there yet.
    let _ = unsafe { libc::mallopt(libc::M_ARENA_MAX, 1) };
    holds(libc::RLIMIT_AS, MEMORY, LOSSLESS)
        && holds(libc::RLIMIT_CPU, WORK, WORK)
        && holds(libc::RLIMIT_CORE, 0, 0)
}

/// As much memory as a lossless picture takes, once it is known that one is asked for.
pub fn for_lossless() -> bool {
    holds(libc::RLIMIT_AS, LOSSLESS, LOSSLESS)
}

/// The smaller limit, once it is known that a picture of the Catalog is asked for.
pub fn for_catalog() -> bool {
    holds(libc::RLIMIT_AS, CATALOG, CATALOG)
}

fn holds(what: libc::__rlimit_resource_t, now: libc::rlim_t, most: libc::rlim_t) -> bool {
    let limit = libc::rlimit {
        rlim_cur: now,
        rlim_max: most,
    };
    // SAFETY: it reads the limit it is given and nothing else.
    unsafe { libc::setrlimit(what, &raw const limit) == 0 }
}
