//! The orders an account is about to pay: `listAccountOrderInputs` and `order-input-queries.ts`.

use crate::Row;
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_public_gallery::{Base, gallery};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const INPUTS: &str = "\
SELECT
  order_id,
  buyer_account_id,
  buyer_email,
  shipping_destination_snapshot,
  seller_account_id,
  sales_tax_amount::text AS sales_tax_amount,
  total_amount::text AS total_amount,
  marketplace_checkout_fee_amount::text AS marketplace_checkout_fee_amount,
  shipping_overage_amount::text AS shipping_overage_amount,
  status,
  listing_evidence_snapshots
FROM payments_order_inputs
WHERE buyer_account_id = $1
  AND order_id = ANY($2)";

pub(crate) const NONE_ASKED: &str = "Payments must include at least one order.";
pub(crate) const NOT_AN_ORDER: &str = "Payments must reference valid orders.";

/// `orderId` once for each order, or `orderIds` with commas between them.
pub(crate) fn asked(query: &Query) -> Result<Vec<&str>, &'static str> {
    let mut ids: Vec<&str> = query.all("orderId").collect();
    if ids.is_empty() {
        let ids_given = query.get("orderIds").unwrap_or_default();
        ids = ids_given.split(',').map(js::trim).collect();
    }
    ids.retain(|id| !id.is_empty());
    if ids.is_empty() {
        return Err(NONE_ASKED);
    }
    let ids: Vec<&str> = ids.into_iter().map(js::trim).collect();
    if ids.contains(&"") {
        return Err(NOT_AN_ORDER);
    }
    let mut seen = HashSet::new();
    Ok(ids.into_iter().filter(|id| seen.insert(*id)).collect())
}

pub async fn inputs(
    db: &Pool,
    photos: Option<&Base>,
    account: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let refused = |code, message: &str| Answer::error(StatusCode::NOT_FOUND, code, message);
    let ids = match asked(query) {
        Ok(ids) => ids,
        Err(message) => return Ok(refused("validation_failed", message)),
    };
    let rows = all(db, INPUTS, &[Bind::Text(account), Bind::Texts(&ids)]).await?;
    let mut found = HashMap::new();
    for row in rows {
        found.insert(crate::text(&row, "order_id")?.to_owned(), row);
    }
    let mut orders = Vec::new();
    for id in ids {
        let Some(row) = found.remove(id) else {
            let message = format!("Order {id} was not found.");
            return Ok(refused("order_input_not_ready", &message));
        };
        orders.push(order(photos, row)?);
    }
    Ok(Answer::ok(json!({ "orders": orders })))
}

fn order(photos: Option<&Base>, mut row: Row) -> Result<Row, Failed> {
    let snapshots = row
        .remove("listing_evidence_snapshots")
        .ok_or_else(unread)?;
    let lines = snapshots.as_array().into_iter().flatten();
    let evidence = lines.map(|line| evidence(photos, line));
    let evidence: Vec<Value> = evidence
        .filter_map(Result::transpose)
        .collect::<Result<_, _>>()?;
    row.insert("listing_evidence".into(), evidence.into());
    Ok(row)
}

/// None for a line without a photo that its buyer may see.
fn evidence(photos: Option<&Base>, line: &Value) -> Result<Option<Value>, Failed> {
    let snapshot = &line["listingEvidenceSnapshot"];
    if !snapshot.is_object() {
        return Ok(None);
    }
    // The line does not say which listing it is of, so the one its photos name is used.
    let gallery = gallery(photos, None, snapshot.clone()).map_err(|_| unread())?;
    if gallery.as_array().is_none_or(Vec::is_empty) {
        return Ok(None);
    }
    let told = |field: &str, usual: &str| match &line[field] {
        Value::Null => Ok(usual.to_owned()),
        value => coerce::string(value).ok_or_else(unread),
    };
    Ok(Some(json!({
        "line_id": told("lineId", "")?,
        "item_title": told("itemTitle", "Item")?,
        "gallery": gallery,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_are_asked_for_by_either_name_and_once_each() {
        for (query, told) in [
            (
                "orderId=ord_2&orderId=ord_1&orderId=%20ord_2",
                Ok(&["ord_2", "ord_1"][..]),
            ),
            ("orderIds=ord_1,%20ord_2,,ord_1", Ok(&["ord_1", "ord_2"])),
            ("orderIds=ord_1&orderId=ord_2", Ok(&["ord_2"])),
            ("orderId=&orderId=ord_1", Ok(&["ord_1"])),
            ("", Err(NONE_ASKED)),
            ("orderId=&orderIds=ord_1", Err(NONE_ASKED)),
            ("orderIds=%20,", Err(NONE_ASKED)),
            ("orderId=%20", Err(NOT_AN_ORDER)),
        ] {
            let query = Query::parse(Some(query));
            assert_eq!(asked(&query).as_deref(), told.as_ref().map(|ids| *ids));
        }
    }

    fn snapshot(photo: &str) -> Value {
        let key = |role: &str| format!("marketplace/listings/lst_1/{photo}/{role}-1.webp");
        let asset = |role: &str| json!({ "role": role, "storageKey": key(role) });
        json!({
            "evidence": [{
                "photoId": photo, "sortOrder": 0, "assets": [asset("source"), asset("thumbnail")],
            }],
        })
    }

    fn told(photos: Option<&Base>, snapshots: Value) -> Result<Value, Failed> {
        let row = json!({ "order_id": "ord_1", "listing_evidence_snapshots": snapshots });
        let Value::Object(row) = row else {
            unreachable!()
        };
        let mut row = order(photos, row)?;
        Ok(row.remove("listing_evidence").unwrap())
    }

    #[test]
    fn a_line_is_told_with_its_photos_or_not_at_all() {
        let base = Base::of("https://photos.example.com", false);
        let lines = json!([
            { "lineId": "lin_1", "itemTitle": "Card", "listingEvidenceSnapshot": snapshot("pho_1") },
            { "listingEvidenceSnapshot": snapshot("pho_2") },
            { "lineId": "lin_3", "listingEvidenceSnapshot": { "evidence": [] } },
            { "lineId": "lin_4", "listingEvidenceSnapshot": null },
            null,
            "lin_6",
        ]);
        let evidence = told(base.as_ref(), lines.clone()).unwrap();
        let named = |at: usize| (evidence[at]["line_id"].clone(), &evidence[at]["item_title"]);
        assert_eq!(evidence.as_array().unwrap().len(), 2);
        assert_eq!(named(0), (json!("lin_1"), &json!("Card")));
        assert_eq!(named(1), (json!(""), &json!("Item")));
        assert_eq!(
            evidence[0]["gallery"][0]["assets"][0]["publicUrl"],
            "https://photos.example.com/marketplace/listings/lst_1/pho_1/thumbnail-1.webp"
        );
        assert_eq!(told(None, lines), Ok(json!([])));
        assert_eq!(told(base.as_ref(), json!({})), Ok(json!([])));
        let broken = json!([{ "listingEvidenceSnapshot": { "evidence": 1 } }]);
        assert_eq!(told(base.as_ref(), broken), Err(unread()));
    }
}
