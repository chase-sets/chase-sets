//! The statements that the worker's lane and the API both read a seller's records with, so that a row its
//! seller corrects comes to what it would have come to in its file.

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

#[cfg(feature = "native-postgres")]
pub(crate) use shadow;

/// `cardWordsSql` of channel-sku-links/read-model/card-key.ts.
macro_rules! card_words {
    ($text:expr) => {
        concat!(
            "btrim(regexp_replace(translate(lower(",
            $text,
            "), 'àáâãäåçèéêëìíîïñòóôõöùúûüý', 'aaaaaaceeeeiiiinooooouuuuy'), '[^a-z0-9]+', ' ', 'g'))"
        )
    };
}

/// The last digits of a card's number before any set total.
macro_rules! digits {
    () => {
        "substring(split_part(card.card_number, '/', 1) from '([0-9]+)[^0-9]*$')"
    };
}

/// `readChannelSkuLinks` of channel-sku-links/read-model/store.ts, of what an import
/// asks of a link. A link being matched is `readable` when its listing is known or
/// a TCGplayer product can still be read for it.
macro_rules! links {
    ($lock:literal) => {
        concat!(
            "SELECT sku_id, state, reason, ignored, catalog_item_id, product_id, selected_options,
  (state = 'matching' AND facts IS NULL AND attempts >= 8) AS unread,
  (state <> 'matching' OR facts IS NOT NULL OR ((SELECT count(*) = 1 AND bool_and(named_product.external_key ~ '^product:[1-9][0-9]{0,15}$')
    FROM inventory_catalog_external_product_references AS named_sku
    JOIN inventory_catalog_external_catalog_item_references AS named_product
      ON named_product.provider_key = 'tcgplayer' AND named_product.catalog_item_id = named_sku.catalog_item_id
        AND named_product.external_key LIKE 'product:%'
    WHERE named_sku.provider_key = 'tcgplayer' AND named_sku.external_key = 'sku:' || inventory_channel_sku_links.sku_id) OR EXISTS (SELECT 1 FROM inventory_catalog_items AS card
    JOIN inventory_catalog_external_catalog_item_references AS product
      ON product.catalog_item_id = card.catalog_item_id AND product.provider_key = 'tcgplayer'
        AND product.external_key ~ '^product:[1-9][0-9]{0,15}$'
    WHERE (CASE WHEN ",
            digits!(),
            " IS NULL
    THEN NULLIF(regexp_replace(",
            card_words!("card.title"),
            ", ' sealed product$', ''), '')
    ELSE NULLIF(split_part(",
            card_words!("card.title"),
            ", ' ', 1), '') || '|' || regexp_replace(",
            digits!(),
            ", '^0+([0-9])', '\\1') END) = inventory_channel_sku_links.card_key AND card.status = 'active'
      AND substr(product.external_key, 9) <> ALL(inventory_channel_sku_links.refused_product_ids)
      AND (cardinality(inventory_channel_sku_links.refused_product_ids) < 8 OR coalesce(position(' ' || NULLIF(",
            card_words!("regexp_replace(inventory_channel_sku_links.listing->>'setName', '^.*(: | - )', '')"),
            ", '') || ' ' in ' ' || ",
            card_words!("coalesce(card.subtitle, '')"),
            " || ' ') > 0, false))
      AND NOT EXISTS (SELECT 1 FROM inventory_catalog_external_product_references AS own
        WHERE own.provider_key = 'tcgplayer' AND own.external_key = 'sku:' || inventory_channel_sku_links.sku_id)))) AS readable FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])",
            $lock
        )
    };
}

pub const LINKS: &str = links!("");
/// The same of links that a stocked row holds as they are.
pub const HELD_LINKS: &str = links!(
    "
     ORDER BY length(sku_id), sku_id
     FOR UPDATE"
);
/// `lockChannelSkuFences`.
pub const FENCE: &str =
    "INSERT INTO inventory_channel_sku_fences (account_id, provider_key, sku_id)
     SELECT $1, 'tcgplayer', fence.sku_id FROM unnest($2::text[]) WITH ORDINALITY AS fence(sku_id, position)
     ORDER BY fence.position
     ON CONFLICT (account_id, provider_key, sku_id) DO NOTHING";
pub const HOLD_FENCES: &str = "SELECT sku_id FROM inventory_channel_sku_fences
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
     ORDER BY length(sku_id), sku_id
     FOR UPDATE";
pub const BY_BARCODE: &str = "SELECT catalog_item_id FROM inventory_catalog_gtins WHERE gtin = $1";
pub const BY_SKU: &str = "SELECT catalog_item_id, selected_options
     FROM inventory_import_account_sku_mappings
     WHERE account_id = $1
       AND normalized_seller_sku = $2
     ORDER BY updated_at DESC, seller_sku ASC, catalog_item_id ASC";
pub const BY_PRODUCT: &str = "SELECT catalog_item_id, selected_options
     FROM inventory_catalog_external_product_references
     WHERE provider_key = $1 AND external_key = $2";
pub const BY_ITEM: &str = "SELECT catalog_item_id
     FROM inventory_catalog_external_catalog_item_references
     WHERE provider_key = $1 AND external_key = $2";
pub const ITEM: &str =
    "SELECT status, product_schema FROM inventory_catalog_items WHERE catalog_item_id = $1";
pub const LOCATIONS: &str = "SELECT storage_location_id, name FROM inventory_storage_locations
     WHERE account_id = $1 AND is_archived = false
     ORDER BY is_archived ASC, name ASC";
pub const ARCHIVED: &str = "SELECT is_archived FROM inventory_storage_locations
     WHERE storage_location_id = $1 AND account_id = $2";
/// `refreshBatchCounts`.
pub const COUNTS: &str = concat!(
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
/// `listStockEntries`.
pub const ENTRIES: &str = "SELECT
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
/// `findGradedEbayRows`, of as many rows as it asks for at a time.
pub const GRADED: &str = "SELECT import_row.row_id, import_row.selected_options, item.product_schema
       FROM inventory_import_batches AS batch
       JOIN inventory_import_batch_rows AS import_row ON import_row.batch_id = batch.batch_id
       JOIN inventory_catalog_items AS item ON item.catalog_item_id = import_row.catalog_item_id
       WHERE batch.batch_id = $1 AND batch.source_key = 'ebay-csv' AND import_row.row_id = ANY($2::text[])";
/// `listSharedStockRows`.
pub const SHARED: &str = "WITH replacing AS (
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
/// `refuseAcceptedRows`.
pub const REFUSE: &str = "UPDATE inventory_import_batch_rows AS import_row
     SET status = 'rejected', validation_errors = jsonb_build_array(refusal.message), held_reason = NULL,
         commit_claim_token = NULL, commit_claimed_until = NULL, updated_at = clock_timestamp()
     FROM jsonb_to_recordset($2::jsonb) AS refusal(row_id text, message text)
     WHERE import_row.batch_id = $1 AND import_row.row_id = refusal.row_id AND import_row.status = 'accepted'";
