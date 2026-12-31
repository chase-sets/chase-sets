//! What Inventory did for an order, by its own histories: `createInventoryHoldCleanupAuthority`.

use super::{Asked, MOST_HOLDS, Untold, count, is_of, must, order::Declared, text};
use chase_sets_event_store::{Recorded, Session, Type, column, read_recorded};
use serde_json::Value;

/// `INVENTORY_RESERVATION_AUTHORITY_MAX_EVENTS`
const MOST_OF_A_RESERVATION: usize = 2;
/// `INVENTORY_HOLD_AUTHORITY_MAX_EVENTS`
const MOST_OF_A_HOLD: usize = 64;

/// `INVENTORY_HOLD_SOURCE_LOOKUP_SQL`: one more than an order may have, so that too many are seen.
pub const HOLDS: &str = "SELECT stream_id, MIN(global_position) AS first_global_position
     FROM event_store_events
     WHERE tenant_id = $1
       AND event_type IN ('inventory.hold.placed', 'inventory.hold.converted')
       AND payload -> 'sourceRef' ->> 'orderId' = $2
     GROUP BY stream_id
     ORDER BY first_global_position ASC, stream_id ASC
     LIMIT 65";

/// Stock that was reserved.
#[derive(Debug, PartialEq)]
pub struct Reserved {
    pub hold: String,
    pub released_for: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum Status {
    Active,
    Released { why: String, at: String },
    Consumed,
    Expired,
}

#[derive(Debug, PartialEq)]
pub struct Hold {
    pub status: Status,
    pub version: i64,
}

async fn history(
    session: &mut Session,
    asked: &Asked<'_>,
    stream: &str,
    most: usize,
) -> Result<Vec<Recorded>, Untold> {
    let history = read_recorded(session, stream, most).await;
    let history = history.map_err(|_| Untold::Incomplete)?;
    must(is_of(asked.tenant, &history))?;
    Ok(history)
}

/// `readReservationAuthority`. None: it was refused, so nothing was ever held.
pub async fn reservation(
    session: &mut Session,
    asked: &Asked<'_>,
    declared: &Declared,
) -> Result<Option<Reserved>, Untold> {
    let stream = format!("inventory.reservation-{}", declared.id);
    let history = history(session, asked, &stream, MOST_OF_A_RESERVATION).await?;
    reserved(&history, asked.order, declared)
}

pub fn reserved(
    history: &[Recorded],
    order: &str,
    declared: &Declared,
) -> Result<Option<Reserved>, Untold> {
    let (first, rest) = history.split_first().ok_or(Untold::Incomplete)?;
    let data = &first.event.payload;
    must(text(data, "reservationRequestId") == Some(declared.id.as_str()))?;
    must(text(data, "orderId") == Some(order))?;
    must(text(data, "sellerAccountId") == Some(declared.seller.as_str()))?;
    must(text(data, "inventoryItemId") == Some(declared.item.as_str()))?;
    must(count(data, "quantity") == Some(declared.quantity))?;
    if first.event.kind == "inventory.reservation.rejected" {
        must(rest.is_empty() && text(data, "reason").is_some())?;
        return Ok(None);
    }
    must(first.event.kind == "inventory.reservation.confirmed")?;
    let hold = text(data, "holdId").ok_or(Untold::Incomplete)?;
    let released_for = match rest {
        [] => None,
        [second] => {
            let given_back = &second.event.payload;
            must(second.event.kind == "inventory.reservation.released")?;
            must(text(given_back, "releasedAt").is_some())?;
            for name in [
                "reservationRequestId",
                "orderId",
                "sellerAccountId",
                "holdId",
            ] {
                must(text(given_back, name).is_some_and(|said| Some(said) == text(data, name)))?;
            }
            Some(text(given_back, "releaseReason").ok_or(Untold::Incomplete)?)
        }
        _ => return Err(Untold::Incomplete),
    };
    Ok(Some(Reserved {
        hold: hold.to_owned(),
        released_for: released_for.map(str::to_owned),
    }))
}

/// `lookupOrderHoldIds`: every hold that says it is of the order.
pub async fn holds_of(session: &mut Session, asked: &Asked<'_>) -> Result<Vec<String>, Untold> {
    let of = [
        (&asked.tenant as _, Type::TEXT),
        (&asked.order as _, Type::TEXT),
    ];
    let rows = session.query(HOLDS, &of).await;
    let rows = rows.map_err(|_| Untold::Incomplete)?;
    must(rows.len() <= MOST_HOLDS)?;
    let id = |row| {
        let stream: String = column(row, 0).ok()?;
        let id = stream.strip_prefix("inventory.hold-")?;
        (!id.is_empty()).then(|| id.to_owned())
    };
    let ids: Option<Vec<_>> = rows.iter().map(id).collect();
    ids.ok_or(Untold::Incomplete)
}

/// `readHoldAuthority` of the hold a request was given.
pub async fn hold(
    session: &mut Session,
    asked: &Asked<'_>,
    declared: &Declared,
    id: &str,
) -> Result<Hold, Untold> {
    let stream = format!("inventory.hold-{id}");
    let history = history(session, asked, &stream, MOST_OF_A_HOLD).await?;
    folded(&history, asked.order, declared, id)
}

pub fn folded(
    history: &[Recorded],
    order: &str,
    declared: &Declared,
    id: &str,
) -> Result<Hold, Untold> {
    let (first, rest) = history.split_first().ok_or(Untold::Incomplete)?;
    let placed = &first.event.payload;
    must(first.event.kind == "inventory.hold.placed")?;
    must(text(placed, "holdId") == Some(id))?;
    must(text(placed, "accountId") == Some(declared.seller.as_str()))?;
    must(text(placed, "itemId") == Some(declared.item.as_str()))?;
    must(count(placed, "quantity") == Some(declared.quantity))?;
    let is_of_order = |data: &Value| {
        let source = data.get("sourceRef");
        let said = |name| source.and_then(|source| text(source, name));
        said("orderId") == Some(order) && said("reservationRequestId") == Some(declared.id.as_str())
    };
    // One that a checkout placed becomes the order's later.
    let mut is_orders = match text(placed, "purpose") {
        Some("order") => {
            must(is_of_order(placed))?;
            true
        }
        Some("checkout") => false,
        _ => return Err(Untold::Incomplete),
    };
    let mut extensions = 0;
    let mut status = Status::Active;
    for stored in rest {
        let data = &stored.event.payload;
        // Nothing follows an end.
        must(status == Status::Active && text(data, "holdId") == Some(id))?;
        match stored.event.kind.as_str() {
            "inventory.hold.extended" => {
                extensions += 1;
                must(!is_orders && count(data, "extensionCount") == Some(extensions))?;
            }
            "inventory.hold.converted" => {
                must(!is_orders && text(data, "purpose") == Some("order") && is_of_order(data))?;
                is_orders = true;
            }
            "inventory.hold.released" => {
                let why = text(data, "releaseReason").ok_or(Untold::Incomplete)?;
                status = Status::Released {
                    why: why.to_owned(),
                    at: stored.recorded_at.clone(),
                };
            }
            "inventory.hold.consumed" => status = Status::Consumed,
            "inventory.hold.expired" => status = Status::Expired,
            _ => return Err(Untold::Incomplete),
        }
    }
    must(is_orders)?;
    Ok(Hold {
        status,
        version: history.last().map_or(1, |last| last.event.version),
    })
}
