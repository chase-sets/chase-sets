import { createCheckpointKey, createProjectionDependencyWaitError } from "@chase-sets/bounded-context-runtime";
import { extractIdFromStreamId } from "@chase-sets/event-core";
import { resolveProjectionDb, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { recordRealtimeProjectionPatch } from "@chase-sets/platform-runtime/realtime";
import { createDiscoveryListingPhotosPatch } from "../realtime-support/patches";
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
 * How long a photo change waits for Marketplace before Discovery drops its invalidation. A wait
 * holds the whole Marketplace subscription, so a Listing stream Marketplace has blocked must not
 * hold price and availability changes behind it for long. A dropped invalidation costs a buyer one
 * stale view until the next read.
 */
export const LISTING_PHOTO_INVALIDATION_WAIT_MS = 120_000;

type PublicListingPhotosTarget = Readonly<{
  listing_id: string;
  catalog_catalog_item_id: string;
  item_visible: boolean;
}>;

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
 * Invalidation-only handlers for photo changes. Each one waits until Marketplace has applied the
 * same fact (for at most `LISTING_PHOTO_INVALIDATION_WAIT_MS` after it was recorded), so a buyer
 * who reads the Listing on the notification sees the new photos, then
 * records a patch on the Listing's `listing:` topic and, when the item page shows it, its `item:`
 * topic. Nothing is written to Discovery's rows.
 *
 * Replays emit nothing new: the patch is keyed by this projection, the fact's position and the
 * Listing, and expires with the fact's recorded time, as every market patch is. A rebuilt
 * projection's patch for an old fact is already expired and is never read, and a replay inside the
 * retention window rewrites the row a subscriber has already read past.
 */
export function buildDiscoveryListingPhotoInvalidationHandlers(db: PgQueryable): ProjectorHandlerMap {
  const invalidate: ProjectorHandlerMap[string] = async (event, context) => {
    const projectionDb = resolveProjectionDb(context, db);
    const listingId = extractIdFromStreamId(event.streamId, MARKETPLACE_LISTING_STREAM_PREFIX);
    const target = await loadPublicListingPhotosTarget(projectionDb, listingId);
    if (!target) return;

    const hasSourceProjectionApplied = context?.hasSourceProjectionApplied;
    if (!hasSourceProjectionApplied) {
      throw new Error(`${event.type} needs its subscription's source projection check to wait for Marketplace.`);
    }
    if (!(await hasSourceProjectionApplied(marketplaceListingPhotosCheckpointKey))) {
      if (Date.now() - Date.parse(event.timing.recordedAt) >= LISTING_PHOTO_INVALIDATION_WAIT_MS) return;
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
      projectionName: "discovery-market-projection",
      patchKey: `listing:${target.listing_id}`,
      topics,
      recordedAt: event.timing.recordedAt,
      patch: createDiscoveryListingPhotosPatch(topics, target),
    });
  };

  return Object.fromEntries(MARKETPLACE_LISTING_PHOTO_EVENT_TYPES.map((eventType) => [eventType, invalidate]));
}
