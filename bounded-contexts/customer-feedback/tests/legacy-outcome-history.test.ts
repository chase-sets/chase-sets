import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type {
  PaymentCapturedPayload,
  PayoutCompletedPayload,
  SupportRequestResolvedPayload,
  MarketplaceListingPublishedPayload,
  MarketplaceOfferAcceptedPayload,
  MarketplaceReviewSubmittedPayload,
  InventoryItemCreatedPayload,
  InventoryItemAdjustedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { StoredEvent } from "@chase-sets/event-core/storage";
import {
  evolveFulfillmentShipment,
  initialFulfillmentShipmentState,
  type FulfillmentShipmentEvent,
} from "../../fulfillment/features/shipments/domain/domain";
import { evolvePayment, initialPaymentState, type PaymentEvent } from "../../payments/features/payments/domain/domain";
import { evolvePayout, initialPayoutState, type PayoutEvent } from "../../settlement/features/payouts/domain/domain";
import {
  evolveSupportRequest,
  initialSupportRequestState,
  type SupportRequestEvent,
} from "../../platform-operations/features/support-requests/domain/domain";
import { buildFulfillmentShipmentProjectionHandlers } from "../../fulfillment/features/shipments/read-model/projection";
import { buildPaymentProjectionHandlers } from "../../payments/features/payments/read-model/projection";
import { buildPayoutProjectionHandlers } from "../../settlement/features/payouts/read-model/projection";
import { buildSupportRequestProjectionHandlers } from "../../platform-operations/features/support-requests/read-model/projection";
import {
  listingFact,
  offerFact,
  reviewFact,
  inventoryCreatedFact,
  inventoryAdjustedFact,
} from "./wave-three-outcome-fact-test-support";
import {
  evolveMarketplaceListing,
  initialMarketplaceListingState,
  type MarketplaceListingEvent,
} from "../../marketplace/features/listings/domain/domain";
import {
  evolveMarketplaceOffer,
  initialMarketplaceOfferState,
  type MarketplaceOfferEvent,
} from "../../marketplace/features/offers/domain/domain";
import { evolveReview, initialReviewState, type ReviewEvent } from "../../marketplace/features/reviews/domain/domain";
import {
  evolveInventoryItem,
  initialInventoryItemState,
  type InventoryItemEvent,
} from "../../inventory/features/inventory-items/domain/domain";
import { buildMarketplaceListingProjectionHandlers } from "../../marketplace/features/listings/read-model/projection";
import { buildMarketplaceOfferProjectionHandlers } from "../../marketplace/features/offers/read-model/projection";
import { buildReviewProjectionHandlers } from "../../marketplace/features/reviews/read-model/projection";
import { buildInventoryItemProjectionHandlers } from "../../inventory/features/inventory-items/read-model/projection";
import { deliveryFact, captureFact, payoutFact, supportFact } from "./wave-two-outcome-fact-test-support";

const audit = { performedByUserId: "usr_bootstrap", forAccountId: "acc_bootstrap" } as const;

/** Older histories hold outcome facts beside or inside the events; each source reads past them. */
describe("source histories with legacy CSAT outcome facts", () => {
  it("keeps production event data assignable to the public payload exports", () => {
    expectTypeOf<ReturnType<typeof listingFact>["data"]>().toExtend<MarketplaceListingPublishedPayload>();
    expectTypeOf<ReturnType<typeof offerFact>["data"]>().toExtend<MarketplaceOfferAcceptedPayload>();
    expectTypeOf<ReturnType<typeof reviewFact>["data"]>().toExtend<MarketplaceReviewSubmittedPayload>();
    expectTypeOf<ReturnType<typeof inventoryCreatedFact>["data"]>().toExtend<InventoryItemCreatedPayload>();
    expectTypeOf<ReturnType<typeof inventoryAdjustedFact>["data"]>().toExtend<InventoryItemAdjustedPayload>();
    expectTypeOf<ReturnType<typeof captureFact>["data"]>().toExtend<PaymentCapturedPayload>();
    expectTypeOf<ReturnType<typeof payoutFact>["data"]>().toExtend<PayoutCompletedPayload>();
    expectTypeOf<ReturnType<typeof supportFact>["data"]>().toExtend<SupportRequestResolvedPayload>();
  });
  const legacyListing = {
    factSchemaVersion: 1,
    outcomeCode: "listing.published",
    sourceContext: "marketplace",
    subjectAccountId: "acc_legacy",
    subjectKind: "seller",
    subject: { entityType: "listing", entityId: "lst_legacy" },
    outcomeOccurredAt: "2025-01-01T00:00:00.000Z",
    idempotencyKey: "legacy-listing-key",
  };

  it("replays legacy Marketplace and Inventory history", async () => {
    const cases = [
      {
        native: listingFact(),
        historicalData: { csatOutcomeFact: legacyListing },
        projection: buildMarketplaceListingProjectionHandlers,
        fold: (history: readonly StoredEvent[]) =>
          history
            .map(createPassthroughDomainEventCodec<MarketplaceListingEvent>().decode)
            .reduce(evolveMarketplaceListing, initialMarketplaceListingState),
      },
      {
        native: listingFact(),
        historicalData: {},
        projection: buildMarketplaceListingProjectionHandlers,
        fold: (history: readonly StoredEvent[]) =>
          history
            .map(createPassthroughDomainEventCodec<MarketplaceListingEvent>().decode)
            .reduce(evolveMarketplaceListing, initialMarketplaceListingState),
      },
      {
        native: offerFact(),
        projection: buildMarketplaceOfferProjectionHandlers,
        fold: (history: readonly StoredEvent[]) =>
          history
            .map(createPassthroughDomainEventCodec<MarketplaceOfferEvent>().decode)
            .reduce(evolveMarketplaceOffer, initialMarketplaceOfferState),
      },
      {
        native: reviewFact(),
        sibling: true,
        projection: buildReviewProjectionHandlers,
        fold: (history: readonly StoredEvent[]) =>
          history.map(createPassthroughDomainEventCodec<ReviewEvent>().decode).reduce(evolveReview, initialReviewState),
      },
      {
        native: inventoryCreatedFact(),
        projection: buildInventoryItemProjectionHandlers,
        fold: (history: readonly StoredEvent[]) =>
          history
            .map(createPassthroughDomainEventCodec<InventoryItemEvent>().decode)
            .reduce(evolveInventoryItem, initialInventoryItemState),
      },
      {
        native: inventoryAdjustedFact(),
        projection: buildInventoryItemProjectionHandlers,
        fold: (history: readonly StoredEvent[]) =>
          history
            .map(createPassthroughDomainEventCodec<InventoryItemEvent>().decode)
            .reduce(evolveInventoryItem, initialInventoryItemState),
      },
    ];
    for (const entry of cases) {
      const memory = createInMemoryEventStore();
      const payload = entry.historicalData ?? { ...entry.native.data, csatOutcomeFact: legacyListing };
      await memory.eventStore.appendToStream({
        streamId: `${entry.native.type.split(".")[0]}.synthetic-history`,
        expectedVersion: "no_stream",
        context: { tenantId: "tnt_replay", audit },
        events: [
          { eventType: entry.native.type, payload },
          ...(entry.sibling ? [{ eventType: "marketplace.csat-outcome-fact.v1", payload: legacyListing }] : []),
        ],
      });
      const history = memory.readAllEvents();
      const plain = history.slice(0, 1).map((event) => ({ ...event, payload: entry.native.data }));
      expect(entry.fold(history)).toEqual(entry.fold(plain));
      const queries = [];
      for (const stream of [plain, history]) {
        const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
        const handlers = entry.projection({ query } as PgQueryable);
        for (const event of stream) await handlers[event.eventType]?.(toTransportEvent(event));
        queries.push(query.mock.calls);
      }
      expect(queries[1]).toEqual(queries[0]);
    }
  });

  const cases = [
    {
      source: "fulfillment",
      emit: deliveryFact,
      projection: buildFulfillmentShipmentProjectionHandlers,
      fold: (events: readonly StoredEvent[]) =>
        events
          .map(createPassthroughDomainEventCodec<FulfillmentShipmentEvent>().decode)
          .reduce(evolveFulfillmentShipment, initialFulfillmentShipmentState),
    },
    {
      source: "payments",
      emit: () => captureFact("checkout-recovery"),
      projection: buildPaymentProjectionHandlers,
      fold: (events: readonly StoredEvent[]) =>
        events.map(createPassthroughDomainEventCodec<PaymentEvent>().decode).reduce(evolvePayment, initialPaymentState),
    },
    {
      source: "settlement",
      emit: payoutFact,
      projection: buildPayoutProjectionHandlers,
      fold: (events: readonly StoredEvent[]) =>
        events.map(createPassthroughDomainEventCodec<PayoutEvent>().decode).reduce(evolvePayout, initialPayoutState),
    },
    {
      source: "platform-operations",
      emit: () => supportFact("return-request"),
      projection: buildSupportRequestProjectionHandlers,
      fold: (events: readonly StoredEvent[]) =>
        events
          .map(createPassthroughDomainEventCodec<SupportRequestEvent>().decode)
          .reduce(evolveSupportRequest, initialSupportRequestState),
    },
  ];
  it.each(cases)("$source replays a stream with legacy CSAT events", async ({ source, emit, fold, projection }) => {
    const native = emit();
    const legacy = {
      factSchemaVersion: 1,
      outcomeCode: "legacy",
      subject: { entityType: "support-request", entityId: "sup_native" },
    };
    const memory = createInMemoryEventStore();
    await memory.eventStore.appendToStream({
      streamId: `${source}.synthetic-history`,
      expectedVersion: "no_stream",
      context: { tenantId: "tnt_replay", audit },
      events: [
        {
          eventType: native.type,
          payload: source === "settlement" ? { ...native.data, csatOutcomeFact: legacy } : native.data,
        },
        ...(source === "settlement" ? [] : [{ eventType: `${source}.csat-outcome-fact.v1`, payload: legacy }]),
      ],
    });
    const history = memory.readAllEvents();
    expect(fold(history)).toEqual(fold(history.slice(0, 1)));
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const handlers = projection({ query } as PgQueryable);
    for (const stored of history) {
      const event = toTransportEvent(stored);
      await handlers[event.type]?.(event);
    }
    expect(query).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith(expect.stringContaining("UPDATE"), expect.any(Array));
  });
});
