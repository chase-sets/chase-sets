import { createHash } from "node:crypto";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import {
  countOpenClaims,
  countReservedOfferOrders,
  loadSellerOrderCapacityCap,
  seedAndLockCapacityRow,
} from "./order-capacity";
import {
  findListingQuantityShortage,
  releaseOfferListingQuantities,
  storeListingQuantityClaims,
  type ListingQuantityShortage,
} from "./listing-quantity-claims";
import { orderAddressKey } from "./order-grouping";

/** Long enough for an acceptance to commit and its Order to be created; a crash frees the place by itself. */
export const OFFER_ORDER_ADMISSION_MINUTES = 15;

export type OfferOrderAdmissionInput = Readonly<{
  /** New for every call to accept. Cancelling it never touches another attempt. */
  attemptId: string;
  sellerAccountId: string;
  offers: readonly Readonly<{
    offerId: string;
    /** What the Order will name as its source: the acceptance batch, or the Offer without one. */
    sourceId: string;
    /** A batch that has a place here has begun, and always completes: see `admit`. */
    sourceType: "offer" | "batch";
    buyerAccountId: string;
    listingId: string;
    /** Units the Offer takes from the Listing. */
    quantity: number;
    shippingDestinationSnapshot: AddressSnapshot;
  }>[];
}>;

export type OfferOrderAdmission =
  | Readonly<{ status: "admitted" }>
  | Readonly<{
      status: "refused";
      code: "seller_order_capacity_reached";
      limit: number;
      /** Open Orders plus the places other acceptances hold. */
      openOrders: number;
      /** Orders these Offers would add. */
      needed: number;
      fits: number;
    }>
  /** The Listing offers fewer units than these Offers take, beside what other Orders and Offers just took. */
  | Readonly<{ status: "refused"; code: "listing_quantity_reached" } & ListingQuantityShortage>;

export type OfferOrderAdmissionService = Readonly<{
  admit: (input: OfferOrderAdmissionInput) => Promise<OfferOrderAdmission>;
  cancel: (input: Readonly<{ attemptId: string }>) => Promise<void>;
}>;

type FutureOrder = Readonly<{ sourceId: string; sourceType: "offer" | "batch"; orderKey: string }>;

/**
 * Reserves a seller's open Order places before their Offers are accepted. A source's Offers share an Order when
 * the buyer, the destination and the ship-from address are the same, as `createOrdersFromAcceptedOfferBatch`
 * merges them, so several attempts for one Order take one place. Creating the Order uses the reservation
 * (`claimSellerOrderCapacity`). A seller without a limit takes no lock and leaves no row for them.
 *
 * It also claims the units each Offer takes from its Listing, for every seller, and refuses when they are gone. Only the
 * Listing the Offer is accepted on counts, which already has to offer enough for the acceptance to be allowed.
 *
 * A batch is accepted one Offer per call, and Ordering creates its Orders only when all of them are accepted. Once
 * one member has asked for its place, the others are not refused, also when that place has expired. The seller can
 * then pass the limit, and a Listing its quantity, by at most the batch's other members; a refusal part-way would
 * leave sold Offers without Orders.
 * This lasts until the retention sweep removes the batch's rows, 30 days after they expire: a member accepted later
 * counts as a new batch and can be refused.
 */
export function createOfferOrderAdmission(db: PgTransactionalPool): OfferOrderAdmissionService {
  return {
    admit: async (input) => {
      const capped = (await loadSellerOrderCapacityCap(db, input.sellerAccountId)) !== null;
      const claims = input.offers.map((offer) => ({
        claimId: offer.offerId,
        sourceId: offer.sourceId,
        sellerAccountId: input.sellerAccountId,
        listingId: offer.listingId,
        units: offer.quantity,
      }));
      const orders = capped ? await futureOrders(db, input.offers) : [];
      const sourceIds = orders.map((order) => order.sourceId);
      const orderKeys = orders.map((order) => order.orderKey);
      return withPgTransaction<OfferOrderAdmission>(db, async (client) => {
        const shortage = await findListingQuantityShortage(client, claims);
        if (shortage && !(await haveAllBegun(client, input))) {
          return { status: "refused", code: "listing_quantity_reached", ...shortage };
        }
        const limit = capped ? await seedAndLockCapacityRow(client, input.sellerAccountId) : null;
        if (limit === null) {
          await storeListingQuantityClaims(client, input.attemptId, claims);
          return { status: "admitted" };
        }

        // A used row is an Order that already counts as open: an attempt arriving after it needs no place.
        const places = await client.query<{ source_id: string; order_key: string; counted: boolean }>(
          `SELECT DISTINCT source_id, order_key, (status = 'used' OR expires_at > now()) AS counted
           FROM ordering_offer_order_admissions
           WHERE seller_account_id = $1
             AND source_id = ANY($2::text[])`,
          [input.sellerAccountId, sourceIds],
        );
        const missing = orders.filter(
          (order) =>
            !places.rows.some(
              (row) => row.counted && row.source_id === order.sourceId && row.order_key === order.orderKey,
            ),
        );
        const refusable = missing.some(
          (order) => order.sourceType === "offer" || !places.rows.some((row) => row.source_id === order.sourceId),
        );
        const needed = missing.length;
        const openOrders =
          (await countOpenClaims(client, input.sellerAccountId)) +
          (await countReservedOfferOrders(client, input.sellerAccountId));
        if (refusable && openOrders + needed > limit) {
          return {
            status: "refused",
            code: "seller_order_capacity_reached",
            limit,
            openOrders,
            needed,
            fits: Math.max(0, limit - openOrders),
          };
        }

        await storeListingQuantityClaims(client, input.attemptId, claims);
        await client.query(
          `INSERT INTO ordering_offer_order_admissions
             (attempt_id, source_id, order_key, seller_account_id, status, expires_at)
           SELECT $1, future.source_id, future.order_key, $2, 'reserved', now() + make_interval(mins => $5)
           FROM unnest($3::text[], $4::text[]) AS future(source_id, order_key)
           WHERE NOT EXISTS (
             SELECT 1
             FROM ordering_offer_order_admissions AS used
             WHERE used.seller_account_id = $2
               AND used.source_id = future.source_id
               AND used.order_key = future.order_key
               AND used.status = 'used'
           )
           ON CONFLICT (attempt_id, source_id, order_key) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
          [input.attemptId, input.sellerAccountId, sourceIds, orderKeys, OFFER_ORDER_ADMISSION_MINUTES],
        );
        return { status: "admitted" };
      });
    },
    cancel: async ({ attemptId }) => {
      await withPgTransaction(db, async (client) => {
        await releaseOfferListingQuantities(client, attemptId);
        await client.query(
          "DELETE FROM ordering_offer_order_admissions WHERE attempt_id = $1 AND status = 'reserved'",
          [attemptId],
        );
      });
    },
  };
}

/** Whether every Offer belongs to a batch that already claimed units, also when those claims have expired. */
async function haveAllBegun(client: PgQueryable, input: OfferOrderAdmissionInput): Promise<boolean> {
  if (input.offers.some((offer) => offer.sourceType === "offer")) return false;
  const batchIds = [...new Set(input.offers.map((offer) => offer.sourceId))];
  const begun = await client.query(
    `SELECT DISTINCT source_id
     FROM ordering_listing_quantity_claims
     WHERE seller_account_id = $1
       AND source_id = ANY($2::text[])`,
    [input.sellerAccountId, batchIds],
  );
  return begun.rows.length === batchIds.length;
}

async function futureOrders(
  db: PgQueryable,
  offers: OfferOrderAdmissionInput["offers"],
): Promise<readonly FutureOrder[]> {
  const listings = await db.query<{ listing_id: string; ship_from_address: unknown }>(
    `SELECT listing_id, ship_from_address
     FROM ordering_market_listing_inputs
     WHERE listing_id = ANY($1::text[])`,
    [offers.map((offer) => offer.listingId)],
  );
  const shipFrom = new Map(listings.rows.map((row) => [row.listing_id, shipFromKey(row.ship_from_address)]));
  const orders = new Map<string, FutureOrder>();
  for (const offer of offers) {
    // Hashed, so the table holds no address. A Listing without a usable address counts as an Order of its own.
    const orderKey = createHash("sha256")
      .update(
        JSON.stringify([
          offer.buyerAccountId,
          orderAddressKey(offer.shippingDestinationSnapshot, "Shipping destination"),
          shipFrom.get(offer.listingId) ?? offer.listingId,
        ]),
      )
      .digest("hex");
    orders.set(JSON.stringify([offer.sourceId, orderKey]), {
      sourceId: offer.sourceId,
      sourceType: offer.sourceType,
      orderKey,
    });
  }
  return [...orders.values()];
}

/** Null for an address no Order can be created with, such as the column's default. */
function shipFromKey(address: unknown): string | null {
  try {
    return orderAddressKey(address as AddressSnapshot, "Shipping origin");
  } catch {
    return null;
  }
}
