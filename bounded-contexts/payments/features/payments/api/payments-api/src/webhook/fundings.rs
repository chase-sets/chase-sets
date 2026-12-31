//! A dispute of money that was added to a balance: `processWebhook` of `wallet-funding/api/runtime.ts` for that kind,
//! with `RecordCreated` and `RecordDispute` of its domain.

use super::{DONE, FUNDED, Told, Trouble, Work, course::history_is_of};
use crate::{funding::folded, payments::MOST_EVENTS};
use chase_sets_api_mounts::money;
use chase_sets_event_store::{Type, column, read_stream};
use chase_sets_payments_wallet_funding_runner::{
    CREATED, DISPUTE_RECORDED, FUNDING_STREAM, QUOTED,
};
use chase_sets_projection_runner::js;
use chase_sets_stripe::events::{Dispute, Happened};
use serde_json::{Map, Value, json};

/// `fundingIdForProcessorReference`
const FIND: &str =
    "SELECT funding_id FROM payments_wallet_funding_pages WHERE processor_payment_reference = $1";

/// What each fact says of the money that was added (`fact`), besides Stripe's name for it and the time.
const QUOTE: [&str; 6] = [
    "fundingId",
    "accountId",
    "requestedAmount",
    "feeAmount",
    "grossAmount",
    "currencyCode",
];

/// `fundingRule`
fn rule(is_kept: bool, rule: &'static str) -> Result<(), Trouble> {
    is_kept.then_some(()).ok_or(Trouble::Refused(rule))
}

/// `disputeCommand`, and what `RecordDispute` decides on it. None for what is on record already.
fn decide(
    state: &Value,
    object: Option<&str>,
    dispute: &Dispute,
    reference: &str,
    at: &str,
) -> Result<Option<Value>, Trouble> {
    let amount = dispute.amount.filter(|_| dispute.is_usd);
    let terms = (object, amount, dispute.fee);
    let (Some(object), Some(amount), Some(fee)) = terms else {
        return Err(Trouble::Refused("funding_dispute_evidence_incomplete"));
    };
    let lifecycle = match dispute.lifecycle {
        ended @ ("won" | "lost") => ended,
        _ => "opened",
    };
    let prior = state["disputes"].get(object).and_then(Value::as_str);
    let has_ended = prior.is_some_and(|prior| prior != "opened");
    if prior == Some(lifecycle) || has_ended && lifecycle == "opened" {
        return Ok(None);
    }
    rule(!has_ended, "funding_dispute_outcome_conflict")?;
    if amount.fract() != 0.0 || amount >= 9e15 {
        return Err(Trouble::of("a dispute is of a part of a cent"));
    }
    let quote = &state["quote"];
    let kept = QUOTE.iter().filter_map(|field| {
        let value = quote.get(field)?;
        Some(((*field).to_owned(), value.clone()))
    });
    let own = [
        ("processorPaymentReference", reference.into()),
        ("occurredAt", at.into()),
        ("disputeId", object.into()),
        ("lifecycle", lifecycle.into()),
        ("disputeAmount", money::amount(amount as i64).into()),
        ("disputeFeeAmount", money::amount(fee).into()),
    ];
    let own = own.map(|(field, value): (&str, Value)| (field.to_owned(), value));
    let fact: Map<String, Value> = kept.chain(own).collect();
    Ok(Some(Value::Object(fact)))
}

impl Work<'_> {
    /// The money added to a balance that this is a dispute of. None for any other report.
    pub(super) async fn funding(&mut self) -> Result<Option<String>, Trouble> {
        let event = &self.delivery.event;
        if event.happened != Happened::Disputed {
            return Ok(None);
        }
        let named = event.payment.as_ref();
        if let Some(id) = named.filter(|id| id.starts_with(FUNDED)) {
            return Ok(Some(id.clone()));
        }
        let of = [(&event.reference as _, Type::TEXT)];
        let rows = self.db.query(FIND, &of).await?;
        Ok(rows.first().map(|row| column(row, 0)).transpose()?)
    }

    pub(super) async fn funding_disputed(&mut self, id: &str) -> Result<Told, Trouble> {
        let event = &self.delivery.event;
        let stream = format!("{FUNDING_STREAM}{id}");
        let history = read_stream(self.db, &stream, MOST_EVENTS).await?;
        if !history_is_of(&history, "fundingId", id, |event| event.kind == QUOTED) {
            return Err(Trouble::of(
                "the history of a wallet funding is inconsistent",
            ));
        }
        let state = folded(history.iter().map(|it| (it.kind.as_str(), &it.payload)))?;
        rule(
            !state["quote"].is_null(),
            "funding_webhook_target_not_ready",
        )?;
        let reference = event.reference.as_str();
        let mut decided = Vec::new();
        match state["processorPaymentReference"].as_str() {
            // The answer that told its name was lost, and this tells it as well.
            None | Some("") => {
                let is_named = !js::trim(reference).is_empty();
                rule(is_named, "funding_provider_reference_required")?;
                let made = json!({
                    "processorPaymentReference": reference,
                    "processorRedirectUrl": null,
                });
                decided.push((CREATED, made));
            }
            Some(own) => rule(own == reference, "funding_provider_reference_conflict")?,
        }
        let dispute = event.dispute.as_ref();
        let dispute = dispute.ok_or_else(|| Trouble::of("a dispute without its terms"))?;
        let (object, at) = (event.object.as_deref(), &*self.delivery.at);
        let fact = decide(&state, object, dispute, reference, at)?;
        decided.extend(fact.map(|fact| (DISPUTE_RECORDED, fact)));
        let version = history.last().map_or(0, |event| event.version);
        self.add(&stream, version, decided).await?;
        Ok(DONE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dispute(lifecycle: &'static str) -> Dispute {
        Dispute {
            amount: Some(2060.0),
            is_usd: true,
            lifecycle,
            status: None,
            reason: None,
            fee: Some(1500),
            due_by: Value::Null,
        }
    }

    fn state(disputes: &Value) -> Value {
        json!({
            "quote": {
                "fundingId": "wfp_1", "accountId": "acc_1", "requestedAmount": "20.00", "feeAmount": "0.60",
                "grossAmount": "20.60", "currencyCode": "usd", "quoteFingerprint": "abc",
            },
            "disputes": disputes,
        })
    }

    #[test]
    fn a_dispute_is_recorded_once_and_its_end_stands() {
        for (prior, told, right) in [
            (json!({}), "created", Ok(Some("opened"))),
            (json!({}), "updated", Ok(Some("opened"))),
            (json!({}), "won", Ok(Some("won"))),
            (json!({ "dp_2": "lost" }), "created", Ok(Some("opened"))),
            (json!({ "dp_1": "opened" }), "updated", Ok(None)),
            (json!({ "dp_1": "opened" }), "lost", Ok(Some("lost"))),
            (json!({ "dp_1": "won" }), "won", Ok(None)),
            (json!({ "dp_1": "won" }), "updated", Ok(None)),
            (
                json!({ "dp_1": "won" }),
                "lost",
                Err(Trouble::Refused("funding_dispute_outcome_conflict")),
            ),
        ] {
            let decided = decide(&state(&prior), Some("dp_1"), &dispute(told), "pi_1", "now");
            let is = decided.map(|fact| fact.map(|fact| fact["lifecycle"].clone()));
            let right = right.map(|one| one.map(Value::from));
            assert_eq!(is, right, "{prior} {told}");
        }
    }

    #[test]
    fn a_dispute_says_whose_money_it_is_of() {
        let state = state(&json!({}));
        let fact = decide(&state, Some("dp_1"), &dispute("lost"), "pi_1", "now");
        let right = json!({
            "fundingId": "wfp_1", "accountId": "acc_1", "requestedAmount": "20.00", "feeAmount": "0.60",
            "grossAmount": "20.60", "currencyCode": "usd", "processorPaymentReference": "pi_1", "occurredAt": "now",
            "disputeId": "dp_1", "lifecycle": "lost", "disputeAmount": "20.60", "disputeFeeAmount": "15.00",
        });
        assert_eq!(fact, Ok(Some(right)));
    }

    #[test]
    fn a_dispute_without_its_terms_is_refused() {
        let no_amount = Dispute {
            amount: None,
            ..dispute("created")
        };
        let no_fee = Dispute {
            fee: None,
            ..dispute("created")
        };
        for (object, dispute) in [
            (None, dispute("created")),
            (Some("dp_1"), no_amount),
            (Some("dp_1"), no_fee),
        ] {
            let decided = decide(&state(&json!({})), object, &dispute, "pi_1", "now");
            let right = Trouble::Refused("funding_dispute_evidence_incomplete");
            assert_eq!(decided, Err(right));
        }
    }
}
