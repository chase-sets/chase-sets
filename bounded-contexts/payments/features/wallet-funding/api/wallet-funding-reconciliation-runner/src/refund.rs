//! One refund of a wallet funding (`domain/refund-operation.ts` and the refund commands
//! of `decideWalletFunding`): what it needs next, and what each answer makes of it.
use crate::{Funding, Object, Refused, minor_units, money, object, text};
use chase_sets_payments_wallet_funding_runner::{
    REFUND_ATTENTION_RECORDED, REFUND_FAILED, REFUND_OPERATION_RECORDED, REFUNDED,
};
use chase_sets_stripe::refunds::{Listed, Lookup, Made, NotMade, Refund, Rejection, Status};
use serde_json::{Value, json};
use std::collections::HashSet;

/// `WalletFundingRefundOperation["exception"]`.
pub(crate) const EXCEPTIONS: [&str; 8] = [
    UNKNOWN_AT_PROVIDER,
    PENDING,
    NO_AUTHORITY,
    REFUSED_BY_AUTHORITY,
    MALFORMED_GRANT,
    PROOF_PENDING,
    UNPROVEN,
    OTHER_REFUND,
];
pub const UNKNOWN_AT_PROVIDER: &str = "provider-outcome-unknown";
const PENDING: &str = "refund-pending";
/// Settlement could not be asked, or did not do what it was asked.
pub const NO_AUTHORITY: &str = "authority-unavailable";
pub const REFUSED_BY_AUTHORITY: &str = "authority-refused";
const MALFORMED_GRANT: &str = "malformed-grant";
const PROOF_PENDING: &str = "create-rejected-proof-pending";
/// Stripe refused to make it, and its list could not be read to the end.
pub const UNPROVEN: &str = "create-rejected-proof-indeterminate";
const OTHER_REFUND: &str = "create-rejected-unknown-live-refund";

const REFUSED: &str = "refused";
pub(crate) const SUBMITTING: &str = "submitting";
pub(crate) const UNKNOWN: &str = "unknown";
pub(crate) const TO_COMMIT: &str = "success-awaiting-commit";
pub(crate) const TO_RELEASE: &str = "failure-awaiting-release";
const TO_CREDIT: &str = "failure-awaiting-credit";
pub(crate) const COMMITTED: &str = "committed";
const CONTRADICTION: &str = "refund_terminal_outcome_conflict";

/// What a refund needs next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Next {
    /// Nothing, ever: Settlement refused it.
    Nothing,
    /// The whole list of the payment's refunds, because Stripe refused to make it.
    Prove,
    /// How Stripe says that it stands.
    Ask { reference: Option<String> },
    /// Its money to be set aside.
    Reserve,
    /// To be asked for at Stripe.
    Submit,
    /// At most something of Settlement.
    Settle,
}

/// A refund to ask Stripe for, now that it is recorded that somebody does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Submission {
    pub intent: String,
    pub cents: i64,
    pub key: String,
}

/// What Settlement knows a refund by.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Money {
    pub account: String,
    pub cents: i64,
}

/// What Settlement owes a refund that ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Owed {
    pub money: Money,
    pub reservation: String,
    pub how: How,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum How {
    /// To take its money off the balance.
    Commit { reference: String },
    /// To give the money it took back.
    Credit {
        reference: String,
        reason: Option<String>,
        transaction: Option<String>,
    },
    /// To free its money: Stripe made it and then failed or cancelled it.
    ReleaseEnded { cancelled: bool, evidence: String },
    /// To free its money: Stripe refused to make it, and its whole list shows none.
    ReleaseRejected {
        request: String,
        code: String,
        absence: String,
    },
}

/// `isDefiniteRefundRejection`: whether the answer says that Stripe will never make the
/// refund as it was sent.
pub fn definite(rejection: &Rejection) -> bool {
    rejection.status == 400
        && rejection.kind.as_deref() == Some("invalid_request_error")
        && rejection
            .request_id
            .as_deref()
            .is_some_and(|id| !id.is_empty())
        && !matches!(
            rejection.code.as_deref(),
            Some("idempotency_key_in_use" | "lock_timeout")
        )
}

impl Funding {
    pub(crate) fn operation(&self, id: &str) -> Result<Object, Refused> {
        let refunds = self.state.get("refunds").ok_or(Refused)?;
        let operation = refunds.get(id).and_then(Value::as_object);
        operation.cloned().ok_or(Refused)
    }

    /// Every refund as it stands.
    pub(crate) fn operations(&self) -> impl Iterator<Item = (&String, &Object)> {
        let refunds = self.state.get("refunds").and_then(Value::as_object);
        let refunds = refunds.into_iter().flatten();
        refunds.filter_map(|(id, operation)| Some((id, operation.as_object()?)))
    }

    /// What the refund `id` needs next.
    pub fn next(&self, id: &str) -> Result<Next, Refused> {
        let operation = self.operation(id)?;
        let reference = text(&operation, "processorRefundReference");
        Ok(match status(&operation)? {
            REFUSED => Next::Nothing,
            UNKNOWN if rejected(&operation) && reference.is_none() => Next::Prove,
            SUBMITTING | "pending" | UNKNOWN => Next::Ask {
                reference: reference.map(str::to_owned),
            },
            "intent" => Next::Reserve,
            "reserved" => Next::Submit,
            _ => Next::Settle,
        })
    }

    /// Whether nothing is known of how it stands.
    pub fn unknown(&self, id: &str) -> Result<bool, Refused> {
        Ok(status(&self.operation(id)?)? == UNKNOWN)
    }

    pub fn money(&self, id: &str) -> Result<Money, Refused> {
        let operation = self.operation(id)?;
        let cents = text(&operation, "amount").and_then(minor_units);
        Ok(Money {
            account: text(&operation, "accountId").ok_or(Refused)?.to_owned(),
            cents: cents.filter(|cents| *cents > 0).ok_or(Refused)?,
        })
    }

    /// Records a refund as `after`, and the fact its step to an end is, if it is one.
    fn keep(&mut self, before: &Object, after: Object) -> Result<(), Refused> {
        if *before == after {
            return Ok(());
        }
        let was = status(before)?;
        let ended = match status(&after)? {
            TO_COMMIT if was != TO_COMMIT => Some((REFUNDED, None)),
            TO_CREDIT if paid(was) => Some((REFUND_FAILED, after.get("failure"))),
            _ => None,
        };
        let ended = ended.map(|(kind, failure)| {
            let fact = self.ended(kind, &after, failure)?;
            Ok((kind, fact))
        });
        let ended = ended.transpose()?;
        self.decide(REFUND_OPERATION_RECORDED, after)?;
        if let Some((kind, fact)) = ended {
            self.decide(kind, fact)?;
        }
        Ok(())
    }

    /// The fact that a refund was paid, or that one that was failed after all.
    fn ended(
        &self,
        kind: &str,
        operation: &Object,
        failure: Option<&Value>,
    ) -> Result<Object, Refused> {
        let of = |field| text(operation, field).ok_or(Refused);
        let mut fact = self.fact(of("updatedAt")?)?;
        let funding = text(&fact, "fundingId").ok_or(Refused)?;
        let fact_id = format!("{kind}:{funding}:{}", of("refundId")?);
        for (field, value) in [
            ("factId", fact_id.as_str()),
            ("refundId", of("refundId")?),
            ("refundAmount", of("amount")?),
            ("reservationId", of("reservationId")?),
            ("processorRefundReference", of("processorRefundReference")?),
        ] {
            fact.insert(field.into(), value.into());
        }
        if let Some(failure) = failure {
            let said = |field| failure.get(field).cloned().unwrap_or(Value::Null);
            fact.insert("failureReason".into(), said("reason"));
            fact.insert(
                "failureBalanceTransactionReference".into(),
                said("balanceTransactionReference"),
            );
        }
        Ok(fact)
    }

    /// Keeps something for an operator, once.
    pub(crate) fn attend(&mut self, attention: Object) -> Result<(), Refused> {
        let known = self.state.get("refundAttention").cloned();
        self.apply(REFUND_ATTENTION_RECORDED, &attention)?;
        if self.state.get("refundAttention") != known.as_ref() {
            let attention = Value::Object(attention);
            self.decided.push((REFUND_ATTENTION_RECORDED, attention));
        }
        Ok(())
    }

    /// `ReserveRefund`, for money that Settlement set aside.
    pub fn reserve(&mut self, id: &str, reservation: &str, at: &str) -> Result<(), Refused> {
        let before = self.operation(id)?;
        if text(&before, "reservationId").is_some_and(|known| known != reservation) {
            return Err(Refused);
        }
        match status(&before)? {
            REFUSED => {
                let mut held = json!({ "refundId": id, "reservationId": reservation });
                for field in ["accountId", "fundingId", "currencyCode", "amount"] {
                    held[field] = before.get(field).ok_or(Refused)?.clone();
                }
                let reason = "reservation-after-refusal";
                self.attend(object(
                    json!({ "reason": reason, "reservation": held, "at": at }),
                ))
            }
            "intent" => {
                let mut after = before.clone();
                after.insert("reservationId".into(), reservation.into());
                after.insert("status".into(), "reserved".into());
                after.insert("updatedAt".into(), at.into());
                after.insert("exception".into(), Value::Null);
                self.keep(&before, after)
            }
            _ => Ok(()),
        }
    }

    /// `ClaimRefundSubmission`. What to ask Stripe for, unless somebody else claimed it:
    /// once this is recorded nobody asks again.
    pub fn claim(&mut self, id: &str, at: &str) -> Result<Option<Submission>, Refused> {
        let before = self.operation(id)?;
        if status(&before)? != "reserved" {
            return Ok(None);
        }
        text(&before, "reservationId").ok_or(Refused)?;
        let submission = Submission {
            intent: self.reference().ok_or(Refused)?.to_owned(),
            cents: self.money(id)?.cents,
            key: text(&before, "providerIdempotencyKey")
                .ok_or(Refused)?
                .to_owned(),
        };
        let mut after = before.clone();
        after.insert("status".into(), SUBMITTING.into());
        after.insert("updatedAt".into(), at.into());
        after.insert("exception".into(), UNKNOWN_AT_PROVIDER.into());
        self.keep(&before, after)?;
        Ok(Some(submission))
    }

    /// `RecordRefundException`.
    pub fn except(&mut self, id: &str, exception: &str, at: &str) -> Result<(), Refused> {
        let before = self.operation(id)?;
        let was = status(&before)?;
        let refusal = matches!(exception, REFUSED_BY_AUTHORITY | MALFORMED_GRANT);
        if matches!(was, COMMITTED | "released" | "credited" | REFUSED)
            || (refusal && was != "intent")
        {
            return Ok(());
        }
        let lost = was == SUBMITTING && exception == UNKNOWN_AT_PROVIDER;
        if text(&before, "exception") == Some(exception) && !lost {
            return Ok(());
        }
        let becomes = match was {
            _ if refusal => REFUSED,
            _ if lost => UNKNOWN,
            _ => was,
        };
        let mut after = before.clone();
        after.insert("status".into(), becomes.into());
        after.insert("exception".into(), exception.into());
        after.insert("updatedAt".into(), at.into());
        self.keep(&before, after)
    }

    /// What Stripe answered to the request for the refund `id`.
    pub fn answered(
        &mut self,
        id: &str,
        reference: &str,
        status: Status,
        at: &str,
    ) -> Result<(), Refused> {
        let amount = self.operation(id)?.get("amount").cloned();
        self.observe_refund(object(json!({
            "refundId": id,
            "processorRefundReference": reference,
            "amount": amount,
            "currencyCode": "usd",
            "status": status.as_str(),
            "evidenceId": format!("response:{reference}:{}", status.as_str()),
            "at": at,
        })))
    }

    /// How Stripe said that the refund `id` stands when it was asked.
    pub fn looked_up(&mut self, id: &str, refund: &Refund, at: &str) -> Result<(), Refused> {
        self.observe_refund(looked_up(id, refund, at))
    }

    /// `ObserveRefund`. One that contradicts what is known is kept for an operator, once.
    pub(crate) fn observe_refund(&mut self, observation: Object) -> Result<(), Refused> {
        let given = |field| text(&observation, field).ok_or(Refused);
        let id = given("refundId")?;
        let before = self.operation(id)?;
        if let Some(reason) = conflict(&before, &observation)? {
            return self.attend(object(
                json!({ "reason": reason, "observation": observation }),
            ));
        }
        let (was, seen) = (status(&before)?, given("status")?);
        let failed = matches!(seen, "failed" | "cancelled");
        let mut after = before.clone();
        if paid(was) && failed {
            let said = |field| observation.get(field).cloned().unwrap_or(Value::Null);
            after.insert("status".into(), TO_CREDIT.into());
            after.insert(
                "failure".into(),
                json!({
                    "reason": said("failureReason"),
                    "balanceTransactionReference": said("failureBalanceTransactionReference"),
                }),
            );
            after.insert("exception".into(), Value::Null);
        } else if unpaid(was) {
            // It may only be late, or the money went out after all. Until Stripe was asked
            // nothing is settled; once it said so already, there is nothing to ask.
            if seen != "succeeded"
                || text(&before, "processorRefundReference").is_none()
                || unverified(&before).is_some()
                || self.contradicted(id)
            {
                return Ok(());
            }
            let success = json!({ "evidenceId": given("evidenceId")?, "at": given("at")? });
            after.insert("unverifiedSuccess".into(), success);
            return self.keep(&before, after);
        } else if paid(was) {
            return Ok(());
        } else {
            let (becomes, exception) = match seen {
                "succeeded" => (TO_COMMIT, None),
                "pending" => ("pending", Some(PENDING)),
                _ if failed => (TO_RELEASE, None),
                _ => (UNKNOWN, Some(UNKNOWN_AT_PROVIDER)),
            };
            after.insert("status".into(), becomes.into());
            after.insert(
                "processorRefundReference".into(),
                given("processorRefundReference")?.into(),
            );
            after.insert("exception".into(), exception.into());
        }
        after.insert("processorStatus".into(), seen.into());
        after.insert("outcomeEvidenceId".into(), given("evidenceId")?.into());
        after.insert("updatedAt".into(), given("at")?.into());
        self.keep(&before, after)
    }

    /// What asking Stripe for the refund `id` came to. Whether its whole list now has to
    /// show that it did not make it.
    pub fn submitted(
        &mut self,
        id: &str,
        answer: &Result<Made, NotMade>,
        at: &str,
    ) -> Result<bool, Refused> {
        match answer {
            Ok(made) => {
                self.answered(id, &made.reference, made.status, at)?;
                Ok(false)
            }
            Err(NotMade::Rejected(rejection)) if definite(rejection) => {
                self.reject(id, rejection, at)?;
                Ok(self.next(id)? == Next::Prove)
            }
            Err(_) => {
                self.except(id, UNKNOWN_AT_PROVIDER, at)?;
                Ok(false)
            }
        }
    }

    /// `proveRefundNotMade`: what looking for the refund `id` came to, which Stripe refused
    /// to make. Only its whole list without it frees its money.
    pub fn proved(&mut self, id: &str, found: &Lookup, at: &str) -> Result<(), Refused> {
        match found {
            Lookup::Absent { evidence, refunds } => {
                return self.not_made(id, evidence, refunds, at);
            }
            // It is there after all, and how it stands decides, once that is known.
            Lookup::Found(refund) => {
                self.looked_up(id, refund, at)?;
                if !self.unknown(id)? {
                    return Ok(());
                }
            }
            Lookup::Unclear => {}
        }
        self.except(id, UNPROVEN, at)
    }

    /// `RecordRefundRejection`, for an answer that is `definite`.
    pub fn reject(&mut self, id: &str, answer: &Rejection, at: &str) -> Result<(), Refused> {
        let before = self.operation(id)?;
        if status(&before)? != SUBMITTING {
            return Ok(());
        }
        if !definite(answer) {
            return Err(Refused);
        }
        let mut after = before.clone();
        let rejection = json!({
            "httpStatus": answer.status,
            "providerRequestId": answer.request_id,
            "type": answer.kind,
            "code": answer.code,
            "messageCode": answer.message_code,
            "declineCode": answer.decline_code,
            "param": answer.param,
        });
        after.insert("status".into(), UNKNOWN.into());
        after.insert("rejection".into(), rejection);
        after.insert("rejectedAt".into(), at.into());
        after.insert("updatedAt".into(), at.into());
        after.insert("exception".into(), PROOF_PENDING.into());
        self.keep(&before, after)
    }

    /// `RecordRefundNonExecution`: what the whole list of the payment's refunds, which
    /// does not have the refund `id`, says of it. Its money is freed only if every refund
    /// on the list that was or may be paid is this funding's own, and they leave its
    /// amount covered by what was added.
    pub fn not_made(
        &mut self,
        id: &str,
        evidence: &str,
        listed: &[Listed],
        at: &str,
    ) -> Result<(), Refused> {
        let before = self.operation(id)?;
        let was = status(&before)?;
        let ended = matches!(was, TO_RELEASE | "released");
        let open = was == UNKNOWN
            && rejected(&before)
            && text(&before, "processorRefundReference").is_none();
        if !ended && !open {
            return Err(Refused);
        }
        self.contradictions(evidence, listed, at)?;
        if ended {
            return Ok(());
        }
        let mut after = before.clone();
        after.insert("updatedAt".into(), at.into());
        let amount = self.money(id)?.cents;
        let foreign = self.foreign(listed);
        let total = self.live_total(listed);
        let added = self.quoted("requestedAmount").and_then(minor_units);
        let covered = total
            .and_then(|total| total.checked_add(amount))
            .zip(added)
            .is_some_and(|(refunded, added)| refunded <= added);
        if foreign.is_empty() && covered {
            after.insert("status".into(), TO_RELEASE.into());
            after.insert("absenceEvidenceId".into(), evidence.into());
            after.insert("exception".into(), Value::Null);
            if before.get("otherRefunds").is_some_and(Value::is_object) {
                after.insert("otherRefunds".into(), Value::Null);
            }
            return self.keep(&before, after);
        }
        let shown = json!({
            "foreignRefunds": foreign,
            "liveRefundTotal": total.map(money),
            "evidenceId": evidence,
            "at": at,
        });
        let known = before.get("otherRefunds").filter(|known| known.is_object());
        if known.is_some_and(|known| same_refunds(known, &shown)) {
            // What was shown before stays as it was shown, with its time.
            if text(&before, "exception") == Some(OTHER_REFUND) {
                return Ok(());
            }
        } else {
            after.insert("otherRefunds".into(), shown);
        }
        after.insert("exception".into(), OTHER_REFUND.into());
        self.keep(&before, after)
    }

    /// Whether the refund `refund` of Stripe's list is one that this funding made.
    pub(crate) fn own<'a>(&self, refund: &'a Listed) -> Option<&'a str> {
        let id = refund.refund_id.as_deref()?;
        let own = refund.payment_id.as_deref() == self.quoted("fundingId")
            && refund.purpose.as_deref() == Some("wallet-funding")
            && self.refunds.iter().any(|known| known == id);
        own.then_some(id)
    }

    /// Keeps what the list contradicts for an operator.
    fn contradictions(
        &mut self,
        evidence: &str,
        listed: &[Listed],
        at: &str,
    ) -> Result<(), Refused> {
        for matter in self.contradicting(evidence, listed, at)? {
            self.attend(matter)?;
        }
        Ok(())
    }

    /// `listedRefundContradictions`: each refund that the list shows as paid or on its way
    /// although it is on record as not made or failed.
    pub(crate) fn contradicting(
        &self,
        evidence: &str,
        listed: &[Listed],
        at: &str,
    ) -> Result<Vec<Object>, Refused> {
        let mut found = Vec::new();
        for refund in listed {
            let Some(id) = self.own(refund) else {
                continue;
            };
            let operation = self.operation(id)?;
            if !unpaid(status(&operation)?) {
                continue;
            }
            let seen = match refund.status.as_str() {
                seen @ ("succeeded" | "failed" | "pending") => seen,
                "canceled" | "cancelled" => "cancelled",
                _ => UNKNOWN,
            };
            let contradicts = match text(&operation, "processorRefundReference") {
                None => !matches!(seen, "failed" | "cancelled"),
                Some(known) => known == refund.reference && seen == "succeeded",
            };
            if contradicts {
                found.push(object(json!({
                    "reason": CONTRADICTION,
                    "observation": {
                        "refundId": id,
                        "processorRefundReference": refund.reference,
                        "amount": operation.get("amount"),
                        "currencyCode": operation.get("currencyCode"),
                        "status": seen,
                        "evidenceId": evidence,
                        "at": at,
                    },
                })));
            }
        }
        Ok(found)
    }

    /// `settledOutsideRefunds`: those that Payments did not make and that an operator had
    /// taken off the balance. One can be there more than once.
    pub(crate) fn settled_outside(&self) -> impl Iterator<Item = &Value> {
        self.operations()
            .filter_map(|(_, operation)| operation.get("outsideSettlement")?.as_object())
            .filter(|settlement| text(settlement, "settledAt").is_some())
            .filter_map(|settlement| settlement.get("refunds")?.as_array())
            .flatten()
    }

    /// `unknownLiveRefunds`: those that may pay out, that this funding did not make and
    /// that no operator had taken off the balance.
    pub(crate) fn foreign(&self, listed: &[Listed]) -> Vec<Value> {
        let settled: HashSet<&str> = self
            .settled_outside()
            .filter_map(|refund| refund.get("processorRefundReference")?.as_str())
            .collect();
        let foreign = listed.iter().filter(|refund| {
            live(refund)
                && !settled.contains(refund.reference.as_str())
                && self.own(refund).is_none()
        });
        foreign
            .map(|refund| {
                json!({
                    "processorRefundReference": refund.reference,
                    "amount": refund.amount.map(money),
                    "currencyCode": refund.currency,
                    "status": refund.status,
                })
            })
            .collect()
    }

    /// `liveRefundTotal`, in minor units. None if one of them cannot be added.
    fn live_total(&self, listed: &[Listed]) -> Option<i64> {
        let currency = self.quoted("currencyCode");
        let mut live = listed.iter().filter(|refund| live(refund));
        live.try_fold(0_i64, |total, refund| {
            let amount = refund
                .amount
                .filter(|_| refund.currency.as_deref() == currency)?;
            total.checked_add(amount)
        })
    }

    /// The reference of a refund whose success was reported after its failure and that
    /// nobody has asked Stripe about since, and the report.
    pub fn unverified(&self, id: &str) -> Result<Option<(String, String)>, Refused> {
        let operation = self.operation(id)?;
        let reference = text(&operation, "processorRefundReference");
        let open = reference.zip(unverified(&operation));
        Ok(open.map(|(reference, report)| (reference.to_owned(), report.to_owned())))
    }

    /// `RecordRefundSuccessCheck`: what Stripe said when it was asked because of `report`.
    /// Whether that leaves nothing to ask.
    pub fn checked(
        &mut self,
        id: &str,
        report: &str,
        refund: &Refund,
        at: &str,
    ) -> Result<bool, Refused> {
        let before = self.operation(id)?;
        if text(&before, "processorRefundReference") != Some(refund.reference.as_str()) {
            return Err(Refused);
        }
        match refund.status {
            Status::Succeeded => self.attend(object(json!({
                "reason": CONTRADICTION,
                "observation": looked_up(id, refund, at),
            })))?,
            Status::Failed | Status::Cancelled => {}
            Status::Pending | Status::Unknown => return Ok(false),
        }
        let mut after = before.clone();
        // One that was reported since waits for the next answer.
        if unverified(&before) == Some(report) {
            after.insert("unverifiedSuccess".into(), Value::Null);
        }
        let closed = unverified(&after).is_none();
        self.keep(&before, after)?;
        Ok(closed)
    }

    /// Whether it is on record that Stripe also said the opposite of how a refund ended.
    fn contradicted(&self, id: &str) -> bool {
        let attention = self.state.get("refundAttention").and_then(Value::as_array);
        attention
            .into_iter()
            .flatten()
            .any(|entry| entry["reason"] == CONTRADICTION && entry["observation"]["refundId"] == id)
    }

    /// What Settlement owes the refund `id` (`settle`). None too while its money may have
    /// gone to the card after all (`refundSettlementHold`).
    pub fn owed(&self, id: &str) -> Result<Option<Owed>, Refused> {
        let operation = self.operation(id)?;
        let was = status(&operation)?;
        let held = self.contradicted(id) || unverified(&operation).is_some();
        if !matches!(was, TO_COMMIT | TO_RELEASE | TO_CREDIT) || (was != TO_COMMIT && held) {
            return Ok(None);
        }
        let of = |field| {
            let found = text(&operation, field).ok_or(Refused)?;
            Ok(found.to_owned())
        };
        let seen = text(&operation, "processorStatus");
        let failed = matches!(seen, Some("failed" | "cancelled"));
        let reference = of("processorRefundReference");
        let how = match (was, reference) {
            (TO_RELEASE, Err(_)) => {
                let rejection = operation.get("rejection").and_then(Value::as_object);
                let rejection = rejection.ok_or(Refused)?;
                How::ReleaseRejected {
                    request: text(rejection, "providerRequestId")
                        .ok_or(Refused)?
                        .to_owned(),
                    code: rejection_code(rejection).to_owned(),
                    absence: of("absenceEvidenceId")?,
                }
            }
            (TO_RELEASE, Ok(_)) if failed => How::ReleaseEnded {
                cancelled: seen == Some("cancelled"),
                evidence: of("outcomeEvidenceId")?,
            },
            (TO_COMMIT, Ok(reference)) => {
                of("outcomeEvidenceId")?;
                How::Commit { reference }
            }
            (TO_CREDIT, Ok(reference)) if failed => {
                of("outcomeEvidenceId")?;
                let failure = operation.get("failure").and_then(Value::as_object);
                let said = |field| failure.and_then(|failure| text(failure, field));
                How::Credit {
                    reference,
                    reason: said("reason").map(str::to_owned),
                    transaction: said("balanceTransactionReference").map(str::to_owned),
                }
            }
            _ => return Err(Refused),
        };
        Ok(Some(Owed {
            money: self.money(id)?,
            reservation: of("reservationId")?,
            how,
        }))
    }

    /// Whether what proves how a refund ended is on record (`refund_terminal_evidence_required`). Without it nothing is
    /// [`owed`](Self::owed) that can be told of.
    pub fn is_proven(&self, id: &str) -> Result<bool, Refused> {
        let operation = self.operation(id)?;
        let has = |field| text(&operation, field).is_some();
        let is_refusal = status(&operation)? == TO_RELEASE && !has("processorRefundReference");
        let is_seen = if is_refusal {
            let rejection = operation.get("rejection").and_then(Value::as_object);
            let is_named = rejection.is_some_and(|it| text(it, "providerRequestId").is_some());
            is_named && has("absenceEvidenceId")
        } else {
            has("processorRefundReference") && has("outcomeEvidenceId")
        };
        Ok(has("reservationId") && is_seen)
    }

    /// `SettleRefundAuthority`: Settlement did what it owed.
    pub fn paid_up(&mut self, id: &str, how: &How, at: &str) -> Result<(), Refused> {
        let before = self.operation(id)?;
        let was = status(&before)?;
        let (from, to) = match how {
            How::Commit { .. } => (TO_COMMIT, COMMITTED),
            How::Credit { .. } => (TO_CREDIT, "credited"),
            How::ReleaseEnded { .. } | How::ReleaseRejected { .. } => (TO_RELEASE, "released"),
        };
        // It may have failed since it was committed, and then its money is still owed.
        if was == to || (from == TO_COMMIT && matches!(was, TO_CREDIT | "credited")) {
            return Ok(());
        }
        if was != from {
            return Err(Refused);
        }
        let mut after = before.clone();
        after.insert("status".into(), to.into());
        after.insert("updatedAt".into(), at.into());
        after.insert("exception".into(), Value::Null);
        self.keep(&before, after)
    }

    /// Why the refund `id` is not settled.
    pub fn exception(&self, id: &str) -> Result<Option<&'static str>, Refused> {
        let operation = self.operation(id)?;
        if matches!(status(&operation)?, TO_RELEASE | TO_CREDIT) && self.contradicted(id) {
            return Ok(Some("refund-failure-contradicted"));
        }
        let Some(exception) = text(&operation, "exception") else {
            return Ok(None);
        };
        let known = EXCEPTIONS.into_iter().find(|known| *known == exception);
        known.ok_or(Refused).map(Some)
    }
}

/// `lookedUp`.
pub(crate) fn looked_up(id: &str, refund: &Refund, at: &str) -> Object {
    let (reference, status) = (&refund.reference, refund.status.as_str());
    let mut observation = object(json!({
        "refundId": id,
        "processorRefundReference": reference,
        "amount": money(refund.amount),
        "currencyCode": "usd",
        "status": status,
        "evidenceId": format!("lookup:{reference}:{status}"),
        "at": at,
    }));
    if matches!(refund.status, Status::Failed | Status::Cancelled) {
        for (field, said) in [
            ("failureReason", &refund.failure_reason),
            (
                "failureBalanceTransactionReference",
                &refund.failure_transaction,
            ),
        ] {
            observation.insert(field.into(), said.as_deref().into());
        }
    }
    observation
}

/// `refundObservationConflict`.
pub(crate) fn conflict(
    operation: &Object,
    observation: &Object,
) -> Result<Option<&'static str>, Refused> {
    let same = |field| operation.get(field) == observation.get(field);
    let given = |field| text(observation, field).is_some();
    if !(same("refundId") && same("amount") && same("currencyCode"))
        || !(given("processorRefundReference") && given("evidenceId"))
    {
        return Ok(Some("refund_observation_conflict"));
    }
    let reference = text(operation, "processorRefundReference");
    if reference.is_some() && !same("processorRefundReference") {
        return Ok(Some("refund_provider_reference_conflict"));
    }
    let was = status(operation)?;
    if text(operation, "reservationId").is_none() || matches!(was, "intent" | "reserved") {
        return Ok(Some("refund_submission_required"));
    }
    let never_made = reference.is_none() && matches!(was, TO_RELEASE | "released");
    let failed = matches!(text(observation, "status"), Some("failed" | "cancelled"));
    Ok((never_made && !failed).then_some(CONTRADICTION))
}

fn status(operation: &Object) -> Result<&str, Refused> {
    text(operation, "status").ok_or(Refused)
}

/// Whether Stripe refused to make it.
pub(crate) fn rejected(operation: &Object) -> bool {
    operation.get("rejection").is_some_and(Value::is_object)
}

/// `refundRejectionCode`: the word for why Stripe refused to make it.
pub(crate) fn rejection_code(rejection: &Object) -> &str {
    let named = ["code", "messageCode", "type"];
    let code = named.iter().find_map(|field| text(rejection, field));
    code.unwrap_or("unknown")
}

/// The report of a success after its failure that nobody has asked Stripe about.
fn unverified(operation: &Object) -> Option<&str> {
    text(
        operation.get("unverifiedSuccess")?.as_object()?,
        "evidenceId",
    )
}

fn paid(status: &str) -> bool {
    matches!(status, COMMITTED | TO_COMMIT)
}

fn unpaid(status: &str) -> bool {
    matches!(status, "released" | TO_RELEASE | TO_CREDIT | "credited")
}

/// `isLiveListedRefund`.
pub(crate) fn live(refund: &Listed) -> bool {
    !matches!(refund.status.as_str(), "failed" | "canceled" | "cancelled")
}

/// Whether two lists showed the same of a payment's other refunds, in any order.
fn same_refunds(known: &Value, shown: &Value) -> bool {
    let refunds = |of: &Value| {
        let refunds = of["foreignRefunds"].as_array().into_iter().flatten();
        let mut refunds: Vec<String> = refunds
            .map(|refund| {
                let fields = [
                    "processorRefundReference",
                    "amount",
                    "currencyCode",
                    "status",
                ];
                Value::from_iter(fields.map(|field| refund[field].clone())).to_string()
            })
            .collect();
        refunds.sort_unstable();
        refunds
    };
    known["liveRefundTotal"] == shown["liveRefundTotal"] && refunds(known) == refunds(shown)
}
