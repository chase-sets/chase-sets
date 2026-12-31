//! The seller's entries of a stock, as a row about to change it must see them, and
//! the rows of a batch that cannot say how much of it to set (`lockStockEntries` and
//! `refuseUnclearStockRows` of api/runtime.ts).
use super::{Error, Handler, batch, column, commit::Undone, execute, query, whole};
use crate::{
    input::setting,
    plan::{Entry, Setting, Target, Unclear, current, unclear},
    selection::{Schema, read_choices},
    statements::{ENTRIES, GRADED, REFUSE, SHARED},
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use tokio_postgres::Row;

const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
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
        let now = current(&history, &item, account).ok_or(Undone::Unreadable)?;
        match listed.iter_mut().find(|entry| entry.item == item) {
            Some(entry) => (entry.total, entry.held) = (now.total, 0),
            None => listed.push(Entry {
                item,
                total: now.total,
                held: 0,
                card: now.card,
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
    Ok(rows.into_iter().map(|row| row.said(&graded)).collect())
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
    let rows = query(handler, SHARED, &[&batch, &account]).await?;
    let settings = rows.iter().map(|row| Ok(setting(&whole(row)?)?));
    let settings = settings.collect::<Result<Vec<_>, Error>>()?;
    let settings: Vec<_> = settings.into_iter().flatten().collect();
    if settings.is_empty() {
        return Ok(());
    }
    let targets: HashSet<_> = settings.iter().map(|(target, _)| target).collect();
    let entries = entries(handler, account, targets.into_iter()).await?;
    let unclear = unclear(&settings, &entries);
    if unclear.is_empty() {
        return Ok(());
    }
    refuse(handler, batch, &told(handler, batch, unclear).await?).await
}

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
