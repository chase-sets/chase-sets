import {
  createCheckpointKey,
  createProjectionDependencyWaitError,
  hasProjectionAppliedEvent,
} from "@chase-sets/bounded-context-runtime";
import {
  defineProjectorHandlers,
  resolveProjectionDb,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import { createPostgresProjectionStore, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { MarketplaceListingServices } from "../../api/runtime";
import { marketplaceSupplyCheckpointKey } from "./listing-stock-reaction";

type HandledPayloads = Pick<
  ChaseSetsEventPayloads,
  "inventory.item.adjusted" | "inventory.external-channel-sale.cancelled"
>;

export const channelSaleQuantityReaction = {
  projectionName: "marketplace-channel-sale-quantity-reaction",
  sourceContextName: "inventory",
  subscriptionVersion: 2,
} as const;
const checkpointKey = createCheckpointKey(channelSaleQuantityReaction);

/**
 * Uses up the quantity a seller typed as TCGplayer and eBay sell it, and gives it back when they cancel the sale. The
 * units leave it once the supply projection has them out of stock, like an Order's: a quantity lowered before its stock
 * would let another Listing for the item offer units already sold.
 * Stock doesn't come back with a cancellation, so units that aren't in stock wait like any other shortage. A seller who
 * has set the quantity since the sale has counted them already.
 * It reads stock changes under its own name instead of joining `marketplace-listing-quantity-reaction`: a server that
 * doesn't know channel sales would move that one's checkpoint past them, and reading that one again from the start
 * would count Orders against a quantity typed after them. Version 2 began with cancellations, for the same reason. A
 * Listing takes each sale once and gives it back once, however often either is applied.
 */
export function buildChannelSaleQuantityReactionHandlers(
  db: PgQueryable,
  deps: Pick<
    MarketplaceListingServices,
    "sellListingQuantity" | "returnListingQuantity" | "reconcileInventoryCapacity"
  >,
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
    "inventory.external-channel-sale.cancelled": async (event, context) => {
      const { saleId, listingId, inventoryItemId, stockChange } = event.data;
      const projectionDb = resolveProjectionDb(context, db);
      const streamId = `inventory.item-${inventoryItemId}`;
      // Inventory wrote the stock change first, so the Listing has the sale unless the item's stream is blocked here. An
      // ordinary error blocks this cancellation alone until an operator retries both; a wait would hold every seller's.
      const blocked = await createPostgresProjectionStore({ db: projectionDb }).loadBlockedStream!(
        checkpointKey,
        streamId,
      );
      if (blocked && BigInt(blocked.firstBlockedGlobalPosition) <= BigInt(stockChange.globalPosition))
        throw new Error(`${event.type} ${event.id} needs the sale it cancels, and ${streamId} is blocked.`);
      const applied = await hasProjectionAppliedEvent(projectionDb, marketplaceSupplyCheckpointKey, {
        id: stockChange.eventId,
        streamId,
        globalPosition: stockChange.globalPosition,
      });
      if (!applied)
        throw createProjectionDependencyWaitError(
          `${event.type} ${event.id} waits: the stock of ${inventoryItemId} is not projected yet.`,
          stockChange.eventId,
        );
      await deps.returnListingQuantity({ listingId, orderId: saleId, unlessSetSince: true });
      await deps.reconcileInventoryCapacity(inventoryItemId);
    },
  });
}
