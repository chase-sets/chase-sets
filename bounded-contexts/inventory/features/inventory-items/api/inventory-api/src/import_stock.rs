//! What the stock a seller has says of a file's rows that set it: `readStockEntries`,
//! `findGradedEbayRows` and `refuseUnclearStockRows` of `import-batches/api/runtime.ts`. Which rows
//! those are, and what their seller reads, is the import jobs' to say
//! (`chase-sets-inventory-import-batch-jobs-runner`).

use crate::{
    Row,
    mutations::{Stop, text as bind},
    text,
};
use chase_sets_api_mounts::rows;
use chase_sets_event_store::{Param, Session, Type};
use chase_sets_inventory_import_batch_jobs_runner::{
    input::setting,
    plan::{Entry, Target, Unclear, unclear},
    selection::{Schema, read_choices},
    statements,
};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// As many rows as are asked about at a time.
const PAGE: usize = 500;

pub const CHANGED: &str =
    "Import rows changed before they could be refused; reconciliation is required.";

pub async fn read(session: &mut Session, sql: &str, binds: &[Param<'_>]) -> Result<Vec<Row>, Stop> {
    let rows = session.query(sql, binds).await?;
    let rows = rows
        .iter()
        .map(|row| node_row(row).map_err(|_| rows::unread().into()));
    rows.collect()
}

/// What the seller has of each of these stocks, oldest first.
pub async fn entries(
    session: &mut Session,
    account: &str,
    targets: impl IntoIterator<Item = &Target>,
) -> Result<HashMap<Target, Vec<Entry>>, Stop> {
    let targets = targets.into_iter().map(|[item, product, location]| {
        json!({ "catalog_item_id": item, "product_id": product, "storage_location_id": location })
    });
    let targets = js::stringify(&targets.collect());
    let binds = [bind(&account), bind(&targets)];
    let mut entries: HashMap<Target, Vec<Entry>> = HashMap::new();
    for row in read(session, statements::ENTRIES, &binds).await? {
        let named = |name| text(&row, name).map(str::to_owned);
        let target = [
            named("catalog_item_id")?,
            named("product_id")?,
            named("storage_location_id")?,
        ];
        let count = |name| {
            let count = row.get(name).and_then(Value::as_i64);
            count.ok_or_else(rows::unread)
        };
        entries.entry(target).or_default().push(Entry {
            item: named("item_id")?,
            total: count("total_quantity")?,
            held: count("held_quantity")?,
            card: row["names_card"] == true,
        });
    }
    Ok(entries)
}

/// Which of these rows are of a graded card, in a file that has a place for certificates.
pub async fn are_graded(
    session: &mut Session,
    batch: &str,
    rows: &[&str],
) -> Result<HashSet<String>, Stop> {
    let mut graded = HashSet::new();
    for page in rows.chunks(PAGE) {
        let binds = [bind(&batch), (&page as _, Type::TEXT_ARRAY)];
        for row in read(session, statements::GRADED, &binds).await? {
            let schema = Schema::read(&row["product_schema"]);
            let choices = read_choices(&row["selected_options"]);
            if schema.is_some_and(|schema| schema.names_graded(&choices)) {
                graded.insert(text(&row, "row_id")?.to_owned());
            }
        }
    }
    Ok(graded)
}

/// Refuses the rows that can't say how much stock to set, and answers what the seller reads on the
/// first of them. Stock that is held is left to the import, as a hold can end.
pub async fn refuse_unclear(
    session: &mut Session,
    [account, batch]: [&str; 2],
) -> Result<Option<String>, Stop> {
    let shared = [bind(&batch), bind(&account)];
    let rows = read(session, statements::SHARED, &shared).await?;
    let settings = rows.iter().map(setting).collect::<Result<Vec<_>, _>>();
    let settings = settings.map_err(|_| rows::unread())?;
    let settings: Vec<_> = settings.into_iter().flatten().collect();
    if settings.is_empty() {
        return Ok(None);
    }
    let targets: HashSet<_> = settings.iter().map(|(target, _)| target).collect();
    let stock = entries(session, account, targets).await?;
    let refused = unclear(&settings, &stock);
    let asked = refused.iter().filter(|row| row.graded.is_some());
    let asked: Vec<&str> = asked.map(|row| row.row.as_str()).collect();
    let graded = are_graded(session, batch, &asked).await?;
    let said = |row: Unclear| row.said(&graded);
    let said: Vec<_> = refused.into_iter().map(said).collect();
    if said.is_empty() {
        return Ok(None);
    }
    let refusals = said.iter();
    let refusals = refusals.map(|(row, message)| json!({ "row_id": row, "message": message }));
    let refusals = js::stringify(&refusals.collect());
    let binds = [bind(&batch), bind(&refusals)];
    let stored = session.execute(statements::REFUSE, &binds).await?;
    if usize::try_from(stored) != Ok(said.len()) {
        return Err(Stop::refused(CHANGED));
    }
    session.query(statements::COUNTS, &[bind(&batch)]).await?;
    Ok(said.into_iter().next().map(|(_, message)| message))
}
