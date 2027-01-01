//! What stands behind a seller's readiness to sell: where they ship from and how they make their labels, by
//! Fulfillment, whether anything is held against them, by Settlement, and what the sale would pay them.
//! `seller-checkout-owner-reads.ts`.

use crate::{
    Row,
    list_confirmation::is_time,
    list_merge::is_guests,
    list_readiness::{LISTED, Line, MATCHED, Snapshot},
    list_screen::{Reviewed, SELECTED},
    others::Others,
    readiness::word,
    sell_list, text,
};
use chase_sets_api_mounts::{Commits, Failed};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::BTreeSet;

const PREFERENCES: [&str; 2] = ["prepaid-label", "seller-label-later"];
const NEEDED: [&str; 6] = ["name", "line1", "city", "state", "postalCode", "country"];
const SAFE: i64 = 9_007_199_254_740_991;

/// `SellerCheckoutChoices`: what a seller says of how they ship. What cannot be read counts as not said.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Choices {
    from: Option<From>,
    label: Option<&'static str>,
}

#[derive(Clone, Debug, PartialEq)]
enum From {
    /// One of the addresses of an account, by its id.
    Saved(String),
    Said(Value),
}

impl Choices {
    /// `parseSellerCheckoutChoices`
    pub fn told(body: Option<&Value>) -> Self {
        let body = body.and_then(Value::as_object);
        let of = |name: &str| {
            body.and_then(|body| body.get(name))
                .and_then(Value::as_object)
        };
        let label = of("label").filter(|label| label.len() == 1);
        let label = label.and_then(|label| label.get("preference"));
        Self {
            from: of("shipFrom").and_then(From::told),
            label: PREFERENCES
                .into_iter()
                .find(|known| label.is_some_and(|label| label == known)),
        }
    }

    /// As the hash of a request has them, which leaves out what was not said.
    pub fn told_in(&self, request: &mut Row) {
        if let Some(from) = &self.from {
            let from = match from {
                From::Saved(id) => json!({ "addressId": id }),
                From::Said(origin) => origin.clone(),
            };
            request.insert("shipFrom".into(), from);
        }
        if let Some(label) = self.label {
            request.insert("label".into(), json!({ "preference": label }));
        }
    }
}

impl From {
    fn told(ship: &Row) -> Option<Self> {
        if ship.len() == 1
            && let Some(id) = ship.get("addressId")
        {
            word(Some(id))?;
            return Some(Self::Saved(id.as_str()?.to_owned()));
        }
        let is_known = |name: &String| name == "line2" || NEEDED.contains(&name.as_str());
        let is_short = |text: &str| js::length(text) <= 200;
        let is_needed = |name: &&str| {
            word(ship.get(*name)).is_some() && ship[*name].as_str().is_some_and(is_short)
        };
        let second = ship.get("line2").unwrap_or(&Value::Null);
        let is_told = second.is_null() || second.as_str().is_some_and(is_short);
        let is_origin = ship.keys().all(is_known) && NEEDED.iter().all(is_needed) && is_told;
        is_origin.then(|| {
            Self::Said(json!({
                "name": ship["name"],
                "line1": ship["line1"],
                "line2": second,
                "city": ship["city"],
                "state": ship["state"],
                "postalCode": ship["postalCode"],
                "country": ship["country"],
            }))
        })
    }
}

/// What was read of a seller. What could not be is null.
#[derive(Clone, Debug, Default)]
pub struct Reads {
    pub owner: Value,
    pub risk: Value,
    pub origin: Value,
    pub fulfillment: Value,
    /// Whether what Fulfillment says is of the very setup that was asked about.
    is_bound: bool,
    selected: Option<Value>,
    address: Option<String>,
    preference: Option<&'static str>,
}

/// `sellerCheckoutOwner`
fn owner(id: &str) -> Value {
    if is_guests(id) {
        return json!({ "kind": "anonymous", "anonymousSellListId": id });
    }
    // An account's id is of the same characters.
    let is_account = id
        .strip_prefix("acc_")
        .is_some_and(|rest| is_guests(&format!("anon_{rest}")));
    if is_account && id.len() <= 160 && id != "acc_anonymous_sell_list" {
        return json!({ "kind": "account", "accountId": id });
    }
    Value::Null
}

/// `readSellerCheckoutOwners`. Shipping may be turned on for an account that saved its setup before anybody
/// did, which is the one thing this stores.
pub async fn read(
    db: &Pool,
    others: &Others,
    commits: &Commits,
    seller: &str,
    choices: &Choices,
) -> Reads {
    let mut reads = Reads {
        owner: owner(seller),
        preference: choices.label,
        ..Reads::default()
    };
    match &choices.from {
        Some(From::Said(origin)) => reads.selected = Some(origin.clone()),
        Some(From::Saved(id)) if reads.owner["kind"] == "account" => {
            if let Some(origin) = saved(db, seller, id).await {
                reads.selected = Some(origin);
                reads.address = Some(id.clone());
            }
        }
        _ => {}
    }
    if reads.owner.is_null() {
        return reads;
    }
    reads.risk = others.risks.of(seller).await;
    if let (Some(origin), Some(preference)) = (&reads.selected, reads.preference) {
        let read = others
            .setups
            .resolved(commits, seller, origin, preference)
            .await;
        (reads.origin, reads.fulfillment) = read;
        reads.is_bound = reads.origin["status"] == "accepted";
    }
    reads
}

/// The one address of this id the account has. None where it cannot be read either.
async fn saved(db: &Pool, seller: &str, id: &str) -> Option<Value> {
    let addresses = sell_list::addresses(db, seller).await;
    let addresses = addresses.inspect_err(|failed| {
        tracing::warn!(
            "the addresses a seller ships from could not be read: {}",
            failed.0
        );
    });
    let addresses = addresses.ok()?;
    let mut found = addresses
        .iter()
        .filter(|row| row["shipping_address_id"] == id);
    let row = found.next()?;
    found.next().is_none().then(|| {
        json!({
            "name": row["recipient_name"],
            "line1": row["line1"],
            "line2": row["line2"],
            "city": row["city"],
            "state": row["state"],
            "postalCode": row["postal_code"],
            "country": row["country"],
        })
    })
}

/// `cents` of the reads, which take two digits and no other number of them.
fn cents(price: &Value) -> Option<i64> {
    let (whole, part) = price.as_str()?.split_once('.')?;
    let is_number =
        |digits: &str| !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit());
    if !is_number(whole) || !is_number(part) || part.len() != 2 {
        return None;
    }
    let cents: i64 = format!("{whole}{part}").parse().ok()?;
    (cents <= SAFE).then_some(cents)
}

fn of_line<'a>(reviews: &'a [Value], line: &str) -> Option<&'a Value> {
    reviews.iter().find(|review| review["lineId"] == line)
}

/// What a sale comes to while its lines are added up. Null once anything of it is not known.
#[derive(Default)]
struct Sum<'a> {
    cents: i64,
    currency: Option<&'a str>,
}

impl<'a> Sum<'a> {
    fn sell(&mut self, net: &Value, quantity: i64, currency: &'a Value) -> Option<()> {
        let currency = currency.as_str().filter(|currency| !currency.is_empty())?;
        if quantity <= 0 || self.currency.is_some_and(|known| known != currency) {
            return None;
        }
        self.currency = Some(currency);
        self.cents = cents(net)?.checked_mul(quantity)?.checked_add(self.cents)?;
        (self.cents <= SAFE).then_some(())
    }
}

/// `sellerCheckoutEstimate`
pub fn estimate(lines: &[Line], review: Option<&Reviewed>, snapshot: &Snapshot) -> Value {
    let complete = review.and_then(|review| total(lines, review, snapshot));
    complete.map_or_else(
        || json!({ "status": "unavailable", "amount": null, "currencyCode": null }),
        |total| {
            json!({
                "status": "complete",
                "amount": format!("{}.{:02}", total.cents / 100, total.cents % 100),
                "currencyCode": total.currency,
            })
        },
    )
}

fn total<'a>(lines: &'a [Line], review: &'a Reviewed, snapshot: &Snapshot) -> Option<Sum<'a>> {
    if !snapshot.is_resolved() || snapshot.included.is_empty() {
        return None;
    }
    let mut sum = Sum::default();
    for id in &snapshot.included {
        let line = &lines.iter().find(|line| line.row["line_id"] == *id)?.row;
        let quantity = line["quantity"].as_i64().filter(|quantity| *quantity > 0)?;
        match snapshot.action(id)? {
            SELECTED => {
                let ready = of_line(&review.offers, id).filter(|item| item["status"] == "ready")?;
                let net = &ready["terms"]["seller_net_unit_amount"];
                sum.sell(net, quantity, &line["offer_price_currency_code"])?;
            }
            MATCHED => {
                let ready =
                    of_line(&review.products, id).filter(|item| item["status"] == "ready")?;
                let offers = ready["offers"]
                    .as_array()
                    .filter(|offers| !offers.is_empty())?;
                let mut left = quantity;
                for item in offers {
                    let offer = &item["offer"];
                    let taken = offer["quantity_requested"].as_i64()?;
                    left = left.checked_sub(taken).filter(|left| *left >= 0)?;
                    let net = &item["terms"]["seller_net_unit_amount"];
                    sum.sell(net, taken, &offer["price_currency_code"])?;
                }
            }
            // A future listing is not a sale: it pays nothing now.
            LISTED => {
                cents(&line["minimum_listing_price_amount"])?;
                let mut stock = review.stock.iter();
                let has_it = stock.any(|item| {
                    let available = item["available_quantity"].as_i64();
                    item["product_id"] == line["product_id"]
                        && available.is_some_and(|available| available >= quantity)
                });
                has_it.then_some(())?;
            }
            _ => return None,
        }
    }
    Some(sum)
}

fn is_told(time: &Value) -> bool {
    time.as_str().is_some_and(is_time)
}

/// The photos of each listing that an Offer is matched to. None for a line that is matched to nothing.
fn matched<'a>(
    review: Option<&'a Reviewed>,
    snapshot: &'a Snapshot,
) -> Vec<Option<[&'a Value; 3]>> {
    let mut found = Vec::new();
    for id in &snapshot.included {
        if snapshot.action(id) != Some(MATCHED) {
            continue;
        }
        let item = review.and_then(|review| of_line(&review.products, id));
        let item = item.filter(|item| item["status"] == "ready");
        let offers = item.and_then(|item| Some((&item["lineId"], item["offers"].as_array()?)));
        match offers.filter(|(_, offers)| !offers.is_empty()) {
            Some((line, offers)) => {
                found.extend(
                    offers
                        .iter()
                        .map(|item| Some([line, &item["offer"], &item["evidence"]])),
                );
            }
            None => found.push(None),
        }
    }
    found
}

/// `sellerCheckoutEvidence`
pub fn evidence(
    reads: &Reads,
    payout: Option<&Value>,
    estimate: &Value,
    lines: &[Line],
    review: Option<&Reviewed>,
    snapshot: &Snapshot,
) -> Result<Value, Failed> {
    let matched = matched(review, snapshot);
    let is_proved = matched.iter().all(|item| {
        item.is_some_and(|[_, offer, evidence]| {
            evidence["listingId"] == offer["listing_id"]
                && evidence["coverage"]["complete"] == true
                && is_told(&evidence["updatedAt"])
        })
    });
    let proofs = matched.iter().map(|item| {
        let proof = item.map(|[line, offer, evidence]| {
            let at = &evidence["updatedAt"];
            json!({
                "lineId": line,
                "offerId": offer["offer_id"],
                "listingId": offer["listing_id"],
                "policyHash": evidence["policyHash"],
                "policyVersion": evidence["policyVersion"],
                "updatedAt": Some(at).filter(|at| is_told(at)),
            })
        });
        js::stringify(&proof.unwrap_or_default())
    });
    // `sort` goes by UTF-16 units, and these differ first in what is ASCII.
    let proofs: BTreeSet<String> = proofs.collect();
    let is_estimated = estimate["status"] == "complete";
    let owner = ["accountId", "anonymousSellListId"].map(|name| reads.owner.get(name));
    let owner = owner.into_iter().flatten().next();
    let paid = payout.unwrap_or(&Value::Null);
    let is_paid = owner.is_some_and(|owner| paid["account_id"] == *owner)
        && paid["status"] == "ready"
        && is_told(&paid["updated_at"]);
    let mut is_fresh = reads.is_bound && is_proved && !lines.is_empty() && is_estimated;
    for line in lines {
        text(&line.row, "updated_at")?;
        let is_proof_told = line.evidence.is_null() || is_told(&line.evidence["updatedAt"]);
        is_fresh = is_fresh && is_told(&line.row["updated_at"]) && is_proof_told;
    }
    let word = |is: bool| if is { "ready" } else { "blocked" };
    let is_ready = |name: &str| reads.is_bound && reads.fulfillment[name]["status"] == "ready";
    let from = |name: &str| {
        reads
            .selected
            .as_ref()
            .map_or_else(|| "".into(), |from| from[name].clone())
    };
    let authority = json!({
        "owner": reads.owner,
        "origin": reads.origin,
        "fulfillment": reads.fulfillment,
        "riskPolicy": reads.risk["policyRevision"],
        // One that was stored has its names in another order.
        "estimate": {
            "status": estimate["status"],
            "amount": estimate["amount"],
            "currencyCode": estimate["currencyCode"],
        },
        "matchedEvidenceRevisions": proofs,
    });
    Ok(json!({
        "shipFrom": {
            "status": word(reads.is_bound && reads.selected.is_some()),
            "addressId": reads.address,
            "country": from("country"),
            "region": from("state"),
            "postalCode": from("postalCode"),
        },
        "payout": {
            "status": word(is_paid && is_estimated),
            "method": "saved-payout",
            "readinessStatus": paid.get("status").cloned().unwrap_or_else(|| "not-started".into()),
            "lastCheckedAt": Some(&paid["updated_at"]).filter(|at| is_told(at)),
        },
        "label": {
            "status": word(is_ready("label")),
            "preference": reads.preference.unwrap_or(PREFERENCES[0]),
        },
        "risk": { "status": reads.risk.get("status").cloned().unwrap_or_else(|| "not-clear".into()) },
        "provider": { "status": word(is_ready("provider")) },
        "freshness": { "status": if is_fresh { "current" } else { "stale" } },
        "authorityRevision": js::stringify(&authority),
    }))
}

#[cfg(test)]
mod tests;
