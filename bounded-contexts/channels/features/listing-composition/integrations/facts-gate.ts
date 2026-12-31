import {
  createCheckpointKey,
  createProjectionDependencyWaitError,
  requireProjectionAppliedEvent,
} from "@chase-sets/bounded-context-runtime";
import { extractIdFromStreamId } from "@chase-sets/event-core";
import { resolveProjectionDb, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import contextManifest from "../../../context.json" with { type: "json" };
import { CATALOG_ITEM_STREAM_PREFIX } from "../read-model/facts-projection";

/** The projection that writes what a listing is composed from, for each context the facts come from. */
const FACTS_PROJECTIONS = {
  marketplace: "channel-marketplace-publication-facts",
  catalog: "channel-catalog-publication-facts",
  inventory: "channel-inventory-publication-facts",
  channels: "channel-owned-publication-state",
} as const;

/** Where the reaction itself stands with Catalog's events. */
const REACTION_CATALOG_KEY = createCheckpointKey({
  projectionName: "channel-listing-desired-state-reaction",
  sourceContextName: "catalog",
  subscriptionVersion: 1,
});

const LISTING_STREAM_PREFIX = "marketplace.listing-";

/** How far the facts of the checkpoint $2 are written down, by its recovery marker too. */
const APPLIED_THROUGH = `COALESCE((SELECT LEAST(checkpoint.last_global_position,marker.last_global_position)
         FROM event_subscription_checkpoints AS checkpoint
         JOIN event_projection_recovery_markers AS marker
           ON marker.projection_kind='subscription' AND marker.projection_key=checkpoint.checkpoint_key
         WHERE checkpoint.checkpoint_key=$2),0)`;

/** What the reaction appends itself. It reads these from their own streams or from the event, not from the facts. */
const REACTION_OUTPUT = ["channels.channel-listing.", "channels.channel-listing-reconciliation."];

/**
 * The desired-state reaction composes listings from tables that four other groups write, each at its own
 * pace. Wrapped in this, it handles a change only after the group that writes that change down has applied it.
 *
 * That is enough for every listing to end up composed from all its facts. A composition reads the tables
 * as they are then, so of two changes the one written down last is handled after both, and that handling sees
 * both. The same holds for a reconciliation run: the change that asks for it is written down before the
 * run is enqueued, a change that arrives while it drains restarts it or asks for the next one, and a listing is
 * never composed from less than what the run was asked for. So the run itself needs no wait of its own, which
 * would hold every seller's events for as long as the facts take, once for each page.
 *
 * A Catalog Item no listing sells is the exception. Nothing is composed from its changes, and an import makes
 * thousands of them, so the reaction is done with one at once. A listing created meanwhile waits
 * for those changes instead, before it is composed for the first time.
 *
 * The groups that write the facts wait for nothing here, so the two cannot wait for each other.
 */
export function afterPublicationFacts(
  sourceContextName: keyof typeof FACTS_PROJECTIONS,
  handlers: ProjectorHandlerMap,
  db: PgQueryable,
): ProjectorHandlerMap {
  const { eventTypes, ...projection } = factsProjection(sourceContextName);
  const written = new Set<string>(eventTypes);
  return Object.fromEntries(
    Object.entries(handlers).map(([eventType, handler]) => {
      if (!written.has(eventType) || REACTION_OUTPUT.some((prefix) => eventType.startsWith(prefix)))
        return [eventType, handler];
      return [
        eventType,
        async (...args: Parameters<ProjectorHandlerMap[string]>) => {
          const [event, context] = args;
          const target = resolveProjectionDb(context, db);
          if (
            sourceContextName === "catalog" &&
            !(await isListed(target, extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX)))
          )
            return;
          await requireProjectionAppliedEvent(target, projection, event);
          if (eventType === "marketplace.listing.created") await requirePassedCatalogEvents(target, event);
          await handler(event, context);
        },
      ];
    }),
  );
}

function factsProjection(sourceContextName: keyof typeof FACTS_PROJECTIONS) {
  const projectionName = FACTS_PROJECTIONS[sourceContextName];
  const subscription = contextManifest.eventSubscriptions.find(
    (entry) => entry.sourceContextName === sourceContextName && entry.projectionName === projectionName,
  );
  if (!subscription?.eventTypes) throw new Error(`Channels declares no ${projectionName} subscription.`);
  const { subscriptionVersion, eventTypes } = subscription;
  return {
    projectionName,
    checkpointKey: createCheckpointKey({ projectionName, sourceContextName, subscriptionVersion }),
    eventTypes,
  };
}

/** Whether any seller has a listing of the Catalog Item, with or without a channel to send it to. */
async function isListed(db: PgQueryable, catalogItemId: string): Promise<boolean> {
  const listed = await db.query("SELECT 1 FROM channels_listing_publication_facts WHERE catalog_item_id=$1 LIMIT 1", [
    catalogItemId,
  ]);
  return listed.rows.length > 0;
}

/**
 * Waits for the changes of a new listing's Catalog Item that the reaction was done with while nobody sold it.
 * Later ones find the listing. This holds only because the reaction takes one event at a time, across its sources.
 */
async function requirePassedCatalogEvents(
  db: PgQueryable,
  created: Parameters<ProjectorHandlerMap[string]>[0],
): Promise<void> {
  const listing = await db.query<{ catalog_item_id: string }>(
    "SELECT catalog_item_id FROM channels_listing_publication_facts WHERE listing_id=$1",
    [extractIdFromStreamId(created.streamId, LISTING_STREAM_PREFIX)],
  );
  const catalogItemId = listing.rows[0]?.catalog_item_id;
  if (catalogItemId === undefined) return;
  const projection = factsProjection("catalog");
  const streamId = `${CATALOG_ITEM_STREAM_PREFIX}${catalogItemId}`;
  const passed = await db.query<{
    event_id: string;
    event_type: string;
    global_position: string;
    stream_version: string;
  }>(
    `SELECT event_id,event_type,global_position::text,stream_version::text FROM event_subscription_applications
     WHERE projection_key=$1 AND stream_id=$3 AND global_position>LEAST(
       ${APPLIED_THROUGH},
       (SELECT first_blocked_global_position-1 FROM event_projection_blocked_streams
        WHERE projection_key=$2 AND stream_id=$3 AND state IN ('blocked','retrying')))
     ORDER BY global_position DESC LIMIT 1`,
    [REACTION_CATALOG_KEY, projection.checkpointKey, streamId],
  );
  const [last] = passed.rows;
  if (!last) {
    // The ledger keeps only its newest part. Where the facts are further behind, an item without any may have had one.
    const trimmed = await db.query(
      `SELECT 1 WHERE ${APPLIED_THROUGH}<
         (SELECT min(global_position) FROM event_subscription_applications WHERE projection_key=$1)`,
      [REACTION_CATALOG_KEY, projection.checkpointKey],
    );
    if (trimmed.rows.length === 0 || (await isWrittenDown(db, catalogItemId, "0"))) return;
    throw createProjectionDependencyWaitError(
      `${projection.projectionName} is too far behind to tell whether ${streamId} is written down.`,
      String(created.id),
    );
  }
  if (await isWrittenDown(db, catalogItemId, last.stream_version)) return;
  await requireProjectionAppliedEvent(db, projection, {
    id: last.event_id,
    type: last.event_type,
    streamId,
    globalPosition: last.global_position,
  });
}

/** While the facts are written again from the start, those of most items are still there. */
async function isWrittenDown(db: PgQueryable, catalogItemId: string, streamVersion: string): Promise<boolean> {
  const written = await db.query(
    `SELECT 1 FROM (
       SELECT catalog_item_stream_version AS version FROM channels_catalog_item_category_facts WHERE catalog_item_id=$1
       UNION ALL
       SELECT reference_stream_version FROM channels_external_product_reference_facts WHERE catalog_item_id=$1
       UNION ALL
       SELECT reference_stream_version FROM channels_external_catalog_item_reference_facts WHERE catalog_item_id=$1
     ) AS fact WHERE version>=$2::bigint LIMIT 1`,
    [catalogItemId, streamVersion],
  );
  return written.rows.length > 0;
}
