//! An order that its buyer or its seller cancels: `cancelPurchase` and `cancelSale`.

use crate::{
    Row,
    changes::{Maker, Stop, history, together, unknown},
    orders::{PURCHASE, PURCHASE_NOT_FOUND, SALE, SALE_NOT_FOUND, Side},
};
use chase_sets_api_mounts::{Answer, Failed, rows::unread};
use chase_sets_event_store::{NewEvent, Param, Pool, Session, Stored, Type, column, now};
use chase_sets_ordering_support_cancellation_runner::{CANCELLED, order::Order};
use chase_sets_projection_runner::{Fact, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Value, json};

const LISTINGS: &str = "SELECT listing_id FROM ordering_order_line_pages WHERE order_id = $1";

/// `releasePurchaseLimitClaimsForOrder`
const RELEASE: &str = "\
UPDATE ordering_listing_purchase_limit_claims
SET status = 'released',
    released_at = now(),
    usage_residue_upper_bound_units = NULL
WHERE source_type = $1
  AND source_reference_id = $2
  AND buyer_account_id = $3
  AND listing_id = ANY($4)
  AND status = 'claimed'
RETURNING listing_id, quantity, claimed_at::date::text AS claimed_day";

const GIVE_BACK: &str = "\
UPDATE ordering_listing_purchase_limit_usage
SET day_quantity = CASE
      WHEN marketplace_day = $3::text::date THEN GREATEST(0, day_quantity - $4)
      ELSE day_quantity
    END,
    customer_account_quantity = GREATEST(0, customer_account_quantity - $4),
    updated_at = now()
WHERE buyer_account_id = $1
  AND listing_id = $2";

pub(crate) const CHANGED: &str = "This order changed at the same moment. Check it, then try again.";
const UNRESOLVED: &str = "This purchase's payment is still being confirmed, so it cannot be cancelled until the payment completes or fails.";

/// Why an order cannot be cancelled by this side, as the read model has it.
fn refusal(side: Side, order: &Row) -> Option<String> {
    let text = |field: &str| order.get(field).and_then(Value::as_str);
    let reason = text("cancellation_unavailable_reason");
    // Its payment may still be captured, so only Payments can end it.
    if side == Side::Buyer && reason == Some("payment-unresolved") {
        return Some(UNRESOLVED.into());
    }
    let is_pending = matches!(
        text("status"),
        Some("pending-payment" | "pending-reservation")
    );
    if is_pending || order.get("self_service_cancellation_available") == Some(&Value::Bool(true)) {
        return None;
    }
    let (order, orders) = match side {
        Side::Buyer => ("Purchase", "purchases"),
        Side::Seller => ("Sale", "sales"),
    };
    Some(match reason {
        Some("fulfillment-pending") => format!(
            "{order} cancellation is not ready yet because its shipment is still being set up. Try again in a few minutes, and contact support if this does not change."
        ),
        Some("shipment-cancelled") => format!(
            "{order} cancellation is now handled through support because its shipment was cancelled."
        ),
        Some("fulfillment-started") => format!(
            "{order} cancellation is now handled through support because fulfillment has started."
        ),
        _ => format!("Only pending {orders} can be cancelled."),
    })
}

pub async fn cancel(db: &Pool, side: Side, id: &str, maker: &Maker) -> Result<Answer, Stop> {
    let (sql, missing, reason) = match side {
        Side::Buyer => (PURCHASE, PURCHASE_NOT_FOUND, "buyer-cancelled"),
        Side::Seller => (SALE, SALE_NOT_FOUND, "seller-cancelled"),
    };
    let mut session = db.session().await?;
    let account = maker.account();
    let of = [(&id as _, Type::TEXT), (&account as _, Type::TEXT)];
    let found = session.query(sql, &of).await?;
    let found = found.first().ok_or_else(|| Stop::refused(missing))?;
    let order = node_row(found).map_err(|_| unread())?;
    if let Some(refusal) = refusal(side, &order) {
        return Err(Stop::Refused(refusal));
    }
    let lines = session.query(LISTINGS, &of[..1]).await?;
    let listings = lines.iter().map(|row| column(row, 0));
    let listings = listings.collect::<Result<Vec<String>, _>>()?;

    let cancelled = together(&mut session, async |session| {
        // The append comes last: its event store lock is held until the commit.
        release(session, &order, &listings).await?;
        append(session, id, reason, maker).await
    });
    // It is one transaction, so nothing of it was stored then.
    let (version, stored) = cancelled.await.map_err(|stop| match stop {
        Stop::Overtaken => Stop::Answered(Answer::error(StatusCode::CONFLICT, "conflict", CHANGED)),
        stop => stop,
    })?;
    maker.tell(&stored);
    Ok(Answer::ok(
        json!({ "id": id, "version": version, "status": "cancelled" }),
    ))
}

/// Gives a buyer's purchase limits back what an order took of them.
async fn release(session: &mut Session, order: &Row, listings: &[String]) -> Result<(), Stop> {
    let text = |field: &str| order.get(field).and_then(Value::as_str);
    let reference = text("source_reference_id").filter(|reference| !reference.is_empty());
    let Some(reference) = reference.filter(|_| !listings.is_empty()) else {
        return Ok(());
    };
    let source = text("source_type").ok_or_else(unread)?;
    let buyer = text("buyer_account_id").ok_or_else(unread)?;
    release_of(session, [source, reference, buyer], listings).await
}

/// Gives a buyer's purchase limits back what a checkout, by its kind and id, took of them for these
/// listings.
pub async fn release_of(
    session: &mut Session,
    [source, reference, buyer]: [&str; 3],
    listings: &[String],
) -> Result<(), Stop> {
    let claim: [Param<'_>; 4] = [
        (&source, Type::TEXT),
        (&reference, Type::TEXT),
        (&buyer, Type::TEXT),
        (&listings, Type::TEXT_ARRAY),
    ];
    let mut released = Vec::new();
    for row in &session.query(RELEASE, &claim).await? {
        released.push(Released::read(row)?);
    }
    give_back(session, buyer, released).await
}

/// Units of a listing that a claim had, and the day it took them.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Released {
    listing: String,
    quantity: i32,
    day: String,
}

impl Released {
    pub fn read(row: &chase_sets_event_store::Row) -> Result<Self, Stop> {
        Ok(Self {
            listing: column(row, 0)?,
            quantity: column(row, 1)?,
            day: column(row, 2)?,
        })
    }
}

/// `decrementPurchaseLimitUsage`
pub async fn give_back(
    session: &mut Session,
    buyer: &str,
    mut released: Vec<Released>,
) -> Result<(), Stop> {
    // Everyone takes the listings in one order.
    released.sort_unstable();
    for Released {
        listing,
        quantity,
        day,
    } in &released
    {
        let given: [Param<'_>; 4] = [
            (&buyer, Type::TEXT),
            (listing, Type::TEXT),
            (day, Type::TEXT),
            (quantity, Type::INT4),
        ];
        session.execute(GIVE_BACK, &given).await?;
    }
    Ok(())
}

/// The version the order's stream has once it is cancelled, and what that stored: nothing where it
/// was already.
async fn append(
    session: &mut Session,
    id: &str,
    reason: &str,
    maker: &Maker,
) -> Result<(i64, Vec<Stored>), Stop> {
    let stream = format!("ordering.order-{id}");
    let history = history(session, &stream).await?;
    let version = history.len() as i64;
    let order = folded(history)?;
    if !order.known {
        return Err(Stop::refused("Order must be created first."));
    }
    if order.status == Some("cancelled") {
        return Ok((version, Vec::new()));
    }
    let payload = order.cancelled(&now(), reason, &order.requests);
    let event = NewEvent {
        kind: CANCELLED,
        payload: payload.ok_or_else(unknown)?,
        metadata: Value::Null,
    };
    let stored = maker.append(session, &stream, version, &event).await?;
    Ok((version + 1, stored))
}

/// `evolveOrderingOrder` over a whole stream.
pub fn folded(history: Vec<Stored>) -> Result<Order, Failed> {
    Order::fold(&facts(history)).ok_or_else(unknown)
}

/// Stored events as the projections read them.
pub fn facts(history: Vec<Stored>) -> Vec<Fact> {
    let facts = history.into_iter().map(|event| Fact {
        id: event.id,
        stream: String::new(),
        version: event.version,
        position: event.position,
        kind: event.kind,
        payload: event.payload,
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    });
    facts.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_order_is_cancelled_until_something_depends_on_it() {
        let told = |side, status: &str, available: bool, reason: Option<&str>| {
            let order = json!({
                "status": status,
                "self_service_cancellation_available": available,
                "cancellation_unavailable_reason": reason,
            });
            refusal(side, order.as_object().unwrap())
        };
        for status in ["pending-payment", "pending-reservation"] {
            let unresolved = Some("payment-unresolved");
            assert_eq!(told(Side::Buyer, status, true, None), None);
            assert_eq!(
                told(Side::Buyer, status, false, unresolved).unwrap(),
                UNRESOLVED
            );
            assert_eq!(told(Side::Seller, status, true, None), None);
        }
        let ready = "ready-for-fulfillment";
        assert_eq!(told(Side::Seller, ready, true, None), None);
        for (reason, says) in [
            ("fulfillment-pending", " cancellation is not ready yet "),
            ("shipment-cancelled", "because its shipment was cancelled."),
            ("fulfillment-started", "because fulfillment has started."),
        ] {
            for (side, order) in [(Side::Buyer, "Purchase"), (Side::Seller, "Sale")] {
                let told = told(side, ready, false, Some(reason)).unwrap();
                assert!(told.starts_with(order) && told.contains(says), "{told}");
            }
        }
        for reason in [None, Some("already-cancelled"), Some("payment-pending")] {
            let told = |side| told(side, "cancelled", false, reason).unwrap();
            assert_eq!(
                told(Side::Buyer),
                "Only pending purchases can be cancelled."
            );
            assert_eq!(told(Side::Seller), "Only pending sales can be cancelled.");
        }
    }
}
