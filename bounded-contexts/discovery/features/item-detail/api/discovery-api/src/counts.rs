//! The filter counts that requests share. Counting reads every item that matches, so requests for
//! the same filters wait for one count, and a count past its best is still told while one task counts
//! anew. The items of a page are always read anew. `search-facet-cache.ts`.

use crate::recent::{Loading, Recent, load, lock};
use chase_sets_api_mounts::Failed;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::Semaphore,
    time::{Instant, timeout},
};

const MOST: usize = 200;
const FRESH: Duration = Duration::from_secs(60);
const STALE: Duration = Duration::from_secs(600);
/// How many counts run at once. Each keeps what it read of every value that matches, outside the room of
/// the request that began it, because others wait for it too.
const AT_ONCE: usize = 4;
/// How long a count waits for its place, as long as a statement waits for a connection.
const PATIENCE: Duration = Duration::from_secs(10);
/// How long a count may take once it has its place. Requests wait no longer than 30 seconds, and a
/// statement that never ends would keep the place and everybody who asks for the same filters.
const LONGEST: Duration = Duration::from_secs(25);

struct Entry<V> {
    counted: Option<(Instant, V)>,
    counting: Option<(u64, Loading<Result<V, Failed>>)>,
}

impl<V> Default for Entry<V> {
    fn default() -> Self {
        let (counted, counting) = (None, None);
        Self { counted, counting }
    }
}

struct Kept<V> {
    entries: Recent<Entry<V>>,
    /// How many counts were begun. An entry can go and come back while one runs.
    begun: u64,
}

pub struct Counts<V> {
    kept: Arc<Mutex<Kept<V>>>,
    places: Arc<Semaphore>,
}

impl<V: Clone + Send + Sync + 'static> Counts<V> {
    pub fn new() -> Self {
        Self::of(MOST)
    }

    fn of(most: usize) -> Self {
        let entries = Recent::new(most);
        Self {
            kept: Arc::new(Mutex::new(Kept { entries, begun: 0 })),
            places: Arc::new(Semaphore::new(AT_ONCE)),
        }
    }

    pub async fn read<F>(&self, key: &str, count: impl FnOnce() -> F) -> Result<V, Failed>
    where
        F: Future<Output = Result<V, Failed>> + Send + 'static,
    {
        let counting = {
            let mut kept = lock(&self.kept);
            let Kept { entries, begun } = &mut *kept;
            let entry = entries.take(key);
            let told = entry.counted.as_ref();
            let told = told.map(|(at, counts)| (at.elapsed(), counts.clone()));
            if let Some((age, counts)) = &told
                && *age < FRESH
            {
                return Ok(counts.clone());
            }
            let (_, counting) = entry.counting.get_or_insert_with(|| {
                *begun += 1;
                (*begun, self.begin(*begun, key.to_owned(), count()))
            });
            // Who needs these counts next is told of a failure that lasts.
            if let Some((age, counts)) = told
                && age < STALE
            {
                return Ok(counts);
            }
            counting.clone()
        };
        counting.await
    }

    fn begin(
        &self,
        number: u64,
        key: String,
        count: impl Future<Output = Result<V, Failed>> + Send + 'static,
    ) -> Loading<Result<V, Failed>> {
        let (kept, places) = (self.kept.clone(), self.places.clone());
        let count = async move {
            let _place = match timeout(PATIENCE, places.acquire_owned()).await {
                Ok(Ok(place)) => place,
                _ => return Err(Failed("too many filters are being counted".into())),
            };
            let told = timeout(LONGEST, count).await;
            told.unwrap_or_else(|_| Err(Failed("counting a search's filters took too long".into())))
        };
        let done = move |told: Option<Result<V, Failed>>| {
            let told = told.unwrap_or_else(|| Err(stopped()));
            let entries = &mut lock(&kept).entries;
            let mine = |entry: &&mut Entry<V>| {
                let counting = entry.counting.as_ref();
                counting.is_some_and(|(begun, _)| *begun == number)
            };
            if let Some(entry) = entries.get(&key).filter(mine) {
                entry.counting = None;
                if let Ok(counts) = &told {
                    entry.counted = Some((Instant::now(), counts.clone()));
                } else if entry.counted.is_none() {
                    entries.forget(&key);
                }
            }
            told
        };
        load(count, done, Err(stopped()))
    }
}

fn stopped() -> Failed {
    Failed("counting a search's filters stopped".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
    use tokio::time::{advance, sleep};

    #[derive(Default)]
    struct Counted(Arc<AtomicU32>);

    impl Counted {
        /// Tells which count it is, after a second.
        fn next(&self) -> impl Future<Output = Result<u32, Failed>> + Send + 'static {
            let count = self.0.clone();
            async move {
                sleep(Duration::from_secs(1)).await;
                Ok(count.fetch_add(1, SeqCst) + 1)
            }
        }

        fn times(&self) -> u32 {
            self.0.load(SeqCst)
        }
    }

    async fn broken() -> Result<u32, Failed> {
        Err(Failed("broken".into()))
    }

    async fn after(seconds: u64) {
        advance(Duration::from_secs(seconds)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn equal_requests_wait_for_one_count_and_others_for_their_own() {
        let (counts, counted) = (Counts::new(), Counted::default());
        let read = |key| counts.read(key, || counted.next());
        let (a, b, c) = tokio::join!(read("a"), read("a"), read("b"));
        assert_eq!((a, b, c.is_ok()), (Ok(1), Ok(1), true));
        assert_eq!(counted.times(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_few_counts_run_at_once_and_none_waits_for_long() {
        let (counts, counted) = (Counts::new(), Counted::default());
        let begun = Instant::now();
        let read = async |key: usize| counts.read(&key.to_string(), || counted.next()).await;
        let all = futures_util::future::join_all((0..AT_ONCE * 2).map(read)).await;
        assert!(all.iter().all(Result::is_ok));
        assert_eq!(begun.elapsed().as_secs(), 2);

        let slow = || async {
            sleep(PATIENCE * 2).await;
            Ok(0)
        };
        let read = async |key: usize| counts.read(&format!("slow {key}"), slow).await;
        let all = futures_util::future::join_all((0..=AT_ONCE).map(read)).await;
        assert_eq!(all.iter().filter(|told| told.is_err()).count(), 1);
        assert_eq!(counts.read("after", || counted.next()).await, Ok(9));
    }

    #[tokio::test(start_paused = true)]
    async fn a_count_that_never_ends_gives_its_place_and_its_filters_back() {
        let (counts, counted) = (Counts::new(), Counted::default());
        let begun = Instant::now();
        let read = async |key: usize| {
            let stuck = std::future::pending::<Result<u32, Failed>>;
            counts.read(&key.to_string(), stuck).await
        };
        let all = futures_util::future::join_all((0..AT_ONCE).map(read)).await;
        assert!(all.iter().all(Result::is_err));
        assert_eq!(begun.elapsed(), LONGEST);
        let read = async |key: usize| counts.read(&key.to_string(), || counted.next()).await;
        let all = futures_util::future::join_all((0..AT_ONCE).map(read)).await;
        assert!(all.iter().all(Result::is_ok));
        assert_eq!(begun.elapsed(), LONGEST + Duration::from_secs(1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_count_is_told_for_a_minute_then_counted_beside_and_after_ten_waited_for() {
        let (counts, counted) = (Counts::new(), Counted::default());
        let read = || counts.read("a", || counted.next());
        assert_eq!(read().await, Ok(1));
        after(59).await;
        assert_eq!(read().await, Ok(1));
        sleep(Duration::from_secs(2)).await;
        assert_eq!(counted.times(), 1);
        // Past a minute: the old one is told, and only one of them counts.
        assert_eq!((read().await, read().await), (Ok(1), Ok(1)));
        sleep(Duration::from_secs(2)).await;
        assert_eq!(counted.times(), 2);
        assert_eq!(read().await, Ok(2));
        after(601).await;
        assert_eq!(read().await, Ok(3));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failure_is_told_once_and_an_older_count_outlives_it() {
        let (counts, counted) = (Counts::new(), Counted::default());
        let failed = Err(Failed("broken".into()));
        assert_eq!(counts.read("a", broken).await, failed);
        assert_eq!(counts.read("a", || counted.next()).await, Ok(1));
        after(61).await;
        assert_eq!(counts.read("a", broken).await, Ok(1));
        sleep(Duration::from_secs(1)).await;
        assert_eq!(counts.read("a", broken).await, Ok(1));
        after(600).await;
        assert_eq!(counts.read("a", broken).await, failed);
        assert_eq!(counts.read("a", || counted.next()).await, Ok(2));
        let stops = || async { panic!("a count that breaks") };
        assert_eq!(counts.read("b", stops).await, Err(stopped()));
        assert_eq!(counts.read("b", || counted.next()).await, Ok(3));
    }

    #[tokio::test(start_paused = true)]
    async fn a_count_whose_place_was_taken_changes_nothing_there() {
        let (counts, counted) = (Counts::of(1), Counted::default());
        let slow = async {
            sleep(Duration::from_secs(5)).await;
            Ok(100)
        };
        let first = counts.read("a", || slow);
        let rest = async {
            sleep(Duration::from_millis(1)).await;
            assert_eq!(counts.read("b", || counted.next()).await, Ok(1));
            assert_eq!(counts.read("a", || counted.next()).await, Ok(2));
        };
        assert_eq!(tokio::join!(first, rest).0, Ok(100));
        assert_eq!(counts.read("a", || counted.next()).await, Ok(2));
    }
}
