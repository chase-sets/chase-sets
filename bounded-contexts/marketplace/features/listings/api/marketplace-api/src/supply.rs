//! What a seller can list from stock, and where it is: `getInventoryItemSupply`,
//! `listSellerInventoryItemSupply` and `hasSellerSupplyLocationNamed` of `queries.ts`.

use crate::{HELD, Kinds, Row, asked, counted, mended, or_empty, or_no_address, or_none};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::json;

/// `supplyProductColumnsSql`: an item's options in words, and the measure its product ships at.
const PRODUCT: &str = "( \
    CASE WHEN catalog_item.product_schema IS NULL THEN NULL ELSE ( \
    SELECT string_agg(part, ' | ' ORDER BY ordinality) FROM ( \
    SELECT ordinality, \
    COALESCE(dimension->>'dimensionName', dimension->>'dimensionId') || ': ' || \
    COALESCE(option->'labels'->0->>'value', option->>'code', selection->>'optionId') AS part \
    FROM jsonb_array_elements(item.selected_options) WITH ORDINALITY AS selected(selection, ordinality) \
    LEFT JOIN LATERAL ( \
    SELECT dimension \
    FROM jsonb_array_elements(COALESCE(catalog_item.product_schema->'dimensions', '[]'::jsonb)) AS dimension \
    WHERE dimension->>'dimensionId' = selection->>'dimensionId' \
    ) matched_dimension ON TRUE \
    LEFT JOIN LATERAL ( \
    SELECT option \
    FROM jsonb_array_elements(COALESCE(matched_dimension.dimension->'allowedOptions', '[]'::jsonb)) AS option \
    WHERE option->>'optionId' = selection->>'optionId' \
    ) matched_choice ON TRUE \
    ) parts) END) AS product_summary, \
    ( \
    SELECT measure \
    FROM jsonb_array_elements(COALESCE(catalog_item.product_measure_snapshots, '[]'::jsonb)) AS measure \
    WHERE measure->>'productId' = item.product_id LIMIT 1 \
    ) AS product_measure_snapshot";

/// What of the item no one holds.
const LEFT: &str = "item.total_quantity - COALESCE(active_holds.held_quantity, 0)";

const NAMED: &str = "SELECT EXISTS( \
    SELECT 1 FROM marketplace_supply_locations \
    WHERE account_id = $1 AND name = $2 AND is_archived = false) AS exists";

/// The items `chosen` says, each with the place it is kept at. One whose place is not known is left out.
fn items(chosen: &str) -> String {
    format!(
        "SELECT item.item_id, item.account_id, item.catalog_catalog_item_id, item.product_id, \
         catalog_item.language_code AS item_language_code, catalog_item.title AS item_title, \
         catalog_item.subtitle AS item_subtitle, item.selected_options, item.graded_card, {PRODUCT}, \
         item.storage_location_id, location.name AS storage_location_name, location.ship_from_code, \
         location.ship_from_address, item.total_quantity, {LEFT} AS available_quantity, \
         item.acquisition_cost_amount::text AS acquisition_cost_amount, \
         item.acquisition_cost_currency_code \
         FROM marketplace_supply_items AS item \
         INNER JOIN marketplace_supply_locations AS location \
         ON location.storage_location_id = item.storage_location_id \
         LEFT JOIN marketplace_catalog_items AS catalog_item \
         ON catalog_item.catalog_item_id = item.catalog_catalog_item_id {HELD} WHERE {chosen}"
    )
}

/// `GET /account/listing-inventory`: one item by its id, or the items there is something left of.
pub async fn list(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let page = match asked(query, 50.0, 250.0) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let item = query.get("inventoryItemId").map(js::trim);
    if let Some(item) = item.filter(|item| !item.is_empty()) {
        let mut left = Vec::new();
        if let Some(row) = single(db, account, item).await?
            && counted(Some(&row), "available_quantity")? > 0
        {
            left.push(row);
        }
        let total = left.len() as i64;
        return Ok(Answer::ok(crate::page(left, total)));
    }
    // Looked for as it was given, unless there is nothing in it.
    let card = query.get("catalogItemId");
    let card = card.filter(|card| !js::trim(card).is_empty());
    let mut binds = vec![Bind::Text(account)];
    binds.extend(card.map(Bind::Text));
    let of = card.map_or("", |_| "AND item.catalog_catalog_item_id = $2 ");
    let chosen = format!("item.account_id = $1 {of}AND {LEFT} > 0");
    let count = format!(
        "SELECT COUNT(*) AS count FROM marketplace_supply_items AS item {HELD} WHERE {chosen}"
    );
    let total = counted(rows::all(db, &count, &binds).await?.first(), "count")?;
    let sql = format!(
        "{} ORDER BY catalog_item.title ASC, item.product_id ASC, item.item_id ASC LIMIT ${} OFFSET ${}",
        items(&chosen),
        binds.len() + 1,
        binds.len() + 2
    );
    binds.extend([Bind::Whole(page.limit), Bind::Whole(page.offset)]);
    let found = rows::all(db, &sql, &binds).await?.into_iter();
    let found = found.map(told).collect::<Result<Vec<_>, _>>()?;
    Ok(Answer::ok(crate::page(found, total)))
}

/// One item of a seller's, whether or not there is something left of it: `getInventoryItemSupply`.
pub async fn single(db: &Pool, account: &str, item: &str) -> Result<Option<Row>, Failed> {
    let sql = items("item.item_id = $1 AND item.account_id = $2");
    let found = rows::all(db, &sql, &[Bind::Text(item), Bind::Text(account)]).await?;
    found.into_iter().next().map(told).transpose()
}

/// How many of an item no one holds, whoever's it is or only `account`'s. None where there is no such item.
pub async fn left(db: &Pool, item: &str, account: Option<&str>) -> Result<Option<i64>, Failed> {
    let sql = format!(
        "SELECT {LEFT} AS available_quantity FROM marketplace_supply_items AS item \
         INNER JOIN marketplace_supply_locations AS location \
         ON location.storage_location_id = item.storage_location_id {HELD} \
         WHERE item.item_id = $1 AND ($2::text IS NULL OR item.account_id = $2)"
    );
    let found = rows::all(db, &sql, &[Bind::Text(item), Bind::Maybe(account)]).await?;
    let left = found
        .first()
        .map(|row| counted(Some(row), "available_quantity"));
    left.transpose()
}

fn told(mut row: Row) -> Result<Row, Failed> {
    let kinds: &Kinds = &[
        ("selected_options", or_empty),
        ("product_measure_snapshot", or_none),
        ("graded_card", or_none),
        ("ship_from_address", or_no_address),
    ];
    mended(&mut row, kinds)?;
    Ok(row)
}

/// `GET /account/supply-locations/exists`
pub async fn is_named(db: &Pool, account: &str, name: Option<&str>) -> Result<Answer, Failed> {
    let name = js::trim(name.unwrap_or_default());
    let exists = if name.is_empty() {
        false.into()
    } else {
        let found = rows::all(db, NAMED, &[Bind::Text(account), Bind::Text(name)]).await?;
        let exists = found.first().and_then(|row| row.get("exists")).cloned();
        exists.ok_or_else(rows::unread)?
    };
    Ok(Answer::ok(json!({ "exists": exists })))
}
