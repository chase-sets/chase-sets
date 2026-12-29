import { createProjectionDependencyWaitError } from "@chase-sets/bounded-context-runtime";
import {
  defineProjectorHandlers,
  resolveProjectionDb,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChaseSetsEventPayloads, OrderingOrderCreatedPayload } from "@chase-sets/event-core/public-event-payloads";
import type { MarketplaceListingServices } from "../../api/runtime";

type HandledPayloads = Pick<
  ChaseSetsEventPayloads,
  "ordering.order.created" | "inventory.reservation.confirmed" | "inventory.reservation.released"
>;
type AppliedEvent = Pick<TransportEvent, "id" | "type" | "timing">;
type OrderedListing = Readonly<{ reservationRequestId: string; listingId: string; units: number }>;

export type ListingQuantityReactionDeps = Pick<
  MarketplaceListingServices,
  "sellListingQuantity" | "returnListingQuantity" | "reconcileInventoryCapacity"
>;

/** What an Order takes from each Listing. An Order reserves each stock item once, whatever Listings it is sold from. */
function orderedListings({ lines, reservationRequests }: OrderingOrderCreatedPayload): readonly OrderedListing[] {
  const requestIds = new Map(
    reservationRequests.map((request) => [request.inventoryItemId, request.reservationRequestId] as const),
  );
  const ordered = new Map<string, OrderedListing>();
  for (const { listingId, inventoryItemId, quantity } of lines ?? []) {
    const reservationRequestId = inventoryItemId ? requestIds.get(inventoryItemId) : undefined;
    if (!listingId || !reservationRequestId) continue;
    const units = (ordered.get(listingId)?.units ?? 0) + quantity;
    ordered.set(listingId, { reservationRequestId, listingId, units });
  }
  return [...ordered.values()];
}

/**
 * Uses up the quantity a seller typed as Orders sell it. Units leave the quantity when Inventory reserves them and
 * return when it gives them back because the Order was cancelled. Each change waits for the supply projection to have
 * the same hold: a quantity lowered before its stock would let another Listing for the item offer units already sold.
 * Sales from before this reaction first ran are left alone, so those Listings keep the quantity they show. A Listing
 * takes each Order's units once and returns them once, however often an event is applied.
 */
export function buildListingQuantityReactionHandlers(
  db: PgQueryable,
  deps: ListingQuantityReactionDeps,
): ProjectorHandlerMap {
  const wait = (event: AppliedEvent, reason: string) =>
    createProjectionDependencyWaitError(`${event.type} ${event.id} waits: ${reason}`, String(event.id));

  async function countsSince(projectionDb: PgQueryable, event: AppliedEvent): Promise<boolean> {
    const result = await projectionDb.query<{ counts: boolean }>(
      "SELECT started_at <= $1::timestamptz AS counts FROM marketplace_listing_quantity_start",
      [event.timing.recordedAt],
    );
    return result.rows[0]?.counts === true;
  }

  async function holdState(projectionDb: PgQueryable, holdId: string) {
    const result = await projectionDb.query<{ item_id: string; status: string }>(
      "SELECT item_id, status FROM marketplace_supply_holds WHERE hold_id = $1",
      [holdId],
    );
    return result.rows[0] ?? null;
  }

  async function listingsOf(
    projectionDb: PgQueryable,
    event: AppliedEvent,
    { orderId, reservationRequestId }: Readonly<{ orderId: string; reservationRequestId: string }>,
  ): Promise<readonly OrderedListing[]> {
    const result = await projectionDb.query<{ listings: readonly OrderedListing[] }>(
      "SELECT listings FROM marketplace_order_listing_quantities WHERE order_id = $1",
      [orderId],
    );
    const order = result.rows[0];
    if (!order) throw wait(event, `Order ${orderId} is not recorded yet.`);
    return order.listings.filter((listing) => listing.reservationRequestId === reservationRequestId);
  }

  return defineProjectorHandlers<HandledPayloads>({
    "ordering.order.created": async (event, context) => {
      const order = event.data;
      await resolveProjectionDb(context, db).query(
        `INSERT INTO marketplace_order_listing_quantities (order_id, listings, created_at)
         VALUES ($1, $2::jsonb, $3) ON CONFLICT (order_id) DO NOTHING`,
        [order.orderId, JSON.stringify(orderedListings(order)), event.timing.recordedAt],
      );
    },
    "inventory.reservation.confirmed": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      if (!(await countsSince(projectionDb, event))) return;
      const reservation = event.data;
      const listings = await listingsOf(projectionDb, event, reservation);
      if (listings.length === 0) return;
      const hold = await holdState(projectionDb, reservation.holdId);
      if (!hold) throw wait(event, `hold ${reservation.holdId} is not projected yet.`);
      for (const { listingId, units } of listings)
        await deps.sellListingQuantity({ listingId, orderId: reservation.orderId, units });
      await deps.reconcileInventoryCapacity(hold.item_id);
    },
    "inventory.reservation.released": async (event, context) => {
      const { releaseReason, ...reservation } = event.data;
      // Any other release leaves the Order standing, or the stock gone.
      if (releaseReason !== "order-cancelled" && releaseReason !== "payment-deadline") return;
      const projectionDb = resolveProjectionDb(context, db);
      if (!(await countsSince(projectionDb, event))) return;
      const listings = await listingsOf(projectionDb, event, reservation);
      if (listings.length === 0) return;
      const hold = await holdState(projectionDb, reservation.holdId);
      if (!hold || hold.status === "active")
        throw wait(event, `the end of hold ${reservation.holdId} is not projected yet.`);
      for (const { listingId } of listings)
        await deps.returnListingQuantity({ listingId, orderId: reservation.orderId });
      await deps.reconcileInventoryCapacity(hold.item_id);
    },
  });
}
