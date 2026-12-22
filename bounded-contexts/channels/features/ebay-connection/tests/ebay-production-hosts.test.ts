import { describe, expect, it, vi } from "vitest";
import { discoverLegacyListings, migrateEbayListings, type EbayPost } from "../api/legacy-discovery";
import { discoverEbayOffers } from "../api/listing-discovery";
import { readSetupLists, selectedLocationUrl, type SetupRead } from "../api/setup-listing";
import { readEbayOrders } from "../../ebay-orders/api/provider";
import { grant, setupRead } from "./setup-fixtures";

const real = grant("synthetic-token", "production");
const signal = () => AbortSignal.timeout(2000);
const origins = (urls: readonly string[]) => [...new Set(urls.map((url) => new URL(url).origin))];

describe("a real eBay account's token goes only to eBay Production", () => {
  it("reads policies and locations there", async () => {
    const read = vi.fn<SetupRead>(setupRead);
    const lists = await readSetupLists(real, read, signal());
    expect(Object.values(lists).every((list) => list.status === "complete")).toBe(true);
    expect(read).toHaveBeenCalledTimes(4);
    expect(origins(read.mock.calls.map(([url]) => url))).toEqual(["https://api.ebay.com"]);
    expect(selectedLocationUrl("production", "warehouse-1")).toBe(
      "https://api.ebay.com/sell/inventory/v1/location/warehouse-1",
    );
  });
  it("reads inventory items and offers there", async () => {
    const read = vi.fn<SetupRead>(async (url) =>
      url.includes("inventory_item") ? { total: 1, inventoryItems: [{ sku: "synthetic" }] } : { total: 0 },
    );
    await expect(discoverEbayOffers(read, real, signal())).resolves.toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(origins(read.mock.calls.map(([url]) => url))).toEqual(["https://api.ebay.com"]);
  });
  it("reads orders there", async () => {
    const transport = vi.fn<typeof fetch>(async () => Response.json({ total: 0 }));
    const window = { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z") };
    await expect(readEbayOrders(transport, real, window, signal())).resolves.toEqual([]);
    expect(origins(transport.mock.calls.map(([url]) => String(url)))).toEqual(["https://api.ebay.com"]);
  });
  it("counts and moves older listings there", async () => {
    const post = vi.fn<EbayPost>(async () => ({ status: 429, body: {} }));
    await expect(discoverLegacyListings(post, real, signal())).rejects.toThrow();
    expect(post.mock.calls.map(([url]) => url)).toEqual(["https://graphqlapi.ebay.com/graphql"]);
    post.mockClear();
    await migrateEbayListings(post, real, ["1"], signal());
    expect(post.mock.calls.map(([url]) => url)).toEqual([
      "https://api.ebay.com/sell/inventory/v1/bulk_migrate_listing",
    ]);
  });
});
