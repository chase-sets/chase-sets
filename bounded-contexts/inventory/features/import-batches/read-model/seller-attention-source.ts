// Inventory's contribution to the Seller Desk attention queue — the import
// resolution source. A plain query module (no HTTP, no UI) that maps import
// batches still carrying unresolved rows into the shared attention item shape.
// The API owns the same projection used by the batch detail read; the queue
// remains a server-side read-model consumer and does not reimplement UI rules.

import {
  buildSellerAttentionItem,
  type SellerAttentionContext,
  type SellerAttentionItem,
  type SellerAttentionSource,
} from "@chase-sets/seller-attention-queue";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { notConnectorShadowSql } from "./connector-shadows";

export const importResolutionRowPredicateSql = `row.status = 'rejected'
  AND row.committed_at IS NULL
  AND NULLIF(row.raw_row->>'importSkipReason', '') IS NULL
  AND (row.resolution_status = 'unresolved' OR row.product_id IS NULL OR batch.source_key = 'saved-list')`;

// The projected fields the source reads from the import-batch read model. Only
// rejected, uncommitted rows with an incomplete Product (or Saved List review)
// appear, matching the detail read's needs_seller projection.
export type ImportResolutionAttentionRow = Readonly<{
  batchId: string;
  // Human display reference for the import batch.
  reference: string;
  // How many rows still need the seller to resolve them.
  unresolvedCount: number;
  // ISO-8601 UTC time the batch first needed resolution.
  observedAt: string;
}>;

// Pure mapping: unresolved import-batch rows → attention items. Batches with no
// outstanding rows are dropped so a resolved batch never lingers in the queue.
export function toImportResolutionAttentionItems(
  rows: readonly ImportResolutionAttentionRow[],
): readonly SellerAttentionItem[] {
  return rows
    .filter((row) => row.unresolvedCount > 0)
    .map((row) =>
      buildSellerAttentionItem({
        source: "inventory-resolution",
        entityId: row.batchId,
        severity: "warning",
        summary: { code: "import-rows-unresolved", params: { reference: row.reference, count: row.unresolvedCount } },
        observedAt: row.observedAt,
      }),
    );
}

export type ImportResolutionAttentionSourceDependencies = Readonly<{
  loadImportResolutionRows: (context: SellerAttentionContext) => Promise<readonly ImportResolutionAttentionRow[]>;
}>;

export function createImportResolutionAttentionSource(
  dependencies: ImportResolutionAttentionSourceDependencies,
): SellerAttentionSource {
  return {
    id: "inventory-resolution",
    load: async (context) => toImportResolutionAttentionItems(await dependencies.loadImportResolutionRows(context)),
  };
}

export function createImportResolutionAttentionSourceFromReadModel(db: PgQueryable): SellerAttentionSource {
  return createImportResolutionAttentionSource({
    loadImportResolutionRows: async (context) => {
      const result = await db.query<{
        batch_id: string;
        unresolved_count: number;
        observed_at: string;
      }>(
        `SELECT
           batch.batch_id,
           COUNT(*)::integer AS unresolved_count,
           to_char(MIN(row.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed_at
         FROM inventory_import_batches AS batch
         INNER JOIN inventory_import_batch_rows AS row
           ON row.batch_id = batch.batch_id
         WHERE batch.account_id = $1
           AND ${importResolutionRowPredicateSql}
           AND ${notConnectorShadowSql("batch.batch_id")}
         GROUP BY batch.batch_id
         ORDER BY MIN(row.updated_at) ASC, batch.batch_id ASC`,
        [context.accountId],
      );

      return result.rows.map((row) => ({
        batchId: row.batch_id,
        reference: row.batch_id,
        unresolvedCount: row.unresolved_count,
        observedAt: row.observed_at,
      }));
    },
  });
}
