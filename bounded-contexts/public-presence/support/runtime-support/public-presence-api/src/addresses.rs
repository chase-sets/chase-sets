//! How often one address may ask where a signup stands, and how often it may tell what one sells:
//! `createInMemoryRateLimiter` by `Call::address`. The two are counted apart. No policy
//! changes the limit, and each process counts for itself.

use chase_sets_api_mounts::{Limit, Limiter};

/// `REFERRAL_SUMMARY_RATE_LIMIT_MAX` and `RATE_LIMIT_WINDOW_MS`
const LIMIT: Limit = Limit {
    max: 60,
    window_ms: 600_000,
    disabled: false,
};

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
