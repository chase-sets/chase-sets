//! What a host is told of each page read and each append, for its metrics: `observeEventStoreOperation`.

use std::{
    future::Future,
    sync::OnceLock,
    time::{Duration, Instant},
};

static WATCHER: OnceLock<fn(Operation)> = OnceLock::new();

/// One of them, which has ended.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Operation {
    pub name: &'static str,
    pub is_ok: bool,
    pub took: Duration,
}

/// Calls this after each one. A process has one watcher, the first.
pub fn watch(watcher: fn(Operation)) {
    let _ = WATCHER.set(watcher);
}

pub(crate) async fn watched<T, E>(
    name: &'static str,
    work: impl Future<Output = Result<T, E>>,
) -> Result<T, E> {
    let started = Instant::now();
    let done = work.await;
    if let Some(watcher) = WATCHER.get() {
        watcher(Operation {
            name,
            is_ok: done.is_ok(),
            took: started.elapsed(),
        });
    }
    done
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[tokio::test]
    async fn a_host_is_told_of_what_was_done_and_of_what_was_not() {
        static TOLD: Mutex<Vec<(&str, bool)>> = Mutex::new(Vec::new());
        watch(|one| TOLD.lock().unwrap().push((one.name, one.is_ok)));
        assert_eq!(watched("a_test", async { Ok::<_, ()>(7) }).await, Ok(7));
        assert_eq!(watched("a_test", async { Err::<(), _>(8) }).await, Err(8));
        let told = TOLD.lock().unwrap();
        let mine: Vec<_> = told.iter().filter(|(name, _)| *name == "a_test").collect();
        assert_eq!(mine, [&("a_test", true), &("a_test", false)]);
    }
}
