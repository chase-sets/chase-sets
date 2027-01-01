//! How often one address may ask where a signup stands, tell what one sells, and tell what a visitor
//! did, and press the button that stops the waitlist's emails: `createInMemoryRateLimiter` by
//! `Call::address`. Each is counted apart. No policy changes the
//! limits, and each process counts for itself.

use chase_sets_api_mounts::{Limit, Limiter};

/// `REFERRAL_SUMMARY_RATE_LIMIT_MAX`
pub const ASKED: u32 = 60;
/// `ANALYTICS_RATE_LIMIT_MAX`
pub const DONE: u32 = 300;
/// Of `waitlistEmailChoiceRateLimiter`: a mail provider presses the button for many from one address.
pub const CHOSEN: u32 = 300;
/// `RATE_LIMIT_WINDOW_MS`, and `ANALYTICS_RATE_LIMIT_WINDOW_MS`
pub const WINDOW_MS: i64 = 600_000;

#[derive(Debug)]
pub struct Addresses(Limiter);

impl Addresses {
    /// Each address may do it this often.
    pub fn up_to(max: u32) -> Self {
        let limit = Limit {
            max,
            window_ms: WINDOW_MS,
            disabled: false,
        };
        Self(Limiter::new("public-presence.addresses", limit))
    }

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
        let addresses = Addresses::up_to(ASKED);
        for _ in 0..60 {
            assert!(!addresses.is_over("a"));
        }
        assert!(addresses.is_over("a"));
        assert!(!addresses.is_over("b"));
        // The two are counted apart.
        assert!(!Addresses::up_to(ASKED).is_over("a"));
    }
}
