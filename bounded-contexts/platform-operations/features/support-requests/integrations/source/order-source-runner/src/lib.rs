//! The leased support order source projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored Ordering fact becomes the statement of the incumbent
//! `buildSupportOrderSourceProjectionHandlers`, with the values node-postgres
//! would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Number, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "support.order-source-projection";
pub const PROJECTION: &str = "support-order-source-projection";
pub const CHECKPOINT: &str = "support-order-source-projection:ordering:v1";
pub const LEASE: &str = "projection-group:platform-operations.support-order-source-projection";
pub const CREATED: &str = "ordering.order.created";
pub const CANCELLED: &str = "ordering.order.cancelled";
pub const READY: &str = "ordering.order.ready-for-fulfillment-recorded";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 3] = [CREATED, CANCELLED, READY];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["support_order_sources"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "ordering",
    target: "platform-operations",
    version: 1,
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
    rejected: "support order source mutation rejected",
    interrupted: "support order source transaction interrupted",
};

/// The incumbent's statements, byte for byte.
pub const UPSERT: &str = "INSERT INTO support_order_sources (\n           order_id,\n           buyer_account_id,\n           buyer_email,\n           seller_account_id,\n           status,\n           total_amount,\n           return_context,\n           created_at,\n           updated_at,\n           cancelled_at,\n           ready_for_fulfillment_at\n         ) VALUES ($1, $2, $3, $4, 'created', $5, $6::jsonb, now(), now(), NULL, NULL)\n         ON CONFLICT (order_id) DO UPDATE\n         SET buyer_account_id = EXCLUDED.buyer_account_id,\n             buyer_email = EXCLUDED.buyer_email,\n             seller_account_id = EXCLUDED.seller_account_id,\n             total_amount = EXCLUDED.total_amount,\n             return_context = EXCLUDED.return_context,\n             updated_at = now()";
pub const CANCEL: &str = "UPDATE support_order_sources\n         SET status = 'cancelled',\n             cancelled_at = $2,\n             updated_at = $2\n         WHERE order_id = $1";
pub const READY_SQL: &str = "UPDATE support_order_sources\n         SET status = 'ready-for-fulfillment',\n             ready_for_fulfillment_at = $2,\n             updated_at = $2\n         WHERE order_id = $1";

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
    /// The handler throws while evaluating its binds: `data.lines` is neither
    /// nullish nor an array, a line is null, or the destination's email is
    /// neither nullish nor a string. Its strict-per-stream policy quarantines
    /// the stream, and so does this port.
    Throw(&'static str),
    /// A value this port does not render: a bind node-postgres would send as
    /// an array literal or an object's `JSON.stringify` text, or a radix
    /// quantity literal wider than 64 bits. The group stalls here rather than
    /// write a different value.
    Stall(&'static str),
}

/// `event.data` is not a JSON object. The incumbent's page read refuses such
/// a row before any handler runs, so its group stalls on it.
#[derive(Debug, PartialEq, Eq)]
pub struct NotAnObject;

/// The incumbent's step for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Step>, NotAnObject> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(NotAnObject)?;
    if kind != CREATED {
        let (sql, at) = if kind == CANCELLED {
            (CANCEL, "cancelledAt")
        } else {
            (READY_SQL, "readyForFulfillmentAt")
        };
        return Ok(Some(
            binds([("orderId", data.get("orderId")), (at, data.get(at))])
                .map_or_else(Step::Stall, |values| Step::Run(Statement { sql, values })),
        ));
    }
    // `returnContext` is built before the binds are evaluated.
    let mut wide = false;
    let lines: &[Value] = match data.get("lines") {
        None | Some(Value::Null) => &[],
        Some(Value::Array(items)) => items,
        // `(data.lines ?? []).map` is not a function.
        Some(_) => return Ok(Some(Step::Throw("lines"))),
    };
    let mut context = Vec::with_capacity(lines.len());
    for line in lines {
        let line = match line {
            // Reading a member of a null line throws.
            Value::Null => return Ok(Some(Step::Throw("line"))),
            Value::Object(line) => Some(line),
            // A primitive or array line reads no member.
            _ => None,
        };
        let member = |key: &str| line.and_then(|l| l.get(key)).filter(|v| !v.is_null());
        let quantity = match member("quantity").map_or(Ok(1.0), to_number) {
            // `Math.max(1, NaN)` is NaN (Rust's `max` would return 1), and
            // `JSON.stringify` renders NaN and Infinity as null.
            Ok(n) if n.is_nan() => Value::Null,
            Ok(n) => Number::from_f64(n.trunc().max(1.0)).map_or(Value::Null, Value::Number),
            Err(Wide) => {
                wide = true;
                Value::Null
            }
        };
        let graded = match member("gradedCard") {
            Some(card) if truthy(card) => {
                let card = card.as_object();
                let field = |key: &str| card.and_then(|c| c.get(key)).filter(|v| !v.is_null());
                let mut out = Map::new();
                out.insert(
                    "gradingCompany".into(),
                    Value::String(field("gradingCompany").map_or_else(String::new, to_string)),
                );
                out.insert(
                    "grade".into(),
                    Value::String(field("grade").map_or_else(String::new, to_string)),
                );
                out.insert(
                    "certificationNumber".into(),
                    field("certificationNumber").cloned().unwrap_or(Value::Null),
                );
                Value::Object(out)
            }
            _ => Value::Null,
        };
        let mut out = Map::new();
        out.insert(
            "lineId".into(),
            Value::String(member("lineId").map_or_else(String::new, to_string)),
        );
        out.insert(
            "listingId".into(),
            Value::String(member("listingId").map_or_else(String::new, to_string)),
        );
        out.insert(
            "itemTitle".into(),
            Value::String(member("itemTitle").map_or_else(|| "Item".to_owned(), to_string)),
        );
        out.insert(
            "productSummary".into(),
            member("productSummary").cloned().unwrap_or(Value::Null),
        );
        out.insert("quantity".into(), quantity);
        out.insert("gradedCard".into(), graded);
        context.push(Value::Object(out));
    }
    // `data.shippingDestinationSnapshot?.email?.trim() || null`: only an
    // object destination has an email; a present email that is not a string
    // has no `trim` to call.
    let email = match data
        .get("shippingDestinationSnapshot")
        .and_then(Value::as_object)
        .and_then(|d| d.get("email"))
    {
        None | Some(Value::Null) => None,
        Some(Value::String(email)) => Some(js::trim(email))
            .filter(|e| !e.is_empty())
            .map(str::to_owned),
        Some(_) => return Ok(Some(Step::Throw("email"))),
    };
    if wide {
        return Ok(Some(Step::Stall("quantity")));
    }
    let mut values = match binds([
        ("orderId", data.get("orderId")),
        ("buyerAccountId", data.get("buyerAccountId")),
    ]) {
        Ok(values) => values,
        Err(member) => return Ok(Some(Step::Stall(member))),
    };
    values.push(email);
    match binds([
        ("sellerAccountId", data.get("sellerAccountId")),
        ("totalAmount", data.get("totalAmount")),
    ]) {
        Ok(rest) => values.extend(rest),
        Err(member) => return Ok(Some(Step::Stall(member))),
    }
    values.push(Some(js::stringify(&Value::Array(context))));
    Ok(Some(Step::Run(Statement {
        sql: UPSERT,
        values,
    })))
}

/// The members in bind order, or the first this port does not render.
fn binds<const N: usize>(
    members: [(&'static str, Option<&Value>); N],
) -> Result<Vec<Option<String>>, &'static str> {
    let mut values = Vec::with_capacity(N);
    for (key, value) in members {
        values.push(bind(key, value)?);
    }
    Ok(values)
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

/// JavaScript's `String(value)` for a parsed, non-nullish value: an array
/// joins its elements (nullish as empty), an object is `[object Object]`.
pub fn to_string(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(to_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".to_owned(),
        value => js::stringify(value),
    }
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

/// A radix literal wider than this port reads exactly.
#[derive(Debug, PartialEq, Eq)]
pub struct Wide;

/// JavaScript's `Number(value)` for a parsed, non-nullish value.
pub fn to_number(value: &Value) -> Result<f64, Wide> {
    match value {
        Value::Null => Ok(0.0),
        Value::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
        Value::Number(n) => Ok(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => string_to_number(s),
        Value::Array(_) => string_to_number(&to_string(value)),
        Value::Object(_) => Ok(f64::NAN),
    }
}

/// ECMAScript `StringToNumber`: trimmed, empty is zero, `Infinity` with an
/// optional sign, an unsigned `0x`, `0o` or `0b` literal, or a decimal
/// literal; anything else is NaN.
pub fn string_to_number(s: &str) -> Result<f64, Wide> {
    let t = js::trim(s);
    if t.is_empty() {
        return Ok(0.0);
    }
    match t {
        "Infinity" | "+Infinity" => return Ok(f64::INFINITY),
        "-Infinity" => return Ok(f64::NEG_INFINITY),
        _ => {}
    }
    let b = t.as_bytes();
    if b.len() > 2 && b[0] == b'0' {
        let radix = match b[1] {
            b'x' | b'X' => Some(16),
            b'o' | b'O' => Some(8),
            b'b' | b'B' => Some(2),
            _ => None,
        };
        if let Some(radix) = radix {
            let digits = &t[2..];
            if !digits.chars().all(|c| c.is_digit(radix)) {
                return Ok(f64::NAN);
            }
            // `as f64` rounds a u64 to the nearest double, ties to even, as
            // JavaScript rounds the literal's exact value.
            return u64::from_str_radix(digits, radix)
                .map(|n| n as f64)
                .map_err(|_| Wide);
        }
    }
    if decimal_literal(b) {
        Ok(t.parse::<f64>().unwrap_or(f64::NAN))
    } else {
        Ok(f64::NAN)
    }
}

/// `StrDecimalLiteral` without `Infinity`: an optional sign, digits with an
/// optional fraction or a fraction alone, then an optional exponent.
fn decimal_literal(b: &[u8]) -> bool {
    let mut i = usize::from(matches!(b.first(), Some(b'+' | b'-')));
    let digits = |i: &mut usize| {
        let start = *i;
        while *i < b.len() && b[*i].is_ascii_digit() {
            *i += 1;
        }
        *i - start
    };
    let whole = digits(&mut i);
    let mut fraction = 0;
    if b.get(i) == Some(&b'.') {
        i += 1;
        fraction = digits(&mut i);
    }
    if whole == 0 && fraction == 0 {
        return false;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(b.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        if digits(&mut i) == 0 {
            return false;
        }
    }
    i == b.len()
}
