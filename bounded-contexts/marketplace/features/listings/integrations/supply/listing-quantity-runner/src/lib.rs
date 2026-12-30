//! The leased passes of Marketplace's listing quantity reaction, its replay-only
//! recovery and the operator's blocked-stream retry. An order uses up the
//! quantity its seller typed when Inventory reserves its units, and gives it back
//! when Inventory releases them because the order was cancelled. See the README
//! for what it does not cover.
pub use chase_sets_marketplace_inventory_supply_runner::Stop;
use chase_sets_marketplace_inventory_supply_runner::truthy;
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::{Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod quantity;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.listing-quantity-reaction";
pub const PROJECTION: &str = "marketplace-listing-quantity-reaction";
pub const LEASE: &str = "projection-group:marketplace.marketplace-listing-quantity-reaction";
pub const ORDERING_KEY: &str = "marketplace-listing-quantity-reaction:ordering:v1";
pub const INVENTORY_KEY: &str = "marketplace-listing-quantity-reaction:inventory:v1";
/// Each subscription's manifest `order`: Ordering, then Inventory.
pub const ORDERING_ORDER: u32 = 96;
pub const INVENTORY_ORDER: u32 = 97;
/// The projection that keeps the holds this reaction waits for.
pub const SUPPLY_KEY: &str = chase_sets_marketplace_inventory_supply_runner::CHECKPOINT;

pub const ORDERED: &str = "ordering.order.created";
pub const CONFIRMED: &str = "inventory.reservation.confirmed";
pub const RELEASED: &str = "inventory.reservation.released";
pub const ORDERING_EVENT_TYPES: [&str; 1] = [ORDERED];
pub const INVENTORY_EVENT_TYPES: [&str; 2] = [CONFIRMED, RELEASED];
/// The group's `ownedTables`. Its reset is replay-only, so both are kept.
pub const OWNED_TABLES: &[&str] = &[
    "marketplace_order_listing_quantities",
    "marketplace_listing_quantity_start",
];

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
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
        rejected: "marketplace listing quantity reaction rejected",
        interrupted: "marketplace listing quantity reaction transaction interrupted",
    }
}

pub const ORDERING: Replay = replay("ordering", ORDERING_KEY, &ORDERING_EVENT_TYPES);
pub const INVENTORY: Replay = replay("inventory", INVENTORY_KEY, &INVENTORY_EVENT_TYPES);

/// A reservation of an order's units that Inventory confirmed or gave back.
#[derive(Debug, PartialEq, Eq)]
pub struct Reservation<'a> {
    /// Whether it took the units; otherwise it gave them back.
    pub sold: bool,
    pub order: Option<&'a str>,
    pub request: Option<&'a str>,
    pub hold: Option<&'a str>,
}

/// The reservation a fact tells of. `None` for a release that leaves the order
/// standing, or the stock gone, and for a type outside the subscription.
pub fn reservation(row: &Fact) -> Result<Option<Reservation<'_>>, Stop> {
    let data = object(row)?;
    let sold = match row.kind.as_str() {
        CONFIRMED => true,
        RELEASED => match data["releaseReason"].as_str() {
            Some("order-cancelled" | "payment-deadline") => false,
            _ => return Ok(None),
        },
        _ => return Ok(None),
    };
    Ok(Some(Reservation {
        sold,
        order: text(&data["orderId"])?,
        request: text(&data["reservationRequestId"])?,
        hold: text(&data["holdId"])?,
    }))
}

/// `event.data`. The incumbent's page read refuses a row without an object
/// before any handler runs.
fn object(row: &Fact) -> Result<&Value, Stop> {
    let data = &row.payload;
    data.is_object().then_some(data).ok_or(Stop::Stall)
}

/// A member every command stores as a text. Another value is not read here.
pub fn text(value: &Value) -> Result<Option<&str>, Stop> {
    match value {
        Value::Null => Ok(None),
        value => value.as_str().map(Some).ok_or(Stop::Stall),
    }
}

/// A member of `value`, which JavaScript reads of anything but null.
fn member<'a>(value: &'a Value, name: &str) -> Result<&'a Value, Stop> {
    if value.is_null() {
        return Err(Stop::Poison);
    }
    Ok(&value[name])
}

/// `orderedListings`: what an order takes from each listing, in the order its
/// lines first name them, as it is stored.
pub fn ordered(row: &Fact) -> Result<Value, Stop> {
    let data = object(row)?;
    let requests = data["reservationRequests"].as_array().ok_or(Stop::Poison)?;
    let mut reserved = Vec::with_capacity(requests.len());
    for request in requests {
        let item = member(request, "inventoryItemId")?;
        reserved.push((item, &request["reservationRequestId"]));
    }
    let lines = match &data["lines"] {
        Value::Null => &[][..],
        lines => lines.as_array().ok_or(Stop::Stall)?,
    };
    let mut ordered: Vec<(&str, &str, f64)> = Vec::new();
    for line in lines {
        let listing = member(line, "listingId")?;
        let item = &line["inventoryItemId"];
        // A later request for the item replaces an earlier one, as in a `Map`.
        let request = reserved.iter().rfind(|(reserved, _)| *reserved == item);
        let Some((_, request)) = request.filter(|_| truthy(item)) else {
            continue;
        };
        if !truthy(listing) || !truthy(request) {
            continue;
        }
        let listing = listing.as_str().ok_or(Stop::Stall)?;
        let request = request.as_str().ok_or(Stop::Stall)?;
        let units = line["quantity"].as_f64().ok_or(Stop::Stall)?;
        match ordered.iter_mut().find(|(known, ..)| *known == listing) {
            Some(known) => *known = (listing, request, known.2 + units),
            None => ordered.push((listing, request, units)),
        }
    }
    let ordered = ordered.into_iter().map(|(listing, request, units)| {
        json!({ "reservationRequestId": request, "listingId": listing, "units": number(units) })
    });
    Ok(ordered.collect())
}

/// A number as `JSON.stringify` writes it: a whole one has no fraction.
fn number(value: f64) -> Value {
    let whole = value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0;
    if whole {
        json!(value as i64)
    } else {
        json!(value)
    }
}

/// The listings of a recorded order that one of its reservations is for, with
/// the units of each.
pub fn reserved(listings: &Value, request: Option<&str>) -> Result<Vec<(String, Value)>, Stop> {
    let listings = listings.as_array().ok_or(Stop::Poison)?.iter();
    let ours = listings.filter(|listing| listing["reservationRequestId"].as_str() == request);
    ours.map(|listing| {
        let id = listing["listingId"].as_str().ok_or(Stop::Stall)?;
        Ok((id.to_owned(), listing["units"].clone()))
    })
    .collect()
}
