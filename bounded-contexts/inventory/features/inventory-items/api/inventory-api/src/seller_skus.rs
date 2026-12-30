//! Which items a seller's own SKUs stand for: `resolveAccountSellerSkusToInventoryItems` of
//! `import-batches/read-model/account-sku-mappings.ts`. It asks, and changes nothing.

use crate::{Row, distinct, mutations::text as bind, switching::all, text};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce};
use chase_sets_event_store::{Pool, Type};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashMap;

pub const MAPPINGS: &str = "SELECT normalized_seller_sku, catalog_item_id, selected_options \
    FROM inventory_import_account_sku_mappings \
    WHERE account_id = $1 AND normalized_seller_sku = ANY($2::text[])";
pub const HELD: &str = "SELECT item_id, catalog_catalog_item_id AS catalog_item_id, product_id, selected_options \
    FROM inventory_items WHERE account_id = $1 AND catalog_catalog_item_id = ANY($2::text[]) ORDER BY item_id";

/// A card with the options that were chosen: `accountSkuItemTargetKey`.
type Target = (String, String);

fn target(row: &Row, options: &Value) -> Result<Target, Failed> {
    Ok((
        text(row, "catalog_item_id")?.to_owned(),
        options.to_string(),
    ))
}

/// `POST /import-batches/account-sku-mappings/resolve-inventory-items`
pub async fn resolve(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let account = call.signed_in()?.account_id.clone();
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body).unwrap_or_default(),
        Err(unread) if unread.status == StatusCode::PAYLOAD_TOO_LARGE => return Ok(unread),
        Err(_) => Value::Null,
    };
    let given = body.get("sellerSkus").and_then(Value::as_array);
    let given = given.into_iter().flatten().map(|sku| {
        let sku = coerce::text(Some(sku)).ok_or_else(|| Failed("a SKU that has no text".into()))?;
        let known = js::trim(&sku).to_lowercase();
        Ok((sku, known))
    });
    let given = given.collect::<Result<Vec<(String, String)>, Failed>>()?;
    // The database holds none with a zero in it.
    let is_asked = |sku: &&str| !sku.is_empty() && !sku.contains('\0');
    let asked = given.iter().map(|(_, known)| known.as_str());
    let asked = distinct(asked.filter(is_asked));

    let mut db = db.session().await?;
    let mut mapped: HashMap<String, Vec<Row>> = HashMap::new();
    if !asked.is_empty() {
        for row in all(
            &mut db,
            MAPPINGS,
            &[bind(&account), (&asked, Type::TEXT_ARRAY)],
        )
        .await?
        {
            let sku = text(&row, "normalized_seller_sku")?.to_owned();
            mapped.entry(sku).or_default().push(row);
        }
    }
    // A SKU of two cards stands for neither.
    let single = mapped.values().filter(|rows| rows.len() == 1).flatten();
    let cards = single.map(|row| text(row, "catalog_item_id"));
    let cards = distinct(cards.collect::<Result<Vec<_>, _>>()?);
    let mut held: HashMap<Target, Vec<Row>> = HashMap::new();
    if !cards.is_empty() {
        for row in all(&mut db, HELD, &[bind(&account), (&cards, Type::TEXT_ARRAY)]).await? {
            let options = if row["selected_options"].is_null() {
                &json!([])
            } else {
                &row["selected_options"]
            };
            let target = target(&row, options)?;
            held.entry(target).or_default().push(row);
        }
    }
    drop(db);

    let told = given.iter().map(|(sku, known)| {
        let mapping = match mapped.get(known).map(Vec::as_slice) {
            None | Some([]) => return Ok(json!({ "sellerSku": sku, "status": "missing" })),
            Some([mapping]) => mapping,
            Some(several) => {
                let count = several.len();
                return Ok(
                    json!({ "sellerSku": sku, "status": "ambiguous", "mappingCount": count }),
                );
            }
        };
        let options = Some(&mapping["selected_options"]).filter(|options| options.is_array());
        let target = target(mapping, options.unwrap_or(&json!([])))?;
        let card = &mapping["catalog_item_id"];
        let items = held.get(&target).map_or(&[][..], Vec::as_slice);
        let Some(last) = items.last() else {
            return Ok(
                json!({ "sellerSku": sku, "status": "unmapped-item", "catalogItemId": card }),
            );
        };
        let ids: Vec<&Value> = items.iter().map(|item| &item["item_id"]).collect();
        Ok(json!({
            "sellerSku": sku,
            "status": "mapped",
            "inventoryItemId": last["item_id"],
            "inventoryItemIds": ids,
            "catalogItemId": card,
            "productId": last["product_id"],
        }))
    });
    let items = told.collect::<Result<Vec<_>, Failed>>()?;
    let count = items.len();
    Ok(Answer::ok(
        json!({ "items": items, "total": count, "count": count }),
    ))
}
