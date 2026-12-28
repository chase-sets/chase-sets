import { describe, expect, it } from "vitest";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  evolvePricingRecommendation,
  initialPricingRecommendationState,
  type PricingRecommendationEvent,
  type PricingRecommendationState,
  type ProposeRecommendationCommand,
} from "../domain/domain";
import {
  appliedRecommendationsMessage,
  createPricingRecommendationRuntime,
  PricingListingRefusedError,
  type PricingMarketplaceListingGateway,
  type PricingMarketplaceListingOutcome,
} from "./runtime";

const context: EventStoreContext = {
  tenantId: "tnt_1" as never,
  audit: { performedByUserId: "usr_1" as never, forAccountId: "acc_1" as never },
};

type StandInListing = {
  price: string;
  currency: string;
  status: "draft" | "active" | "withdrawn";
  quantity: number;
  version: number;
};

/**
 * Marketplace's rules for a keyed command, as its own tests prove them: a key replays its first receipt on its target,
 * a changed request under a used key conflicts, and so does a price sent over a version the listing has moved on from.
 */
function createMarketplaceStandIn(prices: Record<string, string>) {
  const listings = new Map<string, StandInListing>(
    Object.entries(prices).map(([id, price]) => [
      id,
      { price, currency: "USD", status: "active", quantity: 1, version: 1 },
    ]),
  );
  const receipts = new Map<string, { request: string; version: number }>();
  const refusals = new Map<string, string>();
  /** What the next call to a port throws, before it does anything; `answer` is lost after the prices are applied. */
  const failures: { bulk?: Error; answer?: Error; create?: Error; read?: Error } = {};
  const failNext = (port: keyof typeof failures) => {
    const error = failures[port];
    delete failures[port];
    if (error) throw error;
  };
  const writes: string[] = [];
  /** What the seller does after the listings were read and before the prices arrive, once for each call. */
  const beforePrices: Array<() => void> = [];
  const priceCalls: Parameters<PricingMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0][] = [];
  const createCalls: Parameters<PricingMarketplaceListingGateway["createListing"]>[0][] = [];

  const gateway: PricingMarketplaceListingGateway = {
    applyBulkListingPriceUpdates: async (body) => {
      priceCalls.push(body);
      beforePrices.shift()?.();
      failNext("bulk");
      const items = body.updates.map((update): PricingMarketplaceListingOutcome => {
        const { listingId } = update;
        const request = `${update.priceAmount} ${update.priceCurrencyCode}`;
        const receiptKey = `${update.idempotencyKey} ${listingId}`;
        const listing = listings.get(listingId)!;
        const receipt = receipts.get(receiptKey);
        if (receipt && receipt.request !== request)
          return { listingId, outcome: "conflict", version: 0, message: "Used attempt." };
        if (receipt) return { listingId, outcome: "applied", version: receipt.version };
        const refusal = refusals.get(listingId);
        if (refusal) return { listingId, outcome: "error", version: 0, message: refusal };
        if (`${listing.price} ${listing.currency}` === request)
          return { listingId, outcome: "no_op", version: listing.version };
        if (update.expectedVersion !== undefined && update.expectedVersion !== listing.version)
          return { listingId, outcome: "conflict", version: listing.version, message: "The Listing changed." };
        listing.price = update.priceAmount;
        listing.currency = update.priceCurrencyCode;
        listing.version += 1;
        receipts.set(receiptKey, { request, version: listing.version });
        writes.push(`${listingId} ${request}`);
        return { listingId, outcome: "applied", version: listing.version };
      });
      failNext("answer");
      return { items };
    },
    createListing: async (body) => {
      createCalls.push(body);
      failNext("create");
      const id = body.listingIdOverride!;
      const listing =
        listings.get(id) ??
        ({
          price: body.priceAmount,
          currency: body.priceCurrencyCode,
          status: "draft",
          quantity: body.quantityCap!,
          version: 1,
        } satisfies StandInListing);
      listings.set(id, listing);
      return { id, listing_id: id };
    },
    readListing: async (id) => {
      failNext("read");
      const listing = listings.get(id);
      return listing
        ? {
            priceAmount: listing.price,
            priceCurrencyCode: listing.currency,
            status: listing.status,
            quantityCap: listing.quantity,
            version: listing.version,
          }
        : null;
    },
  };
  /** The seller changes the listing by hand. */
  const edit = (listingId: string, changes: Partial<Omit<StandInListing, "version">>) => {
    const listing = listings.get(listingId)!;
    Object.assign(listing, changes, { version: listing.version + 1 });
  };
  return { gateway, listings, edit, refusals, failures, writes, beforePrices, priceCalls, createCalls };
}

const suggestion = (overrides: Partial<ProposeRecommendationCommand> = {}): ProposeRecommendationCommand => ({
  type: "ProposeRecommendation",
  recommendationId: "rec_active",
  catalogItemId: "cat_1",
  sellerAccountId: "acc_1",
  actionType: "active-listing-price-update",
  listingId: "lst_1",
  inventoryItemId: "inv_1",
  marketPriceAmount: 18,
  marketCurrency: "USD",
  marketSignalType: "competition",
  currentPriceAmount: 20,
  recommendedListAmount: 17.99,
  reason: "Priced one cent below the lowest competing active listing.",
  quantityCap: 1,
  observedAt: "2026-12-01T00:00:00.000Z",
  ...overrides,
});
const draftSuggestion = (overrides: Partial<ProposeRecommendationCommand> = {}) =>
  suggestion({
    recommendationId: "rec_create",
    actionType: "draft-listing-create",
    listingId: null,
    inventoryItemId: "inv_2",
    currentPriceAmount: null,
    ...overrides,
  });

function setup(prices: Record<string, string> = { lst_1: "20.00" }) {
  const { eventStore: memoryStore, streams } = createInMemoryEventStore();
  /** Appends to recommendation streams that fail with a passing lock, or run something first. */
  const appends: { conflicts: number; before?: () => Promise<unknown> } = { conflicts: 0 };
  /** Recommendations whose stream cannot be read. */
  const unreadable = new Set<string>();
  const eventStore: typeof memoryStore = {
    ...memoryStore,
    readStream: async (input) => {
      if (unreadable.has(input.streamId.replace("pricing.recommendation-", ""))) throw new Error("Connection reset.");
      return memoryStore.readStream(input);
    },
    appendToStream: async (input) => {
      const { before } = appends;
      delete appends.before;
      await before?.();
      if (appends.conflicts > 0) {
        appends.conflicts -= 1;
        throw createEventStoreError("concurrency_conflict", "Stream is locked.");
      }
      return memoryStore.appendToStream(input);
    },
  };
  /** Statuses the feed still shows although the stream has moved on. */
  const staleStatuses = new Map<string, string>();
  /** Whole rows the feed still shows although the stream has moved on. */
  const staleRows = new Map<string, PricingRecommendationState>();
  const state = (recommendationId: string) =>
    (streams.get(`pricing.recommendation-${recommendationId}`) ?? []).reduce(
      (current, event) =>
        evolvePricingRecommendation(current, {
          type: event.eventType,
          data: event.payload,
        } as unknown as PricingRecommendationEvent),
      initialPricingRecommendationState,
    );
  const marketplace = createMarketplaceStandIn(prices);
  // The feed row each stream projects to, as the by-id read returns it.
  const db: PgQueryable = {
    query: async <T>(_sql: string, values?: readonly unknown[]) => ({
      rows: (values?.[1] as readonly string[]).map((id) => {
        const row = staleRows.get(id) ?? state(id);
        return {
          recommendation_id: id,
          action_type: row.actionType,
          status: staleStatuses.get(id) ?? row.status,
          listing_id: row.listingId,
          inventory_item_id: row.inventoryItemId,
          market_price_amount: row.marketPriceAmount,
          market_currency: row.marketCurrency,
          market_observed_at: row.marketObservedAt,
          current_price_amount: row.currentPriceAmount,
          // The feed takes this from the listing as it is now, not from the recommendation.
          current_price_currency_code: marketplace.listings.get(row.listingId ?? "")?.currency ?? null,
          recommended_list_amount: row.recommendedListAmount,
          quantity_cap: row.quantityCap,
          lowest_listing_price_amount: null,
          highest_offer_price_amount: null,
          updated_at: row.publishedAt,
        };
      }) as T[],
    }),
  };
  const services = createPricingRecommendationRuntime({ eventStore, checkpointStore: {} as never, db });
  const unconfirmed: unknown[] = [];
  /** The prices a page loaded now shows for these recommendations. */
  const shown = (...recommendationIds: string[]) =>
    recommendationIds.map((recommendationId) => {
      const { recommendedListAmount, marketCurrency, currentPriceAmount } = state(recommendationId);
      return {
        recommendationId,
        priceAmount: recommendedListAmount!.toFixed(2),
        priceCurrencyCode: marketCurrency!,
        currentPriceAmount: currentPriceAmount?.toFixed(2) ?? null,
      };
    });
  const run = async (
    requestId: string,
    recommendationIds: string[],
    firstRunAt?: string,
    approvedPrices = shown(...recommendationIds),
    requestedAt?: string,
  ) => {
    const { refusedRecommendations = [], ...counts } = await services.applyRecommendations(
      {
        accountId: "acc_1",
        requestId,
        firstRunAt,
        requestedAt,
        recommendationIds,
        approvedPrices,
        marketplaceListings: marketplace.gateway,
        onUnconfirmed: (error) => unconfirmed.push(error),
      },
      context,
    );
    // Each refusal is given with the result, in the words its row gets.
    expect(refusedRecommendations).toHaveLength(counts.failedCount);
    for (const { recommendationId, reason } of refusedRecommendations) {
      expect(state(recommendationId)).toMatchObject({ status: "failed", lastError: reason });
    }
    return counts;
  };
  return {
    ...marketplace,
    unconfirmed,
    unreadable,
    staleStatuses,
    staleRows,
    appends,
    state,
    suggest: (command: ProposeRecommendationCommand) =>
      services.commandHandler({ streamId: `pricing.recommendation-${command.recommendationId}`, command, context }),
    publish: (recommendationId: string, recommendedListAmount: number) =>
      services.commandHandler({
        streamId: `pricing.recommendation-${recommendationId}`,
        command: {
          type: "PublishRecommendation",
          recommendedListAmount,
          reason: "Set by the pricing team.",
          publishedAt: "2026-12-01T00:00:00.000Z",
        },
        context,
      }),
    markApplied: (recommendationId: string, appliedListingId: string) =>
      services.commandHandler({
        streamId: `pricing.recommendation-${recommendationId}`,
        command: { type: "MarkRecommendationApplied", appliedListingId, appliedAt: "2026-12-03T00:00:00.000Z" },
        context,
      }),
    dismiss: (recommendationId: string) =>
      services.commandHandler({
        streamId: `pricing.recommendation-${recommendationId}`,
        command: { type: "DismissRecommendation", dismissedAt: "2026-12-03T00:00:00.000Z" },
        context,
      }),
    shown,
    run,
    apply: (requestId: string, ...recommendationIds: string[]) => run(requestId, recommendationIds),
  };
}

describe("applying price recommendations", () => {
  const changed =
    "The listing's price has changed since this was recommended. Choose Refresh to update the suggestions, then choose again.";

  it("sends a selection again when the seller asks again after a refusal", async () => {
    const f = setup();
    await f.suggest(suggestion());
    f.refusals.set("lst_1", "Listing not ready.");
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: "Listing not ready." });

    f.refusals.clear();
    await expect(f.apply("job_2", "rec_active")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
    expect(f.listings.get("lst_1")?.price).toBe("17.99");
    expect(f.priceCalls[1]!.updates[0]!.idempotencyKey).not.toBe(f.priceCalls[0]!.updates[0]!.idempotencyKey);
  });

  it("applies a later request at its new price", async () => {
    const f = setup();
    await f.suggest(suggestion());
    await f.apply("job_1", "rec_active");
    await f.suggest(suggestion({ marketPriceAmount: 15, currentPriceAmount: 17.99, recommendedListAmount: 14.99 }));
    await expect(f.apply("job_2", "rec_active")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
    expect(f.listings.get("lst_1")?.price).toBe("14.99");
  });

  it("sets an earlier price again when the seller asks for it after changing the listing", async () => {
    const f = setup();
    await f.suggest(suggestion());
    await f.apply("job_1", "rec_active");
    f.edit("lst_1", { price: "25.00" });
    await f.suggest(suggestion({ marketPriceAmount: 18.5, currentPriceAmount: 25 }));
    await expect(f.apply("job_2", "rec_active")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
    expect(f.listings.get("lst_1")?.price).toBe("17.99");
  });

  it("writes once when the same request runs again", async () => {
    const f = setup();
    await f.suggest(suggestion());
    f.appends.conflicts = 3;
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({
      appliedCount: 0,
      failedCount: 0,
      unconfirmedRecommendationIds: ["rec_active"],
    });
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
    expect(f.writes).toEqual(["lst_1 17.99 USD"]);
    expect(f.priceCalls).toHaveLength(1);
  });

  it("counts what an earlier run of the same request applied", async () => {
    const f = setup({ lst_1: "20.00", lst_2: "20.00" });
    const firstRunAt = new Date().toISOString();
    await f.suggest(suggestion());
    await f.suggest(suggestion({ recommendationId: "rec_other", listingId: "lst_2" }));
    await f.run("job_1", ["rec_active"], firstRunAt);
    await expect(f.run("job_1", ["rec_active", "rec_other"], firstRunAt)).resolves.toEqual({
      appliedCount: 2,
      failedCount: 0,
    });
    // A later request finds both applied before it first ran.
    const later = new Date(Date.now() + 1_000).toISOString();
    await expect(f.run("job_2", ["rec_active", "rec_other"], later)).resolves.toEqual({
      appliedCount: 0,
      failedCount: 0,
      alreadyHandledCount: 2,
    });
  });

  it.each([
    ["another price", "25.00"],
    ["the price it had before", "20.00"],
  ])("does not apply again after the seller set %s", async (_case, price) => {
    const f = setup();
    await f.suggest(suggestion());
    f.appends.conflicts = 3;
    await f.apply("job_1", "rec_active");
    f.edit("lst_1", { price });
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.listings.get("lst_1")?.price).toBe(price);
    expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: changed });
  });

  it("does not apply a second request over a price the seller set after the first", async () => {
    const f = setup();
    await f.suggest(suggestion());
    f.staleStatuses.set("rec_active", "proposed");
    await f.apply("job_1", "rec_active");
    f.edit("lst_1", { price: "25.00" });
    await expect(f.apply("job_2", "rec_active")).resolves.toEqual({
      appliedCount: 0,
      failedCount: 0,
      alreadyHandledCount: 1,
    });
    expect(f.listings.get("lst_1")?.price).toBe("25.00");
  });

  it("does not apply a second request over a price the seller set back after the first", async () => {
    const f = setup();
    await f.suggest(suggestion());
    const approved = f.shown("rec_active");
    // The feed has not caught up with the first request when the second runs.
    f.staleStatuses.set("rec_active", "proposed");
    await f.run("job_1", ["rec_active"], undefined, approved);
    f.edit("lst_1", { price: "20.00" });
    await expect(f.run("job_2", ["rec_active"], undefined, approved)).resolves.toEqual({
      appliedCount: 0,
      failedCount: 0,
      alreadyHandledCount: 1,
    });
    expect(f.writes).toEqual(["lst_1 17.99 USD"]);
  });

  it("sends nothing for a request made before the price was applied, although it is suggested again", async () => {
    const f = setup();
    await f.suggest(suggestion());
    const approved = f.shown("rec_active");
    const requestedAt = new Date().toISOString();
    await f.run("job_1", ["rec_active"], requestedAt, approved, requestedAt);
    f.edit("lst_1", { price: "20.00" });
    await f.suggest(suggestion({ marketPriceAmount: 18.5 }));

    // Another request that was queued next to it, and then a second run of the first.
    const later = new Date(Date.now() + 1_000).toISOString();
    await expect(f.run("job_2", ["rec_active"], later, approved, requestedAt)).resolves.toEqual({
      appliedCount: 0,
      failedCount: 0,
      alreadyHandledCount: 1,
    });
    await expect(f.run("job_1", ["rec_active"], requestedAt, approved, requestedAt)).resolves.toEqual({
      appliedCount: 1,
      failedCount: 0,
    });
    expect(f.writes).toEqual(["lst_1 17.99 USD"]);
    expect(f.state("rec_active").status).toBe("proposed");

    // A request made since then is a new decision.
    await expect(f.run("job_3", ["rec_active"], later, undefined, later)).resolves.toEqual({
      appliedCount: 1,
      failedCount: 0,
    });
  });

  it("does not send an unrecorded price again under a later request", async () => {
    const f = setup();
    await f.suggest(suggestion());
    f.appends.conflicts = 3;
    await f.apply("job_1", "rec_active");
    f.edit("lst_1", { price: "25.00" });
    await expect(f.apply("job_2", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.listings.get("lst_1")?.price).toBe("25.00");
    expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: changed });
  });

  it.each(["active-listing-price-update", "draft-listing-price-update"] as const)(
    "does not apply an %s over a price the seller set while the request was queued",
    async (actionType) => {
      const f = setup();
      await f.suggest(suggestion({ actionType }));
      f.edit("lst_1", { price: "25.00" });
      await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
      expect(f.priceCalls).toEqual([]);
      expect(f.listings.get("lst_1")?.price).toBe("25.00");
      expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: changed });
    },
  );

  it("does not apply over a price the seller set after the listing was read", async () => {
    const f = setup();
    await f.suggest(suggestion());
    f.beforePrices.push(() => f.edit("lst_1", { price: "25.00" }));
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.writes).toEqual([]);
    expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: changed });
  });

  it("applies over a listing that changed in another way after it was read, and sends only that one again", async () => {
    const f = setup({ lst_1: "20.00", lst_2: "20.00" });
    await f.suggest(suggestion());
    await f.suggest(suggestion({ recommendationId: "rec_other", listingId: "lst_2" }));
    f.beforePrices.push(() => f.edit("lst_1", { quantity: 2 }));
    await expect(f.apply("job_1", "rec_active", "rec_other")).resolves.toEqual({ appliedCount: 2, failedCount: 0 });
    expect(
      f.priceCalls.map(({ updates }) => updates.map(({ listingId, expectedVersion }) => [listingId, expectedVersion])),
    ).toEqual([
      [
        ["lst_1", 1],
        ["lst_2", 1],
      ],
      [["lst_1", 2]],
    ]);
  });

  it("stops after three tries when the listing changes each time", async () => {
    const f = setup();
    await f.suggest(suggestion());
    for (let quantity = 2; quantity < 12; quantity += 1) f.beforePrices.push(() => f.edit("lst_1", { quantity }));
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({
      appliedCount: 0,
      failedCount: 0,
      unconfirmedRecommendationIds: ["rec_active"],
    });
    expect(f.priceCalls).toHaveLength(3);
    expect(f.unconfirmed).toEqual([expect.objectContaining({ message: expect.stringContaining("lst_1 changed") })]);
    expect(f.state("rec_active")).toMatchObject({ status: "proposed", lastError: null });
  });

  it("refuses a listing that is gone", async () => {
    const f = setup();
    await f.suggest(suggestion());
    Object.assign(f.gateway, { readListing: async () => null });
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.priceCalls).toEqual([]);
    expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: "Listing not found." });
  });

  it("does not apply an older suggestion by itself after a newer one", async () => {
    const f = setup();
    await f.suggest(suggestion());
    await f.suggest(
      suggestion({
        recommendationId: "rec_newer",
        actionType: "draft-listing-price-update",
        recommendedListAmount: 14.99,
        observedAt: "2026-12-02T00:00:00.000Z",
      }),
    );
    await f.apply("job_1", "rec_active", "rec_newer");
    await expect(f.apply("job_2", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.listings.get("lst_1")?.price).toBe("14.99");
    expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: changed });
  });

  it("does not count the same amount in another currency as applied", async () => {
    const f = setup({ lst_1: "17.99" });
    await f.suggest(suggestion());
    f.edit("lst_1", { currency: "CAD" });
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.writes).toEqual([]);
    expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: changed });
  });

  it("keeps Marketplace's reason when the same request runs again", async () => {
    const f = setup();
    await f.suggest(suggestion());
    f.refusals.set("lst_1", "Listing not ready.");
    f.appends.conflicts = 3;
    await f.apply("job_1", "rec_active");
    expect(f.state("rec_active").status).toBe("proposed");
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: "Listing not ready." });
  });

  it("creates another draft when more stock is suggested after the first", async () => {
    const f = setup();
    await f.suggest(draftSuggestion());
    await f.apply("job_1", "rec_create");
    const first = f.state("rec_create").appliedListingId!;
    await f.suggest(draftSuggestion({ marketPriceAmount: 15, recommendedListAmount: 14.99, quantityCap: 2 }));
    await expect(f.apply("job_2", "rec_create")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
    const second = f.state("rec_create").appliedListingId!;
    expect(f.listings.get(first)).toMatchObject({ price: "17.99", quantity: 1 });
    expect(f.listings.get(second)).toMatchObject({ price: "14.99", quantity: 2 });
  });

  it("does not create a second draft while the feed still shows an applied suggestion", async () => {
    const f = setup();
    await f.suggest(draftSuggestion());
    await f.apply("job_1", "rec_create");
    f.staleStatuses.set("rec_create", "proposed");
    await expect(f.apply("job_2", "rec_create")).resolves.toEqual({
      appliedCount: 0,
      failedCount: 0,
      alreadyHandledCount: 1,
    });
    expect(f.createCalls).toHaveLength(1);
  });

  it("applies a draft an earlier run created without sending anything", async () => {
    const f = setup();
    await f.suggest(draftSuggestion());
    f.appends.conflicts = 3;
    await f.apply("job_1", "rec_create");
    await expect(f.apply("job_2", "rec_create")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
    expect(f.createCalls).toHaveLength(1);
  });

  it.each([
    [
      "has another price",
      { price: "30.00", currency: "USD", status: "draft", quantity: 1 },
      "This item already has a listing with a different price or quantity. Change that listing instead.",
    ],
    [
      "has another quantity",
      { price: "17.99", currency: "USD", status: "draft", quantity: 4 },
      "This item already has a listing with a different price or quantity. Change that listing instead.",
    ],
    [
      "was withdrawn",
      { price: "17.99", currency: "USD", status: "withdrawn", quantity: 1 },
      "The listing made from this recommendation was withdrawn. To sell this item, create a new listing.",
    ],
  ] as const)("does not report a draft that %s", async (_case, existing, lastError) => {
    const f = setup();
    await f.suggest(draftSuggestion());
    f.listings.set("lst_pricing_rec_create", { ...existing, version: 1 });
    await expect(f.apply("job_1", "rec_create")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.state("rec_create")).toMatchObject({ status: "failed", lastError });
    expect(f.createCalls).toEqual([]);
  });

  describe("with the price the seller approved", () => {
    const refused = { appliedCount: 0, failedCount: 1 };
    const suggestionChanged = "The suggested price has changed. Check it, then apply it again.";
    const notShown = "Check the suggested price, then apply it again.";

    it("does not send a price that was suggested after the page was loaded", async () => {
      const f = setup();
      await f.suggest(suggestion());
      const approved = f.shown("rec_active");
      await f.suggest(suggestion({ marketPriceAmount: 5, recommendedListAmount: 4.99 }));
      await expect(f.run("job_1", ["rec_active"], undefined, approved)).resolves.toEqual(refused);
      expect(f.priceCalls).toEqual([]);
      expect(f.listings.get("lst_1")?.price).toBe("20.00");
      expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: suggestionChanged });

      await expect(f.apply("job_2", "rec_active")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
      expect(f.listings.get("lst_1")?.price).toBe("4.99");
    });

    it("does not send the same suggestion over a listing price the page did not show", async () => {
      const f = setup();
      await f.suggest(suggestion());
      const approved = f.shown("rec_active");
      f.edit("lst_1", { price: "25.00" });
      await f.suggest(suggestion({ currentPriceAmount: 25 }));
      await expect(f.run("job_1", ["rec_active"], undefined, approved)).resolves.toEqual(refused);
      expect(f.priceCalls).toEqual([]);
      expect(f.listings.get("lst_1")?.price).toBe("25.00");
      expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: changed });

      // The page now shows both prices, so the seller can decide again.
      await expect(f.apply("job_2", "rec_active")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
    });

    it("sends nothing for an update that does not say which listing price was shown", async () => {
      const f = setup();
      await f.suggest(suggestion());
      const approved = f.shown("rec_active").map((price) => ({ ...price, currentPriceAmount: null }));
      await expect(f.run("job_1", ["rec_active"], undefined, approved)).resolves.toEqual(refused);
      expect(f.priceCalls).toEqual([]);
    });

    it("judges the suggestion as it is now while the feed still shows the one before", async () => {
      const f = setup();
      await f.suggest(suggestion());
      const approved = f.shown("rec_active");
      f.staleRows.set("rec_active", f.state("rec_active"));
      await f.suggest(suggestion({ marketPriceAmount: 5, recommendedListAmount: 4.99 }));
      await expect(f.run("job_1", ["rec_active"], undefined, approved)).resolves.toEqual(refused);
      expect(f.writes).toEqual([]);
      expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: suggestionChanged });
    });

    it("does not take the same amount in another currency as approved", async () => {
      const f = setup();
      await f.suggest(suggestion());
      const approved = f.shown("rec_active").map((price) => ({ ...price, priceCurrencyCode: "CAD" }));
      await expect(f.run("job_1", ["rec_active"], undefined, approved)).resolves.toEqual(refused);
      expect(f.priceCalls).toEqual([]);
      expect(f.state("rec_active").lastError).toBe(suggestionChanged);
    });

    it("does not create a draft at a price that was suggested after the page was loaded", async () => {
      const f = setup();
      await f.suggest(draftSuggestion());
      const approved = f.shown("rec_create");
      await f.suggest(draftSuggestion({ marketPriceAmount: 5, recommendedListAmount: 4.99 }));
      await expect(f.run("job_1", ["rec_create"], undefined, approved)).resolves.toEqual(refused);
      expect(f.createCalls).toEqual([]);
      expect(f.state("rec_create").lastError).toBe(suggestionChanged);
    });

    it("does not send the next suggestion when the request runs again", async () => {
      const f = setup();
      await f.suggest(suggestion());
      const approved = f.shown("rec_active");
      f.appends.conflicts = 3;
      await f.run("job_1", ["rec_active"], undefined, approved);
      await f.suggest(suggestion({ marketPriceAmount: 5, currentPriceAmount: 17.99, recommendedListAmount: 4.99 }));
      await expect(f.run("job_1", ["rec_active"], undefined, approved)).resolves.toEqual(refused);
      expect(f.writes).toEqual(["lst_1 17.99 USD"]);
    });

    it("sends nothing for a request that does not say which price was shown", async () => {
      const f = setup();
      await f.suggest(suggestion());
      await f.suggest(draftSuggestion());
      await expect(f.run("job_1", ["rec_active", "rec_create"], undefined, [])).resolves.toEqual({
        appliedCount: 0,
        failedCount: 2,
      });
      expect(f.priceCalls).toEqual([]);
      expect(f.createCalls).toEqual([]);
      expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: notShown });
      expect(f.state("rec_create")).toMatchObject({ status: "failed", lastError: notShown });
    });

    it("counts a price such a request already applied", async () => {
      const f = setup({ lst_1: "17.99" });
      await f.suggest(suggestion());
      await expect(f.run("job_1", ["rec_active"], undefined, [])).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
      expect(f.priceCalls).toEqual([]);
    });
  });

  describe("with two suggestions for one listing", () => {
    const older = suggestion();
    const newer = suggestion({
      recommendationId: "rec_newer",
      actionType: "draft-listing-price-update",
      recommendedListAmount: 14.99,
      observedAt: "2026-12-02T00:00:00.000Z",
    });
    const notUsed = "Another recommendation for this listing is newer, so this one was not used.";

    it.each([
      ["older first", ["rec_active", "rec_newer"]],
      ["newer first", ["rec_newer", "rec_active"]],
    ])("applies the newer one and says so on the older, %s", async (_case, selection) => {
      const f = setup();
      await f.suggest(older);
      await f.suggest(newer);
      await expect(f.apply("job_1", ...selection)).resolves.toEqual({ appliedCount: 1, failedCount: 1 });
      expect(f.writes).toEqual(["lst_1 14.99 USD"]);
      expect(f.state("rec_newer")).toMatchObject({ status: "applied", appliedListingId: "lst_1" });
      expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: notUsed });

      // A second run finds the newer one applied and still does not send the older price.
      await f.apply("job_1", ...selection);
      expect(f.writes).toEqual(["lst_1 14.99 USD"]);
    });

    it("goes by which was suggested last, not by the time it carries", async () => {
      const f = setup();
      await f.suggest(newer);
      await f.suggest(older);
      await expect(f.apply("job_1", "rec_active", "rec_newer")).resolves.toEqual({ appliedCount: 1, failedCount: 1 });
      expect(f.writes).toEqual(["lst_1 17.99 USD"]);
      expect(f.state("rec_newer").lastError).toBe(notUsed);
    });

    it("counts a published price as the newest suggestion", async () => {
      const f = setup();
      await f.suggest(older);
      await f.suggest(newer);
      await f.publish("rec_active", 16.5);
      await expect(f.apply("job_1", "rec_active", "rec_newer")).resolves.toEqual({ appliedCount: 1, failedCount: 1 });
      expect(f.writes).toEqual(["lst_1 16.50 USD"]);
      expect(f.state("rec_newer").lastError).toBe(notUsed);
    });

    it("does not take a refusal or a market reading for a newer suggestion", async () => {
      const f = setup();
      await f.suggest(older);
      await f.suggest(newer);
      f.refusals.set("lst_1", "Listing not ready.");
      await f.apply("job_1", "rec_active");
      f.refusals.clear();
      await expect(f.apply("job_2", "rec_active", "rec_newer")).resolves.toEqual({ appliedCount: 1, failedCount: 1 });
      expect(f.writes).toEqual(["lst_1 14.99 USD"]);
    });

    it.each(["rec_active", "rec_newer"])("sends neither when it cannot tell which is newer: %s", async (unreadable) => {
      const f = setup();
      await f.suggest(older);
      await f.suggest(newer);
      f.unreadable.add(unreadable);
      await expect(f.apply("job_1", "rec_active", "rec_newer")).resolves.toEqual({
        appliedCount: 0,
        failedCount: 0,
        unconfirmedRecommendationIds: ["rec_active", "rec_newer"],
      });
      expect(f.priceCalls).toEqual([]);
    });

    it("uses only the newer one when they suggest the same price", async () => {
      const f = setup();
      await f.suggest(older);
      await f.suggest({ ...newer, recommendedListAmount: 17.99 });
      await expect(f.apply("job_1", "rec_active", "rec_newer")).resolves.toEqual({ appliedCount: 1, failedCount: 1 });
      expect(f.writes).toEqual(["lst_1 17.99 USD"]);
      expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: notUsed });
    });

    it("does not send the older one when the worker stopped after marking the newer one", async () => {
      const f = setup();
      await f.suggest(older);
      await f.suggest(newer);
      await f.run("job_1", ["rec_newer"]);
      // Even at the price the older one was made against.
      f.edit("lst_1", { price: "20.00" });
      await f.apply("job_1", "rec_active", "rec_newer");
      expect(f.listings.get("lst_1")?.price).toBe("20.00");
      expect(f.state("rec_newer").status).toBe("applied");
      expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: notUsed });
    });

    it("does not fall back to the older one when the newer one was dismissed since", async () => {
      const f = setup();
      await f.suggest(older);
      await f.suggest(newer);
      const approved = f.shown("rec_active", "rec_newer");
      await f.dismiss("rec_newer");
      await expect(f.run("job_1", ["rec_active", "rec_newer"], undefined, approved)).resolves.toEqual({
        appliedCount: 0,
        failedCount: 1,
        alreadyHandledCount: 1,
      });
      expect(f.writes).toEqual([]);
      expect(f.state("rec_active").lastError).toBe(notUsed);
    });

    it("does not fall back to the older one when the newer price is not the one approved", async () => {
      const f = setup();
      await f.suggest(older);
      await f.suggest(newer);
      const approved = f.shown("rec_active", "rec_newer");
      await f.suggest({ ...newer, recommendedListAmount: 4.99, observedAt: "2026-12-03T00:00:00.000Z" });
      await expect(f.run("job_1", ["rec_active", "rec_newer"], undefined, approved)).resolves.toEqual({
        appliedCount: 0,
        failedCount: 2,
      });
      expect(f.writes).toEqual([]);
    });

    it.each([[["rec_active", "rec_newer"]], [["rec_newer", "rec_active"]]])(
      "picks the same one on every run when both are from one moment, read as %j",
      async (selection) => {
        const f = setup();
        await f.suggest(older);
        await f.suggest({ ...newer, observedAt: older.observedAt });
        await f.apply("job_1", ...selection);
        expect(f.writes).toEqual(["lst_1 14.99 USD"]);
      },
    );

    it("keeps the refusal of the newer one on that row", async () => {
      const f = setup();
      await f.suggest(older);
      await f.suggest(newer);
      f.refusals.set("lst_1", "Listing not ready.");
      await expect(f.apply("job_1", "rec_active", "rec_newer")).resolves.toEqual({ appliedCount: 0, failedCount: 2 });
      expect(f.state("rec_newer").lastError).toBe("Listing not ready.");
      expect(f.state("rec_active").lastError).toBe(notUsed);
    });
  });

  describe("when the outcome is not a plain yes", () => {
    const unconfirmed = (...unconfirmedRecommendationIds: string[]) => ({
      appliedCount: 0,
      failedCount: 0,
      unconfirmedRecommendationIds,
    });
    const applied = { appliedCount: 1, failedCount: 0 };
    const passing = () => new Error("Connection reset.");

    it("says why on the row when another price was suggested before the refusal was recorded", async () => {
      const f = setup();
      await f.suggest(suggestion());
      f.refusals.set("lst_1", "Listing not ready.");
      f.appends.before = () => f.suggest(suggestion({ marketPriceAmount: 15, recommendedListAmount: 14.99 }));
      await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
      expect(f.state("rec_active")).toMatchObject({
        status: "failed",
        recommendedListAmount: 14.99,
        lastError: "The suggested price has changed. Check it, then apply it again.",
      });
    });

    it.each(["applied", "dismissed"] as const)(
      "does not count a refusal for a recommendation that was %s meanwhile",
      async (status) => {
        const f = setup();
        await f.suggest(suggestion());
        f.refusals.set("lst_1", "Listing not ready.");
        f.appends.before = () =>
          status === "applied" ? f.markApplied("rec_active", "lst_1") : f.dismiss("rec_active");
        await expect(f.apply("job_1", "rec_active")).resolves.toEqual({
          appliedCount: 0,
          failedCount: 0,
          alreadyHandledCount: 1,
        });
        expect(f.state("rec_active").status).toBe(status);
      },
    );

    it.each(["bulk", "read"] as const)(
      "leaves a price ready to apply again after a passing %s failure",
      async (port) => {
        const f = setup();
        await f.suggest(suggestion());
        f.failures[port] = passing();
        await expect(f.apply("job_1", "rec_active")).resolves.toEqual(unconfirmed("rec_active"));
        expect(f.state("rec_active")).toMatchObject({ status: "proposed", lastError: null });
        await expect(f.apply("job_2", "rec_active")).resolves.toEqual(applied);
      },
    );

    it("leaves a draft ready to apply again after a passing failure", async () => {
      const f = setup();
      await f.suggest(draftSuggestion());
      f.failures.create = passing();
      await expect(f.apply("job_1", "rec_create")).resolves.toEqual(unconfirmed("rec_create"));
      expect(f.state("rec_create")).toMatchObject({ status: "proposed", lastError: null });
      await expect(f.apply("job_2", "rec_create")).resolves.toEqual(applied);
    });

    it("records Marketplace's reason when it refuses a draft", async () => {
      const f = setup();
      await f.suggest(draftSuggestion());
      f.failures.create = new PricingListingRefusedError("Inventory item not found.");
      await expect(f.apply("job_1", "rec_create")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
      expect(f.state("rec_create")).toMatchObject({ status: "failed", lastError: "Inventory item not found." });
    });

    it("counts a price that was applied although its answer was lost", async () => {
      const f = setup();
      await f.suggest(suggestion());
      f.failures.answer = passing();
      await expect(f.apply("job_1", "rec_active")).resolves.toEqual(applied);
      expect(f.writes).toEqual(["lst_1 17.99 USD"]);
    });

    it("leaves only the listing it could not read unconfirmed", async () => {
      const f = setup({ lst_1: "20.00", lst_2: "20.00" });
      await f.suggest(suggestion());
      await f.suggest(suggestion({ recommendationId: "rec_other", listingId: "lst_2" }));
      f.failures.read = passing();
      await expect(f.apply("job_1", "rec_active", "rec_other")).resolves.toEqual({
        ...unconfirmed("rec_active"),
        appliedCount: 1,
      });
      expect(f.writes).toHaveLength(1);
    });

    it("counts a listing that already has the price as applied and sends nothing", async () => {
      const f = setup({ lst_1: "17.99" });
      await f.suggest(suggestion());
      await expect(f.apply("job_1", "rec_active")).resolves.toEqual(applied);
      expect(f.priceCalls).toEqual([]);
    });

    it("records an applied price after a passing lock on the recommendation", async () => {
      const f = setup();
      await f.suggest(suggestion());
      f.appends.conflicts = 2;
      await expect(f.apply("job_1", "rec_active")).resolves.toEqual(applied);
      expect(f.state("rec_active")).toMatchObject({ status: "applied", lastError: null });
    });

    it("keeps a newer price ready to apply when it arrives while the earlier one is applied", async () => {
      const f = setup();
      await f.suggest(suggestion());
      f.appends.before = () => f.suggest(suggestion({ marketPriceAmount: 15, recommendedListAmount: 14.99 }));
      await expect(f.apply("job_1", "rec_active")).resolves.toEqual(applied);
      expect(f.listings.get("lst_1")?.price).toBe("17.99");
      expect(f.state("rec_active")).toMatchObject({ status: "proposed", recommendedListAmount: 14.99 });
    });
  });

  it.each([
    [{ appliedCount: 1, failedCount: 0 }, "1 recommendation applied."],
    [{ appliedCount: 3, failedCount: 0 }, "3 recommendations applied."],
    [
      { appliedCount: 2, failedCount: 1, unconfirmedRecommendationIds: ["rec_1"] },
      "2 recommendations applied. 1 wasn't applied. The reason is next to it. 1 couldn't be confirmed. Check its price, then try again.",
    ],
    [
      { appliedCount: 0, failedCount: 2, unconfirmedRecommendationIds: ["rec_1", "rec_2"] },
      "2 weren't applied. The reason is next to each one. 2 couldn't be confirmed. Check their prices, then try again.",
    ],
    [
      { appliedCount: 1, failedCount: 0, alreadyHandledCount: 1 },
      "1 recommendation applied. 1 was already applied or dismissed.",
    ],
    [
      { appliedCount: 0, failedCount: 1, alreadyHandledCount: 2 },
      "1 wasn't applied. The reason is next to it. 2 were already applied or dismissed.",
    ],
    [
      { appliedCount: 0, failedCount: 0, alreadyHandledCount: 1 },
      "Nothing to apply. 1 was already applied or dismissed.",
    ],
    [{ appliedCount: 0, failedCount: 0 }, "Nothing to apply."],
  ])("says what happened to each recommendation: %j", (result, message) => {
    expect(appliedRecommendationsMessage(result)).toBe(message);
  });
});
