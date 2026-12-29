//! Channels' reaction to a closed Chase Sets account: it ends every channel
//! Connection of the account and deletes what must not outlive it. No bootstrap,
//! readiness or serving change. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod tcgplayer;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "channels.channel-account-closure";
pub const PROJECTION: &str = "channel-account-closure";
pub const CHECKPOINT: &str = "channel-account-closure:identity:v1";
pub const LEASE: &str = "projection-group:channels.channel-account-closure";
pub const CLOSED: &str = "identity.account.closed";
pub const EVENT_TYPES: [&str; 1] = [CLOSED];
/// The group owns no table: what it removes belongs to other features. Its reset is
/// replay-only.
pub const OWNED_TABLES: &[&str] = &[];
/// `extractIdFromStreamId(event.streamId, "identity.account-")`.
pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "channels",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    // A large shop's data is deleted in steps of thousands of rows.
    statement_seconds: NonZeroU32::new(15).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(60),
    rejected: "channel account closure rejected",
    interrupted: "channel account closure transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The handler throws: a stream without the account prefix, or one whose account
    /// is not an id (`assertOpaqueId`). Its strict-per-stream policy quarantines the
    /// stream, and so does this port.
    Poison,
}

/// The account a stored fact closes, or `None` for another type. Nothing in the
/// payload is read.
pub fn closed_account(row: &Fact) -> Result<Option<&str>, Stop> {
    if row.kind != CLOSED {
        return Ok(None);
    }
    if !row.payload.is_object() {
        return Err(Stop::Data);
    }
    row.stream
        .strip_prefix(ACCOUNT_STREAM_PREFIX)
        .filter(|account| (1..=128).contains(&account.chars().count()))
        .map(Some)
        .ok_or(Stop::Poison)
}
