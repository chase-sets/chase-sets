//! A finished Live export compared with the stock its seller's cutover counted,
//! which lets their listings be published again (`verifyCutoverShadow` of
//! read-model/cutover.ts).
use super::{Error, Handler, column, query};
use crate::cutover::{Holding, KEPT, Shown, drift};
use serde_json::Value;

pub(crate) const SHADOW: &str =
    "SELECT 1 FROM inventory_import_connector_shadows WHERE batch_id = $1 FOR SHARE";
const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
/// A baseline that waits for this export, which was captured after the old writer
/// stopped, to the millisecond that the incumbent reads both at.
const AWAITED: &str = "SELECT 1 FROM inventory_switch_cutover_baselines AS baseline
     JOIN inventory_import_connector_shadows AS shadow
       ON shadow.account_id = baseline.account_id AND shadow.batch_id = $2
     JOIN inventory_import_batches AS batch
       ON batch.batch_id = shadow.batch_id AND batch.account_id = shadow.account_id
     WHERE baseline.account_id = $1 AND baseline.status = 'awaiting-shadow'
       AND shadow.superseded_at IS NULL
       AND date_trunc('milliseconds', shadow.captured_at)
         > date_trunc('milliseconds', baseline.old_writer_stopped_at)
       AND batch.total_count > 0 AND batch.accepted_count = batch.total_count
       AND batch.rejected_count = 0
     FOR UPDATE OF baseline";
pub(crate) const EXPORT: &str =
    "SELECT seller_sku,raw_row->>'tcgplayerSku' AS listing_sku,product_id,total_quantity
         FROM inventory_import_batch_rows
        WHERE batch_id=$1 ORDER BY row_number";
/// `holdings` of read-model/ledger.ts.
pub(crate) const HOLDINGS: &str = "WITH mappings AS (
  SELECT *,count(*) OVER (PARTITION BY normalized_seller_sku) AS choices
  FROM inventory_import_account_sku_mappings WHERE account_id=$1 AND $2::text[] IS NULL
 ), targets AS (
  SELECT catalog_item_id,selected_options,array_agg(seller_sku ORDER BY normalized_seller_sku) AS skus
  FROM mappings WHERE choices=1 GROUP BY catalog_item_id,selected_options
  UNION ALL
  SELECT catalog_item_id,selected_options,array_agg(substr(external_key,5) ORDER BY external_key) AS skus
  FROM inventory_catalog_external_product_references
  WHERE provider_key='tcgplayer' AND external_key=ANY($2::text[]) GROUP BY catalog_item_id,selected_options
 ), reserved AS (
  SELECT item_id,sum(quantity)::integer AS held FROM inventory_holds
  WHERE account_id=$1 AND status='active' GROUP BY item_id
 ), active AS (
  SELECT i.catalog_catalog_item_id AS catalog_item_id,i.selected_options,i.item_id,i.product_id,l.name,
         i.total_quantity-coalesce(r.held,0) AS available
  FROM inventory_items i
  JOIN inventory_storage_locations l ON l.account_id=i.account_id AND l.storage_location_id=i.storage_location_id
  LEFT JOIN reserved r ON r.item_id=i.item_id
  WHERE i.account_id=$1 AND NOT l.is_archived AND i.graded_card IS NULL
 )
 SELECT jsonb_build_array(catalog_item_id,selected_options)::text AS target,i.item_id AS item,i.product_id AS product,
  coalesce(i.name,'') AS location,coalesce(i.available,0) AS available,
  coalesce(t.skus,ARRAY[]::text[]) AS skus,c.title,c.subtitle AS printing,c.language_code AS language,
  ARRAY(SELECT o.label FROM jsonb_array_elements(selected_options) AS choice
   JOIN inventory_catalog_dimension_options o ON o.option_id=choice->>'optionId' WHERE o.label<>'') AS options
 FROM active i FULL JOIN targets t USING(catalog_item_id,selected_options)
 LEFT JOIN inventory_catalog_items c USING(catalog_item_id)
 WHERE ($2::text[] IS NULL AND i.item_id IS NOT NULL) OR ($2::text[] IS NOT NULL AND t.skus IS NOT NULL)
 ORDER BY i.name,i.item_id";
pub(crate) const AMBIGUOUS: &str = "SELECT normalized_seller_sku
           FROM inventory_import_account_sku_mappings
          WHERE account_id=$1
          GROUP BY normalized_seller_sku
         HAVING count(*) > 1";
pub(crate) const DRIFTED: &str = "UPDATE inventory_switch_cutover_baselines
          SET drift=$2::jsonb
        WHERE account_id=$1 AND status='awaiting-shadow'";
pub(crate) const VERIFIED: &str = "UPDATE inventory_switch_cutover_baselines
        SET status='active',shadow_batch_id=$2,shadow_verified_at=clock_timestamp(),drift=NULL
      WHERE account_id=$1";

/// Does nothing for a batch that is no Live export, or that the seller's baseline
/// does not wait for.
pub(super) async fn verify(handler: &Handler<'_>, account: &str, batch: &str) -> Result<(), Error> {
    if query(handler, SHADOW, &[&batch]).await?.is_empty() {
        return Ok(());
    }
    let lock = format!("inventory-switch-cutover/{account}");
    query(handler, LOCK, &[&lock]).await?;
    if query(handler, AWAITED, &[&account, &batch])
        .await?
        .is_empty()
    {
        return Ok(());
    }
    let mut export = Vec::new();
    for row in query(handler, EXPORT, &[&batch]).await? {
        let quantity: Option<i32> = column(&row, "total_quantity")?;
        export.push(Shown {
            sku: column(&row, "seller_sku")?,
            listing: column(&row, "listing_sku")?,
            product: column(&row, "product_id")?,
            quantity: quantity.unwrap_or(0).into(),
        });
    }
    let mut stock = Vec::new();
    let all: Option<Vec<String>> = None;
    for row in query(handler, HOLDINGS, &[&account, &all]).await? {
        stock.push(Holding {
            skus: column(&row, "skus")?,
            product: column(&row, "product")?,
            available: column::<i32>(&row, "available")?.into(),
        });
    }
    let ambiguous = query(handler, AMBIGUOUS, &[&account]).await?;
    let ambiguous = ambiguous
        .iter()
        .map(|row| column(row, "normalized_seller_sku"));
    let mut drift = drift(&export, &stock, &ambiguous.collect::<Result<_, _>>()?);
    if drift.is_empty() {
        query(handler, VERIFIED, &[&account, &batch]).await?;
    } else {
        drift.truncate(KEPT);
        let drift = Value::Array(drift);
        query(handler, DRIFTED, &[&account, &drift]).await?;
    }
    Ok(())
}
