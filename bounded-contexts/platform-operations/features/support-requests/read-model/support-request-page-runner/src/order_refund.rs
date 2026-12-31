//! `getSupportOrderRefundBasis` of `read-model/order-refund.ts`: what the buyer
//! paid for an order and what of it went back, for whoever decides on a refund.
use crate::Stop;
use crate::deadlines::{Basis, cents};
use serde_json::Value;

/// `getSupportOrderRefundBasis`: what the buyer paid for an order and what was
/// refunded, and whether the rows can miss an amount. One statement, so the rows
/// and their state are read together.
pub const REFUND_BASIS: &str = "SELECT
       source.line_ids,
       source.item_subtotal_amount::text AS item_subtotal_amount,
       source.sales_tax_amount::text AS sales_tax_amount,
       COALESCE(source.taxable_amount, source.item_subtotal_amount)::text AS taxable_amount,
       COALESCE(payment.paid_amount, source.total_amount)::text AS paid_amount,
       COALESCE(payment.refunded_amount, 0)::numeric(12,2)::text AS refunded_amount,
       source.order_id IS NULL
       OR (NOT EXISTS (
    SELECT 1
    FROM event_projection_group_generations AS generation
    WHERE generation.target_context_name = $2
      AND generation.projection_name = $3
      AND generation.state = 'active'
  ) OR EXISTS (
    SELECT 1
    FROM unnest($4::text[]) AS requested(checkpoint_key)
    LEFT JOIN event_subscription_checkpoints AS checkpoint
      ON checkpoint.checkpoint_key = requested.checkpoint_key
    LEFT JOIN event_projection_recovery_markers AS recovery
      ON recovery.projection_kind = 'subscription'
     AND recovery.projection_key = requested.checkpoint_key
    WHERE CASE
      WHEN checkpoint.last_global_position > 0
        THEN recovery.last_global_position IS NULL OR recovery.last_global_position < checkpoint.last_global_position
      ELSE recovery.last_global_position IS NULL AND (
      SELECT application.updated_at
      FROM event_subscription_applications AS application
      WHERE application.projection_key = requested.checkpoint_key AND application.status = 'applied'
      ORDER BY application.updated_at
      LIMIT 1
    ) IS NOT NULL
    END
  ))
       OR EXISTS (
         SELECT 1
         FROM event_projection_blocked_streams AS stopped
         WHERE stopped.projection_key = ANY($4::text[])
           AND stopped.state IN ('blocked', 'retrying')
           AND (
             stopped.stream_id = 'ordering.order-' || $1
             OR stopped.stream_id IN (
               SELECT 'payments.payment-' || known.payment_id
               FROM support_order_refund_payments AS known
               WHERE known.order_id = $1
             )
           )
       ) AS refund_unknown
     FROM (SELECT 1) AS one
     LEFT JOIN support_order_refund_sources AS source ON source.order_id = $1
     LEFT JOIN LATERAL (
       SELECT candidate.paid_amount, candidate.refunded_amount
       FROM support_order_refund_payments AS candidate
       WHERE candidate.order_id = $1 AND candidate.captured_at IS NOT NULL
       ORDER BY candidate.captured_at DESC, candidate.payment_id DESC
       LIMIT 1
     ) AS payment ON true";

/// `orderRefundSourceProjection`, which the TypeScript worker runs, and its
/// checkpoints.
pub const REFUND_SOURCE: &str = "support-order-refund-source-projection";
pub const REFUND_CHECKPOINTS: [&str; 2] = [
    "support-order-refund-source-projection:ordering:v1",
    "support-order-refund-source-projection:payments:v1",
];

/// What the read answers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Paid {
    /// The rows can miss an amount.
    Unknown,
    /// The order's own events are too old to say.
    Unrecorded,
    Known(Basis),
}

impl Paid {
    /// What the columns of `REFUND_BASIS` say: its last, its first and the five
    /// amounts between them.
    pub fn of(
        is_unknown: bool,
        lines: Option<Value>,
        amounts: [Option<&str>; 5],
    ) -> Result<Self, Stop> {
        if is_unknown {
            return Ok(Self::Unknown);
        }
        let lines: Vec<String> = match lines {
            None => Vec::new(),
            Some(lines) => serde_json::from_value(lines).map_err(|_| Stop::Data)?,
        };
        let [
            Some(items),
            Some(tax),
            Some(taxable),
            Some(paid),
            Some(refunded),
        ] = amounts
        else {
            return Ok(Self::Unrecorded);
        };
        if lines.is_empty() {
            return Ok(Self::Unrecorded);
        }
        let cents = |text| cents(text).ok_or(Stop::Poison);
        Ok(Self::Known(Basis {
            lines,
            items: cents(items)?,
            tax: cents(tax)?,
            taxable: cents(taxable)?,
            paid: cents(paid)?,
            refunded: cents(refunded)?,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_refund_is_known_only_where_the_order_says_everything() {
        let all = ["10.00", "1.00", "10.00", "14.00", "0.00"].map(Some);
        let lines = || Some(json!(["oli_1"]));
        assert_eq!(Paid::of(true, None, [None; 5]), Ok(Paid::Unknown));
        assert_eq!(Paid::of(true, lines(), all), Ok(Paid::Unknown));
        assert_eq!(Paid::of(false, None, all), Ok(Paid::Unrecorded));
        assert_eq!(Paid::of(false, Some(json!([])), all), Ok(Paid::Unrecorded));
        for at in 0..5 {
            let mut some = all;
            some[at] = None;
            assert_eq!(Paid::of(false, lines(), some), Ok(Paid::Unrecorded));
        }
        let known = Basis {
            lines: vec!["oli_1".into()],
            items: 1000,
            tax: 100,
            taxable: 1000,
            paid: 1400,
            refunded: 0,
        };
        assert_eq!(Paid::of(false, lines(), all), Ok(Paid::Known(known)));
        assert_eq!(Paid::of(false, Some(json!("a")), all), Err(Stop::Data));
        let odd = [Some("-1.00"); 5];
        assert_eq!(Paid::of(false, lines(), odd), Err(Stop::Poison));
    }
}
