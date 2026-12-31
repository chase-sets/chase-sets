//! What somebody searches for, as a vector that items can be compared with. Voyage makes it, within
//! the time a search has for it, and it is kept for the next one who searches for the same.
//! `query-embedding-cache.ts`, `embedding-rollout.ts`.

use crate::{
    budget::Budget,
    recent::{Loading, Recent, load, lock},
    similar::EMBEDDINGS,
};
use chase_sets_discovery_search_paging::lexical::{
    semantic::QueryEmbeddingPort, text::normalize_identity_text,
};
use chase_sets_discovery_voyage::Voyage;
use std::{
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::time::{Instant, timeout};

pub const KEY: &str = "VOYAGE_API_KEY";
pub const MODEL: &str = "VOYAGE_EMBEDDING_MODEL";
pub const RESCUE: &str = "DISCOVERY_SEARCH_RESCUE";
pub const MOST: &str = "DISCOVERY_QUERY_EMBEDDING_CACHE_MAX_ENTRIES";
pub const LIFE: &str = "DISCOVERY_QUERY_EMBEDDING_CACHE_TTL_MS";
pub const LIMIT: &str = "DISCOVERY_QUERY_EMBEDDING_TIMEOUT_MS";
/// An address on this machine that is asked instead of Voyage, for tests. No other is taken.
pub const STAND_IN: &str = "DISCOVERY_QUERY_EMBEDDING_STAND_IN";

/// On unless the setting says otherwise.
fn is_on(value: Option<&str>) -> bool {
    !value.is_some_and(|value| {
        let value = value.trim().to_lowercase();
        ["disabled", "off", "false", "0", "kill"].contains(&value.as_str())
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Bounds {
    most: usize,
    life: Duration,
    /// For Voyage's answer, and for whoever waits for it.
    limit: Duration,
}

impl Bounds {
    /// None for a number that is not a whole one from 1, or more than a timer takes.
    fn from(setting: &impl Fn(&str) -> Option<String>) -> Option<Self> {
        let number = |name: &str, usual: u32| match setting(name) {
            None => Some(usual),
            Some(text) => text
                .parse()
                .ok()
                .filter(|n| (1..=i32::MAX as u32).contains(n)),
        };
        let ms = |ms: u32| Duration::from_millis(ms.into());
        Some(Self {
            most: number(MOST, 1_000)? as usize,
            life: ms(number(LIFE, 900_000)?),
            limit: ms(number(LIMIT, 800)?),
        })
    }
}

/// What a search is told of its settings.
pub enum Told {
    /// Searches find words only.
    Off,
    By(Arc<Meanings>),
}

/// None where the TypeScript API may search by meaning and this process cannot.
pub fn told(setting: impl Fn(&str) -> Option<String>) -> Option<Told> {
    if ![EMBEDDINGS, RESCUE]
        .iter()
        .all(|name| is_on(setting(name).as_deref()))
    {
        return Some(Told::Off);
    }
    let bounds = Bounds::from(&setting)?;
    let model = setting(MODEL).unwrap_or_else(|| "voyage-4-lite".into());
    let voyage = Voyage::for_queries(&setting(KEY)?, setting(STAND_IN).as_deref(), &model)?;
    Some(Told::By(Arc::new(Meanings {
        voyage: Arc::new(voyage),
        kept: Kept::new(bounds, Budget::from(&setting)),
    })))
}

/// Why there is no vector.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Lost {
    Late,
    Failed,
    /// This process has asked for as many as it may.
    Refused,
}

type Vector = Arc<Vec<f64>>;
type Loaded = Result<Vector, Lost>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    NotAttempted,
    Hit,
    Joined,
    Loaded,
    Late,
    Failed,
    Refused,
}

impl Outcome {
    pub fn name(self) -> &'static str {
        match self {
            Self::NotAttempted => "not-attempted",
            Self::Hit => "cache-hit",
            Self::Joined => "joined",
            Self::Loaded => "loaded",
            Self::Late => "timeout",
            Self::Failed => "error",
            Self::Refused => "over-limit",
        }
    }
}

impl From<Lost> for Outcome {
    fn from(lost: Lost) -> Self {
        match lost {
            Lost::Late => Self::Late,
            Lost::Failed => Self::Failed,
            Lost::Refused => Self::Refused,
        }
    }
}

#[derive(Default)]
struct Entry(Option<Kind>);

struct Kind {
    until: Instant,
    number: u64,
    /// None while it is asked for.
    vector: Option<Vector>,
    loading: Loading<Loaded>,
}

struct State {
    entries: Recent<Entry>,
    begun: u64,
}

struct Kept {
    bounds: Bounds,
    budget: Budget,
    state: Arc<Mutex<State>>,
}

impl Kept {
    fn new(bounds: Bounds, budget: Budget) -> Self {
        let entries = Recent::new(bounds.most);
        let state = Arc::new(Mutex::new(State { entries, begun: 0 }));
        Self {
            bounds,
            budget,
            state,
        }
    }

    /// The vector for `words`, or the one `ask` gets. `asked` is told how that went and how long it
    /// took, whether or not anyone still waits.
    async fn read<F>(
        &self,
        words: &str,
        ask: impl FnOnce() -> F,
        asked: impl FnOnce(Outcome, Duration) + Send + 'static,
    ) -> (Outcome, Loaded)
    where
        F: Future<Output = Result<Vec<f64>, Lost>> + Send + 'static,
    {
        let Bounds { life, limit, .. } = self.bounds;
        let (outcome, loading) = {
            let mut state = lock(&self.state);
            let State { entries, begun } = &mut *state;
            let now = Instant::now();
            let place = match entries.get(words) {
                Some(Entry(Some(kind))) if kind.until > now => None,
                _ => match self.budget.take() {
                    Some(place) => Some(place),
                    None => {
                        entries.forget(words);
                        return (Outcome::Refused, Err(Lost::Refused));
                    }
                },
            };
            let Entry(entry) = entries.take(words);
            match entry {
                Some(Kind {
                    until,
                    vector,
                    loading,
                    ..
                }) if *until > now => match vector {
                    Some(vector) => return (Outcome::Hit, Ok(vector.clone())),
                    None => (Outcome::Joined, loading.clone()),
                },
                _ => {
                    *begun += 1;
                    let ask = ask();
                    let ask = async move {
                        let _until_it_has_ended = place;
                        timeout(limit, ask).await.unwrap_or(Err(Lost::Late))
                    };
                    let loading = self.begin(*begun, words.to_owned(), ask, asked);
                    *entry = Some(Kind {
                        until: now + life,
                        number: *begun,
                        vector: None,
                        loading: loading.clone(),
                    });
                    (Outcome::Loaded, loading)
                }
            }
        };
        match timeout(limit, loading).await.unwrap_or(Err(Lost::Late)) {
            Ok(vector) => (outcome, Ok(vector)),
            Err(lost) => (lost.into(), Err(lost)),
        }
    }

    fn begin(
        &self,
        number: u64,
        words: String,
        ask: impl Future<Output = Result<Vec<f64>, Lost>> + Send + 'static,
        asked: impl FnOnce(Outcome, Duration) + Send + 'static,
    ) -> Loading<Loaded> {
        let (state, started) = (self.state.clone(), Instant::now());
        let done = move |told: Option<Result<Vec<f64>, Lost>>| {
            let told = told.unwrap_or(Err(Lost::Failed)).map(Arc::new);
            {
                let entries = &mut lock(&state).entries;
                let entry = entries.get(&words).and_then(|Entry(entry)| entry.as_mut());
                if let Some(entry) = entry.filter(|entry| entry.number == number) {
                    match &told {
                        Ok(vector) => entry.vector = Some(vector.clone()),
                        Err(_) => entries.forget(&words),
                    }
                }
            }
            let outcome = told
                .as_ref()
                .err()
                .map_or(Outcome::Loaded, |lost| (*lost).into());
            asked(outcome, started.elapsed());
            told
        };
        load(ask, done, Err(Lost::Failed))
    }
}

/// The searches of one process, and what they were found to mean.
pub struct Meanings {
    voyage: Arc<Voyage>,
    kept: Kept,
}

/// One search, which asks at most once.
pub struct Asked<F> {
    meanings: Arc<Meanings>,
    /// Told how Voyage did.
    record: F,
    waited: OnceLock<(Outcome, Duration)>,
}

impl<F> Asked<F> {
    pub fn new(meanings: Arc<Meanings>, record: F) -> Self {
        let waited = OnceLock::new();
        Self {
            meanings,
            record,
            waited,
        }
    }

    /// How the search fared, and how long it waited.
    pub fn waited(&self) -> (Outcome, Duration) {
        let never = (Outcome::NotAttempted, Duration::ZERO);
        self.waited.get().copied().unwrap_or(never)
    }
}

impl<F> QueryEmbeddingPort for Asked<F>
where
    F: Fn(Outcome, Duration) + Clone + Send + Sync + 'static,
{
    type Error = Lost;

    async fn query_embedding(&self, query: &str) -> Result<Vec<f64>, Lost> {
        let started = Instant::now();
        let Meanings { voyage, kept } = &*self.meanings;
        let words = normalize_identity_text(query);
        let voyage = voyage.clone();
        let ask = || {
            let words = words.clone();
            async move { voyage.query(&words).await.map_err(|_| Lost::Failed) }
        };
        let (outcome, told) = kept.read(&words, ask, self.record.clone()).await;
        let waited = match outcome {
            Outcome::Hit | Outcome::Refused => Duration::ZERO,
            _ => started.elapsed(),
        };
        let _ = self.waited.set((outcome, waited));
        told.map(|vector| vector.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::budget;
    use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
    use tokio::time::{advance, sleep};

    const BOUNDS: Bounds = Bounds {
        most: 2,
        life: Duration::from_secs(900),
        limit: Duration::from_millis(800),
    };

    struct Bench {
        kept: Kept,
        times: Arc<AtomicU32>,
        told: Arc<Mutex<Vec<(Outcome, u128)>>>,
    }

    impl Bench {
        fn new() -> Self {
            Self::allowing("60")
        }

        fn allowing(most: &str) -> Self {
            let setting = |name: &str| (name == budget::MOST).then(|| most.to_owned());
            let kept = Kept::new(BOUNDS, Budget::from(&setting));
            let (times, told) = (Arc::default(), Arc::default());
            Self { kept, times, told }
        }

        /// Asks something that answers after `ms` with how often it was asked, or not at all.
        async fn read(&self, key: &str, ms: u64, answers: bool) -> (Outcome, Option<f64>) {
            let (times, told) = (self.times.clone(), self.told.clone());
            let ask = || async move {
                let time = times.fetch_add(1, SeqCst) + 1;
                sleep(Duration::from_millis(ms)).await;
                answers.then(|| vec![f64::from(time)]).ok_or(Lost::Failed)
            };
            let asked =
                move |outcome, took: Duration| lock(&told).push((outcome, took.as_millis()));
            let (outcome, vector) = self.kept.read(key, ask, asked).await;
            (outcome, vector.ok().map(|vector| vector[0]))
        }
    }

    #[tokio::test(start_paused = true)]
    async fn equal_searches_ask_once_and_the_answer_is_kept_for_its_time() {
        let bench = Bench::new();
        let (first, second) = tokio::join!(bench.read("a", 100, true), bench.read("a", 100, true));
        assert_eq!(first, (Outcome::Loaded, Some(1.0)));
        assert_eq!(second, (Outcome::Joined, Some(1.0)));
        assert_eq!(bench.read("a", 100, true).await, (Outcome::Hit, Some(1.0)));
        // Its time runs from when it was asked for.
        advance(BOUNDS.life - Duration::from_millis(100)).await;
        assert_eq!(
            bench.read("a", 100, true).await,
            (Outcome::Loaded, Some(2.0))
        );
        assert_eq!(*lock(&bench.told), [(Outcome::Loaded, 100); 2]);
    }

    #[tokio::test(start_paused = true)]
    async fn nobody_waits_past_the_limit_and_a_failure_is_not_kept() {
        let bench = Bench::new();
        assert_eq!(bench.read("a", 60_000, true).await, (Outcome::Late, None));
        // Who waits and what is waited for end at one moment, in either order.
        sleep(Duration::from_millis(1)).await;
        assert_eq!(bench.read("a", 10, false).await, (Outcome::Failed, None));
        assert_eq!(
            bench.read("a", 10, true).await,
            (Outcome::Loaded, Some(3.0))
        );
        let told = [
            (Outcome::Late, 800),
            (Outcome::Failed, 10),
            (Outcome::Loaded, 10),
        ];
        assert_eq!(*lock(&bench.told), told);
    }

    #[tokio::test(start_paused = true)]
    async fn who_leaves_does_not_end_it_for_the_others() {
        let bench = Bench::new();
        let gone = timeout(Duration::from_millis(50), bench.read("a", 100, true)).await;
        assert!(gone.is_err());
        assert_eq!(
            bench.read("a", 100, true).await,
            (Outcome::Joined, Some(1.0))
        );
    }

    #[tokio::test(start_paused = true)]
    async fn the_search_made_longest_ago_makes_room() {
        let bench = Bench::new();
        for key in ["a", "b", "a", "c"] {
            bench.read(key, 1, true).await;
        }
        assert_eq!(bench.read("a", 1, true).await.0, Outcome::Hit);
        assert_eq!(bench.read("b", 1, true).await.0, Outcome::Loaded);
    }

    #[tokio::test(start_paused = true)]
    async fn a_search_past_the_limit_asks_nobody_and_pushes_nothing_out() {
        let bench = Bench::allowing("3");
        for key in ["a", "b"] {
            assert_eq!(bench.read(key, 1, true).await.0, Outcome::Loaded);
        }
        assert_eq!(bench.read("a", 1, false).await.0, Outcome::Hit);
        // One that failed counts too.
        assert_eq!(bench.read("c", 1, false).await.0, Outcome::Failed);
        assert_eq!(bench.read("d", 1, true).await, (Outcome::Refused, None));
        assert_eq!(bench.times.load(SeqCst), 3);
        assert_eq!(bench.read("a", 1, true).await.0, Outcome::Hit);
        advance(Duration::from_secs(60)).await;
        assert_eq!(bench.read("d", 1, true).await.0, Outcome::Loaded);
    }

    fn with(set: &[(&str, &str)]) -> Option<Told> {
        told(|name| {
            let found = set.iter().find(|(key, _)| *key == name);
            found.map(|(_, value)| (*value).to_owned())
        })
    }

    #[test]
    fn a_search_by_meaning_needs_a_key_unless_it_is_turned_off() {
        assert!(with(&[]).is_none());
        for name in [EMBEDDINGS, RESCUE] {
            for off in ["disabled", "OFF", "false", "0", " kill "] {
                assert!(matches!(with(&[(name, off)]), Some(Told::Off)), "{name}");
            }
            assert!(with(&[(name, "enabled")]).is_none());
        }
        let key = (KEY, "fixture-key");
        assert!(matches!(with(&[key]), Some(Told::By(_))));
        for wrong in [
            (MOST, "0"),
            (LIFE, "1.5"),
            (LIMIT, "soon"),
            (LIMIT, "2147483648"),
            (MODEL, "a model"),
            (STAND_IN, "https://elsewhere.test"),
        ] {
            assert!(with(&[key, wrong]).is_none(), "{}", wrong.0);
        }
    }

    #[test]
    fn what_is_not_set_is_as_the_typescript_has_it() {
        let usual = Bounds {
            most: 1_000,
            life: Duration::from_secs(900),
            limit: Duration::from_millis(800),
        };
        assert_eq!(Bounds::from(&|_: &str| None), Some(usual));
    }
}
