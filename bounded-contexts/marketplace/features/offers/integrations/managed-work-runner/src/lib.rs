//! Marketplace's managed offer work as two leased scheduled jobs: one carries out
//! the next piece of work, bringing up to a hundred managed offers on one Product to
//! their policy's price, the other asks for work on every managed offer in turn.
//! See the README for what differs from the incumbent.
use chase_sets_projection_runner::time::{self, Parsed};
use offer::Offer;
use policy::Policy;
use serde_json::{Map, Value, json};
use target::Price;

pub mod offer;
pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod target;
#[cfg(test)]
mod tests;

pub const CLAIMED: &str = "marketplace.offer.work-claimed";
pub const PROGRESSED: &str = "marketplace.offer.work-progressed";

/// The most offers one piece of work takes at a time, and one recovery page holds.
pub const PAGE: usize = 100;
/// How long a claim keeps the work from another pass.
pub const CLAIM_MS: i64 = 60_000;

/// Stored history the incumbent throws on, which ends its run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused;

/// A piece of work as the last fact on its stream leaves it.
#[derive(Debug, Clone, PartialEq)]
pub struct Work {
    /// That fact's payload, which every later one repeats and changes.
    state: Map<String, Value>,
    pub catalog_item: String,
    pub product: String,
    /// The last offer already taken, or nothing.
    pub after: String,
    pub completed: bool,
    available: Option<i64>,
}

impl Work {
    pub fn read(payload: Value) -> Result<Self, Refused> {
        let Value::Object(state) = payload else {
            return Err(Refused);
        };
        let text = |key: &str| {
            let text = state.get(key).and_then(Value::as_str);
            text.map(str::to_owned).ok_or(Refused)
        };
        let available = match time::parse(&text("availableAt")?) {
            Parsed::Ms(ms) => Some(ms),
            Parsed::NaN => None,
            Parsed::Unknown => return Err(Refused),
        };
        Ok(Self {
            catalog_item: text("catalogItemId")?,
            product: text("productId")?,
            after: text("afterOfferId")?,
            completed: text("status")? == "completed",
            available,
            state,
        })
    }

    pub fn due(&self, now: i64) -> bool {
        !self.completed && self.available.is_none_or(|at| at <= now)
    }

    /// `marketplace.offer.work-claimed`, until a time.
    pub fn claimed(&self, until: &str) -> Value {
        self.with(json!({ "status": "claimed", "availableAt": until, "page": null }))
    }

    /// `marketplace.offer.work-progressed`: the claim took these offers, and the
    /// work goes on after the last of them unless it is complete.
    pub fn progressed(&self, claim: i64, offers: &[String], complete: bool, now: &str) -> Value {
        self.with(json!({
            "page": { "claimVersion": claim, "afterOfferId": self.after, "offerIds": offers },
            "afterOfferId": offers.last().unwrap_or(&self.after),
            "status": if complete { "completed" } else { "pending" },
            "availableAt": now,
        }))
    }

    fn with(&self, changes: Value) -> Value {
        let mut state = self.state.clone();
        if let Value::Object(changes) = changes {
            state.extend(changes);
        }
        Value::Object(state)
    }
}

/// What one offer's turn writes to its stream: nothing when it is at its price
/// already or still held for the same reason under the same consent.
///
/// `selection` is the offer's own in the policy, which `Policy::admits` returned.
pub fn decide(
    offer: &Offer,
    policy: &Policy,
    selection: &Value,
    operation: &str,
    price: Option<&Price>,
    now: &str,
) -> Result<Vec<(&'static str, Value)>, Refused> {
    let target = target::evaluate(offer, policy, selection, price, now)?;
    let (status, reason) = match &target.amount {
        Ok(amount) if *amount == offer.price => return Ok(Vec::new()),
        Ok(_) => ("applied", "market-price-target"),
        Err(reason) if policy.still_holds(offer, reason) => return Ok(Vec::new()),
        Err(reason) => ("held", *reason),
    };
    let mut events = Vec::with_capacity(2);
    if let Ok(amount) = &target.amount {
        events.push((
            offer::PRICE_UPDATED,
            json!({
                "offerId": offer.id,
                "buyerAccountId": offer.buyer,
                "priceAmount": amount,
                "priceCurrencyCode": policy.currency(),
            }),
        ));
    }
    events.push((
        offer::EVALUATED,
        json!({
            "offerId": offer.id,
            "policyId": offer.policy,
            "policyVersion": policy.version,
            "operationId": operation,
            "status": status,
            "reason": reason,
            "evidence": target.evidence,
        }),
    ));
    Ok(events)
}
