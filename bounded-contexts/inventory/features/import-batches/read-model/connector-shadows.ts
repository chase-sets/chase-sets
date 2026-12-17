import type { PgQueryable } from "@chase-sets/event-core-postgres";

/**
 * Import batches Inventory builds by itself from a paired connector's TCGplayer Live export. They
 * measure how the seller's listings resolve against the Catalog and are never committed: the batch
 * read carries the marker, and every commit and row fix refuses a batch that has one.
 */
export const connectorShadowTable = `CREATE TABLE IF NOT EXISTS inventory_import_connector_shadows (
  batch_id text PRIMARY KEY,
  account_id text NOT NULL,
  provider_key text NOT NULL CHECK (provider_key = 'tcgplayer'),
  connection_id text NOT NULL,
  snapshot_id text NOT NULL,
  export_sequence bigint NOT NULL CHECK (export_sequence >= 1),
  job_id text NOT NULL,
  input_id text NOT NULL,
  captured_at timestamptz NOT NULL,
  refusal text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz NULL
)`;

export const connectorShadowIndex = `CREATE INDEX IF NOT EXISTS inventory_import_connector_shadows_connection_idx
  ON inventory_import_connector_shadows (account_id, connection_id, export_sequence DESC)`;

export const connectorShadowIndexMigration = connectorShadowIndex.replace(
  "CREATE INDEX IF NOT EXISTS",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS",
);

/** What a batch read shows about a connector shadow; null for every batch a person started. */
export type InventoryImportConnectorShadow = Readonly<{
  captured_at: string;
  superseded: boolean;
}>;

/** A correlated column for reads of `inventory_import_batches`. */
export const connectorShadowColumnSql = `(SELECT jsonb_build_object(
    'captured_at', to_char(shadow.captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'superseded', shadow.superseded_at IS NOT NULL)
  FROM inventory_import_connector_shadows AS shadow
  WHERE shadow.batch_id = inventory_import_batches.batch_id
    AND shadow.account_id = inventory_import_batches.account_id) AS connector_shadow`;

/** Lists show only the current shadow per connection, never one a newer export replaced. */
export const notSupersededConnectorShadowSql = (batchColumn: string) => `NOT EXISTS (
  SELECT 1 FROM inventory_import_connector_shadows AS superseded_shadow
  WHERE superseded_shadow.batch_id = ${batchColumn} AND superseded_shadow.superseded_at IS NOT NULL)`;

/** Seller attention never asks the seller to fix rows of a batch they did not start. */
export const notConnectorShadowSql = (batchColumn: string) => `NOT EXISTS (
  SELECT 1 FROM inventory_import_connector_shadows AS any_shadow WHERE any_shadow.batch_id = ${batchColumn})`;

export type ConnectorShadowMarker = Readonly<{
  batchId: string;
  accountId: string;
  connectionId: string;
  snapshotId: string;
  exportSequence: string;
  jobId: string;
  inputId: string;
  capturedAt: string;
}>;

/** Written before the batch exists, so no read ever sees the batch without its marker. Replays are inert. */
export async function recordConnectorShadow(db: PgQueryable, marker: ConnectorShadowMarker): Promise<void> {
  await db.query(
    `INSERT INTO inventory_import_connector_shadows
       (batch_id, account_id, provider_key, connection_id, snapshot_id, export_sequence, job_id, input_id, captured_at)
     VALUES ($1, $2, 'tcgplayer', $3, $4, $5::bigint, $6, $7, $8::timestamptz)
     ON CONFLICT (batch_id) DO NOTHING`,
    [
      marker.batchId,
      marker.accountId,
      marker.connectionId,
      marker.snapshotId,
      marker.exportSequence,
      marker.jobId,
      marker.inputId,
      marker.capturedAt,
    ],
  );
}

/**
 * Marks every shadow of the connection older than its newest export superseded, by the channel's
 * admission order, and reports whether the given batch is one of them (a replayed older export).
 */
export async function supersedeConnectorShadows(
  db: PgQueryable,
  marker: Pick<ConnectorShadowMarker, "batchId" | "accountId" | "connectionId">,
): Promise<boolean> {
  await db.query(
    `UPDATE inventory_import_connector_shadows AS shadow
     SET superseded_at = now()
     WHERE shadow.account_id = $1 AND shadow.connection_id = $2 AND shadow.superseded_at IS NULL
       AND shadow.export_sequence < (
         SELECT max(newest.export_sequence) FROM inventory_import_connector_shadows AS newest
         WHERE newest.account_id = $1 AND newest.connection_id = $2)`,
    [marker.accountId, marker.connectionId],
  );
  const current = await db.query<{ superseded: boolean }>(
    `SELECT superseded_at IS NOT NULL AS superseded FROM inventory_import_connector_shadows
     WHERE batch_id = $1 AND account_id = $2`,
    [marker.batchId, marker.accountId],
  );
  return current.rows[0]?.superseded !== false;
}

export async function noteConnectorShadowRefusal(
  db: PgQueryable,
  marker: Pick<ConnectorShadowMarker, "batchId" | "accountId">,
  refusal: string,
): Promise<void> {
  await db.query(`UPDATE inventory_import_connector_shadows SET refusal = $3 WHERE batch_id = $1 AND account_id = $2`, [
    marker.batchId,
    marker.accountId,
    refusal.slice(0, 500),
  ]);
}

/**
 * Deletes a connection's superseded shadows whose validation has finished, with their job, staged
 * input and rows, so automatic exports keep at most the current shadow and one still validating.
 * A shadow is never committed, so nothing outside the batch refers to it.
 */
export async function removeSupersededConnectorShadows(
  db: PgQueryable,
  marker: Pick<ConnectorShadowMarker, "accountId" | "connectionId">,
): Promise<number> {
  const removed = await db.query(
    `WITH doomed AS MATERIALIZED (
       SELECT shadow.batch_id, shadow.job_id, shadow.input_id
       FROM inventory_import_connector_shadows AS shadow
       WHERE shadow.account_id = $1 AND shadow.connection_id = $2 AND shadow.superseded_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM inventory_import_batch_jobs AS job
           WHERE job.payload->>'batchId' = shadow.batch_id AND job.payload->>'accountId' = shadow.account_id
             AND job.status IN ('queued', 'running'))
       ORDER BY shadow.export_sequence ASC
       LIMIT 20
       FOR UPDATE OF shadow SKIP LOCKED
     ), jobs AS (
       DELETE FROM inventory_import_batch_jobs AS job USING doomed
       WHERE job.job_id = doomed.job_id AND job.payload->>'accountId' = $1 RETURNING job.job_id
     ), inputs AS (
       DELETE FROM inventory_import_batch_job_inputs AS input USING doomed
       WHERE input.input_id = doomed.input_id AND input.account_id = $1 RETURNING input.input_id
     ), batches AS (
       DELETE FROM inventory_import_batches AS batch USING doomed
       WHERE batch.batch_id = doomed.batch_id AND batch.account_id = $1 AND batch.committed_count = 0
       RETURNING batch.batch_id
     )
     -- The marker goes only with its batch: a batch left in place keeps refusing commits.
     DELETE FROM inventory_import_connector_shadows AS shadow USING doomed
     WHERE shadow.batch_id = doomed.batch_id
       AND (shadow.batch_id IN (SELECT batch_id FROM batches)
         OR NOT EXISTS (SELECT 1 FROM inventory_import_batches AS kept WHERE kept.batch_id = shadow.batch_id))`,
    [marker.accountId, marker.connectionId],
  );
  return removed.rowCount ?? 0;
}
