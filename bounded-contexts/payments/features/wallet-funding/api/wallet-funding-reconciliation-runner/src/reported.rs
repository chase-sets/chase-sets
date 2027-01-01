//! What Stripe reports of a funding by itself (`processWebhook` of `wallet-funding/api/runtime.ts`), with `RecordCreated`,
//! `ObserveFunding`, `RecordDispute`, `RecordFraudWarning` and `ObserveRefund` of `decideWalletFunding`. Each is recorded
//! once, however often it is reported.
use crate::{
    Funding, Refused, Seen,
    asked::{Wrong, rule},
    money, object,
    refund::{UNKNOWN, conflict},
};
use chase_sets_payments_wallet_funding_runner::{DISPUTE_RECORDED, FRAUD_WARNING_RECORDED};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

const UNKNOWN_REFUND: &str = "unknown-refund-identity";
/// The end of a dispute is on record and Stripe says another.
pub const OUTCOME_CONFLICT: &str = "funding_dispute_outcome_conflict";

/// A dispute as Stripe reports it.
#[derive(Debug, Clone, Copy)]
pub struct Dispute<'a> {
    pub id: Option<&'a str>,
    /// `won` and `lost` end it. Everything else leaves it open. None if nobody can tell.
    pub lifecycle: Option<&'a str>,
    /// In minor units, like the fee.
    pub amount: Option<i64>,
    pub fee: Option<i64>,
}

/// A refund as Stripe reports it.
#[derive(Debug, Clone, Copy)]
pub struct Refund<'a> {
    /// The refund it was made for, which Stripe keeps with it.
    pub id: Option<&'a str>,
    pub reference: Option<&'a str>,
    /// In minor units.
    pub amount: Option<i64>,
    pub is_usd: bool,
    /// Stripe's own word for how it stands.
    pub status: &'a str,
    /// The report.
    pub evidence: &'a str,
    pub failure_reason: Option<&'a str>,
    pub failure_transaction: Option<&'a str>,
}

impl Funding {
    /// That a report of the payment `reference` is of this funding. The answer that told its name may have been lost, and
    /// then the report tells it as well. Of a debit that had been given up by then the amount counts again.
    pub fn named(&mut self, reference: &str) -> Result<(), Wrong> {
        rule(self.quote().is_some(), "funding_webhook_target_not_ready")?;
        let Some(own) = self.reference() else {
            let is_name = !js::trim(reference).is_empty();
            rule(is_name, "funding_provider_reference_required")?;
            self.created(reference)?;
            self.restored = self.is_bank() && self.status() == Some("failed");
            return Ok(());
        };
        rule(own == reference, "funding_provider_reference_conflict")
    }

    /// `ObserveFunding`: a capture is recorded whatever was seen before it, and nothing after it. A debit that failed
    /// can still be cancelled. `failure` is Stripe's word for why it failed.
    pub fn saw(&mut self, seen: Seen, failure: Option<&str>, at: &str) -> Result<(), Refused> {
        let is_cancelled = matches!(seen, Seen::Cancelled | Seen::Expired);
        let is_open = match self.status() {
            Some("failed") => is_cancelled && self.is_bank(),
            status => status != Some("cancelled"),
        };
        if !self.captured() && (is_open || seen == Seen::Captured) {
            self.went(seen, failure, at)?;
        }
        self.freed = !self.captured() && is_cancelled;
        Ok(())
    }

    /// `disputeCommand` and `RecordDispute`. An end stands.
    pub fn disputed(&mut self, told: &Dispute<'_>, at: &str) -> Result<(), Wrong> {
        let (Some(id), Some(amount), Some(fee), Some(lifecycle)) =
            (told.id, told.amount, told.fee, told.lifecycle)
        else {
            return Err(Wrong::Rule("funding_dispute_evidence_incomplete"));
        };
        let lifecycle = match lifecycle {
            ended @ ("won" | "lost") => ended,
            _ => "opened",
        };
        let prior = self.state().get("disputes").and_then(|all| all.get(id));
        let prior = prior.and_then(Value::as_str);
        let has_ended = prior.is_some_and(|prior| prior != "opened");
        if prior == Some(lifecycle) || has_ended && lifecycle == "opened" {
            return Ok(());
        }
        rule(!has_ended, OUTCOME_CONFLICT)?;
        let mut fact = self.fact(at)?;
        fact.extend(object(json!({
            "disputeId": id,
            "lifecycle": lifecycle,
            "disputeAmount": money(amount),
            "disputeFeeAmount": money(fee),
        })));
        Ok(self.decide(DISPUTE_RECORDED, fact)?)
    }

    /// `RecordFraudWarning`.
    pub fn warned(&mut self, warning: &str, at: &str) -> Result<(), Refused> {
        let known = self.state().get("fraudWarningIds");
        let mut known = known.and_then(Value::as_array).into_iter().flatten();
        if known.any(|known| known == warning) {
            return Ok(());
        }
        let mut fact = self.fact(at)?;
        fact.insert("warningId".into(), warning.into());
        self.decide(FRAUD_WARNING_RECORDED, fact)
    }

    /// `ObserveRefund`, or `RecordRefundAttention` for one that does not say which refund of ours it is. Whether Settlement
    /// can now do what it owes that refund.
    pub fn refund_reported(&mut self, told: &Refund<'_>, at: &str) -> Result<bool, Refused> {
        let status = match told.status {
            seen @ ("succeeded" | "failed" | "pending") => seen,
            "canceled" | "cancelled" => "cancelled",
            _ => UNKNOWN,
        };
        let mut observation = object(json!({
            "refundId": told.id,
            "processorRefundReference": told.reference,
            "amount": told.amount.map(money),
            "currencyCode": told.is_usd.then_some("usd"),
            "status": status,
            "evidenceId": told.evidence,
            "at": at,
        }));
        let is_whole = told.reference.is_some() && told.amount.is_some() && told.is_usd;
        let id = told.id.filter(|_| is_whole);
        if id.is_some() && matches!(status, "failed" | "cancelled") {
            observation.insert("failureReason".into(), told.failure_reason.into());
            let transaction = told.failure_transaction.into();
            observation.insert("failureBalanceTransactionReference".into(), transaction);
        }
        let Some(id) = id.filter(|id| self.refund(id).is_some()) else {
            let unknown = json!({ "reason": UNKNOWN_REFUND, "observation": observation });
            self.attend(object(unknown))?;
            return Ok(false);
        };
        self.observe_refund(observation.clone())?;
        Ok(conflict(&self.operation(id)?, &observation)?.is_none())
    }
}
