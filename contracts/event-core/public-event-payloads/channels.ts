import type { ShippingOption } from "../../product-measures";
import type { ExternalChannelSaleKeyV1Payload } from "./inventory";

export type ChannelOrderFulfillmentStatus = "active" | "cancelled" | "refunded";
export type ChannelOrderFulfillmentIdentity = Readonly<{
  accountId: string;
  connectionId: string;
  providerKey: string;
  externalOrderReference: string;
}>;
/**
 * One card or product of an accepted order. `inventoryItemId` is null when the sale took no stock
 * here: the seller settled it by hand, or the card is not linked to anything the seller stocks here.
 * A card that is not linked has no Catalog Item or Product either, only what its channel listing says.
 */
export type ChannelOrderFulfillmentLinePayload = Readonly<{
  saleKey: ExternalChannelSaleKeyV1Payload;
  storageLocationId: string;
  itemTitle: string;
  quantity: number;
  unitPriceAmount: string;
}> &
  (
    | Readonly<{ inventoryItemId: string | null; catalogItemId: string; productId: string; listing?: undefined }>
    | Readonly<{
        inventoryItemId: null;
        catalogItemId: null;
        productId: null;
        listing: Readonly<{
          /** The channel's own words, such as "Near Mint Foil". */
          condition: string | null;
          /** One card of ordinary size. False when its size is not known. */
          singleCard: boolean;
        }>;
      }>
  );
export type ChannelOrderFulfillmentAcceptedPayload = ChannelOrderFulfillmentIdentity &
  Readonly<{
    status: ChannelOrderFulfillmentStatus;
    orderedAt: string;
    acceptedAt: string;
    shippingOption: ShippingOption;
    /** Null when the channel keeps the address: it is read there each time a label or slip needs it. */
    shipTo: Readonly<{
      name: string;
      line1: string;
      line2?: string;
      city: string;
      state: string;
      postalCode: string;
      country: string;
      phone?: string;
    }> | null;
    /** `tracked`: never an untracked letter. `channel`: only the channel sells this order's label. */
    label?: "tracked" | "channel";
    lines: readonly ChannelOrderFulfillmentLinePayload[];
    productAmount: string;
    shippingAmount: string;
    currencyCode: string;
  }>;
/**
 * An acceptance whose payload would exceed the event store's limit. It completes the order: the
 * `partCount` part events directly before it in the stream, appended together with it, hold the
 * UTF-8 JSON of the whole `ChannelOrderFulfillmentAcceptedPayload` and hash to `orderSha256`.
 * It has no `lines`, so a consumer that does not know parts waits instead of reading half an order,
 * and it repeats the order's `status`, so that consumer never takes a known order for a cancelled one.
 *
 * Waiting is not confined to that order. Once one of these is stored, a worker from before the release
 * that reads parts stalls every seller's channel orders at it until that release is back. Nothing is
 * lost. Rolling back only the later release that writes parts is safe.
 */
export type ChannelOrderFulfillmentAcceptedInPartsPayload = ChannelOrderFulfillmentIdentity &
  Readonly<{ status: ChannelOrderFulfillmentStatus; partCount: number; orderSha256: string }>;
/** One slice of an accepted order's bytes. It says nothing by itself. */
export type ChannelOrderFulfillmentAcceptedPartPayload = ChannelOrderFulfillmentIdentity &
  Readonly<{
    partIndex: number;
    /** Base64, because a slice can end inside a character. */
    bytes: string;
  }>;
export type ChannelOrderFulfillmentStatusChangedPayload = ChannelOrderFulfillmentIdentity &
  Readonly<{
    status: ChannelOrderFulfillmentStatus;
  }>;
export type ChannelMarketEvidenceEndpointStatus = "observed" | "unavailable" | "not-requested";
/**
 * Market prices one seller's paired extension read from TCGplayer for that seller's
 * own pricing. The seller's own listings were removed before the other sellers were
 * numbered. The event is permanent, so it carries no account, connection, user or
 * TCGplayer seller identifier: `subject` is a random pseudonym Channels deletes on
 * disconnect and account closure. Consumers resolve it through Channels when they
 * project, keep the rows scoped to that account, and never add them to shared estimates.
 */
export type ChannelSellerMarketEvidenceAdmittedPayload = Readonly<{
  requestId: string;
  subject: string;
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
      /**
       * The only printing and language the asks were asked for, when it was one. The rows then say nothing
       * of any other, and `coverage` is that of this one. Without them the asks are of every one.
       */
      printing?: string;
      language?: string;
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
 * The seller disconnected the connection whose evidence carried `subject`. Consumers
 * delete every row they projected for that subject and ignore any of its evidence
 * recorded at or before this event.
 */
export type ChannelSellerMarketEvidenceWithdrawnPayload = Readonly<{
  subject: string;
  reason: "disconnected";
  withdrawnAt: string;
}>;
export type ChannelTrackingWriteBackReportedPayload = Readonly<{
  operationId: string;
  connectionId: string;
  sellerAccountId: string;
  packageId: string;
  recordId: string;
  externalOrderReference: string;
  labelReference: string;
  attemptKey: string;
  kind: "tracking" | "shipped-no-tracking";
  state: "applied" | "rejected" | "unknown";
  reason?: string;
  occurredAt: string;
}>;
export type ChannelsEventPayloads = {
  "channels.order-fulfillment-observation.accepted":
    | ChannelOrderFulfillmentAcceptedPayload
    | ChannelOrderFulfillmentAcceptedInPartsPayload;
  "channels.order-fulfillment-observation.accepted-part": ChannelOrderFulfillmentAcceptedPartPayload;
  "channels.order-fulfillment-observation.status-changed": ChannelOrderFulfillmentStatusChangedPayload;
  "channels.seller-market-evidence.admitted": ChannelSellerMarketEvidenceAdmittedPayload;
  "channels.seller-market-evidence.withdrawn": ChannelSellerMarketEvidenceWithdrawnPayload;
  "channels.tracking-writeback.reported": ChannelTrackingWriteBackReportedPayload;
};
