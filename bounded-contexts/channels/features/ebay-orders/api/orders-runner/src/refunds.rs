//! Whether the buyer got back what a line cost (`domain/refunds.ts`). Nothing here fails a
//! read: what is unclear is None, which changes nothing.
use crate::{
    money,
    orders::{Fields, dollars, truthy},
};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::Value;

pub fn text<'a>(fields: &'a Fields, name: &str) -> Option<&'a str> {
    fields.get(name)?.as_str()
}

pub fn inner<'a>(fields: Option<&'a Fields>, name: &str) -> Option<&'a Value> {
    fields?.get(name)
}

pub fn cents(value: Option<&Value>) -> Option<i64> {
    dollars(value?.as_object()?).and_then(money::signed)
}

/// An amount eBay leaves out when there is none.
pub fn optional(value: Option<&Value>) -> Option<i64> {
    match value {
        None | Some(Value::Null) => Some(0),
        value => cents(value),
    }
}

/// How far a refund got.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Standing {
    Issued,
    NotIssued,
    Undated,
    Unknown,
}

/// One entry of a list of eBay's.
pub struct Refund<'a> {
    id: Option<&'a Value>,
    reference: Option<&'a Value>,
    pub amount: Option<i64>,
    pub failed: bool,
    standing: Standing,
}

/// eBay gives a refund on an order a status. On a line it only adds a date, once the refund
/// is issued. One in a form this port does not read says nothing.
fn standing(refund: Option<&Fields>) -> Standing {
    let given = |name: &str| inner(refund, name).filter(|value| !value.is_null());
    match (given("refundStatus"), given("refundDate")) {
        (Some(status), _) => match status.as_str() {
            Some("REFUNDED") => Standing::Issued,
            Some("PENDING" | "FAILED") => Standing::NotIssued,
            _ => Standing::Unknown,
        },
        (None, None) => Standing::Undated,
        (None, Some(date)) => match date.as_str().map(time::parse) {
            Some(Parsed::Ms(_)) => Standing::Issued,
            _ => Standing::Unknown,
        },
    }
}

/// The refunds in one of eBay's lists, or None when it is not a list.
pub fn listed<'a>(list: Option<&'a Value>) -> Option<Vec<Refund<'a>>> {
    let list = match list {
        None | Some(Value::Null) => return Some(Vec::new()),
        Some(list) => list.as_array()?,
    };
    let read = |refund: &'a Value| {
        let refund = refund.as_object();
        let status = inner(refund, "refundStatus").and_then(Value::as_str);
        Refund {
            id: inner(refund, "refundId"),
            reference: inner(refund, "refundReferenceId"),
            amount: cents(inner(refund, "amount")).map(i64::abs),
            failed: status == Some("FAILED"),
            standing: standing(refund),
        }
    };
    Some(list.iter().map(read).collect())
}

/// JavaScript's `===` of two parsed values that are not the same one.
fn equal(one: &Value, other: &Value) -> bool {
    match (one, other) {
        (Value::Number(one), Value::Number(other)) => one.as_f64() == other.as_f64(),
        (Value::Array(_) | Value::Object(_), _) => false,
        _ => one == other,
    }
}

/// Whether two entries are one refund, or None when eBay gives them no names that can be
/// compared.
pub fn same(one: &Refund, other: &Refund) -> Option<bool> {
    let named = |one: Option<&Value>, other: Option<&Value>| {
        let both = one.zip(other).filter(|_| truthy(one) && truthy(other));
        both.map(|(one, other)| equal(one, other))
    };
    named(one.id, other.id).or_else(|| named(one.reference, other.reference))
}

/// Whether a refund on a line was issued. The order's own list may name the same one and say
/// more of it.
fn issued(whole: &[Refund], part: &Refund) -> Option<bool> {
    let told = whole
        .iter()
        .filter(|refund| same(refund, part) == Some(true));
    let said: Vec<_> = std::iter::once(part)
        .chain(told)
        .map(|refund| refund.standing)
        .collect();
    if said.contains(&Standing::NotIssued) {
        return Some(false);
    }
    let unclear = whole
        .iter()
        .any(|refund| refund.standing != Standing::Issued && same(refund, part) != Some(false));
    (!unclear && !said.contains(&Standing::Unknown)).then(|| said.contains(&Standing::Issued))
}

/// Whether the buyer got back all this line cost (`ebayLineRefunded`). eBay says so only of
/// a whole order. Of a line it gives amounts, so a refund in part does not count, nor one
/// that names no line, nor one no larger than the delivery, which may be for that alone. A
/// refund counts once eBay says it was issued. None when what eBay says is incomplete or
/// cannot be read.
pub fn line_refunded(order: &Fields, line: &Fields) -> Option<bool> {
    let status = text(order, "orderPaymentStatus");
    if status == Some("FULLY_REFUNDED") {
        return Some(true);
    }
    let summary = order.get("paymentSummary").and_then(Value::as_object);
    let whole = listed(inner(summary, "refunds"))?;
    let parts = listed(line.get("refunds"))?;
    let status = status?;
    if parts.is_empty() {
        let lines = order.get("lineItems").and_then(Value::as_array);
        // A list that is not one may hold a refund.
        let elsewhere = lines.into_iter().flatten().any(|line| {
            let refunds = listed(inner(line.as_object(), "refunds"));
            refunds.is_none_or(|refunds| !refunds.is_empty())
        });
        let missing = status == "PARTIALLY_REFUNDED" && whole.is_empty() && !elsewhere;
        return (!missing).then_some(false);
    }
    let cost = line
        .get("discountedLineItemCost")
        .filter(|cost| !cost.is_null())
        .or_else(|| line.get("lineItemCost"));
    let price = cents(cost)?;
    let costs = order.get("pricingSummary").and_then(Value::as_object);
    let delivery =
        optional(inner(costs, "deliveryCost"))? - optional(inner(costs, "deliveryDiscount"))?.abs();
    let parts: Vec<_> = parts
        .iter()
        .map(|part| (issued(&whole, part), part.amount))
        .collect();
    let covers = |counts: fn(Option<bool>) -> bool| {
        let counted = parts.iter().filter(|(issued, _)| counts(*issued));
        let refund = counted.map(|(_, amount)| *amount).sum::<Option<i64>>()?;
        Some(refund >= price && refund > delivery)
    };
    let surely = covers(|issued| issued == Some(true))?;
    // What is unclear may be the rest of it.
    let settled = surely || covers(|issued| issued != Some(false)) == Some(false);
    settled.then_some(surely)
}
