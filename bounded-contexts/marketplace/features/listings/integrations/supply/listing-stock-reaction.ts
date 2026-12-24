import { createCheckpointKey, createProjectionDependencyWaitError } from "@chase-sets/bounded-context-runtime";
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
  "raiseListingFollowingStock" | "raiseListingsFollowingStock"
>;

/**
 * Keeps the Listings that offer everything in stock offering all of it: when stock is added or freed, and when
 * one goes on sale. Each raise is decided from the stock and the Listings as they are then, so a replay adds
 * nothing. It is apart from the supply projection because a raise locks current fee terms.
 */
export function buildListingStockReactionHandlers(
  db: PgQueryable,
  deps: ListingStockReactionDeps,
): ProjectorHandlerMap {
  const onStockAdded =
    (readItemId: (data: unknown, db: PgQueryable) => Promise<string | null>): ProjectorHandlerMap[string] =>
    async (event, context) => {
      const hasSourceProjectionApplied = context?.hasSourceProjectionApplied;
      if (!hasSourceProjectionApplied) {
        throw new Error(`${event.type} needs its subscription's source projection check to wait for supply.`);
      }
      if (!(await hasSourceProjectionApplied(marketplaceSupplyCheckpointKey))) {
        throw createProjectionDependencyWaitError(
          `${SUPPLY_PROJECTION} has not applied ${event.type} ${event.id} yet.`,
          String(event.id),
        );
      }
      const itemId = await readItemId(event.data, resolveProjectionDb(context, db));
      if (itemId) await deps.raiseListingsFollowingStock(itemId);
    };
  const onHoldEnded = onStockAdded(async (data, projectionDb) => {
    const result = await projectionDb.query<{ item_id: string }>(
      "SELECT item_id FROM marketplace_supply_holds WHERE hold_id = $1",
      [(data as { holdId: string }).holdId],
    );
    return result.rows[0]?.item_id ?? null;
  });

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
  };
}
