import { expect, it, vi } from "vitest";
import { buildPlatformApiApp } from "../src/app";
import { createRouteInventoryRuntime, createServiceProxy } from "./route-inventory-test-support";

it.each(["public", "proof"] as const)(
  "keeps the suggestion, bulk preview, and item routes distinct in %s",
  async (runtimeProfile) => {
    const items = [{ catalogItemId: "item-1", slug: "ember", title: "Ember", subtitle: null, category: null }];
    const preview = {
      totalMatches: 0,
      eligibleCount: 0,
      skippedCount: 0,
      overLimit: false,
      limit: 24,
      lines: [],
      skippedItems: [],
    };
    const suggestItems = vi.fn(async (_query: string, _limit?: number) => items);
    const previewBulkAdd = vi.fn(async () => preview);
    const getItemDetail = vi.fn(async (_id: string) => null);
    const unused = createServiceProxy();
    const runtime = createRouteInventoryRuntime({
      discovery: {
        items: { search: { suggestItems, previewBulkAdd }, detail: { getItemDetail }, market: unused },
        productAlerts: unused,
        savedListPicker: unused,
        categories: unused,
        browse: unused,
        googleShoppingSync: unused,
      },
    });
    const app = Reflect.apply(buildPlatformApiApp, undefined, [runtime, { runtimeProfile }]);
    const root = "/api/marketplace/items";

    const blank = await app.request(root + "/suggest?q=%20");
    expect(blank.status).toBe(200);
    expect(await blank.json()).toEqual({ items: [], count: 0 });
    expect(suggestItems).not.toHaveBeenCalled();

    const suggestion = await app.request(root + "/suggest?q=ember&q=ignored&limit=2");
    expect(suggestion.status).toBe(200);
    expect(await suggestion.json()).toEqual({ items, count: 1 });
    expect(suggestItems.mock.calls).toEqual([["ember", 2]]);

    const bulk = await app.request(root + "/bulk-cart-preview");
    expect(bulk.status).toBe(200);
    expect(await bulk.json()).toEqual(preview);
    expect(previewBulkAdd).toHaveBeenCalledTimes(1);
    expect(getItemDetail).not.toHaveBeenCalled();

    const item = await app.request(root + "/suggestion");
    expect(item.status).toBe(404);
    expect(getItemDetail.mock.calls).toEqual([["suggestion"]]);
    expect(suggestItems).toHaveBeenCalledTimes(1);

    const head = await app.request(root + "/suggest?q=ember&limit=2", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("application/json");
    expect(await head.text()).toBe("");
    expect(suggestItems.mock.calls).toEqual([
      ["ember", 2],
      ["ember", 2],
    ]);

    const write = await app.request(root + "/suggest?q=ember", { method: "POST" });
    expect(write.status).toBe(404);
    expect(suggestItems).toHaveBeenCalledTimes(2);

    suggestItems.mockRejectedValueOnce(new Error("internal detail"));
    const failure = await app.request(root + "/suggest?q=ember");
    expect(failure.status).toBe(500);
    expect(await failure.json()).toEqual({ error: { code: "internal_error", message: "Internal server error." } });
  },
);
