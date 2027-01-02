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
  /** Items put back because they changed while they were being processed. */
  postponed: number;
  failed: number;
  /** Failures that are not the same error the item was already waiting to retry. */
  newFailures: number;
}>;

export type DisplayIdentityRecomputeHealth = Readonly<{
  pending: number;
  running: number;
  completed: number;
  pendingWithError: number;
  /** When the unfinished item that has waited longest was first queued. Retries and new changes do not move it. */
  oldestPendingAt: string | null;
  /** When any worker last finished an item. Nothing finishes while the job is held or stopped. */
  lastCompletedAt: string | null;
  latestFailureMessage: string | null;
}>;

export type DisplayIdentityRecomputeRetentionOptions = Readonly<{
  completedBefore?: string;
  retentionDays?: number;
}>;

type DisplayIdentityRecomputeWorkRow = Readonly<{
  catalog_item_id: string;
  queued_at: string;
}>;

/** The Catalog Item events that change a catalog_items column the resolver reads. */
export const DISPLAY_IDENTITY_ITEM_INPUT_EVENT_TYPES = [
  "catalog.catalog-item.created",
  "catalog.catalog-item.metadata-revised",
  "catalog.catalog-item.blueprint-assigned",
  "catalog.catalog-item.field-value-set",
  "catalog.catalog-item.field-value-cleared",
  "catalog.catalog-item.category-assigned",
  "catalog.catalog-item.category-removed",
] as const satisfies readonly CatalogItemEvent["type"][];

// A row is claimed just before its own item is processed, so this is the age of
// one item's work, not of the batch. A claim older than this belongs to a worker
// that stopped.
const RUNNING_CLAIM_EXPIRY_MS = 15 * 60_000;

// A postponed item is tried again a minute later. One that has been put back this
// many times without being finished is not just busy, so it fails and shows up.
const MAX_POSTPONEMENTS = 15;

const DUE_WORK_SQL = `(
       (status = 'pending' AND available_at <= now())
       OR (status = 'running' AND updated_at <= now() - ($2::text || ' milliseconds')::interval)
     )`;

// Items wait two minutes to settle, so an import can finish writing one before
// it is published. Queueing an item again restarts the wait, but never past 15
// minutes from when it was first queued: created_at restarts with each new wait.
// A failing item keeps its error, its attempts and its retry delay, because most
// changes do not fix it, but a change shortens that delay to 15 minutes at most.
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
       attempts = CASE WHEN work.status = 'completed' THEN 0 ELSE work.attempts END,
       last_error = CASE WHEN work.status = 'completed' THEN NULL ELSE work.last_error END,
       available_at = CASE
         WHEN work.status = 'completed' THEN EXCLUDED.available_at
         ELSE GREATEST(
           LEAST(EXCLUDED.available_at, work.created_at + interval '15 minutes'),
           CASE WHEN work.last_error IS NOT NULL THEN LEAST(work.available_at, now() + interval '15 minutes') END
         )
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

/** What a Display Template is for, as its events and its definition say it. */
export type DisplayTemplateRecomputeTarget = Readonly<{ kind: string; id?: string | null }>;

/**
 * Queues the items that Display Templates with these targets can name. A Blueprint's template names only the items of
 * that Blueprint. Any other target can cover items of several Blueprints, so it queues every item.
 */
export async function enqueueDisplayTemplateTargetRecomputeWork(
  db: PgQueryable,
  targets: readonly DisplayTemplateRecomputeTarget[],
  reason: DisplayIdentityRecomputeReason,
  source: DisplayIdentityRecomputeSource = {},
): Promise<number> {
  const blueprintIds = targets.flatMap((target) => (target.kind === "blueprint" && target.id ? [target.id] : []));
  if (blueprintIds.length === 0 || blueprintIds.length < targets.length) {
    return enqueueAllCatalogItemDisplayIdentityRecomputeWork(db, reason, source);
  }

  const result = await db.query<{ catalog_item_id: string }>(
    `SELECT catalog_item_id FROM catalog_items WHERE blueprint_id = ANY($1::text[]) ORDER BY catalog_item_id ASC`,
    [[...new Set(blueprintIds)]],
  );
  return enqueueCatalogItemDisplayIdentityRecomputeWork(
    db,
    result.rows.map((row) => row.catalog_item_id),
    reason,
    source,
  );
}

/**
 * Queues the items a Display Template's event can rename. The target is read from the template's own stream as it was
 * at that event, because most of its events do not carry it. A revision also queues the items of the target before it,
 * which may lose their words.
 */
export async function enqueueDisplayTemplateEventRecomputeWork(
  db: PgQueryable,
  event: Readonly<{ type: string; streamId: string; streamVersion: number }>,
  source: DisplayIdentityRecomputeSource = {},
): Promise<number> {
  const result = await db.query<{ target_kind: string | null; target_id: string | null }>(
    `SELECT payload->'target'->>'kind' AS target_kind, payload->'target'->>'id' AS target_id
     FROM event_store_events
     WHERE stream_id = $1
       AND stream_version <= $2
       AND event_type IN ('catalog.display-template.created', 'catalog.display-template.revised')
     ORDER BY stream_version DESC
     LIMIT $3`,
    [event.streamId, event.streamVersion, event.type === "catalog.display-template.revised" ? 2 : 1],
  );
  return enqueueDisplayTemplateTargetRecomputeWork(
    db,
    result.rows.map((row) => ({ kind: row.target_kind ?? "", id: row.target_id })),
    "display-template-changed",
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
    /**
     * Whether every projection the resolver reads is current. It is asked after the
     * items are chosen, so a yes covers every change that queued one of them.
     */
    sourcesAreCurrent?: () => Promise<boolean>;
    afterPersist?: (catalogItemId: string) => Promise<void>;
  }> = {},
): Promise<DisplayIdentityRecomputeBatchResult> {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 250));
  const startedAt = Date.now();
  // Only a list of candidates: another worker may read the same rows. The
  // conditional UPDATE in claimDisplayIdentityWork decides who processes each one.
  const work = await db.query<DisplayIdentityRecomputeWorkRow>(
    `SELECT catalog_item_id, updated_at::text AS queued_at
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
  let postponed = 0;
  let failed = 0;
  let newFailures = 0;

  const candidates = (await (options.sourcesAreCurrent?.() ?? true)) ? work.rows : [];
  for (const row of candidates) {
    if (options.maxDurationMs !== undefined && Date.now() - startedAt >= options.maxDurationMs) {
      break;
    }
    const claim = await claimDisplayIdentityWork(db, row);
    if (claim === null) {
      continue;
    }
    const { claimedAt } = claim;
    const postpone = async (cause: string): Promise<boolean> => {
      if (claim.postponements >= MAX_POSTPONEMENTS) throw new Error(`Postponed too many times: ${cause}`);
      postponed += 1;
      return postponeDisplayIdentityWork(db, row.catalog_item_id, claimedAt);
    };
    // Another pass may have taken over the item and closed it while this one was still
    // writing older words. One more pass then compares what is stored and public.
    let startedWriting = false;
    const queueAgainIfClaimWasLost = async (heldClaim: boolean) => {
      if (startedWriting && !heldClaim) {
        await queueDisplayIdentityWorkAgain(db, row.catalog_item_id);
      }
    };
    try {
      const item = await loadDisplayIdentityItem(db, row.catalog_item_id);

      if (!item) {
        missing += 1;
        await markDisplayIdentityWorkCompleted(db, row.catalog_item_id, claimedAt);
        continue;
      }

      if (isBehindItsStream(item)) {
        await postpone("the item's row has not taken its newest change.");
        continue;
      }

      startedWriting = true;
      const result = await resolveAndPersistCatalogItemDisplayIdentity(db, item, new Date().toISOString());
      const published = !(await lastPublishedCopyMatches(db, result));
      if (published) {
        if (!(await holdsDisplayIdentityClaim(db, row.catalog_item_id, claimedAt))) {
          await queueAgainIfClaimWasLost(false);
          continue;
        }
        const refusal = await publishDisplayIdentity(commandHandler, context, result, Number(item.stream_version));
        if (refusal !== null) {
          await queueAgainIfClaimWasLost(await postpone(refusal));
          continue;
        }
      }
      if (published || result.publicationRequired) {
        await recordPublishedDisplayIdentityHash(db, result, published ? result.resolvedAt : null);
      }
      await options.afterPersist?.(row.catalog_item_id);
      await queueAgainIfClaimWasLost(await markDisplayIdentityWorkCompleted(db, row.catalog_item_id, claimedAt));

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
      await queueAgainIfClaimWasLost(await markDisplayIdentityWorkFailed(db, row.catalog_item_id, claimedAt, message));
    }
  }

  return {
    selected: work.rows.length,
    processed,
    changed,
    unchanged,
    missing,
    postponed,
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
    last_completed_at: string | null;
    latest_failure_message: string | null;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending' AND last_error IS NOT NULL)::text AS pending_with_error,
       MIN(created_at) FILTER (WHERE status <> 'completed')::text AS oldest_pending_at,
       MAX(COALESCE(last_completed_at, completed_at))::text AS last_completed_at,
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
    lastCompletedAt: pendingRow?.last_completed_at ?? null,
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

type VersionedDisplayIdentityItem = DisplayIdentityItem &
  Readonly<{
    /** The newest event the row has taken, or 0 when the row predates the column. */
    source_stream_version: string;
    /** The newest event in the item's stream that changes what the resolver reads. */
    resolver_input_version: string | null;
    stream_version: string | null;
  }>;

// One statement, so the row and its stream are read at the same moment.
async function loadDisplayIdentityItem(db: PgQueryable, itemId: string): Promise<VersionedDisplayIdentityItem | null> {
  const result = await db.query<VersionedDisplayIdentityItem>(
    `SELECT item.*, stream.stream_version, stream.resolver_input_version
     FROM catalog_items AS item
     CROSS JOIN LATERAL (
       SELECT MAX(event.stream_version)::text AS stream_version,
              (MAX(event.stream_version) FILTER (WHERE event.event_type = ANY($2::text[])))::text
                AS resolver_input_version
       FROM event_store_events AS event
       WHERE event.stream_id = 'catalog.item-' || item.catalog_item_id
     ) AS stream
     WHERE item.catalog_item_id = $1`,
    [itemId, DISPLAY_IDENTITY_ITEM_INPUT_EVENT_TYPES],
  );
  return result.rows[0] ?? null;
}

function isBehindItsStream(item: VersionedDisplayIdentityItem): boolean {
  const rowVersion = Number(item.source_stream_version);
  return rowVersion > 0 && rowVersion < Number(item.resolver_input_version ?? 0);
}

/**
 * Returns null once the words are published, or the event store's conflict. That is
 * normally a stream that moved past `expectedVersion`, the version the words were
 * resolved from. It does not prove that nothing was published: a connection lost
 * during the commit is reported the same way.
 */
async function publishDisplayIdentity(
  commandHandler: CommandHandler<CatalogItemCommand, CatalogItemState, CatalogItemEvent>,
  context: EventStoreContext,
  result: PersistedDisplayIdentityResult,
  expectedVersion: number,
): Promise<string | null> {
  const { identity } = result;
  try {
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
      expectedVersion,
    });
    return null;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "concurrency_conflict") return error.message;
    throw error;
  }
}

// What buyers see is the last fact in the item's stream, so that decides, not the
// hash recorded beside the row: two workers can record theirs in either order. The
// hash also covers resolver inputs such as unrelated Field values, so a new one
// does not mean new words. The public slug is built from the title, the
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
 * Records that buyers have this hash's words, for whoever reads the row. The
 * publication time moves only when a fact was published.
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
       AND language_code = $2`,
    [result.identity.catalogItemId, result.identity.languageCode, result.identity.hash, publishedAt],
  );
}

type DisplayIdentityWorkClaim = Readonly<{
  /** Later updates must present this timestamp. */
  claimedAt: string;
  /** The error this item is being retried after, if any. */
  lastError: string | null;
  /** How many times this item was put back since it was last finished. */
  postponements: number;
}>;

/** Returns null when another worker has the row, or when it was queued again after it was chosen. */
async function claimDisplayIdentityWork(
  db: PgQueryable,
  row: DisplayIdentityRecomputeWorkRow,
): Promise<DisplayIdentityWorkClaim | null> {
  const result = await db.query<{ claimed_at: string; last_error: string | null; postponements: number }>(
    `UPDATE catalog_item_display_identity_recompute_work
     SET status = 'running', attempts = attempts + 1, updated_at = now()
     WHERE catalog_item_id = $1 AND ${DUE_WORK_SQL} AND updated_at = $3::timestamptz
     RETURNING updated_at::text AS claimed_at, last_error, postponements`,
    [row.catalog_item_id, RUNNING_CLAIM_EXPIRY_MS, row.queued_at],
  );
  const claimed = result.rows[0];
  return claimed
    ? { claimedAt: claimed.claimed_at, lastError: claimed.last_error, postponements: claimed.postponements }
    : null;
}

/** Returns false when the claim is gone: the item was queued again, or another worker took it over. */
async function markDisplayIdentityWorkCompleted(db: PgQueryable, itemId: string, claimedAt: string): Promise<boolean> {
  const result = await db.query(
    `UPDATE catalog_item_display_identity_recompute_work
     SET status = 'completed', postponements = 0, updated_at = now(), completed_at = now(), last_completed_at = now()
     WHERE catalog_item_id = $1 AND status = 'running' AND updated_at = $2::timestamptz`,
    [itemId, claimedAt],
  );
  return (result.rowCount ?? 0) > 0;
}

// Work that is already waiting is left as it is: whoever claims it later sees
// everything this pass wrote. Finished work may have been purged, so an item can be
// without a row.
async function queueDisplayIdentityWorkAgain(db: PgQueryable, itemId: string): Promise<void> {
  const items = await db.query<{ work_status: string | null }>(
    `SELECT work.status AS work_status
     FROM catalog_items AS item
     LEFT JOIN catalog_item_display_identity_recompute_work AS work USING (catalog_item_id)
     WHERE item.catalog_item_id = $1`,
    [itemId],
  );
  if (items.rows[0] && items.rows[0].work_status !== "pending") {
    await enqueueCatalogItemDisplayIdentityRecomputeWork(db, [itemId], "repair");
  }
}

async function holdsDisplayIdentityClaim(db: PgQueryable, itemId: string, claimedAt: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM catalog_item_display_identity_recompute_work
     WHERE catalog_item_id = $1 AND status = 'running' AND updated_at = $2::timestamptz`,
    [itemId, claimedAt],
  );
  return result.rows.length > 0;
}

// Waiting for a newer change is not a failure, so the attempt is not counted and
// an earlier error stays as it was. Returns false when the claim is gone.
async function postponeDisplayIdentityWork(db: PgQueryable, itemId: string, claimedAt: string): Promise<boolean> {
  const result = await db.query(
    `UPDATE catalog_item_display_identity_recompute_work
     SET status = 'pending',
       attempts = GREATEST(attempts - 1, 0),
       postponements = postponements + 1,
       available_at = now() + interval '1 minute',
       updated_at = now()
     WHERE catalog_item_id = $1 AND status = 'running' AND updated_at = $2::timestamptz`,
    [itemId, claimedAt],
  );
  return (result.rowCount ?? 0) > 0;
}

// The retry delay doubles from one minute to a little over four hours. The claim
// has already counted this attempt. Returns false when the claim is gone.
async function markDisplayIdentityWorkFailed(
  db: PgQueryable,
  itemId: string,
  claimedAt: string,
  message: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE catalog_item_display_identity_recompute_work
     SET status = 'pending',
       last_error = $3,
       available_at = now() + interval '1 minute' * power(2, LEAST(attempts - 1, 8)),
       updated_at = now()
     WHERE catalog_item_id = $1 AND status = 'running' AND updated_at = $2::timestamptz`,
    [itemId, claimedAt, message],
  );
  return (result.rowCount ?? 0) > 0;
}
