import { createProjectionDependencyWaitError, hasProjectionAppliedEvent } from "@chase-sets/bounded-context-runtime";
import {
  defineProjectorHandlers,
  resolveProjectionDb,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { MarketplaceListingServices } from "../../api/runtime";
import { marketplaceSupplyCheckpointKey } from "./listing-stock-reaction";

type HandledPayloads = Pick<ChaseSetsEventPayloads, "inventory.item.adjusted">;

/**
 * Uses up the quantity a seller typed as TCGplayer and eBay sell it. The units leave it once the supply projection has
 * them out of stock, like an Order's: a quantity lowered before its stock would let another Listing for the item offer
 * units already sold. The seller puts a cancelled sale's units back by hand.
 * It reads stock changes under its own name instead of joining `marketplace-listing-quantity-reaction`: a server that
 * doesn't know channel sales would move that one's checkpoint past them, and reading that one again from the start
 * would count Orders against a quantity typed after them. A Listing takes each sale once, however often it is applied.
 */
export function buildChannelSaleQuantityReactionHandlers(
  db: PgQueryable,
  deps: Pick<MarketplaceListingServices, "sellListingQuantity" | "reconcileInventoryCapacity">,
): ProjectorHandlerMap {
  return defineProjectorHandlers<HandledPayloads>({
    "inventory.item.adjusted": async (event, context) => {
      const { itemId, quantityDelta, channelSale } = event.data;
      // Only units that left stock count. A sale recorded before Inventory named its Listing is left alone.
      if (!channelSale || quantityDelta >= 0) return;
      const applied = await hasProjectionAppliedEvent(
        resolveProjectionDb(context, db),
        marketplaceSupplyCheckpointKey,
        { id: String(event.id), streamId: event.streamId, globalPosition: String(event.globalPosition) },
      );
      if (!applied)
        throw createProjectionDependencyWaitError(
          `${event.type} ${event.id} waits: the stock of ${itemId} is not projected yet.`,
          String(event.id),
        );
      await deps.sellListingQuantity({
        listingId: channelSale.listingId,
        orderId: channelSale.saleId,
        units: -quantityDelta,
        soldAt: channelSale.soldAt ?? event.timing.recordedAt,
      });
      await deps.reconcileInventoryCapacity(itemId);
    },
  });
}
