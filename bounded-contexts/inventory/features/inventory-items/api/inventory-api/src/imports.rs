//! The files a seller imported: `import-batches/read-model/queries.ts`, `connector-shadows.ts` and
//! the reads of the feature's `route.ts`.

use crate::{Row, counted, distinct, keyed, not_found, page, safe, selection, text};
use chase_sets_api_mounts::{
    Answer, Call, Caller, Failed, Query, job_events,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_inventory_import_batch_jobs_runner::adapters::PROFILES;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::LazyLock};

const USUAL: f64 = 25.0;
const MOST: f64 = 100.0;
const ROWS: i64 = 100;
/// The one reason a row is held for: `row-held-reason.ts`.
pub const HELD: &str = "tcgplayer_listing_review";

pub const NOT_FOUND: &str = "Import batch not found.";
pub const PAGE_REFUSED: &str = "Import row page is invalid.";

/// A batch Inventory made of a connector's own export. It is never applied.
const IS_SHADOW: &str = "EXISTS (SELECT 1 FROM inventory_import_connector_shadows AS shadow_marker \
    WHERE shadow_marker.batch_id = inventory_import_batches.batch_id)";
const IS_LISTED: &str = "account_id = $1 AND NOT EXISTS (SELECT 1 FROM inventory_import_connector_shadows AS superseded_shadow \
    WHERE superseded_shadow.batch_id = inventory_import_batches.batch_id AND superseded_shadow.superseded_at IS NOT NULL)";

/// A batch's columns: `IMPORT_BATCH_STATUS_SQL` among them.
static BATCH: LazyLock<String> = LazyLock::new(|| {
    let job = |kinds: &str, rest: &str| {
        format!(
            "EXISTS (SELECT 1 FROM inventory_import_batch_jobs AS job \
                WHERE job.payload->>'batchId' = inventory_import_batches.batch_id \
                AND job.payload->>'accountId' = inventory_import_batches.account_id \
                AND job.job_kind IN ({kinds}) AND {rest})"
        )
    };
    let create = "'create', 'create-snapshot-v1', 'create-connector-shadow-v1'";
    let failed = job(create, "job.status = 'failed'");
    let validating = job(create, "job.status IN ('queued', 'running')");
    let committing = job("'commit'", "job.status IN ('queued', 'running')");
    let ambiguous = job(
        create,
        "job.status = 'completed' \
            AND (job.progress->>'total')::integer <> inventory_import_batches.total_count",
    );
    format!(
        "batch_id, account_id, \
        CASE WHEN status = 'expired' AND NOT {IS_SHADOW} THEN 'expired' \
            WHEN total_count > 0 AND accepted_count > 0 AND committed_count = accepted_count THEN 'committed' \
            WHEN {failed} THEN 'failed-safe' \
            WHEN {validating} THEN 'validating' \
            WHEN {committing} THEN 'committing' \
            WHEN committed_count > 0 THEN 'partial' \
            WHEN {ambiguous} THEN 'ambiguous' \
            WHEN total_count > 0 THEN 'ready-to-commit' \
            ELSE 'uploaded' END AS status, \
        source_key, adapter_version, quantity_mode, default_storage_location_id, total_count, accepted_count, \
        rejected_count, committed_count, created_at, updated_at, \
        (SELECT jsonb_build_object( \
                'captured_at', to_char(shadow.captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                'superseded', shadow.superseded_at IS NOT NULL) \
            FROM inventory_import_connector_shadows AS shadow \
            WHERE shadow.batch_id = inventory_import_batches.batch_id \
                AND shadow.account_id = inventory_import_batches.account_id) AS connector_shadow"
    )
});

/// One batch, as a change needs it.
pub static HEAD: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} FROM inventory_import_batches WHERE batch_id = $1 AND account_id = $2",
        *BATCH
    )
});

static BATCHES: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT {} FROM inventory_import_batches WHERE {IS_LISTED} \
         ORDER BY updated_at DESC, batch_id DESC LIMIT $2 OFFSET $3",
        *BATCH
    )
});

static COUNT: LazyLock<String> = LazyLock::new(|| {
    format!("SELECT COUNT(*) AS count FROM inventory_import_batches WHERE {IS_LISTED}")
});

/// One batch, with `UNPRICED_COUNT_SQL`. Only the profiles without `nativePassthrough` read a file
/// of another marketplace.
static ONE: LazyLock<String> = LazyLock::new(|| {
    let profiles = PROFILES.as_array().into_iter().flatten();
    let marketplaces = profiles.filter(|profile| profile["nativePassthrough"] != true);
    let marketplaces = marketplaces.filter_map(|profile| profile["sourceKey"].as_str());
    let marketplaces: Vec<String> = marketplaces.map(|key| format!("'{key}'")).collect();
    format!(
        "SELECT {}, \
            (SELECT count(*)::integer FROM inventory_import_batch_rows AS held_row \
                WHERE held_row.batch_id = inventory_import_batches.batch_id AND held_row.status = 'rejected' \
                AND held_row.committed_at IS NULL AND held_row.held_reason = '{HELD}') AS held_count, \
            CASE WHEN {IS_SHADOW} THEN 0 ELSE \
                (SELECT count(*)::integer FROM inventory_import_batch_rows AS unpriced_row \
                    WHERE unpriced_row.batch_id = inventory_import_batches.batch_id \
                    AND inventory_import_batches.source_key IN ({}) \
                    AND unpriced_row.status = 'accepted' AND unpriced_row.total_quantity > 0 \
                    AND unpriced_row.source_price_amount IS NULL \
                    AND unpriced_row.raw_row->>'pendingQuantityDelta' IS NULL) END AS unpriced_count \
        FROM inventory_import_batches WHERE batch_id = $1 AND account_id = $2",
        *BATCH,
        marketplaces.join(", ")
    )
});

/// A purchase dated before `EARLIEST_ACQUISITION_AT` is told without its date.
pub const BATCH_ROWS: &str = "SELECT row_id, batch_id, row_number, status, raw_row, external_reference, row_fingerprint, \
        quantity_mode, quantity_delta, set_quantity, source_price_amount::text AS source_price_amount, \
        resolution_status, catalog_item_id, product_id, selected_options, storage_location_id, total_quantity, \
        CASE WHEN acquisition_occurred_at >= '1900-01-01T00:00:00Z'::timestamptz THEN acquisition_occurred_at END \
            AS acquisition_occurred_at, \
        acquisition_cost_amount::text AS acquisition_cost_amount, \
        NULLIF(raw_row->>'acquisitionCostCurrencyCode', '') AS acquisition_cost_currency_code, seller_sku, \
        listing_price_amount::text AS listing_price_amount, \
        NULLIF(raw_row->>'listingPriceCurrencyCode', '') AS listing_price_currency_code, listing_quantity_cap, \
        row_note, validation_errors, held_reason, committed_inventory_item_id, \
        CASE WHEN outbox.state = 'failed' THEN NULL ELSE import_row.committed_listing_id END AS committed_listing_id, \
        committed_at, import_row.created_at, import_row.updated_at, \
        to_char(import_row.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS row_version \
    FROM inventory_import_batch_rows AS import_row \
    LEFT JOIN inventory_import_draft_listing_outbox AS outbox \
        ON outbox.message_id = import_row.row_id AND outbox.import_batch_id = import_row.batch_id \
    WHERE import_row.batch_id = $1 ORDER BY import_row.row_number ASC LIMIT $2 OFFSET $3";

const NAMES: &str = "SELECT catalog_item_id, language_code, title, subtitle, card_variant, product_schema \
    FROM inventory_catalog_items WHERE catalog_item_id = ANY($1::text[])";

/// `canReadJob`: a job is only for the one who asked for it.
const JOB: &str = "SELECT job_id, job_kind, status, progress, result, error_message, created_at, started_at, completed_at, updated_at \
    FROM inventory_import_batch_jobs \
    WHERE job_id = $1 AND payload->>'accountId' = $2 AND event_context->>'tenantId' = $3 \
        AND event_context->'audit'->>'performedByUserId' = $4";

/// `GET /import-batches`
pub async fn list(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let page = match page(query, USUAL, MOST) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let account = Bind::Text(account);
    let total = rows::all(db, &COUNT, &[account]).await?;
    let binds = [account, Bind::Whole(page.limit), Bind::Whole(page.offset)];
    let items = rows::all(db, &BATCHES, &binds).await?;
    let count = items.len();
    Ok(Answer::ok(json!({
        "items": items,
        "total": counted(total.first(), "count")?,
        "count": count,
    })))
}

/// `GET /import-batches/sources`
pub fn sources() -> Answer {
    let count = PROFILES.as_array().map_or(0, Vec::len);
    Answer::ok(json!({ "items": *PROFILES, "total": count, "count": count }))
}

/// `GET /import-batches/jobs/{jobId}`
pub async fn job(db: &Pool, caller: &Caller, id: &str) -> Result<Answer, Failed> {
    let job = found(db, caller, id).await?;
    Ok(job.map_or_else(|| not_found(NOT_FOUND), Answer::ok))
}

async fn found(db: &Pool, caller: &Caller, id: &str) -> Result<Option<Value>, Failed> {
    let of = [id, &caller.account_id, &caller.tenant_id, &caller.user_id].map(Bind::Text);
    let job = rows::all(db, JOB, &of).await?.pop();
    Ok(job.map(|job| {
        json!({
        "jobId": job["job_id"],
        "jobKind": job["job_kind"],
        "status": job["status"],
        "progress": job["progress"],
        "result": job["result"],
        "errorMessage": job["error_message"],
        "createdAt": job["created_at"],
        "startedAt": job["started_at"],
        "completedAt": job["completed_at"],
        "updatedAt": job["updated_at"],
        })
    }))
}

const JOB_EVENTS: &str = chase_sets_api_mounts::job_events!(
    "inventory_import_batch_jobs",
    "inventory_import_batch_job_events"
);

/// `GET /import-batches/jobs/{jobId}/events`
pub async fn watched(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let (caller, id) = (
        call.signed_in()?.clone(),
        call.params.get("jobId").to_owned(),
    );
    if found(db, &caller, &id).await?.is_none() {
        return Ok(not_found(NOT_FOUND));
    }
    let key = format!("account:{}", caller.account_id);
    let of = (db.clone(), caller, id.clone());
    let now = move || {
        let (db, caller, id) = of.clone();
        async move { found(&db, &caller, &id).await }
    };
    let job = job_events::Stored::new(db, JOB_EVENTS, &id, now);
    Ok(Answer::feed(job_events::feed(&call, key, job)))
}

/// `GET /import-batches/{id}`: a batch with a page of its rows.
pub async fn single(db: &Pool, account: &str, id: &str, query: &Query) -> Result<Answer, Failed> {
    let limit = safe(query.get("limit"), ROWS).filter(|limit| (1..=ROWS).contains(limit));
    let offset = safe(query.get("offset"), 0).filter(|offset| *offset >= 0);
    let (Some(limit), Some(offset)) = (limit, offset) else {
        let status = StatusCode::BAD_REQUEST;
        return Ok(Answer::error(status, "invalid_page", PAGE_REFUSED));
    };
    let batch = read(db, [id, account], [limit, offset], true).await?;
    let batch = batch.map(|batch| Answer::ok(Value::Object(batch)));
    Ok(batch.unwrap_or_else(|| not_found(NOT_FOUND)))
}

/// A batch with every row it has, none of them by its card's name.
pub async fn whole(db: &Pool, account: &str, id: &str) -> Result<Option<Row>, Failed> {
    read(db, [id, account], [i64::MAX, 0], false).await
}

/// `getImportBatch`
async fn read(
    db: &Pool,
    [id, account]: [&str; 2],
    [limit, offset]: [i64; 2],
    is_named: bool,
) -> Result<Option<Row>, Failed> {
    let of = [Bind::Text(id), Bind::Text(account)];
    let Some(mut batch) = rows::all(db, &ONE, &of).await?.pop() else {
        return Ok(None);
    };
    let page = [Bind::Text(id), Bind::Whole(limit), Bind::Whole(offset)];
    let found = rows::all(db, BATCH_ROWS, &page).await?;
    let is_shadow = !batch["connector_shadow"].is_null();
    let from_list = batch["source_key"] == "saved-list";
    let ids = found.iter().filter(|_| is_named);
    let ids = ids.filter_map(|row| row["catalog_item_id"].as_str());
    let cards = match distinct(ids.filter(|id| !id.is_empty())) {
        ids if ids.is_empty() => HashMap::new(),
        ids => {
            let cards = rows::all(db, NAMES, &[Bind::Texts(&ids)]).await?;
            keyed(cards, "catalog_item_id")?
        }
    };
    let rows = found.into_iter().map(|row| {
        let card = row["catalog_item_id"].as_str().and_then(|id| cards.get(id));
        let needs_seller = !is_shadow && needs_seller(&row, from_list);
        named(normal(row), card, needs_seller)
    });
    let rows = rows.collect::<Result<Vec<_>, _>>()?;
    let (ready, can_commit) = ready(&batch)?;
    let [held, unpriced] = ["held_count", "unpriced_count"].map(|name| batch.shift_remove(name));
    for (name, value) in [
        ("held_count", held.unwrap_or_default()),
        ("unpriced_count", unpriced.unwrap_or_default()),
        ("can_commit", can_commit.into()),
        ("commit_ready_count", ready.into()),
        ("rows", json!(rows)),
    ] {
        batch.insert(name.into(), value);
    }
    Ok(Some(batch))
}

/// `importBatchCommitReadiness`: how many rows can be put into stock, and whether they can be now.
pub fn ready(batch: &Row) -> Result<(i64, bool), Failed> {
    let count = |column| counted(Some(batch), column);
    let ready = (count("accepted_count")? - count("committed_count")?).max(0);
    let is_shadow = !batch["connector_shadow"].is_null();
    let ready = if is_shadow { 0 } else { ready };
    let is_open = ["uploaded", "ready-to-commit", "partial"].contains(&text(batch, "status")?);
    Ok((ready, is_open && ready > 0))
}

/// `importRowNeedsSeller`
fn needs_seller(row: &Row, from_list: bool) -> bool {
    let skipped = row["raw_row"]
        .get("importSkipReason")
        .and_then(Value::as_str);
    skipped.unwrap_or_default().is_empty()
        && row["status"] == "rejected"
        && row["committed_at"].is_null()
        && (from_list || row["resolution_status"] == "unresolved" || row["product_id"].is_null())
}

/// `normalizeRow`: a stored value that is not of its kind is told as none.
pub fn normal(mut row: Row) -> Row {
    if !row["raw_row"].is_object() {
        row.insert("raw_row".into(), json!({}));
    }
    if !row["external_reference"].is_object() {
        row.insert("external_reference".into(), Value::Null);
    }
    if !row["selected_options"].is_array() {
        row.insert("selected_options".into(), json!([]));
    }
    let errors = row["validation_errors"].as_array().into_iter().flatten();
    let errors: Vec<Value> = errors.filter(|error| error.is_string()).cloned().collect();
    row.insert("validation_errors".into(), errors.into());
    // The stored reason stays on a row that has since been fixed.
    let is_open = row["status"] == "rejected" && row["committed_at"].is_null();
    if !is_open || row["held_reason"] != HELD {
        row.insert("held_reason".into(), Value::Null);
    }
    row
}

/// `nameImportBatchRows`: a card whose name has not arrived has an empty title, and names nothing.
fn named(mut row: Row, card: Option<&Row>, needs_seller: bool) -> Result<Row, Failed> {
    let card = match card {
        Some(card) if !js::trim(text(card, "title")?).is_empty() => Some(card),
        _ => None,
    };
    let words = card.and_then(|card| {
        let schema = card.get("product_schema");
        // A schema that cannot be read leaves only this row without words.
        let words = selection::summary(schema, row["selected_options"].as_array()?).ok()?;
        (!words.is_empty()).then_some(words)
    });
    for (name, column) in [
        ("item_title", "title"),
        ("item_language_code", "language_code"),
        ("item_subtitle", "subtitle"),
        ("card_variant", "card_variant"),
    ] {
        let value = card.and_then(|card| card.get(column)).cloned();
        row.insert(name.into(), value.unwrap_or_default());
    }
    row.insert("product_summary".into(), json!(words));
    row.insert("needs_seller".into(), needs_seller.into());
    Ok(row)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ops::Not;

    fn row(change: Value) -> Row {
        let mut row = json!({
            "status": "rejected", "raw_row": {}, "external_reference": null, "resolution_status": "resolved",
            "product_id": "cat_1::", "selected_options": [], "validation_errors": [], "held_reason": null, "committed_at": null,
        });
        for (name, value) in change.as_object().unwrap() {
            row[name] = value.clone();
        }
        let Value::Object(row) = row else { panic!() };
        row
    }

    #[test]
    fn a_row_needs_its_seller_while_it_names_no_product() {
        for (change, from_list, needs) in [
            (json!({}), false, false),
            (json!({}), true, true),
            (json!({ "resolution_status": "unresolved" }), false, true),
            (json!({ "product_id": null }), false, true),
            (
                json!({ "product_id": null, "status": "accepted" }),
                false,
                false,
            ),
            (
                json!({ "product_id": null, "committed_at": "2026-12-01T00:00:00.000Z" }),
                false,
                false,
            ),
            (
                json!({ "product_id": null, "raw_row": { "importSkipReason": "sold-out" } }),
                false,
                false,
            ),
            (
                json!({ "product_id": null, "raw_row": { "importSkipReason": "" } }),
                false,
                true,
            ),
            (
                json!({ "product_id": null, "raw_row": { "importSkipReason": 1 } }),
                false,
                true,
            ),
        ] {
            assert_eq!(
                needs_seller(&row(change.clone()), from_list),
                needs,
                "{change}"
            );
        }
    }

    #[test]
    fn a_stored_value_of_another_kind_is_told_as_none() {
        let told = normal(row(json!({
            "raw_row": [], "external_reference": "x", "selected_options": {}, "validation_errors": ["a", 1, "b"], "held_reason": HELD,
        })));
        assert_eq!(told["raw_row"], json!({}));
        assert_eq!(told["external_reference"], Value::Null);
        assert_eq!(told["selected_options"], json!([]));
        assert_eq!(told["validation_errors"], json!(["a", "b"]));
        assert_eq!(told["held_reason"], HELD);
        for change in [
            json!({ "held_reason": "another" }),
            json!({ "held_reason": HELD, "status": "accepted" }),
            json!({ "held_reason": HELD, "committed_at": "2026-12-01T00:00:00.000Z" }),
        ] {
            assert!(normal(row(change))["held_reason"].is_null());
        }
    }

    #[test]
    fn a_row_takes_its_card_s_name_once_there_is_one() {
        let card = json!({ "title": "Weedle", "language_code": "en", "subtitle": null, "card_variant": "Foil", "product_schema": selection::tests::card() });
        let options = json!([{ "dimensionId": "form", "optionId": "raw" }]);
        let told = |change: Value| {
            let mut card = card.clone();
            for (name, value) in change.as_object().unwrap() {
                card[name] = value.clone();
            }
            let row = row(json!({ "selected_options": options }));
            named(row, card.as_object(), false).unwrap()
        };
        let whole = told(json!({}));
        assert_eq!(whole["item_title"], "Weedle");
        assert_eq!(whole["product_summary"], "Form: Raw");
        let unread = told(json!({ "product_schema": { "dimensions": 1 } }));
        assert_eq!(
            (&unread["item_title"], &unread["product_summary"]),
            (&json!("Weedle"), &Value::Null)
        );
        assert_eq!(told(json!({ "title": " " }))["card_variant"], Value::Null);
    }

    #[test]
    fn a_marketplace_s_file_is_one_no_seller_wrote_for_us() {
        for native in ["native-csv", "saved-list"] {
            assert!(ONE.contains(&format!("'{native}'")).not(), "{native}");
        }
        assert!(ONE.contains(
            "IN ('tcgplayer-csv', 'ebay-csv', 'shopify-csv', 'whatnot-csv', 'cardtrader-csv')"
        ));
    }
}
