//! What a sale of a Sell List pays, as far as it is known: `sale-estimate.ts`.

use crate::{
    Row,
    list_readiness::included,
    list_screen::{SELECTED, amount, cents},
    session_state::says,
    text, whole,
};
use chase_sets_api_mounts::{Failed, rows::unread};
use serde_json::{Value, json};

/// A line, how many of it are sold for what each pays, and what is listed instead.
struct Estimated<'a> {
    line: &'a str,
    sales: Vec<(i64, Option<i64>)>,
    listing: Option<Value>,
}

fn estimate(lines: &[Estimated<'_>]) -> Value {
    let mut total = (!lines.is_empty()).then_some(0_i128);
    let mut told = Vec::new();
    for line in lines {
        // A line that neither sells nor lists has nothing to estimate from.
        let is_known = !line.sales.is_empty() || line.listing.is_some();
        let mut payout = is_known.then_some(0_i128);
        for (quantity, net) in &line.sales {
            let paid = net.map(|net| i128::from(net) * i128::from(*quantity));
            payout = payout.zip(paid).map(|(payout, paid)| payout + paid);
        }
        total = total.zip(payout).map(|(total, payout)| total + payout);
        told.push(json!({
            "lineId": line.line,
            "saleQuantity": line.sales.iter().map(|(quantity, _)| quantity).sum::<i64>(),
            "payoutAmount": payout.map(amount),
            "listing": line.listing,
        }));
    }
    json!({ "payoutAmount": total.map(amount), "lines": told })
}

/// The reviews of one line.
fn of_line<'a>(reviews: &'a [Value], line: &str) -> Option<&'a Value> {
    reviews.iter().find(|review| review["lineId"] == line)
}

fn net(terms: &Value) -> Option<i64> {
    terms["seller_net_unit_amount"].as_str().and_then(cents)
}

/// `sellListSaleEstimate`: only the offers the seller's plan accepts, each on the terms the plan was reviewed
/// with. Terms that have moved leave the payout unknown.
pub fn planned(
    plan: &Value,
    readiness: &Value,
    review: Option<(&[Value], &[Value])>,
) -> Result<Value, Failed> {
    let included = included(readiness);
    let (offers, products) = review.unwrap_or_default();
    let mut lines = Vec::new();
    for line in plan["lines"].as_array().ok_or_else(unread)? {
        let id = line["lineId"].as_str().ok_or_else(unread)?;
        if !included.contains(id) {
            continue;
        }
        // Terms count only where they are those the plan names.
        let paid = |target: &Value, terms: Option<&Value>| {
            let terms = terms.filter(|terms| terms.is_object());
            let reviewed = terms
                .filter(|terms| terms["fee_quote_fingerprint"] == target["feeQuoteFingerprint"]);
            reviewed.and_then(net)
        };
        let selected = &line["selectedOffer"];
        let sales = if selected.is_null() {
            let known = of_line(products, id).and_then(|review| review["offers"].as_array());
            let targets = line["productOfferTargets"].as_array().ok_or_else(unread)?;
            let sales = targets.iter().map(|target| {
                let mut known = known.into_iter().flatten();
                let offer = known.find(|known| known["offer"]["offer_id"] == target["offerId"]);
                let quantity = target["quantity"].as_i64().ok_or_else(unread)?;
                Ok((quantity, paid(target, offer.map(|offer| &offer["terms"]))))
            });
            sales.collect::<Result<_, Failed>>()?
        } else {
            let terms = of_line(offers, id).map(|review| &review["terms"]);
            let quantity = line["quantity"].as_i64().ok_or_else(unread)?;
            vec![(quantity, paid(selected, terms))]
        };
        let listing = &line["fallbackListing"];
        lines.push(Estimated {
            line: id,
            sales,
            listing: listing.is_object().then(|| {
                json!({ "quantity": listing["quantityCap"], "priceAmount": listing["priceAmount"] })
            }),
        });
    }
    Ok(estimate(&lines))
}

/// `guestSellListSaleEstimate`: a guest has no plan yet, so a product is a listing.
pub fn guest(lines: &[Row], readiness: &Value, offers: &[Value]) -> Result<Value, Failed> {
    let included = included(readiness);
    let mut told = Vec::new();
    for line in lines {
        let id = text(line, "line_id")?;
        if !included.contains(id) {
            continue;
        }
        let quantity = whole(line, "quantity")?;
        let is_offer = line["line_type"] == SELECTED;
        let terms = of_line(offers, id).map(|review| &review["terms"]);
        let price = line.get("minimum_listing_price_amount");
        let is_listed = !is_offer && says(price);
        told.push(Estimated {
            line: id,
            sales: if is_offer {
                vec![(quantity, terms.and_then(net))]
            } else {
                Vec::new()
            },
            listing: is_listed.then(|| json!({ "quantity": quantity, "priceAmount": price })),
        });
    }
    Ok(estimate(&told))
}

#[cfg(test)]
mod tests;
