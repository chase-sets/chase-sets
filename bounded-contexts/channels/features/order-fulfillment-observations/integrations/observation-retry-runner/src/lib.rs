//! The leased passes of Channels' fulfillment observation retry, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. A recorded sale, a listing whose desired state changed or a
//! decided mapping review interprets its connection's unsettled TCGplayer order
//! reads again. The leased job `channels-order-fulfillment-observations` does
//! the same for each connection in turn, and accepts orders whose cards were
//! never matched to stock. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::Value;
use std::cell::Cell;
use std::cmp::Ordering;
use std::num::{NonZeroU32, NonZeroUsize};
use std::sync::OnceLock;
use std::time::Duration;

pub mod observation;
pub mod page;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod unlinked;

pub const SUBSCRIPTION: &str = "channels.channel-fulfillment-observation-retry";
pub const PROJECTION: &str = "channel-fulfillment-observation-retry";
pub const LEASE: &str = "projection-group:channels.channel-fulfillment-observation-retry";
pub const INVENTORY_KEY: &str = "channel-fulfillment-observation-retry:inventory:v1";
pub const CHANNELS_KEY: &str = "channel-fulfillment-observation-retry:channels:v1";

const SOLD: &str = "inventory.external-channel-sale.recorded";
const DESIRED: &str = "channels.channel-listing.desired-state-changed";
const REVIEWED: &str = "channels.channel-publication-configuration.mapping-review-decided";
pub const SALE_EVENT_TYPES: [&str; 1] = [SOLD];
pub const LISTING_EVENT_TYPES: [&str; 2] = [DESIRED, REVIEWED];
/// The subscriptions' manifest orders.
pub const SALE_ORDER: u32 = 64;
pub const LISTING_ORDER: u32 = 65;
/// The reaction owns no table: the reads, orders and issues are the feature's.
pub const OWNED_TABLES: &[&str] = &[];

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "channels",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        // A reaction applies one event to a transaction.
        checkpoint_stride: NonZeroUsize::new(1).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "channel fulfillment observation retry rejected",
        interrupted: "channel fulfillment observation retry transaction interrupted",
    }
}

pub const SALES: Replay = replay("inventory", INVENTORY_KEY, &SALE_EVENT_TYPES);
pub const LISTINGS: Replay = replay("channels", CHANNELS_KEY, &LISTING_EVENT_TYPES);

/// What this port does not apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent throws, which quarantines the stream.
    Poison,
    /// A stored value this port does not decide.
    Shape,
}

/// The connection a fact names, None for a fact the handlers pass over.
pub fn connection(row: &Fact) -> Result<Option<&str>, Stop> {
    let name = match row.kind.as_str() {
        SOLD => "connectionAuditReference",
        DESIRED | REVIEWED => "connectionId",
        _ => return Ok(None),
    };
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    Ok(data.get(name).and_then(Value::as_str))
}

/// `String.prototype.localeCompare` as the worker's Node runs it.
fn collator() -> Result<&'static CollatorBorrowed<'static>, Stop> {
    static COLLATOR: OnceLock<Option<CollatorBorrowed<'static>>> = OnceLock::new();
    COLLATOR
        .get_or_init(|| Collator::try_new(locale!("en-US").into(), CollatorOptions::default()).ok())
        .as_ref()
        .ok_or(Stop::Shape)
}

/// `reconcileOrderAttention`'s order of an issue's lines: by identity, then by
/// detail. An identity that is not text, or a tie between details that are
/// neither text nor null, is left undecided.
pub fn sort_lines(lines: &mut [Value]) -> Result<(), Stop> {
    let collator = collator()?;
    let undecided = Cell::new(false);
    let compare = |left: Option<&str>, right: Option<&str>| match (left, right) {
        (Some(left), Some(right)) => collator.compare(left, right),
        _ => {
            undecided.set(true);
            Ordering::Equal
        }
    };
    lines.sort_by(|a, b| {
        compare(identity(a), identity(b)).then_with(|| compare(detail(a), detail(b)))
    });
    if undecided.get() {
        return Err(Stop::Shape);
    }
    Ok(())
}

fn identity(line: &Value) -> Option<&str> {
    line.get("identity").and_then(Value::as_str)
}

fn detail(line: &Value) -> Option<&str> {
    match line.get("detail") {
        None | Some(Value::Null) => Some(""),
        Some(detail) => detail.as_str(),
    }
}
