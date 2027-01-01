//! What a confirmed Sell List has Marketplace do: accept the Offers its seller reviewed, and list what no Offer
//! takes. `performMarketplaceHandoff` of `marketplace-handoff.ts`, with `reviewed-lines.ts`.
//!
//! Every step has a name made of the confirmation and the line. Whoever confirms again, here or at the TypeScript
//! API, takes the same steps under the same names, and what was done before is not done twice.

use crate::{
    Row,
    attempts::digest,
    list_readiness::{LISTED, Line, MATCHED, Snapshot},
    list_screen::SELECTED,
    text,
};
use chase_sets_api_mounts::{Failed, rows::unread};
use chase_sets_event_store::room::step;
use chase_sets_marketplace_api::for_checkout::{Asking, Missed, Sales, Unproven};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub(crate) const UNREVIEWED: &str =
    "Return to the Sell List and refresh the reviewed sale plan before confirming.";
pub(crate) const NOT_ATTEMPTED: &str = "Not attempted.";
pub(crate) const REFRESH: &str = "offer terms need refresh.";
pub(crate) const MANAGED: &str = "this offer's terms are out of date. Refresh the match, then check its price, fees and photos. Your Sell List choice is kept.";
pub(crate) const SOLD: &str = "confirmed.";
pub(crate) const SOLD_IN_PART: &str =
    "part of the quantity is confirmed. The rest stays in your Sell List.";

/// What a seller reviewed is no longer what the Offer or the Listing is.
pub(crate) const STALE: [&str; 5] = [
    "fee_quote_stale",
    "offer_not_open",
    "listing_evidence_incomplete",
    "listing_seller_trust_incomplete",
    "listing_not_eligible",
];
pub(crate) const STALE_MANAGED: [&str; 3] = [
    "managed_offer_held",
    "managed_offer_refresh_required",
    "managed_offer_conflict",
];
/// Marketplace says these before it does anything.
pub(crate) const BEFORE: [&str; 4] = [
    "seller_order_capacity_reached",
    "listing_quantity_reached",
    "offer_order_admission_unavailable",
    "listing_item_details_loading",
];

/// With those above, what Marketplace says before it writes anything. What else it says proves nothing about what was
/// sold: `validation_failed` is also said around a commit, and `listing_quantity_sold` of a Listing that was on sale.
pub(crate) const UNWRITTEN: [&str; 14] = [
    "offer_already_accepted",
    "inventory_item_not_found",
    "listing_certification_number_invalid",
    "listing_certification_number_required",
    "listing_evidence_invalid",
    "listing_inventory_snapshot_invalid",
    "listing_not_found",
    "listing_price_below_fee",
    "listing_price_currency_invalid",
    "listing_quantity_exceeds_stock",
    "listing_request_id_invalid",
    "listing_request_unknown_field",
    "listing_ship_from_address_missing",
    "listing_shipping_measure_missing",
];

pub(crate) const ELSEWHERE: &str =
    "You already accepted this offer. Remove it from your Sell List, then start a new sale.";
pub(crate) const UNCONFIRMED: &str =
    "We couldn't confirm whether this offer was accepted. Confirm this sale again to finish it.";

/// What is said of a line whose step says nothing for its seller.
pub(crate) const INTERRUPTED: &str =
    "We couldn't finish this item. Check what happened to it before you try again.";

/// The steps, as Marketplace takes them.
pub(crate) trait Steps {
    async fn accept(&self, offer: &str, body: Value) -> Result<(), Missed>;
    async fn create(&self, body: &Value) -> Result<Value, Missed>;
    async fn publish(&self, listing: &str, body: &Value) -> Result<(), Missed>;
}

pub(crate) struct Here<'a> {
    pub sales: &'a Sales,
    pub by: &'a Asking<'a>,
}

/// A list can be long, and each step reads what the one before it had no use for.
impl Steps for Here<'_> {
    async fn accept(&self, offer: &str, body: Value) -> Result<(), Missed> {
        step(self.sales.accept(self.by, offer, body)).await
    }

    async fn create(&self, body: &Value) -> Result<Value, Missed> {
        step(self.sales.create(self.by, body)).await
    }

    async fn publish(&self, listing: &str, body: &Value) -> Result<(), Missed> {
        step(self.sales.publish(self.by, listing, body)).await
    }
}

/// A line, what its seller reviewed of it and how it is sold.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Reviewed<'a> {
    line: &'a Row,
    plan: &'a Value,
    action: &'a str,
}

/// `reviewedLinesForConfirmation`: the lines that are sold, in the order they are decided in. None where the
/// plan is not of them.
pub(crate) fn reviewed<'a>(
    lines: &'a [Line],
    snapshot: &'a Snapshot,
    plan: &'a Value,
) -> Option<Vec<Reviewed<'a>>> {
    let plans = plan["lines"].as_array()?;
    let mut reviewed = Vec::new();
    for id in &snapshot.included {
        let line = &lines.iter().find(|line| line.row["line_id"] == **id)?.row;
        let plan = plans.iter().rev().find(|plan| plan["lineId"] == **id)?;
        let action = snapshot.action(id)?;
        let is_sold = plan["skippedReasons"].as_array().is_some_and(Vec::is_empty);
        if !is_sold || planned(line, plan, action)? > units(&line["quantity"]) {
            return None;
        }
        reviewed.push(Reviewed { line, plan, action });
    }
    Some(reviewed)
}

/// `requireReviewedPlanAction`: how many of a line the plan sells.
fn planned(line: &Row, plan: &Value, action: &str) -> Option<i64> {
    let of = |column: &str| line.get(column).unwrap_or(&Value::Null);
    let (offer, listing) = (&plan["selectedOffer"], &plan["fallbackListing"]);
    let matched = plan["productOfferTargets"].as_array()?;
    let is_product = of("line_type") == "product";
    let is_so = plan["lineType"] == *of("line_type") && plan["productId"] == *of("product_id");
    let matches = || {
        matched
            .iter()
            .map(|offer| units(&offer["quantity"]))
            .sum::<i64>()
    };
    let listed = units(&listing["quantityCap"]);
    let (fits, count) = match action {
        SELECTED => (
            *of("line_type") == SELECTED
                && !offer.is_null()
                && offer["offerId"] == *of("offer_id")
                && matched.is_empty()
                && listing.is_null(),
            units(of("quantity")),
        ),
        MATCHED => (
            is_product && offer.is_null() && !matched.is_empty(),
            matches().checked_add(listed)?,
        ),
        LISTED => (
            is_product && offer.is_null() && matched.is_empty() && !listing.is_null(),
            listed,
        ),
        _ => return None,
    };
    (is_so && fits).then_some(count)
}

fn units(count: &Value) -> i64 {
    count
        .as_i64()
        .or_else(|| count.as_f64().map(|count| count as i64))
        .unwrap_or(0)
}

/// What a confirmation says of the lines Marketplace took.
#[derive(Debug, PartialEq)]
pub(crate) struct Handoff {
    pub completed: Vec<Value>,
    /// How many are left of a line that was sold in part.
    pub remaining: Vec<Value>,
    pub summary: Value,
}

/// Where Marketplace stopped, and how each line stands.
#[derive(Debug, PartialEq)]
pub(crate) struct Interrupted {
    pub message: String,
    /// Whether the seller has to review the sale again.
    pub is_stale: bool,
    /// Whether it is certain that this request sold and listed nothing.
    pub sold_nothing: bool,
    pub lines: Vec<Value>,
}

/// Why the lines after one are not sold.
struct Stopped {
    /// For the log, where the seller is not told why.
    cause: Option<String>,
    status: &'static str,
    message: String,
    is_stale: bool,
    /// Whether it is certain that nothing of this line was sold or listed.
    sold_nothing: bool,
}

/// What became of one line.
#[derive(Default)]
struct Sold {
    offers: Vec<String>,
    listing: Option<String>,
    units: i64,
}

/// Takes the steps of each line in turn, and stops at the first that is not taken.
pub(crate) async fn handoff(
    steps: &impl Steps,
    confirmation: &str,
    lines: &[Reviewed<'_>],
) -> Result<Result<Handoff, Interrupted>, Failed> {
    let mut outcomes: Vec<Value> = Vec::new();
    let (mut completed, mut remaining) = (Vec::new(), Vec::new());
    let (mut offers, mut listings) = (0, 0);
    for reviewed in lines {
        let line = reviewed.line;
        let (id, title) = (text(line, "line_id")?, text(line, "item_title")?);
        let sold = match sell(steps, confirmation, reviewed, id, title).await? {
            Ok(sold) => sold,
            Err(stopped) => {
                if let Some(cause) = stopped.cause {
                    tracing::warn!(
                        confirmation,
                        line = id,
                        cause,
                        "a Sell List's confirmation stopped part way"
                    );
                }
                let of = |outcome: &Value| {
                    told(&outcome["lineId"], &outcome["status"], &outcome["detail"])
                };
                let mut lines_told: Vec<Value> = outcomes.iter().map(of).collect();
                lines_told.push(told(
                    &id.into(),
                    &stopped.status.into(),
                    &(*stopped.message).into(),
                ));
                let pending = lines.iter().skip(lines_told.len());
                let pending: Vec<Value> = pending
                    .map(|pending| {
                        let id = &pending.line["line_id"];
                        told(id, &"not-attempted".into(), &NOT_ATTEMPTED.into())
                    })
                    .collect();
                lines_told.extend(pending);
                return Ok(Err(Interrupted {
                    message: stopped.message,
                    is_stale: stopped.is_stale,
                    sold_nothing: stopped.sold_nothing && offers + listings == 0,
                    lines: lines_told,
                }));
            }
        };
        offers += sold.offers.len();
        listings += usize::from(sold.listing.is_some());
        let all = units(&line["quantity"]);
        let left = (all - sold.units).max(0);
        match left {
            0 => completed.push(id.into()),
            _ => remaining.push(json!({ "lineId": id, "quantity": left })),
        }
        let (status, words) = match left {
            0 => ("completed", SOLD),
            _ => ("partial", SOLD_IN_PART),
        };
        let action = match (sold.offers.is_empty(), &sold.listing) {
            (false, Some(_)) => "mixed",
            (false, None) if reviewed.action == SELECTED => "accepted-offer",
            (false, None) => "accepted-smart-match",
            _ => "published-listing",
        };
        let mut references = json!({});
        if !sold.offers.is_empty() {
            references["offerIds"] = sold.offers.into();
        }
        if let Some(listing) = sold.listing {
            references["listingId"] = listing.into();
        }
        outcomes.push(json!({
            "lineId": id,
            "itemTitle": title,
            "status": status,
            "action": action,
            "quantity": all,
            "remainingQuantity": left,
            "detail": format!("{title}: {words}"),
            "references": references,
        }));
    }
    Ok(Ok(Handoff {
        completed,
        remaining,
        summary: json!({
            "acceptedOfferCount": offers,
            "publishedListingCount": listings,
            "skippedLineCount": 0,
            "skippedReasons": [],
            "lineOutcomes": outcomes,
            "sideEffects": effects(offers > 0, listings > 0),
        }),
    }))
}

fn told(id: &Value, status: &Value, detail: &Value) -> Value {
    json!({ "lineId": id, "status": status, "detail": detail })
}

/// `sideEffectsForMarketplaceHandoff`: what the other contexts do about it later.
fn effects(has_sold: bool, has_listed: bool) -> Value {
    let when = |is_so: bool, word: &'static str| if is_so { word } else { "not-applicable" };
    let sale = when(has_sold, "pending-downstream");
    let either = when(has_sold || has_listed, "pending-downstream");
    json!({
        "sale": when(has_sold, "handoff-recorded"),
        "label": sale,
        "payout": sale,
        "settlement": sale,
        "notification": either,
        "accountHistory": either,
    })
}

async fn sell(
    steps: &impl Steps,
    confirmation: &str,
    reviewed: &Reviewed<'_>,
    line: &str,
    title: &str,
) -> Result<Result<Sold, Stopped>, Failed> {
    let Reviewed { plan, action, .. } = reviewed;
    let mut sold = Sold::default();
    for (offer, units, body) in offers(confirmation, reviewed, line)? {
        if let Err(missed) = steps.accept(&offer, body).await {
            return Ok(Err(stopped(&missed, title, !sold.offers.is_empty())));
        }
        sold.offers.push(offer);
        sold.units += units;
    }
    let listing = &plan["fallbackListing"];
    if listing.is_null() || *action == SELECTED {
        return Ok(Ok(sold));
    }
    match list(steps, confirmation, listing, line).await {
        Ok(id) => sold.listing = Some(id),
        Err(missed) => return Ok(Err(interrupted(&missed, !sold.offers.is_empty()))),
    }
    sold.units += units(&listing["quantityCap"]);
    Ok(Ok(sold))
}

/// The Offers a line accepts, how many each is for and what is said to Marketplace of it.
fn offers(
    confirmation: &str,
    reviewed: &Reviewed<'_>,
    line: &str,
) -> Result<Vec<(String, i64, Value)>, Failed> {
    let named = |offer: &Value| {
        let id = offer["offerId"].as_str().map(str::to_owned);
        id.ok_or_else(unread)
    };
    let body = |offer: &Value, how: &str, id: &str| {
        json!({
            "listingId": offer["listingId"],
            "feeQuoteFingerprint": offer["feeQuoteFingerprint"],
            "sourceActionKey": format!("sell-confirm:{confirmation}:{line}:{how}:{id}"),
        })
    };
    if reviewed.action == SELECTED {
        let offer = &reviewed.plan["selectedOffer"];
        let id = named(offer)?;
        let body = body(offer, "selected", &id);
        return Ok(vec![(id, units(&reviewed.line["quantity"]), body)]);
    }
    if reviewed.action != MATCHED {
        return Ok(Vec::new());
    }
    let matched = reviewed.plan["productOfferTargets"].as_array();
    let matched = matched.ok_or_else(unread)?;
    let batch: Vec<Value> = matched
        .iter()
        .map(|offer| json!({ "offerId": offer["offerId"], "listingId": offer["listingId"] }))
        .collect();
    let offers = matched.iter().enumerate().map(|(at, offer)| {
        let id = named(offer)?;
        let mut body = body(offer, "match", &id);
        body["acceptanceBatchId"] = format!("offer-acceptance:{confirmation}:{line}").into();
        body["acceptanceBatchSize"] = matched.len().into();
        // Said once, so that Marketplace refuses the line whole where its seller has no room for all its orders.
        if at == 0 && matched.len() > 1 {
            body["acceptanceBatchOffers"] = batch.clone().into();
        }
        Ok((id, units(&offer["quantity"]), body))
    });
    offers.collect()
}

/// Lists what no Offer takes. One that was put up for sale before is as good.
async fn list(
    steps: &impl Steps,
    confirmation: &str,
    listing: &Value,
    line: &str,
) -> Result<String, Missed> {
    let key = |step: &str| {
        let key = json!(["sell-confirm", confirmation, line, step]);
        digest(&[&js::stringify(&key)])
    };
    let named = listing_id(confirmation, line);
    let mut body = json!({ "idempotencyKey": key("create") });
    for name in [
        "inventoryItemId",
        "priceAmount",
        "priceCurrencyCode",
        "quantityCap",
    ] {
        body[name] = listing[name].clone();
    }
    body["listingIdOverride"] = named.as_str().into();
    let created = steps.create(&body).await?;
    let said = |names: &[&str]| {
        let mut said = names.iter().filter_map(|name| created.get(*name)?.as_str());
        said.find_map(|said| Some(js::trim(said)).filter(|said| !said.is_empty()))
            .map(str::to_owned)
    };
    let id = said(&["id", "listingId", "listing_id"]).unwrap_or(named);
    let body = json!({
        "idempotencyKey": key("publish"),
        "feeQuoteFingerprint": said(&["feeQuoteFingerprint", "fee_quote_fingerprint"]),
    });
    match steps.publish(&id, &body).await {
        Err(missed) if !missed.words.contains("already active") => Err(missed),
        _ => Ok(id),
    }
}

/// `reviewedListingId`
fn listing_id(confirmation: &str, line: &str) -> String {
    let part = |text: &str| {
        let is_known = |sign: &char| sign.is_ascii_alphanumeric() || "_-".contains(*sign);
        let signs = text.encode_utf16().take(80);
        let part: String = signs
            .map(|unit| char::from_u32(unit.into()).filter(is_known).unwrap_or('_'))
            .collect();
        if part.is_empty() {
            "unknown".into()
        } else {
            part
        }
    };
    format!("lst_{}_{}", part(confirmation), part(line))
}

/// Why an Offer was not accepted, told by the line it was for.
fn stopped(missed: &Missed, title: &str, has_sold: bool) -> Stopped {
    let code = &*missed.code;
    let words = if missed.unproven.is_some() {
        return interrupted(missed, has_sold);
    } else if STALE.contains(&code) {
        REFRESH
    } else if STALE_MANAGED.contains(&code) {
        MANAGED
    } else {
        return interrupted(missed, has_sold);
    };
    Stopped {
        cause: None,
        status: "ambiguous",
        message: format!("{title}: {words}"),
        is_stale: true,
        sold_nothing: !has_sold && is_unwritten(missed),
    }
}

/// `refusedBeforeWriting`
fn is_unwritten(missed: &Missed) -> bool {
    let code = &*missed.code;
    let is_answer = missed.is_refused || code == BEFORE[2];
    let mut known = STALE
        .iter()
        .chain(&STALE_MANAGED)
        .chain(&BEFORE)
        .chain(&UNWRITTEN);
    missed.unproven.is_none() && is_answer && known.any(|known| *known == code)
}

/// `refusalWords`: what a seller may read of why a line stopped. These are words written for them, and never the
/// text of a failure.
fn words(missed: &Missed) -> Option<&str> {
    match missed.unproven {
        Some(Unproven::Elsewhere) => return Some(ELSEWHERE),
        Some(Unproven::Unread) => return Some(UNCONFIRMED),
        None => {}
    }
    let is_told = missed.is_refused || missed.code == BEFORE[2];
    Some(&*missed.words).filter(|words| is_told && !words.is_empty())
}

/// `interruptedLineStatus`
fn interrupted(missed: &Missed, has_sold: bool) -> Stopped {
    let status = match &*missed.code {
        "offer_already_accepted" => "conflict",
        _ if missed.unproven == Some(Unproven::Elsewhere) => "conflict",
        code if BEFORE.contains(&code) && has_sold => "partial",
        code if BEFORE.contains(&code) => "not-attempted",
        _ => "ambiguous",
    };
    let told = words(missed);
    let cause = || match (missed.is_refused, &*missed.code) {
        (true, code) => format!("refused, {code}"),
        (false, "") => "nobody can say whether it was taken".into(),
        (false, code) => format!("failed, {code}"),
    };
    Stopped {
        cause: told.is_none().then(cause),
        status,
        message: told.unwrap_or(INTERRUPTED).to_owned(),
        is_stale: false,
        sold_nothing: !has_sold && is_unwritten(missed),
    }
}

#[cfg(test)]
mod tests;
