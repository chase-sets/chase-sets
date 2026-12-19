//! The leased Channels fulfillment item facts projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! wake or readiness. Each stored Inventory item creation becomes the one
//! insert of the incumbent `buildFulfillmentItemProjection`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "channels.channel-fulfillment-item-facts";
pub const PROJECTION: &str = "channel-fulfillment-item-facts";
pub const CHECKPOINT: &str = "channel-fulfillment-item-facts:inventory:v1";
pub const LEASE: &str = "projection-group:channels.channel-fulfillment-item-facts";
pub const CREATED: &str = "inventory.item.created";
/// The manifest subscription's types, which it filters the page to.
pub const EVENT_TYPES: [&str; 1] = [CREATED];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["channel_fulfillment_item_facts"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "inventory",
    target: "channels",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "channel fulfillment item fact mutation rejected",
    interrupted: "channel fulfillment item fact transaction interrupted",
};

/// The incumbent's statement, byte for byte: a fact already recorded for the
/// item keeps its first account and product.
pub const INSERT: &str =
    "INSERT INTO channel_fulfillment_item_facts (item_id,account_id,product_id)
        VALUES ($1,$2,$3) ON CONFLICT (item_id) DO NOTHING";

/// The insert's binds: the item, account and product ids, each a string.
#[derive(Debug, PartialEq, Eq)]
pub struct Statement {
    pub values: [String; 3],
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The handler throws `invalid-fulfillment-item-fact`: an id, account or
    /// product that is not a string. Its strict-per-stream policy quarantines
    /// the stream, and so does this port.
    Poison,
}

/// The incumbent's insert for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if row.kind != CREATED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let text = |key: &str| match data.get(key) {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(Stop::Poison),
    };
    Ok(Some(Statement {
        values: [text("itemId")?, text("accountId")?, text("productId")?],
    }))
}
