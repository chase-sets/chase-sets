//! What an operator does about a refund that waits for a person (`AcknowledgeRefundAttention`, `RecordRefundRecheck`,
//! `RequestOutsideRefundSettlement` and `RecordOutsideRefundSettlement` of `decideWalletFunding`). The job decides none
//! of it.
use crate::{
    Funding, Object, Refused,
    asked::{Wrong, rule},
    minor_units, money, object,
    refund::{
        Money, Next, SUBMITTING, TO_COMMIT, TO_RELEASE, UNKNOWN, live, rejected, rejection_code,
    },
    text,
};
use chase_sets_payments_wallet_funding_runner::{
    REFUND_ATTENTION_RECORDED, REFUND_OPERATION_RECORDED,
};
use chase_sets_projection_runner::js;
use chase_sets_settlement_fulfillment_source_runner::wallet::outside::Taken;
use chase_sets_stripe::refunds::{Listed, Lookup};
use serde_json::{Value, json};
use std::collections::HashSet;

#[cfg(test)]
mod tests;

const NOT_FOUND: &str = "refund_not_found";
const NOT_HELD: &str = "refund_outside_settlement_not_held";
const CONFLICT: &str = "refund_terminal_authority_conflict";

/// Who has something done, and why.
#[derive(Clone, Copy, Debug)]
pub struct Said<'a> {
    pub by: &'a str,
    pub reason: &'a str,
}

/// Neither may be empty.
impl Said<'_> {
    fn whole(&self, code: &'static str) -> Result<(&str, &str), Wrong> {
        let (by, reason) = (js::trim(self.by), js::trim(self.reason));
        rule(!by.is_empty() && !reason.is_empty(), code)?;
        Ok((by, reason))
    }
}

/// Stripe's refunds of the payment, which an operator says that Payments did not make.
#[derive(Clone, Copy, Debug)]
pub struct Outside<'a> {
    pub named: &'a [String],
    /// Stripe's whole list, and its id.
    pub listed: &'a [Listed],
    pub evidence: &'a str,
    pub said: Said<'a>,
}

/// What Settlement is asked for them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Asking {
    pub money: Money,
    pub reservation: String,
    /// The request that Stripe refused, and the word for why.
    pub request: String,
    pub code: String,
    pub evidence: String,
    pub refunds: Vec<Taken>,
}

/// The refunds of a settlement as it was recorded.
pub fn taken(settlement: &Object) -> Result<Vec<Taken>, Refused> {
    let refunds = settlement.get("refunds").and_then(Value::as_array);
    let refunds = refunds.ok_or(Refused)?.iter().map(|refund| {
        let refund = refund.as_object().ok_or(Refused)?;
        let reference = text(refund, "processorRefundReference");
        let cents = text(refund, "amount").and_then(minor_units);
        Ok(Taken {
            reference: reference.ok_or(Refused)?.to_owned(),
            cents: cents.ok_or(Refused)?,
        })
    });
    refunds.collect()
}

fn written(refunds: &[Taken]) -> Value {
    let refund = |refund: &Taken| json!({ "processorRefundReference": refund.reference, "amount": money(refund.cents) });
    refunds.iter().map(refund).collect()
}

/// `sameRefundReferences`: in any order.
pub fn is_same<T: PartialEq>(left: &[T], right: &[T]) -> bool {
    left.len() == right.len() && left.iter().all(|one| right.contains(one))
}

/// What is on record of a settlement of refunds that were made outside.
fn recorded(operation: &Object) -> Option<&Object> {
    operation.get("outsideSettlement")?.as_object()
}

pub fn is_settled(settlement: &Object) -> bool {
    text(settlement, "settledAt").is_some()
}

/// `isHeldRefusedCreation`
fn is_held(operation: &Object) -> bool {
    text(operation, "status") == Some(UNKNOWN)
        && rejected(operation)
        && text(operation, "reservationId").is_some()
        && text(operation, "processorRefundReference").is_none()
}

impl Funding {
    fn known(&self, id: &str) -> Result<&Object, Wrong> {
        self.refund(id).ok_or(Wrong::Rule(NOT_FOUND))
    }

    /// The matter on record at `index`.
    pub fn matter(&self, index: usize) -> Option<&Object> {
        self.state.get("refundAttention")?.get(index)?.as_object()
    }

    /// `AcknowledgeRefundAttention`: somebody has taken a matter on. The first who does stays on record.
    pub fn acknowledge(&mut self, index: usize, said: Said<'_>, at: &str) -> Result<(), Wrong> {
        rule(self.quote().is_some(), "funding_not_found")?;
        let entry = self.matter(index).cloned();
        let mut entry = entry.ok_or(Wrong::Rule("refund_attention_not_found"))?;
        let (by, reason) = said.whole("refund_attention_acknowledgement_invalid")?;
        if entry.get("acknowledgement").is_some_and(Value::is_object) {
            return Ok(());
        }
        let acknowledgement = json!({ "by": by, "reason": reason, "at": at });
        entry.insert("acknowledgement".into(), acknowledgement);
        Ok(self.decide(REFUND_ATTENTION_RECORDED, entry)?)
    }

    /// Whether the refund `id` can be looked at again, which only one that Stripe refused to make can. Whether
    /// Stripe's whole list then has to show that it did not make it.
    pub fn recheckable(&self, id: &str) -> Result<bool, Wrong> {
        let is_rejected = rejected(self.known(id)?);
        rule(is_rejected, "refund_recheck_not_applicable")?;
        Ok(self.reference().is_some() && self.next(id)? == Next::Prove)
    }

    /// `proved`, for a list that was read a while ago: where the refund moved on since, how it stands now counts.
    pub fn reproved(&mut self, id: &str, found: &Lookup, at: &str) -> Result<(), Wrong> {
        let has_ended = matches!(
            text(self.known(id)?, "status"),
            Some(TO_RELEASE | "released")
        );
        let is_late = !has_ended && self.next(id)? != Next::Prove;
        if is_late && matches!(found, Lookup::Absent { .. }) {
            return Ok(());
        }
        Ok(self.proved(id, found, at)?)
    }

    /// `RecordRefundRecheck`
    pub fn rechecked(&mut self, id: &str, said: Said<'_>, at: &str) -> Result<(), Wrong> {
        let mut after = self.known(id)?.clone();
        let (by, reason) = said.whole("refund_recheck_reason_required")?;
        rule(rejected(&after), "refund_recheck_not_applicable")?;
        let recheck = json!({ "by": by, "reason": reason, "at": at });
        after.insert("recheck".into(), recheck);
        Ok(self.decide(REFUND_OPERATION_RECORDED, after)?)
    }

    /// The settlement on record of the refund `id`.
    pub fn outside(&self, id: &str) -> Result<Option<&Object>, Wrong> {
        Ok(recorded(self.known(id)?))
    }

    /// Refuses a refund that is not on hold because Stripe refused to make it.
    pub fn holds(&self, id: &str) -> Result<(), Wrong> {
        let is_held = is_held(self.known(id)?);
        rule(is_held, NOT_HELD)
    }

    /// `ownListedRefundsExplained`: whether every live refund on the list that has an id of this funding is on record
    /// as paid or on its way, for as much.
    fn explains(&self, listed: &[Listed]) -> Result<bool, Refused> {
        let mut seen = HashSet::new();
        for refund in listed.iter().filter(|refund| live(refund)) {
            let Some(id) = self.own(refund) else {
                continue;
            };
            let operation = self.refund(id).ok_or(Refused)?;
            let status = text(operation, "status").ok_or(Refused)?;
            let is_going = matches!(
                status,
                SUBMITTING | "pending" | UNKNOWN | TO_COMMIT | "committed"
            );
            let reference = text(operation, "processorRefundReference");
            let amount = refund.amount.map(money);
            let is_explained = seen.insert(id)
                && is_going
                && !rejected(operation)
                && reference.is_none_or(|known| known == refund.reference)
                && amount.as_deref() == text(operation, "amount")
                && refund.currency.as_deref() == text(operation, "currencyCode");
            if !is_explained {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// `RequestOutsideRefundSettlement`: the refunds that are named have to be the whole difference between Stripe's
    /// list and what is on record, and each has to be paid.
    pub fn request_outside(
        &mut self,
        id: &str,
        asked: &Outside<'_>,
        at: &str,
    ) -> Result<(), Wrong> {
        let mut after = self.known(id)?.clone();
        let (by, reason) = asked
            .said
            .whole("refund_outside_settlement_reason_required")?;
        let named: HashSet<&str> = asked.named.iter().map(String::as_str).collect();
        let is_named = !named.is_empty() && named.len() == asked.named.len();
        rule(is_named, "refund_outside_settlement_refunds_required")?;
        rule(is_held(&after), NOT_HELD)?;
        let is_list = !js::trim(asked.evidence).is_empty();
        rule(is_list, "refund_absence_evidence_required")?;
        let is_explained = self.explains(asked.listed)?
            && self
                .contradicting(asked.evidence, asked.listed, at)?
                .is_empty();
        rule(is_explained, "refund_outside_settlement_list_unexplained")?;
        let foreign = self.foreign(asked.listed);
        let of = |refund: &Value| {
            refund["processorRefundReference"]
                .as_str()
                .map(str::to_owned)
        };
        let is_whole = foreign.len() == named.len()
            && foreign
                .iter()
                .all(|refund| of(refund).is_some_and(|it| named.contains(it.as_str())));
        rule(is_whole, "refund_outside_settlement_list_differs")?;
        let refunds = foreign.iter().map(|refund| {
            let is_paid = refund["status"] == "succeeded"
                && Some(&refund["currencyCode"]) == after.get("currencyCode");
            let cents = refund["amount"].as_str().and_then(minor_units);
            let cents = cents.filter(|cents| is_paid && *cents > 0);
            of(refund)
                .zip(cents)
                .map(|(reference, cents)| Taken { reference, cents })
                .ok_or(Wrong::Rule("refund_outside_settlement_refund_not_paid"))
        });
        let refunds: Vec<Taken> = refunds.collect::<Result<_, Wrong>>()?;
        let settlement = json!({
            "refunds": written(&refunds),
            "by": by,
            "reason": reason,
            "evidenceId": asked.evidence,
            "requestedAt": at,
            "settledAt": null,
        });
        after.insert("outsideSettlement".into(), settlement);
        Ok(self.decide(REFUND_OPERATION_RECORDED, after)?)
    }

    /// What Settlement is asked for `request` (`askOutsideSettlement`).
    pub fn asking(&self, id: &str, request: &Object) -> Result<Asking, Wrong> {
        let operation = self.known(id)?;
        let rejection = operation.get("rejection").and_then(Value::as_object);
        let named = rejection.and_then(|it| Some((it, text(it, "providerRequestId")?)));
        let held = text(operation, "reservationId").zip(named);
        let (reservation, (rejection, name)) = held.ok_or(Wrong::Rule(NOT_HELD))?;
        Ok(Asking {
            money: self.money(id)?,
            reservation: reservation.to_owned(),
            request: name.to_owned(),
            code: rejection_code(rejection).to_owned(),
            evidence: text(request, "evidenceId").ok_or(Refused)?.to_owned(),
            refunds: taken(request)?,
        })
    }

    /// `dropOutsideSettlement`: Settlement refused `request` and changed nothing. One that was recorded since stays.
    pub fn drop_outside(&mut self, id: &str, request: &Object) -> Result<(), Wrong> {
        let mut after = self.known(id)?.clone();
        let Some(known) = recorded(&after).filter(|known| !is_settled(known)) else {
            return Ok(());
        };
        let same = |field| known.get(field) == request.get(field);
        let is_it = ["requestedAt", "by", "evidenceId"].into_iter().all(same)
            && is_same(&taken(known)?, &taken(request)?);
        if !is_it {
            return Ok(());
        }
        after.insert("outsideSettlement".into(), Value::Null);
        Ok(self.decide(REFUND_OPERATION_RECORDED, after)?)
    }

    /// `completeOutsideSettlement`: Settlement took `refunds` off the balance, which are those of another request where
    /// two overlapped.
    pub fn complete_outside(
        &mut self,
        id: &str,
        request: &Object,
        refunds: &[Taken],
        at: &str,
    ) -> Result<(), Wrong> {
        let mut after = self.known(id)?.clone();
        if recorded(&after).is_some_and(is_settled) {
            return Ok(());
        }
        rule(rejected(&after) && !refunds.is_empty(), CONFLICT)?;
        let was = text(&after, "status");
        let is_open = matches!(was, Some(UNKNOWN | TO_RELEASE | "released"));
        rule(is_open, CONFLICT)?;
        // Who asked, and why, are those of the request that named them, when it is at hand.
        let mut asked = request.clone();
        if !is_same(&taken(request)?, refunds)
            && let Some(known) = recorded(&after)
            && is_same(&taken(known)?, refunds)
        {
            asked = known.clone();
        }
        if text(&after, "absenceEvidenceId").is_none() {
            let evidence = asked.get("evidenceId").cloned();
            after.insert("absenceEvidenceId".into(), evidence.into());
        }
        asked.extend(object(
            json!({ "refunds": written(refunds), "settledAt": at }),
        ));
        after.extend(object(json!({
            "status": "released",
            "otherRefunds": null,
            "exception": null,
            "updatedAt": at,
            "outsideSettlement": asked,
        })));
        Ok(self.decide(REFUND_OPERATION_RECORDED, after)?)
    }
}
