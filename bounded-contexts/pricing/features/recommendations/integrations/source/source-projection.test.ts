import { describe, expect, it } from "vitest";
import {
  buildPricingCatalogInputProjectionHandlers,
  buildPricingInventoryInputProjectionHandlers,
  buildPricingMarketplaceInputProjectionHandlers,
} from "./source-projection";

describe("pricing marketplace source projection", () => {
  it("projects catalog item language and resolved English display text", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const handlers = buildPricingCatalogInputProjectionHandlers({
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    });

    await handlers["catalog.catalog-item.created"]?.({
      type: "catalog.catalog-item.created",
      streamId: "catalog.item-cat_1",
      streamVersion: 1,
      data: {
        itemId: "cat_1",
        languageCode: "ja",
        title: { defaultLocale: "en", values: { en: "Charizard", ja: "リザードン" } },
        subtitle: { defaultLocale: "en", values: { en: "Japanese Base Set", ja: "拡張パック" } },
      },
      timing: {
        recordedAt: "2026-05-09T00:00:00.000Z",
      },
    } as never);

    expect(calls[0]?.sql).toContain("pricing_catalog_item_inputs");
    expect(calls[0]?.params).toEqual([
      "cat_1",
      "ja",
      "Charizard",
      "Japanese Base Set",
      "charizard-japanese-base-set-cat-1-5e05dn",
      "2026-05-09T00:00:00.000Z",
    ]);
  });

  it("updates catalog input labels from Catalog display identity facts", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const handlers = buildPricingCatalogInputProjectionHandlers({
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    });

    await handlers["catalog.catalog-item.display-identity-resolved"]?.({
      type: "catalog.catalog-item.display-identity-resolved",
      streamId: "catalog.item-cat_1",
      streamVersion: 1,
      data: {
        catalogItemId: "cat_1",
        languageCode: "en",
        title: "Charizard 4/102",
        subtitle: "Base Set Rare Holo",
      },
      timing: {
        recordedAt: "2026-05-09T00:00:00.000Z",
      },
    } as never);

    expect(calls[0]?.sql).toContain("UPDATE pricing_catalog_item_inputs");
    expect(calls[0]?.params).toEqual([
      "cat_1",
      "en",
      "Charizard 4/102",
      "Base Set Rare Holo",
      "charizard-4-102-base-set-rare-holo-cat-1-5e05dn",
      "2026-05-09T00:00:00.000Z",
    ]);
  });

  it("does not handle Catalog metadata revisions as catalog input label changes", () => {
    const handlers = buildPricingCatalogInputProjectionHandlers({
      query: async () => ({ rows: [] }),
    });

    expect(handlers["catalog.catalog-item.metadata-revised"]).toBeUndefined();
  });

  it.each([
    ["prod_1", "raw"],
    ["cat_1::dim_seed_form:chc_seed_form_wrapped|dim_seed_condition:-", "sealed-wrapper"],
    ["cat_1::dim_seed_form:chc_seed_form_wrapped_other", "raw"],
  ])("projects listing %s as %s for repricing", async (productId, grading) => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const handlers = buildPricingMarketplaceInputProjectionHandlers({
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    });

    await handlers["marketplace.listing.created"]?.({
      type: "marketplace.listing.created",
      streamId: "marketplace.listing-lst_1",
      streamVersion: 1,
      data: {
        listingId: "lst_1",
        accountId: "acc_1",
        inventoryItemId: "inv_1",
        catalogItemId: "cat_1",
        productId,
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        quantityCap: 2,
      },
      timing: {
        recordedAt: "2026-05-09T00:00:00.000Z",
      },
    } as never);

    expect(calls[0]?.sql).toContain("pricing_market_listing_inputs");
    expect(calls[0]?.sql).toContain("inventory_item_id");
    expect(calls[0]?.sql).toContain("grading");
    expect(calls[0]?.sql).toContain("pricing_market_listing_inputs.last_stream_version < EXCLUDED.last_stream_version");
    expect(calls[0]?.params).toEqual([
      "lst_1",
      "acc_1",
      "inv_1",
      "cat_1",
      productId,
      "20.00",
      "USD",
      2,
      grading,
      "2026-05-09T00:00:00.000Z",
      1,
    ]);
  });

  it("guards market listing price/lifecycle handlers against stale-version redelivery", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const handlers = buildPricingMarketplaceInputProjectionHandlers({
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    });

    await handlers["marketplace.listing.price-updated"]?.({
      type: "marketplace.listing.price-updated",
      streamId: "marketplace.listing-lst_1",
      streamVersion: 7,
      data: { priceAmount: "18.00", priceCurrencyCode: "EUR" },
      timing: { recordedAt: "2026-05-09T00:00:00.000Z" },
    } as never);

    await handlers["marketplace.listing.published"]?.({
      type: "marketplace.listing.published",
      streamId: "marketplace.listing-lst_1",
      streamVersion: 8,
      data: {},
      timing: { recordedAt: "2026-05-09T00:00:00.000Z" },
    } as never);

    // Every writing handler carries the event stream version and only advances
    // rows strictly behind it, so a redelivered older event is a no-op.
    expect(calls[0]?.sql).toContain("last_stream_version = $5");
    expect(calls[0]?.sql).toContain("AND last_stream_version < $5");
    expect(calls[0]?.params).toEqual(["lst_1", "18.00", "EUR", "2026-05-09T00:00:00.000Z", 7]);
    expect(calls[1]?.sql).toContain("last_stream_version = $3");
    expect(calls[1]?.sql).toContain("AND last_stream_version < $3");
    expect(calls[1]?.params).toEqual(["lst_1", "2026-05-09T00:00:00.000Z", 8]);
  });

  it("guards buyer offer submitted/accepted upserts against stale-version redelivery", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const handlers = buildPricingMarketplaceInputProjectionHandlers({
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    });

    await handlers["marketplace.offer.submitted"]?.({
      type: "marketplace.offer.submitted",
      streamId: "marketplace.offer-off_1",
      streamVersion: 1,
      data: {
        offerId: "off_1",
        buyerAccountId: "acc_buyer",
        catalogItemId: "cat_1",
        productId: "prod_1",
        priceAmount: "12.00",
        quantityRequested: 1,
      },
      timing: { recordedAt: "2026-05-09T00:00:00.000Z" },
    } as never);

    await handlers["marketplace.offer.accepted"]?.({
      type: "marketplace.offer.accepted",
      streamId: "marketplace.offer-off_1",
      streamVersion: 2,
      data: {
        offerId: "off_1",
        buyerAccountId: "acc_buyer",
        sellerAccountId: "acc_seller",
        catalogItemId: "cat_1",
        productId: "prod_1",
        priceAmount: "12.00",
        quantityRequested: 1,
        acceptedAt: "2026-05-09T00:00:00.000Z",
      },
      timing: { recordedAt: "2026-05-09T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.sql).toContain("pricing_buyer_offer_inputs.last_stream_version < EXCLUDED.last_stream_version");
    expect(calls[0]?.params?.[calls[0].params.length - 1]).toBe(1);
    expect(calls[1]?.sql).toContain("pricing_buyer_offer_inputs.last_stream_version < EXCLUDED.last_stream_version");
    expect(calls[1]?.params?.[calls[1].params.length - 1]).toBe(2);
  });

  it("projects catalog item category assignment for repricing-policy catalog-filter scope resolution (#4330)", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const handlers = buildPricingCatalogInputProjectionHandlers({
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    });

    await handlers["catalog.catalog-item.category-assigned"]?.({
      type: "catalog.catalog-item.category-assigned",
      streamId: "catalog.item-cat_1",
      streamVersion: 2,
      data: { categoryId: "cat_electronics" },
      timing: { recordedAt: "2026-05-09T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.sql).toContain("category_ids = ARRAY(SELECT DISTINCT unnest(category_ids");
    expect(calls[0]?.params).toEqual(["cat_1", "cat_electronics", "2026-05-09T00:00:00.000Z"]);
  });

  it("projects catalog item category removal", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const handlers = buildPricingCatalogInputProjectionHandlers({
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    });

    await handlers["catalog.catalog-item.category-removed"]?.({
      type: "catalog.catalog-item.category-removed",
      streamId: "catalog.item-cat_1",
      streamVersion: 3,
      data: { categoryId: "cat_electronics" },
      timing: { recordedAt: "2026-05-09T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.sql).toContain("array_remove(category_ids");
    expect(calls[0]?.params).toEqual(["cat_1", "cat_electronics", "2026-05-09T00:00:00.000Z"]);
  });

  it("projects the acquisition cost basis fact for repricing-policy cost-basis floors (#4330)", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const handlers = buildPricingInventoryInputProjectionHandlers({
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    });

    await handlers["inventory.item.created"]?.({
      type: "inventory.item.created",
      streamId: "inventory.item-inv_1",
      streamVersion: 1,
      data: {
        itemId: "inv_1",
        accountId: "acc_1",
        catalogItemId: "cat_1",
        productId: "prod_1",
        totalQuantity: 3,
        acquisitionCostAmount: "6.50",
        acquisitionCostCurrencyCode: "USD",
      },
      timing: { recordedAt: "2026-05-09T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.sql).toContain("acquisition_cost_amount");
    expect(calls[0]?.params).toEqual([
      "inv_1",
      "acc_1",
      "cat_1",
      "prod_1",
      3,
      "6.50",
      "USD",
      "2026-05-09T00:00:00.000Z",
      1,
    ]);
  });

  it("keeps retained amount-only inventory events without an invented denomination", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const handlers = buildPricingInventoryInputProjectionHandlers({
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    });

    await handlers["inventory.item.created"]?.({
      type: "inventory.item.created",
      streamId: "inventory.item-inv_2",
      streamVersion: 1,
      data: {
        itemId: "inv_2",
        accountId: "acc_1",
        catalogItemId: "cat_1",
        productId: "prod_1",
        totalQuantity: 3,
        acquisitionCostAmount: "6.50",
      },
      timing: { recordedAt: "2026-05-09T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.params).toEqual([
      "inv_2",
      "acc_1",
      "cat_1",
      "prod_1",
      3,
      "6.50",
      null,
      "2026-05-09T00:00:00.000Z",
      1,
    ]);
  });
});

describe("pricing open-Offer inputs across the buyer Offer lifecycle", () => {
  it("drops paused and withdrawn Offers from submitted inputs, restores Resume, and ignores stale redelivery", async () => {
    const offers = new Map<string, { status: string; version: number }>();
    const handlers = buildPricingMarketplaceInputProjectionHandlers({
      query: async (sql: string, params: readonly unknown[] = []) => {
        if (sql.includes("INSERT INTO pricing_buyer_offer_inputs"))
          offers.set(String(params[0]), { status: "submitted", version: Number(params[8]) });
        else if (sql.includes("UPDATE pricing_buyer_offer_inputs") && sql.includes("SET status = $2")) {
          const current = offers.get(String(params[0]));
          if (current && current.version < Number(params[2]))
            offers.set(String(params[0]), { status: String(params[1]), version: Number(params[2]) });
        }
        return { rows: [] };
      },
    });
    const lifecycle = (type: string, streamVersion: number) =>
      handlers[type]!({
        type,
        streamId: "marketplace.offer-off_1",
        streamVersion,
        data: { offerId: "off_1", buyerAccountId: "acc_buyer", at: "2026-10-14T00:00:00.000Z" },
        timing: { recordedAt: "2026-10-14T00:00:00.000Z" },
      } as never);
    await handlers["marketplace.offer.submitted"]!({
      type: "marketplace.offer.submitted",
      streamId: "marketplace.offer-off_1",
      streamVersion: 1,
      data: {
        offerId: "off_1",
        buyerAccountId: "acc_buyer",
        catalogItemId: "cat_1",
        productId: "cat_1::",
        priceAmount: "10.00",
        priceCurrencyCode: "USD",
        quantityRequested: 1,
      },
      timing: { recordedAt: "2026-10-14T00:00:00.000Z" },
    } as never);

    await lifecycle("marketplace.offer.paused", 2);
    expect(offers.get("off_1")).toEqual({ status: "paused", version: 2 });
    await lifecycle("marketplace.offer.resumed", 3);
    await lifecycle("marketplace.offer.paused", 2);
    expect(offers.get("off_1")).toEqual({ status: "submitted", version: 3 });
    await lifecycle("marketplace.offer.withdrawn", 4);
    expect(offers.get("off_1")).toEqual({ status: "withdrawn", version: 4 });
  });
});
