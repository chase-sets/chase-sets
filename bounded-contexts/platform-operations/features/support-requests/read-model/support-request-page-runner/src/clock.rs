//! When a seller's answer to a case is due: `seller-response-clock.ts`.

/// `sellerResponseDueSql`: the stored date, moved by the time a payment dispute held the unshipped order, or
/// `infinity` while one does. Only a case about a parcel that never arrived has such a hold. The stored date stays.
macro_rules! due {
    () => {
        "(CASE
      WHEN support_request_pages.flow_type <> 'product-not-received' THEN support_request_pages.seller_response_due_at
      ELSE (
        SELECT CASE
            WHEN held.held_now THEN 'infinity'::timestamptz
            ELSE support_request_pages.seller_response_due_at + COALESCE(
              (SELECT SUM(upper(part) - lower(part)) FROM unnest(held.past) AS part), interval '0')
          END
        FROM (
          SELECT bool_or(period.until IS NULL) AS held_now,
                 range_agg(tstzrange(period.since, period.until)) FILTER (WHERE period.until > period.since) AS past
          FROM (
            SELECT GREATEST(dispute.disputed_at, support_request_pages.opened_at) AS since,
                   LEAST(
                     CASE WHEN dispute.state = 'won' THEN dispute.ended_at END,
                     source_order.cancelled_at,
                     (SELECT MIN(LEAST(shipment.dispatched_at, shipment.delivered_at, shipment.returned_at))
                      FROM support_shipment_sources AS shipment
                      WHERE shipment.order_id = dispute.order_id)
                   ) AS until
            FROM support_payment_dispute_sources AS dispute
            LEFT JOIN support_order_sources AS source_order ON source_order.order_id = dispute.order_id
            WHERE dispute.order_id = support_request_pages.order_id
              AND dispute.disputed_at IS NOT NULL
          ) AS period
        ) AS held
      )
    END)"
    };
}

/// `sellerResponseStartSql`: when the case was opened, moved by the same time.
macro_rules! start {
    () => {
        concat!(
            "(support_request_pages.opened_at
      + (",
            $crate::clock::due!(),
            " - support_request_pages.seller_response_due_at))"
        )
    };
}

pub(crate) use {due, start};

/// When the answer is due, of a row of `support_request_pages`.
pub const DUE: &str = due!();

#[cfg(test)]
mod tests {
    #[test]
    fn the_clock_is_the_incumbent_text() {
        let incumbent = include_str!("../../seller-response-clock.ts").replace("\r\n", "\n");
        let due = super::DUE;
        assert!(incumbent.contains(&format!("export const sellerResponseDueSql = `{due}`;\n")));
        let incumbent = incumbent.replace("${sellerResponseDueSql}", due);
        let start = start!();
        assert!(incumbent.contains(&format!(
            "export const sellerResponseStartSql = `{start}`;\n"
        )));
    }
}
