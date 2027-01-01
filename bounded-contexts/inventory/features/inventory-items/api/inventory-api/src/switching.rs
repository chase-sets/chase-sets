//! How far a seller's record of their stock got, and how it compares: `ledgerSummary` and `holdings`
//! of `import-batches/read-model/ledger.ts`, and the read of `ledger-route.ts`.

use crate::{
    Row,
    comparison::{Comparing, Stock},
    counted, is_uuid,
    ledger::FILE,
    safe, text, uncached,
};
use chase_sets_api_mounts::{Answer, Failed, Query, rows};
use chase_sets_event_store::{Param, Pool, Session, Type, room};
use chase_sets_projection_runner::postgres::row::node_row;
use http::StatusCode;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// How far a page may begin.
const FURTHEST: i64 = 10_000_000;

const ISOLATE: &str = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY";

const RUN: &str = "SELECT run.run_id::text AS run_id, run.source, run.as_of, run.parts, run.expected, run.received, run.staged \
    FROM inventory_switch_runs AS run \
    WHERE run.account_id = $1 AND ($2::text IS NULL OR run.run_id = $2::text::uuid) \
    ORDER BY run.touched_at DESC, run.run_id LIMIT 1";

const CUTOVER: &str =
    "SELECT status, drift FROM inventory_switch_cutover_baselines WHERE account_id = $1";

/// The records of a run and what each one says. Every record is looked up by its whole key: a plain
/// join leaves the way to the planner, which has no figures yet for a file that has just come in.
macro_rules! records {
    () => {
        "FROM inventory_switch_members AS m \
            CROSS JOIN LATERAL (SELECT saved.digest, saved.facts FROM inventory_switch_revisions AS saved \
                WHERE saved.account_id = m.account_id AND saved.source = m.source AND saved.kind = m.kind \
                    AND saved.record_id = m.record_id AND saved.revision = m.revision OFFSET 0) AS r \
            WHERE m.account_id = $1 AND m.run_id = $2::text::uuid"
    };
}
pub(crate) use records;

const STOCK: &str = concat!(
    "SELECT r.facts ",
    records!(),
    " AND m.kind = 'stock' ORDER BY m.record_id"
);

const HISTORY: &str = concat!(
    "SELECT count(*)::int AS total, \
        count(*) FILTER (WHERE m.kind = 'receipt')::int AS receipts, \
        count(*) FILTER (WHERE m.kind = 'order')::int AS orders, \
        count(*) FILTER (WHERE r.facts#>>'{cost,kind}' = 'unknown')::int AS unknown_cost, \
        coalesce(sum((r.facts->>'quantity')::bigint) FILTER (WHERE m.kind = 'pending'), 0)::text AS pending ",
    records!(),
    " AND m.kind <> 'stock'"
);

const EXCLUDED: &str = "SELECT coalesce(sum(i.total_quantity), 0) AS units FROM inventory_items AS i \
    JOIN inventory_storage_locations AS l ON l.account_id = i.account_id AND l.storage_location_id = i.storage_location_id \
    WHERE i.account_id = $1 AND (l.is_archived OR i.graded_card IS NOT NULL)";

const HOLDINGS: &str = "WITH mappings AS (SELECT *, count(*) OVER (PARTITION BY normalized_seller_sku) AS choices \
        FROM inventory_import_account_sku_mappings WHERE account_id = $1 AND $2::text[] IS NULL), \
    targets AS (SELECT catalog_item_id, selected_options, array_agg(seller_sku ORDER BY normalized_seller_sku) AS skus \
            FROM mappings WHERE choices = 1 GROUP BY catalog_item_id, selected_options \
        UNION ALL \
        SELECT catalog_item_id, selected_options, array_agg(substr(external_key, 5) ORDER BY external_key) AS skus \
            FROM inventory_catalog_external_product_references \
            WHERE provider_key = 'tcgplayer' AND external_key = ANY($2::text[]) GROUP BY catalog_item_id, selected_options), \
    reserved AS (SELECT item_id, sum(quantity)::integer AS held FROM inventory_holds \
        WHERE account_id = $1 AND status = 'active' GROUP BY item_id), \
    active AS (SELECT i.catalog_catalog_item_id AS catalog_item_id, i.selected_options, i.item_id, l.name, \
            i.total_quantity - coalesce(r.held, 0) AS available \
        FROM inventory_items AS i \
        JOIN inventory_storage_locations AS l \
            ON l.account_id = i.account_id AND l.storage_location_id = i.storage_location_id \
        LEFT JOIN reserved AS r ON r.item_id = i.item_id \
        WHERE i.account_id = $1 AND NOT l.is_archived AND i.graded_card IS NULL) \
    SELECT jsonb_build_array(catalog_item_id, selected_options)::text AS target, i.item_id AS item, \
        coalesce(i.name, '') AS location, coalesce(i.available, 0) AS available, \
        coalesce(t.skus, ARRAY[]::text[]) AS skus, c.title, c.subtitle AS printing, c.language_code AS language, \
        ARRAY(SELECT o.label FROM jsonb_array_elements(selected_options) AS choice \
            JOIN inventory_catalog_dimension_options AS o ON o.option_id = choice->>'optionId' \
            WHERE o.label <> '') AS options \
    FROM active AS i FULL JOIN targets AS t USING (catalog_item_id, selected_options) \
    LEFT JOIN inventory_catalog_items AS c USING (catalog_item_id) \
    WHERE ($2::text[] IS NULL AND i.item_id IS NOT NULL) OR ($2::text[] IS NOT NULL AND t.skus IS NOT NULL) \
    ORDER BY i.name, i.item_id";

pub async fn all(db: &mut Session, sql: &str, params: &[Param<'_>]) -> Result<Vec<Row>, Failed> {
    let found = db.query(sql, params).await?;
    let read = found
        .iter()
        .map(|row| node_row(row).map_err(|_| rows::unread()));
    read.collect()
}

/// How many rows of a long statement are here at once.
const PAGE: u32 = 500;

/// A statement of any number of rows, which are all as they were when it was opened. It lasts as long
/// as the transaction, or until it is closed.
pub(crate) struct Long(&'static str);

impl Long {
    pub async fn open(
        db: &mut Session,
        name: &'static str,
        sql: &str,
        params: &[Param<'_>],
    ) -> Result<Self, Failed> {
        // It is read to its end, which the planner does not expect.
        db.execute("SET LOCAL cursor_tuple_fraction = 1", &[])
            .await?;
        let open = format!("DECLARE {name} SCROLL CURSOR FOR {sql}");
        db.execute(&open, params).await?;
        Ok(Self(name))
    }

    /// The next rows, each handed over and dropped. It says how many there were.
    async fn next(
        &self,
        db: &mut Session,
        count: u32,
        mut take: impl FnMut(Row) -> Result<(), Failed>,
    ) -> Result<u32, Failed> {
        let next = format!("FETCH {count} FROM {}", self.0);
        let (found, taken) = db
            .query_into(&next, &[], |found| {
                let mut rows = found.iter();
                let taken = rows.try_for_each(|row| {
                    let row = node_row(row).map_err(|_| rows::unread())?;
                    take(row)
                });
                (found.len() as u32, taken)
            })
            .await?;
        taken.map(|()| found)
    }

    /// All that are left. `kept` is how many bytes are kept of them so far.
    pub async fn each<T>(
        &self,
        db: &mut Session,
        kept: &mut T,
        mut take: impl FnMut(&mut T, Row) -> Result<(), Failed>,
        bytes: impl Fn(&T) -> usize,
    ) -> Result<(), Failed> {
        let mut counted = bytes(kept);
        loop {
            let found = self.next(db, PAGE, |row| take(kept, row)).await?;
            let now = bytes(kept);
            room::makes(now.saturating_sub(counted)).await?;
            counted = now;
            if found < PAGE {
                return Ok(());
            }
        }
    }

    /// Goes back to where this many rows are behind.
    async fn goes(&self, db: &mut Session, behind: u32) -> Result<(), Failed> {
        let goes = format!("MOVE ABSOLUTE {behind} FROM {}", self.0);
        db.execute(&goes, &[]).await?;
        Ok(())
    }

    /// The rows that stand at these places. Those near each other are read together.
    async fn at<T>(
        &self,
        db: &mut Session,
        places: &BTreeSet<u32>,
        read: impl Fn(Row) -> Result<T, Failed>,
    ) -> Result<BTreeMap<u32, T>, Failed> {
        let mut found = BTreeMap::new();
        let mut from = 0;
        while let Some(&first) = places.range(from..).next() {
            let near = places.range(first..first.saturating_add(PAGE));
            let last = near.last().copied().unwrap_or(first);
            self.goes(db, first).await?;
            let mut at = first;
            let count = last - first + 1;
            self.next(db, count, |row| {
                if places.contains(&at) {
                    found.insert(at, read(row)?);
                }
                at += 1;
                Ok(())
            })
            .await?;
            from = last + 1;
        }
        Ok(found)
    }

    pub async fn close(self, db: &mut Session) -> Result<(), Failed> {
        db.execute(&format!("CLOSE {}", self.0), &[]).await?;
        Ok(())
    }
}

/// The facts of a record's row.
fn recorded(mut row: Row) -> Result<Stock, Failed> {
    rows::read(row.remove("facts").unwrap_or_default())
}

fn whole<T: DeserializeOwned>(row: Row) -> Result<T, Failed> {
    rows::read(Value::Object(row))
}

/// `GET /switching-tools`
pub async fn summary(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let run = query.get("run");
    let [offset, group_offset] = ["offset", "groupOffset"].map(|name| {
        let offset = safe(query.get(name), 0)?;
        (0..=FURTHEST).contains(&offset).then_some(offset as usize)
    });
    let refused = |status, code| Ok(uncached(Answer::refused(status, code, None), "no-store"));
    let (Some(offset), Some(group_offset), true) = (offset, group_offset, run.is_none_or(is_uuid))
    else {
        return refused(StatusCode::BAD_REQUEST, "invalid-page");
    };
    // Every statement reads the stock as it was at the first one.
    let mut db = db.session().await?;
    db.begin().await?;
    db.execute(ISOLATE, &[]).await?;
    let told = told(&mut db, account, run, offset, group_offset).await?;
    db.commit().await?;
    match told {
        Some(told) => Ok(uncached(Answer::ok(Value::Object(told)), "no-store")),
        None => refused(StatusCode::NOT_FOUND, "missing-ledger"),
    }
}

fn blocked(blockers: &[&str]) -> Value {
    json!({ "allowed": false, "blockers": blockers })
}

fn add<const N: usize>(told: &mut Map<String, Value>, parts: [(&str, Value); N]) {
    told.extend(parts.map(|(name, value)| (name.to_owned(), value)));
}

/// None where the run that was asked for is not this account's.
pub async fn told(
    db: &mut Session,
    account: &str,
    run: Option<&str>,
    offset: usize,
    group_offset: usize,
) -> Result<Option<Map<String, Value>>, Failed> {
    let owner: Param<'_> = (&account, Type::TEXT);
    let found = all(db, RUN, &[owner.clone(), (&run, Type::TEXT)]).await?;
    let mut told = Map::new();
    let nobody = json!({ "state": "unverified", "quietSince": null, "quietRequired": null });
    add(
        &mut told,
        [("otherWriter", nobody), ("confirmedAt", Value::Null)],
    );
    let Some(found) = found.first() else {
        let nothing = blocked(&["no-records"]);
        add(
            &mut told,
            [("status", "empty".into()), ("activation", nothing)],
        );
        return Ok(run.is_none().then_some(told));
    };
    let source = text(found, "source")?;
    let is_file = source.starts_with(FILE);
    let at = found["as_of"].clone();
    let (imported, dated) = if is_file {
        (at, Value::Null)
    } else {
        (Value::Null, at)
    };
    add(
        &mut told,
        [
            ("run", found["run_id"].clone()),
            ("source", if is_file { "TCGplayer" } else { source }.into()),
            (
                "sourceKind",
                if is_file { "tcgplayer-file" } else { "ledger" }.into(),
            ),
            ("importedAt", imported),
            ("asOf", dated),
            ("parts", found["parts"].clone()),
            ("received", found["received"].clone()),
            ("expected", found["expected"].clone()),
            ("staged", found["staged"].clone()),
        ],
    );
    let cutover = all(db, CUTOVER, std::slice::from_ref(&owner))
        .await?
        .pop()
        .map(|row| {
            let drift = Some(&row["drift"]).filter(|drift| drift.is_array());
            json!({ "status": row["status"], "drift": drift })
        });
    let cutover = json!(cutover);
    let count = |column| counted(Some(found), column);
    let (received, expected) = (count("received")?, count("expected")?);
    if count("parts")? != received || count("staged")? != expected {
        add(
            &mut told,
            [
                ("cutover", cutover),
                ("status", "partial".into()),
                ("nextPart", (received + 1).into()),
                ("activation", blocked(&["incomplete"])),
            ],
        );
        return Ok(Some(told));
    }

    let run = text(found, "run_id")?;
    let of = [owner.clone(), (&run, Type::TEXT)];
    // The seller's raw stock at locations in use, by the seller's own SKUs, or by those of a file.
    let stock = Long::open(db, "switching_stock", STOCK, &of).await?;
    let mut skus = None;
    if is_file {
        let mut named = Vec::new();
        let take = |named: &mut Vec<String>, row| {
            named.push(format!("sku:{}", recorded(row)?.sku));
            Ok(())
        };
        // Once as they are here, and once as they are sent.
        let bytes = |named: &Vec<String>| 2 * (64 * named.len());
        stock.each(db, &mut named, take, bytes).await?;
        stock.goes(db, 0).await?;
        skus = Some(named);
    }
    let of_stock = [owner.clone(), (&skus, Type::TEXT_ARRAY)];
    let held = Long::open(db, "switching_holdings", HOLDINGS, &of_stock).await?;
    let mut comparing = Comparing::new(is_file);
    let take = |comparing: &mut Comparing, row| {
        comparing.held(&whole(row)?);
        Ok(())
    };
    held.each(db, &mut comparing, take, Comparing::bytes)
        .await?;
    let take = |comparing: &mut Comparing, row| {
        comparing.recorded(&recorded(row)?);
        Ok(())
    };
    stock
        .each(db, &mut comparing, take, Comparing::bytes)
        .await?;
    let (stocked, pending) = comparing.stock();
    let outcome = comparing.outcome(offset, group_offset);
    let differences = outcome.differences;
    let (lines, items) = outcome.named();
    let lines = stock.at(db, &lines, recorded).await?;
    let items = held.at(db, &items, whole).await?;
    let comparison = outcome.told(&lines, &items).ok_or_else(rows::unread)?;
    stock.close(db).await?;
    held.close(db).await?;
    let history = all(db, HISTORY, &of).await?.pop();
    let history = history.ok_or_else(rows::unread)?;
    if stocked as i64 + counted(Some(&history), "total")? != expected {
        return Err(Failed(
            "a run has not the rows it was completed with".into(),
        ));
    }
    let excluded = match is_file {
        true => None,
        false => Some(counted(
            all(db, EXCLUDED, &[owner]).await?.first(),
            "units",
        )?),
    };
    let blockers = [
        ("writer-unverified", true),
        ("file-scope-only", is_file),
        ("pending-edits", pending > 0),
        ("no-baseline", stocked == 0),
        ("stock-differences", differences > 0),
    ];
    let blockers = blockers.into_iter().filter(|(_, is_met)| *is_met);
    let blockers: Vec<&str> = blockers.map(|(name, _)| name).collect();
    let status = match (stocked == 0, differences, is_file) {
        (true, ..) => "no-baseline",
        (false, 1.., _) => "review",
        (false, 0, true) => "file-compared",
        (false, 0, false) => "matched",
    };
    add(
        &mut told,
        [
            ("pendingEdits", pending.into()),
            ("status", status.into()),
            ("activation", blocked(&blockers)),
            (
                "history",
                json!({
                    "orders": history["orders"],
                    "receipts": history["receipts"],
                    "pending": counted(Some(&history), "pending")?,
                    "unknownCost": history["unknown_cost"],
                }),
            ),
            ("cutover", cutover),
            ("excludedUnits", json!(excluded)),
            ("comparison", comparison),
        ],
    );
    Ok(Some(told))
}
