//! How often one address may ask where a signup stands, and how often it may tell what one sells:
//! `createInMemoryRateLimiter` with `publicClientRequestKey`. The two are counted apart. No policy
//! changes the limit, and each process counts for itself.

use chase_sets_api_mounts::Call;
use chase_sets_projection_runner::js;
use std::{
    collections::{HashMap, VecDeque},
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

/// `REFERRAL_SUMMARY_RATE_LIMIT_MAX` and `RATE_LIMIT_WINDOW_MS`
const MOST: u32 = 60;
const WINDOW: Duration = Duration::from_secs(600);
/// `maxBuckets`
const ADDRESSES: usize = 10_000;

/// The address a request says it comes from.
pub fn of(call: &Call) -> String {
    let named = |name| {
        let header = call.header(name)?;
        let first = header.split(',').next().unwrap_or_default();
        let whole = if name == "x-forwarded-for" {
            first
        } else {
            &header
        };
        let address = js::trim(whole);
        (!address.is_empty()).then(|| address.to_owned())
    };
    let mut names = ["x-forwarded-for", "cf-connecting-ip", "x-real-ip"].into_iter();
    names.find_map(named).unwrap_or_else(|| "local".into())
}

#[derive(Debug, Default)]
struct Held {
    /// How often each address asked since its window began.
    by_address: HashMap<String, (u32, Instant)>,
    /// The addresses as they were first counted. The first gives way when there are too many.
    order: VecDeque<String>,
}

#[derive(Debug, Default)]
pub struct Addresses(Mutex<Held>);

impl Addresses {
    /// Counts one request, and tells whether it is one too many.
    pub fn is_over(&self, address: &str) -> bool {
        self.count(address, Instant::now()) > MOST
    }

    fn count(&self, address: &str, now: Instant) -> u32 {
        let mut held = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let Held { by_address, order } = &mut *held;
        if !by_address.contains_key(address) {
            if by_address.len() >= ADDRESSES
                && let Some(first) = order.pop_front()
            {
                by_address.remove(&first);
            }
            order.push_back(address.to_owned());
        }
        let (count, since) = by_address.entry(address.to_owned()).or_insert((0, now));
        if now.duration_since(*since) >= WINDOW {
            (*count, *since) = (0, now);
        }
        *count = count.saturating_add(1);
        *count
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Commits, Params, Query};
    use http::{HeaderMap, HeaderValue};

    #[test]
    fn an_address_is_the_first_one_named() {
        for (headers, address) in [
            (&[][..], "local"),
            (&[("x-forwarded-for", " 192.0.2.1 , 10.0.0.1")], "192.0.2.1"),
            (
                &[
                    ("x-forwarded-for", " , 10.0.0.1"),
                    ("x-real-ip", "192.0.2.4"),
                ],
                "192.0.2.4",
            ),
            (
                &[
                    ("x-real-ip", "192.0.2.4"),
                    ("cf-connecting-ip", " 192.0.2.3 "),
                ],
                "192.0.2.3",
            ),
            (&[("cf-connecting-ip", "a,b")], "a,b"),
            (&[("x-real-ip", " ")], "local"),
        ] {
            let headers = headers
                .iter()
                .map(|&(name, value)| (name.parse().unwrap(), HeaderValue::from_static(value)));
            let call = Call {
                caller: None,
                params: Params::default(),
                query: Query::parse(None),
                headers: headers.collect::<HeaderMap>(),
                body: Body::empty(),
                trace: None,
                commits: Commits::default(),
            };
            assert_eq!(of(&call), address);
        }
    }

    #[test]
    fn an_address_is_counted_until_its_window_ends() {
        let addresses = Addresses::default();
        let start = Instant::now();
        let last = WINDOW - Duration::from_millis(1);
        for (address, after, count) in [
            ("a", Duration::ZERO, 1),
            ("a", last, 2),
            ("b", last, 1),
            ("a", WINDOW, 1),
            ("b", WINDOW, 2),
        ] {
            assert_eq!(addresses.count(address, start + after), count);
        }
    }

    #[test]
    fn the_address_counted_first_gives_way_when_there_are_too_many() {
        let addresses = Addresses::default();
        let now = Instant::now();
        for one in 0..ADDRESSES {
            assert_eq!(addresses.count(&one.to_string(), now), 1);
        }
        assert_eq!(addresses.count("0", now), 2);
        assert_eq!(addresses.count("one more", now), 1);
        assert_eq!(addresses.count("1", now), 2);
        assert_eq!(addresses.count("0", now), 1);
        assert_eq!(addresses.count("1", now), 1);
        assert_eq!(addresses.0.lock().unwrap().by_address.len(), ADDRESSES);
    }
}
