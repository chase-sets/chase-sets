import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  createPricingRecommendationRuntime,
  pricingRecommendationAttemptKey,
  recommendedAmount,
  type PricingMarketplaceListingGateway,
  type RefreshCandidate,
} from "./runtime";
import type { AccountRecommendationListItem } from "../read-model/queries";

const context: EventStoreContext = {
  tenantId: "ten_1" as never,
  audit: {
    performedByUserId: "usr_1" as never,
    forAccountId: "acc_1" as never,
  },
};

function createMemoryEventStore() {
  const streams = new Map<string, StoredEvent[]>();
  const allEvents: StoredEvent[] = [];

  const store: EventStore = {
    appendToStream: async (input: AppendToStreamInput) => {
      const existing = streams.get(input.streamId) ?? [];
      const stored = input.events.map((event, index) => {
        const streamVersion = existing.length + index + 1;
        return {
          eventId: `evt_${allEvents.length + index + 1}` as never,
          streamId: input.streamId,
          streamVersion,
          globalPosition: String(allEvents.length + index + 1) as never,
          tenantId: input.context.tenantId,
          eventType: event.eventType,
          payload: event.payload,
          metadata: event.metadata ?? {},
          occurredAt: new Date().toISOString() as never,
          recordedAt: new Date().toISOString() as never,
          performedByUserId: input.context.audit.performedByUserId,
          forAccountId: input.context.audit.forAccountId,
        } satisfies StoredEvent;
      });
      streams.set(input.streamId, [...existing, ...stored]);
      allEvents.push(...stored);
      return stored;
    },
    readStream: async ({ streamId }) => streams.get(streamId) ?? [],
    readAll: async () => allEvents,
  };

  return { store, allEvents };
}

function readListingAt(
  prices: Record<string, string>,
  quantityCap = 1,
): PricingMarketplaceListingGateway["readListing"] {
  return async (listingId) =>
    prices[listingId] === undefined
      ? null
      : { priceAmount: prices[listingId], priceCurrencyCode: "USD", quantityCap, status: "active", version: 1 };
}

function createRuntime(db: PgQueryable) {
  const eventStore = createMemoryEventStore();
  return {
    services: createPricingRecommendationRuntime({
      eventStore: eventStore.store,
      checkpointStore: {} as never,
      db,
    }),
    events: eventStore.allEvents,
  };
}

function queryStub(
  rowsByKind: Readonly<{
    listings?: readonly unknown[];
    inventory?: readonly unknown[];
    recommendations?: readonly AccountRecommendationListItem[];
  }>,
  beforeRows?: () => void,
): PgQueryable {
  return {
    query: async <T>(sql: string) => {
      beforeRows?.();
      if (sql.includes("FROM pricing_inventory_item_inputs AS item")) {
        return { rows: (rowsByKind.inventory ?? []) as T[] };
      }
      if (sql.includes("FROM pricing_market_listing_inputs AS listing")) {
        return { rows: (rowsByKind.listings ?? []) as T[] };
      }
      if (sql.includes("FROM pricing_recommendation_feed")) {
        return { rows: (rowsByKind.recommendations ?? []) as T[] };
      }
      return { rows: [] as T[] };
    },
  };
}

const proposedRecommendation = {
  recommendation_id: "rec_active",
  catalog_catalog_item_id: "cat_1",
  catalog_item_language_code: "en",
  seller_account_id: "acc_1",
  action_type: "active-listing-price-update",
  status: "proposed",
  listing_id: "lst_1",
  inventory_item_id: "inv_1",
  catalog_item_title: "Charizard ex",
  catalog_item_subtitle: null,
  catalog_item_status: "active",
  market_price_amount: 18,
  market_currency: "USD",
  market_signal_type: "competition",
  market_observed_at: "2026-05-09T00:00:00.000Z",
  current_price_amount: 20,
  current_price_currency_code: "USD",
  recommended_list_amount: 17.99,
  recommendation_reason: "Priced one cent below the lowest competing active listing.",
  quantity_cap: 1,
  applied_listing_id: null,
  last_error: null,
  recommendation_published_at: "2026-05-09T00:00:00.000Z",
  stock_on_hand_quantity: 1,
  stock_reserved_quantity: 0,
  active_listing_count: 2,
  lowest_listing_price_amount: 18,
  active_offer_count: 0,
  highest_offer_price_amount: null,
  committed_order_quantity: 0,
  delivered_quantity: 0,
  returned_quantity: 0,
  updated_at: "2026-05-09T00:00:00.000Z",
} satisfies AccountRecommendationListItem;

/** The suggested prices as the seller's page shows them. */
const approved = (...rows: readonly AccountRecommendationListItem[]) =>
  rows.map((row) => ({
    recommendationId: row.recommendation_id,
    priceAmount: Number(row.recommended_list_amount).toFixed(2),
    priceCurrencyCode: row.market_currency,
    currentPriceAmount: row.current_price_amount?.toFixed(2) ?? null,
  }));

async function seedRecommendation(
  services: ReturnType<typeof createPricingRecommendationRuntime>,
  row: AccountRecommendationListItem,
) {
  await services.commandHandler({
    streamId: `pricing.recommendation-${row.recommendation_id}`,
    command: {
      type: "ProposeRecommendation",
      recommendationId: row.recommendation_id,
      catalogItemId: row.catalog_catalog_item_id,
      sellerAccountId: row.seller_account_id,
      actionType: row.action_type,
      listingId: row.listing_id,
      inventoryItemId: row.inventory_item_id,
      marketPriceAmount: row.market_price_amount,
      marketCurrency: row.market_currency,
      marketSignalType: row.market_signal_type,
      currentPriceAmount: row.current_price_amount,
      recommendedListAmount: row.recommended_list_amount ?? row.market_price_amount,
      reason: row.recommendation_reason ?? "Recommendation proposed.",
      quantityCap: row.quantity_cap,
      observedAt: row.market_observed_at,
    },
    context,
  });
}

describe("pricing recommendation runtime", () => {
  afterEach(() => vi.useRealTimers());

  const recommendationCandidate = (overrides: Partial<RefreshCandidate> = {}): RefreshCandidate => ({
    actionType: "active-listing-price-update",
    sellerAccountId: "acc_1",
    catalogItemId: "cat_1",
    productId: "prod_1",
    listingId: "lst_1",
    inventoryItemId: "inv_1",
    currentPriceAmount: "20.00",
    currentPriceCurrencyCode: "EUR",
    currentPriceSourceVersion: 4,
    quantityCap: 1,
    marketEstimateAmount: null,
    marketEstimateCurrencyCode: null,
    competitorPriceAmount: null,
    competitorPriceCurrencyCode: null,
    offerPriceAmount: null,
    offerPriceCurrencyCode: null,
    ...overrides,
  });

  it("returns named no-recommendation for incomplete and cross-currency anchors", () => {
    expect(
      recommendedAmount(
        recommendationCandidate({ competitorPriceAmount: "18.00", competitorPriceCurrencyCode: "USD" }),
      ),
    ).toEqual({ kind: "no-recommendation", reason: "currency-input-incomplete-or-mismatched" });
    expect(
      recommendedAmount(recommendationCandidate({ offerPriceAmount: "19.00", offerPriceCurrencyCode: null })),
    ).toEqual({ kind: "no-recommendation", reason: "currency-input-incomplete-or-mismatched" });
    expect(
      recommendedAmount(
        recommendationCandidate({
          marketEstimateAmount: "21.00",
          marketEstimateCurrencyCode: "USD",
          competitorPriceAmount: "18.00",
          competitorPriceCurrencyCode: "EUR",
        }),
      ),
    ).toEqual({ kind: "no-recommendation", reason: "currency-input-incomplete-or-mismatched" });
    expect(
      recommendedAmount(recommendationCandidate({ currentPriceAmount: null, currentPriceCurrencyCode: "EUR" })),
    ).toEqual({ kind: "no-recommendation", reason: "currency-input-incomplete-or-mismatched" });
  });

  it("preserves an authoritative EUR Offer anchor", () => {
    expect(
      recommendedAmount(recommendationCandidate({ offerPriceAmount: "19.00", offerPriceCurrencyCode: "EUR" })),
    ).toMatchObject({ kind: "recommendation", currencyCode: "EUR", recommendedListAmount: 19 });
  });

  const estimateFreshUntil = new Date("2026-07-14T10:00:00.000Z");
  const estimatedListing = {
    action_type: "active-listing-price-update",
    seller_account_id: "acc_1",
    catalog_catalog_item_id: "cat_1",
    product_id: "prod_1",
    listing_id: "lst_1",
    inventory_item_id: "inv_1",
    current_price_amount: "20.00",
    current_price_currency_code: "USD",
    current_price_source_version: 3,
    quantity_cap: 1,
    market_estimate_amount: "19.50",
    market_estimate_currency_code: "USD",
    market_estimate_fresh_until: estimateFreshUntil,
    competitor_price_amount: "18.00",
    competitor_price_currency_code: "USD",
    offer_price_amount: null,
    offer_price_currency_code: null,
  };
  const estimatedInventory = {
    seller_account_id: "acc_1",
    catalog_catalog_item_id: "cat_2",
    product_id: "prod_2",
    inventory_item_id: "inv_2",
    available_quantity: 3,
    market_estimate_amount: "9.00",
    market_estimate_currency_code: "USD",
    market_estimate_fresh_until: estimateFreshUntil,
    competitor_price_amount: null,
    competitor_price_currency_code: null,
    offer_price_amount: "7.00",
    offer_price_currency_code: "USD",
  };

  it("anchors listing and inventory candidates on an estimate at its exact fresh-until instant", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(estimateFreshUntil);
    const { services, events } = createRuntime(
      queryStub({ listings: [estimatedListing], inventory: [estimatedInventory] }),
    );

    await services.refreshRecommendations({ accountId: "acc_1" }, context);

    expect(events.map((event) => event.payload)).toMatchObject([
      {
        actionType: "active-listing-price-update",
        marketSignalType: "market-estimate",
        marketPriceAmount: 19.5,
        recommendedListAmount: 19.49,
      },
      {
        actionType: "draft-listing-create",
        marketSignalType: "market-estimate",
        marketPriceAmount: 9,
        recommendedListAmount: 8.99,
      },
    ]);
  });

  it("falls back to each candidate's next anchor one millisecond past the estimate's fresh-until", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(estimateFreshUntil.getTime() + 1);
    const { services, events } = createRuntime(
      queryStub({ listings: [estimatedListing], inventory: [estimatedInventory] }),
    );

    await services.refreshRecommendations({ accountId: "acc_1" }, context);

    expect(events.map((event) => event.payload)).toMatchObject([
      {
        actionType: "active-listing-price-update",
        marketSignalType: "competition",
        marketPriceAmount: 18,
        recommendedListAmount: 17.99,
      },
      {
        actionType: "draft-listing-create",
        marketSignalType: "offer",
        marketPriceAmount: 7,
        recommendedListAmount: 7,
      },
    ]);
  });

  it("withholds a stale estimate's currency so an anchor in another currency still recommends", async () => {
    const eurOfferInventory = { ...estimatedInventory, offer_price_currency_code: "EUR" };
    vi.useFakeTimers({ toFake: ["Date"] });

    vi.setSystemTime(estimateFreshUntil);
    const current = createRuntime(queryStub({ inventory: [eurOfferInventory] }));
    expect(await current.services.refreshRecommendations({ accountId: "acc_1" }, context)).toEqual({
      proposedCount: 0,
      noRecommendationCount: 1,
    });

    vi.setSystemTime(estimateFreshUntil.getTime() + 1);
    const stale = createRuntime(queryStub({ inventory: [eurOfferInventory] }));
    expect(await stale.services.refreshRecommendations({ accountId: "acc_1" }, context)).toEqual({
      proposedCount: 1,
      noRecommendationCount: 0,
    });
    expect(stale.events[0]?.payload).toMatchObject({
      marketSignalType: "offer",
      marketCurrency: "EUR",
      recommendedListAmount: 7,
    });
  });

  it("judges estimate freshness at the instant recorded on the proposal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(estimateFreshUntil);
    // The candidate read returns only after the estimate's fresh-until instant has passed.
    const { services, events } = createRuntime(
      queryStub({ listings: [estimatedListing] }, () => vi.setSystemTime(estimateFreshUntil.getTime() + 60_000)),
    );

    await services.refreshRecommendations({ accountId: "acc_1" }, context);

    expect(events[0]?.payload).toMatchObject({
      marketSignalType: "market-estimate",
      recommendedListAmount: 19.49,
      observedAt: estimateFreshUntil.toISOString(),
    });
  });

  it("returns exact EUR and legacy null current-price currencies from the paginated production SELECT", async () => {
    const queries: string[] = [];
    const db: PgQueryable = {
      query: async <T>(sql: string) => {
        queries.push(sql);
        return {
          rows: [
            { ...proposedRecommendation, current_price_currency_code: "EUR", total_count: 2 },
            {
              ...proposedRecommendation,
              recommendation_id: "rec_legacy",
              current_price_currency_code: null,
              total_count: 2,
            },
          ] as T[],
        };
      },
    };
    const { services } = createRuntime(db);

    const result = await services.recommendAccountPrice({
      accountId: "acc_1",
      catalogItemId: "cat_1",
      limit: 2,
      offset: 1,
    });

    expect(result.items.map((item) => item.current_price_currency_code)).toEqual(["EUR", null]);
    expect(result.total).toBe(2);
    expect(queries[0]).toContain("current_price_currency_code");
    expect(queries[0]).toContain("LIMIT $3 OFFSET $4");
    expect(queries[0]).toContain("status IN ('proposed', 'failed')");
  });

  it("refreshes active listing and draft create proposals from projected signals", async () => {
    const { services, events } = createRuntime(
      queryStub({
        listings: [
          {
            action_type: "active-listing-price-update",
            seller_account_id: "acc_1",
            catalog_catalog_item_id: "cat_1",
            product_id: "prod_1",
            listing_id: "lst_1",
            inventory_item_id: "inv_1",
            current_price_amount: "20.00",
            current_price_currency_code: "EUR",
            current_price_source_version: 4,
            quantity_cap: 1,
            market_estimate_amount: "19.50",
            market_estimate_currency_code: "EUR",
            market_estimate_fresh_until: new Date("2100-01-01T00:00:00.000Z"),
            competitor_price_amount: "18.00",
            competitor_price_currency_code: "EUR",
            offer_price_amount: null,
            offer_price_currency_code: null,
          },
          {
            action_type: "draft-listing-price-update",
            seller_account_id: "acc_1",
            catalog_catalog_item_id: "cat_skip",
            product_id: "prod_skip",
            listing_id: "lst_skip",
            inventory_item_id: "inv_skip",
            current_price_amount: "11.99",
            current_price_currency_code: "USD",
            current_price_source_version: 2,
            quantity_cap: 1,
            market_estimate_amount: null,
            market_estimate_currency_code: null,
            market_estimate_fresh_until: null,
            competitor_price_amount: "12.00",
            competitor_price_currency_code: "USD",
            offer_price_amount: null,
            offer_price_currency_code: null,
          },
        ],
        inventory: [
          {
            seller_account_id: "acc_1",
            catalog_catalog_item_id: "cat_2",
            product_id: "prod_2",
            inventory_item_id: "inv_2",
            available_quantity: 3,
            market_estimate_amount: null,
            market_estimate_currency_code: null,
            market_estimate_fresh_until: null,
            competitor_price_amount: null,
            competitor_price_currency_code: null,
            offer_price_amount: "5.00",
            offer_price_currency_code: "EUR",
          },
          {
            seller_account_id: "acc_1",
            catalog_catalog_item_id: "cat_no_signal",
            product_id: "prod_no_signal",
            inventory_item_id: "inv_no_signal",
            available_quantity: 2,
            market_estimate_amount: null,
            market_estimate_currency_code: null,
            market_estimate_fresh_until: null,
            competitor_price_amount: null,
            competitor_price_currency_code: null,
            offer_price_amount: null,
            offer_price_currency_code: null,
          },
        ],
      }),
    );

    const result = await services.refreshRecommendations({ accountId: "acc_1" }, context);

    expect(result.proposedCount).toBe(2);
    expect(events.map((event) => event.eventType)).toEqual([
      "pricing.recommendation.proposed",
      "pricing.recommendation.proposed",
    ]);
    expect(events[0]?.payload).toMatchObject({
      actionType: "active-listing-price-update",
      marketPriceAmount: 19.5,
      recommendedListAmount: 19.49,
      marketSignalType: "market-estimate",
      marketCurrency: "EUR",
    });
    expect(events[1]?.payload).toMatchObject({
      actionType: "draft-listing-create",
      recommendedListAmount: 5,
      quantityCap: 3,
      marketSignalType: "offer",
      marketCurrency: "EUR",
    });
  });

  it("degrades to the lowest competing ask when no Market Price estimate exists", async () => {
    const { services, events } = createRuntime(
      queryStub({
        listings: [
          {
            action_type: "active-listing-price-update",
            seller_account_id: "acc_1",
            catalog_catalog_item_id: "cat_1",
            product_id: "prod_1",
            listing_id: "lst_1",
            inventory_item_id: "inv_1",
            current_price_amount: "20.00",
            current_price_currency_code: "USD",
            current_price_source_version: 3,
            quantity_cap: 1,
            // The LEFT JOIN returns nulls when the product has no estimate row.
            market_estimate_amount: null,
            market_estimate_currency_code: null,
            market_estimate_fresh_until: null,
            competitor_price_amount: "18.00",
            competitor_price_currency_code: "USD",
            offer_price_amount: "25.00",
            offer_price_currency_code: "USD",
          },
        ],
      }),
    );

    await services.refreshRecommendations({ accountId: "acc_1" }, context);

    expect(events[0]?.payload).toMatchObject({
      marketPriceAmount: 18,
      recommendedListAmount: 17.99,
      marketSignalType: "competition",
      reason: "Priced one cent below the lowest competing active listing.",
    });
  });

  it("applies active listing updates through one batched Marketplace bulk call (m113 #4327)", async () => {
    const gateway: PricingMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: vi.fn(async () => ({
        items: [{ listingId: "lst_1", outcome: "applied" as const, version: 2 }],
      })),
      createListing: vi.fn(async () => ({ id: "lst_created" })),
      readListing: readListingAt({ lst_1: "20.00" }),
    };
    const { services, events } = createRuntime(
      queryStub({
        recommendations: [proposedRecommendation],
      }),
    );
    await seedRecommendation(services, proposedRecommendation);

    const result = await services.applyRecommendations(
      {
        accountId: "acc_1",
        requestId: "job_1",
        recommendationIds: ["rec_active"],
        approvedPrices: approved(proposedRecommendation),
        marketplaceListings: gateway,
      },
      context,
    );

    expect(result).toEqual({ appliedCount: 1, failedCount: 0 });
    // Exactly ONE Marketplace round trip for the whole batch, not a
    // previewListingTerms + updateListingPrice pair per listing.
    expect(gateway.applyBulkListingPriceUpdates).toHaveBeenCalledTimes(1);
    expect(gateway.applyBulkListingPriceUpdates).toHaveBeenCalledWith(
      {
        updates: [
          {
            listingId: "lst_1",
            priceAmount: "17.99",
            priceCurrencyCode: "USD",
            expectedVersion: 1,
            idempotencyKey: pricingRecommendationAttemptKey("acc_1", "job_1", "rec_active", "17.99", "USD"),
          },
        ],
      },
      expect.any(Object),
    );
    expect(events.at(-1)?.eventType).toBe("pricing.recommendation.applied");
  });

  it("batches multiple listing-price-update recommendations into a single Marketplace bulk call", async () => {
    const secondRecommendation = {
      ...proposedRecommendation,
      recommendation_id: "rec_active_2",
      listing_id: "lst_2",
      recommended_list_amount: 24.99,
    } satisfies AccountRecommendationListItem;
    const gateway: PricingMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: vi.fn(async () => ({
        items: [
          { listingId: "lst_1", outcome: "applied" as const, version: 2 },
          { listingId: "lst_2", outcome: "applied" as const, version: 2 },
        ],
      })),
      createListing: vi.fn(async () => ({ id: "lst_created" })),
      readListing: readListingAt({ lst_1: "20.00", lst_2: "20.00" }),
    };
    const { services, events } = createRuntime(
      queryStub({
        recommendations: [proposedRecommendation, secondRecommendation],
      }),
    );
    await seedRecommendation(services, proposedRecommendation);
    await seedRecommendation(services, secondRecommendation);

    const result = await services.applyRecommendations(
      {
        accountId: "acc_1",
        requestId: "job_1",
        recommendationIds: ["rec_active", "rec_active_2"],
        approvedPrices: approved(proposedRecommendation, secondRecommendation),
        marketplaceListings: gateway,
      },
      context,
    );

    expect(result).toEqual({ appliedCount: 2, failedCount: 0 });
    expect(gateway.applyBulkListingPriceUpdates).toHaveBeenCalledTimes(1);
    expect(gateway.applyBulkListingPriceUpdates).toHaveBeenCalledWith(
      {
        updates: [
          {
            listingId: "lst_1",
            priceAmount: "17.99",
            priceCurrencyCode: "USD",
            expectedVersion: 1,
            idempotencyKey: pricingRecommendationAttemptKey("acc_1", "job_1", "rec_active", "17.99", "USD"),
          },
          {
            listingId: "lst_2",
            priceAmount: "24.99",
            priceCurrencyCode: "USD",
            expectedVersion: 1,
            idempotencyKey: pricingRecommendationAttemptKey("acc_1", "job_1", "rec_active_2", "24.99", "USD"),
          },
        ],
      },
      expect.any(Object),
    );
    expect(events.filter((event) => event.eventType === "pricing.recommendation.applied")).toHaveLength(2);
  });

  it("creates draft listings for unlisted inventory recommendations", async () => {
    const gateway: PricingMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: vi.fn(async () => ({ items: [] })),
      createListing: vi.fn(async () => ({ id: "lst_created" })),
      readListing: readListingAt({ lst_created: "5.00" }, 3),
    };
    const { services, events } = createRuntime(
      queryStub({
        recommendations: [
          {
            ...proposedRecommendation,
            recommendation_id: "rec_create",
            action_type: "draft-listing-create",
            listing_id: null,
            inventory_item_id: "inv_2",
            current_price_amount: null,
            recommended_list_amount: 5,
            quantity_cap: 3,
          },
        ],
      }),
    );
    await seedRecommendation(services, {
      ...proposedRecommendation,
      recommendation_id: "rec_create",
      action_type: "draft-listing-create",
      listing_id: null,
      inventory_item_id: "inv_2",
      current_price_amount: null,
      recommended_list_amount: 5,
      quantity_cap: 3,
    });

    const result = await services.applyRecommendations(
      {
        accountId: "acc_1",
        requestId: "job_1",
        recommendationIds: ["rec_create"],
        approvedPrices: [
          { recommendationId: "rec_create", priceAmount: "5.00", priceCurrencyCode: "USD", currentPriceAmount: null },
        ],
        marketplaceListings: gateway,
      },
      context,
    );

    expect(result).toEqual({ appliedCount: 1, failedCount: 0 });
    expect(gateway.applyBulkListingPriceUpdates).not.toHaveBeenCalled();
    expect(gateway.createListing).toHaveBeenCalledWith(
      {
        inventoryItemId: "inv_2",
        idempotencyKey: pricingRecommendationAttemptKey("acc_1", "job_1", "rec_create", "5.00", "USD"),
        priceAmount: "5.00",
        priceCurrencyCode: "USD",
        quantityCap: 3,
        listingIdOverride: "lst_pricing_rec_create",
      },
      expect.any(Object),
    );
    expect(events.at(-1)?.payload).toMatchObject({
      appliedListingId: "lst_created",
    });
  });

  it("records failed when the bulk listing price update reports an error outcome", async () => {
    const gateway: PricingMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: vi.fn(async () => ({
        items: [{ listingId: "lst_1", outcome: "error" as const, version: 0, message: "Fee quote changed." }],
      })),
      createListing: vi.fn(async () => ({ id: "lst_created" })),
      readListing: readListingAt({ lst_1: "20.00" }),
    };
    const { services, events } = createRuntime(
      queryStub({
        recommendations: [proposedRecommendation],
      }),
    );
    await seedRecommendation(services, proposedRecommendation);

    const result = await services.applyRecommendations(
      {
        accountId: "acc_1",
        requestId: "job_1",
        recommendationIds: ["rec_active"],
        approvedPrices: approved(proposedRecommendation),
        marketplaceListings: gateway,
      },
      context,
    );

    expect(result).toEqual({
      appliedCount: 0,
      failedCount: 1,
      refusedRecommendations: [{ recommendationId: "rec_active", reason: expect.any(String) }],
    });
    // No retry dance -- one bulk call carries the outcome directly.
    expect(gateway.applyBulkListingPriceUpdates).toHaveBeenCalledTimes(1);
    expect(events.at(-1)?.eventType).toBe("pricing.recommendation.failed");
    expect(events.at(-1)?.payload).toMatchObject({
      errorMessage: "Fee quote changed.",
    });
  });

  it("leaves an unknown or conflicting target proposed and re-sends it under its first target attempt", async () => {
    const recommendations = [
      proposedRecommendation,
      {
        ...proposedRecommendation,
        recommendation_id: "rec_unknown",
        listing_id: "lst_2",
        recommended_list_amount: 24.99,
      },
      {
        ...proposedRecommendation,
        recommendation_id: "rec_conflict",
        listing_id: "lst_3",
        recommended_list_amount: 31.5,
      },
    ] satisfies AccountRecommendationListItem[];
    const rows: { recommendations: AccountRecommendationListItem[] } = { recommendations: [...recommendations] };
    const firstOutcomes: Record<string, "applied" | "unknown" | "conflict"> = {
      lst_1: "applied",
      lst_2: "unknown",
      lst_3: "conflict",
    };
    const sentKeysByListing = new Map<string, string[]>();
    let rerun = false;
    const gateway: PricingMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: vi.fn(
        async (body: Parameters<PricingMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0]) => {
          for (const update of body.updates)
            sentKeysByListing.set(update.listingId, [
              ...(sentKeysByListing.get(update.listingId) ?? []),
              update.idempotencyKey ?? "",
            ]);
          return {
            items: body.updates.map((update) => ({
              listingId: update.listingId,
              outcome: rerun ? ("no_op" as const) : (firstOutcomes[update.listingId] ?? "error"),
              version: 2,
            })),
          };
        },
      ),
      createListing: vi.fn(async () => ({ id: "lst_created" })),
      readListing: readListingAt({ lst_1: "20.00", lst_2: "20.00", lst_3: "20.00" }),
    };
    const { services, events } = createRuntime(queryStub(rows));
    for (const recommendation of recommendations) await seedRecommendation(services, recommendation);
    const apply = () =>
      services.applyRecommendations(
        {
          accountId: "acc_1",
          requestId: "job_1",
          recommendationIds: recommendations.map((recommendation) => recommendation.recommendation_id),
          approvedPrices: approved(...recommendations),
          marketplaceListings: gateway,
        },
        context,
      );

    await expect(apply()).resolves.toEqual({
      appliedCount: 1,
      failedCount: 0,
      unconfirmedRecommendationIds: ["rec_unknown", "rec_conflict"],
    });
    // Only the unknown target is still a selected proposed recommendation on the retry.
    rows.recommendations = recommendations.filter((row) => row.recommendation_id === "rec_unknown");
    rerun = true;
    await expect(apply()).resolves.toEqual({ appliedCount: 1, failedCount: 0 });

    expect(Object.fromEntries([...sentKeysByListing].map(([listingId, keys]) => [listingId, keys.length]))).toEqual({
      lst_1: 1,
      lst_2: 2,
      lst_3: 3,
    });
    expect(new Set(sentKeysByListing.get("lst_2"))).toEqual(
      new Set([pricingRecommendationAttemptKey("acc_1", "job_1", "rec_unknown", "24.99", "USD")]),
    );
    expect(events.map((event) => event.eventType)).not.toContain("pricing.recommendation.failed");
    const unknownEvents = events.filter((event) => event.streamId === "pricing.recommendation-rec_unknown");
    expect(unknownEvents.at(-1)?.eventType).toBe("pricing.recommendation.applied");
  });

  it("refuses to reprice a legacy amount-only listing instead of choosing a currency", async () => {
    const incompleteRecommendation = {
      ...proposedRecommendation,
      current_price_currency_code: null,
    } satisfies AccountRecommendationListItem;
    const gateway: PricingMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: vi.fn(async () => ({ items: [] })),
      createListing: vi.fn(async () => ({ id: "lst_created" })),
      readListing: readListingAt({ lst_1: "17.99" }),
    };
    const { services, events } = createRuntime(queryStub({ recommendations: [incompleteRecommendation] }));
    await seedRecommendation(services, incompleteRecommendation);

    const result = await services.applyRecommendations(
      {
        accountId: "acc_1",
        requestId: "job_1",
        recommendationIds: ["rec_active"],
        approvedPrices: approved(incompleteRecommendation),
        marketplaceListings: gateway,
      },
      context,
    );

    expect(result).toEqual({
      appliedCount: 0,
      failedCount: 1,
      refusedRecommendations: [{ recommendationId: "rec_active", reason: expect.any(String) }],
    });
    expect(gateway.applyBulkListingPriceUpdates).not.toHaveBeenCalled();
    expect(events.at(-1)?.payload).toMatchObject({
      errorMessage: "Listing price is incomplete. A seller-authored currency is required.",
    });
  });

  it("hands off lease-loss during apply side effects without recording business failure", async () => {
    const gateway: PricingMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: vi.fn(async () => ({
        items: [{ listingId: "lst_1", outcome: "applied" as const, version: 2 }],
      })),
      createListing: vi.fn(async () => ({ id: "lst_created" })),
      readListing: readListingAt({ lst_1: "20.00" }),
    };
    const { services, events } = createRuntime(
      queryStub({
        recommendations: [proposedRecommendation],
      }),
    );
    await seedRecommendation(services, proposedRecommendation);
    const jobContext = {
      claimTtlMs: 120_000,
      throwIfCancelled: vi.fn(),
      renew: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(
          new Error("Pricing recommendation job claim was lost before the status update completed."),
        ),
      checkpointProgress: vi.fn(),
    };

    await expect(
      services.applyRecommendations(
        {
          accountId: "acc_1",
          requestId: "job_1",
          recommendationIds: ["rec_active"],
          approvedPrices: approved(proposedRecommendation),
          marketplaceListings: gateway,
        },
        context,
        jobContext,
      ),
    ).rejects.toThrow("claim was lost");

    expect(events.map((event) => event.eventType)).not.toContain("pricing.recommendation.failed");
  });

  it("dismisses selected proposed recommendations", async () => {
    const { services, events } = createRuntime(
      queryStub({
        recommendations: [proposedRecommendation],
      }),
    );
    await seedRecommendation(services, proposedRecommendation);

    const result = await services.dismissRecommendations(
      { accountId: "acc_1", recommendationIds: ["rec_active"] },
      context,
    );

    expect(result).toEqual({ dismissedCount: 1 });
    expect(events.at(-1)?.eventType).toBe("pricing.recommendation.dismissed");
  });

  it("returns a command-owned publish snapshot without waiting on the recommendation feed", async () => {
    const staleFeedRecommendation = {
      ...proposedRecommendation,
      recommended_list_amount: 17.99,
      recommendation_reason: "Old guidance.",
    };
    const { services } = createRuntime(
      queryStub({
        recommendations: [staleFeedRecommendation],
      }),
    );
    await seedRecommendation(services, staleFeedRecommendation);

    const snapshot = await services.publishRecommendation(
      {
        recommendationId: "rec_active",
        accountId: "acc_1",
        recommendedListAmount: 16.5,
        reason: "New command-owned guidance.",
        publishedAt: "2026-05-09T01:00:00.000Z",
      },
      context,
    );

    expect(snapshot).toEqual({
      recommendationId: "rec_active",
      accountId: "acc_1",
      status: "proposed",
      recommendedListAmount: 16.5,
      recommendationReason: "New command-owned guidance.",
      publishedAt: "2026-05-09T01:00:00.000Z",
      version: 2,
    });
  });
});
