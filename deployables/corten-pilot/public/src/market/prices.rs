//! Only anonymous Pricing reads are shared. The document, including its theme, is always private.
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};

use tokio::sync::OnceCell;

use crate::api::{ApiError, MarketPage};

const PAGE_LIMIT: usize = 512;
const PAYLOAD_BYTES: usize = 8 * 1024 * 1024;
const MISS_LIFE: Duration = Duration::from_secs(30);

type Read = Result<Option<Arc<MarketPage>>, Arc<ApiError>>;

#[derive(Default)]
pub struct Prices(Mutex<Cache>);

#[derive(Default)]
struct Cache {
    pages: VecDeque<Entry>,
    missing: VecDeque<(Box<str>, Instant)>,
    pending: HashMap<Box<str>, Weak<OnceCell<Read>>>,
}

struct Entry {
    slug: Box<str>,
    page: Arc<MarketPage>,
    bytes: usize,
    expires: Instant,
}

impl Prices {
    pub(super) async fn read(&self, slug: &str, fetch: impl Future<Output = Result<Option<MarketPage>, ApiError>>) -> Read {
        let fetch = async { fetch.await.map(|page| page.map(Arc::new)).map_err(Arc::new) };
        let pending = {
            let mut cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(page) = cache.hit(slug, Instant::now()) {
                return Ok(page);
            }
            cache.flight(slug)
        };
        let Some(pending) = pending else {
            return fetch.await;
        };
        // No cache lock across I/O. If the first visitor leaves, another waiter can run
        // its own read; a cancelled flight with no waiters keeps no result or task alive.
        let mut own = Some(fetch);
        let answer = pending
            .get_or_init(|| async {
                let answer = own.take().expect("a caller initializes at most once").await;
                let entry = answer.as_ref().ok().and_then(Option::as_ref).and_then(|page| Entry::new(slug, page));
                let mut cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
                cache.pending.remove(slug);
                if let Some(entry) = entry {
                    cache.insert(entry);
                } else if let Ok(None) = &answer {
                    cache.missing.push_front((slug.into(), Instant::now() + MISS_LIFE));
                    cache.missing.truncate(64);
                }
                answer
            })
            .await;
        // Pricing's cache policy is known only after the read. A joined caller
        // still has its own unpolled request if the first reply forbids reuse.
        if let (Some(fetch), Ok(Some(page))) = (own, answer)
            && page.shared == Some(Duration::ZERO)
        {
            return fetch.await;
        }
        answer.clone()
    }
}

impl Cache {
    fn hit(&mut self, slug: &str, now: Instant) -> Option<Option<Arc<MarketPage>>> {
        if let Some(i) = self.pages.iter().position(|entry| &*entry.slug == slug) {
            let entry = self.pages.remove(i)?;
            if entry.expires > now {
                let page = entry.page.clone();
                self.pages.push_front(entry);
                return Some(Some(page));
            }
        }
        self.missing.iter().any(|(key, until)| &**key == slug && *until > now).then_some(None)
    }

    fn flight(&mut self, slug: &str) -> Option<Arc<OnceCell<Read>>> {
        if let Some(pending) = self.pending.get(slug).and_then(Weak::upgrade) {
            return Some(pending);
        }
        self.pending.retain(|_, weak| weak.strong_count() != 0);
        if self.pending.len() >= PAGE_LIMIT || slug.len() > 256 {
            return None;
        }
        let pending = Arc::new(OnceCell::new());
        self.pending.insert(slug.into(), Arc::downgrade(&pending));
        Some(pending)
    }

    fn insert(&mut self, entry: Entry) {
        let now = Instant::now();
        let mut remaining = PAYLOAD_BYTES;
        self.pages.push_front(entry);
        self.pages.retain(|page| {
            if page.expires <= now || page.bytes > remaining {
                return false;
            }
            remaining -= page.bytes;
            true
        });
        self.pages.truncate(PAGE_LIMIT);
    }
}

impl Entry {
    fn new(slug: &str, page: &Arc<MarketPage>) -> Option<Self> {
        let life = page.shared.unwrap_or(Duration::from_secs(86_400));
        let bytes = slug.len() + retained_bytes(page);
        if life.is_zero() || bytes > PAYLOAD_BYTES {
            return None;
        }
        Some(Self { slug: slug.into(), page: page.clone(), bytes, expires: Instant::now() + life })
    }
}

// Count the typed payload including spare vector capacity, not just the size of its
// JSON on the wire. The separate entry limit bounds keys and bookkeeping overhead.
fn retained_bytes(page: &MarketPage) -> usize {
    fn text(value: &Option<String>) -> usize {
        value.as_ref().map_or(0, String::capacity)
    }
    fn buffer<T>(values: &Vec<T>) -> usize {
        values.capacity() * size_of::<T>()
    }
    let mut bytes = size_of::<MarketPage>()
        + page.slug.capacity()
        + page.title.capacity()
        + text(&page.subtitle)
        + buffer(&page.series)
        + buffer(&page.aggregates)
        + buffer(&page.live_asks);
    if let Some(state) = &page.market_state {
        bytes += text(&state.min_ask_amount);
    }
    for point in &page.series {
        bytes += point.day.capacity()
            + text(&point.currency_code)
            + text(&point.last_price_amount)
            + text(&point.min_price_amount)
            + text(&point.max_price_amount)
            + text(&point.median_price_amount);
    }
    for aggregate in &page.aggregates {
        bytes += aggregate.currency_code.capacity()
            + text(&aggregate.last_sold_at)
            + text(&aggregate.last_sold_price_amount)
            + text(&aggregate.median_price30d)
            + text(&aggregate.median_price90d)
            + text(&aggregate.sell_through_rate);
    }
    for ask in &page.live_asks {
        bytes += ask.currency_code.capacity() + ask.min_ask_amount.capacity();
    }
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::shared_lifetime;
    use corten::http::{HeaderMap, header};

    fn page(slug: &str, capacity: usize) -> Arc<MarketPage> {
        let mut page: MarketPage = serde_json::from_value(serde_json::json!({ "slug": slug, "title": slug })).unwrap();
        page.subtitle = Some(String::with_capacity(capacity));
        Arc::new(page)
    }

    #[test]
    fn a_dropped_flight_leaves_no_permanent_reservation() {
        let mut cache = Cache::default();
        let first = cache.flight("a").unwrap();
        let waiter = cache.flight("a").unwrap();
        assert!(Arc::ptr_eq(&first, &waiter));
        drop(first);
        drop(waiter);
        let next = cache.flight("b").unwrap();
        assert!(!cache.pending.contains_key("a"));
        assert!(!next.initialized());
    }

    #[tokio::test]
    async fn a_non_shareable_response_is_only_used_by_its_own_request() {
        let prices = Prices::default();
        let fetch = |value| async move {
            tokio::task::yield_now().await;
            let mut item = page(value, 0);
            Arc::make_mut(&mut item).shared = Some(Duration::ZERO);
            Ok(Some(Arc::unwrap_or_clone(item)))
        };
        let (first, second) = tokio::join!(prices.read("same", fetch("a")), prices.read("same", fetch("b")));
        assert_eq!(first.unwrap().unwrap().title, "a");
        assert_eq!(second.unwrap().unwrap().title, "b");
        assert_eq!(prices.read("same", fetch("c")).await.unwrap().unwrap().title, "c");
    }

    #[test]
    fn a_price_expires_at_its_policy_limit_and_a_miss_expires_separately() {
        let mut cache = Cache::default();
        let mut value = page("a", 0);
        Arc::make_mut(&mut value).shared = Some(Duration::from_secs(90));
        let before = Instant::now();
        let entry = Entry::new("a", &value).unwrap();
        let expires = entry.expires;
        assert!(expires >= before + Duration::from_secs(90));
        assert!(expires <= Instant::now() + Duration::from_secs(90));
        cache.insert(entry);
        cache.missing.push_front(("missing".into(), before + MISS_LIFE));
        assert!(matches!(cache.hit("missing", before), Some(None)));
        assert!(cache.hit("missing", before + MISS_LIFE).is_none());
        assert!(matches!(cache.hit("a", before + MISS_LIFE), Some(Some(_))));
        assert!(cache.hit("a", expires).is_none());
    }

    #[test]
    fn explicit_restrictions_never_receive_the_default_lifetime() {
        let mut headers = HeaderMap::new();
        assert_eq!(shared_lifetime(&headers), None);
        for value in ["s-maxage=0", "s-maxage=oops", "private, s-maxage=60", "no-cache", "no-store"] {
            headers.insert(header::CACHE_CONTROL, value.parse().unwrap());
            assert_eq!(shared_lifetime(&headers), Some(Duration::ZERO));
        }
        headers.insert(header::CACHE_CONTROL, "public, max-age=60, s-maxage=30".parse().unwrap());
        assert_eq!(shared_lifetime(&headers), Some(Duration::from_secs(30)));
        headers.append(header::CACHE_CONTROL, "no-store".parse().unwrap());
        assert_eq!(shared_lifetime(&headers), Some(Duration::ZERO));
    }

    #[test]
    fn a_large_history_cannot_displace_the_entire_cache() {
        let mut cache = Cache::default();
        for slug in ["a", "b"] {
            cache.insert(Entry::new(slug, &page(slug, PAYLOAD_BYTES / 3)).unwrap());
        }
        assert!(cache.hit("a", Instant::now()).is_some());
        cache.insert(Entry::new("c", &page("c", PAYLOAD_BYTES / 3)).unwrap());
        assert!(Entry::new("huge", &page("huge", PAYLOAD_BYTES)).is_none());
        assert!(cache.hit("a", Instant::now()).is_some());
        assert!(cache.hit("b", Instant::now()).is_none());
        assert!(cache.hit("c", Instant::now()).is_some());
    }
}
