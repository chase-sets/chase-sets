import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";

/**
 * Asks Ordering for a place among the seller's open orders, and for the units the Offer takes from its Listing, before
 * the Offer is accepted. An accepted Offer is a binding sale and always gets its Order, so the order limit and the
 * Listing's quantity have to refuse here, before anything commits.
 */
export type OfferOrderAdmissionPort = Readonly<{
  admit: (
    input: Readonly<{
      attemptId: string;
      sellerAccountId: string;
      offers: readonly Readonly<{
        offerId: string;
        sourceId: string;
        /** A begun batch is not refused for 30 days after its places expire, so every Offer it accepted gets its Order. */
        sourceType: "offer" | "batch";
        buyerAccountId: string;
        listingId: string;
        /** Units the Offer takes from the Listing. */
        quantity: number;
        shippingDestinationSnapshot: AddressSnapshot;
      }>[];
    }>,
  ) => Promise<
    | Readonly<{ status: "admitted" }>
    | Readonly<{
        status: "refused";
        code: "seller_order_capacity_reached";
        limit: number;
        openOrders: number;
        needed: number;
        fits: number;
      }>
    /** Other sales just took units that the Listing still shows as available. */
    | Readonly<{
        status: "refused";
        code: "listing_quantity_reached";
        listingId: string;
        needed: number;
        left: number;
      }>
  >;
  /** Gives back the attempt's place. Call it only when the acceptance is known not to have committed. */
  cancel: (input: Readonly<{ attemptId: string }>) => Promise<void>;
}>;

export type OfferOrderAdmissionCapability =
  | Readonly<{ kind: "available"; port: OfferOrderAdmissionPort }>
  | Readonly<{ kind: "not-mounted" }>;
