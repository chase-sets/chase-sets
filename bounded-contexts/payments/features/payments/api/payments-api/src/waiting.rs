//! What waits until a refund is made: the effect that asked for it, in one of two tables, and the operation that sends
//! it to Stripe. A refund belongs to one effect at most. The statements of `refund-effect-retry.ts` and `queries.ts`
//! that both Stripe's reports and an operator change them with.

use chase_sets_api_mounts::money;
use chase_sets_event_store::{DbError, Param, Session, Type};

/// The same statement for each table of effects that reserve a refund.
macro_rules! effects {
    ($after:literal) => {
        [
            concat!("UPDATE payments_order_cancellation_refund_effects", $after),
            concat!("UPDATE payments_support_refund_effects", $after),
        ]
    };
}

/// `recordRefundEffectAtProcessor`
pub const AT_STRIPE: [&str; 2] = effects!(
    "
SET requested_amount = $3::text::numeric,
    status = 'refund-requested',
    failure_message = NULL,
    updated_at = $4::text::timestamptz
WHERE order_id = $1
  AND refund_id = $2
  AND status IN ('processing', 'manual-review')"
);

/// `parkRefundEffectFailedAtProcessor`
pub const PARK: [&str; 2] = effects!(
    "
SET status = 'manual-review',
    failure_message = $3,
    updated_at = $4::text::timestamptz
WHERE order_id = $1
  AND refund_id = $2
  AND status IN ('processing', 'refund-requested')"
);

/// `resumeParkedRefundEffect`
pub const RESUME: [&str; 2] = effects!(
    "
SET status = 'processing',
    failure_message = NULL,
    updated_at = $3::text::timestamptz
WHERE order_id = $1
  AND refund_id = $2
  AND status = 'manual-review'"
);

/// `completeRefundEffectOperation`
pub const COMPLETE: &str = "\
UPDATE payments_provider_operations
SET status = 'succeeded',
    provider_object_reference = $2,
    error_message = NULL,
    completed_at = $3::text::timestamptz,
    updated_at = $3::text::timestamptz
WHERE operation_key = $1
  AND operation_kind = 'refund-effect'
  AND status IN ('pending', 'failed')";

/// The operation that sends a refund to Stripe, which is also its first key there.
pub fn key_of(refund: &str) -> String {
    format!("payments:refund:{refund}")
}

/// Runs a statement that takes nothing but text.
pub async fn write(db: &mut Session, statement: &str, values: &[&str]) -> Result<u64, DbError> {
    let of: Vec<Param<'_>> = values
        .iter()
        .map(|value| -> Param<'_> { (value, Type::TEXT) })
        .collect();
    db.execute(statement, &of).await
}

pub async fn on_effect(
    db: &mut Session,
    statements: [&str; 2],
    values: &[&str],
) -> Result<(), DbError> {
    for statement in statements {
        write(db, statement, values).await?;
    }
    Ok(())
}

/// Nothing waits any more for a refund that Stripe has made as `reference`, whether it was being sent or was parked.
pub async fn is_made(
    db: &mut Session,
    refund: &str,
    order: Option<&str>,
    cents: i64,
    reference: &str,
    at: &str,
) -> Result<(), DbError> {
    if let Some(order) = order {
        let amount = money::amount(cents);
        on_effect(db, AT_STRIPE, &[order, refund, &amount, at]).await?;
    }
    write(db, COMPLETE, &[&key_of(refund), reference, at]).await?;
    Ok(())
}
