//! The leased Payments order input projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored Ordering fact becomes the statement of the incumbent
//! `buildPaymentsOrderInputProjectionHandlers`, with the values node-postgres
//! would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "payments.order-input-projection";
pub const PROJECTION: &str = "payments-order-input-projection";
pub const CHECKPOINT: &str = "payments-order-input-projection:ordering:v3";
pub const LEASE: &str = "projection-group:payments.payments-order-input-projection";
pub const CREATED: &str = "ordering.order.created";
pub const PENDING: &str = "ordering.order.pending-payment-recorded";
pub const CANCELLED: &str = "ordering.order.cancelled";
pub const READY: &str = "ordering.order.ready-for-fulfillment-recorded";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [CREATED, PENDING, CANCELLED, READY];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["payments_order_inputs"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "ordering",
    target: "payments",
    version: 3,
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
    rejected: "payments order input mutation rejected",
    interrupted: "payments order input transaction interrupted",
};

/// The incumbent's statements, byte for byte.
pub const UPSERT: &str = "INSERT INTO payments_order_inputs (\n           order_id,\n           source_type,\n           source_reference_id,\n           buyer_account_id,\n           buyer_email,\n           seller_account_id,\n           sales_tax_amount,\n           total_amount,\n           marketplace_sales_fee_amount,\n           marketplace_sales_fee_lines,\n           authenticity_fee_amount,\n           marketplace_checkout_fee_amount,\n           seller_net_amount,\n           seller_item_net_amount,\n            shipping_allowance_amount,\n            shipping_overage_amount,\n            seller_shipping_payout_amount,\n            protection_amount,\n            protection_allowance_amount,\n            protection_overage_amount,\n            seller_payout_amount,\n           shipping_allowance_percentage_bps,\n           terms_schedule_id,\n           terms_agreement_id,\n            terms_resolved_at,\n            status,\n            pending_payment_at,\n            payment_deadline_at,\n            payment_deadline_policy,\n            created_at,\n           updated_at,\n           cancelled_at,\n           ready_for_fulfillment_at,\n           shipping_destination_snapshot,\n           listing_evidence_snapshots\n           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, 'pending-reservation', NULL, NULL, NULL, $26, $26, NULL, NULL, $27, $28)\n         ON CONFLICT (order_id) DO UPDATE\n         SET source_type = EXCLUDED.source_type,\n             source_reference_id = EXCLUDED.source_reference_id,\n             buyer_account_id = EXCLUDED.buyer_account_id,\n             buyer_email = EXCLUDED.buyer_email,\n             seller_account_id = EXCLUDED.seller_account_id,\n             sales_tax_amount = EXCLUDED.sales_tax_amount,\n             total_amount = EXCLUDED.total_amount,\n             marketplace_sales_fee_amount = EXCLUDED.marketplace_sales_fee_amount,\n             marketplace_sales_fee_lines = EXCLUDED.marketplace_sales_fee_lines,\n             authenticity_fee_amount = EXCLUDED.authenticity_fee_amount,\n             marketplace_checkout_fee_amount = EXCLUDED.marketplace_checkout_fee_amount,\n             seller_net_amount = EXCLUDED.seller_net_amount,\n             seller_item_net_amount = EXCLUDED.seller_item_net_amount,\n              shipping_allowance_amount = EXCLUDED.shipping_allowance_amount,\n              shipping_overage_amount = EXCLUDED.shipping_overage_amount,\n              seller_shipping_payout_amount = EXCLUDED.seller_shipping_payout_amount,\n              protection_amount = EXCLUDED.protection_amount,\n              protection_allowance_amount = EXCLUDED.protection_allowance_amount,\n              protection_overage_amount = EXCLUDED.protection_overage_amount,\n              seller_payout_amount = EXCLUDED.seller_payout_amount,\n             shipping_allowance_percentage_bps = EXCLUDED.shipping_allowance_percentage_bps,\n             terms_schedule_id = EXCLUDED.terms_schedule_id,\n             terms_agreement_id = EXCLUDED.terms_agreement_id,\n              terms_resolved_at = EXCLUDED.terms_resolved_at,\n              status = EXCLUDED.status,\n              pending_payment_at = EXCLUDED.pending_payment_at,\n              payment_deadline_at = EXCLUDED.payment_deadline_at,\n              payment_deadline_policy = EXCLUDED.payment_deadline_policy,\n              updated_at = EXCLUDED.updated_at,\n             cancelled_at = EXCLUDED.cancelled_at,\n             ready_for_fulfillment_at = EXCLUDED.ready_for_fulfillment_at,\n             shipping_destination_snapshot = EXCLUDED.shipping_destination_snapshot,\n             listing_evidence_snapshots = EXCLUDED.listing_evidence_snapshots";
pub const PENDING_SQL: &str = "UPDATE payments_order_inputs\n          SET status = 'pending-payment',\n              pending_payment_at = $2,\n              payment_deadline_at = $3,\n              payment_deadline_policy = $4,\n              updated_at = $2\n          WHERE order_id = $1";
pub const CANCEL: &str = "UPDATE payments_order_inputs\n         SET status = 'cancelled',\n             cancelled_at = $2,\n             updated_at = $2\n         WHERE order_id = $1";
pub const READY_SQL: &str = "UPDATE payments_order_inputs\n         SET status = 'ready-for-fulfillment',\n             ready_for_fulfillment_at = $2,\n             updated_at = $2\n         WHERE order_id = $1";

/// `MONEY_AMOUNT_MAX_CENTS` in `contracts/primitives/money.ts`.
pub const MONEY_AMOUNT_MAX_CENTS: u64 = 999_999_999_999;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What the incumbent's handler does with a fact: each handler runs one
/// statement once its binds are evaluated.
#[derive(Debug, PartialEq)]
pub enum Step {
    Run(Statement),
    /// The handler throws while evaluating its binds: the destination's email
    /// is neither nullish nor a string, the commercial terms snapshot is
    /// nullish, the seller payout amount cannot be normalized or summed, or
    /// `data.lines` is neither nullish nor an array, or a line is null. Its
    /// strict-per-stream policy quarantines the stream, and so does this port.
    Throw(&'static str),
    /// A value this port does not render: a scalar bind node-postgres would
    /// send as an array literal or an object's `JSON.stringify` text. The
    /// group stalls here rather than write a different value.
    Stall(&'static str),
}

/// `event.data` is not a JSON object. The incumbent's page read refuses such
/// a row before any handler runs, so its group stalls on it.
#[derive(Debug, PartialEq, Eq)]
pub struct NotAnObject;

/// A member that is neither undefined nor null, as `??` keeps it.
fn present<'a>(object: Option<&'a Map<String, Value>>, key: &str) -> Option<&'a Value> {
    object.and_then(|o| o.get(key)).filter(|v| !v.is_null())
}

/// The incumbent's step for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Step>, NotAnObject> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(NotAnObject)?;
    if kind == CREATED {
        return Ok(Some(created(data, &row.recorded_at)));
    }
    let member = |key: &'static str| (key, data.get(key));
    let (sql, members) = match kind {
        PENDING => (
            PENDING_SQL,
            vec![
                member("orderId"),
                member("pendingPaymentAt"),
                member("paymentDeadlineAt"),
                member("paymentDeadlinePolicy"),
            ],
        ),
        CANCELLED => (CANCEL, vec![member("orderId"), member("cancelledAt")]),
        _ => (
            READY_SQL,
            vec![member("orderId"), member("readyForFulfillmentAt")],
        ),
    };
    Ok(Some(binds(&members).map_or_else(Step::Stall, |values| {
        Step::Run(Statement { sql, values })
    })))
}

/// `ordering.order.created`: every bind is evaluated, in array order, before
/// node-postgres prepares any, so a throw anywhere wins over a stall.
fn created(data: &Map<String, Value>, recorded_at: &str) -> Step {
    let zero = Value::String("0.00".into());
    let data = Some(data);
    let get = |key: &str| present(data, key);
    // `data.shippingDestinationSnapshot?.email?.trim() || null`: only an
    // object destination has an email; a present email that is not a string
    // has no `trim` to call.
    let email = match get("shippingDestinationSnapshot")
        .and_then(Value::as_object)
        .and_then(|d| d.get("email"))
    {
        None | Some(Value::Null) => None,
        Some(Value::String(email)) => Some(js::trim(email))
            .filter(|e| !e.is_empty())
            .map(str::to_owned),
        Some(_) => return Step::Throw("email"),
    };
    // Reading a member of a nullish snapshot throws; a primitive or array
    // snapshot reads no member.
    let Some(terms) = get("commercialTermsSnapshot") else {
        return Step::Throw("commercialTermsSnapshot");
    };
    let terms = terms.as_object();
    let term = |key: &str| present(terms, key);
    let shipping_payout = term("sellerShippingPayoutAmount")
        .or_else(|| term("shippingAllowanceAmount"))
        .or_else(|| get("shippingAllowanceAmount"))
        .unwrap_or(&zero);
    let payout = match term("sellerPayoutAmount") {
        Some(amount) => normalize(amount),
        None => sum(term("sellerNetAmount"), shipping_payout),
    };
    let Some(payout) = payout else {
        return Step::Throw("sellerPayoutAmount");
    };
    let lines: &[Value] = match get("lines") {
        None => &[],
        Some(Value::Array(items)) => items,
        // `(data.lines ?? []).flatMap` is not a function.
        Some(_) => return Step::Throw("lines"),
    };
    let mut evidence = Vec::new();
    for line in lines {
        let line = match line {
            // Reading a member of a null line throws.
            Value::Null => return Step::Throw("line"),
            Value::Object(line) => line,
            // A primitive or array line has no evidence.
            _ => continue,
        };
        let Some(snapshot) = line.get("listingEvidenceSnapshot").filter(|v| truthy(v)) else {
            continue;
        };
        // `JSON.stringify` drops an undefined member and keeps a null one.
        let mut out = Map::new();
        for key in ["lineId", "itemTitle"] {
            if let Some(value) = line.get(key) {
                out.insert(key.into(), value.clone());
            }
        }
        out.insert("listingEvidenceSnapshot".into(), snapshot.clone());
        evidence.push(Value::Object(out));
    }
    let destination = get("shippingDestinationSnapshot")
        .filter(|d| truthy(d))
        .map(|d| js::stringify(&address(d.as_object())));
    let fee_lines = term("marketplaceSalesFeeLines").map_or_else(|| "[]".to_owned(), js::stringify);
    let fee = get("authenticityPlanSnapshot")
        .and_then(Value::as_object)
        .and_then(|plan| plan.get("feeAmount"))
        .filter(|v| !v.is_null())
        .unwrap_or(&zero);
    let bps = Value::from(500);
    let mut values = Vec::with_capacity(28);
    let scalars: [(&'static str, Option<&Value>); 4] = [
        ("orderId", get("orderId")),
        ("sourceType", get("sourceType")),
        ("sourceReferenceId", get("sourceReferenceId")),
        ("buyerAccountId", get("buyerAccountId")),
    ];
    match binds(&scalars) {
        Ok(v) => values.extend(v),
        Err(member) => return Step::Stall(member),
    }
    values.push(email);
    let scalars: [(&'static str, Option<&Value>); 4] = [
        ("sellerAccountId", get("sellerAccountId")),
        (
            "salesTaxAmount",
            Some(get("salesTaxAmount").unwrap_or(&zero)),
        ),
        ("totalAmount", get("totalAmount")),
        (
            "marketplaceSalesFeeAmount",
            term("marketplaceSalesFeeAmount"),
        ),
    ];
    match binds(&scalars) {
        Ok(v) => values.extend(v),
        Err(member) => return Step::Stall(member),
    }
    values.push(Some(fee_lines));
    let scalars: [(&'static str, Option<&Value>); 10] = [
        ("authenticityFeeAmount", Some(fee)),
        // Marketplace Checkout Fee is payment-level; order inputs stay explicit at zero.
        ("marketplaceCheckoutFeeAmount", Some(&zero)),
        ("sellerNetAmount", term("sellerNetAmount")),
        (
            "sellerItemNetAmount",
            term("sellerItemNetAmount").or_else(|| term("sellerNetAmount")),
        ),
        (
            "shippingAllowanceAmount",
            Some(
                term("shippingAllowanceAmount")
                    .or_else(|| get("shippingAllowanceAmount"))
                    .unwrap_or(&zero),
            ),
        ),
        (
            "shippingOverageAmount",
            Some(get("shippingOverageAmount").unwrap_or(&zero)),
        ),
        ("sellerShippingPayoutAmount", Some(shipping_payout)),
        (
            "protectionAmount",
            Some(
                get("protectionAmount")
                    .or_else(|| term("protectionAmount"))
                    .unwrap_or(&zero),
            ),
        ),
        (
            "protectionAllowanceAmount",
            Some(
                get("protectionAllowanceAmount")
                    .or_else(|| term("protectionAllowanceAmount"))
                    .unwrap_or(&zero),
            ),
        ),
        (
            "protectionOverageAmount",
            Some(
                get("protectionOverageAmount")
                    .or_else(|| term("protectionOverageAmount"))
                    .unwrap_or(&zero),
            ),
        ),
    ];
    match binds(&scalars) {
        Ok(v) => values.extend(v),
        Err(member) => return Step::Stall(member),
    }
    values.push(Some(payout));
    let scalars: [(&'static str, Option<&Value>); 4] = [
        (
            "shippingAllowancePercentageBps",
            Some(term("shippingAllowancePercentageBps").unwrap_or(&bps)),
        ),
        ("termsScheduleId", term("termsScheduleId")),
        ("termsAgreementId", term("termsAgreementId")),
        ("termsResolvedAt", term("termsResolvedAt")),
    ];
    match binds(&scalars) {
        Ok(v) => values.extend(v),
        Err(member) => return Step::Stall(member),
    }
    values.push(Some(recorded_at.to_owned()));
    values.push(destination);
    values.push(Some(js::stringify(&Value::Array(evidence))));
    Step::Run(Statement {
        sql: UPSERT,
        values,
    })
}

/// `paymentEntryAddressSnapshot` of a truthy destination. A primitive or
/// array destination reads no member, so every key is undefined and
/// `JSON.stringify` renders `{}`.
fn address(destination: Option<&Map<String, Value>>) -> Value {
    let mut out = Map::new();
    let Some(d) = destination else {
        return Value::Object(out);
    };
    // A present member is kept, null included; an undefined one is dropped.
    let mut keep = |key: &str, only_truthy: bool| {
        if let Some(value) = d.get(key)
            && (!only_truthy || truthy(value))
        {
            out.insert(key.into(), value.clone());
        }
    };
    keep("name", false);
    keep("line1", false);
    keep("line2", true);
    keep("city", false);
    keep("state", false);
    keep("postalCode", false);
    keep("country", false);
    keep("email", true);
    Value::Object(out)
}

/// `normalizeMoneyAmount` of a member: its canonical text, or `None` where
/// the incumbent throws (not a string, not a non-negative decimal with at
/// most two places, or above the maximum).
pub fn normalize(value: &Value) -> Option<String> {
    let Value::String(text) = value else {
        return None;
    };
    money_to_cents(text).map(format_cents)
}

/// `normalizeMoneyAmount(sumMoneyAmounts([net, shipping]))`, or `None`
/// where the incumbent throws: an operand that is undefined or not a string
/// has no `trim`, an invalid operand, or a sum above the maximum.
pub fn sum(net: Option<&Value>, shipping: &Value) -> Option<String> {
    let cents = |value: Option<&Value>| match value {
        Some(Value::String(text)) => money_to_cents(text),
        _ => None,
    };
    let total = cents(net)? + cents(Some(shipping))?;
    (total <= MONEY_AMOUNT_MAX_CENTS).then(|| format_cents(total))
}

/// `tryMoneyToCents`: the trimmed text must match `^\d+(?:\.\d{1,2})?$`
/// with ASCII digits and stay at or below the maximum.
pub fn money_to_cents(text: &str) -> Option<u64> {
    let text = js::trim(text);
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (text, None),
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || fraction.is_some_and(|f| !digits(f) || f.len() > 2) {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    // Any whole part longer than this is above the maximum.
    if whole.len() > 10 {
        return None;
    }
    let whole: u64 = if whole.is_empty() {
        0
    } else {
        whole.parse().ok()?
    };
    let fraction: u64 = match fraction {
        None => 0,
        Some(f) if f.len() == 1 => f.parse::<u64>().ok()? * 10,
        Some(f) => f.parse().ok()?,
    };
    let cents = whole * 100 + fraction;
    (cents <= MONEY_AMOUNT_MAX_CENTS).then_some(cents)
}

/// `formatCents` of a non-negative amount.
pub fn format_cents(cents: u64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// The members in bind order, or the first this port does not render.
fn binds(members: &[(&'static str, Option<&Value>)]) -> Result<Vec<Option<String>>, &'static str> {
    members
        .iter()
        .map(|(key, value)| bind(key, *value))
        .collect()
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(key: &'static str, value: Option<&Value>) -> Result<Option<String>, &'static str> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(key),
        Some(value) => Some(js::stringify(value)),
    })
}

/// JavaScript truthiness of a parsed value.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}
