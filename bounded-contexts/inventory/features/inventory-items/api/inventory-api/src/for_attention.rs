//! What the seller's attention queue shows of Inventory: `createImportResolutionAttentionSourceFromReadModel`.

use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value};

/// The files with rows that only their seller can put right, and since when.
pub(crate) const UNRESOLVED: &str = "\
SELECT
  batch.batch_id,
  COUNT(*)::integer AS unresolved_count,
  to_char(MIN(row.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS observed_at
FROM inventory_import_batches AS batch
INNER JOIN inventory_import_batch_rows AS row
  ON row.batch_id = batch.batch_id
WHERE batch.account_id = $1
  AND row.status = 'rejected'
  AND row.committed_at IS NULL
  AND NULLIF(row.raw_row->>'importSkipReason', '') IS NULL
  AND (row.resolution_status = 'unresolved' OR row.product_id IS NULL OR batch.source_key = 'saved-list')
  AND NOT EXISTS (
  SELECT 1 FROM inventory_import_connector_shadows AS shadow_marker WHERE shadow_marker.batch_id = batch.batch_id)
GROUP BY batch.batch_id
ORDER BY MIN(row.updated_at) ASC, batch.batch_id ASC";

/// `batch_id`, `unresolved_count` and `observed_at` of each, the oldest first.
pub async fn unresolved_imports(
    db: &Pool,
    account: &str,
) -> Result<Vec<Map<String, Value>>, Failed> {
    rows::all(db, UNRESOLVED, &[Bind::Text(account)]).await
}
