//! The seller's entries of a stock, as a row about to change it must see them, and
//! the rows of a batch that cannot say how much of it to set (`lockStockEntries` and
//! `refuseUnclearStockRows` of api/runtime.ts).
use super::{Error, Handler, batch, column, commit::Undone, execute, query, whole};
use crate::{
    input::setting,
    plan::{Entry, Plan, Setting, Target, on_hand, plan},
    selection::{Schema, read_choices},
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use tokio_postgres::Row;

const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
/// `listStockEntries`.
pub(crate) const ENTRIES: &str = "SELECT
       item.item_id,
       item.catalog_catalog_item_id AS catalog_item_id,
       item.product_id,
       item.storage_location_id,
       item.total_quantity,
       COALESCE(active_holds.held_quantity, 0)::integer AS held_quantity,
       item.graded_card->>'certificationNumber' IS NOT NULL AS names_card
     FROM jsonb_to_recordset($2::jsonb) AS target(catalog_item_id text, product_id text, storage_location_id text)
     JOIN inventory_items AS item
       ON item.account_id = $1
      AND item.catalog_catalog_item_id = target.catalog_item_id
      AND item.product_id = target.product_id
      AND item.storage_location_id = target.storage_location_id
     LEFT JOIN LATERAL (
       SELECT SUM(quantity)::integer AS held_quantity
       FROM inventory_holds
       WHERE inventory_holds.item_id = item.item_id
         AND status = 'active'
     ) AS active_holds
       ON true
     ORDER BY item.created_at ASC, item.item_id ASC";
/// `listItemIdsAheadOfStockList`.
pub(crate) const AHEAD: &str = "SELECT item.item_id, NULL::timestamptz AS written_at
     FROM inventory_items AS item
     JOIN event_store_streams AS stream ON stream.stream_id = 'inventory.item-' || item.item_id
     WHERE item.account_id = $1
       AND item.storage_location_id = $2
       AND item.catalog_catalog_item_id = $3
       AND item.product_id = $4
       AND stream.current_version > item.last_stream_version
     UNION ALL
     SELECT import_row.committed_inventory_item_id, min(import_row.committed_at)
     FROM inventory_import_batches AS batch
     JOIN inventory_import_batch_rows AS import_row ON import_row.batch_id = batch.batch_id
     JOIN event_store_streams AS stream ON stream.stream_id = 'inventory.item-' || import_row.committed_inventory_item_id
     WHERE batch.account_id = $1
       AND import_row.storage_location_id = $2
       AND import_row.catalog_item_id = $3
       AND import_row.product_id = $4
       AND import_row.status = 'committed'
       AND import_row.committed_inventory_item_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM inventory_items AS item WHERE item.item_id = import_row.committed_inventory_item_id
       )
     GROUP BY import_row.committed_inventory_item_id
     ORDER BY written_at NULLS FIRST, item_id";
/// `importedMeanwhile`.
pub(crate) const IMPORTED: &str = "SELECT 1 FROM inventory_import_batch_rows
       WHERE batch_id = $1 AND row_id = ANY($2::text[]) AND status = 'committed'
       LIMIT 1";
/// `listSharedStockRows`.
pub(crate) const SHARED: &str = "WITH replacing AS (
       SELECT row_id, catalog_item_id, product_id, storage_location_id,
         count(*) OVER (PARTITION BY catalog_item_id, product_id, storage_location_id) AS rows_for_stock
       FROM inventory_import_batch_rows
       WHERE batch_id = $1 AND quantity_mode = 'replace' AND status IN ('accepted', 'committed')
         AND catalog_item_id IS NOT NULL AND product_id IS NOT NULL AND storage_location_id IS NOT NULL
     ), several AS (
       SELECT catalog_catalog_item_id, product_id, storage_location_id
       FROM inventory_items
       WHERE account_id = $2
       GROUP BY catalog_catalog_item_id, product_id, storage_location_id
       HAVING count(*) > 1
     )
     SELECT import_row.row_id, import_row.row_number, import_row.status, import_row.quantity_mode,
       import_row.raw_row, import_row.set_quantity, import_row.catalog_item_id, import_row.product_id,
       import_row.storage_location_id
     FROM replacing
     LEFT JOIN several ON several.catalog_catalog_item_id = replacing.catalog_item_id
       AND several.product_id = replacing.product_id
       AND several.storage_location_id = replacing.storage_location_id
     JOIN inventory_import_batch_rows AS import_row ON import_row.row_id = replacing.row_id
     WHERE replacing.rows_for_stock > 1 OR several.product_id IS NOT NULL
       OR (import_row.set_quantity = 0 AND import_row.raw_row->>'namesOneCard' = 'true')
     ORDER BY import_row.row_number";
/// `findGradedEbayRows`, of as many rows as it asks for at a time.
pub(crate) const GRADED: &str = "SELECT import_row.row_id, import_row.selected_options, item.product_schema
       FROM inventory_import_batches AS batch
       JOIN inventory_import_batch_rows AS import_row ON import_row.batch_id = batch.batch_id
       JOIN inventory_catalog_items AS item ON item.catalog_item_id = import_row.catalog_item_id
       WHERE batch.batch_id = $1 AND batch.source_key = 'ebay-csv' AND import_row.row_id = ANY($2::text[])";
const PAGE: usize = 500;

/// The seller's entries of these stocks as their list has them, oldest first.
async fn entries(
    handler: &Handler<'_>,
    account: &str,
    targets: impl Iterator<Item = &Target>,
) -> Result<HashMap<Target, Vec<Entry>>, Error> {
    let targets = targets.map(|[item, product, location]| {
        json!({
            "catalog_item_id": item,
            "product_id": product,
            "storage_location_id": location,
        })
    });
    let targets: Value = targets.collect();
    let mut found: HashMap<Target, Vec<Entry>> = HashMap::new();
    for row in query(handler, ENTRIES, &[&account, &targets]).await? {
        let target = [
            column(&row, "catalog_item_id")?,
            column(&row, "product_id")?,
            column(&row, "storage_location_id")?,
        ];
        found.entry(target).or_default().push(Entry {
            item: column(&row, "item_id")?,
            total: column::<i32>(&row, "total_quantity")?.into(),
            held: column::<i32>(&row, "held_quantity")?.into(),
            card: column(&row, "names_card")?,
        });
    }
    Ok(found)
}

/// The entries of one stock, which no other import changes until the transaction
/// ends. One that the list is behind on has its total from its own events, and no
/// holds, as those may be old too. Changing it checks the real ones.
pub(super) async fn locked(
    handler: &Handler<'_>,
    account: &str,
    target: &Target,
) -> Result<Vec<Entry>, Undone> {
    let key = js::stringify(&json!(target));
    let key = format!("inventory-import-stock/{account}/{key}");
    query(handler, LOCK, &[&key]).await?;
    // Asked first, so that an item the list catches up on in between is still read
    // from one of the two.
    let [item, product, location] = target;
    let ahead = query(handler, AHEAD, &[&account, location, item, product]).await?;
    let mut listed = entries(handler, account, [target].into_iter()).await?;
    let mut listed = listed.remove(target).unwrap_or_default();
    for row in &ahead {
        let item: String = column(row, "item_id")?;
        let history = handler
            .target_stream(&format!("inventory.item-{item}"))
            .await;
        let history = match history {
            // It has a gap, or an event that cannot be read.
            Err(Error::Handler) => return Err(Undone::Unreadable),
            history => history?,
        };
        let total = on_hand(&history, &item, account).ok_or(Undone::Unreadable)?;
        match listed.iter_mut().find(|entry| entry.item == item) {
            Some(entry) => (entry.total, entry.held) = (total, 0),
            // An import keeps no certificate number, so what it made names no card.
            None => listed.push(Entry {
                item,
                total,
                held: 0,
                card: false,
            }),
        }
    }
    Ok(listed)
}

/// Whether one of these rows was imported since the commit's rows were read. The
/// stock list may still be behind it.
pub(super) async fn imported_meanwhile(
    handler: &Handler<'_>,
    batch: &str,
    settings: &[Setting],
    rows: &[String],
) -> Result<bool, Error> {
    let rows: HashSet<_> = rows.iter().collect();
    let waiting = settings.iter().filter(|row| !row.imported);
    let waiting = waiting.map(|row| &row.id).filter(|id| rows.contains(id));
    let waiting: Vec<&String> = waiting.collect();
    let imported = query(handler, IMPORTED, &[&batch, &waiting]).await?;
    Ok(!imported.is_empty())
}

/// A row that its plan refuses, and the plan's words for it.
pub(super) struct Unclear {
    pub row: String,
    pub message: String,
    pub graded: Option<String>,
}

/// `planRefusalMessages`: what the seller reads on each of these rows.
pub(super) async fn told(
    handler: &Handler<'_>,
    batch: &str,
    rows: Vec<Unclear>,
) -> Result<Vec<(String, String)>, Error> {
    let asked = rows.iter().filter(|row| row.graded.is_some());
    let asked: Vec<_> = asked.map(|row| row.row.as_str()).collect();
    let mut graded = HashSet::new();
    for page in asked.chunks(PAGE) {
        let found = query(handler, GRADED, &[&batch, &page]).await?;
        for row in &found {
            if slab(row)? {
                graded.insert(column::<String>(row, "row_id")?);
            }
        }
    }
    let said = |of: Unclear| {
        let own = of.graded.filter(|_| graded.contains(&of.row));
        (of.row, own.unwrap_or(of.message))
    };
    Ok(rows.into_iter().map(said).collect())
}

fn slab(row: &Row) -> Result<bool, Error> {
    let choices: Option<Value> = column(row, "selected_options")?;
    let choices = choices.as_ref().map(read_choices).unwrap_or_default();
    let schema: Option<Value> = column(row, "product_schema")?;
    let schema = schema.as_ref().and_then(Schema::read);
    Ok(schema.is_some_and(|schema| schema.names_graded(&choices)))
}

/// Refuses the batch's Replace rows that can't say how much stock to set. Stock that
/// is held is left to the commit, as a hold can end.
pub(super) async fn refuse_unclear(
    handler: &Handler<'_>,
    batch: &str,
    account: &str,
) -> Result<(), Error> {
    let mut settings: HashMap<Target, Vec<Setting>> = HashMap::new();
    for row in query(handler, SHARED, &[&batch, &account]).await? {
        if let Some((target, setting)) = setting(&whole(&row)?)? {
            settings.entry(target).or_default().push(setting);
        }
    }
    if settings.is_empty() {
        return Ok(());
    }
    let entries = entries(handler, account, settings.keys()).await?;
    let mut unclear = Vec::new();
    for (target, rows) in &settings {
        let stock = entries.get(target).map(Vec::as_slice).unwrap_or_default();
        let mut plans = plan(rows, stock);
        for row in rows.iter().filter(|row| !row.imported) {
            if let Some(Plan::Refuse { message, graded }) = plans.remove(&row.id) {
                unclear.push(Unclear {
                    row: row.id.clone(),
                    message,
                    graded,
                });
            }
        }
    }
    if unclear.is_empty() {
        return Ok(());
    }
    refuse(handler, batch, &told(handler, batch, unclear).await?).await
}

/// `refuseAcceptedRows`.
pub(crate) const REFUSE: &str = "UPDATE inventory_import_batch_rows AS import_row
     SET status = 'rejected', validation_errors = jsonb_build_array(refusal.message), held_reason = NULL,
         commit_claim_token = NULL, commit_claimed_until = NULL, updated_at = clock_timestamp()
     FROM jsonb_to_recordset($2::jsonb) AS refusal(row_id text, message text)
     WHERE import_row.batch_id = $1 AND import_row.row_id = refusal.row_id AND import_row.status = 'accepted'";

/// Refuses these rows, which were accepted, in these words.
pub(super) async fn refuse(
    handler: &Handler<'_>,
    batch: &str,
    rows: &[(String, String)],
) -> Result<(), Error> {
    let refusals = rows.iter();
    let refusals = refusals.map(|(row, message)| json!({ "row_id": row, "message": message }));
    let refusals: Value = refusals.collect();
    let refused = execute(handler, REFUSE, &[&batch, &refusals]).await?;
    // Another changed them meanwhile.
    if usize::try_from(refused) != Ok(rows.len()) {
        return Err(Error::Handler);
    }
    batch::count(handler, batch).await
}
