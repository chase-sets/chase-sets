//! The leased Ordering review opportunity group: Ordering's order facts,
//! Fulfillment's shipment facts, Platform Operations' support request facts
//! and Marketplace's review and review opportunity facts into Ordering's review
//! source pages, all four subscriptions under the group's one lease in
//! manifest order, with the group's replay-only reset-and-replay recovery and
//! the operator's blocked-stream retry of any member. No bootstrap, wake or
//! readiness. Each fact becomes the incumbent
//! `buildOrderingReputationProjectionHandlers` handler's statements, with the
//! values node-postgres would bind; the order lookups run in the pass's
//! transaction between them, as the incumbent's do.
pub const SUBSCRIPTION: &str = "ordering.order-review-opportunity-projection";
pub const PROJECTION: &str = "ordering-order-review-opportunity-projection";
pub const LEASE: &str = "projection-group:ordering.ordering-order-review-opportunity-projection";
pub const ORDERING_KEY: &str = "ordering-order-review-opportunity-projection:ordering:v2";
pub const FULFILLMENT_KEY: &str = "ordering-order-review-opportunity-projection:fulfillment:v2";
pub const SUPPORT_KEY: &str = "ordering-order-review-opportunity-projection:platform-operations:v2";
pub const MARKETPLACE_KEY: &str = "ordering-order-review-opportunity-projection:marketplace:v2";

pub const ORDER_CREATED: &str = "ordering.order.created";
pub const ORDER_CANCELLED: &str = "ordering.order.cancelled";
pub const SHIPMENT_CREATED: &str = "fulfillment.shipment.created";
pub const SHIPMENT_DELIVERED: &str = "fulfillment.shipment.delivered";
pub const SUPPORT_OPENED: &str = "support.support-request.opened";
pub const SUPPORT_RESOLVED: &str = "support.support-request.resolved";
pub const SUPPORT_CANCELLED: &str = "support.support-request.cancelled";
pub const REMEDY_AUTHORIZED: &str = "support.support-request.remedy-authorized.v1";
pub const REVIEW_SUBMITTED: &str = "marketplace.review.submitted";
pub const REVIEW_UPDATED: &str = "marketplace.review.updated";
pub const REVIEW_WITHDRAWN: &str = "marketplace.review.withdrawn";
pub const REVIEW_REVEALED: &str = "marketplace.review.revealed";
pub const HOLD_PLACED: &str = "marketplace.review-hold.placed";
pub const HOLD_EXTENDED: &str = "marketplace.review-hold.extended";
pub const HOLD_REDUCED: &str = "marketplace.review-hold.reduced";
pub const HOLD_RELEASED: &str = "marketplace.review-hold.released";
pub const HOLD_TERMINAL: &str = "marketplace.review-hold.terminal-recorded";
pub const SCORING: &str = "marketplace.review-scoring.disposition-projected.v1";
/// `reviewOpportunityFactType`.
pub const OPPORTUNITY: &str = "marketplace.review-opportunity.changed.v1";

/// Each subscription's event types, as `orderingOpportunitySourceEvents`
/// lists them and the page binds them.
pub const ORDERING_EVENT_TYPES: [&str; 2] = [ORDER_CREATED, ORDER_CANCELLED];
pub const FULFILLMENT_EVENT_TYPES: [&str; 2] = [SHIPMENT_CREATED, SHIPMENT_DELIVERED];
pub const SUPPORT_EVENT_TYPES: [&str; 4] = [
    SUPPORT_OPENED,
    SUPPORT_RESOLVED,
    SUPPORT_CANCELLED,
    REMEDY_AUTHORIZED,
];
pub const MARKETPLACE_EVENT_TYPES: [&str; 11] = [
    REVIEW_SUBMITTED,
    REVIEW_UPDATED,
    REVIEW_WITHDRAWN,
    REVIEW_REVEALED,
    HOLD_PLACED,
    HOLD_EXTENDED,
    HOLD_REDUCED,
    HOLD_RELEASED,
    HOLD_TERMINAL,
    SCORING,
    OPPORTUNITY,
];
/// The subscriptions' manifest orders.
pub const ORDERING_ORDER: u32 = 69;
pub const FULFILLMENT_ORDER: u32 = 71;
pub const SUPPORT_ORDER: u32 = 72;
pub const MARKETPLACE_ORDER: u32 = 73;
/// The group's `ownedTables`. Its reset is replay-only, so none is truncated.
pub const OWNED_TABLES: [&str; 6] = [
    "ordering_order_review_shipment_sources",
    "ordering_order_review_support_request_sources",
    "ordering_order_review_eligibility_pages",
    "ordering_order_review_pages",
    "ordering_order_review_opportunity_pages",
    "ordering_order_review_opportunity_sources",
];
/// The tables the handler writes or reads; it never touches the eligibility
/// pages.
pub const WRITTEN_TABLES: [&str; 5] = [
    "ordering_order_review_shipment_sources",
    "ordering_order_review_support_request_sources",
    "ordering_order_review_pages",
    "ordering_order_review_opportunity_pages",
    "ordering_order_review_opportunity_sources",
];

/// The incumbent's statements, verbatim, in the order the handler reaches them.
pub const OPPORTUNITY_SQL: &str = r#"INSERT INTO ordering_order_review_opportunity_pages (order_id, generation, source_position, fact, valid)
             VALUES ($1, $2, $3, $4::jsonb, $5)
             ON CONFLICT (order_id) DO UPDATE SET generation = GREATEST(ordering_order_review_opportunity_pages.generation, EXCLUDED.generation),
               source_position = EXCLUDED.source_position, fact = EXCLUDED.fact, valid = EXCLUDED.valid
             WHERE EXCLUDED.source_position > ordering_order_review_opportunity_pages.source_position
               AND (NOT EXCLUDED.valid OR EXCLUDED.generation > ordering_order_review_opportunity_pages.generation)"#;
pub const SUPPORT_RECORD_SQL: &str = r#"INSERT INTO ordering_order_review_support_request_sources (support_request_id, order_id, status, updated_at)
               VALUES ($1, $2, 'observed', $3) ON CONFLICT (support_request_id) DO UPDATE SET order_id = EXCLUDED.order_id"#;
pub const SUPPORT_LOOKUP_SQL: &str = r#"SELECT order_id FROM ordering_order_review_support_request_sources WHERE support_request_id = $1"#;
pub const SHIPMENT_CREATED_SQL: &str = r#"INSERT INTO ordering_order_review_shipment_sources (shipment_id, order_id, status, created_at, updated_at, delivered_at)
             VALUES ($1, $2, 'awaiting-package', $3, $3, NULL)
             ON CONFLICT (shipment_id) DO UPDATE SET order_id = EXCLUDED.order_id, updated_at = EXCLUDED.updated_at"#;
pub const SHIPMENT_DELIVERED_SQL: &str = r#"UPDATE ordering_order_review_shipment_sources SET status = 'delivered', delivered_at = $2, updated_at = $2
             WHERE shipment_id = $1 RETURNING order_id"#;
pub const REVIEW_SUBMITTED_SQL: &str = r#"INSERT INTO ordering_order_review_pages (review_id, order_id, author_account_id, subject_account_id, author_role,
               status, submitted_at, updated_at, withdrawn_at)
             VALUES ($1, $2, $3, $4, $5, 'active', $6, $6, NULL)
             ON CONFLICT (review_id) DO NOTHING"#;
pub const REVIEW_LOOKUP_SQL: &str =
    r#"SELECT order_id FROM ordering_order_review_pages WHERE review_id = $1"#;
pub const REVIEW_WITHDRAWN_SQL: &str = r#"UPDATE ordering_order_review_pages SET status = 'withdrawn', withdrawn_at = $2, updated_at = $2 WHERE review_id = $1"#;
pub const SOURCES_SQL: &str = r#"INSERT INTO ordering_order_review_opportunity_sources (order_id, source_context_name, source_position)
           VALUES ($1, $2, $3) ON CONFLICT (order_id, source_context_name) DO UPDATE
           SET source_position = GREATEST(ordering_order_review_opportunity_sources.source_position, EXCLUDED.source_position)"#;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod time;

use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "ordering",
        version: 2,
        revision: 2,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "review opportunity mutation rejected",
        interrupted: "review opportunity transaction interrupted",
    }
}

pub const ORDERING: Replay = replay("ordering", ORDERING_KEY, &ORDERING_EVENT_TYPES);
pub const FULFILLMENT: Replay = replay("fulfillment", FULFILLMENT_KEY, &FULFILLMENT_EVENT_TYPES);
pub const SUPPORT: Replay = replay("platform-operations", SUPPORT_KEY, &SUPPORT_EVENT_TYPES);
pub const MARKETPLACE: Replay = replay("marketplace", MARKETPLACE_KEY, &MARKETPLACE_EVENT_TYPES);

/// One incumbent statement and the values node-postgres would bind: SQL NULL
/// or its text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A read that ends a fact before any of its statements run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// A shape this port does not bind or evaluate (a payload that is not an
    /// object, an array or object member bound directly, or a fact time whose
    /// `Date.parse` this port does not evaluate): the member stalls without
    /// writing.
    Stall(&'static str),
    /// The handler throws: both sides quarantine the stream.
    Throw(&'static str),
}

/// What the Platform Operations handler does with a support request id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SupportStep {
    /// The fact names its order: record the request's order.
    Record(Statement),
    /// It does not: the order becomes the stored request's (`SUPPORT_LOOKUP_SQL`).
    Lookup(String),
}

/// The handler's path for a fact other than a review opportunity. Each step
/// runs in this order, as the incumbent's do; `order` starts as the fact's
/// string `orderId` and each lookup replaces it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceSteps {
    /// The source context, as the handler names it.
    pub source: &'static str,
    /// `event.globalPosition`.
    pub position: String,
    pub order: Option<String>,
    pub support: Option<SupportStep>,
    pub shipment_created: Option<Statement>,
    /// `SHIPMENT_DELIVERED_SQL`, whose returned order replaces `order`.
    pub delivered: Option<Statement>,
    pub submitted: Option<Statement>,
    /// A string `reviewId`: when `order` is still empty here, it becomes the
    /// stored review's (`REVIEW_LOOKUP_SQL`).
    pub review: Option<String>,
    pub withdrawn: Option<Statement>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// A review opportunity fact's page upsert, and nothing else.
    Opportunity(Statement),
    /// Every other fact.
    Source(Box<SourceSteps>),
}

/// Whether an order id is truthy in JavaScript: a non-empty string.
pub fn truthy(order: &Option<String>) -> bool {
    order.as_deref().is_some_and(|o| !o.is_empty())
}

/// The source context a type's handler names, or `None` for a type no
/// subscription takes.
fn source_of(kind: &str) -> Option<&'static str> {
    [
        (&ORDERING_EVENT_TYPES[..], "ordering"),
        (&FULFILLMENT_EVENT_TYPES[..], "fulfillment"),
        (&SUPPORT_EVENT_TYPES[..], "platform-operations"),
        (&MARKETPLACE_EVENT_TYPES[..], "marketplace"),
    ]
    .into_iter()
    .find(|(types, _)| types.contains(&kind))
    .map(|(_, source)| source)
}

/// node-postgres's `prepareValue`: undefined and null are NULL, a string
/// itself, and a number or boolean its JavaScript `toString`. Arrays and
/// objects (a PostgreSQL array literal or JSON text) are not ported.
fn bind(data: &Map<String, Value>, key: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Stall(key)),
        Some(value) => Some(js::stringify(value)),
    })
}

fn string<'v>(data: &'v Map<String, Value>, key: &str) -> Option<&'v str> {
    data.get(key).and_then(Value::as_str)
}

fn statement(
    data: &Map<String, Value>,
    sql: &'static str,
    keys: &[&'static str],
) -> Result<Statement, Stop> {
    Ok(Statement {
        sql,
        values: keys
            .iter()
            .map(|key| bind(data, key))
            .collect::<Result<_, _>>()?,
    })
}

/// The handler's work for a fact, or `None` for a type none of the
/// subscriptions take.
pub fn plan(row: &Fact) -> Option<Result<Plan, Stop>> {
    let source = source_of(&row.kind)?;
    Some(plan_for(row, source))
}

fn plan_for(row: &Fact, source: &'static str) -> Result<Plan, Stop> {
    // The incumbent's page read refuses a payload that is not an object.
    let data = row.payload.as_object().ok_or(Stop::Stall("data"))?;
    let position = row.position.to_string();
    if row.kind == OPPORTUNITY {
        let valid = changed_v1(&row.payload)?;
        let order = match data.get("orderId") {
            Some(Value::String(order)) if !order.is_empty() => order.clone(),
            _ => return Err(Stop::Throw("orderId")),
        };
        let generation = match data.get("generation") {
            Some(Value::String(g)) if is_position(g) => g.clone(),
            _ => "0".into(),
        };
        return Ok(Plan::Opportunity(Statement {
            sql: OPPORTUNITY_SQL,
            values: vec![
                Some(order),
                Some(generation),
                Some(position),
                valid.then(|| js::stringify(&row.payload)),
                Some(valid.to_string()),
            ],
        }));
    }
    let order = string(data, "orderId").map(str::to_owned);
    let support = match (source, string(data, "supportRequestId")) {
        ("platform-operations", Some(request)) if truthy(&order) => {
            Some(SupportStep::Record(Statement {
                sql: SUPPORT_RECORD_SQL,
                values: vec![
                    Some(request.to_owned()),
                    order.clone(),
                    Some(row.recorded_at.clone()),
                ],
            }))
        }
        ("platform-operations", Some(request)) => Some(SupportStep::Lookup(request.to_owned())),
        _ => None,
    };
    let only =
        |kind: &str, sql: &'static str, keys: &[&'static str]| -> Result<Option<Statement>, Stop> {
            if row.kind == kind {
                statement(data, sql, keys).map(Some)
            } else {
                Ok(None)
            }
        };
    Ok(Plan::Source(Box::new(SourceSteps {
        source,
        position,
        support,
        shipment_created: only(
            SHIPMENT_CREATED,
            SHIPMENT_CREATED_SQL,
            &["shipmentId", "orderId", "createdAt"],
        )?,
        delivered: only(
            SHIPMENT_DELIVERED,
            SHIPMENT_DELIVERED_SQL,
            &["shipmentId", "deliveredAt"],
        )?,
        submitted: only(
            REVIEW_SUBMITTED,
            REVIEW_SUBMITTED_SQL,
            &[
                "reviewId",
                "orderId",
                "authorAccountId",
                "subjectAccountId",
                "authorRole",
                "submittedAt",
            ],
        )?,
        review: string(data, "reviewId").map(str::to_owned),
        withdrawn: only(
            REVIEW_WITHDRAWN,
            REVIEW_WITHDRAWN_SQL,
            &["reviewId", "withdrawnAt"],
        )?,
        order,
    })))
}

/// `isReviewOpportunityPosition` of a string: a canonical decimal no larger
/// than PostgreSQL's bigint.
pub fn is_position(value: &str) -> bool {
    let bytes = value.as_bytes();
    let canonical = value == "0"
        || (matches!(bytes.first(), Some(b'1'..=b'9'))
            && bytes.len() <= 19
            && bytes.iter().all(u8::is_ascii_digit));
    canonical && value.parse::<u64>().is_ok_and(|n| n <= i64::MAX as u64)
}

fn position(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::String(s)) if is_position(s))
}

/// `closed`: an object with exactly these keys.
fn closed<'v>(value: Option<&'v Value>, keys: &[&str]) -> Option<&'v Map<String, Value>> {
    match value {
        Some(Value::Object(fields))
            if fields.len() == keys.len() && keys.iter().all(|key| fields.contains_key(*key)) =>
        {
            Some(fields)
        }
        _ => None,
    }
}

/// `text`: a string of 1 to 256 UTF-16 code units.
fn text(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::String(s)) if (1..=256).contains(&js::length(s)))
}

/// `instant`'s pattern:
/// `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$`.
fn instant_form(s: &str) -> bool {
    let b = s.as_bytes();
    let digits = |range: std::ops::Range<usize>| {
        b.get(range)
            .is_some_and(|part| part.iter().all(u8::is_ascii_digit))
    };
    if b.len() < 20
        || !digits(0..4)
        || b[4] != b'-'
        || !digits(5..7)
        || b[7] != b'-'
        || !digits(8..10)
        || b[10] != b'T'
        || !digits(11..13)
        || b[13] != b':'
        || !digits(14..16)
        || b[16] != b':'
        || !digits(17..19)
    {
        return false;
    }
    let mut at = 19;
    if b[at] == b'.' {
        let count = b[at + 1..]
            .iter()
            .take_while(|c| c.is_ascii_digit())
            .count();
        if !(1..=6).contains(&count) {
            return false;
        }
        at += 1 + count;
    }
    match &b[at..] {
        [b'Z'] => true,
        [b'+' | b'-', _, _, b':', _, _] => digits(at + 1..at + 3) && digits(at + 4..at + 6),
        _ => false,
    }
}

/// `instant`: the pattern, then a finite `Date.parse`. A matching text
/// whose `Date.parse` this port does not evaluate stalls.
fn instant(value: Option<&Value>) -> Result<bool, Stop> {
    let Some(Value::String(s)) = value else {
        return Ok(false);
    };
    if !instant_form(s) {
        return Ok(false);
    }
    match time::parse(s) {
        time::Parsed::Ms(_) => Ok(true),
        time::Parsed::NaN => Ok(false),
        time::Parsed::Unknown => Err(Stop::Stall("instant")),
    }
}

const SLOT_KEYS: [&str; 7] = [
    "authorRole",
    "eligibleAt",
    "effectiveDeadlineAt",
    "submissionState",
    "held",
    "activeReviewId",
    "activeReviewRevealedAt",
];

/// `slot`, evaluated in the incumbent's order so a later member is read only
/// when every earlier one holds.
fn slot(value: Option<&Value>, role: &str) -> Result<bool, Stop> {
    if matches!(value, Some(Value::Null)) {
        return Ok(true);
    }
    let Some(s) = closed(value, &SLOT_KEYS) else {
        return Ok(false);
    };
    if s.get("authorRole").and_then(Value::as_str) != Some(role)
        || !instant(s.get("eligibleAt"))?
        || !instant(s.get("effectiveDeadlineAt"))?
    {
        return Ok(false);
    }
    let state = s.get("submissionState").and_then(Value::as_str);
    if !matches!(state, Some("allowed" | "held" | "expired"))
        || !s.get("held").is_some_and(Value::is_boolean)
    {
        return Ok(false);
    }
    let review = s.get("activeReviewId");
    if !(matches!(review, Some(Value::Null)) || text(review)) {
        return Ok(false);
    }
    let revealed = s.get("activeReviewRevealedAt");
    if matches!(revealed, Some(Value::Null)) {
        return Ok(true);
    }
    if matches!(review, Some(Value::Null)) {
        return Ok(false);
    }
    instant(revealed)
}

const FACT_KEYS: [&str; 10] = [
    "factSchemaVersion",
    "orderId",
    "buyerAccountId",
    "sellerAccountId",
    "generation",
    "sourceGeneration",
    "provenance",
    "generatedAt",
    "buyerToSeller",
    "sellerToBuyer",
];
const PROVENANCE_KEYS: [&str; 4] = ["ordering", "fulfillment", "support", "marketplace"];

/// `isReviewOpportunityChangedV1`, evaluated in the incumbent's order.
pub fn changed_v1(value: &Value) -> Result<bool, Stop> {
    let Some(fact) = closed(Some(value), &FACT_KEYS) else {
        return Ok(false);
    };
    let generation = fact.get("generation");
    if fact.get("factSchemaVersion").and_then(Value::as_f64) != Some(1.0)
        || !text(fact.get("orderId"))
        || !text(fact.get("buyerAccountId"))
        || !text(fact.get("sellerAccountId"))
        || !position(generation)
        || generation.and_then(Value::as_str) == Some("0")
        || !text(fact.get("sourceGeneration"))
    {
        return Ok(false);
    }
    match closed(fact.get("provenance"), &PROVENANCE_KEYS) {
        Some(provenance) if provenance.values().all(|v| position(Some(v))) => {}
        _ => return Ok(false),
    }
    Ok(instant(fact.get("generatedAt"))?
        && slot(fact.get("buyerToSeller"), "buyer")?
        && slot(fact.get("sellerToBuyer"), "seller")?)
}
