//! What eBay says a whole order came to, in US cents and without anything about the buyer
//! (`domain/totals.ts`). Nothing here fails a read: an amount that cannot be read is only
//! unknown.
use crate::{
    money,
    orders::{Fields, Line, dollars, truthy},
};
use serde_json::{Value, json};

/// `EbayOrderTotals`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Totals {
    /// What the buyer paid without tax. None until eBay reports a payment and amounts that
    /// add up.
    pub gross: Option<i64>,
    /// The fees eBay reports on the order. None until it does.
    pub fees: Option<i64>,
    /// None when eBay's refunds cannot be read, or cannot be told apart.
    pub refund: Option<i64>,
    /// Units on every line, also those that sold stock kept elsewhere. None when a line's
    /// count cannot be read.
    pub quantity: Option<i64>,
}

impl Totals {
    /// As they are stored with every line of the order.
    pub fn value(&self) -> Value {
        json!({
            "gross": self.gross,
            "fees": self.fees,
            "refund": self.refund,
            "quantity": self.quantity,
        })
    }
}

pub fn read(order: &Fields, lines: &[Line]) -> Totals {
    let unpaid = ["PENDING", "FAILED"].map(Some);
    let paid = !unpaid.contains(&text(order, "orderPaymentStatus"));
    Totals {
        gross: paid.then(|| gross(order)).flatten(),
        fees: cents(order.get("totalMarketplaceFee")),
        refund: refund(order),
        quantity: lines.iter().map(|line| line.quantity.map(i64::from)).sum(),
    }
}

fn text<'a>(fields: &'a Fields, name: &str) -> Option<&'a str> {
    fields.get(name)?.as_str()
}

fn inner<'a>(fields: Option<&'a Fields>, name: &str) -> Option<&'a Value> {
    fields?.get(name)
}

fn cents(value: Option<&Value>) -> Option<i64> {
    dollars(value?.as_object()?).and_then(money::signed)
}

/// An amount eBay leaves out when there is none.
fn optional(value: Option<&Value>) -> Option<i64> {
    match value {
        None | Some(Value::Null) => Some(0),
        value => cents(value),
    }
}

/// Items and delivery after discounts. eBay's total can hold tax or leave it out, so it is
/// only used to check that the parts were read right.
fn gross(order: &Fields) -> Option<i64> {
    let price = order.get("pricingSummary").and_then(Value::as_object);
    let part = |name: &str| inner(price, name);
    let less = |name: &str| optional(part(name)).map(|cents| -cents.abs());
    let gross = cents(part("priceSubtotal"))?
        + less("priceDiscount")?
        + optional(part("deliveryCost"))?
        + less("deliveryDiscount")?
        + optional(part("adjustment"))?;
    let tax = optional(part("tax"))?;
    let total = cents(part("total"))?;
    (total == gross || total == gross + tax).then_some(gross)
}

struct Refund<'a> {
    id: Option<&'a Value>,
    reference: Option<&'a Value>,
    amount: Option<i64>,
    failed: bool,
}

/// The refunds in one of eBay's lists, or None when it is not a list.
fn refunds<'a>(list: Option<&'a Value>) -> Option<Vec<Refund<'a>>> {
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
fn same(one: &Refund, other: &Refund) -> Option<bool> {
    let named = |one: Option<&Value>, other: Option<&Value>| {
        let both = one.zip(other).filter(|_| truthy(one) && truthy(other));
        both.map(|(one, other)| equal(one, other))
    };
    named(one.id, other.id).or_else(|| named(one.reference, other.reference))
}

/// eBay lists a refund on the order, on the lines it was for, or on both, and only the
/// order says that one failed. None when the two lists cannot be matched, so a refund is
/// never left out or counted twice.
fn refund(order: &Fields) -> Option<i64> {
    let summary = order.get("paymentSummary").and_then(Value::as_object);
    let whole = refunds(inner(summary, "refunds"))?;
    let mut parts = Vec::new();
    let lines = order.get("lineItems").and_then(Value::as_array);
    for line in lines.into_iter().flatten() {
        parts.extend(refunds(inner(line.as_object(), "refunds"))?);
    }
    let mut repeated = vec![false; parts.len()];
    for refund in &whole {
        // One refund can be split over lines, and can also return delivery, which no line
        // names.
        let mut split = Some(0);
        for (part, repeated) in parts.iter().zip(&mut repeated) {
            if same(refund, part)? {
                *repeated = true;
                split = split.zip(part.amount).map(|(split, amount)| split + amount);
            }
        }
        if !refund.failed && split? > refund.amount? {
            return None;
        }
    }
    let rest = parts.iter().zip(repeated).filter(|(_, repeated)| !repeated);
    let refund = whole
        .iter()
        .chain(rest.map(|(part, _)| part))
        .filter(|refund| !refund.failed)
        .map(|refund| refund.amount)
        .sum::<Option<i64>>()?;
    let status = text(order, "orderPaymentStatus");
    let expected = ["FULLY_REFUNDED", "PARTIALLY_REFUNDED"].map(Some);
    (refund != 0 || !expected.contains(&status)).then_some(refund)
}
