//! `POST /admin/refunds/:refundId/resume`: an operator puts a refund that was set aside back in line, for the amount it
//! was reserved with. `route.ts` and `resumeParkedRefund` of the refunds' `runtime.ts`.
//!
//! Nothing is sent from here. Stripe is only asked what it holds of the payment, before the payment is locked, and the
//! refund goes on when that leaves no doubt. What was decided is stored with the operator's reason in one transaction.

use crate::{
    NAME, keeping,
    payments::MOST_EVENTS,
    waiting::{self, key_of, write},
    webhook::facts,
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce};
use chase_sets_event_store::{
    Pool, Session, Type, column, create_id, now, read_stream, room::changes_only_databases,
};
use chase_sets_payments_payment_outcome_runner::refund::{WINDOW_MS, conflicting, keyed_ms};
use chase_sets_payments_refund_effect_runner::{
    Stop, payment,
    refund::{self, Standing},
};
use chase_sets_projection_runner::js;
use chase_sets_stripe::{Stripe, refunds::Held};
use http::StatusCode;
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

const LONGEST: usize = 500;
const NO_REASON: &str = "A reason is required to resume a refund.";
const TOO_LONG: &str = "A reason to resume a refund is at most 500 characters.";

/// `getRefundEffectOperation`
macro_rules! operation {
    ($held:literal) => {
        concat!(
            "\
SELECT status, provider_object_reference, payment_id, idempotency_key, error_message,
  floor(extract(epoch FROM created_at) * 1000)::int8
FROM payments_provider_operations
WHERE operation_key = $1
  AND operation_kind = 'refund-effect'",
            $held
        )
    };
}
const OPERATION: &str = operation!("");
/// The same, held until the transaction ends.
const HELD_OPERATION: &str = operation!("\nFOR UPDATE");

/// `reopenParkedRefundEffectOperation`
const REOPEN: &str = "\
UPDATE payments_provider_operations
SET status = 'pending',
    idempotency_key = $2,
    error_message = NULL,
    completed_at = NULL,
    updated_at = $3::text::timestamptz
WHERE operation_key = $1
  AND operation_kind = 'refund-effect'
  AND status = 'failed'";

/// It is due at once, and waits no longer than a new one between two attempts.
const DUE: &str = "\
UPDATE payments_work_claims
SET claim_expires_at = now(),
    attempts = 0,
    updated_at = now()
WHERE work_kind = 'payment-webhook-effect'
  AND entity_id = $1";

/// `recordPaymentReconciliationRun` of what was decided.
const RUN: &str = "\
INSERT INTO payments_reconciliation_runs (
  reconciliation_run_id, kind, checked_count, attention_count, status, summary, started_at, completed_at
) VALUES (
  $1, 'refund-resume', 1, CASE WHEN $2 = 'completed' THEN 0 ELSE 1 END, $2, $3::text::jsonb,
  $4::text::timestamptz, $5::text::timestamptz
)
ON CONFLICT (reconciliation_run_id) DO NOTHING";

/// Why a refund stays set aside (`resumeRefusals`). Nothing is sent, and only the decision is stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    NotFound,
    NotResumable,
    Unknown,
    Mismatch,
    Unrecorded,
    FailedAfterIssue,
}

impl Why {
    #[cfg(test)]
    pub const ALL: [Self; 6] = [
        Self::NotFound,
        Self::NotResumable,
        Self::Unknown,
        Self::Mismatch,
        Self::Unrecorded,
        Self::FailedAfterIssue,
    ];

    pub fn told(self) -> (&'static str, &'static str) {
        match self {
            Self::NotFound => (
                "refund_not_found",
                "No refund is recorded for this refund id.",
            ),
            Self::NotResumable => (
                "refund_not_resumable",
                "This refund is recorded, but it has no parked submission to put back in line. Nothing was changed; escalate to the Payments owner.",
            ),
            Self::Unknown => (
                "refund_processor_state_unknown",
                "The payment processor could not confirm what it holds for this payment. Nothing was changed; try again later.",
            ),
            Self::Mismatch => (
                "refund_processor_mismatch",
                "The payment processor holds a refund for this request that does not match what is recorded here. Nothing was changed; escalate to the Payments owner.",
            ),
            Self::Unrecorded => (
                "refund_processor_unrecorded_refunds",
                "The payment processor holds a refund on this payment that is not recorded here. Nothing was changed; escalate to the Payments owner.",
            ),
            Self::FailedAfterIssue => (
                "refund_failed_after_issue",
                "This refund was recorded as issued and the payment processor no longer holds it. Nothing was changed; escalate to the Payments owner.",
            ),
        }
    }
}

/// `ResumeParkedRefundOutcome`
#[derive(Debug, Clone, PartialEq, Eq)]
enum Decision {
    Refused(Why),
    /// Its operation is not set aside, and stands like this.
    NotParked(String),
    /// Stripe holds it, by this reference.
    AtStripe {
        reference: String,
        was_issued: bool,
    },
    /// It will be sent under this key.
    Resumed {
        amount: String,
        key: String,
        is_new: bool,
    },
}

impl Decision {
    fn outcome(&self) -> &'static str {
        match self {
            Self::Refused(_) => "refused",
            Self::NotParked(_) => "not-parked",
            Self::AtStripe { was_issued, .. } => match was_issued {
                true => "completed",
                false => "at-processor",
            },
            Self::Resumed { .. } => "resumed",
        }
    }

    fn answer(&self, refund: &str) -> Answer {
        let outcome = self.outcome();
        Answer::ok(match self {
            Self::Refused(why) => {
                let status = match why {
                    Why::NotFound => StatusCode::NOT_FOUND,
                    _ => StatusCode::CONFLICT,
                };
                let (code, words) = why.told();
                let mut refused = Answer::error(status, code, words);
                refused.body["refundId"] = refund.into();
                return refused;
            }
            Self::NotParked(status) => {
                json!({ "outcome": outcome, "refundId": refund, "status": status })
            }
            Self::AtStripe { reference, .. } => json!({
                "outcome": outcome, "refundId": refund, "processorRefundReference": reference,
            }),
            Self::Resumed {
                amount,
                key,
                is_new,
            } => json!({
                "outcome": outcome, "refundId": refund, "amount": amount, "idempotencyKey": key,
                "newIdempotencyKey": is_new,
            }),
        })
    }
}

pub async fn resume(db: &Pool, stripe: &Stripe, call: Call) -> Result<Answer, Failed> {
    // Stripe is only asked, so another host may do this as long as nothing is stored.
    changes_only_databases();
    let operator = call.signed_in()?.user_id.clone();
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body).unwrap_or(Value::Null),
        Err(refused) => return Ok(refused),
    };
    let reason = js::trim(body["reason"].as_str().unwrap_or_default());
    let unfit = match reason.encode_utf16().count() {
        0 => Some(NO_REASON),
        1..=LONGEST => None,
        _ => Some(TOO_LONG),
    };
    if let Some(words) = unfit {
        let status = StatusCode::BAD_REQUEST;
        return Ok(Answer::error(status, "validation_failed", words));
    }
    let id = js::trim(call.params.get("refundId"));
    let resumer = Resumer {
        id,
        key: key_of(id),
        reason,
        operator: &operator,
        started: now(),
    };
    Ok(resumer.resume(db, stripe).await?.answer(id))
}

struct Resumer<'a> {
    id: &'a str,
    key: String,
    reason: &'a str,
    operator: &'a str,
    started: String,
}

struct Operation {
    status: String,
    /// What Stripe calls the payment.
    target: Option<String>,
    payment: Option<String>,
    key: String,
    error: Option<String>,
    created_ms: i64,
}

/// A refund, with what is told of it as it was asked for.
struct Asked {
    refund: refund::Refund,
    payment: String,
    amount: String,
    currency: Option<String>,
    order: Option<String>,
}

fn unread(stop: Stop) -> Failed {
    Failed(format!(
        "what is recorded of a refund could not be read: {stop:?}"
    ))
}

pub(crate) fn now_ms() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| {
        i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
    })
}

impl Resumer<'_> {
    async fn resume(&self, db: &Pool, stripe: &Stripe) -> Result<Decision, Failed> {
        let mut session = db.session().await?;
        let Some(Asked { payment, .. }) = self.asked(&mut session).await? else {
            return Ok(Decision::Refused(Why::NotFound));
        };
        let operation = self.operation(&mut session, OPERATION).await?;
        // One that was recorded without an operation of its own cannot go on.
        let own = operation.filter(|of| of.payment.as_ref() == Some(&payment));
        let of_payment = own.and_then(|own| {
            let target = own.target.filter(|target| !target.is_empty())?;
            Some((own.status, target))
        });
        let Some((status, target)) = of_payment else {
            let refused = Decision::Refused(Why::NotResumable);
            self.record(&mut session, &payment, &refused).await?;
            return Ok(refused);
        };
        if status != "failed" {
            return Ok(Decision::NotParked(status));
        }
        // Nobody waits for a connection meanwhile.
        drop(session);
        let held = stripe.refunds_held(&payment, self.id, &target).await;
        let held = held.inspect_err(|error| {
            tracing::warn!(
                context = NAME,
                ?error,
                "The refunds of a payment could not be read."
            );
        });

        let mut session = db.session().await?;
        session.begin().await?;
        keeping::lock(&mut session, &format!("payment:{payment}")).await?;
        let decision = self.decide(&mut session, &payment, held.ok()).await?;
        if !matches!(decision, Decision::NotParked(_)) {
            self.record(&mut session, &payment, &decision).await?;
        }
        session.commit().await?;
        Ok(decision)
    }

    /// None for a refund nobody asked for.
    async fn asked(&self, db: &mut Session) -> Result<Option<Asked>, Failed> {
        let history = read_stream(db, &refund::stream(self.id), MOST_EVENTS).await?;
        let history = facts(history);
        let Some(refund) = refund::fold(&history).map_err(unread)? else {
            return Ok(None);
        };
        let root = &history[0].payload;
        if root["refundId"] != self.id {
            return Ok(None);
        }
        let own = |value: &Value| value.as_str().map(str::to_owned);
        Ok(Some(Asked {
            refund,
            payment: own(&root["paymentId"]).ok_or_else(|| unread(Stop::Data))?,
            amount: own(&root["amount"]).ok_or_else(|| unread(Stop::Data))?,
            currency: own(&root["currencyCode"]),
            order: own(&root["orderIds"][0]).filter(|order| !order.is_empty()),
        }))
    }

    async fn operation(
        &self,
        db: &mut Session,
        statement: &str,
    ) -> Result<Option<Operation>, Failed> {
        let rows = db.query(statement, &[(&self.key, Type::TEXT)]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(Operation {
            status: column(row, 0)?,
            target: column(row, 1)?,
            payment: column(row, 2)?,
            key: column(row, 3)?,
            error: column(row, 4)?,
            created_ms: column(row, 5)?,
        }))
    }

    /// `held` is what Stripe holds of the payment, or None where it did not say.
    async fn decide(
        &self,
        db: &mut Session,
        payment: &str,
        held: Option<Vec<Held>>,
    ) -> Result<Decision, Failed> {
        let refused = |why| Ok(Decision::Refused(why));
        let Some(operation) = self.operation(db, HELD_OPERATION).await? else {
            return refused(Why::NotResumable);
        };
        if operation.status != "failed" {
            return Ok(Decision::NotParked(operation.status));
        }
        let asked = self.asked(db).await?;
        let Some(asked) = asked.filter(|asked| asked.payment == payment) else {
            return refused(Why::NotResumable);
        };
        let Some(order) = asked.order.as_deref() else {
            return refused(Why::NotResumable);
        };
        // A refund is made in the currency of its payment. In another, or in none that can be read, the answer does
        // not say what Stripe holds.
        let held = held.filter(|held| held.iter().all(|of| of.currency == asked.currency));
        let Some(held) = held else {
            return refused(Why::Unknown);
        };
        let refund = &asked.refund;
        let at = now();
        if refund.standing == Standing::Issued {
            // It is over only while Stripe still holds it.
            let reference = refund.reference();
            let reference = reference.filter(|own| held.iter().any(|of| of.reference == *own));
            let Some(reference) = reference else {
                return refused(Why::FailedAfterIssue);
            };
            waiting::is_made(db, self.id, Some(order), refund.cents, reference, &at).await?;
            return Ok(Decision::AtStripe {
                reference: reference.to_owned(),
                was_issued: true,
            });
        }
        let history = read_stream(db, &payment::stream(payment), MOST_EVENTS).await?;
        let paid = payment::fold(&facts(history)).map_err(unread)?;
        let mut own = held
            .iter()
            .filter(|of| of.refund_id.as_deref() == Some(self.id));
        if let Some(one) = own.next() {
            // Stripe holds a request once, for its part of the amount. One it refused can be there only if it was
            // sent again since, under the key it was resumed with.
            let was_refused = refund.standing == Standing::Failed && operation.key == self.key;
            let part = paid.and_then(|paid| paid.processor_part(self.id));
            if own.next().is_some() || was_refused || one.amount != part.unwrap_or(refund.cents) {
                return refused(Why::Mismatch);
            }
            let reference = &*one.reference;
            waiting::is_made(db, self.id, Some(order), refund.cents, reference, &at).await?;
            return Ok(Decision::AtStripe {
                reference: reference.to_owned(),
                was_issued: false,
            });
        }
        // Every refund Stripe holds has to be one on record here. Totals are not enough: one that was made some other
        // way can stand in for one of ours of the same amount.
        let others: Vec<payment::Held<'_>> = held
            .iter()
            .map(|of| payment::Held {
                reference: &of.reference,
                refund: of.refund_id.as_deref(),
                cents: of.amount,
            })
            .collect();
        let is_known = match &paid {
            Some(paid) => paid.knows_all(&others, self.id),
            None => others.is_empty(),
        };
        if !is_known {
            return refused(Why::Unrecorded);
        }

        // The same key is kept only while Stripe still knows it, and when it has refused neither the refund nor the
        // key itself. Otherwise a new one is safe, because there is no such refund.
        let now_ms = now_ms();
        let is_same = refund.standing == Standing::Requested
            && operation.error.as_deref() != Some(&*conflicting(self.id))
            && now_ms - keyed_ms(&self.key, &operation.key, operation.created_ms) < WINDOW_MS;
        let key = match is_same {
            true => operation.key,
            false => format!("{}:resumed:{now_ms}", self.key),
        };
        if write(db, REOPEN, &[&self.key, &key, &at]).await? == 0 {
            return Ok(Decision::NotParked("pending".into()));
        }
        write(db, DUE, &[&self.key]).await?;
        waiting::on_effect(db, waiting::RESUME, &[order, self.id, &at]).await?;
        Ok(Decision::Resumed {
            amount: asked.amount,
            key,
            is_new: !is_same,
        })
    }

    /// Who decided what, and why.
    async fn record(
        &self,
        db: &mut Session,
        payment: &str,
        decision: &Decision,
    ) -> Result<(), Failed> {
        let refused = match decision {
            Decision::Refused(why) => Some(why.told()),
            _ => None,
        };
        let status = match refused {
            Some(_) => "attention-required",
            None => "completed",
        };
        let (key, reference) = match decision {
            Decision::Resumed { key, .. } => (Some(key), None),
            Decision::AtStripe { reference, .. } => (None, Some(reference)),
            _ => (None, None),
        };
        let summary = json!({
            "refund_id": self.id,
            "payment_id": payment,
            "outcome": decision.outcome(),
            "code": refused.map(|(code, _)| code),
            "reason": refused.map(|(_, words)| words),
            "operator_user_id": self.operator,
            "operator_reason": self.reason,
            "idempotency_key": key,
            "processor_refund_reference": reference,
        });
        let (id, summary) = (create_id("rec"), summary.to_string());
        write(db, RUN, &[&id, status, &summary, &self.started, &now()]).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_was_decided_is_told_in_the_incumbent_s_order() {
        let told = |decision: Decision| {
            let answer = decision.answer("rfd_1");
            (answer.status.as_u16(), answer.body.to_string())
        };
        let at_stripe = |was_issued| Decision::AtStripe {
            reference: "re_1".into(),
            was_issued,
        };
        for (decision, status, body) in [
            (
                Decision::NotParked("pending".into()),
                200,
                r#"{"outcome":"not-parked","refundId":"rfd_1","status":"pending"}"#,
            ),
            (
                at_stripe(true),
                200,
                r#"{"outcome":"completed","refundId":"rfd_1","processorRefundReference":"re_1"}"#,
            ),
            (
                at_stripe(false),
                200,
                r#"{"outcome":"at-processor","refundId":"rfd_1","processorRefundReference":"re_1"}"#,
            ),
            (
                Decision::Resumed {
                    amount: "3.50".into(),
                    key: "k".into(),
                    is_new: true,
                },
                200,
                r#"{"outcome":"resumed","refundId":"rfd_1","amount":"3.50","idempotencyKey":"k","newIdempotencyKey":true}"#,
            ),
            (
                Decision::Refused(Why::NotFound),
                404,
                r#"{"error":{"code":"refund_not_found","message":"No refund is recorded for this refund id."},"refundId":"rfd_1"}"#,
            ),
        ] {
            assert_eq!(told(decision), (status, body.to_owned()));
        }
        for why in Why::ALL {
            let status = if why == Why::NotFound { 404 } else { 409 };
            assert_eq!(told(Decision::Refused(why)).0, status, "{why:?}");
        }
    }
}
