//! A bounded cache for typed, anonymous reads that are safe to reuse briefly.
//!
//! This is not a page cache. It stores only a public read model, so the current request still
//! renders its own layout and viewer state. Callers must gate it before reading or writing: never
//! put account, cart, checkout, pricing, mutation, or cookie-bearing answers here.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const TTL: Duration = Duration::from_secs(15);
const MAX_ENTRIES: usize = 64;
const MAX_KEY_BYTES: usize = 2048;

struct Entry<T> {
    saved_at: Instant,
    value: T,
}

struct State<T> {
    entries: HashMap<String, Entry<T>>,
}

/// A process-local cache for a typed public read model.
#[derive(Clone)]
pub(crate) struct PublicReadCache<T> {
    state: Arc<Mutex<State<T>>>,
}

impl<T> Default for PublicReadCache<T> {
    fn default() -> Self {
        Self { state: Arc::new(Mutex::new(State { entries: HashMap::new() })) }
    }
}

impl<T: Clone> PublicReadCache<T> {
    pub(crate) fn get(&self, key: &str) -> Option<T> {
        self.get_at(key, Instant::now())
    }

    pub(crate) fn insert(&self, key: &str, value: T) {
        self.insert_at(key, value, Instant::now());
    }

    fn get_at(&self, key: &str, now: Instant) -> Option<T> {
        if key.len() > MAX_KEY_BYTES {
            return None;
        }
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let expired = state.entries.get(key).is_some_and(|entry| now.duration_since(entry.saved_at) >= TTL);
        if expired {
            state.entries.remove(key);
            return None;
        }
        state.entries.get(key).map(|entry| entry.value.clone())
    }

    fn insert_at(&self, key: &str, value: T, now: Instant) {
        if key.len() > MAX_KEY_BYTES {
            return;
        }
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.entries.retain(|_, entry| now.duration_since(entry.saved_at) < TTL);
        if state.entries.len() >= MAX_ENTRIES
            && !state.entries.contains_key(key)
            && let Some(oldest) = state.entries.iter().min_by_key(|(_, entry)| entry.saved_at).map(|(key, _)| key.clone())
        {
            state.entries.remove(&oldest);
        }
        state.entries.insert(key.to_owned(), Entry { saved_at: now, value });
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_ENTRIES, MAX_KEY_BYTES, PublicReadCache, TTL};
    use std::time::{Duration, Instant};

    #[test]
    fn entries_expire_and_long_keys_are_not_stored() {
        let cache = PublicReadCache::default();
        let at = Instant::now();
        cache.insert_at("search", 7, at);
        assert_eq!(cache.get_at("search", at + TTL - Duration::from_millis(1)), Some(7));
        assert_eq!(cache.get_at("search", at + TTL), None);

        let long = "x".repeat(MAX_KEY_BYTES + 1);
        cache.insert_at(&long, 9, at);
        assert_eq!(cache.get_at(&long, at), None);
    }

    #[test]
    fn newest_entries_replace_oldest_once_the_bound_is_reached() {
        let cache = PublicReadCache::default();
        let at = Instant::now();
        for index in 0..MAX_ENTRIES {
            cache.insert_at(&index.to_string(), index, at + Duration::from_millis(index as u64));
        }
        cache.insert_at("new", 99, at + Duration::from_secs(1));
        assert_eq!(cache.get_at("new", at + Duration::from_secs(1)), Some(99));
        assert_eq!(cache.get_at("0", at + Duration::from_secs(1)), None);
        assert_eq!(cache.get_at("63", at + Duration::from_secs(1)), Some(63));
    }
}
