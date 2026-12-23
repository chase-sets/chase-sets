//! Settlement's two wallet sweeps as leased scheduled jobs: one returns the
//! credit an expired spend hold reserved, the other makes a seller's pending
//! proceeds available once their clearance window has passed. See the README for
//! what differs from the incumbent.
use chase_sets_projection_runner::Fact;
use chase_sets_settlement_clearance_window::{ClearancePolicy, decode};
use chase_sets_settlement_fulfillment_source_runner::{
    Stop,
    wallet::{Event, Wallet},
};
use serde_json::Value;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// The most rows either sweep reads, as the worker asks (`limit: 500`).
pub const LIMIT: i64 = 500;

/// `decodeValue` of the clearance policy document in force, or the launch
/// policy with none.
pub fn clearance(document: Option<Value>) -> Result<ClearancePolicy, Stop> {
    match document {
        Some(value) => decode(value).map_err(|_| Stop::Poison),
        None => Ok(ClearancePolicy::launch()),
    }
}

/// `ReleaseSpendHold` of an expired hold over its wallet's whole stream.
pub fn expire(history: &[Fact], hold: &str, now: &Value) -> Result<Vec<Event>, Stop> {
    let released = Wallet::fold(history)?.release(hold, "expired", Some(now))?;
    Ok(released.into_iter().collect())
}

/// `MarkLedgerEntryAvailable` of a matured entry over its wallet's whole stream.
pub fn mature(history: &[Fact], entry: &str, now: &Value) -> Result<Vec<Event>, Stop> {
    Wallet::fold(history)?.clear(entry, Some(now))
}
