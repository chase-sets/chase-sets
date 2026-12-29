//! What eBay says a whole order came to, in US cents and without anything about the buyer
//! (`domain/totals.ts`). Nothing here fails a read: an amount that cannot be read is only
//! unknown.
use crate::{
    orders::{Fields, Line},
    refunds::{cents, inner, listed, optional, same, text},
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

/// eBay lists a refund on the order, on the lines it was for, or on both, and only the
/// order says that one failed. None when the two lists cannot be matched, so a refund is
/// never left out or counted twice.
fn refund(order: &Fields) -> Option<i64> {
    let summary = order.get("paymentSummary").and_then(Value::as_object);
    let whole = listed(inner(summary, "refunds"))?;
    let mut parts = Vec::new();
    let lines = order.get("lineItems").and_then(Value::as_array);
    for line in lines.into_iter().flatten() {
        parts.extend(listed(inner(line.as_object(), "refunds"))?);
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
