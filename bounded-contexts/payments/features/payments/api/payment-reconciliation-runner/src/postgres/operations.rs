//! What else was asked of Stripe for a payment, and whose end nobody has recorded
//! (`listPaymentProviderOperationsNeedingReconciliation`, `reconcileProviderOperation`).
use super::{
    ASKING, Error, Fault, Handler, Held, PAYMENTS, Reach, Tally, now,
    payments::{Applied, apply},
    record_key,
};
use crate::{
    Reason,
    reason::{EFFECT, reason},
};
use chase_sets_stripe::payments::Outcome;
use serde_json::{Value, json};

const FRAUD_REFUND: &str = "early-fraud-refund";
const REFUND: &str = "refund-effect";
const DETACHMENT: &str = "revoked-grant-detach";

/// Those that were looked at longest ago go first, so one that never ends keeps none waiting.
pub(crate) const LIST: &str = "SELECT operation.operation_key
     FROM payments_provider_operations AS operation
     LEFT JOIN payments_work_claims AS claim ON claim.entity_id = operation.operation_key
       AND claim.work_kind = CASE WHEN operation.operation_kind IN ('early-fraud-refund', 'revoked-grant-detach', 'refund-effect')
         THEN 'payment-webhook-effect' ELSE 'payment-provider-operation-reconciliation' END
     WHERE operation.status = 'pending'
       AND (operation.creation_protocol IS NULL
         OR (operation.creation_protocol = 'reserve-before-send'
           AND operation.operation_kind IN ('early-fraud-refund', 'revoked-grant-detach', 'refund-effect')))
       AND (operation.operation_kind IN ('early-fraud-refund', 'revoked-grant-detach', 'refund-effect')
         OR operation.updated_at < now() - interval '15 minutes')
       AND (claim.entity_id IS NULL OR claim.claim_expires_at <= now()
         OR (claim.work_kind <> 'payment-webhook-effect' AND claim.owner_id = $1))
     ORDER BY claim.updated_at NULLS FIRST, operation.updated_at, operation.operation_key LIMIT 100";
/// The claim of one that is still pending, and when it was recorded, in milliseconds.
pub(crate) const CLAIM: &str = "WITH claimed AS (
       INSERT INTO payments_work_claims (work_kind, entity_id, owner_id, claim_expires_at, attempts, updated_at)
       SELECT CASE WHEN operation_kind IN ('early-fraud-refund', 'revoked-grant-detach', 'refund-effect')
           THEN 'payment-webhook-effect' ELSE 'payment-provider-operation-reconciliation' END,
         operation_key, $2, now() + interval '120 seconds', 1, now()
       FROM payments_provider_operations
       WHERE operation_key = $1 AND status = 'pending'
         AND (creation_protocol IS NULL
           OR (creation_protocol = 'reserve-before-send' AND operation_kind IN ('early-fraud-refund', 'revoked-grant-detach', 'refund-effect')))
       ON CONFLICT (work_kind, entity_id) DO UPDATE SET
         owner_id = EXCLUDED.owner_id,
         claim_expires_at = EXCLUDED.claim_expires_at,
         attempts = payments_work_claims.attempts + 1,
         updated_at = EXCLUDED.updated_at
       WHERE payments_work_claims.claim_expires_at <= now()
          OR (payments_work_claims.work_kind <> 'payment-webhook-effect'
              AND payments_work_claims.owner_id = EXCLUDED.owner_id)
       RETURNING entity_id
     )
     SELECT operation_kind, account_id, payment_id, idempotency_key, provider_object_reference,
       floor(extract(epoch FROM created_at) * 1000)::bigint
     FROM payments_provider_operations WHERE operation_key IN (SELECT entity_id FROM claimed)";
/// `recordPaymentProviderOperationSucceeded`: one that is reserved before it is sent ends once.
pub(crate) const SUCCEED: &str = "UPDATE payments_provider_operations
     SET status = 'succeeded',
         provider_object_reference = $2,
         error_message = NULL,
         completed_at = $3::text::timestamptz,
         updated_at = $3::text::timestamptz
     WHERE operation_key = $1
       AND (status = 'pending' OR operation_kind NOT IN ('early-fraud-refund', 'revoked-grant-detach', 'refund-effect'))";
/// `recordPaymentProviderOperationFailed`.
pub(crate) const FAIL: &str = "UPDATE payments_provider_operations
     SET status = 'failed',
         error_message = $2,
         completed_at = $3::text::timestamptz,
         updated_at = $3::text::timestamptz
     WHERE operation_key = $1
       AND status = 'pending'";

const NO_PAYMENT: Reason = reason(
    "operation-without-payment",
    "Provider operation is missing a local payment id.",
);
/// How its payment stands says nothing of such an operation.
const UNCONFIRMED: Reason = reason(
    "operation-unconfirmed",
    "Provider operation is not confirmed and cannot be settled from the payment.",
);
const NO_RESULT: Reason = reason(
    "no-result",
    "Provider payment lookup returned no support-safe result for an existing local payment.",
);
const ADOPT: Reason = reason(
    "payment-unrecorded",
    "Provider payment exists but the local payment aggregate is missing; manual adoption is required to avoid reconstructing money facts from provider metadata.",
);
pub(super) const NO_TARGET: Reason = reason("operation-without-target", EFFECT);
const STILL_ATTACHED: Reason = reason("still-attached", EFFECT);

/// An operation this pass has claimed.
pub(super) struct Operation {
    pub key: String,
    kind: String,
    account: Option<String>,
    pub payment: Option<String>,
    pub idempotency_key: String,
    /// What Stripe calls the thing it is done to, when that was known beforehand.
    pub target: Option<String>,
    /// When it was recorded, in milliseconds.
    pub created_ms: i64,
}

/// How an operation was left.
#[derive(Default)]
pub(super) struct Left {
    /// Whether it is over.
    over: bool,
    /// Whether something was recorded of its payment.
    repaired: bool,
    /// What an operator has to look at.
    why: Option<Reason>,
    /// In words of its own, when the reason's do not say enough.
    words: Option<String>,
}

impl Left {
    pub(super) fn over(why: Option<Reason>) -> Self {
        Self {
            over: true,
            why,
            ..Self::default()
        }
    }

    /// It is over for this job, and waits for an operator.
    pub(super) fn parked(why: Reason, words: String) -> Self {
        Self {
            words: Some(words),
            ..Self::over(Some(why))
        }
    }
}

/// The operations that an operator is told of.
pub(super) async fn settle(
    reach: &mut Reach<'_, '_>,
    owner: &str,
    tally: &mut Tally,
) -> Result<Vec<String>, Error> {
    let list = async |handler: &mut Handler<'_>| {
        let list = handler.prepare(LIST).await?;
        let rows = handler.query(&list, &[&owner]).await?;
        rows.iter()
            .map(|row| row.try_get(0).map_err(|_| Error::State))
            .collect::<Result<Vec<String>, Error>>()
    };
    let due = reach.steps.on(PAYMENTS, list).await?;
    tally.due += due.len() as u64;
    let mut reported = Vec::new();
    for (started, key) in due.iter().enumerate() {
        if !reach.starts(started, ASKING) {
            break;
        }
        let claim = async |handler: &mut Handler<'_>| {
            let claim = handler.prepare(CLAIM).await?;
            let rows = handler.query(&claim, &[&key, &owner]).await?;
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            let of = |at| row.try_get(at).map_err(|_| Error::State);
            Ok(Some(Operation {
                key: key.clone(),
                kind: row.try_get(0).map_err(|_| Error::State)?,
                account: of(1)?,
                payment: of(2)?,
                idempotency_key: row.try_get(3).map_err(|_| Error::State)?,
                target: of(4)?,
                created_ms: row.try_get(5).map_err(|_| Error::State)?,
            }))
        };
        // It is another's by now, or over.
        let Some(operation) = reach.steps.on(PAYMENTS, claim).await? else {
            continue;
        };
        tally.operations += 1;
        let mut told = json!({ "kind": "provider-operation", "operation_key": key });
        match operation.reconcile(reach, &mut told).await {
            Ok(left) => {
                tally.resolved += u64::from(left.over);
                tally.repaired += u64::from(left.repaired);
                let Some(reason) = left.why else {
                    tally.done(left.over);
                    continue;
                };
                let words = left.words.unwrap_or_else(|| reason.words.to_owned());
                tally.tell_in(key, told, reason, words);
            }
            Err(Fault::Left(reason)) => tally.tell(key, told, reason),
            Err(Fault::Ends(error)) => return Err(error),
        }
        reported.push(key.clone());
    }
    Ok(reported)
}

impl Operation {
    /// `told` learns which payment it is of, and how that stands at Stripe.
    async fn reconcile(&self, reach: &mut Reach<'_, '_>, told: &mut Value) -> Result<Left, Fault> {
        match self.kind.as_str() {
            REFUND => return self.effect(reach).await.map_err(|fault| fault.said(EFFECT)),
            FRAUD_REFUND => return self.refund(reach).await.map_err(|fault| fault.said(EFFECT)),
            DETACHMENT => return self.detach(reach).await.map_err(|fault| fault.said(EFFECT)),
            _ => {}
        }
        let payment = self.payment.as_deref().map(str::trim);
        let Some(payment) = payment.filter(|payment| !payment.is_empty()) else {
            let words = "Provider operation is missing the local payment id needed for support-safe reconciliation.";
            self.fail(reach, words).await?;
            return Ok(Left::over(Some(NO_PAYMENT)));
        };
        told["payment_id"] = payment.into();
        if !matches!(
            self.kind.as_str(),
            "payment-session-create" | "balance-credit-capture"
        ) {
            return Err(Fault::Left(UNCONFIRMED));
        }
        let read = async |handler: &mut Handler<'_>| Held::read(handler, payment).await;
        match reach.on(read).await? {
            Some(held) => self.settle_by(reach, &held, told).await,
            None => self.look_up(reach, payment, told).await,
        }
    }

    /// Settles it, and its payment with it, by how the payment stands at Stripe.
    async fn settle_by(
        &self,
        reach: &mut Reach<'_, '_>,
        held: &Held,
        told: &mut Value,
    ) -> Result<Left, Fault> {
        let payment = &held.payment;
        let Some(reference) = payment.reference() else {
            return Ok(Left::default());
        };
        if payment.by_credit() {
            self.succeed(reach, reference).await?;
            return Ok(Left::over(None));
        }
        told["processor_payment_reference"] = reference.into();
        let seen = reach.ask(async |stripe| stripe.standing(reference).await);
        let seen = seen.await?.ok_or(Fault::Left(NO_RESULT))?;
        let (id, at) = (payment.id(), now()?);
        // What another payment, or one of another amount, says of this one is nothing.
        let settle = async |handler: &mut Handler<'_>| {
            let applied = apply(handler, id, &seen, &at).await?;
            if !applied.other {
                self.close(handler, &seen.reference, &at).await?;
                self.keep_key(handler, &seen.reference, &at).await?;
            }
            Ok(Ok(applied))
        };
        let Applied {
            repaired,
            other,
            left,
        } = reach.on(settle).await?;
        told["kind"] = "payment".into();
        told["provider_status"] = seen.status.as_str().into();
        if let Some(told) = told.as_object_mut() {
            told.remove("operation_key");
        }
        Ok(Left {
            over: !other,
            repaired,
            why: left,
            words: None,
        })
    }

    /// Finds out whether Stripe made a payment that nobody recorded.
    async fn look_up(
        &self,
        reach: &mut Reach<'_, '_>,
        payment: &str,
        told: &mut Value,
    ) -> Result<Left, Fault> {
        let found = reach.ask(async |stripe| stripe.standing_for(payment).await);
        let words = match found.await? {
            None => "Provider payment was not found by support-safe reconciliation lookup.",
            Some(seen) => match seen.outcome {
                Outcome::Failed => {
                    "Provider payment was failed before the local payment was recorded."
                }
                Outcome::Cancelled => {
                    "Provider payment was cancelled before the local payment was recorded."
                }
                _ => {
                    let at = now()?;
                    let adopt = async |handler: &mut Handler<'_>| {
                        self.close(handler, &seen.reference, &at).await?;
                        self.keep_key(handler, &seen.reference, &at).await.map(Ok)
                    };
                    reach.on(adopt).await?;
                    told["processor_payment_reference"] = seen.reference.as_str().into();
                    told["provider_status"] = seen.status.as_str().into();
                    return Ok(Left::over(Some(ADOPT)));
                }
            },
        };
        self.fail(reach, words).await?;
        Ok(Left::over(None))
    }

    /// Takes a saved payment method from its customer, whose agent may no longer use it.
    async fn detach(&self, reach: &mut Reach<'_, '_>) -> Result<Left, Fault> {
        let method = self.target.as_deref().ok_or(Fault::Left(NO_TARGET))?;
        if reach
            .ask(async |stripe| stripe.attached(method).await)
            .await?
        {
            let detach = async |stripe: &chase_sets_stripe::Stripe| {
                stripe.detach(method, Some(&self.idempotency_key)).await
            };
            if reach.order(detach).await?? {
                return Err(Fault::Left(STILL_ATTACHED));
            }
        }
        self.succeed(reach, method).await?;
        Ok(Left::over(None))
    }

    pub(super) async fn close(
        &self,
        handler: &Handler<'_>,
        reference: &str,
        at: &str,
    ) -> Result<(), Error> {
        let succeed = handler.prepare(SUCCEED).await?;
        handler
            .execute(&succeed, &[&self.key, &reference, &at])
            .await
            .map(drop)
    }

    async fn keep_key(
        &self,
        handler: &Handler<'_>,
        reference: &str,
        at: &str,
    ) -> Result<(), Error> {
        let (operation, account) = ([&*self.key, &*self.kind], self.account.as_deref());
        record_key(
            handler,
            operation,
            account,
            reference,
            &self.idempotency_key,
            at,
        )
        .await
    }

    /// It came to `reference`, which Stripe says and nobody can change.
    pub(super) async fn succeed(
        &self,
        reach: &mut Reach<'_, '_>,
        reference: &str,
    ) -> Result<(), Fault> {
        let at = now()?;
        let close =
            async |handler: &mut Handler<'_>| self.close(handler, reference, &at).await.map(Ok);
        reach.keep(close).await
    }

    pub(super) async fn fail(&self, reach: &mut Reach<'_, '_>, words: &str) -> Result<(), Fault> {
        let at = now()?;
        let fail = async |handler: &mut Handler<'_>| self.end(handler, words, &at).await.map(Ok);
        reach.on(fail).await
    }

    pub(super) async fn end(
        &self,
        handler: &Handler<'_>,
        words: &str,
        at: &str,
    ) -> Result<(), Error> {
        let fail = handler.prepare(FAIL).await?;
        handler
            .execute(&fail, &[&self.key, &words, &at])
            .await
            .map(drop)
    }
}
