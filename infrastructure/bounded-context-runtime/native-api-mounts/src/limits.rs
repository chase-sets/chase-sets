//! The API's rate limits: a fixed window per key, counted in this process, under a rule Platform
//! Operations can change while it runs. `createPolicyBackedRateLimiter` and the policy resolver
//! behind it.
//!
//! Each process counts for itself.

use crate::coerce;
use chase_sets_event_store::{Pool, Type};
use chase_sets_projection_runner::js;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const POLICY: &str = "platform-operations.rate-limits";
/// `POLICY_CACHE_MAX_AGE_MS`, from the start of the read.
const FRESH: Duration = Duration::from_secs(1);
const MOST_KEYS: usize = 10_000;
/// How many windows that ended are dropped for each one that begins. More than one, so that none are left over.
const DROPPED: usize = 2;

const ACTIVE: &str = "SELECT value, floor(extract(epoch FROM effective_from) * 1000)::int8, floor(extract(epoch FROM effective_until) * 1000)::int8 FROM platform_policy_documents WHERE policy_key = $1 AND status = 'active' ORDER BY effective_from DESC, updated_at DESC, document_id DESC";

/// `max` requests in each `window_ms`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Limit {
    pub max: u32,
    pub window_ms: i64,
    pub disabled: bool,
}

impl Limit {
    /// `resolveRateLimitRule`: the rule as the host's settings change it for a surface that no policy
    /// changes. `key` is `rateLimitEnvKey` of the surface.
    pub fn configured<'a>(self, key: &str, setting: impl Fn(&str) -> Option<&'a str>) -> Self {
        let number = |name| {
            let given = coerce::number_of(setting(&format!("CHASE_SETS_RATE_LIMIT_{key}_{name}"))?);
            (given.is_finite() && given > 0.0).then_some(given)
        };
        let flag = |name: &str| {
            let given = setting(name)?.trim().to_lowercase();
            let is_on = matches!(given.as_str(), "1" | "true" | "yes" | "on");
            (!given.is_empty()).then_some(is_on)
        };
        let off = format!("CHASE_SETS_RATE_LIMIT_{key}_DISABLED");
        Self {
            // A count is past a fraction when it is past what is whole of it.
            max: number("MAX").map_or(self.max, |max| max as u32),
            window_ms: number("WINDOW_MS").map_or(self.window_ms, |window| window as i64),
            disabled: flag("CHASE_SETS_RATE_LIMITS_DISABLED") == Some(true)
                || flag(&off).unwrap_or(self.disabled),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Decision {
    limited: bool,
    retry_after_seconds: i64,
}

#[derive(Clone, Copy, Debug)]
struct Bucket {
    count: u32,
    resets_at: i64,
}

/// The SHA-256 of a key. A caller may choose the key and its length, and each is kept in as much room.
type Kept = [u8; 32];

#[derive(Debug, Default)]
struct Buckets {
    by_key: HashMap<Kept, Bucket>,
    /// The keys as their windows began, each with the end of that window. The first gives way when there are too many.
    order: VecDeque<(Kept, i64)>,
}

impl Buckets {
    /// Drops the window that began first, unless its key has begun another one since.
    fn drop_first(&mut self) {
        if let Some((key, resets_at)) = self.order.pop_front()
            && self
                .by_key
                .get(&key)
                .is_some_and(|it| it.resets_at == resets_at)
        {
            self.by_key.remove(&key);
        }
    }

    /// The window of a key, which begins now where it has none or its last one has ended.
    fn window(&mut self, key: Kept, window_ms: i64, now: i64) -> &mut Bucket {
        let fresh = Bucket {
            count: 0,
            resets_at: now + window_ms,
        };
        if self.by_key.get(&key).is_none_or(|it| it.resets_at <= now) {
            for _ in 0..DROPPED {
                if self.order.front().is_some_and(|(_, end)| *end <= now) {
                    self.drop_first();
                }
            }
            if self.order.len() >= MOST_KEYS {
                self.drop_first();
            }
            self.order.push_back((key, fresh.resets_at));
            self.by_key.insert(key, fresh);
        }
        self.by_key.entry(key).or_insert(fresh)
    }
}

/// One surface's counts and the rule it has when no policy says otherwise.
#[derive(Debug)]
pub struct Limiter {
    surface: &'static str,
    compiled: Limit,
    buckets: Mutex<Buckets>,
}

impl Limiter {
    pub fn new(surface: &'static str, compiled: Limit) -> Self {
        Self {
            surface,
            compiled,
            buckets: Mutex::default(),
        }
    }

    /// Counts one request of `key` under the rule in force now. When that is one too many, the
    /// seconds until its window ends.
    pub async fn limited(&self, limits: &Limits, key: &str) -> Option<i64> {
        let limit = limits.current(self.surface, self.compiled).await;
        self.waiting(limit, key)
    }

    /// The same for a surface that no policy changes, under the rule it was made with:
    /// `createInMemoryRateLimiter`.
    pub fn limited_as_made(&self, key: &str) -> Option<i64> {
        self.waiting(self.compiled, key)
    }

    /// Whether the next request of `key` would be one too many under the rule it was made with, and counts
    /// none: `peek`.
    pub fn is_used_up(&self, key: &str) -> Option<i64> {
        let decision = self.look(self.compiled, key, now_ms())?;
        decision.limited.then_some(decision.retry_after_seconds)
    }

    /// None for a key without a window.
    fn look(&self, limit: Limit, key: &str, now: i64) -> Option<Decision> {
        let key: Kept = Sha256::digest(key).into();
        let held = self.buckets.lock().unwrap_or_else(PoisonError::into_inner);
        let bucket = held.by_key.get(&key).filter(|it| it.resets_at > now)?;
        Some(Decision {
            limited: !limit.disabled && bucket.count >= limit.max,
            retry_after_seconds: (bucket.resets_at - now + 999) / 1_000,
        })
    }

    fn waiting(&self, limit: Limit, key: &str) -> Option<i64> {
        let decision = self.count(limit, key, now_ms());
        decision.limited.then_some(decision.retry_after_seconds)
    }

    fn count(&self, limit: Limit, key: &str, now: i64) -> Decision {
        if limit.disabled {
            return Decision {
                limited: false,
                retry_after_seconds: 0,
            };
        }
        // Before the lock, so that a long key keeps nobody else waiting.
        let key = Sha256::digest(key).into();
        let mut held = self.buckets.lock().unwrap_or_else(PoisonError::into_inner);
        let bucket = held.window(key, limit.window_ms, now);
        bucket.count = bucket.count.saturating_add(1);
        Decision {
            limited: bucket.count > limit.max,
            retry_after_seconds: (bucket.resets_at - now + 999) / 1_000,
        }
    }
}

struct Document {
    value: Value,
    from: i64,
    until: Option<i64>,
}

#[derive(Default)]
struct Loaded {
    /// The last set that was read. A failed read keeps it.
    documents: Option<Vec<Document>>,
    read_from: Option<Instant>,
    finished: Option<Instant>,
    /// Whether the last read failed.
    has_failed: bool,
}

/// The rate-limit policy as this process last read it, at most once a second. A database that does
/// not answer never lifts a limit: the last set read stays, and before any was read each surface
/// has its compiled rule.
pub struct Limits {
    platform_operations: Pool,
    loaded: tokio::sync::Mutex<Loaded>,
    shared: Mutex<HashMap<&'static str, Arc<Limiter>>>,
    /// Told the age of the set a request was limited by, where it could not be read again.
    stale: Option<fn(Duration)>,
}

impl Limits {
    pub fn new(platform_operations: Pool) -> Self {
        Self {
            platform_operations,
            loaded: tokio::sync::Mutex::default(),
            shared: Mutex::default(),
            stale: None,
        }
    }

    pub fn telling_stale(mut self, tell: fn(Duration)) -> Self {
        self.stale = Some(tell);
        self
    }

    /// The one limiter of a surface in this host, made when it is first asked for. Two contexts that take the
    /// same step for a caller count it together.
    pub fn limiter(&self, surface: &'static str, compiled: Limit) -> Arc<Limiter> {
        let mut shared = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
        let made = || Arc::new(Limiter::new(surface, compiled));
        shared.entry(surface).or_insert_with(made).clone()
    }

    async fn current(&self, surface: &str, compiled: Limit) -> Limit {
        let asked = Instant::now();
        let mut loaded = self.loaded.lock().await;
        let fresh = loaded.read_from.is_some_and(|from| from.elapsed() < FRESH);
        // Those who waited while another asked share its answer, whatever it was.
        let shared = loaded.finished.is_some_and(|finished| finished >= asked);
        if !fresh && !shared {
            let from = Instant::now();
            let read = self.read().await;
            loaded.has_failed = read.is_none();
            if read.is_some() {
                loaded.documents = read;
                loaded.read_from = Some(from);
            }
            loaded.finished = Some(Instant::now());
        }
        if let (true, Some(from), Some(tell)) =
            (!fresh && loaded.has_failed, loaded.read_from, self.stale)
        {
            tell(from.elapsed());
        }
        let now = now_ms();
        let covers = |document: &&Document| {
            document.from <= now && document.until.is_none_or(|until| now < until)
        };
        match loaded
            .documents
            .as_ref()
            .and_then(|all| all.iter().find(covers))
        {
            // A document that cannot be read leaves the compiled rule in force.
            Some(document) => limit(&document.value, surface, compiled).unwrap_or(compiled),
            None => compiled,
        }
    }

    async fn read(&self) -> Option<Vec<Document>> {
        let mut db = self.platform_operations.session().await.ok()?;
        let rows = db.query(ACTIVE, &[(&POLICY, Type::TEXT)]).await.ok()?;
        rows.iter()
            .map(|row| {
                Some(Document {
                    value: row.try_get(0).ok()?,
                    from: row.try_get(1).ok()?,
                    until: row.try_get(2).ok()?,
                })
            })
            .collect()
    }
}

/// `decodeRateLimitPolicyValue` and `applyRateLimitPolicy`. None for a value the first refuses,
/// whichever surface is at fault.
fn limit(value: &Value, surface: &str, compiled: Limit) -> Option<Limit> {
    let value = value.as_object()?;
    let multiplier = match present(value.get("incidentMultiplier")) {
        Some(given) => coerce::number(given).filter(|n| (0.1..=10.0).contains(n))?,
        None => 1.0,
    };
    let mut limit = compiled;
    if let Some(surfaces) = present(value.get("surfaces")) {
        for (name, rule) in surfaces.as_object()? {
            let name = js::trim(name);
            let rule = rule.as_object().filter(|_| !name.is_empty())?;
            let max = whole(rule.get("max"), 1, 1_000_000)?;
            let window = whole(rule.get("windowMs"), 1_000, 86_400_000)?;
            let disabled = present(rule.get("disabled")).map(Value::as_bool);
            if matches!(disabled, Some(None)) {
                return None;
            }
            if name == surface {
                limit = Limit {
                    max: max.unwrap_or(compiled.max),
                    window_ms: window.map_or(compiled.window_ms, i64::from),
                    disabled: disabled.flatten().unwrap_or(compiled.disabled),
                };
            }
        }
    }
    let max = (f64::from(limit.max) / multiplier + 0.5).floor().max(1.0);
    limit.max = max as u32;
    Some(limit)
}

fn present(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| !value.is_null())
}

/// The outer None is a value that is there and is not a whole number in range.
fn whole(value: Option<&Value>, least: u32, most: u32) -> Option<Option<u32>> {
    let Some(value) = present(value) else {
        return Some(None);
    };
    coerce::number(value)
        .filter(|n| n.fract() == 0.0 && (f64::from(least)..=f64::from(most)).contains(n))
        .map(|n| Some(n as u32))
}

fn now_ms() -> i64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const COMPILED: Limit = Limit {
        max: 2,
        window_ms: 10_000,
        disabled: false,
    };

    #[test]
    fn a_key_is_limited_after_its_most_until_its_window_ends() {
        let limiter = Limiter::new("lists.capture", COMPILED);
        let count = |key: &str, now| {
            let decision = limiter.count(COMPILED, key, now);
            (decision.limited, decision.retry_after_seconds)
        };
        assert_eq!(count("a", 1_000), (false, 10));
        assert_eq!(count("a", 1_001), (false, 10));
        assert_eq!(count("a", 2_000), (true, 9));
        assert_eq!(count("b", 2_000), (false, 10));
        assert_eq!(count("a", 10_999), (true, 1));
        assert_eq!(count("a", 11_000), (false, 10));
        let lifted = Limit {
            disabled: true,
            ..COMPILED
        };
        assert!(!limiter.count(lifted, "b", 2_001).limited);
        // A rule that changes counts what was already there.
        let tighter = Limit { max: 1, ..COMPILED };
        assert!(limiter.count(tighter, "b", 2_002).limited);
    }

    #[test]
    fn a_look_says_what_the_next_request_would_meet_and_counts_none() {
        let limiter = Limiter::new("ucp.profile-fetch.ip", COMPILED);
        let look = |limit, now| {
            let decision = limiter.look(limit, "a", now)?;
            Some((decision.limited, decision.retry_after_seconds))
        };
        assert_eq!(look(COMPILED, 0), None);
        for limited in [false, true] {
            limiter.count(COMPILED, "a", 1_000);
            for _ in 0..3 {
                assert_eq!(look(COMPILED, 1_001), Some((limited, 10)));
            }
        }
        let lifted = Limit {
            disabled: true,
            ..COMPILED
        };
        assert_eq!(look(lifted, 1_001), Some((false, 10)));
        assert_eq!(look(COMPILED, 10_999), Some((true, 1)));
        assert_eq!(look(COMPILED, 11_000), None);
        assert_eq!(limiter.is_used_up("b"), None);
    }

    #[test]
    fn the_first_key_counted_gives_way_when_there_are_too_many() {
        let limiter = Limiter::new("lists.capture", COMPILED);
        for key in 0..MOST_KEYS {
            limiter.count(COMPILED, &key.to_string(), 0);
        }
        limiter.count(COMPILED, "0", 1);
        assert!(limiter.count(COMPILED, "0", 2).limited);
        limiter.count(COMPILED, "one more", 3);
        assert!(!limiter.count(COMPILED, "0", 4).limited);
        assert_eq!(held(&limiter), (MOST_KEYS, MOST_KEYS));
    }

    fn held(limiter: &Limiter) -> (usize, usize) {
        let held = limiter.buckets.lock().unwrap();
        (held.by_key.len(), held.order.len())
    }

    #[test]
    fn as_many_keys_as_there_may_be_take_as_much_room_however_long_they_are() {
        let limiter = Limiter::new("lists.capture", COMPILED);
        let long = "x".repeat(1024 * 1024);
        for key in 0..=MOST_KEYS {
            let length = if key % 5_000 == 0 { long.len() } else { 100 };
            let key = format!("{key} {}", &long[..length]);
            assert!(!limiter.count(COMPILED, &key, 0).limited);
        }
        // Two that differ at their end alone are two.
        for (end, limited) in [("a", false), ("a", false), ("b", false), ("a", true)] {
            assert_eq!(
                limiter.count(COMPILED, &format!("{long}{end}"), 0).limited,
                limited
            );
        }
        let held = limiter.buckets.lock().unwrap();
        assert_eq!(held.by_key.len(), MOST_KEYS);
        // A table keeps a byte beside each of its places, and at least an eighth of them empty.
        let places = held.by_key.capacity().div_ceil(7) * 8;
        let bytes = places * (size_of::<(Kept, Bucket)>() + 1)
            + held.order.capacity() * size_of::<(Kept, i64)>();
        assert!(bytes <= 1_500_000, "{bytes}");
    }

    #[test]
    fn a_window_that_ended_is_dropped_as_others_begin() {
        let limiter = Limiter::new("lists.capture", COMPILED);
        let count = |key: &str, now| limiter.count(COMPILED, key, now).limited;
        for key in 0..100 {
            count(&key.to_string(), key);
        }
        // Nothing has ended yet, and to count somebody again begins nothing.
        for _ in 0..5 {
            count("99", 9_999);
        }
        assert_eq!(held(&limiter), (100, 100));
        // Two go for each that comes, and one who comes again has begun anew and stays.
        for (key, left) in [("0", 99), ("a", 98), ("50", 96), ("b", 95)] {
            assert!(!count(key, 20_000));
            assert_eq!(held(&limiter).0, left);
        }
        for key in 0..100 {
            count(&format!("new {key}"), 20_001);
        }
        assert_eq!(held(&limiter), (104, 104));
        for key in ["0", "a", "50", "b"] {
            assert!(!count(key, 20_002));
            assert!(count(key, 20_003));
        }
    }

    #[test]
    fn a_window_that_a_policy_shortened_ends_before_those_it_began_after() {
        let limiter = Limiter::new("lists.capture", COMPILED);
        let shorter = Limit {
            window_ms: 1_000,
            ..COMPILED
        };
        limiter.count(COMPILED, "long", 0);
        for now in 0..5 {
            for limited in [false, false, true] {
                let decision = limiter.count(shorter, "short", now * 1_000);
                assert_eq!(
                    (decision.limited, decision.retry_after_seconds),
                    (limited, 1)
                );
            }
        }
        assert_eq!(held(&limiter), (2, 6));
        limiter.count(shorter, "another", 10_000);
        limiter.count(shorter, "one more", 10_000);
        limiter.count(shorter, "the last", 10_000);
        assert_eq!(held(&limiter), (3, 3));
    }

    #[test]
    fn a_surface_that_no_policy_changes_keeps_the_rule_it_was_made_with() {
        let limiter = Limiter::new("reviews.authoring", COMPILED);
        for _ in 0..2 {
            assert_eq!(limiter.limited_as_made("a"), None);
        }
        assert!(
            limiter
                .limited_as_made("a")
                .is_some_and(|seconds| (1..=10).contains(&seconds))
        );
        assert_eq!(limiter.limited_as_made("b"), None);
    }

    #[test]
    fn a_policy_changes_the_surfaces_it_names_and_every_one_in_an_incident() {
        let of = |value: Value| limit(&value, "lists.capture", COMPILED);
        assert_eq!(of(json!({})), Some(COMPILED));
        assert_eq!(
            of(
                json!({ "surfaces": { " lists.capture ": { "max": "30", "windowMs": 60_000 }, "x": {} } })
            ),
            Some(Limit {
                max: 30,
                window_ms: 60_000,
                disabled: false
            })
        );
        assert_eq!(
            of(
                json!({ "incidentMultiplier": 4, "surfaces": { "lists.capture": { "max": 30, "disabled": true } } })
            ),
            Some(Limit {
                max: 8,
                window_ms: 10_000,
                disabled: true
            })
        );
        assert_eq!(
            of(json!({ "incidentMultiplier": 10 })).map(|limit| limit.max),
            Some(1)
        );
        assert_eq!(
            of(json!({ "incidentMultiplier": 0.1 })).map(|limit| limit.max),
            Some(20)
        );
        for refused in [
            json!([]),
            json!({ "incidentMultiplier": 0 }),
            json!({ "incidentMultiplier": 11 }),
            json!({ "surfaces": [] }),
            json!({ "surfaces": { "": {} } }),
            json!({ "surfaces": { "x": null } }),
            json!({ "surfaces": { "x": { "max": 1.5 } } }),
            json!({ "surfaces": { "x": { "max": 0 } } }),
            json!({ "surfaces": { "x": { "windowMs": 999 } } }),
            json!({ "surfaces": { "x": { "disabled": 1 } } }),
        ] {
            assert_eq!(of(refused.clone()), None, "{refused}");
        }
    }

    #[test]
    fn a_setting_changes_the_rule_of_one_surface_or_lifts_them_all() {
        let of = |settings: &[(&str, &'static str)]| {
            COMPILED.configured("A_B", |name| {
                let mut settings = settings.iter();
                settings
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| *value)
            })
        };
        assert_eq!(of(&[]), COMPILED);
        assert_eq!(
            of(&[
                ("CHASE_SETS_RATE_LIMIT_A_B_MAX", "7.5"),
                ("CHASE_SETS_RATE_LIMIT_A_B_WINDOW_MS", "1e3"),
                ("CHASE_SETS_RATE_LIMIT_A_MAX", "9"),
            ]),
            Limit {
                max: 7,
                window_ms: 1_000,
                disabled: false
            }
        );
        for refused in ["0", "-1", "many", "Infinity", ""] {
            assert_eq!(of(&[("CHASE_SETS_RATE_LIMIT_A_B_MAX", refused)]), COMPILED);
        }
        for (name, value, disabled) in [
            ("CHASE_SETS_RATE_LIMITS_DISABLED", "TRUE", true),
            ("CHASE_SETS_RATE_LIMITS_DISABLED", "0", false),
            ("CHASE_SETS_RATE_LIMIT_A_B_DISABLED", " on ", true),
            ("CHASE_SETS_RATE_LIMIT_A_B_DISABLED", "off", false),
            ("CHASE_SETS_RATE_LIMIT_A_DISABLED", "1", false),
        ] {
            assert_eq!(of(&[(name, value)]).disabled, disabled, "{name}={value}");
        }
    }

    /// Nothing listens there, so every read fails.
    fn unread() -> Limits {
        Limits::new(Pool::new(
            "postgresql://nobody@localhost:1/none",
            chase_sets_event_store::Limits {
                connections: 1,
                idle: Duration::from_secs(1),
                wait: Duration::from_millis(50),
                idle_transaction: None,
            },
        ))
    }

    #[tokio::test]
    async fn two_who_take_the_same_step_count_it_together() {
        let limits = unread();
        let [first, second] = [(); 2].map(|()| limits.limiter("offer.accept", COMPILED));
        let another = limits.limiter("offer.make", COMPILED);
        for limiter in [&first, &second, &another, &another] {
            assert_eq!(limiter.limited_as_made("a"), None);
        }
        assert!(first.limited_as_made("a").is_some());
        assert!(second.limited_as_made("a").is_some());
    }

    static STALE: Mutex<Vec<Duration>> = Mutex::new(Vec::new());

    #[tokio::test]
    async fn a_set_that_cannot_be_read_again_stays_and_its_age_is_told() {
        let limits = unread().telling_stale(|age| STALE.lock().unwrap().push(age));
        // Nothing was ever read, so there is nothing old.
        assert_eq!(limits.current("lists.capture", COMPILED).await, COMPILED);
        assert!(STALE.lock().unwrap().is_empty());
        let ago = Duration::from_secs(5);
        let kept = &limits.loaded;
        let set = |from: Option<Instant>| async move {
            let mut loaded = kept.lock().await;
            loaded.read_from = from;
            loaded.documents = Some(vec![Document {
                value: json!({ "surfaces": { "lists.capture": { "max": 7 } } }),
                from: 0,
                until: None,
            }]);
        };
        set(Instant::now().checked_sub(ago)).await;
        for _ in 0..2 {
            assert_eq!(limits.current("lists.capture", COMPILED).await.max, 7);
        }
        // One that is fresh is not read again.
        set(Some(Instant::now())).await;
        assert_eq!(limits.current("lists.capture", COMPILED).await.max, 7);
        let told = STALE.lock().unwrap();
        assert!(told.len() == 2 && told.iter().all(|age| *age >= ago));
    }

    #[tokio::test]
    async fn a_policy_that_cannot_be_read_leaves_the_compiled_rule() {
        let limits = unread();
        let limiter = Limiter::new("lists.capture", COMPILED);
        for _ in 0..2 {
            assert_eq!(limiter.limited(&limits, "a").await, None);
        }
        assert!(
            limiter
                .limited(&limits, "a")
                .await
                .is_some_and(|seconds| seconds <= 10)
        );
    }
}
