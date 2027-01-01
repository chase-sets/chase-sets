//! What an account itself asks for (`Quote`, `ClaimCreation` and `RequestRefund` of
//! `decideWalletFunding`), and what it is told of its funding. The job decides none of it.
use crate::{Funding, Object, Refused, minor_units, money, object, text};
use chase_sets_payments_wallet_funding_runner::{
    QUOTED, REFUND_OPERATION_RECORDED, SUBMISSION_CLAIMED,
};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::LazyLock};

/// Why something is not done.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Wrong {
    /// A rule of the incumbent's is against it (`fundingRule`), by its code.
    Rule(&'static str),
    /// Nobody can tell from what is stored.
    Unreadable,
}

impl From<Refused> for Wrong {
    fn from(_: Refused) -> Self {
        Self::Unreadable
    }
}

pub(crate) fn rule(is_kept: bool, code: &'static str) -> Result<(), Wrong> {
    is_kept.then_some(()).ok_or(Wrong::Rule(code))
}

/// What a quote may not change once it is recorded.
const SAME_QUOTE: [&str; 8] = [
    "fundingId",
    "accountId",
    "requestedAmount",
    "feeAmount",
    "grossAmount",
    "currencyCode",
    "quoteFingerprint",
    "savedInstrumentId",
];

/// A refund that is asked for (`PrepaidRefundIdentity`), in US dollars.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NewRefund<'a> {
    pub account: &'a str,
    pub funding: &'a str,
    pub refund: &'a str,
    pub cents: i64,
}

/// How a quote is paid. One that does not say is paid by card.
fn method(quote: &Object) -> &Value {
    static CARD: LazyLock<Value> = LazyLock::new(|| "card".into());
    let method = quote.get("paymentMethodCategory");
    method.filter(|method| !method.is_null()).unwrap_or(&CARD)
}

/// How long a bank takes a refund back, from when the payment was quoted.
const REFUNDS_FOR_MS: i64 = 180 * 24 * 60 * 60 * 1_000;

/// `fundingRefundBefore` of a quote.
pub fn refund_before(quote: &Object) -> Result<Option<i64>, Refused> {
    if *method(quote) != "bank-account" {
        return Ok(None);
    }
    match text(quote, "quotedAt").map(time::parse) {
        Some(Parsed::Ms(quoted)) => Ok(Some(quoted + REFUNDS_FOR_MS)),
        _ => Err(Refused),
    }
}

impl Funding {
    /// `WalletFundingState`.
    pub fn state(&self) -> &Object {
        &self.state
    }

    /// Its name. None for one that was never quoted.
    pub fn id(&self) -> Option<&str> {
        self.quoted("fundingId")
    }

    /// Whose it is. None for one that was never quoted.
    pub fn account(&self) -> Option<&str> {
        self.quoted("accountId")
    }

    /// `walletFundingPaymentStarted`.
    pub fn is_started(&self) -> bool {
        self.claimed() || self.reference().is_some()
    }

    /// Whether its payment failed and was not cancelled since.
    pub fn has_failed(&self) -> bool {
        self.status() == Some("failed")
    }

    /// Whether a debit of it was refused, or is with the bank: nobody is to confirm that one again.
    pub fn is_debit_out_of_hand(&self) -> bool {
        self.is_bank() && matches!(self.status(), Some("failed" | "authorized"))
    }

    /// Whether its payment was cancelled.
    pub fn is_cancelled(&self) -> bool {
        self.status() == Some("cancelled")
    }

    /// The refund `id` as it stands.
    pub fn refund(&self, id: &str) -> Option<&Object> {
        self.state.get("refunds")?.get(id)?.as_object()
    }

    /// `Quote`, for a whole quote. The first one stands, and one for anything else is
    /// refused.
    pub fn offer(&mut self, quote: Object) -> Result<(), Wrong> {
        if let Some(known) = self.quote() {
            let is_same = SAME_QUOTE
                .iter()
                .all(|field| known.get(*field) == quote.get(*field));
            return rule(
                is_same && method(known) == method(&quote),
                "funding_identity_conflict",
            );
        }
        Ok(self.decide(QUOTED, quote)?)
    }

    /// `ClaimCreation`. Whether its payment is for this caller to create: once this is
    /// recorded nobody else does.
    pub fn claim_creation(&mut self, at: &str) -> Result<bool, Wrong> {
        rule(self.quote().is_some(), "funding_not_found")?;
        if self.claimed() {
            return Ok(false);
        }
        rule(self.status() == Some("quoted"), "funding_creation_terminal")?;
        self.decide(SUBMISSION_CLAIMED, object(json!({ "at": at })))?;
        Ok(true)
    }

    /// `FailNeverCreated`, by the caller that claimed its creation and will not ask for it. Its amount stops counting
    /// against the account's limits.
    pub fn never_asked(&mut self, at: &str) -> Result<(), Wrong> {
        if self.claimed() && self.reference().is_none() && self.status() == Some("quoted") {
            self.fail("never_created", at)?;
        }
        self.freed = true;
        Ok(())
    }

    /// `RecordCreated`, for the answer to its creation.
    pub fn made(&mut self, reference: &str) -> Result<(), Wrong> {
        let is_other = self.reference().is_some_and(|known| known != reference);
        rule(!is_other, "funding_provider_reference_conflict")?;
        Ok(self.created(reference)?)
    }

    /// `RequestRefund`. One that was asked for before is not recorded again.
    pub fn request_refund(&mut self, asked: &NewRefund<'_>, at: &str) -> Result<(), Wrong> {
        rule(self.quote().is_some(), "funding_not_found")?;
        let conflict = "refund_identity_conflict";
        let amount = money(asked.cents);
        let identity = [
            ("fundingId", asked.funding),
            ("accountId", asked.account),
            ("refundId", asked.refund),
            ("amount", &*amount),
            ("currencyCode", "usd"),
        ];
        if let Some(prior) = self.refund(asked.refund) {
            let is_same = identity
                .iter()
                .all(|(field, value)| prior.get(*field).and_then(Value::as_str) == Some(*value));
            return rule(is_same, conflict);
        }
        let is_own = ["fundingId", "accountId", "currencyCode"]
            .into_iter()
            .all(|field| {
                let given = identity.iter().find(|(name, _)| *name == field);
                self.quoted(field) == given.map(|(_, value)| *value)
            });
        rule(is_own, conflict)?;
        let status = self.status();
        let is_paid = matches!(status, Some("captured" | "partially-refunded"));
        rule(is_paid, "funding_not_refundable")?;
        if let Some(before) = self.refund_before()? {
            let Parsed::Ms(at) = time::parse(at) else {
                return Err(Wrong::Unreadable);
            };
            rule(at < before, "funding_bank_refund_expired")?;
        }
        let added = self.quoted("requestedAmount").and_then(minor_units);
        let going = self.refunding()?.checked_add(asked.cents);
        let is_covered = going.ok_or(Refused)? <= added.ok_or(Refused)?;
        rule(is_covered, "funding_refund_exceeds_requested")?;
        let mut operation: Object = identity
            .into_iter()
            .map(|(field, value)| (field.to_owned(), value.into()))
            .collect();
        operation.extend(object(json!({
            "status": "intent",
            "reservationId": null,
            "processorRefundReference": null,
            "providerIdempotencyKey":
                format!("payments:wallet-funding:{}:refund:{}", asked.funding, asked.refund),
            "processorStatus": "unknown",
            "outcomeEvidenceId": null,
            "updatedAt": at,
            "exception": null,
        })));
        Ok(self.decide(REFUND_OPERATION_RECORDED, operation)?)
    }

    /// `fundingRefundBefore`: when a bank takes no new refund of it any more. None for a card.
    pub fn refund_before(&self) -> Result<Option<i64>, Refused> {
        let quote = self.quote().ok_or(Refused)?;
        refund_before(quote)
    }

    /// What its refunds take or may still take of it, in minor units. Those that Payments
    /// did not make count once an operator had them taken off the balance.
    fn refunding(&self) -> Result<i64, Refused> {
        let mut total = 0_i64;
        let mut add = |amount: Option<&str>| {
            let cents = amount.and_then(minor_units).ok_or(Refused)?;
            total = total.checked_add(cents).ok_or(Refused)?;
            Ok::<_, Refused>(())
        };
        for (_, operation) in self.operations() {
            let status = text(operation, "status").ok_or(Refused)?;
            if !matches!(status, "released" | "refused" | "credited") {
                add(text(operation, "amount"))?;
            }
        }
        // The same one can be on record twice.
        let outside: BTreeMap<_, _> = self
            .settled_outside()
            .map(|refund| {
                (
                    refund["processorRefundReference"].as_str(),
                    &refund["amount"],
                )
            })
            .collect();
        for amount in outside.into_values() {
            add(amount.as_str())?;
        }
        Ok(total)
    }
}
