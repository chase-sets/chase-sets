//! The leased Settlement support hold release group: what ends a hold on a
//! seller's funds that the hold's own facts do not say. Payments' warnings,
//! disputes and refunds, Settlement's coverage settlements, refund debits and
//! operator releases, and Platform Operations' refund resolutions become four
//! tables, all three subscriptions under the group's one lease in manifest
//! order, with the group's replay-only reset-and-replay recovery and the
//! operator's blocked-stream retry of any member. No bootstrap, wake or
//! readiness.
pub const SUBSCRIPTION: &str = "settlement.support-hold-release-projection";
pub const PROJECTION: &str = "settlement-support-hold-release-projection";
pub const LEASE: &str = "projection-group:settlement.settlement-support-hold-release-projection";
pub const PAYMENTS_KEY: &str = "settlement-support-hold-release-projection:payments:v1";
pub const SETTLEMENT_KEY: &str = "settlement-support-hold-release-projection:settlement:v2";
pub const SUPPORT_KEY: &str = "settlement-support-hold-release-projection:platform-operations:v1";
pub const PAYMENTS_EVENT_TYPES: [&str; 3] = [DISPUTED, FRAUD_WARNING, REFUNDED];
pub const SETTLEMENT_EVENT_TYPES: [&str; 3] = [COVERAGE_SETTLED, OPERATOR_RELEASED, LEDGER_POSTED];
pub const SUPPORT_EVENT_TYPES: [&str; 2] = [RESOLVED, REFUND_RELEASED];
/// The subscriptions' manifest orders.
pub const PAYMENTS_ORDER: u32 = 14;
pub const SETTLEMENT_ORDER: u32 = 15;
pub const SUPPORT_ORDER: u32 = 82;
pub const OWNED_TABLES: [&str; 4] = [
    "settlement_support_hold_releases",
    "settlement_support_hold_operator_releases",
    "settlement_support_hold_release_waits",
    "settlement_support_hold_release_facts",
];

pub const DISPUTED: &str = "payments.payment-disputed";
pub const FRAUD_WARNING: &str = "payments.payment-fraud-warning-received";
pub const REFUNDED: &str = "payments.payment-refunded";
pub const COVERAGE_SETTLED: &str = "settlement.protection-coverage.settled.v1";
pub const OPERATOR_RELEASED: &str = "settlement.support-hold-operator-release.recorded";
pub const LEDGER_POSTED: &str = "settlement.wallet.ledger-entry-posted";
pub const RESOLVED: &str = "support.support-request.resolved";
pub const REFUND_RELEASED: &str = "support.support-request.refund-released.v1";

/// The incumbent's statements, verbatim.
pub const AWAIT_SQL: &str = r#"INSERT INTO settlement_support_hold_release_waits (support_request_id, order_id, awaits)
     VALUES ($1, $2, $3)
     ON CONFLICT (support_request_id, awaits) DO NOTHING"#;
pub const FACT_SQL: &str = r#"INSERT INTO settlement_support_hold_release_facts AS fact (fact_id, order_id, ends, release_reason, occurred_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (fact_id) DO UPDATE
     SET order_id = COALESCE(fact.order_id, EXCLUDED.order_id),
         ends = COALESCE(fact.ends, EXCLUDED.ends),
         occurred_at = COALESCE(fact.occurred_at, EXCLUDED.occurred_at)"#;
pub const RELEASE_SQL: &str = r#"INSERT INTO settlement_support_hold_releases (support_request_id, release_reason, released_at)
     SELECT hold.support_request_id, fact.release_reason, fact.occurred_at
     FROM settlement_support_hold_release_waits AS hold
     JOIN settlement_support_hold_release_facts AS fact
       ON fact.ends = hold.awaits
       AND (fact.order_id = hold.order_id OR fact.order_id IS NULL)
     WHERE (hold.support_request_id = $1 OR fact.fact_id = $2)
       AND fact.occurred_at IS NOT NULL
     ORDER BY fact.occurred_at, fact.fact_id
     ON CONFLICT (support_request_id) DO NOTHING"#;
pub const AWAIT_REFUND_SQL: &str = r#"INSERT INTO settlement_support_hold_release_waits (support_request_id, order_id, awaits)
         SELECT DISTINCT support_request_id, order_id, $2
         FROM settlement_support_hold_release_waits
         WHERE support_request_id = $1
         ON CONFLICT (support_request_id, awaits) DO NOTHING"#;
pub const OPERATOR_SQL: &str = r#"INSERT INTO settlement_support_hold_operator_releases
           (support_request_id, hold_stream_version, release_reason, released_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (support_request_id, hold_stream_version) DO NOTHING"#;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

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
        target: "settlement",
        version,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "support hold release mutation rejected",
        interrupted: "support hold release transaction interrupted",
    }
}

pub const PAYMENTS: Replay = replay("payments", 1, PAYMENTS_KEY, &PAYMENTS_EVENT_TYPES);
pub const SETTLEMENT: Replay = replay("settlement", 2, SETTLEMENT_KEY, &SETTLEMENT_EVENT_TYPES);
pub const SUPPORT: Replay = replay("platform-operations", 1, SUPPORT_KEY, &SUPPORT_EVENT_TYPES);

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
    /// A shape this port does not bind or render (a payload that is not an
    /// object, an array or object member, or orders given as a string the
    /// incumbent iterates by character): the member stalls without writing.
    Stall(&'static str),
    /// A read that throws in the incumbent: both sides poison the stream.
    Throw(&'static str),
}

/// A payload member as JavaScript reads it: `None` is `undefined`.
type Read<'v> = Option<&'v Value>;

/// A property read: `undefined` on any value without it, and a TypeError on
/// null or undefined.
fn prop<'v>(value: Read<'v>, key: &str, field: &'static str) -> Result<Read<'v>, Stop> {
    match value {
        None | Some(Value::Null) => Err(Stop::Throw(field)),
        Some(Value::Object(fields)) => Ok(fields.get(key)),
        Some(_) => Ok(None),
    }
}

/// node-postgres's `prepareValue`: undefined and null are NULL, a string
/// itself, and a number or boolean its JavaScript `toString`.
fn bind(value: Read<'_>, field: &'static str) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(other) => text(Some(other), field).map(Some),
    }
}

/// `String(value)` as a template literal renders a primitive. Arrays and
/// objects are not ported.
fn text(value: Read<'_>, field: &'static str) -> Result<String, Stop> {
    Ok(match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(n @ Value::Number(_)) => js::stringify(n),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Stall(field)),
    })
}

/// `SameValueZero` between a payload value and a member of a payload
/// array, as `includes` compares them. Arrays and objects are distinct references.
fn same_value_zero(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Null, Value::Null) => true,
        _ => false,
    }
}

/// The cleaning in `warningHoldKey`: runs of characters outside `[a-zA-Z0-9_]` become one
/// underscore, then leading and trailing underscores are removed.
fn clean(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut run = false;
    for c in raw.chars() {
        if c.is_ascii_alphanumeric() || c == '_' {
            out.push(c);
            run = false;
        } else if !run {
            out.push('_');
            run = true;
        }
    }
    out.trim_matches('_').to_owned()
}

fn run(sql: &'static str, values: Vec<Option<String>>) -> Statement {
    Statement { sql, values }
}

/// JavaScript truthiness of a payload member.
fn truthy(value: Read<'_>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// A member whose `replace` the handler calls: anything but a string throws.
fn string<'v>(value: Read<'v>, field: &'static str) -> Result<&'v str, Stop> {
    value.and_then(Value::as_str).ok_or(Stop::Throw(field))
}

/// `value.replace(/^prefix/, "")`.
fn without<'v>(value: &'v str, prefix: &str) -> &'v str {
    value.strip_prefix(prefix).unwrap_or(value)
}

/// `salesOf`: the payouts whose order is one of the fact's orders. The orders
/// are read once per payout, so a fact without payouts never misses them.
fn sales(data: &Map<String, Value>) -> Result<Vec<&Value>, Stop> {
    let Some(Value::Array(payouts)) = data.get("sellerPayouts") else {
        return Err(Stop::Throw("sellerPayouts"));
    };
    let mut kept = Vec::new();
    for payout in payouts {
        let order = prop(Some(payout), "orderId", "sellerPayouts")?;
        let orders = match data.get("orderIds") {
            Some(Value::Array(orders)) => orders,
            Some(Value::String(_)) => return Err(Stop::Stall("orderIds")),
            _ => return Err(Stop::Throw("orderIds")),
        };
        if order.is_some_and(|order| orders.iter().any(|o| same_value_zero(o, order))) {
            kept.push(payout);
        }
    }
    Ok(kept)
}

/// `awaitRelease`: the request as the statement binds it, and what ends its hold.
fn await_release(request: Option<String>, order: Option<String>, awaits: String) -> Statement {
    run(AWAIT_SQL, vec![request, order, Some(awaits)])
}

/// `recordReleaseFact`.
fn fact_row(
    id: Option<String>,
    order: Option<String>,
    ends: Option<String>,
    reason: &str,
    at: Option<String>,
) -> Statement {
    run(FACT_SQL, vec![id, order, ends, Some(reason.to_owned()), at])
}

/// `releaseHolds`, by the hold a fact may end or the fact that may end holds.
fn release_by_request(request: Option<String>) -> Statement {
    run(RELEASE_SQL, vec![request, None])
}
fn release_by_fact(id: Option<String>) -> Statement {
    run(RELEASE_SQL, vec![None, id])
}

/// The incumbent's handler for a fact of this group, as the statements it
/// runs in order, or None for a type the group does not handle.
pub fn plan(fact: &Fact) -> Option<Result<Vec<Statement>, Stop>> {
    let handler = match fact.kind.as_str() {
        FRAUD_WARNING => warned,
        DISPUTED => disputed,
        REFUNDED => refunded,
        COVERAGE_SETTLED => covered,
        OPERATOR_RELEASED => released,
        LEDGER_POSTED => posted,
        RESOLVED => resolved,
        REFUND_RELEASED => remedied,
        _ => return None,
    };
    Some(match &fact.payload {
        Value::Object(data) => handler(data, fact.version),
        _ => Err(Stop::Stall("payload")),
    })
}

type Planned = Result<Vec<Statement>, Stop>;

/// A warning's hold on one sale ends when the seller wins the sale's dispute.
fn warned(data: &Map<String, Value>, _: i64) -> Planned {
    let mut statements = Vec::new();
    for sale in sales(data)? {
        let order = prop(Some(sale), "orderId", "sellerPayouts")?;
        let seller = text(
            prop(Some(sale), "sellerAccountId", "sellerPayouts")?,
            "sellerAccountId",
        )?;
        let request = clean(&format!(
            "fraud_{}_{}_{seller}",
            text(data.get("earlyFraudWarningId"), "earlyFraudWarningId")?,
            text(order, "orderId")?,
        ));
        statements.push(await_release(
            Some(request.clone()),
            bind(order, "orderId")?,
            format!("dispute-won:{seller}"),
        ));
        statements.push(release_by_request(Some(request)));
    }
    Ok(statements)
}

fn disputed(data: &Map<String, Value>, _: i64) -> Planned {
    let won = |key: &str| data.get(key).and_then(Value::as_str) == Some("won");
    if !won("disputeLifecycleState") || !won("disputeMessage") {
        return Ok(Vec::new());
    }
    let mut statements = Vec::new();
    for sale in sales(data)? {
        let order = prop(Some(sale), "orderId", "sellerPayouts")?;
        let seller = text(
            prop(Some(sale), "sellerAccountId", "sellerPayouts")?,
            "sellerAccountId",
        )?;
        let id = Some(format!("dispute-won:{}:{seller}", text(order, "orderId")?));
        statements.push(fact_row(
            id.clone(),
            bind(order, "orderId")?,
            Some(format!("dispute-won:{seller}")),
            "stripe-dispute-won",
            bind(data.get("disputedAt"), "disputedAt")?,
        ));
        statements.push(release_by_fact(id));
    }
    Ok(statements)
}

/// The refund resolutions, whose hold waits for the refund to be posted.
const REFUND_RESOLUTIONS: [&str; 4] = [
    "full-refund",
    "partial-refund",
    "return-for-refund",
    "cancel-order",
];

fn resolved(data: &Map<String, Value>, _: i64) -> Planned {
    let kind = prop(data.get("resolution"), "resolutionType", "resolution")?
        .and_then(Value::as_str)
        .filter(|kind| REFUND_RESOLUTIONS.contains(kind));
    let Some(kind) = kind else {
        return Ok(Vec::new());
    };
    let request = string(data.get("supportRequestId"), "supportRequestId")?;
    let order = data.get("orderId");
    // The order's id is read as a string only for a cancelled order.
    let cancelled = match kind {
        "cancel-order" => Some(without(string(order, "orderId")?, "ord_")),
        _ => None,
    };
    let order = bind(order, "orderId")?;
    let awaits = |awaits: String| await_release(Some(request.to_owned()), order.clone(), awaits);
    let mut statements = vec![awaits(format!("rfd_support_{}", without(request, "sup_")))];
    if let Some(order) = cancelled {
        statements.push(awaits(format!("rfd_cancelled_{order}")));
    }
    statements.push(awaits(format!("coverage-settled:{request}")));
    statements.push(release_by_request(Some(request.to_owned())));
    Ok(statements)
}

/// A remedy the seller pays for alone settles no coverage, so its hold also
/// waits for the refund derived from the remedy.
fn remedied(data: &Map<String, Value>, _: i64) -> Planned {
    if truthy(data.get("coverageId")) {
        return Ok(Vec::new());
    }
    let remedy = string(data.get("remedyId"), "remedyId")?;
    let request = bind(data.get("supportRequestId"), "supportRequestId")?;
    Ok(vec![
        run(
            AWAIT_REFUND_SQL,
            vec![
                request.clone(),
                Some(format!("rfd_{}", without(remedy, "rmd_"))),
            ],
        ),
        release_by_request(request),
    ])
}

fn covered(data: &Map<String, Value>, _: i64) -> Planned {
    let id = bind(data.get("coverageId"), "coverageId")?;
    let request = text(data.get("supportRequestId"), "supportRequestId")?;
    Ok(vec![
        fact_row(
            id.clone(),
            None,
            Some(format!("coverage-settled:{request}")),
            "coverage-reconciled",
            bind(data.get("occurredAt"), "occurredAt")?,
        ),
        release_by_fact(id),
    ])
}

/// Which refund each possible wallet debit of a refunded payment belongs to.
/// The debit itself carries no refund id, only its own.
fn refunded(data: &Map<String, Value>, version: i64) -> Planned {
    let refund = data.get("refundId");
    if !truthy(refund) {
        return Ok(Vec::new());
    }
    let orders: &[Value] = match data.get("orderIds") {
        Some(Value::Array(orders)) => orders,
        Some(Value::String(orders)) if orders.is_empty() => &[],
        Some(Value::String(_)) => return Err(Stop::Stall("orderIds")),
        _ => return Err(Stop::Throw("orderIds")),
    };
    let mut statements = Vec::with_capacity(orders.len() * 2);
    for order in orders {
        let id = Some(format!(
            "led_refund_{}_{}_{version}",
            text(data.get("paymentId"), "paymentId")?,
            text(Some(order), "orderId")?,
        ));
        statements.push(fact_row(
            id.clone(),
            bind(Some(order), "orderId")?,
            bind(refund, "refundId")?,
            "support-refund-posted",
            None,
        ));
        statements.push(release_by_fact(id));
    }
    Ok(statements)
}

/// Kept by the hold's version, so a hold that moved on stays.
fn released(data: &Map<String, Value>, _: i64) -> Planned {
    Ok(vec![run(
        OPERATOR_SQL,
        vec![
            bind(data.get("supportRequestId"), "supportRequestId")?,
            bind(data.get("holdVersion"), "holdVersion")?,
            bind(data.get("reason"), "reason")?,
            bind(data.get("releasedAt"), "releasedAt")?,
        ],
    )])
}

fn posted(data: &Map<String, Value>, _: i64) -> Planned {
    let is = |key: &str, value: &str| data.get(key).and_then(Value::as_str) == Some(value);
    if !is("kind", "refund") || !is("direction", "debit") {
        return Ok(Vec::new());
    }
    let id = bind(data.get("ledgerEntryId"), "ledgerEntryId")?;
    Ok(vec![
        fact_row(
            id.clone(),
            bind(data.get("orderId"), "orderId")?,
            None,
            "support-refund-posted",
            bind(data.get("postedAt"), "postedAt")?,
        ),
        release_by_fact(id),
    ])
}
