//! The leased Pricing shipping evidence group: Ordering's order facts,
//! Payments' capture, refund and dispute facts and Fulfillment's shipment and
//! label facts into `pricing_shipping_evidence`, all three subscriptions under
//! the group's one lease, with the group's replay-only reset-and-replay
//! recovery and the operator's blocked-stream retry of any member. No
//! bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "pricing.shipping-evidence-projection";
pub const PROJECTION: &str = "pricing-shipping-evidence-projection";
pub const LEASE: &str = "projection-group:pricing.pricing-shipping-evidence-projection";
pub const ORDERING_KEY: &str = "pricing-shipping-evidence-projection:ordering:v1";
pub const PAYMENTS_KEY: &str = "pricing-shipping-evidence-projection:payments:v1";
pub const FULFILLMENT_KEY: &str = "pricing-shipping-evidence-projection:fulfillment:v1";
pub const ORDERING_EVENT_TYPES: [&str; 2] = [ORDER_CREATED, ORDER_CANCELLED];
pub const PAYMENTS_EVENT_TYPES: [&str; 3] = [PAYMENT_CAPTURED, PAYMENT_REFUNDED, PAYMENT_DISPUTED];
pub const FULFILLMENT_EVENT_TYPES: [&str; 6] = [
    SHIPMENT_CREATED,
    PACKAGE_PREPARED,
    SHIPMENT_CANCELLED,
    LABEL_ATTACHED,
    LABEL_VOIDED,
    LABEL_REFUND,
];
/// The subscriptions' manifest orders.
pub const ORDERING_ORDER: u32 = 120;
pub const PAYMENTS_ORDER: u32 = 130;
pub const FULFILLMENT_ORDER: u32 = 140;
pub const OWNED_TABLES: [&str; 1] = ["pricing_shipping_evidence"];

pub const ORDER_CREATED: &str = "ordering.order.created";
pub const ORDER_CANCELLED: &str = "ordering.order.cancelled";
pub const PAYMENT_CAPTURED: &str = "payments.payment-captured";
pub const PAYMENT_REFUNDED: &str = "payments.payment-refunded";
pub const PAYMENT_DISPUTED: &str = "payments.payment-disputed";
pub const SHIPMENT_CREATED: &str = "fulfillment.shipment.created";
pub const PACKAGE_PREPARED: &str = "fulfillment.shipment.package-prepared";
pub const SHIPMENT_CANCELLED: &str = "fulfillment.shipment.cancelled";
pub const LABEL_ATTACHED: &str = "fulfillment.shipment.label-attached";
pub const LABEL_VOIDED: &str = "fulfillment.shipment.label-voided";
pub const LABEL_REFUND: &str = "fulfillment.shipment.label-refund-status-recorded";

/// The incumbent's one statement, verbatim.
pub const RECORD_SQL: &str = r#"INSERT INTO pricing_shipping_evidence (subject_id, event_id, fact, recorded_at)
       VALUES ($1,$2,$3::jsonb, $4) ON CONFLICT (subject_id,event_id) DO NOTHING"#;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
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
        target: "pricing",
        version: 1,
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
        rejected: "shipping evidence mutation rejected",
        interrupted: "shipping evidence transaction interrupted",
    }
}

pub const ORDERING: Replay = replay("ordering", ORDERING_KEY, &ORDERING_EVENT_TYPES);
pub const PAYMENTS: Replay = replay("payments", PAYMENTS_KEY, &PAYMENTS_EVENT_TYPES);
pub const FULFILLMENT: Replay = replay("fulfillment", FULFILLMENT_KEY, &FULFILLMENT_EVENT_TYPES);

/// One run of the incumbent's `record`: the subject, the event id, the fact's
/// `JSON.stringify` text and the recorded time, as node-postgres binds them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    /// The handler's statements in order; none for a fact it skips.
    Run(Vec<Statement>),
    /// A shape this port does not render (a payload that is not an object, or
    /// a member whose JavaScript reading this port does not reproduce): the
    /// member stalls without writing.
    Stall(&'static str),
    /// The incumbent's handler throws: both sides poison the stream. A throw
    /// after an earlier statement discards it with the fact, so it is planned
    /// before anything runs.
    Throw(&'static str),
}

/// Where the handler stops: `Step::Stall` or `Step::Throw`, at the first
/// point in the incumbent's evaluation order.
#[derive(Debug)]
enum Halt {
    Stall(&'static str),
    Throw(&'static str),
}

/// JavaScript's truthiness of a parsed member; absent is `undefined`.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `tryMoneyToCents`: a trimmed `^\d+(?:\.\d{1,2})?$` at or below
/// 9999999999.99, in cents.
fn money_cents(text: &str) -> Option<i64> {
    let text = js::trim(text);
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || (text.contains('.') && !(digits(fraction) && fraction.len() <= 2)) {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    if whole.len() > 10 {
        return None;
    }
    let whole: i64 = if whole.is_empty() {
        0
    } else {
        whole.parse().ok()?
    };
    let fraction: i64 = format!("{fraction:0<2}").parse().ok()?;
    let cents = whole * 100 + fraction;
    (cents <= 999_999_999_999).then_some(cents)
}

/// `cents(value)`: `Number(tryMoneyToCents(value ?? "") ?? -1n)`. A member
/// that is not a string has no `trim`, so the handler throws.
fn cents(value: Option<&Value>, member: &'static str) -> Result<Value, Halt> {
    let text = match value {
        None | Some(Value::Null) => "",
        Some(Value::String(s)) => s,
        Some(_) => return Err(Halt::Throw(member)),
    };
    Ok(Value::from(money_cents(text).unwrap_or(-1)))
}

/// `.toUpperCase()` on a member: a string's upper case, or a throw. Text
/// outside ASCII stalls rather than model full case mapping.
fn upper(value: Option<&Value>, member: &'static str) -> Result<Value, Halt> {
    match value {
        Some(Value::String(s)) if s.is_ascii() => Ok(Value::String(s.to_ascii_uppercase())),
        Some(Value::String(_)) => Err(Halt::Stall(member)),
        _ => Err(Halt::Throw(member)),
    }
}

/// `data.postageProviderLabelId?.trim()`: absent for null or undefined, the
/// trimmed string, or a throw for anything without `trim`.
fn label(data: &Map<String, Value>) -> Result<Option<&str>, Halt> {
    match data.get("postageProviderLabelId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(js::trim(s))),
        Some(_) => Err(Halt::Throw("postageProviderLabelId")),
    }
}

/// `labelKey`: hex SHA-256 of the trimmed label's UTF-8.
pub fn label_key(label: &str) -> String {
    Sha256::digest(label)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// node-postgres's `prepareValue` for the subject: NULL for null or
/// undefined, a string itself, a number or boolean's text, an object's
/// `JSON.stringify` and an array the literal `arrayString` writes.
fn subject(value: Option<&Value>) -> Option<String> {
    match value.map(js_key_order) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(v @ (Value::Number(_) | Value::Object(_))) => Some(js::stringify(&v)),
        Some(Value::Array(items)) => Some(array_string(&items)),
    }
}

/// A parsed value with each object's members in JavaScript's own-key order:
/// array-index keys ascending, then the rest in payload order.
fn js_key_order(value: &Value) -> Value {
    fn index(key: &str) -> Option<u32> {
        let canonical =
            key == "0" || (!key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()));
        key.parse::<u32>()
            .ok()
            .filter(|n| canonical && *n < u32::MAX)
    }
    match value {
        Value::Array(items) => Value::Array(items.iter().map(js_key_order).collect()),
        Value::Object(fields) => {
            let mut indexed: Vec<(u32, &String, &Value)> = Vec::new();
            let mut named = Vec::new();
            for (key, item) in fields {
                match index(key) {
                    Some(n) => indexed.push((n, key, item)),
                    None => named.push((key, item)),
                }
            }
            indexed.sort_by_key(|(n, _, _)| *n);
            Value::Object(
                indexed
                    .into_iter()
                    .map(|(_, k, v)| (k, v))
                    .chain(named)
                    .map(|(k, v)| (k.clone(), js_key_order(v)))
                    .collect(),
            )
        }
        other => other.clone(),
    }
}

/// node-postgres's `arrayString`: NULL for null, a nested array in braces, and
/// any other element its `prepareValue` text, quoted with backslash escapes.
fn array_string(items: &[Value]) -> String {
    let mut out = String::from("{");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match item {
            Value::Null => out.push_str("NULL"),
            Value::Array(nested) => out.push_str(&array_string(nested)),
            Value::String(s) => escape_element(s, &mut out),
            Value::Bool(b) => escape_element(&b.to_string(), &mut out),
            other => escape_element(&js::stringify(other), &mut out),
        }
    }
    out.push('}');
    out
}

fn escape_element(text: &str, out: &mut String) {
    out.push('"');
    out.push_str(&text.replace('\\', "\\\\").replace('"', "\\\""));
    out.push('"');
}

/// What `for...of` and `new Set` iterate: an array's elements or a string's
/// code points (payload text is well formed, so its chars). None for a value
/// that is not iterable.
fn iterate(value: Option<&Value>) -> Option<Vec<Value>> {
    match value {
        Some(Value::Array(items)) => Some(items.clone()),
        Some(Value::String(s)) => Some(s.chars().map(|c| Value::String(c.into())).collect()),
        _ => None,
    }
}

/// `SameValueZero`, and `===` (no NaN is parsed), between parsed values:
/// arrays and objects are distinct references.
fn same_value_zero(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Null, Value::Null) => true,
        _ => false,
    }
}

/// An object literal's members in order; `JSON.stringify` drops undefined.
fn object<const N: usize>(members: [(&str, Option<Value>); N]) -> Value {
    Value::Object(
        members
            .into_iter()
            .filter_map(|(k, v)| v.map(|v| (k.to_owned(), v)))
            .collect(),
    )
}

fn kind(name: &str) -> Option<Value> {
    Some(Value::String(name.to_owned()))
}

fn raw(data: &Map<String, Value>, key: &str) -> Option<Value> {
    data.get(key).cloned()
}

/// `record(event, subject, fact)`, its subject read after the fact is built.
fn record(fact: &Fact, subject_value: Option<&Value>, body: Value) -> Statement {
    Statement {
        sql: RECORD_SQL,
        values: vec![
            subject(subject_value),
            Some(fact.id.clone()),
            Some(js::stringify(&body)),
            Some(fact.recorded_at.clone()),
        ],
    }
}

/// `event.streamVersion`, a JavaScript number; beyond the safe integers it
/// would round, so it stalls.
fn stream_version(fact: &Fact) -> Result<Value, Halt> {
    const SAFE: i64 = (1 << 53) - 1;
    if (-SAFE..=SAFE).contains(&fact.version) {
        Ok(Value::from(fact.version))
    } else {
        Err(Halt::Stall("streamVersion"))
    }
}

fn order_created(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Statement>, Halt> {
    let seller = data.get("sellerAccountId");
    // `!data.sellerAccountId || !data.lines?.length`, short-circuited.
    if !truthy(seller) {
        return Ok(vec![]);
    }
    // `data.lines?.length`: an array's length, a string's UTF-16 length, an
    // object's own `length` member; nothing else has one.
    let lines = match data.get("lines") {
        Some(Value::Array(lines)) => Some(Value::from(lines.len())),
        Some(Value::String(s)) => Some(Value::from(js::length(s))),
        Some(Value::Object(lines)) => raw(lines, "length"),
        _ => None,
    };
    if !truthy(lines.as_ref()) {
        return Ok(vec![]);
    }
    let body = object([
        ("kind", kind("order")),
        ("seller", seller.cloned()),
        (
            "subtotal",
            Some(cents(data.get("itemSubtotalAmount"), "itemSubtotalAmount")?),
        ),
        (
            "buyerShipping",
            Some(cents(
                data.get("shippingChargeAmount"),
                "shippingChargeAmount",
            )?),
        ),
        ("lines", lines),
    ]);
    Ok(vec![record(fact, data.get("orderId"), body)])
}

fn payment_captured(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Statement>, Halt> {
    // `new Set(data.orderIds)`: nothing for null or undefined, the distinct
    // members of an iterable in first-seen order, a throw for anything else.
    let mut ids: Vec<Value> = Vec::new();
    match data.get("orderIds") {
        None | Some(Value::Null) => {}
        value => {
            for item in iterate(value).ok_or(Halt::Throw("orderIds"))? {
                if !ids.iter().any(|id| same_value_zero(id, &item)) {
                    ids.push(item);
                }
            }
        }
    }
    let mut statements = Vec::new();
    for id in ids {
        // `data.sellerPayouts?.filter((p) => p.orderId === orderId)`: a null
        // element or a value without `filter` throws; only an object's
        // `orderId` can equal a member.
        let payouts: Vec<&Map<String, Value>> = match data.get("sellerPayouts") {
            None | Some(Value::Null) => continue,
            Some(Value::Array(items)) => {
                let mut matched = Vec::new();
                for item in items {
                    match item {
                        Value::Null => return Err(Halt::Throw("sellerPayouts")),
                        Value::Object(p)
                            if p.get("orderId").is_some_and(|o| same_value_zero(o, &id)) =>
                        {
                            matched.push(p);
                        }
                        _ => {}
                    }
                }
                matched
            }
            Some(_) => return Err(Halt::Throw("sellerPayouts")),
        };
        let [payout] = payouts.as_slice() else {
            continue;
        };
        if data.get("processorName").and_then(Value::as_str) != Some("stripe") {
            continue;
        }
        let body = object([
            ("kind", kind("payout")),
            ("seller", raw(payout, "sellerAccountId")),
            (
                "currency",
                Some(upper(data.get("currencyCode"), "currencyCode")?),
            ),
            (
                "shipping",
                Some(cents(
                    payout.get("sellerShippingPayoutAmount"),
                    "sellerShippingPayoutAmount",
                )?),
            ),
        ]);
        statements.push(record(fact, Some(&id), body));
    }
    Ok(statements)
}

/// `for (const orderId of data.orderIds)`: each member excluded in turn, or a
/// throw for a value that is not iterable.
fn payment_excluded(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Statement>, Halt> {
    let ids = iterate(data.get("orderIds")).ok_or(Halt::Throw("orderIds"))?;
    Ok(ids
        .iter()
        .map(|id| record(fact, Some(id), object([("kind", kind("excluded"))])))
        .collect())
}

fn shipment_created(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Statement>, Halt> {
    // `plan?.packageCount === 1 && plan.packages.length === 1 ? plan.packages[0]!.packageId : null`
    let package_id = match data.get("shippingPlanSnapshot") {
        Some(Value::Object(plan))
            if plan.get("packageCount").and_then(Value::as_f64) == Some(1.0) =>
        {
            // `packages.length === 1`, then `packages[0]`: an array's first
            // element, a one-unit string itself, an object's `0` member.
            let first = match plan.get("packages") {
                None | Some(Value::Null) => return Err(Halt::Throw("packages")),
                Some(Value::Array(packages)) => {
                    (packages.len() == 1).then(|| packages.first().cloned())
                }
                Some(Value::String(s)) => {
                    (js::length(s) == 1).then(|| Some(Value::String(s.clone())))
                }
                Some(Value::Object(packages)) => packages
                    .get("length")
                    .is_some_and(|l| l.as_f64() == Some(1.0))
                    .then(|| raw(packages, "0")),
                Some(Value::Bool(_) | Value::Number(_)) => None,
            };
            match first {
                None => Some(Value::Null),
                Some(None | Some(Value::Null)) => return Err(Halt::Throw("packages")),
                Some(Some(Value::Object(package))) => raw(&package, "packageId"),
                Some(Some(_)) => None,
            }
        }
        _ => Some(Value::Null),
    };
    // `data.lines.map((line) => ({ lineId: line.orderLineId, quantity: line.quantity }))`
    let members = match data.get("lines") {
        Some(Value::Array(lines)) => lines
            .iter()
            .map(|line| match line {
                Value::Null => Err(Halt::Throw("lines")),
                Value::Object(line) => Ok(object([
                    ("lineId", raw(line, "orderLineId")),
                    ("quantity", raw(line, "quantity")),
                ])),
                _ => Ok(Value::Object(Map::new())),
            })
            .collect::<Result<Vec<_>, _>>()?,
        _ => return Err(Halt::Throw("lines")),
    };
    let body = object([
        ("kind", kind("package")),
        ("seller", raw(data, "sellerAccountId")),
        ("shipmentId", raw(data, "shipmentId")),
        ("packageId", package_id),
        ("members", Some(Value::Array(members))),
    ]);
    Ok(vec![record(fact, data.get("orderId"), body)])
}

fn label_attached(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Statement>, Halt> {
    let shipment = data.get("shipmentId");
    let label = label(data)?.filter(|l| !l.is_empty());
    let body = match label {
        Some(label)
            if data.get("postageProviderMode").and_then(Value::as_str) == Some("production")
                && truthy(data.get("postageAmountCents"))
                && truthy(data.get("postageCurrency")) =>
        {
            object([
                ("kind", kind("label")),
                ("version", Some(stream_version(fact)?)),
                ("shipmentId", shipment.cloned()),
                ("label", Some(Value::String(label_key(label)))),
                ("cents", raw(data, "postageAmountCents")),
                (
                    "currency",
                    Some(upper(data.get("postageCurrency"), "postageCurrency")?),
                ),
            ])
        }
        _ => object([
            ("kind", kind("excluded")),
            ("shipmentId", shipment.cloned()),
        ]),
    };
    Ok(vec![record(fact, shipment, body)])
}

fn label_refund(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Statement>, Halt> {
    let shipment = data.get("shipmentId");
    let label = label(data)?.filter(|l| !l.is_empty());
    let status = data.get("refundStatus").and_then(Value::as_str);
    let body = match label {
        Some(label) if matches!(status, Some("refunded" | "rejected")) => object([
            ("kind", kind("refund")),
            ("shipmentId", shipment.cloned()),
            ("label", Some(Value::String(label_key(label)))),
            ("refunded", Some(Value::Bool(status == Some("refunded")))),
        ]),
        _ => object([
            ("kind", kind("excluded")),
            ("shipmentId", shipment.cloned()),
        ]),
    };
    Ok(vec![record(fact, shipment, body)])
}

/// The incumbent's handler for a fact of this group, as a plan, or None for a
/// type the group does not handle.
pub fn plan(fact: &Fact) -> Option<Step> {
    let kind_name = fact.kind.as_str();
    if !ORDERING_EVENT_TYPES.contains(&kind_name)
        && !PAYMENTS_EVENT_TYPES.contains(&kind_name)
        && !FULFILLMENT_EVENT_TYPES.contains(&kind_name)
    {
        return None;
    }
    let Value::Object(data) = &fact.payload else {
        return Some(Step::Stall("payload"));
    };
    let shipment = data.get("shipmentId");
    let planned = match kind_name {
        ORDER_CREATED => order_created(fact, data),
        ORDER_CANCELLED => Ok(vec![record(
            fact,
            data.get("orderId"),
            object([("kind", kind("excluded"))]),
        )]),
        PAYMENT_CAPTURED => payment_captured(fact, data),
        PAYMENT_REFUNDED | PAYMENT_DISPUTED => payment_excluded(fact, data),
        SHIPMENT_CREATED => shipment_created(fact, data),
        PACKAGE_PREPARED => Ok(vec![record(
            fact,
            shipment,
            object([
                ("kind", kind("count")),
                ("shipmentId", shipment.cloned()),
                ("count", raw(data, "packageCount")),
            ]),
        )]),
        SHIPMENT_CANCELLED => Ok(vec![record(
            fact,
            shipment,
            object([
                ("kind", kind("excluded")),
                ("shipmentId", shipment.cloned()),
            ]),
        )]),
        LABEL_VOIDED => stream_version(fact).map(|version| {
            vec![record(
                fact,
                shipment,
                object([
                    ("kind", kind("void")),
                    ("shipmentId", shipment.cloned()),
                    ("version", Some(version)),
                ]),
            )]
        }),
        LABEL_ATTACHED => label_attached(fact, data),
        _ => label_refund(fact, data),
    };
    Some(match planned {
        Ok(statements) => Step::Run(statements),
        Err(Halt::Stall(member)) => Step::Stall(member),
        Err(Halt::Throw(member)) => Step::Throw(member),
    })
}
