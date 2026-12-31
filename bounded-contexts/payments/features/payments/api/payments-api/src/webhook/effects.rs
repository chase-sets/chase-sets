//! What Stripe is asked for at once when a delivery is stored: `tryWebhookProviderOperation` and
//! `submitWebhookProviderOperation`. What does not come about here is left to the reconciliation of payments, which asks
//! with the same key.

use super::Trouble;
use chase_sets_event_store::{Param, Pool, Type, column, create_id, now};
use chase_sets_payments_payment_outcome_runner::refund::Unmade;
use chase_sets_stripe::{Stripe, refunds::NewRefund};

/// `listPaymentProviderOperationsNeedingReconciliation` for one operation of a delivery.
const CLAIM: &str = "\
WITH candidates AS (
  SELECT operation_key
  FROM payments_provider_operations AS operation
  WHERE status = 'pending'
    AND (creation_protocol IS NULL OR creation_protocol = 'reserve-before-send')
    AND operation_key = $1
    AND operation_kind = $3
    AND NOT EXISTS (
      SELECT 1 FROM payments_work_claims AS claim
      WHERE claim.work_kind = 'payment-webhook-effect' AND claim.entity_id = operation.operation_key
        AND claim.claim_expires_at > now()
    )
),
claimed AS (
  INSERT INTO payments_work_claims (work_kind, entity_id, owner_id, claim_expires_at, attempts, updated_at)
  SELECT 'payment-webhook-effect', operation_key, $2, now() + interval '120 seconds', 1, now()
  FROM candidates
  ON CONFLICT (work_kind, entity_id)
  DO UPDATE SET
    owner_id = EXCLUDED.owner_id,
    claim_expires_at = EXCLUDED.claim_expires_at,
    attempts = payments_work_claims.attempts + 1,
    updated_at = EXCLUDED.updated_at
  WHERE payments_work_claims.claim_expires_at <= now()
  RETURNING entity_id
)
SELECT provider_object_reference, idempotency_key
FROM payments_provider_operations
WHERE operation_key IN (SELECT entity_id FROM claimed)";

const SUCCEED: &str = "\
UPDATE payments_provider_operations
SET status = 'succeeded',
    provider_object_reference = $2,
    error_message = NULL,
    completed_at = $3::text::timestamptz,
    updated_at = $3::text::timestamptz
WHERE operation_key = $1
  AND status = 'pending'";

/// `enqueueWebhookProviderOperation` keeps one of these under its key, in the transaction of the delivery.
#[derive(Debug)]
pub(crate) enum Effect {
    /// Takes the method of a revoked grant from its customer.
    Detach { key: String },
    /// Gives back what is left of a payment that Stripe warned was a fraud.
    Refund { key: String, wanted: Wanted },
}

/// A refund as it was reserved.
#[derive(Debug)]
pub(crate) struct Wanted {
    pub refund: String,
    pub payment: String,
    pub orders: Vec<String>,
    /// What Stripe gives back of it.
    pub cents: i64,
    pub reason: String,
}

impl Effect {
    fn key(&self) -> &str {
        match self {
            Self::Detach { key } | Self::Refund { key, .. } => key,
        }
    }

    pub(super) fn kind(&self) -> &'static str {
        match self {
            Self::Detach { .. } => "revoked-grant-detach",
            Self::Refund { .. } => "early-fraud-refund",
        }
    }
}

/// Without an error: what fails is logged, and done later.
pub(crate) async fn attempt(db: &Pool, stripe: &Stripe, effect: &Effect) {
    if let Err(trouble) = attempted(db, stripe, effect).await {
        tracing::warn!(
            r#type = "payments.webhook-operation.left",
            operation = effect.kind(),
            reason = %trouble.why(),
            "What a report from Stripe asks for is still to be done."
        );
    }
}

async fn attempted(db: &Pool, stripe: &Stripe, effect: &Effect) -> Result<(), Trouble> {
    let of: [Param<'_>; 3] = [
        (&effect.key(), Type::TEXT),
        (&create_id("claim"), Type::TEXT),
        (&effect.kind(), Type::TEXT),
    ];
    let claimed = db.session().await?.query(CLAIM, &of).await?;
    let Some(row) = claimed.first() else {
        return Ok(());
    };
    let (target, wire_key): (String, String) = (column(row, 0)?, column(row, 1)?);
    // Nobody waits for a connection meanwhile.
    let reference = match effect {
        Effect::Detach { .. } => {
            if stripe.attached(&target).await? {
                stripe.detach(&target, Some(&wire_key)).await?;
            }
            target
        }
        Effect::Refund { wanted, .. } => wanted.sent(stripe, target, &wire_key).await?,
    };
    let of: [Param<'_>; 3] = [
        (&effect.key(), Type::TEXT),
        (&reference, Type::TEXT),
        (&now(), Type::TEXT),
    ];
    db.session().await?.execute(SUCCEED, &of).await?;
    Ok(())
}

impl Wanted {
    /// Has Stripe make it, and what Stripe calls it. The operation is as old as the delivery, so its key is still good.
    async fn sent(&self, stripe: &Stripe, target: String, key: &str) -> Result<String, Trouble> {
        let intent = if target.starts_with("cs_") {
            let intent = stripe.intent_of(&target).await?;
            intent.ok_or_else(|| Trouble::of("a Checkout Session has no payment intent"))?
        } else {
            target
        };
        let orders: Vec<&str> = self.orders.iter().map(String::as_str).collect();
        let refund = NewRefund {
            intent: &intent,
            payment_id: &self.payment,
            refund_id: &self.refund,
            order_ids: &orders,
            amount: self.cents,
            reason: &self.reason,
            purpose: None,
            idempotency_key: key,
        };
        let made = stripe.refund(&refund).await;
        let made = made.map_err(|unmade| Trouble::Provider(Unmade::from(unmade).code().into()))?;
        Ok(made.reference)
    }
}
