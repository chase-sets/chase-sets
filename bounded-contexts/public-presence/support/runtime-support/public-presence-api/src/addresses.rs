//! How often one address may ask where a signup stands, and how often it may tell what one sells:
//! `createInMemoryRateLimiter` with `publicClientRequestKey`. The two are counted apart. No policy
//! changes the limit, and each process counts for itself.

use chase_sets_api_mounts::{Call, Limit, Limiter};
use chase_sets_projection_runner::js;

/// `REFERRAL_SUMMARY_RATE_LIMIT_MAX` and `RATE_LIMIT_WINDOW_MS`
const LIMIT: Limit = Limit {
    max: 60,
    window_ms: 600_000,
    disabled: false,
};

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

#[derive(Debug)]
pub struct Addresses(Limiter);

impl Default for Addresses {
    fn default() -> Self {
        Self(Limiter::new("public-presence.addresses", LIMIT))
    }
}

impl Addresses {
    /// Counts one request, and tells whether it is one too many.
    pub fn is_over(&self, address: &str) -> bool {
        self.0.limited_as_made(address).is_some()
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
    fn an_address_may_ask_as_often_as_the_limit_says() {
        let addresses = Addresses::default();
        for _ in 0..60 {
            assert!(!addresses.is_over("a"));
        }
        assert!(addresses.is_over("a"));
        assert!(!addresses.is_over("b"));
        // The two are counted apart.
        assert!(!Addresses::default().is_over("a"));
    }
}
