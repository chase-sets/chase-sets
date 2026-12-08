use super::{NativeReadError, vocabulary::Candidate};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;

const MAX_AGE: Duration = Duration::from_secs(1);

#[derive(Clone)]
struct Loaded {
    candidates: Arc<[Candidate]>,
    started: Instant,
}

type Refresh = OnceCell<Result<Loaded, NativeReadError>>;

#[derive(Default)]
struct State {
    loaded: Option<Loaded>,
    refresh: Option<Arc<Refresh>>,
}

/// One cache per serving process. Keep the candidate set, not the selected
/// vocabulary: a request may cross an effective boundary without a refresh.
#[derive(Default)]
pub struct VocabularyCache(Mutex<State>);

impl VocabularyCache {
    pub(crate) async fn candidates(
        &self,
        clock: impl Fn() -> Instant,
        read: impl Future<Output = Result<Vec<Candidate>, NativeReadError>>,
    ) -> Result<(Arc<[Candidate]>, Option<Duration>), NativeReadError> {
        let refresh = {
            let mut state = self.0.lock().expect("vocabulary cache lock poisoned");
            if let Some(loaded) = &state.loaded {
                if clock()
                    .checked_duration_since(loaded.started)
                    .is_some_and(|age| age < MAX_AGE)
                {
                    return Ok((Arc::clone(&loaded.candidates), None));
                }
            }
            Arc::clone(state.refresh.get_or_insert_with(Arc::default))
        };

        // A cancelled initializer leaves the cell available to the next
        // waiter, not permanently pending. No state lock is held across I/O.
        let result = refresh
            .get_or_init(|| async {
                let started = clock();
                let candidates = read.await?.into();
                Ok(Loaded {
                    candidates,
                    started,
                })
            })
            .await;

        let mut state = self.0.lock().expect("vocabulary cache lock poisoned");
        if state
            .refresh
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, &refresh))
        {
            if let Ok(loaded) = result {
                state.loaded = Some(loaded.clone());
            }
            state.refresh = None;
        }
        match (result, &state.loaded) {
            (Ok(loaded), _) => Ok((Arc::clone(&loaded.candidates), None)),
            (Err(_), Some(loaded)) => Ok((
                Arc::clone(&loaded.candidates),
                Some(clock().saturating_duration_since(loaded.started)),
            )),
            (Err(error), None) => Err(*error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[tokio::test]
    async fn refreshes_at_one_second_even_after_a_slow_read() {
        let cache = VocabularyCache::default();
        let start = Instant::now();
        let now = Cell::new(start);
        let clock = || now.get();
        cache
            .candidates(clock, async {
                now.set(start + Duration::from_millis(900));
                Ok(Vec::new())
            })
            .await
            .unwrap();
        now.set(start + Duration::from_millis(999));
        cache
            .candidates(clock, async {
                panic!("fresh candidates caused another read")
            })
            .await
            .unwrap();
        now.set(start + MAX_AGE);
        let (rows, stale) = cache
            .candidates(clock, async {
                Ok(vec![Candidate {
                    value: String::from("{}"),
                    from_ms: 0,
                    until_ms: None,
                }])
            })
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(stale, None);
    }

    #[tokio::test]
    async fn concurrent_cold_failures_share_a_refresh_and_do_not_become_empty_success() {
        let cache = VocabularyCache::default();
        let (first, joined) = tokio::join!(
            cache.candidates(Instant::now, async {
                tokio::task::yield_now().await;
                Err(NativeReadError::Query)
            }),
            cache.candidates(Instant::now, async {
                panic!("cold calls did not share the refresh")
            })
        );
        assert!(matches!(first, Err(NativeReadError::Query)));
        assert!(matches!(joined, Err(NativeReadError::Query)));
        assert!(
            cache
                .candidates(Instant::now, async { Ok(Vec::new()) })
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn a_cancelled_refresh_does_not_prevent_the_next_read() {
        let cache = VocabularyCache::default();
        let started = Cell::new(false);
        {
            let refresh = cache.candidates(Instant::now, async {
                started.set(true);
                std::future::pending().await
            });
            tokio::select! {
                biased;
                _ = refresh => panic!("the refresh was not waiting"),
                _ = tokio::task::yield_now() => {}
            }
        }
        assert!(started.get());
        assert!(
            cache
                .candidates(Instant::now, async { Ok(Vec::new()) })
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn stale_empty_candidates_are_reused_on_failure_but_failed_reads_do_not_reset_age() {
        let cache = VocabularyCache::default();
        let start = Instant::now();
        cache
            .candidates(|| start, async { Ok(Vec::new()) })
            .await
            .unwrap();
        let reads = Cell::new(0);
        for age in [MAX_AGE, MAX_AGE * 2] {
            let (rows, stale) = cache
                .candidates(|| start + age, async {
                    reads.set(reads.get() + 1);
                    Err(NativeReadError::Query)
                })
                .await
                .unwrap();
            assert!(rows.is_empty());
            assert_eq!(stale, Some(age));
        }
        assert_eq!(reads.get(), 2);
    }
}
