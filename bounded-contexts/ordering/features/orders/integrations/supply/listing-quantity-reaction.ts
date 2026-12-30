import {
  defineProjectorHandlers,
  resolveProjectionDb,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";

type HandledPayloads = Pick<
  ChaseSetsEventPayloads,
  | "marketplace.listing.created"
  | "marketplace.listing.quantity-cap-updated"
  | "marketplace.listing.paused"
  | "ordering.order.cancelled"
>;
type ListingEvent = Pick<TransportEvent, "streamId" | "streamVersion" | "timing">;

/**
 * Keeps the units each Listing offers, and gives back an Order's claim on them in the same transaction that stores the
 * quantity Marketplace counted that Order in. Doing both together leaves no moment at which the units look free.
 */
export function buildOrderingListingQuantityReactionHandlers(db: PgQueryable): ProjectorHandlerMap {
  async function applyQuantity(
    projectionDb: PgQueryable,
    event: ListingEvent,
    {
      quantity,
      followsStock,
      soldOrderId,
    }: Readonly<{
      quantity: number | null;
      followsStock?: boolean | undefined;
      soldOrderId: string | null;
    }>,
  ): Promise<void> {
    const listingId = event.streamId.replace("marketplace.listing-", "");
    if (quantity !== null) {
      await projectionDb.query(
        `INSERT INTO ordering_listing_quantities AS listing (listing_id, quantity, follows_stock, stream_version)
         VALUES ($1, $2, COALESCE($3::boolean, false), $4)
         ON CONFLICT (listing_id) DO UPDATE
         SET quantity = EXCLUDED.quantity,
             follows_stock = COALESCE($3::boolean, listing.follows_stock),
             stream_version = EXCLUDED.stream_version
         WHERE listing.stream_version < EXCLUDED.stream_version`,
        [listingId, quantity, followsStock ?? null, event.streamVersion],
      );
    }
    if (soldOrderId) {
      await projectionDb.query("DELETE FROM ordering_listing_quantity_claims WHERE claim_id = $1 AND listing_id = $2", [
        soldOrderId,
        listingId,
      ]);
    }
    await projectionDb.query(
      `UPDATE ordering_listing_quantity_start
       SET ready_at = now()
       WHERE ready_at IS NULL
         AND started_at < $1::timestamptz`,
      [event.timing.recordedAt],
    );
  }

  return defineProjectorHandlers<HandledPayloads>({
    "marketplace.listing.created": async (event, context) => {
      const { quantityCap, followsStock } = event.data;
      await applyQuantity(resolveProjectionDb(context, db), event, {
        quantity: quantityCap,
        followsStock: followsStock ?? false,
        soldOrderId: null,
      });
    },
    "marketplace.listing.quantity-cap-updated": async (event, context) => {
      const { quantityCap, followsStock, quantityUse } = event.data;
      await applyQuantity(resolveProjectionDb(context, db), event, {
        quantity: quantityCap,
        followsStock,
        soldOrderId: quantityUse?.change === "sold" ? quantityUse.orderId : null,
      });
    },
    "marketplace.listing.paused": async (event, context) => {
      const { reason, quantityUse } = event.data;
      await applyQuantity(resolveProjectionDb(context, db), event, {
        // A sold-out Listing keeps its last cap, but offers nothing.
        quantity: reason === "quantity-sold" ? 0 : null,
        soldOrderId: quantityUse?.change === "sold" ? quantityUse.orderId : null,
      });
    },
    "ordering.order.cancelled": async (event, context) => {
      await resolveProjectionDb(context, db).query("DELETE FROM ordering_listing_quantity_claims WHERE claim_id = $1", [
        event.data.orderId,
      ]);
    },
  });
}
