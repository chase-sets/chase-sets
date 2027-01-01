//! What a runner says in its host's log besides how a pass ended: the lines the incumbent writes
//! to its console. A host's own standard error may go nowhere, so nothing else should be used
//! for them.
use std::{fmt::Display, sync::OnceLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Info,
    Warning,
    Error,
}

static WATCHER: OnceLock<fn(Level, &str)> = OnceLock::new();

/// Calls this with each line. A process has one watcher, the first.
pub fn watch(watcher: fn(Level, &str)) {
    let _ = WATCHER.set(watcher);
}

/// `console.warn`. Where nobody watches, as in a test, standard error has the line.
pub fn warn(line: impl Display) {
    say(Level::Warning, &line);
}

/// `console.info`, for what is as it should be.
pub fn info(line: impl Display) {
    say(Level::Info, &line);
}

fn say(level: Level, line: &dyn Display) {
    match WATCHER.get() {
        Some(watcher) => watcher(level, &line.to_string()),
        None => eprintln!("{line}"),
    }
}
