import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { MarketplaceListingEvidenceIncompleteError, type MarketplaceListingServices } from "../../listings/api/runtime";
import { MarketplaceListingDomainError } from "../../listings/domain/listing-error";
import { UNLISTED_STOCK_PRICES_MAX, createUnlistedStockRuntime, type OpeningPrices } from "./runtime";

const context = { tenantId: "tnt_1", audit: { performedByUserId: "usr_1", forAccountId: "acc_seller" } } as never;

/** Stands in for the listing half of a confirmed review; the SQL itself is proved against PostgreSQL. */
function listingReview(items: readonly { id: string; attempts?: number }[], openingPrices: OpeningPrices | undefined) {
  const outcomes: unknown[][] = [];
  const statements: string[] = [];
  const db = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      statements.push(sql);
      if (sql.includes("available_at <= now()"))
        return {
          rows: [
            {
              account_id: "acc_seller",
              pricing_id: "pricing-1",
              status: "listing",
              after_item_id: "",
              event_context: context,
            },
          ],
        };
      if (sql.includes("item.attempts\n"))
        return {
          rows: items.map(({ id, attempts = 0 }) => ({
            inventory_item_id: id,
            price_amount: "4.99",
            price_currency_code: "USD",
            attempts,
          })),
        };
      if (sql.includes("SET outcome = $4")) outcomes.push([values[1], values[3], values[4], values[5], values[6]]);
      return { rows: [] };
    }),
  } as unknown as PgQueryable;
  const listings = {
    createListingForUnlistedStock: vi.fn<MarketplaceListingServices["createListingForUnlistedStock"]>(
      async ({ inventoryItemId }) => ({ listingId: `lst_${inventoryItemId}` as never, version: 1 }),
    ),
    publishListing: vi.fn(async () => ({}) as never),
    findListingIdsByInventoryItem: vi.fn<MarketplaceListingServices["findListingIdsByInventoryItem"]>(
      async (ids) => new Map(ids.map((id) => [id, [`lst_earlier_${id}`]])),
    ),
    loadListingState: vi.fn(async () => ({ status: "draft" }) as never),
  };
  return {
    db,
    listings,
    outcomes,
    statements,
    completes: () => statements.some((sql) => sql.includes("THEN 'completed'")),
    backsOff: () => statements.some((sql) => sql.includes("interval '30 seconds'")),
    runtime: createUnlistedStockRuntime({ db, listings, openingPrices }),
  };
}

const priced: OpeningPrices = async () => [];

describe("unlisted stock reviews", () => {
  it("leaves reviews to the host that can price them", async () => {
    const f = listingReview([{ id: "inv_one" }], undefined);
    expect(await f.runtime.run()).toBe(0);
    expect(f.db.query).not.toHaveBeenCalled();
  });

  it("puts each item on sale under one identity per item and pricing", async () => {
    const f = listingReview([{ id: "inv_one" }, { id: "inv_two" }], priced);
    expect(await f.runtime.run()).toBe(2);
    expect(f.outcomes).toEqual([
      ["inv_one", "listed", null, "lst_inv_one", 0],
      ["inv_two", "listed", null, "lst_inv_two", 0],
    ]);
    expect(f.completes()).toBe(true);
    const created = f.listings.createListingForUnlistedStock.mock.calls.map(([params]) => params);
    expect(created[0]).toMatchObject({ accountId: "acc_seller", priceAmount: "4.99", priceCurrencyCode: "USD" });
    expect(new Set(created.map((params) => params.idempotencyKey)).size).toBe(2);

    const again = listingReview([{ id: "inv_one" }, { id: "inv_two" }], priced);
    await again.runtime.run();
    expect(again.listings.createListingForUnlistedStock.mock.calls.map(([params]) => params.idempotencyKey)).toEqual(
      created.map((params) => params.idempotencyKey),
    );
  });

  it("records why Marketplace turned an item down and carries on with the rest", async () => {
    const f = listingReview([{ id: "inv_listed" }, { id: "inv_photos" }, { id: "inv_fine" }], priced);
    f.listings.createListingForUnlistedStock.mockImplementation(async ({ inventoryItemId }) => {
      if (inventoryItemId === "inv_listed") throw new MarketplaceListingDomainError("already-listed", "Listed.");
      return { listingId: `lst_${inventoryItemId}` as never, version: 1 };
    });
    f.listings.publishListing.mockImplementation(async (...args: unknown[]) => {
      if ((args[0] as { listingId: string }).listingId === "lst_inv_photos")
        throw new MarketplaceListingEvidenceIncompleteError({} as never);
      return {} as never;
    });
    await f.runtime.run();
    expect([...f.outcomes].sort()).toEqual([
      ["inv_fine", "listed", null, "lst_inv_fine", 0],
      ["inv_listed", "not-listed", "already-listed", null, 0],
      // The draft stays, so the seller can add the photos and publish it.
      ["inv_photos", "not-listed", "photos-required", "lst_inv_photos", 0],
    ]);
    expect(f.completes()).toBe(true);
  });

  it("looks for earlier Listings once for the whole page", async () => {
    const f = listingReview(
      Array.from({ length: 40 }, (_, index) => ({ id: `inv_${index}` })),
      priced,
    );
    expect(await f.runtime.run()).toBe(40);
    expect(f.listings.findListingIdsByInventoryItem).toHaveBeenCalledTimes(1);
    expect(f.listings.findListingIdsByInventoryItem.mock.calls[0]![0]).toHaveLength(40);
    expect(f.listings.createListingForUnlistedStock.mock.calls[7]![0]).toMatchObject({
      inventoryItemId: "inv_7",
      earlierListingIds: ["lst_earlier_inv_7"],
    });

    const none = listingReview([], priced);
    await none.runtime.run();
    expect(none.listings.findListingIdsByInventoryItem).not.toHaveBeenCalled();
    expect(none.completes()).toBe(true);
  });

  it.each(["active", "paused"])("leaves a draft the seller already made %s as it is", async (status) => {
    const f = listingReview([{ id: "inv_one" }], priced);
    f.listings.loadListingState.mockResolvedValue({ status } as never);
    await f.runtime.run();
    expect(f.listings.publishListing).not.toHaveBeenCalled();
    expect(f.outcomes).toEqual([["inv_one", "listed", null, "lst_inv_one", 0]]);
  });

  it.each([
    ["active", ["inv_one", "listed", null, "lst_inv_one", 0]],
    ["withdrawn", ["inv_one", "not-listed", "command-rejected", "lst_inv_one", 0]],
  ])("records an item whose draft the seller makes %s while it is published", async (status, outcome) => {
    const f = listingReview([{ id: "inv_one" }], priced);
    f.listings.publishListing.mockRejectedValue(new MarketplaceListingDomainError("command-rejected", "Not a draft."));
    f.listings.loadListingState
      .mockResolvedValueOnce({ status: "draft" } as never)
      .mockResolvedValue({ status } as never);
    await f.runtime.run();
    expect(f.outcomes).toEqual([outcome]);
  });

  it("tries an unexpected failure again after the untried items, and gives up after five tries", async () => {
    const down = new Error("connection reset");
    const first = listingReview([{ id: "inv_one", attempts: 1 }], priced);
    first.listings.createListingForUnlistedStock.mockRejectedValue(down);
    await expect(first.runtime.run()).rejects.toBe(down);
    expect(first.outcomes).toEqual([["inv_one", null, null, null, 2]]);
    expect([first.backsOff(), first.completes()]).toEqual([true, false]);
    expect(first.statements.some((sql) => sql.includes("ORDER BY item.attempts, item.inventory_item_id"))).toBe(true);

    const last = listingReview([{ id: "inv_one", attempts: 4 }], priced);
    last.listings.createListingForUnlistedStock.mockRejectedValue(down);
    await expect(last.runtime.run()).rejects.toBe(down);
    expect(last.outcomes).toEqual([["inv_one", "not-listed", "unexpected-error", null, 5]]);
  });

  it("stops the page at the first group with an unexpected failure", async () => {
    const f = listingReview(
      Array.from({ length: 9 }, (_, index) => ({ id: `inv_${index}` })),
      priced,
    );
    f.listings.createListingForUnlistedStock.mockRejectedValue(new Error("down"));
    await expect(f.runtime.run()).rejects.toThrow("down");
    expect(f.listings.createListingForUnlistedStock).toHaveBeenCalledTimes(4);
  });

  it.each([
    [[]],
    [
      Array.from({ length: UNLISTED_STOCK_PRICES_MAX + 1 }, (_, index) => ({
        inventoryItemId: `inv_${index}`,
        priceAmount: "1.00",
      })),
    ],
    [
      [
        { inventoryItemId: "inv_one", priceAmount: "1.00" },
        { inventoryItemId: "inv_one", priceAmount: null },
      ],
    ],
    [[{ inventoryItemId: "inv_one", priceAmount: "0" }]],
    [[{ inventoryItemId: "inv_one", priceAmount: "-1.00" }]],
    [[{ inventoryItemId: "inv_one", priceAmount: "four" }]],
    [[{ inventoryItemId: "inv_one", priceAmount: "10000000000.00" }]],
  ])("refuses prices it cannot use without writing any", async (prices) => {
    const f = listingReview([], priced);
    await expect(f.runtime.setPrices({ accountId: "acc_seller", revision: 1, prices })).rejects.toMatchObject({
      code: "invalid-request",
    });
    expect(f.db.query).not.toHaveBeenCalled();
  });
});
