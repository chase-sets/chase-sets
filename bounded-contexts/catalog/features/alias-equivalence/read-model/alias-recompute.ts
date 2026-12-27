import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { CatalogItemId, ReferenceRecordId } from "../../../ids";
import type { CatalogItemCommand, CatalogItemEvent, CatalogItemState } from "../../catalog-items/domain/domain";
import type {
  ReferenceRecordCommand,
  ReferenceRecordEvent,
  ReferenceRecordState,
} from "../../reference-data/domain/domain";
import {
  aliasTargetStreamId,
  loadPublishedAliases,
  resolveAliases,
  storeResolvedAliases,
  type AliasTargetKind,
  type ResolvedAliases,
} from "./resolved-aliases";

// ---------------------------------------------------------------------------
// Resolved Alias recompute work
//
// Bounded, resumable recompute for the published alias fact, mirroring the
// Resolved Display Identity recompute queue. Accepted-alias changes (accept,
// reject, revoke, see the alias projection / promotion writer) enqueue a
// pending row for the affected target. The worker resolves the publishable
// aliases through the canonical resolver, stores the resolved facts, and
// publishes `aliases-resolved` for each language whose hash differs from the
// last one in the target's stream. A failed publish therefore stays due.
//
// Backfill enqueues every target that already carries published aliases so the
// resolved facts can be rebuilt for existing promoted TCGdex records without a
// new alias change.
// ---------------------------------------------------------------------------

export type AliasRecomputeReason =
  | "alias-accepted"
  | "alias-revoked"
  | "alias-rejected"
  | "alias-proposed"
  | "promotion-reapplied"
  | "manual-backfill"
  | "repair";

export type AliasRecomputeSource = Readonly<{
  eventType?: string;
  streamId?: string;
  recordedAt?: string;
}>;

export type AliasRecomputeBatchResult = Readonly<{
  selected: number;
  processed: number;
  changed: number;
  unchanged: number;
  missing: number;
  /** Targets put back because their stream changed while they were being processed. */
  postponed: number;
  failed: number;
  /** Failures that are not the same error the target was already waiting to retry. */
  newFailures: number;
}>;

export type AliasRecomputeBatchOptions = Readonly<{
  limit?: number;
  /** Stop claiming targets once this much time has passed. The target in hand is always finished. */
  maxDurationMs?: number;
}>;

export type AliasRecomputeHealth = Readonly<{
  pending: number;
  running: number;
  completed: number;
  pendingWithError: number;
  /** When the unfinished target that has been left alone longest was last queued, tried or put back. */
  oldestPendingAt: string | null;
  latestFailureMessage: string | null;
}>;

export type AliasRecomputeRetentionOptions = Readonly<{
  completedBefore?: string;
  retentionDays?: number;
}>;

const CATALOG_ITEM_WORK_TABLE = "catalog_item_alias_recompute_work";
const REFERENCE_RECORD_WORK_TABLE = "catalog_reference_record_alias_recompute_work";

// A row is claimed just before its own target is processed, so this is the age of
// one target's work, not of the batch. A claim older than this belongs to a worker
// that stopped.
const RUNNING_CLAIM_EXPIRY_MS = 15 * 60_000;

type AliasWorkQueue = Readonly<{ kind: AliasTargetKind; table: string; idColumn: string }>;

const CATALOG_ITEM_WORK: AliasWorkQueue = {
  kind: "catalog-item",
  table: CATALOG_ITEM_WORK_TABLE,
  idColumn: "catalog_item_id",
};
const REFERENCE_RECORD_WORK: AliasWorkQueue = {
  kind: "reference-record",
  table: REFERENCE_RECORD_WORK_TABLE,
  idColumn: "reference_record_id",
};

// --- Enqueue ---------------------------------------------------------------

export async function enqueueCatalogItemAliasRecomputeWork(
  db: PgQueryable,
  catalogItemIds: readonly string[],
  reason: AliasRecomputeReason,
  source: AliasRecomputeSource = {},
): Promise<number> {
  return enqueueAliasRecomputeWork(db, CATALOG_ITEM_WORK_TABLE, "catalog_item_id", catalogItemIds, reason, source);
}

export async function enqueueReferenceRecordAliasRecomputeWork(
  db: PgQueryable,
  referenceRecordIds: readonly string[],
  reason: AliasRecomputeReason,
  source: AliasRecomputeSource = {},
): Promise<number> {
  return enqueueAliasRecomputeWork(
    db,
    REFERENCE_RECORD_WORK_TABLE,
    "reference_record_id",
    referenceRecordIds,
    reason,
    source,
  );
}

/** Backfill: enqueue every Catalog Item that already carries any published alias. */
export async function enqueueAllCatalogItemAliasRecomputeWork(
  db: PgQueryable,
  reason: AliasRecomputeReason,
  source: AliasRecomputeSource = {},
): Promise<number> {
  const result = await db.query<{ catalog_item_id: string }>(
    `SELECT DISTINCT catalog_item_id FROM catalog_item_aliases ORDER BY catalog_item_id ASC`,
  );
  return enqueueCatalogItemAliasRecomputeWork(
    db,
    result.rows.map((row) => row.catalog_item_id),
    reason,
    source,
  );
}

/** Backfill: enqueue every Reference Record that already carries any published alias. */
export async function enqueueAllReferenceRecordAliasRecomputeWork(
  db: PgQueryable,
  reason: AliasRecomputeReason,
  source: AliasRecomputeSource = {},
): Promise<number> {
  const result = await db.query<{ reference_record_id: string }>(
    `SELECT DISTINCT reference_record_id
     FROM catalog_reference_record_aliases
     WHERE reference_record_id IS NOT NULL
     ORDER BY reference_record_id ASC`,
  );
  return enqueueReferenceRecordAliasRecomputeWork(
    db,
    result.rows.map((row) => row.reference_record_id),
    reason,
    source,
  );
}

async function enqueueAliasRecomputeWork(
  db: PgQueryable,
  table: string,
  idColumn: string,
  targetIds: readonly string[],
  reason: AliasRecomputeReason,
  source: AliasRecomputeSource,
): Promise<number> {
  const ids = [...new Set(targetIds.map((targetId) => targetId.trim()).filter(Boolean))];
  if (ids.length === 0) {
    return 0;
  }

  await db.query(
    `INSERT INTO ${table} (
       ${idColumn},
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
     SELECT target_id, $2, $3, $4, $5, 'pending', 0, NULL, now(), now(), NULL
     FROM unnest($1::text[]) AS target_id
     ON CONFLICT (${idColumn}) DO UPDATE SET
       reason = EXCLUDED.reason,
       source_event_type = EXCLUDED.source_event_type,
       source_stream_id = EXCLUDED.source_stream_id,
       source_recorded_at = EXCLUDED.source_recorded_at,
       status = 'pending',
       attempts = 0,
       last_error = NULL,
       available_at = now(),
       updated_at = now(),
       completed_at = NULL`,
    [ids, reason, source.eventType ?? null, source.streamId ?? null, source.recordedAt ?? null],
  );

  return ids.length;
}

// --- Process ---------------------------------------------------------------

export async function processCatalogItemAliasRecomputeBatch(
  db: PgQueryable,
  commandHandler: CommandHandler<CatalogItemCommand, CatalogItemState, CatalogItemEvent>,
  context: EventStoreContext,
  options: AliasRecomputeBatchOptions = {},
): Promise<AliasRecomputeBatchResult> {
  return processAliasRecomputeBatch(db, CATALOG_ITEM_WORK, options, (fact, resolvedAt, expectedVersion) =>
    commandHandler({
      streamId: aliasTargetStreamId("catalog-item", fact.targetId),
      command: {
        type: "RecordCatalogItemAliases",
        catalogItemId: fact.targetId as CatalogItemId,
        aliasLanguageCode: fact.aliasLanguageCode,
        aliases: fact.aliases,
        resolvedAliasHash: fact.resolvedAliasHash,
        resolverVersion: fact.resolverVersion,
        resolvedAt,
      },
      context,
      expectedVersion,
    }),
  );
}

export async function processReferenceRecordAliasRecomputeBatch(
  db: PgQueryable,
  commandHandler: CommandHandler<ReferenceRecordCommand, ReferenceRecordState, ReferenceRecordEvent>,
  context: EventStoreContext,
  options: AliasRecomputeBatchOptions = {},
): Promise<AliasRecomputeBatchResult> {
  return processAliasRecomputeBatch(db, REFERENCE_RECORD_WORK, options, (fact, resolvedAt, expectedVersion) =>
    commandHandler({
      streamId: aliasTargetStreamId("reference-record", fact.targetId),
      command: {
        type: "RecordReferenceRecordAliases",
        referenceRecordId: fact.targetId as ReferenceRecordId,
        aliasLanguageCode: fact.aliasLanguageCode,
        aliases: fact.aliases,
        resolvedAliasHash: fact.resolvedAliasHash,
        resolverVersion: fact.resolverVersion,
        resolvedAt,
      },
      context,
      expectedVersion,
    }),
  );
}

/** Appends one fact if the stream is still at `expectedVersion`, and returns its new version. */
type PublishAliasFact = (
  fact: ResolvedAliases,
  resolvedAt: string,
  expectedVersion: number,
) => Promise<Readonly<{ version: number }>>;

async function processAliasRecomputeBatch(
  db: PgQueryable,
  queue: AliasWorkQueue,
  options: AliasRecomputeBatchOptions,
  publish: PublishAliasFact,
): Promise<AliasRecomputeBatchResult> {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 250));
  const startedAt = Date.now();

  let selected = 0;
  let changed = 0;
  let unchanged = 0;
  let missing = 0;
  let postponed = 0;
  let failed = 0;
  let newFailures = 0;

  while (selected < limit) {
    if (options.maxDurationMs !== undefined && Date.now() - startedAt >= options.maxDurationMs) {
      break;
    }
    const claim = await claimNextAliasWork(db, queue);
    if (claim === null) {
      break;
    }
    selected += 1;

    let startedWriting = false;
    let heldClaim: boolean;
    try {
      // The stream is read before the aliases. An alias that changes in between
      // is then only published early, and its own work finds nothing left to do.
      const published = await loadPublishedAliases(db, queue.kind, claim.targetId);
      if (published === null) {
        missing += 1;
        await completeAliasWork(db, queue, claim);
        continue;
      }
      const facts = await resolveAliases(db, queue.kind, claim.targetId, published.hashByLanguage.keys());
      if (!(await holdsAliasWorkClaim(db, queue, claim))) {
        continue;
      }

      startedWriting = true;
      const resolvedAt = new Date().toISOString();
      await storeResolvedAliases(db, queue.kind, claim.targetId, facts, resolvedAt);
      const due = facts.filter(
        (fact) => published.hashByLanguage.get(fact.aliasLanguageCode) !== fact.resolvedAliasHash,
      );
      let version = published.streamVersion;
      for (const fact of due) {
        version = (await publish(fact, resolvedAt, version)).version;
      }
      heldClaim = await completeAliasWork(db, queue, claim);
      if (due.length > 0) {
        changed += 1;
      } else {
        unchanged += 1;
      }
    } catch (error) {
      if (isConcurrencyConflict(error)) {
        postponed += 1;
        heldClaim = await postponeAliasWork(db, queue, claim);
      } else {
        const message = error instanceof Error ? error.message : String(error);
        failed += 1;
        if (message !== claim.lastError) {
          newFailures += 1;
        }
        heldClaim = await failAliasWork(db, queue, claim, message);
      }
    }
    // Another worker may have taken over the target and closed it while this one
    // was still writing older aliases. One more pass then compares them again.
    if (startedWriting && !heldClaim) {
      await queueAliasWorkAgain(db, queue, claim.targetId);
    }
  }

  return { selected, processed: changed + unchanged, changed, unchanged, missing, postponed, failed, newFailures };
}

// The event store reports a stream that moved past the expected version this way,
// and also a connection lost during the commit. The next pass reads what is there.
function isConcurrencyConflict(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "concurrency_conflict";
}

type AliasWorkClaim = Readonly<{
  targetId: string;
  /** Later updates must present this timestamp. */
  claimedAt: string;
  /** The error this target is being retried after, if any. */
  lastError: string | null;
}>;

async function claimNextAliasWork(
  db: PgQueryable,
  { table, idColumn }: AliasWorkQueue,
): Promise<AliasWorkClaim | null> {
  const result = await db.query<{ target_id: string; claimed_at: string; last_error: string | null }>(
    `UPDATE ${table}
     SET status = 'running', attempts = attempts + 1, updated_at = now(), completed_at = NULL
     WHERE ${idColumn} = (
       SELECT ${idColumn}
       FROM ${table}
       WHERE (status = 'pending' AND available_at <= now())
          OR (status = 'running' AND updated_at <= now() - ($1::text || ' milliseconds')::interval)
       ORDER BY available_at ASC, ${idColumn} ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING ${idColumn} AS target_id, updated_at::text AS claimed_at, last_error`,
    [RUNNING_CLAIM_EXPIRY_MS],
  );
  const row = result.rows[0];
  return row ? { targetId: row.target_id, claimedAt: row.claimed_at, lastError: row.last_error } : null;
}

async function holdsAliasWorkClaim(
  db: PgQueryable,
  { table, idColumn }: AliasWorkQueue,
  claim: AliasWorkClaim,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM ${table} WHERE ${idColumn} = $1 AND status = 'running' AND updated_at = $2::timestamptz`,
    [claim.targetId, claim.claimedAt],
  );
  return result.rows.length > 0;
}

// The next three return false when the claim is gone: the target was queued again,
// or another worker took it over.

async function completeAliasWork(
  db: PgQueryable,
  { table, idColumn }: AliasWorkQueue,
  claim: AliasWorkClaim,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE ${table}
     SET status = 'completed', updated_at = now(), completed_at = now()
     WHERE ${idColumn} = $1 AND status = 'running' AND updated_at = $2::timestamptz`,
    [claim.targetId, claim.claimedAt],
  );
  return (result.rowCount ?? 0) > 0;
}

// A newer event in the stream is not a failure, so the attempt is not counted and
// an earlier error stays as it was.
async function postponeAliasWork(
  db: PgQueryable,
  { table, idColumn }: AliasWorkQueue,
  claim: AliasWorkClaim,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE ${table}
     SET status = 'pending',
       attempts = GREATEST(attempts - 1, 0),
       available_at = now() + interval '1 minute',
       updated_at = now()
     WHERE ${idColumn} = $1 AND status = 'running' AND updated_at = $2::timestamptz`,
    [claim.targetId, claim.claimedAt],
  );
  return (result.rowCount ?? 0) > 0;
}

// The retry delay doubles from one minute to a little over four hours. The claim
// has already counted this attempt.
async function failAliasWork(
  db: PgQueryable,
  { table, idColumn }: AliasWorkQueue,
  claim: AliasWorkClaim,
  message: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE ${table}
     SET status = 'pending',
       last_error = $3,
       available_at = now() + interval '1 minute' * power(2, LEAST(attempts - 1, 8)),
       updated_at = now()
     WHERE ${idColumn} = $1 AND status = 'running' AND updated_at = $2::timestamptz`,
    [claim.targetId, claim.claimedAt, message],
  );
  return (result.rowCount ?? 0) > 0;
}

// Work that is already waiting is left as it is: whoever claims it later sees
// everything this pass wrote. Finished work may have been purged.
async function queueAliasWorkAgain(
  db: PgQueryable,
  { table, idColumn }: AliasWorkQueue,
  targetId: string,
): Promise<void> {
  const work = await db.query<{ status: string }>(`SELECT status FROM ${table} WHERE ${idColumn} = $1`, [targetId]);
  if (work.rows[0]?.status !== "pending") {
    await enqueueAliasRecomputeWork(db, table, idColumn, [targetId], "repair", {});
  }
}

// --- Health / retention ----------------------------------------------------

export async function getCatalogItemAliasRecomputeHealth(db: PgQueryable): Promise<AliasRecomputeHealth> {
  return getAliasRecomputeHealth(db, CATALOG_ITEM_WORK_TABLE);
}

export async function getReferenceRecordAliasRecomputeHealth(db: PgQueryable): Promise<AliasRecomputeHealth> {
  return getAliasRecomputeHealth(db, REFERENCE_RECORD_WORK_TABLE);
}

async function getAliasRecomputeHealth(db: PgQueryable, table: string): Promise<AliasRecomputeHealth> {
  const counts = await db.query<{ status: string; count: string }>(
    `SELECT status, COUNT(*)::text AS count FROM ${table} GROUP BY status`,
  );
  const pending = await db.query<{
    pending_with_error: string;
    oldest_pending_at: string | null;
    latest_failure_message: string | null;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending' AND last_error IS NOT NULL)::text AS pending_with_error,
       MIN(updated_at) FILTER (WHERE status <> 'completed')::text AS oldest_pending_at,
       (ARRAY_AGG(last_error ORDER BY updated_at DESC)
         FILTER (WHERE last_error IS NOT NULL AND status <> 'completed'))[1] AS latest_failure_message
     FROM ${table}`,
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

export async function purgeCompletedCatalogItemAliasRecomputeWork(
  db: PgQueryable,
  options: AliasRecomputeRetentionOptions = {},
): Promise<number> {
  return purgeCompletedAliasRecomputeWork(db, CATALOG_ITEM_WORK_TABLE, options);
}

export async function purgeCompletedReferenceRecordAliasRecomputeWork(
  db: PgQueryable,
  options: AliasRecomputeRetentionOptions = {},
): Promise<number> {
  return purgeCompletedAliasRecomputeWork(db, REFERENCE_RECORD_WORK_TABLE, options);
}

async function purgeCompletedAliasRecomputeWork(
  db: PgQueryable,
  table: string,
  options: AliasRecomputeRetentionOptions,
): Promise<number> {
  const completedBefore = options.completedBefore ?? retentionCutoff(options.retentionDays ?? 30);
  const result = await db.query(
    `DELETE FROM ${table}
     WHERE status = 'completed'
       AND completed_at IS NOT NULL
       AND completed_at < $1`,
    [completedBefore],
  );

  return result.rowCount ?? 0;
}

// --- Internals -------------------------------------------------------------

function retentionCutoff(retentionDays: number): string {
  const boundedDays = Math.max(1, Math.floor(retentionDays));
  return new Date(Date.now() - boundedDays * 24 * 60 * 60 * 1000).toISOString();
}
