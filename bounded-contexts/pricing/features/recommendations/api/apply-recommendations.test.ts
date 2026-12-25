import { describe, expect, it } from "vitest";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  evolvePricingRecommendation,
  initialPricingRecommendationState,
  type PricingRecommendationEvent,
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

type StandInListing = { price: string; currency: string; status: "draft" | "active" | "withdrawn"; quantity: number };

/**
 * Marketplace's rules for a keyed command, as its own tests prove them: a batch returns each target it has settled,
 * a key replays its first receipt on its target, and a changed request under a used key conflicts.
 */
function createMarketplaceStandIn(prices: Record<string, string>) {
  const listings = new Map<string, StandInListing>(
    Object.entries(prices).map(([id, price]) => [id, { price, currency: "USD", status: "active", quantity: 1 }]),
  );
  const receipts = new Map<string, string>();
  const batches = new Map<string, Map<string, { request: string; outcome: "applied" | "error" }>>();
  const refusals = new Map<string, string>();
  /** What the next call to a port throws, before it does anything. */
  const failures: { bulk?: Error; create?: Error; read?: Error } = {};
  const failNext = (port: keyof typeof failures) => {
    const error = failures[port];
    delete failures[port];
    if (error) throw error;
  };
  const writes: string[] = [];
  const priceCalls: Parameters<PricingMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0][] = [];
  const createCalls: Parameters<PricingMarketplaceListingGateway["createListing"]>[0][] = [];

  const gateway: PricingMarketplaceListingGateway = {
    applyBulkListingPriceUpdates: async (body) => {
      priceCalls.push(body);
      failNext("bulk");
      const batch = batches.get(body.batchId) ?? new Map();
      batches.set(body.batchId, batch);
      const items = body.updates.map((update): PricingMarketplaceListingOutcome => {
        const { listingId } = update;
        const request = `${update.priceAmount} ${update.priceCurrencyCode}`;
        const receiptKey = `${update.idempotencyKey} ${listingId}`;
        const listing = listings.get(listingId)!;
        const settled = batch.get(listingId);
        const replayed = { listingId, outcome: "applied", version: 2 } as const;
        if (settled && settled.request !== `${receiptKey} ${request}`)
          return { listingId, outcome: "conflict", version: 0, message: "Changed target." };
        if (settled) return settled.outcome === "applied" ? replayed : { listingId, outcome: "error", version: 0 };
        const receipt = receipts.get(receiptKey);
        if (receipt && receipt !== request)
          return { listingId, outcome: "conflict", version: 0, message: "Used attempt." };
        const refusal = refusals.get(listingId);
        const outcome = refusal ? ("error" as const) : ("applied" as const);
        batch.set(listingId, { request: `${receiptKey} ${request}`, outcome });
        if (refusal) return { listingId, outcome, version: 0, message: refusal };
        if (receipt) return replayed;
        receipts.set(receiptKey, request);
        listing.price = update.priceAmount;
        listing.currency = update.priceCurrencyCode;
        writes.push(`${listingId} ${request}`);
        return { listingId, outcome, version: 2 };
      });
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
          }
        : null;
    },
  };
  return { gateway, listings, refusals, failures, writes, priceCalls, createCalls };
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
  const eventStore: typeof memoryStore = {
    ...memoryStore,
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
  const state = (recommendationId: string) =>
    (streams.get(`pricing.recommendation-${recommendationId}`) ?? []).reduce(
      (current, event) =>
        evolvePricingRecommendation(current, {
          type: event.eventType,
          data: event.payload,
        } as unknown as PricingRecommendationEvent),
      initialPricingRecommendationState,
    );
  // The feed row each stream projects to, as the by-id read returns it.
  const db: PgQueryable = {
    query: async <T>(_sql: string, values?: readonly unknown[]) => ({
      rows: (values?.[1] as readonly string[]).map((id) => {
        const row = state(id);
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
          current_price_currency_code: "USD",
          recommended_list_amount: row.recommendedListAmount,
          quantity_cap: row.quantityCap,
          lowest_listing_price_amount: null,
          highest_offer_price_amount: null,
        };
      }) as T[],
    }),
  };
  const services = createPricingRecommendationRuntime({ eventStore, checkpointStore: {} as never, db });
  const marketplace = createMarketplaceStandIn(prices);
  return {
    ...marketplace,
    staleStatuses,
    appends,
    state,
    suggest: (command: ProposeRecommendationCommand) =>
      services.commandHandler({ streamId: `pricing.recommendation-${command.recommendationId}`, command, context }),
    apply: (requestId: string, ...recommendationIds: string[]) =>
      services.applyRecommendations(
        { accountId: "acc_1", requestId, recommendationIds, marketplaceListings: marketplace.gateway },
        context,
      ),
  };
}

describe("applying price recommendations", () => {
  it("sends a selection again when the seller asks again after a refusal", async () => {
    const f = setup();
    await f.suggest(suggestion());
    f.refusals.set("lst_1", "Listing not ready.");
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.state("rec_active")).toMatchObject({ status: "failed", lastError: "Listing not ready." });

    f.refusals.clear();
    await expect(f.apply("job_2", "rec_active")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
    expect(f.listings.get("lst_1")?.price).toBe("17.99");
    expect(f.priceCalls[1]!.batchId).not.toBe(f.priceCalls[0]!.batchId);
  });

  it("keeps one batch for every run of the same request", async () => {
    const f = setup({ lst_1: "20.00", lst_2: "20.00" });
    await f.suggest(suggestion());
    await f.suggest(suggestion({ recommendationId: "rec_other", listingId: "lst_2" }));
    f.refusals.set("lst_2", "Listing not ready.");
    await f.apply("job_1", "rec_active", "rec_other");
    // The applied row is no longer selected, so a second run of the job sends a smaller set.
    await f.apply("job_1", "rec_active", "rec_other");
    expect(f.priceCalls.map(({ updates }) => updates.length)).toEqual([2, 1]);
    expect(new Set(f.priceCalls.map(({ batchId }) => batchId)).size).toBe(1);
  });

  it("applies a later request at its new price", async () => {
    const f = setup();
    await f.suggest(suggestion());
    await f.apply("job_1", "rec_active");
    await f.suggest(suggestion({ marketPriceAmount: 15, recommendedListAmount: 14.99 }));
    await expect(f.apply("job_2", "rec_active")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
    expect(f.listings.get("lst_1")?.price).toBe("14.99");
  });

  it("sets an earlier price again when the seller asks for it after changing the listing", async () => {
    const f = setup();
    await f.suggest(suggestion());
    await f.apply("job_1", "rec_active");
    f.listings.get("lst_1")!.price = "25.00";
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
      unconfirmedCount: 1,
    });
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 1, failedCount: 0 });
    expect(f.writes).toEqual(["lst_1 17.99 USD"]);
    expect(new Set(f.priceCalls.map(({ updates }) => updates[0]!.idempotencyKey)).size).toBe(1);
  });

  it("does not report a price the seller has replaced since", async () => {
    const f = setup();
    await f.suggest(suggestion());
    f.appends.conflicts = 3;
    await f.apply("job_1", "rec_active");
    f.listings.get("lst_1")!.price = "25.00";
    await expect(f.apply("job_1", "rec_active")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.listings.get("lst_1")?.price).toBe("25.00");
    expect(f.state("rec_active")).toMatchObject({
      status: "failed",
      lastError: "This price was applied, but the listing's price has changed since.",
    });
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
    f.listings.set("lst_pricing_rec_create", { ...existing });
    await expect(f.apply("job_1", "rec_create")).resolves.toEqual({ appliedCount: 0, failedCount: 1 });
    expect(f.state("rec_create")).toMatchObject({ status: "failed", lastError });
  });

  describe("with two suggestions for one listing", () => {
    const older = suggestion();
    const newer = suggestion({
      recommendationId: "rec_newer",
      actionType: "draft-listing-price-update",
      recommendedListAmount: 14.99,
      observedAt: "2026-12-02T00:00:00.000Z",
    });
    const notUsed = "Another recommendation for this listing is newer, so only that one was used.";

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

    it("applies both when they suggest the same price", async () => {
      const f = setup();
      await f.suggest(older);
      await f.suggest({ ...newer, recommendedListAmount: 17.99 });
      await expect(f.apply("job_1", "rec_active", "rec_newer")).resolves.toEqual({ appliedCount: 2, failedCount: 0 });
      expect(f.writes).toEqual(["lst_1 17.99 USD"]);
    });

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
    const unconfirmed = { appliedCount: 0, failedCount: 0, unconfirmedCount: 1 };
    const applied = { appliedCount: 1, failedCount: 0 };
    const passing = () => new Error("Connection reset.");

    it.each(["bulk", "read"] as const)(
      "leaves a price ready to apply again after a passing %s failure",
      async (port) => {
        const f = setup();
        await f.suggest(suggestion());
        f.failures[port] = passing();
        await expect(f.apply("job_1", "rec_active")).resolves.toEqual(unconfirmed);
        expect(f.state("rec_active")).toMatchObject({ status: "proposed", lastError: null });
        await expect(f.apply("job_2", "rec_active")).resolves.toEqual(applied);
      },
    );

    it("leaves a draft ready to apply again after a passing failure", async () => {
      const f = setup();
      await f.suggest(draftSuggestion());
      f.failures.create = passing();
      await expect(f.apply("job_1", "rec_create")).resolves.toEqual(unconfirmed);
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

    it("leaves a price ready to apply again after a conflict", async () => {
      const f = setup();
      await f.suggest(suggestion());
      await f.apply("job_1", "rec_active");
      // The same request then finds another price, which Marketplace answers as a conflict.
      f.listings.get("lst_1")!.price = "25.00";
      await f.suggest(suggestion({ marketPriceAmount: 15, recommendedListAmount: 14.99 }));
      await expect(f.apply("job_1", "rec_active")).resolves.toEqual(unconfirmed);
      expect(f.state("rec_active")).toMatchObject({ status: "proposed", recommendedListAmount: 14.99 });
      expect(f.listings.get("lst_1")?.price).toBe("25.00");
    });

    it("counts a listing that already has the price as applied", async () => {
      const f = setup({ lst_1: "17.99" });
      await f.suggest(suggestion());
      f.refusals.set("lst_1", "Listing not ready.");
      await expect(f.apply("job_1", "rec_active")).resolves.toEqual(applied);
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
      { appliedCount: 2, failedCount: 1, unconfirmedCount: 1 },
      "2 recommendations applied. 1 wasn't applied. The reason is next to it. 1 couldn't be confirmed. Check its price, then try again.",
    ],
    [
      { appliedCount: 0, failedCount: 2, unconfirmedCount: 2 },
      "2 weren't applied. The reason is next to each one. 2 couldn't be confirmed. Check their prices, then try again.",
    ],
    [{ appliedCount: 0, failedCount: 0 }, "Nothing to apply. These recommendations were already applied or dismissed."],
  ])("says what happened to each recommendation: %j", (result, message) => {
    expect(appliedRecommendationsMessage(result)).toBe(message);
  });
});
