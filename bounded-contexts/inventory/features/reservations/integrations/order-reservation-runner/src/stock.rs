//! What Inventory's stock history says is on hand and held:
//! `validateInventoryItemStockHistory` and `foldInventoryStockHold`. Either
//! refuses a history it cannot account for, and the incumbent then throws.
use crate::Stop;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::Value;

const SAFE_INTEGER_MAX: f64 = 9_007_199_254_740_991.0;

/// One stored event of an item or a hold.
#[derive(Clone, Debug)]
pub struct Stored {
    pub stream: String,
    pub version: i64,
    /// Its stream's current version, or none if the store has no such stream.
    pub head: Option<i64>,
    pub kind: String,
    pub payload: Value,
    /// `recordedAt`, in milliseconds.
    pub recorded: i64,
    /// Whether it is stored for the tenant the command runs for.
    pub ours: bool,
    /// The tenant and the account it is stored for.
    pub tenant: String,
    pub account: String,
}

/// An item as its own stream records it.
#[derive(Debug, PartialEq, Eq)]
pub struct Item {
    pub version: i64,
    pub total: i64,
    /// Where it is stored. No later event moves it.
    pub location: Option<String>,
}

/// The seller's item, or none if the stream does not hold one: the incumbent
/// asks that before it checks the rest of the history.
pub fn item(events: &[Stored], id: &str, seller: &str) -> Result<Option<Item>, Stop> {
    let mut owned = false;
    for event in events {
        match event.kind.as_str() {
            "inventory.item.created" => {
                owned = event.payload["itemId"] == id && event.payload["accountId"] == seller;
            }
            "inventory.item.adjusted"
            | "inventory.item.offline-sale-recorded"
            | "inventory.item.stock-authority-claimed" => {}
            _ => return Err(Stop::Poison),
        }
    }
    if !owned {
        return if contiguous(events) {
            Ok(None)
        } else {
            Err(Stop::Poison)
        };
    }
    envelope(events, |event| sellers(event, seller))?;
    let mut total = 0;
    let mut location = None;
    for (index, event) in events.iter().enumerate() {
        let data = &event.payload;
        require(data["itemId"] == id)?;
        match event.kind.as_str() {
            "inventory.item.created" => {
                require(index == 0)?;
                total = quantity(&data["totalQuantity"])?;
                location = data["storageLocationId"].as_str().map(str::to_owned);
            }
            _ if index == 0 => return Err(Stop::Poison),
            "inventory.item.adjusted" => {
                let delta = whole(&data["quantityDelta"]).ok_or(Stop::Poison)?;
                // Why it changed decides nothing, and earlier releases stored a blank one.
                require(data["reason"].is_string())?;
                total += delta;
            }
            "inventory.item.offline-sale-recorded" => {
                quantity(&data["quantity"])?;
            }
            _ => {
                quantity(&data["quantity"])?;
                text(&data["authorityRef"])?;
                require(
                    data["operation"] == "hold-placement" || data["operation"] == "stock-reduction",
                )?;
            }
        }
        require(total >= 0 && total as f64 <= SAFE_INTEGER_MAX)?;
    }
    let version = events.last().map_or(0, |event| event.version);
    Ok(Some(Item {
        version,
        total,
        location,
    }))
}

/// `maximumCorrectedItems`: how often one card's details can have been corrected for
/// its items to still be followed.
pub const MOST_CORRECTED: usize = 20;

/// `correctedItemOf`: the item an empty one's card moved to when its details were
/// corrected. Whether the history is sound is not asked here.
pub fn corrected_to(events: &[Stored]) -> Option<&str> {
    let (mut total, mut later) = (0, None);
    for event in events {
        let data = &event.payload;
        match event.kind.as_str() {
            "inventory.item.created" => total = whole(&data["totalQuantity"])?,
            "inventory.item.adjusted" => {
                total += whole(&data["quantityDelta"])?;
                later = data["correctedToItemId"].as_str();
            }
            _ => {}
        }
    }
    // A card that came back to this item since then is this item's again.
    later.filter(|_| total == 0)
}

/// A hold as the stock it keeps is counted.
#[derive(Debug, PartialEq, Eq)]
pub struct Held {
    pub id: String,
    pub quantity: i64,
    pub active: bool,
    /// The order and the reservation request it is for, if it is an order's.
    pub order: Option<[String; 2]>,
    /// `committedAt`: when it was placed or became an order's, in milliseconds.
    pub since: i64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Purpose {
    Manual,
    Checkout,
    Order,
}

/// `foldInventoryStockHold` over a hold's whole stream.
pub fn hold(events: &[Stored], item: &str, seller: &str) -> Result<Held, Stop> {
    envelope(events, |event| event.ours)?;
    let (first, rest) = events.split_first().ok_or(Stop::Poison)?;
    let placed = closed(
        &first.payload,
        &[
            "holdId",
            "accountId",
            "itemId",
            "quantity",
            "reason",
            "notes",
            "purpose",
            "sourceRef",
            "expiresAt",
        ],
    )?;
    let id = text(&placed["holdId"])?;
    require(first.kind == "inventory.hold.placed")?;
    require(first.stream.strip_prefix("inventory.hold-") == Some(id))?;
    require(placed["accountId"] == seller && placed["itemId"] == item)?;
    let quantity = quantity(&placed["quantity"])?;
    require(placed["reason"].is_string())?;
    require(placed["notes"].is_null() || placed["notes"].is_string())?;
    let (mut source, mut expires) = (None, None);
    let mut purpose = match placed["purpose"].as_str() {
        Some("order") => {
            source = Some(order(&placed["sourceRef"])?);
            require(placed["expiresAt"].is_null())?;
            Purpose::Order
        }
        Some("checkout") => {
            let line = &placed["sourceRef"];
            require(line.as_object().is_some_and(|line| line.len() == 2))?;
            text(&line["checkoutSessionId"])?;
            text(&line["lineKey"])?;
            expires = Some(instant(&placed["expiresAt"])?);
            Purpose::Checkout
        }
        Some("manual") => {
            require(placed.get("sourceRef") == Some(&Value::Null))?;
            require(placed["expiresAt"].is_null())?;
            Purpose::Manual
        }
        _ => return Err(Stop::Poison),
    };
    let (mut active, mut extensions, mut since) = (true, 0, first.recorded);
    for event in rest {
        require(active)?;
        let data = &event.payload;
        require(data["holdId"] == id)?;
        match event.kind.as_str() {
            "inventory.hold.extended" => {
                closed(
                    data,
                    &["holdId", "extendedAt", "expiresAt", "extensionCount"],
                )?;
                instant(&data["extendedAt"])?;
                let until = expires.ok_or(Stop::Poison)?;
                extensions += 1;
                require(whole(&data["extensionCount"]) == Some(extensions))?;
                let next = instant(&data["expiresAt"])?;
                require(next > until)?;
                expires = Some(next);
            }
            "inventory.hold.converted" => {
                closed(
                    data,
                    &["holdId", "convertedAt", "purpose", "sourceRef", "expiresAt"],
                )?;
                require(purpose == Purpose::Checkout && data["purpose"] == "order")?;
                require(data.get("expiresAt") == Some(&Value::Null))?;
                instant(&data["convertedAt"])?;
                source = Some(order(&data["sourceRef"])?);
                (purpose, expires) = (Purpose::Order, None);
                since = event.recorded;
            }
            "inventory.hold.released" => {
                closed(data, &["holdId", "releasedAt", "releaseReason"])?;
                instant(&data["releasedAt"])?;
                let reason = data["releaseReason"].as_str().ok_or(Stop::Poison)?;
                require(RELEASE_REASONS.contains(&reason))?;
                active = false;
            }
            "inventory.hold.expired" => {
                closed(data, &["holdId", "expiredAt"])?;
                let until = expires.ok_or(Stop::Poison)?;
                require(instant(&data["expiredAt"])? >= until)?;
                active = false;
            }
            "inventory.hold.consumed" => {
                closed(
                    data,
                    &["holdId", "consumedAt", "consumptionReason", "sourceRef"],
                )?;
                instant(&data["consumedAt"])?;
                text(&data["consumptionReason"])?;
                require(source.is_some() && source == Some(order(&data["sourceRef"])?))?;
                active = false;
            }
            _ => return Err(Stop::Poison),
        }
    }
    Ok(Held {
        id: id.to_owned(),
        quantity,
        active,
        order: source.map(|source| source.map(str::to_owned)),
        since,
    })
}

/// `inventoryHoldReleaseReasons`.
pub const RELEASE_REASONS: [&str; 7] = [
    "order-cancelled",
    "checkout-cancelled",
    "checkout-expired",
    "payment-deadline",
    "hold-collision",
    "manual",
    "superseded",
];

/// The active holds on an item. `events` holds each hold's whole history, one
/// after another.
pub fn active(events: &[Stored], item: &str, seller: &str) -> Result<Vec<Held>, Stop> {
    let mut holds = Vec::new();
    for stream in events.chunk_by(|a, b| a.stream == b.stream) {
        let head = stream.last().and_then(|event| event.head);
        require(head.is_some() && head == i64::try_from(stream.len()).ok())?;
        let held = hold(stream, item, seller)?;
        if held.active {
            holds.push(held);
        }
    }
    Ok(holds)
}

/// What they keep between them.
pub fn held(holds: &[Held]) -> Result<i64, Stop> {
    holds.iter().try_fold(0_i64, |total, hold| {
        let total = total + hold.quantity;
        require(total as f64 <= SAFE_INTEGER_MAX).map(|()| total)
    })
}

fn contiguous(events: &[Stored]) -> bool {
    events
        .iter()
        .zip(1..)
        .all(|(event, at)| event.version == at)
}

/// `channelSaleTenantIds`.
const CHANNELS: [&str; 2] = ["tnt_channels_worker", "tnt_channels_api"];

/// `isInventoryItemOwnersEvent`: an item's stock changes may carry a Channels
/// label in place of the seller's tenant, if they name the seller's account.
fn sellers(event: &Stored, seller: &str) -> bool {
    event.ours
        || (event.version > 1
            && CHANNELS.contains(&event.tenant.as_str())
            && event.account == seller
            && matches!(
                event.kind.as_str(),
                "inventory.item.adjusted" | "inventory.item.stock-authority-claimed"
            ))
}

/// `assertEnvelope`.
fn envelope(events: &[Stored], owned: impl Fn(&Stored) -> bool) -> Result<(), Stop> {
    require(!events.is_empty() && contiguous(events) && events.iter().all(owned))
}

fn require(condition: bool) -> Result<(), Stop> {
    if condition { Ok(()) } else { Err(Stop::Poison) }
}

fn closed<'a>(value: &'a Value, keys: &[&str]) -> Result<&'a Value, Stop> {
    let members = value.as_object().ok_or(Stop::Poison)?;
    require(members.keys().all(|key| keys.contains(&key.as_str())))?;
    Ok(value)
}

fn text(value: &Value) -> Result<&str, Stop> {
    let text = value.as_str().ok_or(Stop::Poison)?;
    require(!js::trim(text).is_empty())?;
    Ok(text)
}

/// `Number.isSafeInteger`.
pub fn whole(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= SAFE_INTEGER_MAX).then_some(number as i64)
}

pub fn quantity(value: &Value) -> Result<i64, Stop> {
    whole(value).filter(|n| *n > 0).ok_or(Stop::Poison)
}

/// `orderSource`: the order and the reservation request, and nothing else.
fn order(value: &Value) -> Result<[&str; 2], Stop> {
    require(value.as_object().is_some_and(|source| source.len() == 2))?;
    Ok([
        text(&value["orderId"])?,
        text(&value["reservationRequestId"])?,
    ])
}

/// `instant`: a time with its zone, as `Date.parse` reads it. One this port does
/// not evaluate stalls the group rather than guess.
pub fn instant(value: &Value) -> Result<i64, Stop> {
    let source = text(value)?;
    require(zoned(source))?;
    match time::parse(source) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN => Err(Stop::Poison),
        Parsed::Unknown => Err(Stop::Shape),
    }
}

/// `/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/`
fn zoned(source: &str) -> bool {
    let like = |text: &str, form: &str| {
        text.len() == form.len()
            && text.bytes().zip(form.bytes()).all(|(c, f)| match f {
                b'0' => c.is_ascii_digit(),
                f => c == f,
            })
    };
    let Some((date, rest)) = source.split_at_checked(19) else {
        return false;
    };
    let zone = match rest.strip_prefix('.') {
        None => rest,
        Some(fraction) => {
            let zone = fraction.trim_start_matches(|c: char| c.is_ascii_digit());
            if !(1..=9).contains(&(fraction.len() - zone.len())) {
                return false;
            }
            zone
        }
    };
    like(date, "0000-00-00T00:00:00")
        && (zone == "Z" || like(zone, "+00:00") || like(zone, "-00:00"))
}
