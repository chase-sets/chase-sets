//! Whether a Sell List can be sold as its seller decided, and a hash of all that a confirmation can be held to:
//! `readiness.ts` of the Sell List.

use crate::{
    Row,
    list_screen::SELECTED,
    readiness::{collated, either, hashed, word},
    session_state::says,
    text, whole,
};
use chase_sets_api_mounts::{Failed, coerce};
use serde_json::{Value, json};
use std::collections::HashSet;

const HASH: &str = "slr_";
const READY: &str = "ready";
const BLOCKED: &str = "blocked";
const CHECKOUT: &str = "checkout";
const OUTCOMES: [&str; 2] = ["removed", "keep-in-list"];
pub const MATCHED: &str = "smart-match";
pub const LISTED: &str = "fallback-listing";
const ACTIONS: [&str; 3] = [SELECTED, MATCHED, LISTED];

/// A line, and whether the photos of the listing it is sold from are complete. Null where nobody can say, and
/// for a product.
#[derive(Clone, Debug)]
pub struct Line {
    pub row: Row,
    pub evidence: Value,
}

/// `parseSellListReadinessDecisionInput`: what is not a decision is left aside.
pub fn decisions(body: Option<&Value>) -> Value {
    let body = body.and_then(Value::as_object);
    let listed = |name: &str, other: &str, key: &str, words: &[&str]| -> Value {
        let entries = body.and_then(|body| either(body, name, other));
        let entries = entries.and_then(Value::as_array).into_iter().flatten();
        let entries = entries.filter_map(|entry| {
            let entry = entry.as_object()?;
            let said = word(entry.get(key)).filter(|said| words.contains(said))?;
            let line = word(either(entry, "lineId", "line_id"))?;
            Some(json!({ "lineId": line, key: said }))
        });
        entries.collect()
    };
    json!({
        "lineOutcomes": listed("lineOutcomes", "line_outcomes", "outcome", &OUTCOMES),
        "lineActions": listed("lineActions", "line_actions", "action", &ACTIONS),
    })
}

/// The last word on a line counts.
fn decided(
    decisions: &Value,
    [list, key]: [&str; 2],
    words: &[&'static str],
    line: &str,
) -> Option<&'static str> {
    let entries = decisions[list].as_array()?.iter().rev();
    let mut said = entries.filter_map(|entry| {
        let word = words.iter().find(|word| entry[key] == **word)?;
        (entry["lineId"] == line).then_some(*word)
    });
    said.next()
}

/// What becomes of a line, by its id.
#[derive(Clone, Debug, PartialEq)]
struct Outcome<'a> {
    line: &'a str,
    outcome: &'static str,
    reason: &'static str,
    action: Option<&'static str>,
}

impl Outcome<'_> {
    fn told(&self) -> Value {
        json!({
            "lineId": self.line,
            "outcome": self.outcome,
            "reason": self.reason,
            "action": self.action,
        })
    }
}

/// `SellListReadinessSnapshot`
#[derive(Clone, Debug)]
pub struct Snapshot {
    pub told: Value,
    pub included: Vec<String>,
}

impl Snapshot {
    pub fn revision(&self) -> &Value {
        &self.told["sourceRevision"]
    }

    pub fn id(&self) -> &Value {
        &self.told["snapshotId"]
    }

    pub fn is_resolved(&self) -> bool {
        self.told["unresolvedLineIds"]
            .as_array()
            .is_some_and(Vec::is_empty)
    }

    /// How a line is to be sold.
    pub fn action(&self, line: &str) -> Option<&str> {
        let mut outcomes = self.told["lineOutcomes"].as_array()?.iter();
        outcomes.find(|outcome| outcome["lineId"] == line)?["action"].as_str()
    }
}

/// `moneyValue`: whether it is more than nothing.
fn is_priced(line: &Row, column: &str) -> bool {
    let price = line.get(column).and_then(Value::as_str);
    let price = price.map(coerce::number_of);
    price.is_some_and(|price| price.is_finite() && price > 0.0)
}

/// `defaultLineAction`
fn usual(line: &Row, is_offer: bool) -> Option<&'static str> {
    if is_offer {
        let is_named = says(line.get("offer_id")) && says(line.get("listing_id"));
        return (is_named && is_priced(line, "offer_price_amount")).then_some(SELECTED);
    }
    let is_listed = line["fallback_mode"] == "create-listing";
    (is_listed && is_priced(line, "minimum_listing_price_amount")).then_some(LISTED)
}

fn outcome<'a>(line: &'a Line, decisions: &Value) -> Result<Outcome<'a>, Failed> {
    let id = text(&line.row, "line_id")?;
    let is_offer = line.row["line_type"] == SELECTED;
    let action = decided(decisions, ["lineActions", "action"], &ACTIONS, id);
    let action = action.or_else(|| usual(&line.row, is_offer));
    let is_proved = !is_offer || line.evidence["ready"] == true;
    let reason = match action {
        Some(SELECTED) if !is_proved => "missing-listing-evidence",
        Some(_) => READY,
        None if is_offer => "missing-selected-offer",
        None if line.row["fallback_mode"] == "create-listing"
            && !is_priced(&line.row, "minimum_listing_price_amount") =>
        {
            "missing-listing-price"
        }
        None => "missing-sale-action",
    };
    let left = decided(decisions, ["lineOutcomes", "outcome"], &OUTCOMES, id);
    Ok(Outcome {
        line: id,
        outcome: left.unwrap_or(CHECKOUT),
        reason,
        action,
    })
}

/// `sourceRevisionFor`
fn revision(lines: &[&Line]) -> String {
    let facts = lines.iter().map(|Line { row, evidence }| {
        let of = |name: &str| row.get(name).cloned().unwrap_or_default();
        let proof = evidence.as_object().map(|evidence| {
            let of = |name: &str| evidence.get(name).cloned().unwrap_or_default();
            json!({
                "listingId": of("listingId"),
                "ready": of("ready"),
                "policyHash": of("policyHash"),
                "policyVersion": of("policyVersion"),
                "unmetCodes": of("unmetCodes"),
                "updatedAt": of("updatedAt"),
            })
        });
        json!({
            "lineId": of("line_id"),
            "lineType": of("line_type"),
            "offerId": of("offer_id"),
            "listingId": of("listing_id"),
            "offerPriceAmount": of("offer_price_amount"),
            "productId": of("product_id"),
            "quantity": of("quantity"),
            "fallbackMode": of("fallback_mode"),
            "minimumListingPriceAmount": of("minimum_listing_price_amount"),
            "updatedAt": of("updated_at"),
            "listingEvidence": proof,
        })
    });
    hashed(HASH, &facts.collect())
}

/// `aggregateListingEvidenceReadiness`: why the photos of what goes to checkout stand in its way, if they do.
fn unproved(lines: &[&Line], outcomes: &[Outcome<'_>]) -> Option<&'static str> {
    let bought = lines.iter().zip(outcomes);
    let bought = bought
        .filter(|(line, outcome)| line.row["line_type"] == SELECTED && outcome.outcome == CHECKOUT);
    let bought: Vec<&Value> = bought.map(|(line, _)| &line.evidence).collect();
    if bought.iter().any(|evidence| evidence.is_null()) {
        return Some("listing-evidence-unavailable");
    }
    let is_missing = bought.iter().any(|evidence| evidence["ready"] != true);
    is_missing.then_some("listing-evidence-incomplete")
}

/// `createSellerReadiness`. Without evidence of the seller all of it is missing.
fn seller(evidence: Option<&Value>, unproved: Option<&'static str>) -> Value {
    let is = |of: &str, name: &str, word: &str| {
        evidence.is_some_and(|evidence| evidence[of][name] == word)
    };
    let is_ready = |of: &str| is(of, "status", READY);
    let has = |name: &str| evidence.is_some_and(|evidence| says(evidence["shipFrom"].get(name)));
    let payout = is_ready("payout")
        && is("payout", "method", "saved-payout")
        && is("payout", "readinessStatus", READY);
    let label = is_ready("label")
        && (is("label", "preference", "prepaid-label")
            || is("label", "preference", "seller-label-later"));
    let from = is_ready("shipFrom") && has("country") && has("region") && has("postalCode");
    let dimensions = [
        ("ship-from", from, "ship-from-not-ready"),
        ("payout", payout, "payout-not-ready"),
        ("label", label, "label-not-ready"),
        (
            "listing-evidence",
            unproved.is_none(),
            unproved.unwrap_or(READY),
        ),
        ("risk", is("risk", "status", "clear"), "risk-not-clear"),
        ("provider", is_ready("provider"), "provider-not-ready"),
        (
            "freshness",
            is("freshness", "status", "current"),
            "seller-evidence-stale",
        ),
    ];
    let word = |is_ready: bool| if is_ready { READY } else { BLOCKED };
    let outcomes = dimensions.iter().map(|(dimension, is_ready, reason)| {
        let is_unknown = evidence.is_none() && *dimension != "listing-evidence";
        let reason = if is_unknown {
            "missing-seller-evidence"
        } else {
            reason
        };
        json!({
            "dimension": dimension,
            "status": word(*is_ready),
            "reason": if *is_ready { READY } else { reason },
        })
    });
    let outcomes: Value = outcomes.collect();
    let of = |name: &str| {
        let mut known = dimensions.iter();
        word(known.any(|(dimension, is_ready, _)| *dimension == name && *is_ready))
    };
    json!({
        "status": word(dimensions.iter().all(|(_, is_ready, _)| *is_ready)),
        "evidenceRevision": evidence.map(evidence_revision),
        "payout": of("payout"),
        "shipFrom": of("ship-from"),
        "label": of("label"),
        "listingEvidence": of("listing-evidence"),
        "risk": of("risk"),
        "provider": of("provider"),
        "freshness": of("freshness"),
        "outcomes": outcomes,
    })
}

/// `sellerEvidenceRevisionFor`
fn evidence_revision(evidence: &Value) -> String {
    let mut facts = Row::new();
    for name in [
        "shipFrom",
        "payout",
        "label",
        "risk",
        "provider",
        "freshness",
    ] {
        facts.insert(name.into(), evidence[name].clone());
    }
    if says(evidence.get("authorityRevision")) {
        facts.insert(
            "authorityRevision".into(),
            evidence["authorityRevision"].clone(),
        );
    }
    hashed(HASH, &facts.into())
}

/// `createSellListReadinessSnapshot`
pub fn snapshot(
    lines: &[Line],
    decisions: &Value,
    evidence: Option<&Value>,
) -> Result<Snapshot, Failed> {
    let mut sorted: Vec<&Line> = lines.iter().collect();
    let id = |line: &Line| line.row["line_id"].as_str().unwrap_or_default().to_owned();
    sorted.sort_by(|left, right| collated(&id(left), &id(right)));
    let outcomes = sorted.iter().map(|line| outcome(line, decisions));
    let outcomes: Vec<Outcome<'_>> = outcomes.collect::<Result<_, _>>()?;
    let bought = |is_ready: bool| {
        let bought = outcomes
            .iter()
            .filter(|outcome| outcome.outcome == CHECKOUT);
        let bought = bought.filter(|outcome| (outcome.reason == READY) == is_ready);
        let mut ids: Vec<String> = bought.map(|outcome| outcome.line.to_owned()).collect();
        ids.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
        ids
    };
    let (included, unresolved) = (bought(true), bought(false));
    let status = match (included.is_empty(), unresolved.is_empty()) {
        (true, _) => BLOCKED,
        (false, true) => READY,
        (false, false) => "needs-resolution",
    };
    let seller = seller(evidence, unproved(&sorted, &outcomes));
    let told: Value = outcomes.iter().map(Outcome::told).collect();
    let revision = revision(&sorted);
    let id = hashed(
        HASH,
        &json!({
            "sourceRevision": revision,
            "includedLineIds": included,
            "lineOutcomes": told,
            "sellerEvidenceRevision": seller["evidenceRevision"],
        }),
    );
    let mut count = 0;
    for line in &sorted {
        count += whole(&line.row, "quantity")?;
    }
    let is_ready = seller["status"] == READY;
    let fact = match status {
        READY if is_ready => "Ready for seller checkout.",
        BLOCKED => "No Sell List items are ready for seller checkout.",
        _ if !is_ready => "Seller evidence must be ready before seller checkout can confirm.",
        _ => "Some Sell List items need attention before seller checkout.",
    };
    let told = json!({
        "schemaVersion": "checkout.sell-list-readiness.v1",
        "source": "sell-list",
        "sourceRevision": revision,
        "snapshotId": id,
        "status": status,
        "lineCount": count,
        "includedLineIds": included,
        "unresolvedLineIds": unresolved,
        "lineOutcomes": told,
        "sellerReadiness": seller,
        "customerSafeFacts": [fact],
    });
    Ok(Snapshot { told, included })
}

/// The ids of what goes to checkout, to look one up in.
pub fn included(snapshot: &Value) -> HashSet<&str> {
    let ids = snapshot["includedLineIds"].as_array().into_iter().flatten();
    ids.filter_map(Value::as_str).collect()
}

#[cfg(test)]
mod tests;
