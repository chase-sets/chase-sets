//! A batch and its rows, as the incumbent stores and reads them.
use super::{Error, Handler, column, query, whole};
use crate::{
    selection::choices_json,
    snapshot::{Header, Mode, SourceRow},
    validation::Validated,
};
use serde_json::{Map, Value, json};

/// `held_reason` of a row that waits until the seller has reviewed its listing.
const REVIEW: &str = "tcgplayer_listing_review";

/// `isConnectorShadowSql`.
macro_rules! shadow {
    ($batch:literal) => {
        concat!(
            "EXISTS (
  SELECT 1 FROM inventory_import_connector_shadows AS shadow_marker WHERE shadow_marker.batch_id = ",
            $batch,
            ")"
        )
    };
}

/// A job of the batch, of these kinds and in these states.
macro_rules! job {
    ($kind:literal, $status:literal) => {
        concat!(
            "EXISTS (SELECT 1 FROM inventory_import_batch_jobs AS job
    WHERE job.payload->>'batchId' = inventory_import_batches.batch_id
      AND job.payload->>'accountId' = inventory_import_batches.account_id
      AND job.job_kind ",
            $kind,
            " AND job.status ",
            $status,
            ")"
        )
    };
    ($status:literal) => {
        job!(
            "= ANY(ARRAY['create', 'create-snapshot-v1', 'create-connector-shadow-v1']::text[])",
            $status
        )
    };
}

/// `ensureCreateBatchHeader`.
pub(crate) const BEGIN: &str = concat!(
    "INSERT INTO inventory_import_batches (
        batch_id,
        account_id,
        status,
        source_key,
        adapter_version,
        quantity_mode,
        default_storage_location_id,
        created_at,
        updated_at
      ) VALUES (
        $1, $2,
        CASE WHEN ",
    shadow!("$1"),
    " THEN 'expired' ELSE 'uploaded' END,
        $3, $4, $5, $6, now(), now())
      ON CONFLICT (batch_id) DO NOTHING"
);
pub(crate) const KEPT: &str =
    "SELECT row.row_id, row.status FROM inventory_import_batch_rows AS row
         JOIN inventory_import_batches AS batch ON batch.batch_id = row.batch_id
         WHERE row.batch_id = $1 AND batch.account_id = $2 AND row.row_number = $3";
/// `validateAndStoreCreateBatchRow`, whose amounts and time go as text.
pub(crate) const STORE: &str = "INSERT INTO inventory_import_batch_rows (
        row_id,
        batch_id,
        row_number,
        status,
        raw_row,
        external_reference,
        row_fingerprint,
        quantity_mode,
        quantity_delta,
        set_quantity,
        source_price_amount,
        resolution_status,
        catalog_item_id,
        product_id,
        selected_options,
        storage_location_id,
        total_quantity,
        acquisition_occurred_at,
        acquisition_cost_amount,
        seller_sku,
        listing_price_amount,
        listing_quantity_cap,
        row_note,
        validation_errors,
        held_reason,
        created_at,
        updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
        $11::text::numeric, $12, $13, $14, $15, $16, $17, $18::text::timestamptz,
        $19::text::numeric, $20, $21::text::numeric, $22, $23, $24, $25, now(), now()
      )
      ON CONFLICT (batch_id, row_number) DO NOTHING";
/// `countStoredBatchRow`.
pub(crate) const COUNTED: &str = "UPDATE inventory_import_batches
     SET total_count = total_count + 1,
         accepted_count = accepted_count + CASE WHEN $2 = 'accepted' THEN 1 ELSE 0 END,
         rejected_count = rejected_count + CASE WHEN $2 = 'rejected' THEN 1 ELSE 0 END,
         updated_at = now()
     WHERE batch_id = $1";
/// `refreshBatchCounts`.
pub(crate) const COUNTS: &str = concat!(
    "UPDATE inventory_import_batches AS batch
     SET total_count = counts.total_count,
         accepted_count = counts.accepted_count,
         rejected_count = counts.rejected_count,
         committed_count = counts.committed_count,
         status = CASE
           WHEN ",
    shadow!("batch.batch_id"),
    " THEN 'expired'
           WHEN counts.total_count > 0
            AND counts.accepted_count > 0
            AND counts.committed_count = counts.accepted_count THEN 'committed'
           ELSE 'uploaded'
         END,
         updated_at = now()
     FROM (
       SELECT
         COUNT(*)::integer AS total_count,
         COUNT(*) FILTER (WHERE status IN ('accepted', 'committed'))::integer AS accepted_count,
         COUNT(*) FILTER (WHERE status = 'rejected')::integer AS rejected_count,
         COUNT(*) FILTER (WHERE status = 'committed')::integer AS committed_count
       FROM inventory_import_batch_rows
       WHERE batch_id = $1
     ) AS counts
     WHERE batch.batch_id = $1"
);
/// `getImportBatch`, whose status is that of its jobs as well as its rows.
pub(crate) const BATCH: &str = concat!(
    "SELECT
       batch_id,
       account_id,
       CASE
  WHEN status = 'expired' AND NOT ",
    shadow!("inventory_import_batches.batch_id"),
    " THEN 'expired'
  WHEN total_count > 0
   AND accepted_count > 0
   AND committed_count = accepted_count
    THEN 'committed'
  WHEN ",
    job!("= 'failed'"),
    " THEN 'failed-safe'
  WHEN ",
    job!("IN ('queued', 'running')"),
    " THEN 'validating'
  WHEN ",
    job!("= 'commit'", "IN ('queued', 'running')"),
    " THEN 'committing'
  WHEN committed_count > 0 THEN 'partial'
  WHEN ",
    job!(
        "= ANY(ARRAY['create', 'create-snapshot-v1', 'create-connector-shadow-v1']::text[])",
        "= 'completed'
      AND (job.progress->>'total')::integer <> inventory_import_batches.total_count"
    ),
    " THEN 'ambiguous'
  WHEN total_count > 0 THEN 'ready-to-commit'
  ELSE 'uploaded'
END AS status,
       source_key,
       adapter_version,
       quantity_mode,
       default_storage_location_id,
       total_count,
       accepted_count,
       rejected_count,
       committed_count,
       created_at,
       updated_at,
       (SELECT jsonb_build_object(
    'captured_at', to_char(shadow.captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
    'superseded', shadow.superseded_at IS NOT NULL)
  FROM inventory_import_connector_shadows AS shadow
  WHERE shadow.batch_id = inventory_import_batches.batch_id
    AND shadow.account_id = inventory_import_batches.account_id) AS connector_shadow,
       (SELECT count(*)::integer FROM inventory_import_batch_rows AS held_row
        WHERE held_row.batch_id = inventory_import_batches.batch_id
          AND held_row.status = 'rejected' AND held_row.committed_at IS NULL
          AND held_row.held_reason IN ('tcgplayer_listing_review')
       ) AS held_count
     FROM inventory_import_batches
     WHERE batch_id = $1
       AND account_id = $2"
);
/// `UNPRICED_COUNT_SQL`, of a batch that is read with its rows.
pub(crate) const UNPRICED: &str = concat!(
    "SELECT CASE WHEN ",
    shadow!("inventory_import_batches.batch_id"),
    " THEN 0 ELSE
         (SELECT count(*)::integer FROM inventory_import_batch_rows AS unpriced_row
          WHERE unpriced_row.batch_id = inventory_import_batches.batch_id
            AND inventory_import_batches.source_key IN ('tcgplayer-csv', 'ebay-csv', 'shopify-csv', 'whatnot-csv', 'cardtrader-csv')
            AND unpriced_row.status = 'accepted' AND unpriced_row.total_quantity > 0
            AND unpriced_row.source_price_amount IS NULL
            AND unpriced_row.raw_row->>'pendingQuantityDelta' IS NULL)
       END AS unpriced_count
     FROM inventory_import_batches
     WHERE batch_id = $1"
);
/// Its rows, of a page as long as they get. A row stored before early dates were
/// refused shows none.
pub(crate) const ROWS: &str = "SELECT
       row_id,
       batch_id,
       row_number,
       status,
       raw_row,
       external_reference,
       row_fingerprint,
       quantity_mode,
       quantity_delta,
       set_quantity,
       source_price_amount::text,
       resolution_status,
       catalog_item_id,
       product_id,
       selected_options,
       storage_location_id,
       total_quantity,
       (SELECT to_char(acquisition_occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
         WHERE acquisition_occurred_at >= '1900-01-01T00:00:00Z'::timestamptz) AS acquisition_occurred_at,
       acquisition_cost_amount::text,
       NULLIF(raw_row->>'acquisitionCostCurrencyCode', '') AS acquisition_cost_currency_code,
       seller_sku,
       listing_price_amount::text,
       NULLIF(raw_row->>'listingPriceCurrencyCode', '') AS listing_price_currency_code,
       listing_quantity_cap,
       row_note,
       validation_errors,
       held_reason,
       committed_inventory_item_id,
       CASE WHEN outbox.state = 'failed' THEN NULL
            ELSE import_row.committed_listing_id END AS committed_listing_id,
       committed_at,
       import_row.created_at,
       import_row.updated_at,
       to_char(import_row.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS row_version
     FROM inventory_import_batch_rows AS import_row
     LEFT JOIN inventory_import_draft_listing_outbox AS outbox
       ON outbox.message_id = import_row.row_id
      AND outbox.import_batch_id = import_row.batch_id
     WHERE import_row.batch_id = $1
     ORDER BY import_row.row_number ASC LIMIT 100";

/// `rowIdForBatchRow`.
pub(crate) fn row_id(batch: &str, number: i32) -> String {
    format!(
        "imr_{}_{number}",
        batch.strip_prefix("imb_").unwrap_or(batch)
    )
}

/// Stores the batch a job makes, if its request did not get to.
pub(super) async fn begin(
    handler: &Handler<'_>,
    batch: &str,
    header: &Header,
) -> Result<(), Error> {
    let mode = header.mode.as_str();
    let (account, source, location) = (&header.account, &header.source, &header.location);
    query(
        handler,
        BEGIN,
        &[&batch, account, source, &header.adapter, &mode, location],
    )
    .await
    .map(|_| ())
}

/// The id and status of a row the batch already has.
pub(super) async fn kept(
    handler: &Handler<'_>,
    batch: &str,
    account: &str,
    number: i32,
) -> Result<Option<(String, String)>, Error> {
    let rows = query(handler, KEPT, &[&batch, &account, &number]).await?;
    let read = |row| Ok((column(row, "row_id")?, column(row, "status")?));
    rows.first().map(read).transpose()
}

/// Stores a row with what it came to, and counts it unless the batch already had it.
pub(super) async fn store(
    handler: &Handler<'_>,
    batch: &str,
    mode: Mode,
    row: &SourceRow,
    came: &Validated,
) -> Result<(), Error> {
    let terms = &came.terms;
    let mut raw: Map<String, Value> = row
        .values
        .iter()
        .map(|(name, value)| (name.clone(), json!(value)))
        .collect();
    for (name, code) in [
        ("acquisitionCostCurrencyCode", &terms.cost_currency),
        ("listingPriceCurrencyCode", &terms.price_currency),
    ] {
        if let Some(code) = code {
            raw.insert(name.into(), json!(code));
        }
    }
    let reference = came.reference.as_ref().map(|of| of.json());
    let stored = super::execute(
        handler,
        STORE,
        &[
            &row_id(batch, row.number),
            &batch,
            &row.number,
            &came.status(),
            &Value::Object(raw),
            &reference,
            &row.fingerprint,
            &mode.as_str(),
            &came.quantity.delta,
            &came.quantity.set,
            &terms.source_price,
            &came.resolution.as_str(),
            &came.item,
            &came.product,
            &choices_json(&came.choices),
            &came.location,
            &came.total,
            &terms.acquired_at,
            &terms.cost,
            &came.sku,
            &terms.price,
            &terms.cap,
            &came.note,
            &json!(came.errors),
            &came.held.then_some(REVIEW),
        ],
    )
    .await?;
    if stored > 0 {
        query(handler, COUNTED, &[&batch, &came.status()]).await?;
    }
    Ok(())
}

/// Counts the batch's rows again.
pub(super) async fn count(handler: &Handler<'_>, batch: &str) -> Result<(), Error> {
    query(handler, COUNTS, &[&batch]).await.map(|_| ())
}

/// `getImportBatch` of a page without rows, or nothing for a batch the account
/// does not have.
pub(super) async fn read(
    handler: &Handler<'_>,
    batch: &str,
    account: &str,
) -> Result<Option<Map<String, Value>>, Error> {
    let rows = query(handler, BATCH, &[&batch, &account]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let mut batch = whole(row)?;
    let count = |name: &str| batch.get(name).and_then(Value::as_i64).ok_or(Error::State);
    let ready = count("accepted_count")? - count("committed_count")?;
    // `importBatchCommitReadiness`. An export is never committed.
    let export = batch.get("connector_shadow") != Some(&Value::Null);
    let ready = if export { 0 } else { ready.max(0) };
    let status = batch.get("status").and_then(Value::as_str);
    let open = matches!(status, Some("uploaded" | "ready-to-commit" | "partial"));
    batch.insert("can_commit".into(), json!(open && ready > 0));
    batch.insert("commit_ready_count".into(), json!(ready));
    batch.insert("rows".into(), json!([]));
    Ok(Some(batch))
}

/// `read` with the batch's first rows, whose items are not named.
pub(super) async fn read_page(
    handler: &Handler<'_>,
    id: &str,
    account: &str,
) -> Result<Option<Map<String, Value>>, Error> {
    let Some(mut batch) = read(handler, id, account).await? else {
        return Ok(None);
    };
    let rows = query(handler, ROWS, &[&id]).await?;
    let rows = rows.iter().map(|row| Ok(shown(whole(row)?, &batch)));
    let rows = rows.collect::<Result<Value, Error>>()?;
    batch.insert("rows".into(), rows);
    let unpriced = query(handler, UNPRICED, &[&id]).await?;
    let unpriced = unpriced.first().ok_or(Error::State)?;
    let unpriced: i32 = column(unpriced, "unpriced_count")?;
    batch.insert("unpriced_count".into(), json!(unpriced));
    Ok(Some(batch))
}

/// `normalizeRow` of one of the batch's rows.
pub(crate) fn shown(mut row: Map<String, Value>, batch: &Map<String, Value>) -> Value {
    let text = |key: &str| row.get(key).and_then(Value::as_str);
    let none = |key: &str| row.get(key).is_none_or(Value::is_null);
    let kept = |key: &str, like: fn(&Value) -> bool, other: Value| {
        let kept = row.get(key).filter(|value| like(value));
        kept.cloned().unwrap_or(other)
    };
    let raw = kept("raw_row", Value::is_object, json!({}));
    let open = text("status") == Some("rejected") && none("committed_at");
    let skipped = raw["importSkipReason"].as_str();
    let skipped = skipped.is_some_and(|reason| !reason.is_empty());
    let saved = batch.get("source_key") == Some(&json!("saved-list"));
    let unmatched = text("resolution_status") == Some("unresolved") || none("product_id");
    let export = batch.get("connector_shadow") != Some(&Value::Null);
    let held = text("held_reason").filter(|reason| open && *reason == REVIEW);
    let mut errors = kept("validation_errors", Value::is_array, json!([]));
    if let Some(errors) = errors.as_array_mut() {
        errors.retain(Value::is_string);
    }
    let read = json!({
        "item_title": null,
        "item_language_code": null,
        "item_subtitle": null,
        "card_variant": null,
        "product_summary": null,
        "needs_seller": open && !skipped && !export && (saved || unmatched),
        "held_reason": held,
        "external_reference": kept("external_reference", Value::is_object, Value::Null),
        "selected_options": kept("selected_options", Value::is_array, json!([])),
        "validation_errors": errors,
        "raw_row": raw,
    });
    if let Value::Object(read) = read {
        row.extend(read);
    }
    Value::Object(row)
}
