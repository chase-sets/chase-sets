//! The leased passes of Channels' listing desired-state reaction, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! wake or readiness. A fact that can change what a seller's channel should show
//! composes the listing again, or enqueues a reconciliation of every listing it
//! touches; a changed desired state becomes the lane's next outbound operation.
//! See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod awaiting;
pub mod compose;
pub mod link;
pub mod outbound;
pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod run;
mod shape;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "channels.channel-listing-desired-state-reaction";
pub const PROJECTION: &str = "channel-listing-desired-state-reaction";
pub const LEASE: &str = "projection-group:channels.channel-listing-desired-state-reaction";
pub const MARKETPLACE_KEY: &str = "channel-listing-desired-state-reaction:marketplace:v1";
pub const CATALOG_KEY: &str = "channel-listing-desired-state-reaction:catalog:v1";
/// `CHANNEL_STOCK_ALLOCATION_SUBSCRIPTION_VERSION`.
pub const INVENTORY_KEY: &str = "channel-listing-desired-state-reaction:inventory:v2";
pub const CHANNELS_KEY: &str = "channel-listing-desired-state-reaction:channels:v1";

pub const MARKETPLACE_EVENT_TYPES: [&str; 10] = [
    "marketplace.listing.created",
    "marketplace.listing.price-updated",
    "marketplace.listing.quantity-cap-updated",
    "marketplace.listing.published",
    "marketplace.listing.paused",
    "marketplace.listing.auto-unlisted",
    "marketplace.listing.operator-unlisted",
    "marketplace.listing.withdrawn",
    "marketplace.seller-listing-availability.enabled",
    "marketplace.seller-listing-availability.disabled",
];
pub const CATALOG_EVENT_TYPES: [&str; 6] = [
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.external-product-reference-linked",
    "catalog.catalog-item.external-product-reference-unlinked",
    "catalog.catalog-item.external-catalog-item-reference-linked",
    "catalog.catalog-item.external-catalog-item-reference-unlinked",
];
pub const INVENTORY_EVENT_TYPES: [&str; 9] = [
    "inventory.item.created",
    "inventory.item.adjusted",
    "inventory.hold.placed",
    "inventory.hold.converted",
    "inventory.hold.extended",
    "inventory.hold.released",
    "inventory.hold.expired",
    "inventory.hold.consumed",
    "inventory.channel-stock-allocation.set",
];
pub const CHANNELS_EVENT_TYPES: [&str; 14] = [
    "channels.connection.connected",
    "channels.connection.activated",
    "channels.connection.paused",
    "channels.connection.resumed",
    "channels.connection.disconnected",
    "channels.channel-publication-configuration.settings-replaced",
    "channels.channel-publication-configuration.mapping-candidate-recorded",
    "channels.channel-publication-configuration.mapping-review-decided",
    "channels.channel-listing.desired-state-changed",
    "channels.channel-listing-reconciliation.run-enqueued",
    "channels.channel-listing-reconciliation.chunk-drained",
    "channels.channel-listing-reconciliation.run-settled",
    "channels.ebay-listing-check.finished",
    "channels.ebay-listing-scan.completed",
];
/// The subscriptions' manifest orders.
pub const MARKETPLACE_ORDER: u32 = 60;
pub const CATALOG_ORDER: u32 = 61;
pub const INVENTORY_ORDER: u32 = 62;
pub const CHANNELS_ORDER: u32 = 63;
/// The reaction owns no table: the facts, links, runs and operations are the
/// projections' and the outbound store's.
pub const OWNED_TABLES: &[&str] = &[];

const fn replay(
    source: &'static str,
    version: i32,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "channels",
        version,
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
        rejected: "channel listing desired state rejected",
        interrupted: "channel listing desired state transaction interrupted",
    }
}

pub const MARKETPLACE: Replay = replay("marketplace", 1, MARKETPLACE_KEY, &MARKETPLACE_EVENT_TYPES);
pub const CATALOG: Replay = replay("catalog", 1, CATALOG_KEY, &CATALOG_EVENT_TYPES);
pub const INVENTORY: Replay = replay("inventory", 2, INVENTORY_KEY, &INVENTORY_EVENT_TYPES);
pub const CHANNELS: Replay = replay("channels", 1, CHANNELS_KEY, &CHANNELS_EVENT_TYPES);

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

/// What one fact asks of the seller's channel listings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Work {
    Nothing,
    /// Compose this listing on each of its seller's connections.
    Listing(String),
    /// Reconcile the seller's listings on each of their connections.
    Account(String),
    /// Reconcile the Catalog Item's listings on each connection that has one.
    CatalogItem(String),
    /// Reconcile the Inventory Item's listings on each of its connections.
    InventoryItem(String),
    /// The same, for the item this hold was placed on.
    Hold(String),
    /// Keep the item's channel stock allocation, then reconcile the item.
    Allocation(String),
    /// Reconcile the connection's listings.
    Connection(String),
    /// Go on with a reconciliation run.
    Run(String),
    /// Give the listing's lane its next outbound operation.
    Operation,
}

/// The checkpoints of the four groups that write what a listing is composed from.
pub const MARKETPLACE_FACTS_KEY: &str = "channel-marketplace-publication-facts:marketplace:v1";
pub const CATALOG_FACTS_KEY: &str = "channel-catalog-publication-facts:catalog:v2";
pub const INVENTORY_FACTS_KEY: &str = "channel-inventory-publication-facts:inventory:v2";
pub const CHANNELS_FACTS_KEY: &str = "channel-owned-publication-state:channels:v1";

/// The group that writes a change of this type down, which must have applied it
/// before this one acts on it. None for what this group appends itself and for the
/// eBay listing facts, which none of the four writes.
pub fn written_by(kind: &str) -> Option<&'static str> {
    let (source, rest) = kind.split_once('.')?;
    match source {
        "marketplace" => Some(MARKETPLACE_FACTS_KEY),
        "catalog" => Some(CATALOG_FACTS_KEY),
        "inventory" => Some(INVENTORY_FACTS_KEY),
        "channels"
            if ["connection.", "channel-publication-configuration."]
                .iter()
                .any(|name| rest.starts_with(name)) =>
        {
            Some(CHANNELS_FACTS_KEY)
        }
        _ => None,
    }
}

const LISTING_STREAM: &str = "marketplace.listing-";
/// The event a listing is composed from for the first time.
pub(crate) const CREATED: &str = "marketplace.listing.created";
/// `CATALOG_ITEM_STREAM_PREFIX`.
pub(crate) const CATALOG_ITEM_STREAM: &str = "catalog.item-";

/// The handler the fact's type has, and the id it reads.
pub fn work(row: &Fact) -> Result<Work, Stop> {
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let id = |name: &str| string(data.get(name));
    Ok(match row.kind.as_str() {
        kind if kind.starts_with("marketplace.listing.") => {
            let named = data.get("listingId").and_then(Value::as_str);
            Work::Listing(match named {
                Some(listing) if kind == CREATED => listing.into(),
                // `streamId.replace` drops the first occurrence, wherever it is.
                _ => row.stream.replacen(LISTING_STREAM, "", 1),
            })
        }
        kind if kind.starts_with("marketplace.seller-listing-availability.") => {
            Work::Account(id("accountId")?)
        }
        kind if kind.starts_with("catalog.catalog-item.") => {
            Work::CatalogItem(of_stream(&row.stream, CATALOG_ITEM_STREAM)?.into())
        }
        "inventory.channel-stock-allocation.set" => Work::Allocation(id("inventoryItemId")?),
        "inventory.item.created" | "inventory.item.adjusted" | "inventory.hold.placed" => {
            Work::InventoryItem(id("itemId")?)
        }
        kind if kind.starts_with("inventory.hold.") => Work::Hold(id("holdId")?),
        "channels.channel-listing.desired-state-changed" => Work::Operation,
        run::ENQUEUED | run::DRAINED => Work::Run(id("runId")?),
        run::SETTLED => Work::Nothing,
        kind if kind.starts_with("channels.") => Work::Connection(id("connectionId")?),
        _ => Work::Nothing,
    })
}

/// `extractIdFromStreamId`.
pub(crate) fn of_stream<'a>(stream: &'a str, prefix: &str) -> Result<&'a str, Stop> {
    stream.strip_prefix(prefix).ok_or(Stop::Poison)
}

/// `String(value)` of a scalar. An object or an array would become text no
/// stored id has, and this port does not build it.
fn string(value: Option<&Value>) -> Result<String, Stop> {
    match value {
        None => Ok("undefined".into()),
        Some(Value::String(text)) => Ok(text.clone()),
        Some(Value::Array(_) | Value::Object(_)) => Err(Stop::Shape),
        Some(scalar) => Ok(js::stringify(scalar)),
    }
}

/// What an allocation fact's row takes from it: the item, its seller and the
/// mode, then the partitions. An absent value binds NULL, which the table
/// refuses.
pub fn allocation(row: &Fact) -> Result<([Option<String>; 3], Option<Value>), Stop> {
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let bind = |name: &str| match data.get(name) {
        None | Some(Value::Null) => Ok(None),
        value => string(value).map(Some),
    };
    let texts = [bind("inventoryItemId")?, bind("accountId")?, bind("mode")?];
    Ok((texts, data.get("partitions").map(shape::normal)))
}

/// `assertText(value, 128)`, which every id this group passes on must meet.
pub fn id(value: &str) -> Result<&str, Stop> {
    shape::bounded(value, 128)
}
