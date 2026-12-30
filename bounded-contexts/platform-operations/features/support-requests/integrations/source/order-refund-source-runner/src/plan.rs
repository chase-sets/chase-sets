//! The incumbent handlers' payload reads, as pure plans: the values
//! node-postgres would bind, in the order of its statements.
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// A value as node-postgres binds it: SQL NULL or its text.
pub type Text = Option<String>;

/// A read that ends a fact before anything is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// An id or a time that is an object or a list, which node-postgres binds
    /// as JSON text or an array literal and this port does not: the native
    /// member stalls without writing.
    Stall(&'static str),
    /// A payload that is null, whose first read throws: both sides poison the
    /// stream.
    Poison(&'static str),
}

/// `recordOrder`: the order's row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Order {
    pub order: Text,
    pub lines: String,
    pub subtotal: Text,
    pub sales_tax: Text,
    pub taxable: Text,
    pub total: Text,
}

/// One row a payment writes: the payment, one of its orders, and the value of
/// the column its fact sets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Payment {
    pub payment: Text,
    pub order: Text,
    pub value: Text,
}

/// node-postgres's `prepareValue` for a value read from a JSON payload: a
/// missing or null value is NULL, a string itself, and a number or boolean
/// its JavaScript `toString`.
fn bind(value: Option<&Value>, field: &'static str) -> Result<Text, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(n @ Value::Number(_)) => Some(js::stringify(n)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Stall(field)),
    })
}

/// The payload's members. Any other value but null has none of them.
fn members(payload: &Value) -> Result<Option<&Map<String, Value>>, Stop> {
    match payload {
        Value::Null => Err(Stop::Poison("payload")),
        payload => Ok(payload.as_object()),
    }
}

fn list(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// `money`: the amount in cents again, or null for anything but a non-negative
/// amount with up to two decimals and at most ten digits before them.
fn money(value: Option<&Value>) -> Text {
    let text = js::trim(value?.as_str()?);
    let (whole, cents) = match text.split_once('.') {
        Some((_, "")) => return None,
        Some((whole, cents)) => (whole, cents),
        None => (text, ""),
    };
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if whole.is_empty() || cents.len() > 2 || !digits(whole) || !digits(cents) {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    if whole.len() > 10 {
        return None;
    }
    let whole = if whole.is_empty() { "0" } else { whole };
    Some(format!("{whole}.{cents:0<2}"))
}

/// The Ordering handler's reads.
pub fn order(payload: &Value) -> Result<Order, Stop> {
    let data = members(payload)?;
    let member = |key: &str| data.and_then(|data| data.get(key));
    let lines = list(member("lines")).iter().map(|line| &line["lineId"]);
    let lines: Vec<&Value> = lines.filter(|id| id.is_string()).collect();
    let taxable = member("taxSnapshot").and_then(|tax| tax.get("taxableAmount"));
    Ok(Order {
        order: bind(member("orderId"), "orderId")?,
        lines: json!(lines).to_string(),
        subtotal: money(member("itemSubtotalAmount")),
        sales_tax: money(member("salesTaxAmount")),
        taxable: money(taxable),
        total: money(member("totalAmount")),
    })
}

/// `orderAmount`: the amount of the first entry that names the order.
fn amount(entries: Option<&Value>, order: &str) -> Text {
    let mut entries = list(entries).iter();
    let entry = entries.find(|entry| entry["orderId"].as_str() == Some(order))?;
    money(entry.get("amount"))
}

/// The Payments handlers' reads for a fact of `kind`. A refund that names no
/// amount for an order leaves what the order has.
pub fn payments(kind: &str, payload: &Value) -> Result<Vec<Payment>, Stop> {
    let data = members(payload)?;
    let member = |key: &str| data.and_then(|data| data.get(key));
    let mut rows = Vec::new();
    for order in list(member("orderIds")).iter().filter_map(Value::as_str) {
        let value = match kind {
            crate::CREATED => amount(member("orderRefundCaps"), order),
            crate::CAPTURED => bind(member("capturedAt"), "capturedAt")?,
            _ => match amount(member("refundedOrderAmounts"), order) {
                None => continue,
                refunded => refunded,
            },
        };
        rows.push(Payment {
            payment: bind(member("paymentId"), "paymentId")?,
            order: Some(order.to_owned()),
            value,
        });
    }
    Ok(rows)
}
