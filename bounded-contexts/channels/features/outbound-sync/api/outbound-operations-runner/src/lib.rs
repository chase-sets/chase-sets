//! The native form of Channels' `channels.outbound-operations` lanes
//! (`createChannelsOutboundRunners` in `support/runtime-support/worker-jobs.ts`):
//! each pass recovers expired claims, asks for the Live exports that are due,
//! then claims the next inline operations under the provider's budget and holds,
//! asks eBay, and settles what it said.
//!
//! The decisions the lane makes are here, apart from the database: the budget
//! policy, the kill switch and holds, the provider registry, the rejection rules
//! and the incumbent's statements. `postgres` runs them. See the README for what
//! is left out.
use serde_json::Value;

pub mod admission;
#[cfg(feature = "ebay")]
pub mod attempt;
#[cfg(all(test, feature = "ebay"))]
mod attempt_tests;
pub mod bound;
#[cfg(test)]
mod bound_tests;
pub mod budget;
pub mod claim;
#[cfg(test)]
mod claim_tests;
pub mod holds;
pub mod live_export;
#[cfg(test)]
mod live_export_tests;
#[cfg(feature = "ebay")]
pub mod offer;
#[cfg(all(test, feature = "native-postgres"))]
mod pass_tests;
#[cfg(feature = "runs")]
pub mod postgres;
#[cfg(feature = "ebay")]
pub mod refusal;
#[cfg(all(test, feature = "ebay"))]
mod refusal_tests;
pub mod report;
#[cfg(test)]
mod report_tests;
pub mod settle;
pub mod sql;
pub mod stock;
#[cfg(test)]
mod tests;
pub mod write_back;
#[cfg(test)]
mod write_back_tests;

/// The workflow whose lanes this is. Each lane's runner is
/// `job:channels.outbound-operations.lane-<n>`, and its lease `job:<runner>`.
pub const WORKFLOW: &str = "channels.outbound-operations";
/// The lanes a worker may list, in order: `CHANNELS_OUTBOUND_OPERATION_LANE_COUNT`
/// lanes from the first. One by default.
pub const LANES: [&str; 4] = [
    "job:channels.outbound-operations.lane-1",
    "job:channels.outbound-operations.lane-2",
    "job:channels.outbound-operations.lane-3",
    "job:channels.outbound-operations.lane-4",
];
/// How many operations one claim takes at most, configuration blocks
/// included, and how many expired inline attempts one recovery ends.
pub const CLAIM_LIMIT: usize = 64;

/// `Number.isSafeInteger` of a JSON number: whole, and within 2^53 - 1.
pub fn safe_integer(value: &Value) -> Option<i64> {
    const LIMIT: i64 = (1 << 53) - 1;
    if let Some(whole) = value.as_i64() {
        return (-LIMIT..=LIMIT).contains(&whole).then_some(whole);
    }
    let number = value.as_f64()?;
    let whole = number.is_finite() && number.fract() == 0.0 && number.abs() <= LIMIT as f64;
    whole.then_some(number as i64)
}

/// The claim owner the incumbent records: `<workerId>:<laneName>`, at most 512
/// UTF-16 units and never empty.
pub fn claim_owner(worker: &str, lane: &str) -> Option<String> {
    let owner = format!("{worker}:{lane}");
    let units = owner.encode_utf16().count();
    (1..=512).contains(&units).then_some(owner)
}
