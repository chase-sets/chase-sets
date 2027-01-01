import { describe, expect, it, vi } from "vitest";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { McpRequestProtocolContext } from "@chase-sets/platform-runtime/mcp";
import { ListingItemDetailsLoadingError } from "../domain/listing-error";
import { createMarketplaceListingMcpHandlers } from "./mcp";
import type { MarketplaceListingServices } from "./runtime";

const actor = {
  sessionId: "sess_1",
  tenantId: "tnt_1",
  userId: "usr_1",
  accountId: "acc_1",
  membershipId: "mem_1",
  roleKey: "manager",
  permissions: ["listings.view", "listings.manage"],
} satisfies ResolvedActor;

const legacyMcpProtocol = {
  protocolVersion: "2025-06-18",
  stateless: false,
  clientInfo: null,
  clientCapabilities: null,
} satisfies McpRequestProtocolContext;

function services(): MarketplaceListingServices {
  return {
    listSellerListings: vi.fn(async () => ({
      items: [
        {
          listing_id: "lst_1",
          account_id: "acc_1",
          status: "active",
          price_amount: "20.00",
        },
      ],
      total: 1,
    })),
    getSellerListingAvailability: vi.fn(async (accountId) => ({
      account_id: accountId,
      status: "available",
      disabled_reason_category: null,
      available_again_on: null,
      available_again_at: null,
      disabled_at: null,
      enabled_at: "2026-07-08T00:00:00.000Z",
      updated_at: "2026-07-08T00:00:00.000Z",
    })),
    listSellerListingFeeLockReport: vi.fn(async () => ({
      items: [{ listing_id: "lst_1", price_amount: "20.00", seller_net_unit_amount: "19.00" }],
      total: 1,
    })),
    listSellerInventoryItemSupply: vi.fn(async () => ({
      items: [{ item_id: "inv_1", available_quantity: 3 }],
      total: 1,
    })),
    createListing: vi.fn(async () => ({
      listingId: "lst_1" as never,
      version: 1,
      feeQuoteFingerprint: "20.00|1.00|19.00|cts_default|",
    })),
    updateListingPrice: vi.fn(async (params) => ({
      listingId: params.listingId,
      version: 2,
    })),
    publishListing: vi.fn(async (params) => ({
      listingId: params.listingId,
      version: 3,
    })),
    pauseListing: vi.fn(async (params) => ({
      listingId: params.listingId,
      version: 4,
    })),
    getSellerListing: vi.fn(async (listingId, accountId) => ({
      listing_id: listingId,
      account_id: accountId,
      status: "active",
    })),
  } as unknown as MarketplaceListingServices;
}

describe("marketplace listing MCP handlers", () => {
  it.each([
    "marketplace.create-listing",
    "marketplace.update-listing-price",
    "marketplace.publish-listing",
    "marketplace.unpublish-listing",
  ])("rejects missing, malformed or reserved identity fields for %s before calling the owner", async (tool) => {
    const fake = services();
    const handler = createMarketplaceListingMcpHandlers(fake).toolHandlers[tool]!;
    const base = {
      accountId: "acc_1",
      inventoryItemId: "inv_1",
      listingId: "lst_1",
      priceAmount: "20.00",
      priceCurrencyCode: "USD",
      quantityCap: 1,
      idempotencyKey: "listing_mcp_attempt_0001",
      requestHash: "a".repeat(64),
    };
    const { listingId: _id, ...create } = base;
    const { inventoryItemId: _inventory, quantityCap: _quantity, ...edit } = base;
    const valid = tool === "marketplace.create-listing" ? create : edit;
    for (const invalid of [
      { idempotencyKey: undefined },
      { requestHash: undefined },
      { idempotencyKey: "repricing:internal" },
      { requestHash: "not-a-hash" },
    ]) {
      await expect(
        handler({
          actor,
          tool: null as never,
          arguments: { ...valid, ...invalid },
          request: new Request("https://api.test/mcp"),
          protocol: legacyMcpProtocol,
        }),
      ).rejects.toThrow();
    }
    expect(fake.createListing).not.toHaveBeenCalled();
    expect(fake.updateListingPrice).not.toHaveBeenCalled();
    expect(fake.publishListing).not.toHaveBeenCalled();
    expect(fake.pauseListing).not.toHaveBeenCalled();
  });
  it("takes the confirmation the catalog asks for with a new Listing or price", async () => {
    const fake = services();
    const { toolHandlers } = createMarketplaceListingMcpHandlers(fake);
    const call = (tool: string, args: Readonly<Record<string, unknown>>) =>
      toolHandlers[tool]!({
        actor,
        tool: null as never,
        arguments: {
          accountId: "acc_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          idempotencyKey: "listing_mcp_attempt_0001",
          requestHash: "a".repeat(64),
          confirmed: true,
          ...args,
        },
        request: new Request("https://api.test/mcp"),
        protocol: legacyMcpProtocol,
      });

    await call("marketplace.create-listing", { inventoryItemId: "inv_1", confirmationText: "Create Listing." });
    await call("marketplace.update-listing-price", { listingId: "lst_1", confirmationText: "Update Listing Price." });
    expect(fake.createListing).toHaveBeenCalledOnce();
    expect(fake.updateListingPrice).toHaveBeenCalledOnce();
    await expect(call("marketplace.create-listing", { inventoryItemId: "inv_1", other: 1 })).rejects.toThrow("'other'");
  });

  it("lists seller listings through the Marketplace listing read model", async () => {
    const fakeServices = services();
    const handlers = createMarketplaceListingMcpHandlers(fakeServices);

    const result = await handlers.toolHandlers["marketplace.list-listings"]?.({
      actor,
      tool: null as never,
      arguments: {
        idempotencyKey: "listing_mcp_attempt_0001",
        requestHash: "a".repeat(64),
        accountId: "acc_1",
        limit: 10,
        offset: 5,
      },
      request: new Request("https://api.test/mcp"),
      protocol: legacyMcpProtocol,
    });

    expect(result).toMatchObject({ accountId: "acc_1", total: 1, count: 1 });
    expect(fakeServices.listSellerListings).toHaveBeenCalledWith({
      accountId: "acc_1",
      limit: 10,
      offset: 5,
    });
  });

  it("lists only the listings with the status it was asked for, and refuses one that does not exist", async () => {
    const fake = services();
    const list = (status?: unknown) =>
      createMarketplaceListingMcpHandlers(fake).toolHandlers["marketplace.list-listings"]!({
        actor,
        tool: null as never,
        arguments: { accountId: "acc_1", ...(status === undefined ? {} : { status }) },
        request: new Request("https://api.test/mcp"),
        protocol: legacyMcpProtocol,
      });

    for (const status of [undefined, "", "all", "draft", "active", "paused", "withdrawn"]) {
      await list(status);
      expect(fake.listSellerListings).toHaveBeenLastCalledWith(
        expect.objectContaining({ accountId: "acc_1", status: status === "all" ? undefined : status || undefined }),
      );
    }
    for (const status of ["sold", "Draft", 1]) {
      await expect(list(status)).rejects.toThrow("status must be one of draft, active, paused, withdrawn or all.");
    }
    expect(fake.listSellerListings).toHaveBeenCalledTimes(7);
  });

  it("returns seller insight reads from current Marketplace read models", async () => {
    const fakeServices = services();
    const handlers = createMarketplaceListingMcpHandlers(fakeServices);

    const result = await handlers.toolHandlers["marketplace.get-seller-insights"]?.({
      actor,
      tool: null as never,
      arguments: {
        idempotencyKey: "listing_mcp_attempt_0001",
        requestHash: "a".repeat(64),
        accountId: "acc_1",
        catalogItemId: "cat_1",
        limit: 10,
      },
      request: new Request("https://api.test/mcp"),
      protocol: legacyMcpProtocol,
    });

    expect(result).toMatchObject({
      accountId: "acc_1",
      availability: { status: "available" },
      listings: { total: 1, count: 1 },
      feeLockReport: { total: 1, count: 1 },
      supply: { total: 1, count: 1 },
    });
    expect(fakeServices.listSellerInventoryItemSupply).toHaveBeenCalledWith({
      accountId: "acc_1",
      catalogItemId: "cat_1",
      limit: 10,
      offset: 0,
    });
  });

  it("creates draft listings through the Marketplace listing service and returns a receipt", async () => {
    const fakeServices = services();
    const handlers = createMarketplaceListingMcpHandlers(fakeServices);

    const result = await handlers.toolHandlers["marketplace.create-listing"]?.({
      actor,
      tool: null as never,
      arguments: {
        idempotencyKey: "listing_mcp_attempt_0001",
        requestHash: "a".repeat(64),
        accountId: "acc_1",
        inventoryItemId: "inv_1",
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        quantityCap: 2,
        purchaseLimits: { maxUnitsPerOrder: 1 },
      },
      request: new Request("https://api.test/mcp"),
      protocol: legacyMcpProtocol,
    });

    expect(result).toMatchObject({
      accountId: "acc_1",
      id: "lst_1",
      listingId: "lst_1",
      version: 1,
      status: "draft",
      resourceUri: "chase-sets://marketplace/acc_1/listings/lst_1",
      inventoryItemId: "inv_1",
      feeQuoteFingerprint: "20.00|1.00|19.00|cts_default|",
    });
    expect(fakeServices.createListing).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_1" as AccountId,
        inventoryItemId: "inv_1",
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        quantityCap: 2,
        purchaseLimits: {
          maxUnitsPerOrder: 1,
          maxUnitsPerDay: null,
          maxUnitsPerCustomerAccount: null,
        },
      }),
      expect.objectContaining({
        audit: {
          performedByUserId: "usr_1",
          forAccountId: "acc_1",
        },
      }),
    );
  });

  it("offers everything in stock when a new listing leaves the quantity out, and refuses a quantity below one", async () => {
    const fakeServices = services();
    const create = createMarketplaceListingMcpHandlers(fakeServices).toolHandlers["marketplace.create-listing"]!;
    const call = (extra: Record<string, unknown>) =>
      create({
        actor,
        tool: null as never,
        arguments: {
          idempotencyKey: "listing_mcp_attempt_0001",
          requestHash: "a".repeat(64),
          accountId: "acc_1",
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          ...extra,
        },
        request: new Request("https://api.test/mcp"),
        protocol: legacyMcpProtocol,
      });

    await call({});
    expect(fakeServices.createListing).toHaveBeenCalledWith(
      expect.objectContaining({ quantityCap: null }),
      expect.any(Object),
    );
    await expect(call({ quantityCap: 0 })).rejects.toThrow();
    await expect(call({ quantityCap: 1.5 })).rejects.toThrow();
    expect(fakeServices.createListing).toHaveBeenCalledTimes(1);
  });

  it("names a new listing as asked, and refuses an id staff could not take off sale", async () => {
    const fakeServices = services();
    const create = createMarketplaceListingMcpHandlers(fakeServices).toolHandlers["marketplace.create-listing"]!;
    const call = (listingIdOverride: string) =>
      create({
        actor,
        tool: null as never,
        arguments: {
          idempotencyKey: "listing_mcp_attempt_0001",
          requestHash: "a".repeat(64),
          accountId: "acc_1",
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          listingIdOverride,
        },
        request: new Request("https://api.test/mcp"),
        protocol: legacyMcpProtocol,
      });

    await call("lst_slc_chk_01_sll-2");
    expect(fakeServices.createListing).toHaveBeenCalledWith(
      expect.objectContaining({ listingIdOverride: "lst_slc_chk_01_sll-2" }),
      expect.any(Object),
    );
    for (const refused of ["lst_", "lst_not valid", "lst_1/2"]) await expect(call(refused)).rejects.toThrow();
    expect(fakeServices.createListing).toHaveBeenCalledTimes(1);
  });

  it("updates listing prices with actor-scoped command context", async () => {
    const fakeServices = services();
    const handlers = createMarketplaceListingMcpHandlers(fakeServices);

    const result = await handlers.toolHandlers["marketplace.update-listing-price"]?.({
      actor,
      tool: null as never,
      arguments: {
        idempotencyKey: "listing_mcp_attempt_0001",
        requestHash: "a".repeat(64),
        accountId: "acc_1",
        listingId: "lst_1",
        priceAmount: "24.00",
        priceCurrencyCode: "EUR",
        feeQuoteFingerprint: "24.00|1.20|22.80|cts_default|",
      },
      request: new Request("https://api.test/mcp"),
      protocol: legacyMcpProtocol,
    });

    expect(result).toMatchObject({ listingId: "lst_1", version: 2, status: "price-updated" });
    expect(fakeServices.updateListingPrice).toHaveBeenCalledWith(
      {
        idempotencyKey: "listing_mcp_attempt_0001",
        requestHash: "a".repeat(64),
        accountId: "acc_1",
        listingId: "lst_1",
        priceAmount: "24.00",
        priceCurrencyCode: "EUR",
        feeQuoteFingerprint: "24.00|1.20|22.80|cts_default|",
      },
      expect.objectContaining({
        audit: expect.objectContaining({ performedByUserId: "usr_1", forAccountId: "acc_1" }),
      }),
    );
  });

  it("rejects incomplete, malformed, and open price authoring arguments at the MCP boundary", async () => {
    const fakeServices = services();
    const handlers = createMarketplaceListingMcpHandlers(fakeServices);
    const create = handlers.toolHandlers["marketplace.create-listing"]!;
    const baseArguments = {
      accountId: "acc_1",
      inventoryItemId: "inv_1",
      priceAmount: "20.00",
      quantityCap: 1,
    };

    for (const argumentsValue of [
      baseArguments,
      { ...baseArguments, priceCurrencyCode: "US" },
      { ...baseArguments, priceCurrencyCode: "USD", guessedCurrency: "EUR" },
      { ...baseArguments, priceCurrencyCode: "USD", purchaseLimits: { maxUnitsPerOrder: 1, guessed: 2 } },
    ]) {
      await expect(
        create({
          actor,
          tool: null as never,
          arguments: argumentsValue,
          request: new Request("https://api.test/mcp"),
          protocol: legacyMcpProtocol,
        }),
      ).rejects.toThrow();
    }

    expect(fakeServices.createListing).not.toHaveBeenCalled();
  });

  it("publishes and unpublishes listings through transport-agnostic handlers", async () => {
    const fakeServices = services();
    const handlers = createMarketplaceListingMcpHandlers(fakeServices);

    await expect(
      handlers.toolHandlers["marketplace.publish-listing"]?.({
        actor,
        tool: null as never,
        arguments: {
          idempotencyKey: "listing_mcp_attempt_0001",
          requestHash: "a".repeat(64),
          accountId: "acc_1",
          listingId: "lst_1",
          feeQuoteFingerprint: "quote_1",
        },
        request: new Request("https://api.test/mcp"),
        protocol: legacyMcpProtocol,
      }),
    ).resolves.toMatchObject({ listingId: "lst_1", version: 3, status: "published" });
    await expect(
      handlers.toolHandlers["marketplace.unpublish-listing"]?.({
        actor,
        tool: null as never,
        arguments: {
          idempotencyKey: "listing_mcp_attempt_0001",
          requestHash: "a".repeat(64),
          accountId: "acc_1",
          listingId: "lst_1",
        },
        request: new Request("https://api.test/mcp"),
        protocol: legacyMcpProtocol,
      }),
    ).resolves.toMatchObject({ listingId: "lst_1", version: 4, status: "unpublished" });

    expect(fakeServices.publishListing).toHaveBeenCalledWith(
      {
        idempotencyKey: "listing_mcp_attempt_0001",
        requestHash: "a".repeat(64),
        accountId: "acc_1",
        listingId: "lst_1",
        feeQuoteFingerprint: "quote_1",
      },
      expect.any(Object),
    );
    expect(fakeServices.pauseListing).toHaveBeenCalledWith(
      {
        idempotencyKey: "listing_mcp_attempt_0001",
        requestHash: "a".repeat(64),
        accountId: "acc_1",
        listingId: "lst_1",
      },
      expect.any(Object),
    );
  });

  it("asks for a new idempotency key when the item's details are still loading", async () => {
    const fakeServices = services();
    vi.mocked(fakeServices.publishListing).mockRejectedValue(new ListingItemDetailsLoadingError());
    const handlers = createMarketplaceListingMcpHandlers(fakeServices);

    await expect(
      handlers.toolHandlers["marketplace.publish-listing"]?.({
        actor,
        tool: null as never,
        arguments: {
          idempotencyKey: "listing_mcp_attempt_0001",
          requestHash: "a".repeat(64),
          accountId: "acc_1",
          listingId: "lst_1",
          feeQuoteFingerprint: "quote_1",
        },
        request: new Request("https://api.test/mcp"),
        protocol: legacyMcpProtocol,
      }),
    ).rejects.toThrow(/Try again in a few minutes\. Use a new idempotencyKey: this one repeats this answer\.$/u);
  });

  it("rejects account mismatches and dry-run writes before mutating listings", async () => {
    const fakeServices = services();
    const handlers = createMarketplaceListingMcpHandlers(fakeServices);

    await expect(
      handlers.toolHandlers["marketplace.publish-listing"]?.({
        actor,
        tool: null as never,
        arguments: {
          idempotencyKey: "listing_mcp_attempt_0001",
          requestHash: "a".repeat(64),
          accountId: "acc_other",
          listingId: "lst_1",
        },
        request: new Request("https://api.test/mcp"),
        protocol: legacyMcpProtocol,
      }),
    ).rejects.toThrow("accountId must match the authenticated actor account.");
    await expect(
      handlers.toolHandlers["marketplace.create-listing"]?.({
        actor,
        tool: null as never,
        arguments: {
          idempotencyKey: "listing_mcp_attempt_0001",
          requestHash: "a".repeat(64),
          accountId: "acc_1",
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          quantityCap: 1,
          dryRun: true,
        },
        request: new Request("https://api.test/mcp"),
        protocol: legacyMcpProtocol,
      }),
    ).rejects.toThrow("dryRun is not supported for marketplace listing MCP writes yet.");
    expect(fakeServices.publishListing).not.toHaveBeenCalled();
    expect(fakeServices.createListing).not.toHaveBeenCalled();
  });

  it("reads listing resources by URI", async () => {
    const handlers = createMarketplaceListingMcpHandlers(services());

    const result = await handlers.resourceHandlers["chase-sets://marketplace/{accountId}/listings/{listingId}"]?.({
      actor,
      resource: null as never,
      uri: "chase-sets://marketplace/acc_1/listings/lst_1",
      request: new Request("https://api.test/mcp"),
      protocol: legacyMcpProtocol,
    });

    expect(result).toMatchObject({
      listing_id: "lst_1",
      account_id: "acc_1",
      status: "active",
    });
  });
});
