//! The leased passes of Marketplace's listing stock reaction, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. A listing that offers everything in stock is raised to it when
//! stock is added or freed, when it goes on sale, and when another listing of
//! its item is withdrawn or offers fewer. See the README for what it does not
//! cover.
pub use chase_sets_marketplace_inventory_supply_runner::Stop;
use chase_sets_marketplace_inventory_supply_runner::listing::STREAM;
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod follower;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod terms;
#[cfg(test)]
mod tests;

pub const PROJECTION: &str = "marketplace-listing-stock-reaction";
pub const LEASE: &str = "projection-group:marketplace.marketplace-listing-stock-reaction";
/// `marketplaceSupplyCheckpointKey`: the projection this reaction reads stock from.
pub const SUPPLY_KEY: &str = chase_sets_marketplace_inventory_supply_runner::CHECKPOINT;

const ADJUSTED: &str = "inventory.item.adjusted";
const RELEASED: &str = "inventory.hold.released";
const EXPIRED: &str = "inventory.hold.expired";
const PUBLISHED: &str = "marketplace.listing.published";
const CAP_UPDATED: &str = "marketplace.listing.quantity-cap-updated";
const WITHDRAWN: &str = "marketplace.listing.withdrawn";
pub const STOCK_EVENT_TYPES: [&str; 3] = [ADJUSTED, RELEASED, EXPIRED];
pub const LISTING_EVENT_TYPES: [&str; 3] = [PUBLISHED, CAP_UPDATED, WITHDRAWN];
/// Both subscriptions' manifest order.
pub const ORDER: u32 = 96;
/// The reaction owns no table: the stock it reads is the supply projection's.
pub const OWNED_TABLES: &[&str] = &[];

const fn replay(
    subscription: &'static str,
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription,
        projection: PROJECTION,
        source,
        target: "marketplace",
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
        rejected: "marketplace listing stock reaction rejected",
        interrupted: "marketplace listing stock reaction transaction interrupted",
    }
}

pub const STOCK: Replay = replay(
    "marketplace.listing-stock-reaction",
    "inventory",
    "marketplace-listing-stock-reaction:inventory:v1",
    &STOCK_EVENT_TYPES,
);
pub const LISTINGS: Replay = replay(
    "marketplace.self-listing-stock-reaction",
    "marketplace",
    "marketplace-listing-stock-reaction:marketplace:v1",
    &LISTING_EVENT_TYPES,
);

/// What a fact can leave stock for.
#[derive(Debug, PartialEq, Eq)]
pub enum Subject<'a> {
    Nothing,
    /// Every listing of the item.
    Item(&'a str),
    /// Every listing of the item the hold was on.
    Hold(&'a str),
    /// The listing alone.
    Listing(&'a str),
    /// Every listing of the listing's item.
    Beside(&'a str),
}

/// What `buildListingStockReactionHandlers` raises for the fact.
pub fn subject(row: &Fact) -> Result<Subject<'_>, Stop> {
    // The incumbent's page read refuses such a row before any handler runs.
    let data = row.payload.as_object().ok_or(Stop::Stall)?;
    let text = |name: &str| data.get(name).and_then(Value::as_str);
    let listing = || row.stream.strip_prefix(STREAM).ok_or(Stop::Poison);
    Ok(match row.kind.as_str() {
        ADJUSTED => {
            let added = match data.get("quantityDelta") {
                None | Some(Value::Null) => false,
                Some(delta) => delta.as_f64().ok_or(Stop::Stall)? > 0.0,
            };
            match text("itemId").filter(|item| added && !item.is_empty()) {
                Some(item) => Subject::Item(item),
                None => Subject::Nothing,
            }
        }
        RELEASED | EXPIRED => text("holdId").map_or(Subject::Nothing, Subject::Hold),
        PUBLISHED => Subject::Listing(listing()?),
        CAP_UPDATED | WITHDRAWN => Subject::Beside(listing()?),
        _ => Subject::Nothing,
    })
}
