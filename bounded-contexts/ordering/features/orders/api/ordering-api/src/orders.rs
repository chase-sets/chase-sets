//! Purchases and sales: `route.ts`, `queries.ts` and the reads of `runtime.ts` behind them.

use crate::{Row, USUAL, counted, echoed, not_found, page, review};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_public_gallery::{Base, gallery};
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashSet;

/// `baseOrderSelect`
macro_rules! order {
    ($($rest:literal),+) => {
        concat!("\
SELECT
  page.order_id,
  page.display_reference,
  page.source_type,
  page.source_reference_id,
  page.buyer_account_id,
  buyer.display_name AS buyer_display_name,
  page.seller_account_id,
  seller.display_name AS seller_display_name,
  page.shipping_option,
  page.item_subtotal_amount::text AS item_subtotal_amount,
  page.shipping_base_amount::text AS shipping_base_amount,
  page.shipping_discount_amount::text AS shipping_discount_amount,
  page.shipping_allowance_amount::text AS shipping_allowance_amount,
  page.shipping_overage_amount::text AS shipping_overage_amount,
  page.protection_amount::text AS protection_amount,
  page.protection_allowance_amount::text AS protection_allowance_amount,
  page.protection_overage_amount::text AS protection_overage_amount,
  page.shipping_charge_amount::text AS shipping_charge_amount,
  page.sales_tax_amount::text AS sales_tax_amount,
  page.taxable_amount::text AS taxable_amount,
  page.tax_jurisdiction_country,
  page.tax_jurisdiction_state,
  page.tax_rate_bps,
  page.tax_provider_name,
  page.tax_provider_quote_reference,
  page.tax_quoted_at,
  page.total_amount::text AS total_amount,
  page.marketplace_sales_fee_amount::text AS marketplace_sales_fee_amount,
  page.seller_net_amount::text AS seller_net_amount,
  page.seller_item_net_amount::text AS seller_item_net_amount,
  page.seller_payout_amount::text AS seller_payout_amount,
  page.shipping_allowance_percentage_bps,
  page.terms_schedule_id,
  page.terms_agreement_id,
  page.terms_resolved_at,
  page.shipping_destination_snapshot,
  page.shipping_origin_snapshot,
  page.status,
  page.pending_payment_at,
  COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at) AS payment_deadline_at,
  COALESCE(payment_deadline.payment_deadline_policy, page.payment_deadline_policy) AS payment_deadline_policy,
  page.created_at,
  page.updated_at,
  page.cancelled_at,
  page.cancellation_reason,
  page.ready_for_fulfillment_at,
  CASE
    WHEN page.status IN ('pending-payment', 'pending-reservation')
      AND payment_deadline.payment_id IS NOT NULL
      AND payment_deadline.terminal_failure_at IS NULL
    THEN false
    WHEN page.status IN ('pending-payment', 'pending-reservation') THEN true
    WHEN page.status = 'ready-for-fulfillment'
      AND fulfillment.shipment_status = 'awaiting-package'
      AND fulfillment.package_status = 'awaiting-package'
      AND fulfillment.package_prepared_at IS NULL
      AND fulfillment.cancelled_at IS NULL
    THEN true
    ELSE false
  END AS self_service_cancellation_available,
  CASE
    WHEN page.status = 'cancelled' THEN 'already-cancelled'
    WHEN page.status IN ('pending-payment', 'pending-reservation')
      AND payment_deadline.payment_id IS NOT NULL
      AND payment_deadline.terminal_failure_at IS NULL
    THEN 'payment-unresolved'
    WHEN page.status IN ('pending-payment', 'pending-reservation') THEN NULL
    WHEN page.status = 'ready-for-fulfillment'
      AND fulfillment.shipment_status = 'awaiting-package'
      AND fulfillment.package_status = 'awaiting-package'
      AND fulfillment.package_prepared_at IS NULL
      AND fulfillment.cancelled_at IS NULL
    THEN NULL
    WHEN page.status = 'ready-for-fulfillment' AND fulfillment.order_id IS NULL THEN 'fulfillment-pending'
    WHEN page.status = 'ready-for-fulfillment' AND fulfillment.cancelled_at IS NOT NULL THEN 'shipment-cancelled'
    WHEN page.status = 'ready-for-fulfillment' THEN 'fulfillment-started'
    ELSE 'payment-pending'
  END AS cancellation_unavailable_reason,
  dispute.state AS payment_dispute_state,
  dispute.opened_at AS payment_dispute_opened_at,
  dispute.ended_at AS payment_dispute_ended_at,
  COALESCE(line_stats.line_count, 0) AS line_count,
  COALESCE(line_stats.total_quantity, 0) AS total_quantity,
  COALESCE(line_stats.item_titles, ARRAY[]::text[]) AS item_titles
FROM ordering_order_pages AS page
LEFT JOIN ordering_account_pages AS buyer
  ON buyer.account_id = page.buyer_account_id
LEFT JOIN ordering_account_pages AS seller
  ON seller.account_id = page.seller_account_id
LEFT JOIN LATERAL (
  SELECT
    COUNT(*)::integer AS line_count,
    COALESCE(SUM(quantity), 0)::integer AS total_quantity,
    COALESCE(array_agg(item_title ORDER BY line_index ASC), ARRAY[]::text[]) AS item_titles
  FROM ordering_order_line_pages AS line
  WHERE line.order_id = page.order_id
) AS line_stats
  ON true
LEFT JOIN ordering_fulfillment_cancellation_inputs AS fulfillment
  ON fulfillment.order_id = page.order_id
LEFT JOIN ordering_payment_deadline_inputs AS payment_deadline
  ON payment_deadline.order_id = page.order_id
LEFT JOIN LATERAL (
  SELECT
    CASE
      WHEN bool_or(reported.state = 'open') THEN 'open'
      WHEN bool_or(reported.state = 'lost') THEN 'lost'
      WHEN bool_or(reported.state = 'inquiry') THEN 'inquiry'
      WHEN bool_or(reported.state = 'won') THEN 'won'
    END AS state,
    MIN(reported.opened_at) AS opened_at,
    CASE
      WHEN bool_or(reported.state = 'open') THEN NULL
      WHEN bool_or(reported.state = 'lost') OR NOT bool_or(reported.state = 'inquiry') THEN MAX(reported.ended_at)
    END AS ended_at
  FROM ordering_order_payment_disputes AS reported
  WHERE reported.order_id = page.order_id
) AS dispute
  ON true
", $($rest),+)
    };
}

const PURCHASES: &str = order!(
    "WHERE page.buyer_account_id = $1
ORDER BY page.updated_at DESC, page.order_id DESC
LIMIT $2 OFFSET $3"
);
const SALES: &str = order!(
    "WHERE page.seller_account_id = $1
ORDER BY page.updated_at DESC, page.order_id DESC
LIMIT $2 OFFSET $3"
);
pub(crate) const PURCHASE: &str = order!("WHERE page.order_id = $1 AND page.buyer_account_id = $2");
pub(crate) const SALE: &str = order!("WHERE page.order_id = $1 AND page.seller_account_id = $2");

const PURCHASE_COUNT: &str =
    "SELECT COUNT(*) AS count FROM ordering_order_pages WHERE buyer_account_id = $1";
const SALE_COUNT: &str =
    "SELECT COUNT(*) AS count FROM ordering_order_pages WHERE seller_account_id = $1";

/// `summarizeOrderList`
const PURCHASE_SUMMARY: &str = "\
SELECT
  COALESCE(
    (SELECT SUM(line.quantity)
     FROM ordering_order_line_pages AS line
     JOIN ordering_order_pages AS page ON page.order_id = line.order_id
     WHERE page.buyer_account_id = $1),
    0
  ) AS total_quantity,
  COUNT(*) FILTER (WHERE status LIKE 'pending%') AS pending_count
FROM ordering_order_pages
WHERE buyer_account_id = $1";
const SALE_SUMMARY: &str = "\
SELECT
  COALESCE(
    (SELECT SUM(line.quantity)
     FROM ordering_order_line_pages AS line
     JOIN ordering_order_pages AS page ON page.order_id = line.order_id
     WHERE page.seller_account_id = $1),
    0
  ) AS total_quantity,
  COUNT(*) FILTER (WHERE status LIKE 'pending%') AS pending_count
FROM ordering_order_pages
WHERE seller_account_id = $1";

const PURCHASE_LINES: &str = "\
SELECT
  line_id,
  listing_id,
  catalog_catalog_item_id,
  product_id,
  item_title,
  item_subtitle,
  selected_options,
  product_summary,
  card_variant,
  unit_price_amount::text AS unit_price_amount,
  quantity,
  line_total_amount::text AS line_total_amount,
  listing_evidence_snapshot
FROM ordering_order_line_pages
WHERE order_id = $1
ORDER BY line_index ASC, line_id ASC";

const SALE_LINES: &str = "\
SELECT
  line_id,
  listing_id,
  inventory_item_id,
  catalog_catalog_item_id,
  product_id,
  item_title,
  item_subtitle,
  selected_options,
  product_summary,
  card_variant,
  unit_price_amount::text AS unit_price_amount,
  quantity,
  line_total_amount::text AS line_total_amount,
  marketplace_sales_fee_percentage_bps,
  marketplace_sales_fee_fixed_amount::text AS marketplace_sales_fee_fixed_amount,
  marketplace_sales_fee_cap_amount::text AS marketplace_sales_fee_cap_amount,
  marketplace_sales_fee_unit_amount::text AS marketplace_sales_fee_unit_amount,
  marketplace_sales_fee_total_amount::text AS marketplace_sales_fee_total_amount,
  seller_net_unit_amount::text AS seller_net_unit_amount,
  seller_net_total_amount::text AS seller_net_total_amount,
  listing_evidence_snapshot
FROM ordering_order_line_pages
WHERE order_id = $1
ORDER BY line_index ASC, line_id ASC";

const HOLDS: &str = "\
SELECT
  hold_id,
  inventory_item_id,
  seller_account_id,
  quantity,
  status,
  created_at,
  released_at
FROM ordering_order_hold_pages
WHERE order_id = $1
ORDER BY created_at ASC, hold_id ASC";

const REFUNDS: &str = "\
SELECT
  refund_id,
  amount::text AS amount,
  currency_code,
  status,
  requested_at,
  issued_at,
  failed_at
FROM ordering_order_refund_timeline_pages
WHERE order_id = $1
ORDER BY requested_at ASC, refund_id ASC";

const SUPPORT_CASES: &str = "\
SELECT
  support_case.support_request_id,
  support_case.status,
  support_case.resolution_type,
  support_case.refund_amount::text AS refund_amount,
  support_case.active_hold AND reconciliation.support_request_id IS NULL AS active_hold,
  support_case.opened_at,
  support_case.resolved_at,
  COALESCE(reconciliation.reconciled_at, support_case.released_at) AS released_at
FROM ordering_order_support_money_pages AS support_case
LEFT JOIN ordering_order_hold_reconciliations AS reconciliation
  ON reconciliation.support_request_id = support_case.support_request_id
WHERE support_case.order_id = $1
ORDER BY support_case.opened_at ASC, support_case.support_request_id ASC";

const REFUNDED: &str = "\
SELECT refunded_amount::text AS refunded_amount, currency_code
FROM ordering_order_refund_totals
WHERE order_id = $1";

const PAYMENT: &str = "\
SELECT payment_id
FROM ordering_payment_deadline_inputs
WHERE order_id = $1";

/// `getOrderingOrderDeliverySummary`
const DELIVERY: &str = "\
SELECT
  COUNT(*)::integer AS shipment_count,
  COUNT(*) FILTER (WHERE status = 'delivered')::integer AS delivered_count,
  MAX(delivered_at) AS latest_delivered_at
FROM ordering_order_review_shipment_sources
WHERE order_id = $1";

/// `listAcceptedOfferOrders`
const ACCEPTED_OFFERS: &str = "\
SELECT
  accepted.offer_id,
  MIN(page.order_id) AS order_id
FROM ordering_offer_acceptance_inputs AS accepted
JOIN ordering_order_pages AS page
  ON page.buyer_account_id = accepted.buyer_account_id
  AND page.seller_account_id = accepted.seller_account_id
  AND page.source_type = 'offer-acceptance'
  AND page.source_reference_id IN (accepted.offer_id, accepted.acceptance_batch_id)
WHERE accepted.buyer_account_id = $1
  AND accepted.offer_id = ANY($2::text[])
  AND EXISTS (
    SELECT 1
    FROM ordering_order_line_pages AS line
    WHERE line.order_id = page.order_id
      AND line.listing_id = accepted.listing_id
      AND line.product_id = accepted.product_id
  )
GROUP BY accepted.offer_id
HAVING COUNT(*) = 1
ORDER BY accepted.offer_id ASC";

/// `countOpenClaims`
const OPEN_ORDERS: &str = "SELECT count(*)::integer AS open_order_count
FROM ordering_seller_open_order_claims
WHERE seller_account_id = $1 AND status = 'claimed'";

/// `sellerOrderFields`: what only the seller is answered about an order.
pub(crate) const SELLER_ONLY: [&str; 11] = [
    "shipping_allowance_amount",
    "shipping_allowance_percentage_bps",
    "protection_allowance_amount",
    "marketplace_sales_fee_amount",
    "seller_net_amount",
    "seller_item_net_amount",
    "seller_payout_amount",
    "terms_schedule_id",
    "terms_agreement_id",
    "terms_resolved_at",
    "shipping_origin_snapshot",
];

/// What a buyer is not told of a support case.
const HELD: [&str; 2] = ["active_hold", "released_at"];

pub(crate) const PURCHASE_NOT_FOUND: &str = "Purchase not found.";
pub(crate) const SALE_NOT_FOUND: &str = "Sale not found.";
pub(crate) const OFFERS_REFUSED: &str = "Ask about 1 to 100 offers at a time.";
/// `MAX_ACCEPTED_OFFER_IDS`
const MOST_OFFERS: usize = 100;

/// Whose side of an order is asked about.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Side {
    Buyer,
    Seller,
}

impl Side {
    /// The order as this side reads it.
    fn order(self, mut row: Row) -> Row {
        if self == Self::Buyer {
            row.retain(|field, _| !SELLER_ONLY.contains(&field.as_str()));
        }
        row
    }
}

pub async fn list(db: &Pool, side: Side, account: &str, query: &Query) -> Result<Answer, Failed> {
    let page = match page(query) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let (orders, count, summary) = match side {
        Side::Buyer => (PURCHASES, PURCHASE_COUNT, PURCHASE_SUMMARY),
        Side::Seller => (SALES, SALE_COUNT, SALE_SUMMARY),
    };
    let account = Bind::Text(account);
    let total = all(db, count, &[account]).await?;
    let binds = [account, Bind::Whole(page.limit), Bind::Whole(page.offset)];
    let orders = all(db, orders, &binds).await?;
    let summary = all(db, summary, &[account]).await?;
    let summary = summary.first();
    let items = orders.into_iter().map(|row| side.order(row));
    let items: Vec<Row> = items.collect();
    Ok(Answer::ok(json!({
        "total": counted(total.first(), "count")?,
        "count": items.len(),
        "items": items,
        "limit": echoed(query.get("limit"), USUAL),
        "offset": echoed(query.get("offset"), 0.0),
        "summary": {
            "total_quantity": counted(summary, "total_quantity")?,
            "pending_count": counted(summary, "pending_count")?,
        },
    })))
}

/// The ids of a list with commas, each once and in the order given.
fn offers(given: Option<&str>) -> Vec<&str> {
    let ids = given.unwrap_or_default().split(',').map(trimmed);
    let mut seen = HashSet::new();
    ids.filter(|id| !id.is_empty() && seen.insert(*id))
        .collect()
}

/// `String.prototype.trim`
fn trimmed(text: &str) -> &str {
    text.trim_matches(|one: char| (one.is_whitespace() && one != '\u{85}') || one == '\u{feff}')
}

pub async fn accepted_offers(
    db: &Pool,
    account: &str,
    given: Option<&str>,
) -> Result<Answer, Failed> {
    let offers = offers(given);
    if offers.is_empty() || offers.len() > MOST_OFFERS {
        let status = StatusCode::BAD_REQUEST;
        return Ok(Answer::error(status, "validation_failed", OFFERS_REFUSED));
    }
    let binds = [Bind::Text(account), Bind::Texts(&offers)];
    let items = all(db, ACCEPTED_OFFERS, &binds).await?;
    let count = items.len();
    Ok(Answer::ok(json!({ "items": items, "count": count })))
}

pub async fn open_orders(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let rows = all(db, OPEN_ORDERS, &[Bind::Text(account)]).await?;
    let row = rows.into_iter().next().ok_or_else(unread)?;
    Ok(Answer::ok(Value::Object(row)))
}

/// An order as this side reads it, with its lines as they are stored.
pub(crate) async fn with_lines(
    db: &Pool,
    side: Side,
    id: &str,
    account: &str,
) -> Result<Option<(Row, Vec<Row>)>, Failed> {
    let (order, lines) = match side {
        Side::Buyer => (PURCHASE, PURCHASE_LINES),
        Side::Seller => (SALE, SALE_LINES),
    };
    let binds = [Bind::Text(id), Bind::Text(account)];
    let Some(order) = all(db, order, &binds).await?.into_iter().next() else {
        return Ok(None);
    };
    let lines = all(db, lines, &binds[..1]).await?;
    Ok(Some((side.order(order), lines)))
}

pub async fn single(
    db: &Pool,
    photos: Option<&Base>,
    side: Side,
    caller: &Caller,
    id: &str,
) -> Result<Answer, Failed> {
    let Some(mut order) = whole(db, photos, side, &caller.account_id, id).await? else {
        return Ok(not_found(match side {
            Side::Buyer => PURCHASE_NOT_FOUND,
            Side::Seller => SALE_NOT_FOUND,
        }));
    };
    let review = review::outcome(db, id, caller).await;
    order.insert("reviewOutcome".into(), review);
    Ok(Answer::ok(Value::Object(order)))
}

/// Everything about an order that this side is told, but for what may be said of the other.
pub(crate) async fn whole(
    db: &Pool,
    photos: Option<&Base>,
    side: Side,
    account: &str,
    id: &str,
) -> Result<Option<Row>, Failed> {
    let Some((mut order, lines)) = with_lines(db, side, id, account).await? else {
        return Ok(None);
    };
    let of = [Bind::Text(id)];
    let lines = lines.into_iter().map(|row| line(photos, row));
    let lines: Result<Vec<Row>, Failed> = lines.collect();
    let mut add = |field: &str, value: Value| _ = order.insert(field.into(), value);
    add("lines", json!(lines?));
    if side == Side::Seller {
        add("inventory_holds", json!(all(db, HOLDS, &of).await?));
    }
    add("money_timeline", money(db, side, id).await?);
    if side == Side::Buyer {
        let payment = all(db, PAYMENT, &of).await?.into_iter().next();
        let payment = payment.and_then(|mut row| row.remove("payment_id"));
        add("payment_id", payment.unwrap_or(Value::Null));
        let delivery = all(db, DELIVERY, &of).await?.into_iter().next();
        add("delivery_summary", delivery.ok_or_else(unread)?.into());
    }
    Ok(Some(order))
}

/// `mapOrderLine`
fn line(photos: Option<&Base>, mut row: Row) -> Result<Row, Failed> {
    let mut snapshot = Value::Null;
    row.retain(|field, value| {
        let is_answered = field != "listing_evidence_snapshot";
        if !is_answered {
            snapshot = value.take();
        }
        is_answered
    });
    let options = row.get_mut("selected_options").ok_or_else(unread)?;
    if !options.is_array() {
        *options = json!([]);
    }
    let listing = row.get("listing_id").and_then(Value::as_str);
    let gallery =
        gallery(photos, Some(listing.ok_or_else(unread)?), snapshot).map_err(|_| unread())?;
    row.insert("listing_evidence_gallery".into(), gallery);
    Ok(row)
}

/// `getOrderMoneyTimeline`
async fn money(db: &Pool, side: Side, id: &str) -> Result<Value, Failed> {
    let of = [Bind::Text(id)];
    let refunds = all(db, REFUNDS, &of).await?;
    let mut cases = all(db, SUPPORT_CASES, &of).await?;
    if side == Side::Buyer {
        for case in &mut cases {
            case.retain(|field, _| !HELD.contains(&field.as_str()));
        }
    }
    let total = all(db, REFUNDED, &of).await?.into_iter().next();
    let told = |row: Option<&Row>, field: &str| row.and_then(|row| row.get(field).cloned());
    let currency = told(total.as_ref(), "currency_code")
        .or_else(|| told(refunds.first(), "currency_code"))
        .unwrap_or_else(|| "USD".into());
    let refunded = told(total.as_ref(), "refunded_amount").unwrap_or_else(|| "0.00".into());
    Ok(json!({
        "refunds": refunds,
        "support_cases": cases,
        "refunded_amount": refunded,
        "currency_code": currency,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_are_named_once_each() {
        for (given, named) in [
            (None, &[][..]),
            (Some(""), &[]),
            (Some(" , ,"), &[]),
            (
                Some("ofr_2, ofr_1 ,ofr_2,\u{feff}ofr_3"),
                &["ofr_2", "ofr_1", "ofr_3"],
            ),
        ] {
            assert_eq!(offers(given), named, "{given:?}");
        }
    }

    #[test]
    fn only_the_seller_reads_what_an_order_earns() {
        let row = || match json!({ "order_id": "ord_1", "seller_net_amount": "9.00", "status": "x" })
        {
            Value::Object(row) => row,
            _ => unreachable!(),
        };
        assert_eq!(Side::Seller.order(row()), row());
        let told = Value::Object(Side::Buyer.order(row())).to_string();
        assert_eq!(told, r#"{"order_id":"ord_1","status":"x"}"#);
        for select in [PURCHASES, PURCHASE] {
            for field in SELLER_ONLY {
                assert!(select.contains(&format!("page.{field}")), "{field}");
            }
        }
    }

    #[test]
    fn a_line_keeps_its_snapshot_to_itself() {
        let row = json!({
            "listing_id": "lst_1", "selected_options": null, "quantity": 2,
            "listing_evidence_snapshot": { "evidence": [], "sellerNote": "private" },
        });
        let Value::Object(row) = row else {
            unreachable!()
        };
        let base = Base::of("https://photos.example.com", false);
        let told = Value::Object(line(base.as_ref(), row).unwrap()).to_string();
        assert_eq!(
            told,
            r#"{"listing_id":"lst_1","selected_options":[],"quantity":2,"listing_evidence_gallery":[]}"#
        );
    }
}
