import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { CatalogItemId } from "../../../ids";
import type { CatalogItemCommand, CatalogItemEvent, CatalogItemState } from "../domain/domain";
import {
  resolveAndPersistCatalogItemDisplayIdentity,
  type DisplayIdentityItem,
  type PersistedDisplayIdentityResult,
} from "./display-identity";

export type DisplayIdentityRecomputeReason =
  | "catalog-item-changed"
  | "display-template-changed"
  | "blueprint-changed"
  | "category-changed"
  | "field-changed"
  | "reference-record-changed"
  | "alias-resolved"
  | "seed-template-reconciled"
  | "manual-backfill"
  | "repair";

export type DisplayIdentityRecomputeSource = Readonly<{
  eventType?: string;
  streamId?: string;
  recordedAt?: string;
}>;

export type DisplayIdentityRecomputeBatchResult = Readonly<{
  selected: number;
  processed: number;
  changed: number;
  unchanged: number;
  missing: number;
  failed: number;
  /** Failures that are not the same error the item was already waiting to retry. */
  newFailures: number;
}>;

export type DisplayIdentityRecomputeHealth = Readonly<{
  pending: number;
  running: number;
  completed: number;
  pendingWithError: number;
  oldestPendingAt: string | null;
  latestFailureMessage: string | null;
}>;

export type DisplayIdentityRecomputeRetentionOptions = Readonly<{
  completedBefore?: string;
  retentionDays?: number;
}>;

type DisplayIdentityRecomputeWorkRow = Readonly<{
  catalog_item_id: string;
}>;

// A row is claimed just before its own item is processed, so this is the age of
// one item's work, not of the batch. A claim older than this belongs to a worker
// that stopped.
const RUNNING_CLAIM_EXPIRY_MS = 15 * 60_000;

const DUE_WORK_SQL = `(
       (status = 'pending' AND available_at <= now())
       OR (status = 'running' AND updated_at <= now() - ($2::text || ' milliseconds')::interval)
     )`;

// Items wait two minutes to settle, so an import can finish writing one before
// it is published. Queueing an item again restarts the wait, but never past 15
// minutes from when it was first queued: created_at restarts with each new wait.
export async function enqueueCatalogItemDisplayIdentityRecomputeWork(
  db: PgQueryable,
  itemIds: readonly string[],
  reason: DisplayIdentityRecomputeReason,
  source: DisplayIdentityRecomputeSource = {},
): Promise<number> {
  const ids = [...new Set(itemIds.map((itemId) => itemId.trim()).filter(Boolean))];
  if (ids.length === 0) {
    return 0;
  }

  await db.query(
    `INSERT INTO catalog_item_display_identity_recompute_work AS work (
       catalog_item_id,
       reason,
       source_event_type,
       source_stream_id,
       source_recorded_at,
       status,
       attempts,
       last_error,
       available_at,
       updated_at,
       completed_at
     )
     SELECT item_id, $2, $3, $4, $5, 'pending', 0, NULL, now() + interval '2 minutes', now(), NULL
     FROM unnest($1::text[]) AS item_id
     ON CONFLICT (catalog_item_id) DO UPDATE SET
       reason = EXCLUDED.reason,
       source_event_type = EXCLUDED.source_event_type,
       source_stream_id = EXCLUDED.source_stream_id,
       source_recorded_at = EXCLUDED.source_recorded_at,
       status = 'pending',
       attempts = 0,
       last_error = NULL,
       available_at = CASE
         WHEN work.status = 'completed' THEN EXCLUDED.available_at
         ELSE LEAST(EXCLUDED.available_at, work.created_at + interval '15 minutes')
       END,
       created_at = CASE WHEN work.status = 'completed' THEN now() ELSE work.created_at END,
       updated_at = now(),
       completed_at = NULL`,
    [ids, reason, source.eventType ?? null, source.streamId ?? null, source.recordedAt ?? null],
  );

  return ids.length;
}

export async function enqueueAllCatalogItemDisplayIdentityRecomputeWork(
  db: PgQueryable,
  reason: DisplayIdentityRecomputeReason,
  source: DisplayIdentityRecomputeSource = {},
): Promise<number> {
  const result = await db.query<{ catalog_item_id: string }>(
    `SELECT catalog_item_id FROM catalog_items ORDER BY catalog_item_id ASC`,
  );
  return enqueueCatalogItemDisplayIdentityRecomputeWork(
    db,
    result.rows.map((row) => row.catalog_item_id),
    reason,
    source,
  );
}

export async function processCatalogItemDisplayIdentityRecomputeBatch(
  db: PgQueryable,
  commandHandler: CommandHandler<CatalogItemCommand, CatalogItemState, CatalogItemEvent>,
  context: EventStoreContext,
  options: Readonly<{
    limit?: number;
    /** Stop claiming items once this much time has passed. The item in hand is always finished. */
    maxDurationMs?: number;
    afterPersist?: (catalogItemId: string) => Promise<void>;
  }> = {},
): Promise<DisplayIdentityRecomputeBatchResult> {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 250));
  const startedAt = Date.now();
  // Only a list of candidates: another worker may read the same rows. The
  // conditional UPDATE in claimDisplayIdentityWork decides who processes each one.
  const work = await db.query<DisplayIdentityRecomputeWorkRow>(
    `SELECT catalog_item_id
     FROM catalog_item_display_identity_recompute_work
     WHERE ${DUE_WORK_SQL}
     ORDER BY available_at ASC, catalog_item_id ASC
     LIMIT $1`,
    [limit, RUNNING_CLAIM_EXPIRY_MS],
  );

  let processed = 0;
  let changed = 0;
  let unchanged = 0;
  let missing = 0;
  let failed = 0;
  let newFailures = 0;

  for (const row of work.rows) {
    if (options.maxDurationMs !== undefined && Date.now() - startedAt >= options.maxDurationMs) {
      break;
    }
    const claim = await claimDisplayIdentityWork(db, row.catalog_item_id);
    if (claim === null) {
      continue;
    }
    const { claimedAt } = claim;
    try {
      const item = await loadDisplayIdentityItem(db, row.catalog_item_id);

      if (!item) {
        missing += 1;
        await markDisplayIdentityWorkCompleted(db, row.catalog_item_id, claimedAt);
        continue;
      }

      const result = await resolveAndPersistCatalogItemDisplayIdentity(db, item, new Date().toISOString());
      const published = result.publicationRequired && !(await lastPublishedCopyMatches(db, result));
      if (published) {
        await publishDisplayIdentity(commandHandler, context, result);
      }
      if (result.publicationRequired) {
        await recordPublishedDisplayIdentityHash(db, result, published ? result.resolvedAt : null);
      }
      await options.afterPersist?.(row.catalog_item_id);
      await markDisplayIdentityWorkCompleted(db, row.catalog_item_id, claimedAt);

      processed += 1;
      if (published) {
        changed += 1;
      } else {
        unchanged += 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed += 1;
      if (message !== claim.lastError) {
        newFailures += 1;
      }
      await markDisplayIdentityWorkFailed(db, row.catalog_item_id, claimedAt, message);
    }
  }

  return {
    selected: work.rows.length,
    processed,
    changed,
    unchanged,
    missing,
    failed,
    newFailures,
  };
}

export async function getCatalogItemDisplayIdentityRecomputeHealth(
  db: PgQueryable,
): Promise<DisplayIdentityRecomputeHealth> {
  const counts = await db.query<{ status: string; count: string }>(
    `SELECT status, COUNT(*)::text AS count
     FROM catalog_item_display_identity_recompute_work
     GROUP BY status`,
  );
  const pending = await db.query<{
    pending_with_error: string;
    oldest_pending_at: string | null;
    latest_failure_message: string | null;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending' AND last_error IS NOT NULL)::text AS pending_with_error,
       MIN(updated_at) FILTER (WHERE status = 'pending')::text AS oldest_pending_at,
       (ARRAY_AGG(last_error ORDER BY updated_at DESC)
         FILTER (WHERE last_error IS NOT NULL AND status <> 'completed'))[1] AS latest_failure_message
     FROM catalog_item_display_identity_recompute_work`,
  );
  const countByStatus = new Map(counts.rows.map((row) => [row.status, Number(row.count)]));
  const pendingRow = pending.rows[0];

  return {
    pending: countByStatus.get("pending") ?? 0,
    running: countByStatus.get("running") ?? 0,
    completed: countByStatus.get("completed") ?? 0,
    pendingWithError: Number(pendingRow?.pending_with_error ?? 0),
    oldestPendingAt: pendingRow?.oldest_pending_at ?? null,
    latestFailureMessage: pendingRow?.latest_failure_message ?? null,
  };
}

export async function purgeCompletedCatalogItemDisplayIdentityRecomputeWork(
  db: PgQueryable,
  options: DisplayIdentityRecomputeRetentionOptions = {},
): Promise<number> {
  const completedBefore = options.completedBefore ?? retentionCutoff(options.retentionDays ?? 30);
  const result = await db.query(
    `DELETE FROM catalog_item_display_identity_recompute_work
     WHERE status = 'completed'
       AND completed_at IS NOT NULL
       AND completed_at < $1`,
    [completedBefore],
  );

  return result.rowCount ?? 0;
}

function retentionCutoff(retentionDays: number): string {
  const boundedDays = Math.max(1, Math.floor(retentionDays));
  return new Date(Date.now() - boundedDays * 24 * 60 * 60 * 1000).toISOString();
}

async function loadDisplayIdentityItem(db: PgQueryable, itemId: string): Promise<DisplayIdentityItem | null> {
  const result = await db.query<DisplayIdentityItem>(`SELECT * FROM catalog_items WHERE catalog_item_id = $1`, [
    itemId,
  ]);
  return result.rows[0] ?? null;
}

async function publishDisplayIdentity(
  commandHandler: CommandHandler<CatalogItemCommand, CatalogItemState, CatalogItemEvent>,
  context: EventStoreContext,
  result: PersistedDisplayIdentityResult,
): Promise<void> {
  const { identity } = result;
  await commandHandler({
    streamId: `catalog.item-${identity.catalogItemId}`,
    command: {
      type: "RecordCatalogItemDisplayIdentity",
      catalogItemId: identity.catalogItemId as CatalogItemId,
      languageCode: identity.languageCode,
      title: identity.title,
      subtitle: identity.subtitle,
      displayTemplateKey: identity.templateKey,
      displayTemplateTargetKind: identity.templateTargetKind,
      displayTemplateTargetId: identity.templateTargetId,
      displayIdentityHash: identity.hash,
      resolverVersion: identity.resolverVersion,
      resolvedAt: result.resolvedAt,
      resolutionStatus: identity.resolutionStatus,
      missingTokens: identity.missingTokens,
    },
    context,
  });
}

// The hash also covers resolver inputs such as unrelated Field values, so a new
// hash does not mean new words. The public slug is built from the title, the
// subtitle and the item ID, so equal words also mean an equal slug.
async function lastPublishedCopyMatches(
  db: PgQueryable,
  { identity }: PersistedDisplayIdentityResult,
): Promise<boolean> {
  const result = await db.query<{ language_code: string | null; title: string | null; subtitle: string | null }>(
    `SELECT payload->>'languageCode' AS language_code,
            payload->>'title' AS title,
            payload->>'subtitle' AS subtitle
     FROM event_store_events
     WHERE stream_id = $1
       AND event_type = 'catalog.catalog-item.display-identity-resolved'
     ORDER BY stream_version DESC
     LIMIT 1`,
    [`catalog.item-${identity.catalogItemId}`],
  );
  const last = result.rows[0];
  return (
    last !== undefined &&
    last.language_code === identity.languageCode &&
    last.title === identity.title.trim() &&
    last.subtitle === (identity.subtitle?.trim() || null)
  );
}

/**
 * Records that buyers already have this hash's words, so later passes need not
 * read the event store. The publication time moves only when a fact was published.
 */
async function recordPublishedDisplayIdentityHash(
  db: PgQueryable,
  result: PersistedDisplayIdentityResult,
  publishedAt: string | null,
): Promise<void> {
  await db.query(
    `UPDATE catalog_item_display_identities
     SET last_published_display_identity_hash = $3,
       last_published_at = COALESCE($4::timestamptz, last_published_at),
       updated_at = now()
     WHERE catalog_item_id = $1
       AND language_code = $2
       AND display_identity_hash = $3`,
    [result.identity.catalogItemId, result.identity.languageCode, result.identity.hash, publishedAt],
  );
}

type DisplayIdentityWorkClaim = Readonly<{
  /** Later updates must present this timestamp. */
  claimedAt: string;
  /** The error this item is being retried after, if any. */
  lastError: string | null;
}>;

/** Returns null when another worker has the row. */
async function claimDisplayIdentityWork(db: PgQueryable, itemId: string): Promise<DisplayIdentityWorkClaim | null> {
  const result = await db.query<{ claimed_at: string; last_error: string | null }>(
    `UPDATE catalog_item_display_identity_recompute_work
     SET status = 'running', attempts = attempts + 1, updated_at = now()
     WHERE catalog_item_id = $1 AND ${DUE_WORK_SQL}
     RETURNING updated_at::text AS claimed_at, last_error`,
    [itemId, RUNNING_CLAIM_EXPIRY_MS],
  );
  const row = result.rows[0];
  return row ? { claimedAt: row.claimed_at, lastError: row.last_error } : null;
}

async function markDisplayIdentityWorkCompleted(db: PgQueryable, itemId: string, claimedAt: string): Promise<void> {
  await db.query(
    `UPDATE catalog_item_display_identity_recompute_work
     SET status = 'completed', updated_at = now(), completed_at = now()
     WHERE catalog_item_id = $1 AND status = 'running' AND updated_at = $2::timestamptz`,
    [itemId, claimedAt],
  );
}

// The retry delay doubles from one minute to a little over four hours. The claim
// has already counted this attempt.
async function markDisplayIdentityWorkFailed(
  db: PgQueryable,
  itemId: string,
  claimedAt: string,
  message: string,
): Promise<void> {
  await db.query(
    `UPDATE catalog_item_display_identity_recompute_work
     SET status = 'pending',
       last_error = $3,
       available_at = now() + interval '1 minute' * power(2, LEAST(attempts - 1, 8)),
       updated_at = now()
     WHERE catalog_item_id = $1 AND status = 'running' AND updated_at = $2::timestamptz`,
    [itemId, claimedAt, message],
  );
}
