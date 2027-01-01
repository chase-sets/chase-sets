//! Every shipment that needs its seller now, the most urgent first: `command-center.ts`, and what it
//! takes of the seller's attention queue.

use crate::{
    Row,
    actions::{is_order_cancelled, plan},
    list,
    shipments::payment_hold,
    text,
};
use chase_sets_api_mounts::{
    Answer, Failed, coerce,
    rows::{Bind, all},
};
use chase_sets_event_store::Pool;
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::{Value, json};
use std::{cmp::Ordering, sync::LazyLock};

/// `listSellerCommandCenterShipments`
const SHIPMENTS: &str = concat!(
    r#"SELECT
  page.shipment_id,
  page.order_id,
  page.display_reference,
  page.status,
  page.label_status,
  page.tracking_identifier,
  page.carrier_name,
  buyer.display_name AS buyer_display_name,
  page.current_exception_type,
  page.current_exception_notes,
  line_stats.first_item_title,
  line_stats.first_item_card_variant,
  COALESCE(line_stats.line_count, 0)::integer AS line_count,
  COALESCE(line_stats.total_quantity, 0)::integer AS total_quantity,
  to_char(page.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
  COALESCE(conflict_stats.conflicts, '[]'::jsonb) AS conflicts,
"#,
    payment_hold!(),
    r#"
FROM fulfillment_shipment_pages AS page
LEFT JOIN fulfillment_account_pages AS buyer
  ON buyer.account_id = page.buyer_account_id
LEFT JOIN LATERAL (
  SELECT
    COUNT(*) AS line_count,
    SUM(line.quantity) AS total_quantity,
    (array_agg(line.item_title ORDER BY line.line_index ASC, line.line_id ASC))[1] AS first_item_title,
    (array_agg(sold.card_variant ORDER BY line.line_index ASC, line.line_id ASC))[1]
      AS first_item_card_variant
  FROM fulfillment_shipment_line_pages AS line
  LEFT JOIN fulfillment_order_source_lines AS sold
    ON sold.order_id = page.order_id AND sold.line_id = line.order_line_id
  WHERE line.shipment_id = page.shipment_id
) AS line_stats
  ON true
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
WHERE page.seller_account_id = $1
  AND page.status <> 'cancelled'
  AND (
    page.status IN ('awaiting-package', 'packing', 'awaiting-label', 'label-attached', 'exception')
    OR conflict_stats.shipment_id IS NOT NULL
  )
ORDER BY page.created_at ASC, page.shipment_id ASC"#
);

pub(crate) const SOURCE: &str = "fulfillment-ship-by";
/// What the source is about, and the page of the seller's desk it leads to.
pub(crate) const ENTITY: &str = "shipment";
pub(crate) const LINK: &str = "/account/sales/shipments/";

pub(crate) const BUCKETS: [&str; 4] = [
    "exceptions",
    "ready-to-dispatch",
    "needs-label",
    "needs-packing",
];

/// Why an order is cancelled without anything having gone wrong.
pub(crate) const DESIGNED: [&str; 2] = ["support-cancel-order", "seller-cannot-fulfill"];

/// `localeCompare(right, "en")` of the API's Node release.
pub(crate) fn compared(left: &str, right: &str) -> Ordering {
    static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
        Collator::try_new(locale!("en").into(), CollatorOptions::default())
            .expect("the collation is compiled in")
    });
    COLLATOR.compare(left, right)
}

/// `bucketForStatus`
fn bucket(status: &str, has_conflict: bool) -> Option<&'static str> {
    match status {
        "cancelled" => None,
        _ if has_conflict => Some("exceptions"),
        "awaiting-package" | "packing" => Some("needs-packing"),
        "awaiting-label" => Some("needs-label"),
        "label-attached" => Some("ready-to-dispatch"),
        "exception" => Some("exceptions"),
        _ => None,
    }
}

/// `severityForConflicts`, or else `severityForBucket`.
fn is_critical(bucket: &str, conflicts: &[Value]) -> bool {
    let is_designed = |conflict: &Value| {
        let reason = conflict["reason"].as_str();
        is_order_cancelled(conflict) && reason.is_some_and(|reason| DESIGNED.contains(&reason))
    };
    match conflicts {
        [] => bucket == "exceptions",
        some => !some.iter().all(is_designed),
    }
}

struct Item {
    bucket: &'static str,
    is_critical: bool,
    /// Milliseconds as text, so that the text sorts as the time does.
    since: String,
    id: String,
    told: Value,
}

/// `toCommandCenterItem`
fn item(row: &Row) -> Result<Option<Item>, Failed> {
    let (id, status) = (text(row, "shipment_id")?, text(row, "status")?);
    let mut conflicts = list(row, "conflicts")?.to_vec();
    let named = |conflict: &Value, key: &str| conflict[key].as_str().unwrap_or_default().to_owned();
    conflicts.sort_by(|a, b| {
        let by = |key| compared(&named(a, key), &named(b, key));
        by("conflict_kind").then_with(|| by("origin"))
    });
    let Some(bucket) = bucket(status, !conflicts.is_empty()) else {
        return Ok(None);
    };
    let is_critical = is_critical(bucket, &conflicts);
    let severity = if is_critical { "critical" } else { "warning" };
    let label = text(row, "label_status")?;
    let since = text(row, "created_at")?;
    let told = json!({
        "shipmentId": id,
        "orderId": row["order_id"],
        "displayReference": row["display_reference"],
        "status": status,
        "labelStatus": label,
        "trackingIdentifier": row["tracking_identifier"],
        "carrierName": row["carrier_name"],
        "buyerDisplayName": row["buyer_display_name"],
        "currentExceptionType": row["current_exception_type"],
        "currentExceptionNotes": row["current_exception_notes"],
        "firstItemTitle": row["first_item_title"],
        "firstItemCardVariant": row["first_item_card_variant"],
        "lineCount": row["line_count"],
        "totalQuantity": row["total_quantity"],
        "bucket": bucket,
        "severity": severity,
        "observedAt": since,
        "conflicts": conflicts,
        "paymentHold": row["payment_hold"],
        "plan": plan(status, label, &conflicts, &row["payment_hold"]),
        "attention": {
            "id": format!("{SOURCE}:{id}"),
            "source": SOURCE,
            "entity": ENTITY,
            "severity": severity,
            "summary": {
                "code": format!("fulfillment.command-center.{bucket}"),
                "params": {
                    "reference": row["display_reference"],
                    "quantity": row["total_quantity"],
                },
            },
            "deepLink": {
                "surface": ENTITY,
                "href": format!("{LINK}{}", coerce::encode_uri_component(id)),
            },
            "dueAt": null,
            "observedAt": since,
        },
    });
    Ok(Some(Item {
        bucket,
        is_critical,
        since: since.to_owned(),
        id: id.to_owned(),
        told,
    }))
}

/// `buildFulfillmentCommandCenter`
fn built(rows: &[Row]) -> Result<Value, Failed> {
    let items = rows.iter().filter_map(|row| item(row).transpose());
    let mut items = items.collect::<Result<Vec<Item>, Failed>>()?;
    items.sort_by(|a, b| {
        let urgent = b.is_critical.cmp(&a.is_critical);
        urgent
            .then_with(|| a.since.cmp(&b.since))
            .then_with(|| compared(&a.id, &b.id))
    });
    let buckets = BUCKETS.map(|id| {
        let of = items.iter().filter(|item| item.bucket == id);
        let of: Vec<&Value> = of.map(|item| &item.told).collect();
        json!({ "id": id, "items": of, "count": of.len() })
    });
    let count = items.len();
    let queue: Vec<Value> = items.into_iter().map(|item| item.told).collect();
    Ok(json!({
        "source": SOURCE,
        "buckets": buckets,
        "queue": queue,
        "totalNeedingAttention": count,
    }))
}

pub async fn read(db: &Pool, seller: &str) -> Result<Answer, Failed> {
    let rows = all(db, SHIPMENTS, &[Bind::Text(seller)]).await?;
    built(&rows).map(Answer::ok)
}

/// What the seller's attention queue shows of each of them, in the same order.
pub async fn attention(db: &Pool, seller: &str) -> Result<Vec<Value>, Failed> {
    let rows = all(db, SHIPMENTS, &[Bind::Text(seller)]).await?;
    let mut told = built(&rows)?;
    let items = told["queue"].as_array_mut().into_iter().flatten();
    Ok(items.map(|item| item["attention"].take()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, status: &str, since: &str, conflicts: Value) -> Row {
        let row = json!({
            "shipment_id": id, "status": status, "label_status": "not-purchased",
            "created_at": since, "conflicts": conflicts, "display_reference": "SHP-1",
            "total_quantity": 2,
        });
        match row {
            Value::Object(mut row) => {
                for column in [
                    "order_id",
                    "tracking_identifier",
                    "carrier_name",
                    "buyer_display_name",
                    "current_exception_type",
                    "current_exception_notes",
                    "first_item_title",
                    "first_item_card_variant",
                    "line_count",
                    "payment_hold",
                ] {
                    row.insert(column.into(), Value::Null);
                }
                row
            }
            _ => unreachable!(),
        }
    }

    fn conflict(kind: &str, origin: &str, reason: Value) -> Value {
        json!({ "conflict_kind": kind, "origin": origin, "reason": reason })
    }

    #[test]
    fn the_most_urgent_and_then_the_oldest_comes_first() {
        let designed = conflict("cancellation", "order-cancelled", json!(DESIGNED[0]));
        let told = built(&[
            row(
                "s_b",
                "awaiting-package",
                "2026-12-02T00:00:00.000Z",
                json!([]),
            ),
            row("s_A", "packing", "2026-12-02T00:00:00.000Z", json!([])),
            row("s_c", "exception", "2026-12-03T00:00:00.000Z", json!([])),
            row("s_d", "dispatched", "2026-12-01T00:00:00.000Z", json!([])),
            row(
                "s_e",
                "delivered",
                "2026-12-01T00:00:00.000Z",
                json!([designed]),
            ),
        ]);
        let told = told.unwrap();
        let ids = |items: &Value| -> Vec<String> {
            let items = items.as_array().unwrap().iter();
            items
                .map(|item| item["shipmentId"].as_str().unwrap().to_owned())
                .collect()
        };
        assert_eq!(ids(&told["queue"]), ["s_c", "s_e", "s_A", "s_b"]);
        assert_eq!(told["totalNeedingAttention"], 4);
        let buckets = told["buckets"].as_array().unwrap();
        let in_them: Vec<_> = buckets.iter().map(|one| ids(&one["items"])).collect();
        assert_eq!(in_them, [&["s_c", "s_e"][..], &[], &[], &["s_A", "s_b"]]);
        assert!(buckets.iter().zip(BUCKETS).all(|(one, id)| one["id"] == id));
    }

    #[test]
    fn only_a_cancellation_by_design_is_not_critical() {
        let designed = || conflict("cancellation", "order-cancelled", json!(DESIGNED[1]));
        for (conflicts, critical) in [
            (vec![designed()], false),
            (vec![designed(), designed()], false),
            (
                vec![
                    designed(),
                    conflict("cancellation", "order-cancelled", json!("fraud")),
                ],
                true,
            ),
            (
                vec![conflict("cancellation", "order-cancelled", Value::Null)],
                true,
            ),
            (
                vec![conflict(
                    "destination-correction",
                    "order-cancelled",
                    json!(DESIGNED[0]),
                )],
                true,
            ),
        ] {
            assert_eq!(is_critical("exceptions", &conflicts), critical);
        }
        assert!(is_critical("exceptions", &[]));
        assert!(!is_critical("needs-label", &[]));
    }

    #[test]
    fn a_link_holds_the_whole_id() {
        let told = item(&row(
            "a/b?c",
            "packing",
            "2026-12-02T00:00:00.000Z",
            json!([]),
        ));
        let told = told.unwrap().unwrap().told;
        let link = &told["attention"]["deepLink"]["href"];
        assert_eq!(link, "/account/sales/shipments/a%2Fb%3Fc");
    }
}
