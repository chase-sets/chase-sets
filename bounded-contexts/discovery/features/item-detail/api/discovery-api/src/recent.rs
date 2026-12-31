//! What was asked for most recently, and loads that everyone who asks for the same waits for.

use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use std::{
    panic::AssertUnwindSafe,
    sync::{Mutex, MutexGuard, PoisonError},
};
use tracing::Instrument;

/// At most `most` values. The one that was asked for longest ago makes room.
pub struct Recent<V> {
    most: usize,
    /// The most recent last.
    kept: Vec<(String, V)>,
}

impl<V> Recent<V> {
    pub fn new(most: usize) -> Self {
        let kept = Vec::new();
        Self { most, kept }
    }

    /// The value kept for `key`, which is now the most recent. A new one starts as `V::default`.
    pub fn take(&mut self, key: &str) -> &mut V
    where
        V: Default,
    {
        let at = self.kept.iter().position(|(kept, _)| kept == key);
        let entry = at.map_or_else(|| (key.into(), V::default()), |at| self.kept.remove(at));
        self.kept.push(entry);
        let past = self.kept.len().saturating_sub(self.most);
        self.kept.drain(..past);
        let (_, value) = self.kept.last_mut().expect("it was just put there");
        value
    }

    /// The value as it is, if it is still kept.
    pub fn get(&mut self, key: &str) -> Option<&mut V> {
        let found = self.kept.iter_mut().find(|(kept, _)| kept == key);
        found.map(|(_, value)| value)
    }

    pub fn forget(&mut self, key: &str) {
        self.kept.retain(|(kept, _)| kept != key);
    }
}

pub fn lock<T>(shared: &Mutex<T>) -> MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

pub type Loading<T> = Shared<BoxFuture<'static, T>>;

/// Runs `load` to its end in a task of its own, then `done`. Whoever waits gets what `done` made of
/// it, and nobody's leaving ends it for the others. A load that panics is `None`.
pub fn load<T, U>(
    load: impl Future<Output = T> + Send + 'static,
    done: impl FnOnce(Option<T>) -> U + Send + 'static,
    lost: U,
) -> Loading<U>
where
    T: Send + 'static,
    U: Clone + Send + Sync + 'static,
{
    let whole = async move { done(AssertUnwindSafe(load).catch_unwind().await.ok()) };
    let task = tokio::spawn(whole.instrument(tracing::Span::current()));
    let told = async move { task.await.unwrap_or(lost) };
    told.boxed().shared()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_was_asked_for_longest_ago_makes_room() {
        let mut recent = Recent::new(2);
        *recent.take("a") = 1;
        *recent.take("b") = 2;
        assert_eq!(*recent.take("a"), 1);
        *recent.take("c") = 3;
        assert_eq!(recent.get("b"), None);
        assert_eq!(
            (recent.get("a").copied(), recent.get("c").copied()),
            (Some(1), Some(3))
        );
        recent.forget("a");
        assert_eq!(recent.get("a"), None);
        assert_eq!(*recent.take("a"), 0);
    }

    #[tokio::test]
    async fn a_load_is_told_to_everyone_and_ends_without_them() {
        let (send, ended) = tokio::sync::oneshot::channel();
        let done = |told: Option<i32>| {
            send.send(told).unwrap();
            told
        };
        let first = load(async { 7 }, done, None);
        assert_eq!(first.clone().await, Some(7));
        drop(first);
        assert_eq!(ended.await, Ok(Some(7)));

        let broken = load(
            async { panic!("a load that breaks") },
            |told: Option<()>| told,
            None,
        );
        assert_eq!(broken.await, None);
    }
}
