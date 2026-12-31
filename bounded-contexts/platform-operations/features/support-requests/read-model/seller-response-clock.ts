/**
 * When the seller's answer to a case is due, or `infinity` while the clock stands still. That happens only in a case
 * about a parcel that never arrived, while a payment dispute holds the unshipped order: the seller may not ship then.
 * The hold starts with the dispute and ends when the dispute is won, the order is cancelled or the parcel leaves. The
 * time that was left then goes on. The stored due date never changes.
 */
export const sellerResponseDueSql = `(CASE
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
    END)`;

/** When the case was opened, moved by the time its clock stood still, so that half of the window is half of the window. */
export const sellerResponseStartSql = `(support_request_pages.opened_at
      + (${sellerResponseDueSql} - support_request_pages.seller_response_due_at))`;
