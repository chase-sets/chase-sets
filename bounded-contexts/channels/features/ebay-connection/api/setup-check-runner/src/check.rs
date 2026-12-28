//! When a seller's setup is checked, and what one check is known by
//! (`domain/setup-reconciliation.ts`). Every time is in milliseconds.
use crate::problems::Problem;
use chase_sets_channels_connection_health_runner::health::{Outcome, Reason, State, health_digest};
use serde_json::{Value, json};

/// The policy whose revision every check names.
pub const POLICY: &str = "channels.ebay-seller-setup-reconciliation";
/// The one value it may have.
pub const RULES: &str =
    r#"{"cadenceSeconds":86400,"maxAttempts":5,"retryBackoffSeconds":[60,300,1800,7200]}"#;
/// How long after a check the next is due.
pub const CADENCE: i64 = 86_400_000;
/// How long to wait after each attempt that came to nothing.
pub const BACKOFF: [i64; 4] = [60_000, 300_000, 1_800_000, 7_200_000];
/// The most attempts at one check: the first, and one after each wait.
pub const ATTEMPTS: i32 = 5;
/// The reason of a Connection's health that a check reports on.
pub const REASON: &str = "seller-setup";
/// The version of what a check records.
pub const ELIGIBILITY: &str = "ChannelSellerSetupEligibility/v1";
/// Every `Found` as it is recorded.
pub const RESULTS: [&str; 3] = ["current", "attention-required", "unknown"];

/// What a check came to (`SellerSetupResult`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Found {
    /// eBay takes listings with all of it.
    Current,
    /// It does not with some of it, so the seller has to look.
    Broken,
    /// eBay did not say, or not all of it.
    Unknown,
}

impl Found {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Broken => "attention-required",
            Self::Unknown => "unknown",
        }
    }
}

/// One attempt at one check of a setup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Check {
    pub connection: String,
    /// Which of the seller's choices it is about (`setup_generation`).
    pub setup: i64,
    /// Which check of that setup it is (`schedule_generation`).
    pub cycle: i64,
    /// The policy it is made under.
    pub revision: String,
    pub attempt: i32,
}

/// What follows an attempt that is over (`sellerSetupNextSchedule`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Next {
    pub cycle: i64,
    pub attempt: i32,
    pub due: i64,
}

impl Check {
    pub fn next(&self, found: Found, now: i64) -> Next {
        let before = usize::try_from(self.attempt - 1).ok();
        match before.and_then(|before| BACKOFF.get(before)) {
            Some(wait) if found == Found::Unknown => Next {
                cycle: self.cycle,
                attempt: self.attempt,
                due: now + wait,
            },
            _ => Next {
                cycle: self.cycle + 1,
                attempt: 0,
                due: now + CADENCE,
            },
        }
    }

    /// `ChannelSellerSetupEligibility`, with the problems that stand.
    pub fn eligibility(&self, found: Found, problems: &[Problem], at: &str) -> Value {
        let mut fact = json!({
            "schemaVersion": ELIGIBILITY,
            "connectionId": self.connection,
            "setupGeneration": self.setup,
            "scheduleGeneration": self.cycle,
            "result": found.as_str(),
            "eligible": found == Found::Current,
            "observedAt": at,
        });
        if !problems.is_empty() {
            fact["problems"] = problems.iter().map(Problem::stored).collect();
        }
        fact
    }

    /// The name health knows this check by, whichever attempt it is.
    pub fn work(&self) -> String {
        health_digest(&json!([
            "ebay-seller-setup",
            self.connection,
            self.setup,
            self.revision,
            self.cycle,
        ]))
    }

    /// What health is told, which knows this much of the setup already, and the name of what
    /// it is about (`setupHealthAnswer`). Nothing where eBay did not say, which is no fault
    /// of the setup, nor of a problem it was told of: health pauses a Connection after
    /// repeated failures, and a problem stops only new listings. One that starts after
    /// another was over has a name of its own.
    pub fn told(&self, found: Found, known: Option<&Reason>) -> Option<(Outcome, String)> {
        match found {
            Found::Unknown => None,
            Found::Current => {
                let known = known.map(|known| known.fingerprint.clone());
                let named = || health_digest(&json!(["ebay-seller-setup", self.connection]));
                Some((Outcome::Success, known.unwrap_or_else(named)))
            }
            Found::Broken if known.is_some_and(|known| known.state != State::Closed) => None,
            Found::Broken => {
                let named = json!(["ebay-seller-setup", self.connection, self.work()]);
                Some((Outcome::Failure, health_digest(&named)))
            }
        }
    }
}
