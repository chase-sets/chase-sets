//! When a seller's setup is checked, and what one check is known by
//! (`domain/setup-reconciliation.ts`). Every time is in milliseconds.
use chase_sets_channels_connection_health_runner::health::{Outcome, health_digest};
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

/// What a check came to (`SellerSetupResult`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Found {
    /// eBay has all of it as it was when the seller chose it.
    Current,
    /// Something is gone or was changed at eBay, so the seller has to look.
    Changed,
    /// eBay did not say, or not all of it.
    Unknown,
}

impl Found {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Changed => "attention-required",
            Self::Unknown => "unknown",
        }
    }

    pub fn outcome(self) -> Outcome {
        match self {
            Self::Current => Outcome::Success,
            Self::Changed | Self::Unknown => Outcome::Failure,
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

    /// `ChannelSellerSetupEligibility`
    pub fn eligibility(&self, found: Found, at: &str) -> Value {
        json!({
            "schemaVersion": "ChannelSellerSetupEligibility/v1",
            "connectionId": self.connection,
            "setupGeneration": self.setup,
            "scheduleGeneration": self.cycle,
            "result": found.as_str(),
            "eligible": found == Found::Current,
            "observedAt": at,
        })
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

    /// What it names as having failed: a Connection's setup, whichever choice it is.
    pub fn fingerprint(&self) -> String {
        health_digest(&json!(["ebay-seller-setup", self.connection]))
    }
}
