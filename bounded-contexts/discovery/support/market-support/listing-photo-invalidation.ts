import { createCheckpointKey, createProjectionDependencyWaitError } from "@chase-sets/bounded-context-runtime";
import { extractIdFromStreamId } from "@chase-sets/event-core";
import { resolveProjectionDb, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { recordRealtimeProjectionPatch, type RealtimeProjectionPatch } from "@chase-sets/platform-runtime/realtime";
import { discoveryRealtimeTopics } from "../realtime-support/topics";
import { buyerVisibleListingPredicateSql, buyerVisibleListingQuantitySql } from "./listing-visibility";

/**
 * Marketplace facts that change only a Listing's photos. They do not advance the Listing's
 * commercial stream version, so Discovery stores nothing for them; it only tells buyers' listing
 * and item views to read the Listing again.
 */
export const MARKETPLACE_LISTING_PHOTO_EVENT_TYPES = [
  "marketplace.listing.photos-added",
  "marketplace.listing.photo-classified",
  "marketplace.listing.photo-replaced",
  "marketplace.listing.photo-removed",
  "marketplace.listing.photos-reordered",
] as const;

/**
 * Its own side-effect-only projection, apart from `discovery-market-projection`: waiting for
 * Marketplace to apply a photo change holds only this subscription, never the market projection's
 * price, withdrawal and availability changes.
 */
export const DISCOVERY_LISTING_PHOTO_PROJECTION = "discovery-listing-photo-projection";

const MARKETPLACE_LISTING_STREAM_PREFIX = "marketplace.listing-";
const MARKETPLACE_LISTING_PROJECTION = "marketplace-listing-projection";

/**
 * The Marketplace projection that serves a Listing's photos and applies these facts itself, at
 * its current subscription version. A bounded context may not read another's manifest, so the
 * unit tests hold this to Marketplace's declaration.
 */
export const marketplaceListingPhotosCheckpointKey = createCheckpointKey({
  projectionName: MARKETPLACE_LISTING_PROJECTION,
  sourceContextName: "marketplace",
  subscriptionVersion: 2,
});

/**
 * How long after a photo change was recorded a buyer still benefits from being told about it.
 * Past this window the handler drops the fact before it reads, waits or writes anything: by then
 * the buyer's next read already shows the photos, so a notification adds nothing.
 *
 * Five minutes is far above the delivery it has to cover. Marketplace usually applies a photo fact
 * within a second or two, the API's read-after-write freshness wait gives up after 2.5 seconds,
 * and a subscription waiting on Marketplace retries on its next worker pass, at most 30 seconds
 * apart when polling and 60 seconds when backed off after a wake, so the window allows several
 * retries. It is also the cap on waiting for Marketplace. A replay, a rebuild, a recovery, a
 * blocked-stream retry or this subscription's first pass over history therefore records nothing
 * for an old fact, and never moves the realtime outbox's pruning cursor past live readers.
 */
export const LISTING_PHOTO_NOTIFICATION_WINDOW_MS = 5 * 60_000;

type PublicListingPhotosTarget = Readonly<{
  listing_id: string;
  catalog_catalog_item_id: string;
  item_visible: boolean;
}>;

function isWithinNotificationWindow(recordedAt: string): boolean {
  // An unreadable recorded time is treated as old: `NaN < window` is false.
  return Date.now() - Date.parse(recordedAt) < LISTING_PHOTO_NOTIFICATION_WINDOW_MS;
}

/**
 * A Listing a buyer can open now: the direct listing page's gate (active, active seller account,
 * shipping measures, quantity), as `getDiscoveryPublicListingBySlug` serves it. `item_visible`
 * is the item and search feeds' stricter rule, which also needs an available seller.
 */
async function loadPublicListingPhotosTarget(
  db: PgQueryable,
  listingId: string,
): Promise<PublicListingPhotosTarget | null> {
  const result = await db.query<PublicListingPhotosTarget>(
    `SELECT
       listing.listing_id,
       listing.catalog_catalog_item_id,
       (${buyerVisibleListingPredicateSql("listing", "account")}) AS item_visible
     FROM discovery_market_listings AS listing
     INNER JOIN discovery_market_accounts AS account
       ON account.account_id = listing.account_id
     WHERE listing.listing_id = $1
       AND listing.status = 'active'
       AND account.status = 'active'
       AND listing.product_measure_snapshot IS NOT NULL
       AND ${buyerVisibleListingQuantitySql("listing")} > 0`,
    [listingId],
  );
  return result.rows[0] ?? null;
}

/**
 * A photo-only change to a public Listing: the buyer's listing and item views read the Listing
 * again. It names the Listing and its catalog item, both already public topic ids, and nothing else.
 */
function createDiscoveryListingPhotosPatch(
  topics: readonly string[],
  listing: Readonly<{ listing_id: string; catalog_catalog_item_id: string }>,
): RealtimeProjectionPatch {
  return {
    kind: "projection.patch",
    context: "discovery",
    projection: DISCOVERY_LISTING_PHOTO_PROJECTION,
    topics,
    changes: [
      {
        op: "summary",
        entity: "discovery.listingPhotos",
        id: listing.listing_id,
        value: { listing_id: listing.listing_id, catalog_catalog_item_id: listing.catalog_catalog_item_id },
      },
    ],
  };
}

/**
 * Invalidation-only handlers for photo changes. A fact older than
 * `LISTING_PHOTO_NOTIFICATION_WINDOW_MS` is dropped first. Otherwise, for a Listing buyers can
 * open, the handler waits until Marketplace has applied the same fact, so a buyer who reads the
 * Listing on the notification sees the new photos, then records a patch on the Listing's
 * `listing:` topic and, when the item page shows it, its `item:` topic. Nothing is written to
 * Discovery's rows.
 *
 * The patch key `listing-photos:<listing>` is this projection's own; a replay inside the window
 * rewrites the same outbox row rather than adding one.
 */
export function buildDiscoveryListingPhotoProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  const invalidate: ProjectorHandlerMap[string] = async (event, context) => {
    if (!isWithinNotificationWindow(event.timing.recordedAt)) return;

    const projectionDb = resolveProjectionDb(context, db);
    const listingId = extractIdFromStreamId(event.streamId, MARKETPLACE_LISTING_STREAM_PREFIX);
    const target = await loadPublicListingPhotosTarget(projectionDb, listingId);
    if (!target) return;

    const hasSourceProjectionApplied = context?.hasSourceProjectionApplied;
    if (!hasSourceProjectionApplied) {
      throw new Error(`${event.type} needs its subscription's source projection check to wait for Marketplace.`);
    }
    if (!(await hasSourceProjectionApplied(marketplaceListingPhotosCheckpointKey))) {
      throw createProjectionDependencyWaitError(
        `${MARKETPLACE_LISTING_PROJECTION} has not applied ${event.type} ${event.id} yet.`,
        String(event.id),
      );
    }

    const topics = [
      discoveryRealtimeTopics.listing(target.listing_id),
      ...(target.item_visible ? [discoveryRealtimeTopics.item(target.catalog_catalog_item_id)] : []),
    ];
    await recordRealtimeProjectionPatch(projectionDb, {
      sourceGlobalPosition: event.globalPosition,
      projectionName: DISCOVERY_LISTING_PHOTO_PROJECTION,
      patchKey: `listing-photos:${target.listing_id}`,
      topics,
      recordedAt: event.timing.recordedAt,
      patch: createDiscoveryListingPhotosPatch(topics, target),
    });
  };

  return Object.fromEntries(MARKETPLACE_LISTING_PHOTO_EVENT_TYPES.map((eventType) => [eventType, invalidate]));
}
