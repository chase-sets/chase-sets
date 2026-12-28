//! What is left to refund of an order, and its part of a payment's checkout fee.
use crate::{Data, Stop, cents};
use serde_json::Value;

/// Amounts by order, as a payment page or a capture gives them.
pub type ByOrder = Vec<(String, String)>;

/// `mapOrderMoneyAmounts`: an entry of another shape is left out.
pub fn of_page(value: Option<&Value>) -> ByOrder {
    let entries = value.and_then(Value::as_array).into_iter().flatten();
    entries
        .filter_map(Value::as_object)
        .filter_map(entry)
        .collect()
}

/// A capture's own caps, which Payments writes.
pub fn of_capture(value: Option<&Value>) -> Result<ByOrder, Stop> {
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(Vec::new());
    };
    let entries = value.as_array().ok_or(Stop::Data)?;
    let read = |value: &Value| value.as_object().and_then(entry).ok_or(Stop::Data);
    entries.iter().map(read).collect()
}

fn entry(entry: &Data) -> Option<(String, String)> {
    let member = |field| entry.get(field).and_then(Value::as_str).map(str::to_owned);
    Some((member("orderId")?, member("amount")?))
}

/// `orderMoneyAmount`, in cents.
fn of(amounts: &ByOrder, order: &str) -> Result<i64, Stop> {
    let found = amounts.iter().find(|(id, _)| id == order);
    found.map_or(Ok(0), |(_, amount)| cents(amount).ok_or(Stop::Poison))
}

/// `remainingRefundableOrderAmount`, in cents. A payment that names no caps is held to
/// `fallback`.
pub fn remaining(
    caps: &ByOrder,
    refunded: &ByOrder,
    order: &str,
    fallback: i64,
) -> Result<i64, Stop> {
    let cap = match caps.is_empty() {
        true => fallback,
        false => of(caps, order)?,
    };
    Ok((cap - of(refunded, order)?).max(0))
}

/// `allocateCheckoutFeeCents`: the part of the checkout fee `fee` that goes back with
/// `order`, by its share of the orders whose `totals` are known. The last of them takes what
/// rounding left. It divides as the incumbent does, in doubles.
pub fn fee_share(order: &str, orders: &[String], totals: &[(String, i64)], fee: i64) -> i64 {
    let total_of = |id: &str| {
        totals
            .iter()
            .find(|(of, _)| of == id)
            .map(|(_, total)| *total)
    };
    let known: Vec<(&str, i64)> = orders
        .iter()
        .filter_map(|id| total_of(id).map(|total| (id.as_str(), total)))
        .collect();
    let all: i64 = known.iter().map(|(_, total)| total).sum();
    let Some((last, _)) = known.last().copied().filter(|_| fee > 0 && all > 0) else {
        return 0;
    };
    let mut before = 0;
    for (id, total) in known {
        let share = match id == last {
            true => fee - before,
            false => (total as f64 * fee as f64 / all as f64).floor() as i64,
        };
        if id == order {
            return share;
        }
        before += share;
    }
    0
}
