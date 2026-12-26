//! When a credential is refreshed, and how often one that cannot be is tried again
//! (`domain/credential-maintenance.ts`). Every time is in milliseconds.
use chase_sets_channels_connection_health_runner::health::{Outcome, Reason, State, health_digest};
use chase_sets_channels_ebay::TokenSet;
use serde_json::json;

/// `ebayMaintenanceRevision`, which the work of every attempt is named with.
pub const REVISION: &str = "channels.ebay-credential-maintenance/v1";
/// How often the job runs.
pub const SWEEP: i64 = 450_000;
/// How long before an access token ends it is refreshed.
pub const LEAD: i64 = 1_800_000;
/// How long to wait after each attempt that failed.
pub const BACKOFF: [i64; 5] = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000];
/// The most attempts at one refresh: the first, and one after each wait.
pub const ATTEMPTS: i32 = 6;

/// When tokens that were never refreshed are due, which may be over. None for those
/// that end before a run could come by in time (`admitsCredentialLifetime`).
pub fn first_due(tokens: &TokenSet) -> Option<i64> {
    let (issued, ends) = tokens.access()?;
    (ends - issued > LEAD + SWEEP).then_some(ends - LEAD)
}

/// When tokens that came just now are due (`credentialDueAt`). None for those that would
/// be at once as well.
pub fn next_due(tokens: &TokenSet, now: i64) -> Option<i64> {
    first_due(tokens).filter(|due| *due > now)
}

/// When an attempt that failed at `now` is followed by another. None after the last.
pub fn again(attempt: i32, now: i64) -> Option<i64> {
    let before = usize::try_from(attempt).ok()?.checked_sub(1)?;
    BACKOFF.get(before).map(|wait| now + wait)
}

/// One attempt at one refresh of a credential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attempt {
    pub connection: String,
    pub account: String,
    /// The tokens it is made with (`token_generation`).
    pub generation: i64,
    /// Which refresh of those tokens it is (`schedule_generation`).
    pub cycle: i64,
    pub number: i32,
}

impl Attempt {
    /// The reason of a Connection's health that it reports on.
    pub const REASON: &str = "credential";

    /// The name health knows this refresh by, whichever attempt it is.
    pub fn work(&self) -> String {
        health_digest(&json!([
            "ebay-credential-refresh",
            self.connection,
            self.generation,
            REVISION,
            self.cycle,
        ]))
    }

    /// What it names as having failed. A new failure after a recovery is another one;
    /// retries, and the success that ends them, keep the name.
    pub fn fingerprint(&self, previous: Option<&Reason>, outcome: Outcome) -> String {
        match previous {
            Some(reason) if outcome == Outcome::Success || reason.state != State::Closed => {
                reason.fingerprint.clone()
            }
            _ => health_digest(&json!([
                "ebay-credential-reason",
                self.connection,
                previous.map_or(0, |reason| reason.generation) + 1,
            ])),
        }
    }
}
