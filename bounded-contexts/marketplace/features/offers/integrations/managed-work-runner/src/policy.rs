//! A buyer's offer policy, folded from its stream as the incumbent's recovery
//! loader does, and what it admits (`assertBuyerOfferPolicyAdmission`).
use crate::{
    Refused,
    offer::Offer,
    target::{cents, fresh_until},
};
use chase_sets_marketplace_offer_policy_runner::{
    AUTHORIZED, CREATED, PAUSED, STOPPED,
    schema::{Decoded, decode},
};
use chase_sets_projection_runner::Fact;
use serde_json::Value;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Policy {
    id: String,
    buyer: String,
    active: bool,
    pub revision: i64,
    /// The terms the buyer last consented to.
    pub terms: Option<Value>,
    /// Each consent: the version of its fact and the revision it granted.
    consents: Vec<(i64, i64)>,
    /// What each offer came to when the buyer last consented, where that fact
    /// has it.
    outcomes: Option<Value>,
    pub version: i64,
}

impl Policy {
    pub fn fold(history: &[Fact]) -> Result<Self, Refused> {
        let mut policy = Self::default();
        for fact in history {
            let data = fact.payload.as_object().ok_or(Refused)?;
            let Decoded {
                policy_id,
                buyer_account_id,
                revision,
                preview,
            } = decode(&fact.kind, data).ok_or(Refused)?;
            match fact.kind.as_str() {
                CREATED => {
                    policy = Self {
                        id: policy_id.to_owned(),
                        buyer: buyer_account_id.to_owned(),
                        consents: policy.consents,
                        outcomes: policy.outcomes,
                        ..Self::default()
                    }
                }
                AUTHORIZED => {
                    policy.active = true;
                    policy.revision = revision.ok_or(Refused)?;
                    let preview = preview.ok_or(Refused)?;
                    policy.terms = Some(preview.terms);
                    policy.outcomes = preview.outcomes;
                    policy.consents.push((fact.version, policy.revision));
                }
                PAUSED | STOPPED => policy.active = false,
                // A preview or a retired consumption grants nothing.
                _ => {}
            }
            policy.version = fact.version;
        }
        Ok(policy)
    }

    /// The currency of the terms, which never changes once authorized.
    pub fn currency(&self) -> Option<&str> {
        self.terms.as_ref()?.get("currency")?.as_str()
    }

    /// The offer's selection in the policy, or None where the policy does not
    /// admit it. An amount beyond the money range throws instead.
    pub fn admits(&self, offer: &Offer) -> Result<Option<&Value>, Refused> {
        let Some(terms) = self.terms.as_ref().filter(|_| self.active) else {
            return Ok(None);
        };
        let selection = terms["offers"].as_array().and_then(|offers| {
            offers
                .iter()
                .find(|selected| selected["offerId"] == *offer.id)
        });
        let Some(selection) = selection else {
            return Ok(None);
        };
        let matches = offer.policy.as_deref() == Some(&self.id)
            && offer.buyer == self.buyer
            && offer.open
            && offer.currency.as_deref() == self.currency()
            && selection["catalogItemId"] == *offer.catalog_item
            && selection["productId"] == *offer.product
            && selection["quantity"] == offer.quantity
            && selection["selectedOptions"] == offer.options;
        if !matches {
            return Ok(None);
        }
        let price = cents(&offer.price).ok_or(Refused)?;
        Ok((price <= maximum(selection)?).then_some(selection))
    }

    /// Whether the offer's last fact already holds it for this reason, under the
    /// consent that is in force.
    pub fn still_holds(&self, offer: &Offer, reason: &str) -> bool {
        let Some(hold) = &offer.hold else {
            return false;
        };
        let consent = self
            .consents
            .iter()
            .rfind(|(version, _)| *version <= hold.policy_version);
        hold.policy == self.id
            && hold.reason == reason
            && hold.policy_version <= self.version
            && consent.is_some_and(|(_, revision)| *revision == self.revision)
    }

    /// `isConfirmed`: whether sellers are already shown the offer at this policy's
    /// price. Its last fact has to be an evaluation that found the price, or, before
    /// the first under this consent, its price has to be the one the buyer agreed to.
    pub fn confirms(&self, offer: &Offer, now: i64) -> bool {
        let current = |fresh: Option<i64>| fresh.is_some_and(|until| until > now);
        let revision = Some(self.revision as f64);
        if let Some(last) = &offer.evaluation
            && last.revision == revision
        {
            return last.version == offer.version && last.priced && current(last.fresh);
        }
        let outcomes = self.outcomes.as_ref().and_then(Value::as_array);
        let agreed = outcomes
            .and_then(|all| all.iter().find(|outcome| outcome["offerId"] == *offer.id))
            .map(|outcome| &outcome["result"]);
        agreed.is_some_and(|result| {
            result["status"] == "target"
                && result["unitItemAmount"] == *offer.price
                && current(fresh_until(&result["evidence"]))
        })
    }
}

/// The most the buyer lets one unit of the selected offer cost, in cents.
pub fn maximum(selection: &Value) -> Result<i64, Refused> {
    let amount = selection["maximumUnitItemAmount"].as_str();
    amount.and_then(cents).ok_or(Refused)
}
