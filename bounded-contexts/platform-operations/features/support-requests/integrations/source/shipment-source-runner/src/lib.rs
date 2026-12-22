//! The leased support shipment source projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, readiness or
//! serving change. A stored shipment fact becomes the one statement of the
//! incumbent `buildSupportShipmentSourceProjectionHandlers`. A return shipment
//! the carrier accepted or delivered, or a facility took in, is recorded on its
//! support case instead: the case's stream is read whole, folded and decided as
//! `RecordSupportRemedyEffect` is, and what it decides is appended. See the
//! README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use chase_sets_support_request_page_runner::value::{Js, member, text};
pub use chase_sets_support_request_page_runner::{Statement, Stop, bind};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod case;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "support.shipment-source-projection";
pub const PROJECTION: &str = "support-shipment-source-projection";
pub const CHECKPOINT: &str = "support-shipment-source-projection:fulfillment:v2";
pub const LEASE: &str = "projection-group:platform-operations.support-shipment-source-projection";
pub const CREATED: &str = "fulfillment.shipment.created";
pub const DISPATCHED: &str = "fulfillment.shipment.dispatched";
pub const DELIVERED: &str = "fulfillment.shipment.delivered";
pub const RETURNED: &str = "fulfillment.shipment.returned";
pub const EXCEPTION_RAISED: &str = "fulfillment.shipment.exception-raised";
pub const FACILITY_INTAKE: &str = "fulfillment.return-shipment.facility-intake-completed.v1";
pub const CARRIER_ACCEPTED: &str = "fulfillment.return-shipment.carrier-accepted.v1";
pub const RETURN_DELIVERED: &str = "fulfillment.return-shipment.delivered.v1";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 8] = [
    CREATED,
    DISPATCHED,
    DELIVERED,
    RETURNED,
    EXCEPTION_RAISED,
    FACILITY_INTAKE,
    CARRIER_ACCEPTED,
    RETURN_DELIVERED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["support_shipment_sources"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "fulfillment",
    target: "platform-operations",
    version: 2,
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
    rejected: "support shipment source mutation rejected",
    interrupted: "support shipment source transaction interrupted",
};

/// The incumbent's statements, byte for byte.
pub const CREATED_SQL: &str = "INSERT INTO support_shipment_sources (\n           shipment_id,\n           order_id,\n           buyer_account_id,\n           seller_account_id,\n           status,\n           tracking_identifier,\n           created_at,\n           updated_at,\n           dispatched_at,\n           delivered_at,\n           returned_at,\n           exception_type,\n           exception_notes\n         ) VALUES ($1, $2, $3, $4, 'created', NULL, $5, $5, NULL, NULL, NULL, NULL, NULL)\n         ON CONFLICT (shipment_id) DO UPDATE\n         SET order_id = EXCLUDED.order_id,\n             buyer_account_id = EXCLUDED.buyer_account_id,\n             seller_account_id = EXCLUDED.seller_account_id,\n             updated_at = EXCLUDED.updated_at";
pub const DISPATCHED_SQL: &str = "UPDATE support_shipment_sources\n         SET status = 'dispatched',\n             dispatched_at = $2,\n             updated_at = $2\n         WHERE shipment_id = $1";
pub const DELIVERED_SQL: &str = "UPDATE support_shipment_sources\n         SET status = 'delivered',\n             tracking_identifier = COALESCE($2, tracking_identifier),\n             delivered_at = $3,\n             updated_at = $3\n         WHERE shipment_id = $1";
pub const RETURNED_SQL: &str = "UPDATE support_shipment_sources\n         SET status = 'returned',\n             returned_at = $2,\n             exception_notes = COALESCE($3, exception_notes),\n             updated_at = $2\n         WHERE shipment_id = $1";
pub const EXCEPTION_SQL: &str = "UPDATE support_shipment_sources\n         SET status = 'exception',\n             exception_type = $2,\n             exception_notes = $3,\n             updated_at = $4\n         WHERE shipment_id = $1";
/// The refund trigger of the case's remedy, from the case's page.
pub const TRIGGER_SQL: &str = "SELECT remedy->>'refundTrigger' AS refund_trigger\n     FROM support_request_pages\n     WHERE support_request_id = $1\n       AND remedy->>'remedyId' = $2";

/// What a handled fact does.
#[derive(Debug, PartialEq)]
pub enum Planned<'a> {
    /// One statement over the shipment's row.
    Write(Statement),
    /// A remedy effect to record on a support case.
    Effect(Effect<'a>),
}

/// The `recordRemedyEffect` call a return shipment fact makes: always a
/// satisfied effect without a coverage, a refund or an amount.
#[derive(Debug, PartialEq)]
pub struct Effect<'a> {
    pub request: Js<'a>,
    pub remedy: Js<'a>,
    pub kind: &'static str,
    /// The refund trigger the remedy must have for this effect to be recorded.
    /// A facility's intake is recorded whatever the trigger.
    pub trigger: Option<&'static str>,
    pub key: Js<'a>,
    pub at: Js<'a>,
    pub reason: &'static str,
    pub source_type: &'a str,
    pub source_id: &'a str,
}

impl Effect<'_> {
    /// The support case's stream. An id that is an array or object is refused.
    pub fn stream(&self) -> Result<String, Stop> {
        Ok(format!("support.support-request-{}", text(self.request)?))
    }

    /// The read that decides whether a carrier milestone is recorded, and the
    /// trigger its row must name.
    pub fn lookup(&self) -> Result<Option<(Statement, &'static str)>, Stop> {
        let Some(trigger) = self.trigger else {
            return Ok(None);
        };
        let values = vec![bind(self.request)?, bind(self.remedy)?];
        let sql = TRIGGER_SQL;
        Ok(Some((Statement { sql, values }, trigger)))
    }
}

/// The incumbent's step for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Planned<'_>>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    if !row.payload.is_object() {
        return Err(Stop::Data);
    }
    let of = |name: &str| row.payload.get(name);
    let write = |sql, names: &[&str]| -> Result<_, Stop> {
        let values = names
            .iter()
            .map(|name| bind(of(name)))
            .collect::<Result<_, _>>()?;
        Ok(Some(Planned::Write(Statement { sql, values })))
    };
    let effect = |kind, trigger, key, at, reason| {
        Ok(Some(Planned::Effect(Effect {
            request: of("supportRequestId"),
            remedy: of("remedyId"),
            kind,
            trigger,
            key,
            at,
            reason,
            source_type: &row.kind,
            source_id: &row.id,
        })))
    };
    match kind {
        CREATED => write(
            CREATED_SQL,
            &[
                "shipmentId",
                "orderId",
                "buyerAccountId",
                "sellerAccountId",
                "createdAt",
            ],
        ),
        DISPATCHED => write(DISPATCHED_SQL, &["shipmentId", "dispatchedAt"]),
        DELIVERED => write(
            DELIVERED_SQL,
            &["shipmentId", "trackingIdentifier", "deliveredAt"],
        ),
        RETURNED => write(RETURNED_SQL, &["shipmentId", "returnedAt", "reason"]),
        EXCEPTION_RAISED => write(
            EXCEPTION_SQL,
            &["shipmentId", "exceptionType", "notes", "raisedAt"],
        ),
        FACILITY_INTAKE => {
            let intake = of("intake");
            effect(
                "facility-intake",
                None,
                member(intake, "idempotencyKey")?,
                member(intake, "receivedAt")?,
                "facility-intake-completed",
            )
        }
        // A milestone without its metadata throws before its page is read.
        CARRIER_ACCEPTED => effect(
            "carrier-accepted",
            Some("carrier-accepted"),
            member(of("metadata"), "idempotencyKey")?,
            of("occurredAt"),
            "return-carrier-accepted",
        ),
        _ => effect(
            "return-delivered",
            Some("delivered"),
            member(of("metadata"), "idempotencyKey")?,
            of("deliveredAt"),
            "return-delivered",
        ),
    }
}
