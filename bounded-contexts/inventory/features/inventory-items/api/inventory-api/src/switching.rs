//! How far a seller's record of their stock got, and how it compares: `ledgerSummary` and `holdings`
//! of `import-batches/read-model/ledger.ts`, and the read of `ledger-route.ts`.

use crate::{
    Row,
    comparison::{Comparison, Holding, Stock, combined, compare},
    counted, is_uuid, safe, text, uncached,
};
use chase_sets_api_mounts::{Answer, Failed, Query, rows};
use chase_sets_event_store::{Param, Pool, Session, Type};
use chase_sets_projection_runner::postgres::row::node_row;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// How far a page may begin.
const FURTHEST: i64 = 10_000_000;
/// `tcgplayerFilePrefix`
const FILE: &str = "tcgplayer/";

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

async fn all(db: &mut Session, sql: &str, params: &[Param<'_>]) -> Result<Vec<Row>, Failed> {
    let found = db.query(sql, params).await?;
    let read = found
        .iter()
        .map(|row| node_row(row).map_err(|_| rows::unread()));
    read.collect()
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
async fn told(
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
    let facts = all(db, STOCK, &of).await?;
    let facts = facts.into_iter().map(|mut row| {
        let facts = row.remove("facts").unwrap_or_default();
        rows::read::<Stock>(facts)
    });
    let stock = facts.collect::<Result<Vec<_>, _>>()?;
    let holdings = holdings(db, owner.clone(), is_file.then_some(stock.as_slice())).await?;
    let Comparison {
        differences,
        told: comparison,
    } = compare(&stock, &holdings, offset, group_offset);
    let history = all(db, HISTORY, &of).await?.pop();
    let history = history.ok_or_else(rows::unread)?;
    if stock.len() as i64 + counted(Some(&history), "total")? != expected {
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
    let cards = stock.iter().filter_map(|row| row.source_card.as_ref());
    let pending = cards.filter(|card| card.pending != 0).count();
    let blockers = [
        ("writer-unverified", true),
        ("file-scope-only", is_file),
        ("pending-edits", pending > 0),
        ("no-baseline", stock.is_empty()),
        ("stock-differences", differences > 0),
    ];
    let blockers = blockers.into_iter().filter(|(_, is_met)| *is_met);
    let blockers: Vec<&str> = blockers.map(|(name, _)| name).collect();
    let status = match (stock.is_empty(), differences, is_file) {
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

/// The seller's raw stock at locations in use, by the seller's own SKUs, or by those of a file.
async fn holdings(
    db: &mut Session,
    owner: Param<'_>,
    file: Option<&[Stock]>,
) -> Result<Vec<Holding>, Failed> {
    let skus = file.map(|stock| stock.iter().map(|row| format!("sku:{}", row.sku)));
    let skus: Option<Vec<String>> = skus.map(Iterator::collect);
    let found = all(db, HOLDINGS, &[owner, (&skus, Type::TEXT_ARRAY)]).await?;
    let held = found.into_iter().map(|row| rows::read(Value::Object(row)));
    let held = held.collect::<Result<Vec<Holding>, _>>()?;
    Ok(if skus.is_some() { combined(held) } else { held })
}
