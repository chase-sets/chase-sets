import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCommercialTermsResolver,
  createNoopCommercialTermsResolver,
  type CommercialTermsResolver,
} from "@chase-sets/commercial-terms/server";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { listingTestCommand } from "../tests/listing-attempt-test-support";
import { createMarketplaceListingRuntime, listingCommandRefusal } from "./runtime";

const accountId = "acc_seller";
const context = {
  tenantId: "tnt_marketplace" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: accountId as never },
};
const UNKNOWN = "The target's outcome is unknown; retry the batch.";
const TERMS_REFUSED =
  "We couldn't work out the sales fee for this price, so nothing was changed. Check the price or contact support.";
const connectionFaults = ["timeout exceeded when trying to connect", "Connection terminated unexpectedly"];

const supplyRow = {
  item_id: "inv_1",
  account_id: accountId,
  catalog_catalog_item_id: "cat_1",
  product_id: "cat_1::",
  item_title: "Charizard",
  item_subtitle: null,
  selected_options: [],
  product_summary: null,
  product_measure_snapshot: {
    catalogItemId: "cat_1",
    productId: "cat_1::",
    selectedOptions: [],
    measureVersion: "pm_test_v1",
    unitLengthInches: 3.5,
    unitWidthInches: 2.5,
    unitHeightInches: 0.01,
    unitWeightOunces: 0.1,
    physicalFlags: ["bendable"],
    stackBehavior: "stackable-thickness",
    source: "profile",
    confidence: "measured",
  },
  storage_location_name: "North shelf",
  ship_from_code: "CHI",
  ship_from_address: {
    name: "Seller Shipping",
    company: null,
    line1: "1 Warehouse Way",
    line2: null,
    city: "Chicago",
    state: "IL",
    postalCode: "60601",
    country: "US",
    phone: "3125550100",
    email: "shipping@example.com",
  },
  available_quantity: 10,
};

function runtimeOver(
  eventStore: EventStore,
  options: Readonly<{
    terms?: CommercialTermsResolver;
    evaluate?: () => Promise<never>;
  }> = {},
) {
  return createMarketplaceListingRuntime({
    eventStore,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    db: {
      query: async (sql: string) => ({
        rows: sql.includes("FROM marketplace_supply_items AS item") ? [supplyRow] : [],
      }),
    } as never,
    commercialTermsResolver: options.terms ?? createNoopCommercialTermsResolver(),
    ...(options.evaluate ? { listingEvidencePolicyEvaluator: { evaluate: options.evaluate } } : {}),
  });
}

function draft(listingId: string, overrides: Record<string, unknown> = {}) {
  return listingTestCommand("listing.create", {
    accountId: accountId as never,
    inventoryItemId: "inv_1",
    priceAmount: "20.00",
    priceCurrencyCode: "USD",
    quantityCap: 1,
    listingIdOverride: listingId as never,
    ...overrides,
  });
}

function price(listingId: string, priceAmount: string, extra: Record<string, unknown> = {}) {
  return listingTestCommand("listing.update-price", { listingId, priceAmount, priceCurrencyCode: "USD", ...extra });
}

/** The same Listings with one store method failing the way a lost database connection does. */
function storeFailing(eventStore: EventStore, method: keyof EventStore, message: string): EventStore {
  return { ...eventStore, [method]: async () => Promise.reject(new Error(message)) };
}

const missingTerms = createCommercialTermsResolver({
  db: { query: async () => ({ rows: [] }) } as never,
  accountSource: { getAccount: async () => null },
});

describe("what a Listing command tells the seller when it fails", () => {
  let warned: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warned.mockRestore();
  });

  describe.each(connectionFaults)("a database fault: %s", (fault) => {
    it.each([
      ["resolving terms", (store: EventStore) => runtimeOver(store, { terms: termsFailing(fault) })],
      ["reading the Listing", (store: EventStore) => runtimeOver(storeFailing(store, "readStream", fault))],
      [
        "writing the price",
        (store: EventStore) => runtimeOver(storeFailing(store, "appendToStreamsIndependently", fault)),
      ],
    ])("is unknown and logged, not a reason, while %s", async (_step, failing) => {
      const { eventStore } = createInMemoryEventStore();
      await runtimeOver(eventStore).createListing(draft("lst_1"), context);

      const [outcome] = await failing(eventStore).applyBulkListingPriceUpdates(
        { accountId, updates: [price("lst_1", "25.00")] },
        context,
      );

      expect(outcome).toEqual({ listingId: "lst_1", outcome: "unknown", version: 0, message: UNKNOWN });
      expect(loggedMessages(warned)).toContain(fault);
    });

    it("is unknown for a Listing in a pause batch", async () => {
      const { eventStore } = createInMemoryEventStore();
      await runtimeOver(eventStore).createListing(draft("lst_1"), context);
      const reads = { ...eventStore };
      reads.readStream = async (input) => {
        if (input.streamId === "marketplace.listing-lst_1") throw new Error(fault);
        return eventStore.readStream(input);
      };

      const result = await runtimeOver(reads).applyListingBatch(
        { accountId, batchId: "synthetic_pause_batch_identity_0001", family: "listing.pause", listingIds: ["lst_1"] },
        context,
      );

      expect(result.items).toEqual([{ targetId: "lst_1", outcome: "unknown", version: 0, message: UNKNOWN }]);
      expect(loggedMessages(warned)).toContain(fault);
    });

    it("is no refusal of a draft whose evidence policy could not be read", async () => {
      const { eventStore } = createInMemoryEventStore();
      const runtime = runtimeOver(eventStore, { evaluate: async () => Promise.reject(new Error(fault)) });

      const failure = await runtime.createListing(draft("lst_1"), context).catch((error: unknown) => error);

      expect(listingCommandRefusal(failure)).toBeNull();
      expect(failure).toMatchObject({ cause: { message: fault } });
    });
  });

  it("still gives the reason when a Listing rule or a check before the write refuses it", async () => {
    const { eventStore } = createInMemoryEventStore();
    const runtime = runtimeOver(eventStore);
    await runtime.createListing(draft("lst_1"), context);

    const scope = await runtime
      .createListing(draft("lst_1", { publicationScope: "channel-only" }), context)
      .catch((error: unknown) => error);
    expect(listingCommandRefusal(scope)).toBe("Listing publication scope cannot change.");

    const outcomes = await runtime.applyBulkListingPriceUpdates(
      { accountId, updates: [price("lst_absent", "25.00")] },
      context,
    );
    expect(outcomes).toEqual([
      { listingId: "lst_absent", outcome: "error", version: 0, message: "Listing not found." },
    ]);
    expect(warned).not.toHaveBeenCalled();
  });

  it("says the sales fee could not be worked out when the account has no commercial terms", async () => {
    const { eventStore } = createInMemoryEventStore();
    await runtimeOver(eventStore).createListing(draft("lst_1"), context);
    const runtime = runtimeOver(eventStore, { terms: missingTerms });

    const outcomes = await runtime.applyBulkListingPriceUpdates(
      { accountId, updates: [price("lst_1", "25.00")] },
      context,
    );
    expect(outcomes).toEqual([{ listingId: "lst_1", outcome: "error", version: 0, message: TERMS_REFUSED }]);

    const failure = await runtime.createListing(draft("lst_2"), context).catch((error: unknown) => error);
    expect(listingCommandRefusal(failure)).toBe(TERMS_REFUSED);
    expect((await runtime.loadListingState("lst_1")).priceAmount).toBe("20.00");
    // The cause names the account, so it is kept for operators.
    expect(loggedMessages(warned)).toContain("Account acc_seller is not available for commercial terms.");
  });
});

describe("a price update that names the version it was decided on", () => {
  it("reads only the seller's own Listing with its version", async () => {
    const { eventStore } = createInMemoryEventStore();
    const runtime = runtimeOver(eventStore);
    await runtime.createListing(draft("lst_1"), context);
    await runtime.applyBulkListingPriceUpdates({ accountId, updates: [price("lst_1", "25.00")] }, context);

    expect(await runtime.loadOwnedListing({ listingId: "lst_1", accountId })).toMatchObject({
      state: { listingId: "lst_1", priceAmount: "25.00", priceCurrencyCode: "USD" },
      version: 2,
    });
    expect(await runtime.loadOwnedListing({ listingId: "lst_1", accountId: "acc_other" })).toBeNull();
    expect(await runtime.loadOwnedListing({ listingId: "lst_absent", accountId })).toBeNull();
  });

  it("applies once without a batch id and never replaces a price set since", async () => {
    const { eventStore } = createInMemoryEventStore();
    const runtime = runtimeOver(eventStore);
    await runtime.createListing(draft("lst_1"), context);
    const recommended = price("lst_1", "25.00", { expectedVersion: 1 });
    const send = (update: typeof recommended) =>
      runtime.applyBulkListingPriceUpdates({ accountId, updates: [update] }, context);

    expect(await send(recommended)).toEqual([{ listingId: "lst_1", outcome: "applied", version: 2 }]);
    await runtime.updateListingPrice({ ...price("lst_1", "31.00"), accountId }, context);

    // Its own receipt answers with the version of that first write.
    expect(await send(recommended)).toEqual([{ listingId: "lst_1", outcome: "applied", version: 2 }]);
    expect(await send(price("lst_1", "25.00", { expectedVersion: 2 }))).toMatchObject([{ outcome: "conflict" }]);
    expect((await runtime.loadListingState("lst_1")).priceAmount).toBe("31.00");
  });

  it("gives the same refusal reason each time the same update is sent", async () => {
    const { eventStore } = createInMemoryEventStore();
    const runtime = runtimeOver(eventStore);
    await runtime.createListing(draft("lst_1"), context);
    await runtime.withdrawListing(
      listingTestCommand("listing.withdraw", { accountId, listingId: "lst_1" }) as never,
      context,
    );
    const update = price("lst_1", "25.00", { expectedVersion: 2 });

    const [first] = await runtime.applyBulkListingPriceUpdates({ accountId, updates: [update] }, context);
    const [again] = await runtime.applyBulkListingPriceUpdates({ accountId, updates: [update] }, context);

    expect(first).toMatchObject({ outcome: "error", message: expect.stringMatching(/withdrawn/i) });
    expect(again).toEqual(first);
  });
});

function termsFailing(message: string): CommercialTermsResolver {
  return {
    ...createNoopCommercialTermsResolver(),
    openListingTermsSession: async () => Promise.reject(new Error(message)),
  };
}

function loggedMessages(warned: ReturnType<typeof vi.spyOn>): string[] {
  return warned.mock.calls.flatMap((call: unknown[]) =>
    call.flatMap((entry) => {
      const error = (entry as { error?: unknown } | null)?.error;
      return error instanceof Error
        ? [error.message, ...(error.cause instanceof Error ? [error.cause.message] : [])]
        : [];
    }),
  );
}
