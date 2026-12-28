//! Stock that came back and waits for a seller's word: `restock-decisions/read-model/queries.ts` and
//! the read of its `route.ts`.

use crate::{counted, refused, safe};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::json;

const USUAL: i64 = 50;
const MOST: i64 = 250;

pub const LIMIT_REFUSED: &str = "Restock page limit is invalid.";
pub const OFFSET_REFUSED: &str = "Restock page offset is invalid.";

const PENDING: &str = "WITH paged AS (SELECT *, COUNT(*) OVER()::integer AS total_count \
        FROM inventory_restock_decisions WHERE account_id = $1 AND status = 'pending' \
        ORDER BY pending_at DESC, decision_id ASC LIMIT $2 OFFSET $3) \
    SELECT paged.total_count, paged.decision_id, paged.last_stream_version AS version, paged.account_id, \
        paged.order_id, paged.item_id, catalog.title AS item_title, catalog.subtitle AS item_subtitle, \
        NULL::text AS product_summary, paged.quantity, paged.source, paged.source_ref, paged.shipment_id, \
        paged.return_reason, paged.status, paged.outcome, paged.damage_note, paged.pending_at, paged.decided_at, \
        paged.updated_at \
    FROM paged \
    LEFT JOIN inventory_items AS item ON item.item_id = paged.item_id \
    LEFT JOIN inventory_catalog_items AS catalog ON catalog.catalog_item_id = item.catalog_catalog_item_id \
    ORDER BY paged.pending_at DESC, paged.decision_id ASC";

const COUNT: &str = "SELECT COUNT(*) AS total FROM inventory_restock_decisions WHERE account_id = $1 AND status = 'pending'";

/// `GET /restock-decisions`
pub async fn pending(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let Some(limit) = safe(query.get("limit"), USUAL).filter(|limit| *limit > 0) else {
        return Ok(refused(LIMIT_REFUSED));
    };
    let Some(offset) = safe(query.get("offset"), 0).filter(|offset| *offset >= 0) else {
        return Ok(refused(OFFSET_REFUSED));
    };
    let account = Bind::Text(account);
    let page = [account, Bind::Whole(limit.min(MOST)), Bind::Whole(offset)];
    let mut items = rows::all(db, PENDING, &page).await?;
    let total = match items.first() {
        Some(row) => counted(Some(row), "total_count")?,
        None => counted(rows::all(db, COUNT, &[account]).await?.first(), "total")?,
    };
    for item in &mut items {
        item.shift_remove("total_count");
        let version = counted(Some(item), "version")?;
        item.insert("version".into(), version.into());
    }
    let count = items.len();
    Ok(Answer::ok(
        json!({ "items": items, "total": total, "count": count }),
    ))
}
