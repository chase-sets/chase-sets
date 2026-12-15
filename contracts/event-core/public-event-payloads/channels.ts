import type { ShippingOption } from "../../product-measures";
import type { ExternalChannelSaleKeyV1Payload } from "./inventory";

export type ChannelOrderFulfillmentStatus = "active" | "cancelled" | "refunded";
export type ChannelOrderFulfillmentIdentity = Readonly<{
  accountId: string;
  connectionId: string;
  providerKey: string;
  externalOrderReference: string;
}>;
export type ChannelOrderFulfillmentAcceptedPayload = ChannelOrderFulfillmentIdentity &
  Readonly<{
    status: ChannelOrderFulfillmentStatus;
    orderedAt: string;
    acceptedAt: string;
    shippingOption: ShippingOption;
    shipTo: Readonly<{
      name: string;
      line1: string;
      line2?: string;
      city: string;
      state: string;
      postalCode: string;
      country: string;
      phone?: string;
    }>;
    lines: readonly Readonly<{
      saleKey: ExternalChannelSaleKeyV1Payload;
      inventoryItemId: string;
      storageLocationId: string;
      catalogItemId: string;
      productId: string;
      itemTitle: string;
      quantity: number;
      unitPriceAmount: string;
    }>[];
    productAmount: string;
    shippingAmount: string;
    currencyCode: string;
  }>;
export type ChannelOrderFulfillmentStatusChangedPayload = ChannelOrderFulfillmentIdentity &
  Readonly<{
    status: ChannelOrderFulfillmentStatus;
  }>;
export type ChannelMarketEvidenceEndpointStatus = "observed" | "unavailable" | "not-requested";
/**
 * Market prices one seller's paired extension read from TCGplayer for that seller's
 * own pricing. The seller's own listings were removed before the other sellers were
 * numbered, and no seller identity is carried. Consumers must keep these rows scoped
 * to accountId and never add them to shared estimates.
 */
export type ChannelSellerMarketEvidenceAdmittedPayload = Readonly<{
  requestId: string;
  accountId: string;
  connectionId: string;
  providerKey: "tcgplayer";
  currencyCode: string;
  issuedAt: string;
  capturedAt: string;
  products: readonly Readonly<{
    catalogItemId: string;
    providerProductId: number;
    sales: Readonly<{
      status: ChannelMarketEvidenceEndpointStatus;
      coverage: string;
      rows: readonly Readonly<{
        condition: string;
        variant: string;
        language: string;
        listingType: string;
        quantity: number;
        unitPriceAmount: string;
        shippingAmount: string;
        soldAt: string;
      }>[];
    }>;
    listings: Readonly<{
      status: ChannelMarketEvidenceEndpointStatus;
      coverage: string;
      rows: readonly Readonly<{
        sellerOrdinal: number;
        condition: string;
        printing: string;
        language: string;
        deliveredAmount: string;
      }>[];
    }>;
  }>[];
}>;
/**
 * The seller disconnected the connection that admitted market evidence. Consumers
 * delete every row they projected from that connection's evidence for the account.
 */
export type ChannelSellerMarketEvidenceWithdrawnPayload = Readonly<{
  accountId: string;
  connectionId: string;
  reason: "disconnected";
  withdrawnAt: string;
}>;
export type ChannelsEventPayloads = {
  "channels.order-fulfillment-observation.accepted": ChannelOrderFulfillmentAcceptedPayload;
  "channels.order-fulfillment-observation.status-changed": ChannelOrderFulfillmentStatusChangedPayload;
  "channels.seller-market-evidence.admitted": ChannelSellerMarketEvidenceAdmittedPayload;
  "channels.seller-market-evidence.withdrawn": ChannelSellerMarketEvidenceWithdrawnPayload;
};
