//! Shipments as their buyer and their seller read them: `route.ts` and `queries.ts`.

use crate::{Row, actions::plan, list, text};
use chase_sets_api_mounts::{
    Answer, Failed, Page, Query,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use futures_util::{StreamExt, TryStreamExt, stream};
use http::StatusCode;
use serde_json::{Value, json};

/// `shipmentPaymentHoldSql`: the hold of a page. A parcel that has left can't be held any more.
macro_rules! payment_hold {
    () => {
        concat!(
            "  CASE
      WHEN page.dispatched_at IS NULL AND page.status NOT IN ('cancelled', 'delivered', 'returned')
      THEN ",
            chase_sets_fulfillment_order_source_runner::order_payment_hold!("page.order_id"),
            "
    END AS payment_hold"
        )
    };
}
pub(crate) use payment_hold;

/// `baseShipmentSelect`
macro_rules! shipment {
    ($rest:literal) => {
        concat!(
            "\
SELECT
  page.shipment_id,
  page.order_id,
  page.buyer_account_id,
  buyer.display_name AS buyer_display_name,
  page.seller_account_id,
  seller.display_name AS seller_display_name,
  page.shipping_option,
  page.shipping_destination_snapshot,
  page.shipping_origin_snapshot,
  page.shipping_plan_snapshot,
  page.shipping_method,
  page.carrier_name,
  page.display_reference,
  page.label_reference,
  page.label_document_url,
  page.tracking_identifier,
  page.postage_provider_name,
  page.postage_provider_mode,
  page.postage_provider_shipment_id,
  page.postage_provider_label_id,
  page.postage_rate_id,
  page.postage_service_level,
  page.postage_amount_cents,
  page.postage_currency,
  page.label_status,
  page.label_error_code,
  page.label_error_message,
  page.label_refund_status,
  page.label_refund_reference,
  page.status,
  page.package_status,
  page.package_count,
  page.current_exception_type,
  page.current_exception_notes,
  page.created_at,
  page.updated_at,
  page.packing_started_at,
  page.package_prepared_at,
  page.label_attached_at,
  page.label_voided_at,
  page.cancelled_at,
  page.dispatched_at,
  page.delivered_at,
  page.returned_at,
  page.exception_raised_at,
  COALESCE(line_stats.line_count, 0) AS line_count,
  COALESCE(line_stats.total_quantity, 0) AS total_quantity,
  COALESCE(conflict_stats.conflicts, '[]'::jsonb) AS conflicts,
",
            payment_hold!(),
            "
FROM fulfillment_shipment_pages AS page
LEFT JOIN fulfillment_account_pages AS buyer
  ON buyer.account_id = page.buyer_account_id
LEFT JOIN fulfillment_account_pages AS seller
  ON seller.account_id = page.seller_account_id
LEFT JOIN (
  SELECT
    shipment_id,
    COUNT(*)::integer AS line_count,
    COALESCE(SUM(quantity), 0)::integer AS total_quantity
  FROM fulfillment_shipment_line_pages
  GROUP BY shipment_id
) AS line_stats
  ON line_stats.shipment_id = page.shipment_id
LEFT JOIN (
  SELECT
    conflict.shipment_id,
    jsonb_agg(
      jsonb_build_object(
        'order_id', conflict.order_id,
        'conflict_kind', conflict.conflict_kind,
        'origin', conflict.origin,
        'reason', conflict.reason,
        'shipment_status', conflict.shipment_status,
        'detected_at', conflict.detected_at
      ) ORDER BY conflict.conflict_kind, conflict.origin
    ) AS conflicts
  FROM fulfillment_shipment_conflict_pages AS conflict
  GROUP BY conflict.shipment_id
) AS conflict_stats
  ON conflict_stats.shipment_id = page.shipment_id
",
            $rest
        )
    };
}

const BOUGHT: &str = shipment!(
    "WHERE page.buyer_account_id = $1
ORDER BY page.updated_at DESC, page.shipment_id DESC
LIMIT $2 OFFSET $3"
);
const SOLD: &str = shipment!(
    "WHERE page.seller_account_id = $1
ORDER BY page.updated_at DESC, page.shipment_id DESC
LIMIT $2 OFFSET $3"
);
const ONE_BOUGHT: &str = shipment!("WHERE page.shipment_id = $1 AND page.buyer_account_id = $2");
const ONE_SOLD: &str = shipment!("WHERE page.shipment_id = $1 AND page.seller_account_id = $2");

const BOUGHT_COUNT: &str =
    "SELECT COUNT(*) AS count FROM fulfillment_shipment_pages WHERE buyer_account_id = $1";
const SOLD_COUNT: &str =
    "SELECT COUNT(*) AS count FROM fulfillment_shipment_pages WHERE seller_account_id = $1";

/// `card_variant` is which printing of a card was sold.
const LINES: &str = "\
SELECT
  line.line_id,
  line.order_line_id,
  line.catalog_catalog_item_id,
  line.product_id,
  line.item_title,
  line.item_subtitle,
  line.product_summary,
  sold.card_variant,
  line.quantity,
  line.packing_confirmed_quantity,
  line.packing_confirmed_at
FROM fulfillment_shipment_line_pages AS line
JOIN fulfillment_shipment_pages AS page ON page.shipment_id = line.shipment_id
LEFT JOIN fulfillment_order_source_lines AS sold
  ON sold.order_id = page.order_id AND sold.line_id = line.order_line_id
WHERE line.shipment_id = $1
ORDER BY line.line_index ASC, line.line_id ASC";

const EXCEPTIONS: &str = "\
SELECT
  raised_at,
  exception_type,
  notes
FROM fulfillment_shipment_exception_pages
WHERE shipment_id = $1
ORDER BY raised_at DESC";

const AUDITS: &str = "\
SELECT
  recorded_at,
  changed_side,
  reason,
  actor,
  original_sender_snapshot,
  submitted_sender_address,
  original_recipient_snapshot,
  submitted_recipient_address
FROM fulfillment_label_address_override_audit_pages
WHERE shipment_id = $1
ORDER BY recorded_at DESC";

const OPERATIONS: &str = "\
SELECT
  operation_key,
  operation_kind,
  provider_name,
  provider_mode,
  status,
  request_json #>> '{serviceLevel}' AS requested_service_level,
  request_json #>> '{deliveryConfirmation}' AS requested_delivery_confirmation,
  request_json #>> '{insuranceAmount}' AS requested_insurance_amount,
  request_json #>> '{labelSize}' AS requested_label_size,
  request_json #>> '{package,mailpieceClass}' AS requested_mailpiece_class,
  request_json #>> '{package,weightOunces}' AS requested_weight_ounces,
  request_json #>> '{addressOverride,changedSide}' AS address_override_changed_side,
  request_json #>> '{addressOverride,reason}' AS address_override_reason,
  request_json #>> '{postagePolicySnapshot,policyVersion}' AS policy_version,
  request_json #>> '{postagePolicySnapshot,parcelRequired}' AS parcel_required,
  request_json #>> '{postagePolicySnapshot,signatureRequired}' AS signature_required,
  request_json #>> '{postagePolicySnapshot,insuranceRequired}' AS insurance_required,
  request_json #>> '{postagePolicySnapshot,insuredValueAmount}' AS insured_value_amount,
  request_json #>> '{postagePolicySnapshot,shippingEvidenceTier}' AS shipping_evidence_tier,
  provider_shipment_id,
  provider_label_id,
  tracking_identifier,
  provider_result_json #>> '{refundStatus}' AS refund_status,
  closed_reason,
  error_message,
  created_at,
  updated_at,
  completed_at
FROM fulfillment_postage_label_operations
WHERE subject_kind = 'shipment'
  AND subject_id = $1
ORDER BY created_at DESC, operation_key DESC
LIMIT 25";

const PROVIDER_EVENTS: &str = "\
SELECT
  provider_event_id,
  provider_name,
  provider_mode,
  event_kind,
  provider_object_reference,
  tracking_identifier,
  status,
  status_detail,
  processing_result,
  occurred_at,
  received_at
FROM fulfillment_postage_provider_events
WHERE subject_kind = 'shipment'
  AND subject_id = $1
ORDER BY occurred_at DESC, provider_event_id DESC
LIMIT 25";

/// What a buyer is told of the carrier's scans.
const SCANS: &str = "\
SELECT
  status,
  status_detail,
  occurred_at
FROM fulfillment_postage_provider_events
WHERE subject_kind = 'shipment'
  AND subject_id = $1
  AND event_kind = 'tracking-status'
  AND status IS NOT NULL
ORDER BY occurred_at DESC, provider_event_id DESC
LIMIT 25";

/// `notForBuyer`: what only the seller is told. A buyer reads null.
pub(crate) const SELLER_ONLY: [&str; 17] = [
    "shipping_origin_snapshot",
    "label_reference",
    "label_document_url",
    "postage_provider_name",
    "postage_provider_mode",
    "postage_provider_shipment_id",
    "postage_provider_label_id",
    "postage_rate_id",
    "postage_service_level",
    "postage_amount_cents",
    "postage_currency",
    "label_error_code",
    "label_error_message",
    "label_refund_status",
    "label_refund_reference",
    "label_voided_at",
    "payment_hold",
];

pub(crate) const NOT_FOUND: &str = "Shipment not found.";
pub(crate) const NO_SLIPS: &str = "Select at least one shipment before printing packing slips.";
pub(crate) const TOO_MANY_SLIPS: &str = "Packing slip batches can include up to 100 shipments.";
const MOST_SLIPS: usize = 100;
/// How many slips are read at a time. The rest of the pool is left to other requests.
const SLIPS_AT_A_TIME: usize = 4;

/// Whose side of a shipment is asked about.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Side {
    Buyer,
    Seller,
}

impl Side {
    /// The shipment as this side reads it: `buyerShipment` for its buyer.
    fn shipment(self, mut row: Row) -> Row {
        if self == Self::Buyer {
            for (column, value) in &mut row {
                match column.as_str() {
                    "shipping_plan_snapshot" => *value = told_plan(value.take()),
                    "conflicts" => *value = json!([]),
                    column if SELLER_ONLY.contains(&column) => *value = Value::Null,
                    _ => {}
                }
            }
        }
        row
    }
}

/// Whether `value && ...` goes on to what is behind it.
fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// The fields of what should be an object. Nothing else is passed on to a buyer.
fn fields(value: Value) -> Row {
    match value {
        Value::Object(fields) => fields,
        _ => Row::new(),
    }
}

/// A plan without the policy behind it, what it lacks a measure for, and why it is no letter.
fn told_plan(plan: Value) -> Value {
    if !is_truthy(&plan) {
        return plan;
    }
    let mut plan = fields(plan);
    plan.shift_remove("postagePolicySnapshot");
    // A stored plan may be empty.
    if let Some(letter) = plan.get_mut("letterEligibility").filter(|it| is_truthy(it)) {
        let mut told = fields(letter.take());
        told.insert("reasons".into(), json!([]));
        *letter = told.into();
    }
    plan.insert("missingProductIds".into(), json!([]));
    plan.into()
}

pub async fn page(db: &Pool, side: Side, account: &str, query: &Query) -> Result<Answer, Failed> {
    let page = match Page::held(query, 50.0, 250.0) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let (shipments, count) = match side {
        Side::Buyer => (BOUGHT, BOUGHT_COUNT),
        Side::Seller => (SOLD, SOLD_COUNT),
    };
    let account = Bind::Text(account);
    let total = all(db, count, &[account]).await?;
    let total = total
        .first()
        .and_then(|row| row.get("count")?.as_str()?.parse::<i64>().ok())
        .ok_or_else(unread)?;
    let binds = [account, Bind::Whole(page.limit), Bind::Whole(page.offset)];
    let shipments = all(db, shipments, &binds).await?.into_iter();
    let items: Vec<Row> = shipments.map(|row| side.shipment(row)).collect();
    let count = items.len();
    Ok(Answer::ok(
        json!({ "items": items, "total": total, "count": count }),
    ))
}

/// A shipment with all that is told of it, if it is one of this side of the account.
pub(crate) async fn detail(
    db: &Pool,
    side: Side,
    account: &str,
    id: &str,
) -> Result<Option<Row>, Failed> {
    let one = match side {
        Side::Buyer => ONE_BOUGHT,
        Side::Seller => ONE_SOLD,
    };
    let binds = [Bind::Text(id), Bind::Text(account)];
    let Some(row) = all(db, one, &binds).await?.into_iter().next() else {
        return Ok(None);
    };
    let of = [Bind::Text(id)];
    let lines = all(db, LINES, &of).await?;
    let exceptions = all(db, EXCEPTIONS, &of).await?;
    let (audits, operations, events) = match side {
        // How the label came about stays with the seller.
        Side::Buyer => (Vec::new(), Vec::new(), all(db, SCANS, &of).await?),
        Side::Seller => (
            all(db, AUDITS, &of).await?,
            all(db, OPERATIONS, &of).await?,
            all(db, PROVIDER_EVENTS, &of).await?,
        ),
    };
    let mut shipment = side.shipment(row);
    for (name, rows) in [
        ("lines", lines),
        ("exceptions", exceptions),
        ("address_override_audits", audits),
        ("postage_label_operations", operations),
        ("postage_provider_events", events),
    ] {
        shipment.insert(name.into(), json!(rows));
    }
    Ok(Some(shipment))
}

pub async fn single(db: &Pool, side: Side, account: &str, id: &str) -> Result<Answer, Failed> {
    let Some(mut shipment) = detail(db, side, account, id).await? else {
        let status = StatusCode::NOT_FOUND;
        return Ok(Answer::error(status, "not_found", NOT_FOUND));
    };
    if side == Side::Seller {
        let plan = plan(
            text(&shipment, "status")?,
            text(&shipment, "label_status")?,
            list(&shipment, "conflicts")?,
            &shipment["payment_hold"],
        );
        shipment.insert("action_plan".into(), plan);
    }
    Ok(Answer::ok(shipment.into()))
}

/// `parseShipmentIds`: each id once, in the order given.
fn named(given: Option<&str>) -> Vec<&str> {
    let mut ids = Vec::new();
    for id in given.unwrap_or_default().split(',').map(js::trim) {
        if !id.is_empty() && !ids.contains(&id) {
            ids.push(id);
        }
        // One more than may be asked for says enough.
        if ids.len() > MOST_SLIPS {
            break;
        }
    }
    ids
}

pub async fn packing_slips(db: &Pool, seller: &str, given: Option<&str>) -> Result<Answer, Failed> {
    let refused = |message| Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message);
    let ids = named(given);
    match ids.len() {
        0 => return Ok(refused(NO_SLIPS)),
        1..=MOST_SLIPS => {}
        _ => return Ok(refused(TOO_MANY_SLIPS)),
    }
    let slips: Vec<_> = ids
        .into_iter()
        .map(|id| detail(db, Side::Seller, seller, id))
        .collect();
    let slips = stream::iter(slips).buffered(SLIPS_AT_A_TIME);
    let slips: Vec<Option<Row>> = slips.try_collect().await?;
    let items: Vec<Row> = slips.into_iter().flatten().collect();
    let count = items.len();
    Ok(Answer::ok(json!({ "items": items, "count": count })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shipment_is_named_once() {
        for (given, ids) in [
            (None, &[][..]),
            (Some(" ,,\u{feff}, "), &[]),
            (
                Some("shp_2, shp_1 ,shp_2,,shp_3"),
                &["shp_2", "shp_1", "shp_3"],
            ),
        ] {
            assert_eq!(named(given), ids, "{given:?}");
        }
        let many: Vec<String> = (0..150).map(|n| n.to_string()).collect();
        assert_eq!(named(Some(&many.join(","))).len(), MOST_SLIPS + 1);
    }

    #[test]
    fn a_buyer_is_not_told_what_is_the_seller_s() {
        let mut row = Row::new();
        row.insert("shipment_id".into(), "shp_1".into());
        for column in SELLER_ONLY {
            row.insert(column.into(), "private".into());
        }
        row.insert("shipping_plan_snapshot".into(), json!({}));
        row.insert("conflicts".into(), json!(["private"]));
        assert_eq!(Side::Seller.shipment(row.clone()), row);
        let told = Side::Buyer.shipment(row.clone());
        assert!(told.keys().eq(row.keys()));
        assert!(!Value::Object(told.clone()).to_string().contains("private"));
        assert_eq!(told["shipment_id"], "shp_1");
        for shipments in [BOUGHT, ONE_BOUGHT, SOLD, ONE_SOLD] {
            for column in SELLER_ONLY {
                // A hold is no column of the page, and is worked out.
                let is_read = shipments.contains(&format!("page.{column},"))
                    || shipments.contains(&format!("END AS {column}"));
                assert!(is_read, "{column}");
            }
        }
    }

    #[test]
    fn a_plan_is_told_without_its_reasons() {
        for (plan, told) in [
            (json!(null), "null"),
            (json!({}), r#"{"missingProductIds":[]}"#),
            (
                json!({
                    "missingProductIds": ["prd_1"], "packages": [{ "weightOunces": 1.5 }],
                    "letterEligibility": { "reasons": ["value"], "eligible": false },
                    "postagePolicySnapshot": { "insuredValueAmount": "9.00" }, "packageCount": 1,
                }),
                r#"{"missingProductIds":[],"packages":[{"weightOunces":1.5}],"letterEligibility":{"reasons":[],"eligible":false},"packageCount":1}"#,
            ),
            (
                json!({ "letterEligibility": null }),
                r#"{"letterEligibility":null,"missingProductIds":[]}"#,
            ),
            // Nobody writes these, and nothing of them is passed on.
            (json!(["private"]), r#"{"missingProductIds":[]}"#),
            (
                json!({ "letterEligibility": "private" }),
                r#"{"letterEligibility":{"reasons":[]},"missingProductIds":[]}"#,
            ),
        ] {
            assert_eq!(told_plan(plan).to_string(), told);
        }
    }
}
