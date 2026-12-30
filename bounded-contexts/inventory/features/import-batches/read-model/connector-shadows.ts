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

/**
 * The stored batch status a shadow keeps. Releases before the marker read only this stored value
 * ahead of their own derived status, and refuse to commit or fix rows of an expired batch, so an
 * API or worker still running the older code during a rollout or rollback cannot commit a shadow.
 * Current reads derive a shadow's status as for any batch and refuse it by its marker.
 */
export const CONNECTOR_SHADOW_STORED_STATUS = "expired";

/** True when the batch column names a connector shadow. */
export const isConnectorShadowSql = (batchColumn: string) => `EXISTS (
  SELECT 1 FROM inventory_import_connector_shadows AS shadow_marker WHERE shadow_marker.batch_id = ${batchColumn})`;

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
export const notConnectorShadowSql = (batchColumn: string) => `NOT ${isConnectorShadowSql(batchColumn)}`;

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

/**
 * Serializes every shadow change of one seller connection until the transaction ends: an ingest,
 * its supersede and the cleanup it runs. Taken first, before any marker is written or read.
 */
export async function lockConnectorShadows(
  db: PgQueryable,
  scope: Pick<ConnectorShadowMarker, "accountId" | "connectionId">,
): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `inventory-import-connector-shadow/${scope.accountId}/${scope.connectionId}`,
  ]);
}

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
  return (await readConnectorShadow(db, marker)) !== "current";
}

/** The marker as it stands, locked until the transaction ends: absent, superseded or current. */
export async function readConnectorShadow(
  db: PgQueryable,
  marker: Pick<ConnectorShadowMarker, "batchId" | "accountId">,
): Promise<"absent" | "superseded" | "current"> {
  const result = await db.query<{ superseded: boolean }>(
    `SELECT superseded_at IS NOT NULL AS superseded FROM inventory_import_connector_shadows
     WHERE batch_id = $1 AND account_id = $2 FOR UPDATE`,
    [marker.batchId, marker.accountId],
  );
  const row = result.rows[0];
  if (!row) return "absent";
  return row.superseded ? "superseded" : "current";
}

/** Whether a batch is a connector shadow, holding its marker until the transaction ends. */
export async function holdsConnectorShadow(db: PgQueryable, batchId: string): Promise<boolean> {
  const result = await db.query(`SELECT 1 FROM inventory_import_connector_shadows WHERE batch_id = $1 FOR SHARE`, [
    batchId,
  ]);
  return result.rows.length > 0;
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
 * Ends the open checks of exports a newer one of the same connection replaced (of one connection, or
 * of every account from the periodic import maintenance), so no worker checks rows nobody will read.
 * A worker that is on such a row stores nothing more of it.
 *
 * Runs in a transaction of its own: it waits for the row a worker is storing, and that worker may
 * wait for the marker an ingest holds. Always locks jobs in the same order.
 */
export async function endReplacedConnectorShadowChecks(
  db: PgQueryable,
  scope: Pick<ConnectorShadowMarker, "accountId" | "connectionId"> | null,
): Promise<number> {
  const ended = await db.query(
    `WITH replaced AS MATERIALIZED (
       SELECT job.job_id
       FROM inventory_import_batch_jobs AS job
       JOIN inventory_import_connector_shadows AS shadow
         ON shadow.job_id = job.job_id AND shadow.account_id = job.payload->>'accountId'
       WHERE ($1::text IS NULL OR (shadow.account_id = $1 AND shadow.connection_id = $2))
         AND job.status IN ('queued', 'running')
         AND EXISTS (
           SELECT 1 FROM inventory_import_connector_shadows AS newer
           WHERE newer.account_id = shadow.account_id AND newer.connection_id = shadow.connection_id
             AND newer.export_sequence > shadow.export_sequence)
       ORDER BY job.job_id ASC
       FOR NO KEY UPDATE OF job
     )
     UPDATE inventory_import_batch_jobs AS job
     SET status = 'failed', error_message = 'import_check_replaced_by_newer_export',
         claim_owner_id = NULL, claimed_until = NULL, completed_at = now(), updated_at = now()
     FROM replaced WHERE job.job_id = replaced.job_id`,
    [scope?.accountId ?? null, scope?.connectionId ?? null],
  );
  return ended.rowCount ?? 0;
}

/**
 * Deletes superseded shadows whose validation is over (of one connection, or of every account
 * from the periodic import maintenance), with their job, rows and staged input. Each staged input
 * is audited in `inventory_import_source_cleanup` before it goes, as the resume-window expiry does.
 * A shadow is never committed, so nothing outside the batch refers to it; its marker goes only with
 * its batch, so a batch left in place keeps refusing commits.
 *
 * Locks in the resume-window expiry's order: the staged inputs first (by creation, then id), then
 * the audit key and the batch. Both skip inputs another transaction holds, so neither ever waits
 * on the other; a shadow whose input is held is left for a later pass, and one whose input the
 * expiry already removed goes without it. A check that was ended early stays five minutes: longer
 * than any claim on one of its rows lasts, so its job is never deleted under a worker.
 */
export async function removeSupersededConnectorShadows(
  db: PgQueryable,
  scope: Pick<ConnectorShadowMarker, "accountId" | "connectionId"> | null,
  limit = 20,
): Promise<number> {
  const removed = await db.query(
    `WITH candidates AS MATERIALIZED (
       SELECT shadow.batch_id, shadow.account_id, shadow.job_id, shadow.input_id, shadow.superseded_at
       FROM inventory_import_connector_shadows AS shadow
       WHERE ($1::text IS NULL OR (shadow.account_id = $1 AND shadow.connection_id = $2))
         AND shadow.superseded_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM inventory_import_batch_jobs AS job
           WHERE job.payload->>'batchId' = shadow.batch_id AND job.payload->>'accountId' = shadow.account_id
             AND (job.status IN ('queued', 'running')
               OR (job.status = 'failed' AND job.completed_at > now() - interval '5 minutes')))
       ORDER BY shadow.superseded_at ASC, shadow.batch_id ASC
       LIMIT $3
     ), staged AS MATERIALIZED (
       SELECT input.input_id, input.account_id, input.snapshot_version, input.snapshot_hash
       FROM inventory_import_batch_job_inputs AS input JOIN candidates
         ON input.input_id = candidates.input_id AND input.account_id = candidates.account_id
       ORDER BY input.created_at ASC, input.input_id ASC
       FOR UPDATE OF input SKIP LOCKED
     ), doomed AS MATERIALIZED (
       SELECT candidates.batch_id, candidates.account_id, candidates.job_id, candidates.input_id
       FROM inventory_import_connector_shadows AS shadow JOIN candidates ON shadow.batch_id = candidates.batch_id
       WHERE shadow.superseded_at IS NOT NULL
         AND (EXISTS (SELECT 1 FROM staged WHERE staged.input_id = candidates.input_id)
           OR NOT EXISTS (
             SELECT 1 FROM inventory_import_batch_job_inputs AS kept_input
             WHERE kept_input.input_id = candidates.input_id))
       ORDER BY candidates.superseded_at ASC, candidates.batch_id ASC
       FOR UPDATE OF shadow SKIP LOCKED
     ), audit AS (
       INSERT INTO inventory_import_source_cleanup (input_id, snapshot_version, snapshot_hash, reason, deleted_at)
       SELECT staged.input_id, staged.snapshot_version, staged.snapshot_hash, 'connector-shadow-superseded', now()
       FROM staged JOIN doomed ON staged.input_id = doomed.input_id AND staged.account_id = doomed.account_id
       WHERE staged.snapshot_version IS NOT NULL AND staged.snapshot_hash IS NOT NULL
       ON CONFLICT (input_id) DO NOTHING
       RETURNING input_id
     ), inputs AS (
       DELETE FROM inventory_import_batch_job_inputs AS input USING doomed, audit
       WHERE input.input_id = doomed.input_id AND input.account_id = doomed.account_id
         AND audit.input_id = input.input_id
       RETURNING input.input_id
     ), jobs AS (
       DELETE FROM inventory_import_batch_jobs AS job USING doomed
       WHERE job.job_id = doomed.job_id AND job.payload->>'accountId' = doomed.account_id RETURNING job.job_id
     ), batches AS (
       DELETE FROM inventory_import_batches AS batch USING doomed
       WHERE batch.batch_id = doomed.batch_id AND batch.account_id = doomed.account_id AND batch.committed_count = 0
       RETURNING batch.batch_id
     )
     DELETE FROM inventory_import_connector_shadows AS shadow USING doomed
     WHERE shadow.batch_id = doomed.batch_id
       AND (shadow.batch_id IN (SELECT batch_id FROM batches)
         OR NOT EXISTS (SELECT 1 FROM inventory_import_batches AS kept WHERE kept.batch_id = shadow.batch_id))`,
    [scope?.accountId ?? null, scope?.connectionId ?? null, limit],
  );
  return removed.rowCount ?? 0;
}
