//! What a runner says in its host's log besides how a pass ended: the lines the incumbent writes
//! to its console. A host's own standard error may go nowhere, so nothing else should be used
//! for them.
use std::{fmt::Display, sync::OnceLock};

static WATCHER: OnceLock<fn(&str)> = OnceLock::new();

/// Calls this with each line. A process has one watcher, the first.
pub fn watch(watcher: fn(&str)) {
    let _ = WATCHER.set(watcher);
}

/// Says a line. Where nobody watches, as in a test, standard error has it.
pub fn warn(line: impl Display) {
    match WATCHER.get() {
        Some(watcher) => watcher(&line.to_string()),
        None => eprintln!("{line}"),
    }
}
