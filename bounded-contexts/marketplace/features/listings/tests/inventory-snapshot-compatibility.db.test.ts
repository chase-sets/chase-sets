import { listingTestCommand } from "./listing-attempt-test-support";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { module as inventoryModule } from "@chase-sets/inventory";
import {
  createInventoryCurrentItemAuthority,
  createInventoryItemGradedCardAuthority,
} from "@chase-sets/inventory/server";
import { normalizeAddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { MarketplaceApiEnv, CommercialTermsResolver } from "../../../api";
import { module as marketplaceModule } from "../../../index";
import { createMarketplaceServices, type MarketplaceServiceOptions } from "../../../support/runtime-support/services";
import { createAccountListingRoutes } from "../api/route";
import { buildMarketplaceInventoryProjectionHandlers } from "../integrations/supply/supply-projection";
import { getInventoryItemSupply, listItemListings, listSellerInventoryItemSupply } from "../read-model/queries";
import { directPortInput, draftContext, draftMessage, draftProductMeasure } from "./issue-7169-c4-fixture";
import { recordedInventoryItem, type RecordedInventoryItem } from "./recorded-inventory-item-test-support";

const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = adminUrl ? describe : describe.skip;
type InventoryGradedCardPort = NonNullable<MarketplaceServiceOptions["inventoryItemGradedCardAuthority"]>;
type InventoryCurrentItemPort = NonNullable<MarketplaceServiceOptions["inventoryCurrentItemAuthority"]>;
const syntheticAddress: AddressSnapshot = {
  name: "Synthetic Seller",
  line1: "1 Test Way",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
  verification: {
    status: "corrected",
    source: "synthetic-contract-fixture",
    checkedAt: "2026-10-28T12:00:00Z",
    buyerDecision: "accepted-suggested",
    messages: ["Synthetic correction"],
    suggestedAddress: {
      name: "Synthetic Seller",
      line1: "2 Test Way",
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
    },
  },
};
const terms: CommercialTermsResolver = {
  resolveListingTerms: async ({ accountId, amount }) => ({
    accountId,
    accountType: "business",
    basisAmount: amount,
    marketplaceSalesFeeUnitAmount: "1.00",
    sellerNetUnitAmount: "9.00",
    marketplaceSalesFeePercentageBps: 1000,
    marketplaceSalesFeeFixedAmount: "0.00",
    marketplaceSalesFeeCapAmount: null,
    shippingAllowancePercentageBps: 0,
    scheduleId: "cts_snapshot",
    agreementId: null,
    resolvedAt: "2026-10-28T12:00:00Z",
  }),
  resolveRecordedListingTerms: async () => {
    throw new Error("Unused recorded terms");
  },
  resolveOrderTerms: async () => {
    throw new Error("Unused order terms");
  },
  resolvePublicStandardListingTerms: async () => {
    throw new Error("Unused public terms");
  },
  openListingTermsSession: async () => {
    throw new Error("Unused bulk terms");
  },
};

describeDb("Inventory snapshot PostgreSQL compatibility", () => {
  let snapshots: MultiContextTestSnapshots<"marketplace" | "inventory"> | undefined;
  let pools: Awaited<ReturnType<MultiContextTestSnapshots<"marketplace" | "inventory">["restore"]>>;
  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(adminUrl!, "marketplace_snapshot_10599", {
      marketplace: (pool) => bootstrapContextDatabase(marketplaceModule, pool),
      inventory: async () => undefined,
    });
  });
  beforeEach(async () => {
    pools = await snapshots!.restore();
    await pools.marketplace.query(
      "INSERT INTO marketplace_catalog_items (catalog_item_id, title, status, product_measure_snapshots) VALUES ('cat_c4', 'Draft card', 'published', $1)",
      [JSON.stringify([draftProductMeasure()])],
    );
  });
  afterAll(async () => snapshots?.close());
  /**
   * Inventory's answer for a raw item the account owns, recorded with the snapshot's selection; the cases that
   * read Inventory's database pass its authority.
   */
  const recordedRaw = (facts: Partial<RecordedInventoryItem> = {}): InventoryGradedCardPort => ({
    resolve: async () => {
      const {
        selectedOptions,
        catalogItemId,
        productId,
        storageLocationId,
        totalQuantity,
        acquisitionCostAmount,
        acquisitionCostCurrencyCode,
      } = snapshot();
      return recordedInventoryItem({
        selectedOptions,
        catalogItemId,
        productId,
        storageLocationId,
        totalQuantity,
        acquisitionCostAmount,
        acquisitionCostCurrencyCode,
        ...facts,
      });
    },
  });
  const rawInventoryItem = recordedRaw();
  /**
   * Inventory's current record of the item, echoing a snapshot so that snapshot matches it; the cases that read
   * Inventory's database pass its authority.
   */
  const recording = (
    value: Readonly<{
      catalogItemId: string;
      productId: string;
      storageLocationId: string;
      storageLocationName: string;
      shipFromCode: string;
      shipFromAddress: AddressSnapshot;
      totalQuantity: number;
      acquisitionCostAmount: string | null;
      acquisitionCostCurrencyCode: string | null;
    }> = snapshot(),
  ): InventoryCurrentItemPort => ({
    resolve: async () => ({
      catalogItemId: value.catalogItemId,
      productId: value.productId,
      storageLocation: {
        storageLocationId: value.storageLocationId,
        name: value.storageLocationName,
        shipFromCode: value.shipFromCode,
        shipFromAddress: value.shipFromAddress,
        status: "active",
      },
      totalQuantity: value.totalQuantity,
      availableQuantity: value.totalQuantity,
      acquisitionCostAmount: value.acquisitionCostAmount,
      acquisitionCostCurrencyCode: value.acquisitionCostCurrencyCode,
    }),
  });
  const owner = (inventoryItemGradedCardAuthority = rawInventoryItem, inventoryCurrentItemAuthority = recording()) =>
    createMarketplaceServices(pools.marketplace, {
      commercialTermsResolver: terms,
      inventoryItemGradedCardAuthority,
      inventoryCurrentItemAuthority,
    });
  const snapshot = () => ({
    ...directPortInput(),
    shipFromAddress: syntheticAddress,
    acquisitionCostAmount: "12.34",
    acquisitionCostCurrencyCode: "CAD",
  });
  async function counts() {
    return (
      await pools.marketplace.query(`SELECT
      (SELECT count(*)::int FROM marketplace_supply_items) AS items,
      (SELECT count(*)::int FROM marketplace_supply_locations) AS locations,
      (SELECT count(*)::int FROM event_store_events) AS events`)
    ).rows[0];
  }
  function app(services = owner()) {
    const routes = new Hono<MarketplaceApiEnv>();
    routes.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_snapshot",
        tenantId: "tnt_c4",
        membershipId: "mbr_snapshot",
        roleKey: "owner",
        userId: "usr_c4",
        accountId: "acc_c4",
        permissions: ["listings.manage"],
      });
      c.set("context", draftContext);
      await next();
    });
    routes.route("/account", createAccountListingRoutes(services.listings));
    return { routes, services };
  }
  async function post(inventorySnapshot: unknown, services = owner()) {
    const { routes } = app(services);
    const response = await routes.request("/account/listings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        priceAmount: "10.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        idempotencyKey: "inventory_snapshot_attempt_0000000000000001",
        inventorySnapshot,
      }),
    });
    return { response, services };
  }
  function routeSnapshot() {
    const {
      accountId: _account,
      importBatchId: _batch,
      importRowId: _row,
      listingIdOverride: _id,
      priceAmount: _price,
      priceCurrencyCode: _currency,
      quantityCap: _cap,
      ...value
    } = snapshot();
    return value;
  }

  it("finds public listing 51 outside the first page but never exposes held or inactive stock", async () => {
    const db = pools.marketplace;
    await db.query(`INSERT INTO marketplace_account_pages (account_id, display_name, status)
      SELECT 'acc_' || n, 'Seller ' || n, 'active' FROM generate_series(1, 52) AS n`);
    await db.query(`INSERT INTO marketplace_supply_items
      (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
      SELECT 'inv_' || n, 'acc_' || n, 'cat_c4', 'cat_c4::', 'loc_' || n, 1
      FROM generate_series(1, 52) AS n`);
    await db.query(`INSERT INTO marketplace_listing_pages
      (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
       price_currency_code, listing_stream_version, quantity_cap, status)
      SELECT 'lst_' || n, 'acc_' || n, 'inv_' || n, 'cat_c4', 'cat_c4::', n, 'USD', 1, 1,
             CASE WHEN n = 52 THEN 'draft' ELSE 'active' END
      FROM generate_series(1, 52) AS n`);

    const first = await listItemListings(db, "cat_c4::");
    expect(first).toHaveLength(50);
    expect(first.at(-1)?.listing_id).toBe("lst_50");
    const target = { listingId: "lst_51" };
    const exact = await listItemListings(db, "cat_c4::", target);
    expect(exact).toMatchObject([{ listing_id: "lst_51", visible_quantity: 1 }]);
    const listings = owner().listings;
    expect(await listings.listItemListings("cat_c4::", target.listingId)).toEqual(exact);
    expect(exact).toEqual(await listItemListings(db, "cat_c4::", { offset: 50 }));
    expect(await listItemListings(db, "different-product", target)).toEqual([]);
    expect(await listItemListings(db, "cat_c4::", { listingId: "lst_52" })).toEqual([]);
    expect(await listItemListings(db, "cat_c4::", { listingId: "lst_absent" })).toEqual([]);
    await db.query(`INSERT INTO marketplace_supply_holds (hold_id, account_id, item_id, quantity, status)
      VALUES ('hold_last_unit', 'acc_51', 'inv_51', 1, 'active')`);
    expect(await listItemListings(db, "cat_c4::", target)).toEqual([]);
    expect(await listings.listItemListings("cat_c4::", target.listingId)).toEqual([]);
  });

  it("retains synthetic non-null cost and verification through HTTP, SQL reads and Listing normalization", async () => {
    const { response, services } = await post(routeSnapshot());
    expect(response.status).toBe(201);
    const result = (await response.json()) as { id: string };
    const supply = await getInventoryItemSupply(pools.marketplace, snapshot().inventoryItemId, "acc_c4");
    expect(supply).toMatchObject({
      acquisition_cost_amount: "12.34",
      acquisition_cost_currency_code: "CAD",
      ship_from_address: syntheticAddress,
    });
    expect((await listSellerInventoryItemSupply(pools.marketplace, { accountId: "acc_c4" })).items[0]).toMatchObject({
      acquisition_cost_currency_code: "CAD",
    });
    expect((await services.listings.loadListingState(result.id)).shipFromAddress).toEqual(
      normalizeAddressSnapshot(syntheticAddress),
    );
    expect(
      (
        await pools.marketplace.query(
          "SELECT acquisition_cost_amount::text, acquisition_cost_currency_code FROM marketplace_supply_items",
        )
      ).rows[0],
    ).toEqual({ acquisition_cost_amount: "12.34", acquisition_cost_currency_code: "CAD" });
  });

  it("keeps explicit nulls and legacy amount-only costs Inventory recorded as unknown denomination", async () => {
    const nullSnapshot = {
      ...snapshot(),
      inventoryItemId: "inv_null",
      listingIdOverride: "lst_null" as never,
      acquisitionCostAmount: null,
      acquisitionCostCurrencyCode: null,
      shipFromAddress: { ...syntheticAddress, verification: null },
    };
    // A direct snapshot create writes Inventory's record, so Inventory records the nulls here.
    const nullResult = await owner(
      recordedRaw({ acquisitionCostAmount: null, acquisitionCostCurrencyCode: null }),
      recording(nullSnapshot),
    ).listings.createListingFromInventorySnapshot(listingTestCommand("listing.create", nullSnapshot), draftContext);
    const amountOnly = (acquisitionCostAmount: string) =>
      owner(recordedRaw({ acquisitionCostAmount, acquisitionCostCurrencyCode: null }));
    const services = amountOnly("5.00");
    expect(nullResult.state.shipFromAddress?.verification).toBeNull();
    const legacy = { ...directPortInput(), acquisitionCostAmount: "5.00" };
    await services.listings.createBatchDraftListingFromInventorySnapshot(legacy, draftContext);
    await services.listings.createBatchDraftListingFromInventorySnapshot(legacy, draftContext);
    const message = {
      ...draftMessage(),
      messageId: "imr_legacy_2",
      snapshot: {
        ...draftMessage().snapshot,
        importRowId: "imr_legacy_2",
        inventoryItemId: "inv_import_legacy",
        acquisitionCostAmount: "7.00",
      },
    };
    await amountOnly("7.00").inventoryDraftListingConsumer.accept(message, draftContext);
    expect(
      (
        await pools.marketplace.query(
          "SELECT item_id, acquisition_cost_amount::text, acquisition_cost_currency_code FROM marketplace_supply_items ORDER BY item_id",
        )
      ).rows,
    ).toEqual([
      { item_id: "inv_c4", acquisition_cost_amount: "5.00", acquisition_cost_currency_code: null },
      { item_id: "inv_import_legacy", acquisition_cost_amount: "7.00", acquisition_cost_currency_code: null },
      { item_id: "inv_null", acquisition_cost_amount: null, acquisition_cost_currency_code: null },
    ]);
  });

  it.each([
    { unexpected: true },
    { shipFromAddress: { ...syntheticAddress, verification: { ...syntheticAddress.verification, unexpected: true } } },
    {
      shipFromAddress: {
        ...syntheticAddress,
        verification: { ...syntheticAddress.verification, checkedAt: "2026-10-28" },
      },
    },
    { acquisitionCostAmount: "10000000000.00" },
    { acquisitionCostCurrencyCode: "usd" },
  ])("refuses malformed HTTP snapshots without either mirror or Listing writes: %j", async (change) => {
    const before = await counts();
    expect((await post({ ...routeSnapshot(), ...change })).response.status).toBe(400);
    expect(await counts()).toEqual(before);
  });

  it("rejects invalid shared creator cost/address before the first mirror write", async () => {
    for (const change of [
      { acquisitionCostAmount: "-1.00" },
      { acquisitionCostCurrencyCode: "usd" },
      {
        shipFromAddress: {
          ...syntheticAddress,
          verification: { ...syntheticAddress.verification!, checkedAt: "2026-10-28" },
        },
      },
    ]) {
      const invalid = { ...snapshot(), ...change } as ReturnType<typeof snapshot>;
      const { acquisitionCostAmount, acquisitionCostCurrencyCode } = invalid;
      const recorded = recordedRaw({ acquisitionCostAmount, acquisitionCostCurrencyCode });
      for (const create of [
        // The cost is Inventory's record in both creators, and in a direct create the address is too.
        () =>
          owner(recorded, recording(invalid)).listings.createListingFromInventorySnapshot(
            { ...snapshot(), idempotencyKey: "snapshot_validation_attempt_0001" },
            draftContext,
          ),
        () => owner(recorded).listings.createBatchDraftListingFromInventorySnapshot(invalid, draftContext),
      ]) {
        await expect(create()).rejects.toThrow();
        expect(await counts()).toEqual({ items: 0, locations: 0, events: 0 });
      }
    }
  });

  it("rebuilds supplied and legacy Inventory events with currency honesty and repeat fences", async () => {
    const pool = pools.marketplace;
    const handlers = buildMarketplaceInventoryProjectionHandlers(pool);
    const data = snapshot();
    const location = buildTransportEvent("inventory.storage-location.created", {
      storageLocationId: data.storageLocationId,
      accountId: data.accountId,
      name: data.storageLocationName,
      shipFromCode: data.shipFromCode,
      shipFromAddress: syntheticAddress,
    });
    const current = buildTransportEvent("inventory.item.created", { ...data, itemId: "inv_current" });
    const { acquisitionCostCurrencyCode: _currency, ...old } = data;
    const legacy = buildTransportEvent("inventory.item.created", { ...old, itemId: "inv_legacy" });
    const project = async () => {
      for (const event of [location, current, legacy, current, legacy]) await handlers[event.type]!(event);
      expect(
        (
          await pool.query(
            "SELECT item_id, acquisition_cost_currency_code FROM marketplace_supply_items ORDER BY item_id",
          )
        ).rows,
      ).toEqual([
        { item_id: "inv_current", acquisition_cost_currency_code: "CAD" },
        { item_id: "inv_legacy", acquisition_cost_currency_code: null },
      ]);
      expect((await getInventoryItemSupply(pool, "inv_current", data.accountId))?.ship_from_address).toEqual(
        syntheticAddress,
      );
    };
    await project();
    await pool.query("TRUNCATE marketplace_supply_items, marketplace_supply_locations");
    await project();
  });

  describe("supply mirror rows the snapshot's account does not own", () => {
    const otherAddress: AddressSnapshot = {
      name: "Other Seller",
      line1: "9 Other Rd",
      city: "Albany",
      state: "NY",
      postalCode: "12207",
      country: "US",
    };
    const seededAt = "2026-10-01T00:00:00.000Z";
    async function seedLocation(accountId: string, isArchived: boolean) {
      await pools.marketplace.query(
        `INSERT INTO marketplace_supply_locations
           (storage_location_id, account_id, name, ship_from_code, ship_from_address, is_archived, updated_at)
         VALUES ($1, $2, 'Other shelf', 'US-NY', $3, $4, $5)`,
        [snapshot().storageLocationId, accountId, JSON.stringify(otherAddress), isArchived, seededAt],
      );
    }
    async function seedItem(accountId: string) {
      await pools.marketplace.query(
        `INSERT INTO marketplace_supply_items
           (item_id, account_id, catalog_catalog_item_id, product_id, selected_options, graded_card,
            storage_location_id, total_quantity, acquisition_cost_amount, acquisition_cost_currency_code,
            last_stream_version, updated_at)
         VALUES ($1, $2, 'cat_c4', 'cat_c4::', '[]'::jsonb, NULL, 'loc_other', 7, 3.00, 'USD', 4, $3)`,
        [snapshot().inventoryItemId, accountId, seededAt],
      );
    }
    const rows = async (table: "marketplace_supply_items" | "marketplace_supply_locations") =>
      (await pools.marketplace.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
    const eventCount = async () => (await counts()).events;
    async function expectNotFound(response: Response) {
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "inventory_item_not_found" } });
    }

    it("answers inventory_item_not_found and leaves another account's item row unchanged", async () => {
      await seedItem("acc_other");
      const before = await rows("marketplace_supply_items");

      await expectNotFound((await post(routeSnapshot())).response);

      expect(await rows("marketplace_supply_items")).toEqual(before);
      expect(await eventCount()).toBe(0);
    });

    it("answers inventory_item_not_found and leaves another account's archived storage location row unchanged", async () => {
      await seedLocation("acc_other", true);
      const before = await rows("marketplace_supply_locations");
      expect(before).toMatchObject([{ account_id: "acc_other", is_archived: true }]);

      await expectNotFound((await post(routeSnapshot())).response);

      expect(await rows("marketplace_supply_locations")).toEqual(before);
      expect(await rows("marketplace_supply_items")).toEqual([]);
      expect(await eventCount()).toBe(0);
    });

    it.each(["item", "location"] as const)(
      "both snapshot creators refuse a snapshot that names another account's %s row",
      async (owned) => {
        const services = owner();
        if (owned === "item") await seedItem("acc_other");
        else await seedLocation("acc_other", false);
        const guarded = owned === "item" ? "marketplace_supply_items" : "marketplace_supply_locations";
        const before = await rows(guarded);

        for (const create of [
          () =>
            services.listings.createListingFromInventorySnapshot(
              listingTestCommand("listing.create", snapshot()),
              draftContext,
            ),
          () => services.listings.createBatchDraftListingFromInventorySnapshot(snapshot(), draftContext),
        ]) {
          await expect(create()).rejects.toMatchObject({ code: "inventory-item-not-found" });
          expect(await rows(guarded)).toEqual(before);
          if (owned === "location") {
            expect(await rows("marketplace_supply_items")).toEqual([]);
          } else {
            // The location write comes first and names no existing row, so the account's own row is written.
            expect(await rows("marketplace_supply_locations")).toMatchObject([{ account_id: "acc_c4" }]);
          }
          expect(await eventCount()).toBe(0);
        }
      },
    );

    it.each(["item", "location"] as const)(
      "the Inventory draft consumer writes nothing when its message names another account's %s row",
      async (owned) => {
        const services = owner();
        if (owned === "item") await seedItem("acc_other");
        else await seedLocation("acc_other", false);
        const before = {
          items: await rows("marketplace_supply_items"),
          locations: await rows("marketplace_supply_locations"),
        };

        await expect(services.inventoryDraftListingConsumer.accept(draftMessage(), draftContext)).rejects.toMatchObject(
          { code: "inventory-draft-unavailable", diagnostic: "unexpected-failure" },
        );

        // The consumer runs both writes in its own transaction, so a refusal leaves neither table changed.
        expect(await rows("marketplace_supply_items")).toEqual(before.items);
        expect(await rows("marketplace_supply_locations")).toEqual(before.locations);
        expect(await eventCount()).toBe(0);
      },
    );

    it("still updates the account's own older rows and creates the Listing", async () => {
      await seedLocation("acc_c4", true);
      await seedItem("acc_c4");

      const { response, services } = await post(routeSnapshot(), owner(recordedRaw({ streamVersion: 5 })));

      expect(response.status).toBe(201);
      const { id } = (await response.json()) as { id: string };
      await expect(services.listings.loadListingState(id)).resolves.toMatchObject({ status: "draft" });
      expect(await rows("marketplace_supply_locations")).toMatchObject([
        {
          account_id: "acc_c4",
          name: snapshot().storageLocationName,
          ship_from_code: snapshot().shipFromCode,
          is_archived: false,
        },
      ]);
      expect(await rows("marketplace_supply_items")).toMatchObject([
        {
          account_id: "acc_c4",
          storage_location_id: snapshot().storageLocationId,
          total_quantity: snapshot().totalQuantity,
          acquisition_cost_currency_code: "CAD",
          last_stream_version: 5,
        },
      ]);
    });

    it.each([
      ["moved", false],
      ["archived", true],
    ])(
      "keeps what Inventory's facts say about a %s location when a late import message is older",
      async (_, archived) => {
        const handlers = buildMarketplaceInventoryProjectionHandlers(pools.marketplace);
        const { storageLocationId } = draftMessage().snapshot;
        const fact = (type: string, streamVersion: number, data: Record<string, unknown>) =>
          handlers[type]!(
            buildTransportEvent(
              type,
              { storageLocationId, ...data },
              { streamId: `inventory.storage-location-${storageLocationId}`, streamVersion },
            ),
          );
        const first = draftMessage().snapshot;
        await fact("inventory.storage-location.created", 1, {
          accountId: "acc_c4",
          name: first.storageLocationName,
          shipFromCode: first.shipFromCode,
          shipFromAddress: first.shipFromAddress,
        });
        await fact("inventory.storage-location.updated", 2, {
          name: "Other shelf",
          shipFromCode: "US-NY",
          shipFromAddress: otherAddress,
        });
        if (archived) await fact("inventory.storage-location.archived", 3, {});
        const before = await rows("marketplace_supply_locations");
        expect(before).toMatchObject([
          { ship_from_address: otherAddress, is_archived: archived, last_stream_version: archived ? 3 : 2 },
        ]);

        // The message was written before the location changed and still names its first address.
        const { listingId } = await owner().inventoryDraftListingConsumer.accept(draftMessage(), draftContext);

        expect(await rows("marketplace_supply_locations")).toEqual(before);
        expect((await owner().listings.loadListingState(listingId)).shipFromAddress).toMatchObject({
          line1: otherAddress.line1,
        });
      },
    );

    it.each([3, 4])(
      "leaves the account's own item row alone when Inventory was read at version %i and the row is at 4",
      async (streamVersion) => {
        await seedItem("acc_c4");
        await pools.marketplace.query("UPDATE marketplace_supply_items SET storage_location_id = $1", [
          snapshot().storageLocationId,
        ]);
        const before = await rows("marketplace_supply_items");

        const { response } = await post(routeSnapshot(), owner(recordedRaw({ streamVersion })));

        expect(response.status).toBe(201);
        expect(await rows("marketplace_supply_items")).toEqual(before);
      },
    );

    it("lets Inventory's location replace the one a snapshot inserted, and only later item events change its item", async () => {
      expect((await post(routeSnapshot())).response.status).toBe(201);
      const inserted = await rows("marketplace_supply_items");
      expect(inserted).toMatchObject([{ account_id: "acc_c4", total_quantity: 2, last_stream_version: 1 }]);
      const handlers = buildMarketplaceInventoryProjectionHandlers(pools.marketplace);
      const data = snapshot();

      for (const event of [
        buildTransportEvent("inventory.storage-location.created", {
          storageLocationId: data.storageLocationId,
          accountId: "acc_other",
          name: "Other shelf",
          shipFromCode: "US-NY",
          shipFromAddress: otherAddress,
        }),
        buildTransportEvent("inventory.item.created", { ...data, itemId: data.inventoryItemId, totalQuantity: 9 }),
      ]) {
        await handlers[event.type]!(event);
      }

      expect(await rows("marketplace_supply_locations")).toMatchObject([
        { account_id: "acc_other", name: "Other shelf", ship_from_code: "US-NY", ship_from_address: otherAddress },
      ]);
      expect(await rows("marketplace_supply_items")).toEqual(inserted);

      const adjusted = buildTransportEvent(
        "inventory.item.adjusted",
        { itemId: data.inventoryItemId, quantityDelta: 3 },
        { streamVersion: 2 },
      );
      await handlers[adjusted.type]!(adjusted);
      expect(await rows("marketplace_supply_items")).toMatchObject([{ total_quantity: 5, last_stream_version: 2 }]);
    });
  });

  describe("Graded Item Details held in the Inventory database", () => {
    const graded = {
      gradingCompany: "PSA",
      grade: "10",
      certificationNumber: "12345678",
      population: null,
      conditionDescriptors: ["Gem Mint"],
    };
    beforeEach(async () => {
      await bootstrapContextDatabase(inventoryModule, pools.inventory);
    });
    /** Marketplace reading the item's history from the Inventory database, as the platform API wires it. */
    const inventoryBacked = () =>
      owner({ resolve: createInventoryItemGradedCardAuthority(pools.inventory).resolveInventoryItemGradedCard });
    /** The Options Inventory recorded for the item; the request's snapshot sends others. */
    const recordedSelection = [
      { dimensionId: "form", optionId: "graded" },
      { dimensionId: "grading_company", optionId: "psa" },
    ];
    /** The creation event Inventory holds for the snapshot's item. */
    async function recordInventoryItem(
      accountId: string,
      gradedCard: typeof graded | null,
      selectedOptions: readonly { dimensionId: string; optionId: string }[] = snapshot().selectedOptions,
    ) {
      const data = snapshot();
      await createPostgresEventStore({ pool: pools.inventory }).appendToStream({
        streamId: `inventory.item-${data.inventoryItemId}`,
        expectedVersion: "no_stream",
        context: draftContext,
        events: [
          {
            eventType: "inventory.item.created",
            payload: {
              itemId: data.inventoryItemId,
              accountId,
              catalogItemId: data.catalogItemId,
              productId: data.productId,
              selectedOptions,
              gradedCard,
              storageLocationId: data.storageLocationId,
              totalQuantity: data.totalQuantity,
              acquisitionCostAmount: data.acquisitionCostAmount,
              acquisitionCostCurrencyCode: data.acquisitionCostCurrencyCode,
            },
          },
        ],
      });
    }
    const supplyRows = async () =>
      (await pools.marketplace.query("SELECT item_id, account_id, graded_card FROM marketplace_supply_items")).rows;
    const createdListingGradedCards = async () =>
      (
        await pools.marketplace.query<{ graded_card: unknown }>(
          `SELECT payload -> 'gradedCard' AS graded_card
             FROM event_store_events
            WHERE event_type = 'marketplace.listing.created'`,
        )
      ).rows.map((row) => row.graded_card);
    const inventoryEventCount = async () =>
      (await pools.inventory.query<{ events: number }>("SELECT count(*)::int AS events FROM event_store_events"))
        .rows[0]?.events;

    it("creates a raw supply row and Listing when the request claims graded details for an item Inventory holds as raw", async () => {
      await recordInventoryItem("acc_c4", null);

      const { response, services } = await post({ ...routeSnapshot(), gradedCard: graded }, inventoryBacked());

      expect(response.status).toBe(201);
      const { id } = (await response.json()) as { id: string };
      expect(await supplyRows()).toEqual([
        { item_id: snapshot().inventoryItemId, account_id: "acc_c4", graded_card: null },
      ]);
      expect(await createdListingGradedCards()).toEqual([null]);
      await expect(services.listings.loadListingState(id)).resolves.toMatchObject({
        status: "draft",
        gradedCard: null,
      });
      expect(await inventoryEventCount()).toBe(1);
    });

    it("creates a graded supply row and Listing from the details and selection Inventory holds when the request sends no details and another selection", async () => {
      await recordInventoryItem("acc_c4", graded, recordedSelection);
      expect(routeSnapshot().selectedOptions).not.toEqual(recordedSelection);

      const { response, services } = await post(routeSnapshot(), inventoryBacked());

      expect(response.status).toBe(201);
      const { id } = (await response.json()) as { id: string };
      expect(await supplyRows()).toEqual([
        { item_id: snapshot().inventoryItemId, account_id: "acc_c4", graded_card: graded },
      ]);
      expect((await pools.marketplace.query("SELECT selected_options FROM marketplace_supply_items")).rows).toEqual([
        { selected_options: recordedSelection },
      ]);
      expect(await createdListingGradedCards()).toEqual([graded]);
      await expect(services.listings.loadListingState(id)).resolves.toMatchObject({
        gradedCard: graded,
        selectedOptions: recordedSelection,
      });
      expect(await inventoryEventCount()).toBe(1);
    });

    /** Marketplace also reading the item's current record from the Inventory database, as the platform API wires it. */
    const currentInventoryBacked = () =>
      owner(
        { resolve: createInventoryItemGradedCardAuthority(pools.inventory).resolveInventoryItemGradedCard },
        { resolve: createInventoryCurrentItemAuthority(pools.inventory).resolveInventoryCurrentItem },
      );
    async function recordStorageLocation(name: string) {
      const data = snapshot();
      await createPostgresEventStore({ pool: pools.inventory }).appendToStream({
        streamId: `inventory.storage-location-${data.storageLocationId}`,
        expectedVersion: "no_stream",
        context: draftContext,
        events: [
          {
            eventType: "inventory.storage-location.created",
            payload: {
              storageLocationId: data.storageLocationId,
              accountId: "acc_c4",
              name,
              description: null,
              shipFromCode: data.shipFromCode,
              shipFromAddress: syntheticAddress,
            },
          },
        ],
      });
    }

    it("refuses a snapshot whose total Inventory no longer records, then writes the location name Inventory records", async () => {
      await recordInventoryItem("acc_c4", null);
      await recordStorageLocation("Back room");
      expect(routeSnapshot().storageLocationName).not.toBe("Back room");

      const stale = await post(
        { ...routeSnapshot(), totalQuantity: snapshot().totalQuantity + 1 },
        currentInventoryBacked(),
      );
      expect(stale.response.status).toBe(400);
      await expect(stale.response.json()).resolves.toMatchObject({
        error: { code: "listing_inventory_snapshot_invalid" },
      });
      expect(await counts()).toEqual({ items: 0, locations: 0, events: 0 });

      const { response } = await post(routeSnapshot(), currentInventoryBacked());
      expect(response.status).toBe(201);
      expect((await pools.marketplace.query("SELECT name FROM marketplace_supply_locations")).rows).toEqual([
        { name: "Back room" },
      ]);
      expect(await inventoryEventCount()).toBe(2);
    });

    describe("the quantity a new Listing's supply row takes", () => {
      const itemId = () => snapshot().inventoryItemId;
      /** An item of `created` units and one event for each later change, as Inventory records them. */
      async function recordStock(created: number, changes: readonly number[]) {
        const data = snapshot();
        await recordStorageLocation(data.storageLocationName);
        await createPostgresEventStore({ pool: pools.inventory }).appendToStream({
          streamId: `inventory.item-${itemId()}`,
          expectedVersion: "no_stream",
          context: draftContext,
          events: [
            {
              eventType: "inventory.item.created",
              payload: {
                ...data,
                itemId: itemId(),
                selectedOptions: draftMessage().snapshot.selectedOptions,
                gradedCard: null,
                totalQuantity: created,
              },
            },
            ...changes.map((quantityDelta) => ({
              eventType: "inventory.item.adjusted",
              payload: { itemId: itemId(), quantityDelta, reason: "Counted" },
            })),
          ],
        });
      }
      /** Marketplace's own projection reading the item's events up to and with `through`. */
      async function project(through: number, from = 1) {
        const handlers = buildMarketplaceInventoryProjectionHandlers(pools.marketplace);
        const events = await createPostgresEventStore({ pool: pools.inventory }).readStream({
          streamId: `inventory.item-${itemId()}`,
          fromVersion: from,
        });
        for (const { eventType, payload, streamVersion } of events.filter((event) => event.streamVersion <= through)) {
          await handlers[eventType]!(buildTransportEvent(eventType, payload, { streamVersion }));
        }
      }
      const supply = async () =>
        (
          await pools.marketplace.query<{ quantity: number; version: number; currency: string | null }>(
            `SELECT total_quantity AS quantity, last_stream_version::int AS version,
                    acquisition_cost_currency_code AS currency
               FROM marketplace_supply_items`,
          )
        ).rows;
      const creators = {
        "an import": async (quantity: number) => {
          const template = draftMessage();
          const message = { ...template, snapshot: { ...template.snapshot, totalQuantity: quantity, quantityCap: 1 } };
          await currentInventoryBacked().inventoryDraftListingConsumer.accept(message, draftContext);
        },
        "the seller": async (quantity: number) => {
          const { response } = await post({ ...routeSnapshot(), totalQuantity: quantity }, currentInventoryBacked());
          expect(response.status).toBe(201);
        },
      };

      it.each(["an import", "the seller"] as const)(
        "counts a change once when %s creates the Listing before the projection has read it",
        async (creator) => {
          await recordStock(7, [-5]);
          await project(1);
          expect(await supply()).toEqual([{ quantity: 7, version: 1, currency: "CAD" }]);

          await creators[creator](2);
          expect(await supply()).toEqual([{ quantity: 2, version: 2, currency: "CAD" }]);

          await project(2, 2);
          expect(await supply()).toEqual([{ quantity: 2, version: 2, currency: "CAD" }]);
        },
      );

      it.each(["an import", "the seller"] as const)(
        "never shows an earlier quantity while the projection catches up with what %s listed",
        async (creator) => {
          await recordStock(7, [-5, 1, -1]);
          await creators[creator](2);

          for (const version of [1, 2, 3, 4]) {
            await project(version, version);
            expect(await supply()).toEqual([{ quantity: 2, version: 4, currency: "CAD" }]);
          }
        },
      );

      it("keeps the newer quantity when an import's message is older than it", async () => {
        await recordStock(7, [-5]);
        await project(2);

        await creators["an import"](7);

        expect(await supply()).toEqual([{ quantity: 2, version: 2, currency: "CAD" }]);
      });

      it("takes the item's whole quantity when an import only added to it", async () => {
        await recordStock(7, [3]);
        await project(1);

        await creators["an import"](3);

        expect(await supply()).toEqual([{ quantity: 10, version: 2, currency: "CAD" }]);
      });
    });

    it.each([
      { label: "no such item", holder: null },
      { label: "the item under another account", holder: "acc_other" },
    ])("answers inventory_item_not_found and writes nothing when Inventory holds $label", async ({ holder }) => {
      if (holder) await recordInventoryItem(holder, graded);
      const before = await counts();

      const { response } = await post({ ...routeSnapshot(), gradedCard: graded }, inventoryBacked());

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "inventory_item_not_found" } });
      expect(await counts()).toEqual(before);
      expect(before).toEqual({ items: 0, locations: 0, events: 0 });
    });
  });
});
