import {
  createCheckpointKey,
  createProjectionDependencyWaitError,
  hasProjectionAppliedEvent,
} from "@chase-sets/bounded-context-runtime";
import { extractIdFromStreamId } from "@chase-sets/event-core";
import { resolveProjectionDb, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { MarketplaceListingServices } from "../../api/runtime";

const SUPPLY_PROJECTION = "marketplace-inventory-supply-projection";

/** The projection this reaction reads stock from, at its current subscription version. */
export const marketplaceSupplyCheckpointKey = createCheckpointKey({
  projectionName: SUPPLY_PROJECTION,
  sourceContextName: "inventory",
  subscriptionVersion: 1,
});

export type ListingStockReactionDeps = Pick<
  MarketplaceListingServices,
  "raiseListingFollowingStock" | "raiseListingsFollowingStock" | "raiseListingsBesideListing"
>;

/**
 * Keeps the Listings that offer everything in stock offering all of it: when stock is added or freed, when one
 * goes on sale, and when another Listing for the item is withdrawn or offers fewer. A pause gives nothing back,
 * because that Listing can return. Each raise is decided from the stock and the Listings as they are then, so a
 * replay adds nothing and the reaction to its own raises settles. It is apart from the supply projection because
 * a raise locks current fee terms.
 */
export function buildListingStockReactionHandlers(
  db: PgQueryable,
  deps: ListingStockReactionDeps,
): ProjectorHandlerMap {
  const onStockAdded =
    (readItemId: (data: unknown, db: PgQueryable) => Promise<string | null>): ProjectorHandlerMap[string] =>
    async (event, context) => {
      // Marketplace's own projection, so its progress is in Marketplace's database, not in Inventory's.
      const projectionDb = resolveProjectionDb(context, db);
      const applied = await hasProjectionAppliedEvent(projectionDb, marketplaceSupplyCheckpointKey, {
        id: String(event.id),
        streamId: event.streamId,
        globalPosition: String(event.globalPosition),
      });
      if (!applied) {
        throw createProjectionDependencyWaitError(
          `${SUPPLY_PROJECTION} has not applied ${event.type} ${event.id} yet.`,
          String(event.id),
        );
      }
      const itemId = await readItemId(event.data, projectionDb);
      if (itemId) await deps.raiseListingsFollowingStock(itemId);
    };
  const onHoldEnded = onStockAdded(async (data, projectionDb: PgQueryable) => {
    const result = await projectionDb.query<{ item_id: string }>(
      "SELECT item_id FROM marketplace_supply_holds WHERE hold_id = $1",
      [(data as { holdId: string }).holdId],
    );
    return result.rows[0]?.item_id ?? null;
  });

  const onListingChanged: ProjectorHandlerMap[string] = async (event) => {
    await deps.raiseListingsBesideListing(extractIdFromStreamId(event.streamId, "marketplace.listing-"));
  };

  return {
    "inventory.item.adjusted": onStockAdded(async (data) => {
      const { itemId, quantityDelta } = data as { itemId: string; quantityDelta: number };
      return quantityDelta > 0 ? itemId : null;
    }),
    "inventory.hold.released": onHoldEnded,
    "inventory.hold.expired": onHoldEnded,
    "marketplace.listing.published": async (event) => {
      await deps.raiseListingFollowingStock(extractIdFromStreamId(event.streamId, "marketplace.listing-"));
    },
    "marketplace.listing.quantity-cap-updated": onListingChanged,
    "marketplace.listing.withdrawn": onListingChanged,
  };
}
