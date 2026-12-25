import { describe, expect, it } from "vitest";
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
  createPricingRecommendationRuntime,
  type PricingMarketplaceListingGateway,
  type PricingMarketplaceListingOutcome,
} from "./runtime";

const context: EventStoreContext = {
  tenantId: "tnt_1" as never,
  audit: { performedByUserId: "usr_1" as never, forAccountId: "acc_1" as never },
};

type StandInListing = { price: string; currency: string; status: "draft" | "active" | "withdrawn" };

/**
 * Marketplace's rules for a keyed command, as its own tests prove them: a batch returns each target it has settled,
 * a key replays its first receipt on its target, and a changed request under a used key conflicts.
 */
function createMarketplaceStandIn(prices: Record<string, string>) {
  const listings = new Map<string, StandInListing>(
    Object.entries(prices).map(([id, price]) => [id, { price, currency: "USD", status: "active" }]),
  );
  const receipts = new Map<string, string>();
  const batches = new Map<string, Map<string, { request: string; outcome: "applied" | "error" }>>();
  const refusals = new Map<string, string>();
  const priceCalls: Parameters<PricingMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0][] = [];
  const createCalls: Parameters<PricingMarketplaceListingGateway["createListing"]>[0][] = [];

  const gateway: PricingMarketplaceListingGateway = {
    applyBulkListingPriceUpdates: async (body) => {
      priceCalls.push(body);
      const batch = batches.get(body.batchId) ?? new Map();
      batches.set(body.batchId, batch);
      const items = body.updates.map((update): PricingMarketplaceListingOutcome => {
        const { listingId } = update;
        const request = `${update.priceAmount} ${update.priceCurrencyCode}`;
        const receiptKey = `${update.idempotencyKey} ${listingId}`;
        const listing = listings.get(listingId)!;
        const settled = batch.get(listingId);
        const replayed = () => ({
          listingId,
          outcome: "applied" as const,
          version: 2,
          ...(`${listing.price} ${listing.currency}` === request ? {} : { superseded: true as const }),
        });
        if (settled && settled.request !== `${receiptKey} ${request}`)
          return { listingId, outcome: "conflict", version: 0, message: "Changed target." };
        if (settled) return settled.outcome === "applied" ? replayed() : { listingId, outcome: "error", version: 0 };
        const receipt = receipts.get(receiptKey);
        if (receipt && receipt !== request)
          return { listingId, outcome: "conflict", version: 0, message: "Used attempt." };
        const refusal = refusals.get(listingId);
        const outcome = refusal ? ("error" as const) : ("applied" as const);
        batch.set(listingId, { request: `${receiptKey} ${request}`, outcome });
        if (refusal) return { listingId, outcome, version: 0, message: refusal };
        if (receipt) return replayed();
        receipts.set(receiptKey, request);
        listing.price = update.priceAmount;
        listing.currency = update.priceCurrencyCode;
        return { listingId, outcome, version: 2 };
      });
      return { items };
    },
    createListing: async (body) => {
      createCalls.push(body);
      const id = body.listingIdOverride!;
      const listing =
        listings.get(id) ??
        ({ price: body.priceAmount, currency: body.priceCurrencyCode, status: "draft" } satisfies StandInListing);
      listings.set(id, listing);
      return {
        id,
        listing_id: id,
        price_amount: listing.price,
        price_currency_code: listing.currency,
        status: listing.status,
      };
    },
  };
  return { gateway, listings, refusals, priceCalls, createCalls };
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
  const { eventStore, streams } = createInMemoryEventStore();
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
          status: row.status,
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
});
