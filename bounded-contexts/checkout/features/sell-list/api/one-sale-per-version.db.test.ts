import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as checkoutModule } from "../../../index";
import { MarketplaceApiError } from "../integrations/marketplace/request-support/api-client";
import { buildCheckoutSellListProjectionHandlers } from "../read-model/projection";
import {
  checkoutOwnerRuntimeFixture,
  choices,
  marketplaceHandoffFixture,
  prepareSellerConfirmation,
  stamp,
} from "./owner-read.fixture";
import { createCheckoutSellListRuntime } from "./runtime";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for one Sell List sale at a time.");
const describeDb = databaseUrl ? describe : describe.skip;
const seller = "acc_seller" as never;
const streamId = "checkout.sell-list-acc_seller";
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: seller },
};
const saleOpen = { code: "checkout_sell_list_sale_open" };

describeDb("one sale from each version of a Sell List", () => {
  let pools: Readonly<Record<"checkout", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["checkout"], "sell_list_one_sale");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(checkoutModule, pools.checkout);
    await pools.checkout.query(
      "INSERT INTO checkout_sell_payout_readiness_pages (account_id, status, updated_at) VALUES ('acc_seller', 'ready', $1)",
      [stamp],
    );
    await pools.checkout.query(
      `INSERT INTO checkout_supply_locations (storage_location_id, account_id, name, ship_from_code, ship_from_address)
       VALUES ('loc_one', 'acc_seller', 'Shelf', 'ICT', '{}'::jsonb)`,
    );
    await pools.checkout.query(
      `INSERT INTO checkout_supply_items
         (item_id, account_id, catalog_catalog_item_id, product_id, selected_options, storage_location_id, total_quantity, updated_at)
       SELECT 'inv_' || name, 'acc_seller', 'cat_' || name, 'cat_' || name || '::', '[]'::jsonb, 'loc_one', 5, now()
       FROM unnest(ARRAY['one', 'two']) AS name`,
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  // A runtime of its own for each request, as two API servers have.
  function runtime() {
    return createCheckoutSellListRuntime({
      ...checkoutOwnerRuntimeFixture().deps,
      db: pools.checkout,
      eventStore: createPostgresEventStore({ pool: pools.checkout }),
    });
  }

  async function project() {
    const handlers = buildCheckoutSellListProjectionHandlers(pools.checkout);
    await pools.checkout.query("DELETE FROM checkout_sell_list_line_pages");
    for (const event of await createPostgresEventStore({ pool: pools.checkout }).readAll())
      await handlers[event.eventType]?.(toTransportEvent(event));
  }

  async function addLine(name: string) {
    await runtime().commandHandler({
      streamId,
      context,
      command: {
        type: "AddSellListLine",
        sellerAccountId: seller,
        lineId: `sll_${name}` as never,
        lineType: "product",
        offerId: null,
        listingId: null,
        buyerAccountId: null,
        buyerDisplayName: null,
        offerPriceAmount: null,
        catalogItemId: `cat_${name}`,
        productId: `cat_${name}::`,
        itemTitle: "Synthetic Item",
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        quantity: 1,
        fallbackMode: "create-listing",
        minimumListingPriceAmount: "10.00",
      },
    });
    await project();
  }

  async function prepared(confirmationId: string, names: readonly string[] = ["one"]) {
    const readiness = await prepareSellerConfirmation(runtime(), confirmationId, context, {
      lines: names.map((name) => ({
        lineId: `sll_${name}`,
        fallbackListing: { inventoryItemId: `inv_${name}`, priceAmount: "10.00", priceCurrencyCode: "USD" },
      })),
    });
    expect(readiness.status).toBe("ready");
    return {
      sellerAccountId: seller,
      confirmationId,
      ...choices,
      readinessSnapshotId: readiness.snapshotId,
      readinessSourceRevision: readiness.sourceRevision,
      readinessDecisions: readiness.decisions,
    };
  }

  /** Marketplace, with the listings it has on sale. It has stock for every sale, so it refuses none by itself. */
  function marketplace() {
    const api = marketplaceHandoffFixture();
    const onSale = new Set<string>();
    api.publishListing.mockImplementation(async (id) => {
      onSale.add(id);
      return { id, version: 2 } as never;
    });
    return { api, onSale };
  }

  const refused = () => new MarketplaceApiError(409, { error: { code: "fee_quote_stale", message: "Fees changed." } });

  async function confirmations() {
    const { rows } = await pools.checkout.query<{ id: string }>(
      "SELECT payload->>'confirmationId' AS id FROM event_store_events WHERE event_type = 'checkout.sell-list.checkout-confirmed' ORDER BY global_position",
    );
    return rows.map((row) => row.id);
  }

  it("lists an item once when two confirmations of the same list are sent at the same moment", async () => {
    await addLine("one");
    const requests = [await prepared("slc_first"), await prepared("slc_second")];
    const { api, onSale } = marketplace();
    const create = api.createListing.getMockImplementation()!;
    let selling = 0;
    // Holds each sale at its first write until the other one is there too, or has been refused.
    api.createListing.mockImplementation(async (body) => {
      selling += 1;
      for (let waited = 0; selling < 2 && waited < 100; waited += 1) await new Promise((go) => setTimeout(go, 10));
      return create(body);
    });

    const results = await Promise.allSettled(
      requests.map((request) => runtime().confirmSellListCheckout(request, context, api)),
    );

    expect([...onSale]).toHaveLength(1);
    expect(api.createListing).toHaveBeenCalledOnce();
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: saleOpen });
    expect(await confirmations()).toHaveLength(1);
  });

  it("finishes a sale that stopped before its listing was published when the same confirmation is repeated", async () => {
    await addLine("one");
    const [first, second] = [await prepared("slc_first"), await prepared("slc_second")];
    const { api, onSale } = marketplace();
    api.publishListing.mockRejectedValueOnce(new Error("connection lost"));
    await expect(runtime().confirmSellListCheckout(first, context, api)).rejects.toMatchObject({
      reason: { message: "connection lost" },
    });

    await expect(runtime().confirmSellListCheckout(second, context, api)).rejects.toMatchObject(saleOpen);
    expect([...onSale]).toEqual([]);

    await expect(runtime().confirmSellListCheckout(first, context, api)).resolves.toMatchObject({
      status: "confirmed",
      completedLineIds: ["sll_one"],
    });
    expect([...onSale]).toEqual(["lst_slc_first_sll_one"]);
    expect(await confirmations()).toEqual(["slc_first"]);
  });

  it("answers two requests of the same confirmation alike", async () => {
    await addLine("one");
    const request = await prepared("slc_first");
    const { api, onSale } = marketplace();
    const [left, right] = await Promise.all([
      runtime().confirmSellListCheckout(request, context, api),
      runtime().confirmSellListCheckout(request, context, api),
    ]);
    expect(right.confirmation).toEqual(left.confirmation);
    expect([...onSale]).toEqual(["lst_slc_first_sll_one"]);
    expect(await confirmations()).toEqual(["slc_first"]);
  });

  it("lets the seller review again and sell when Marketplace refused before anything was sold, also when sent twice", async () => {
    await addLine("one");
    const [first, second] = [await prepared("slc_first"), await prepared("slc_second")];
    const { api, onSale } = marketplace();
    api.publishListing.mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused());
    const results = await Promise.allSettled(
      [first, first].map((request) => runtime().confirmSellListCheckout(request, context, api)),
    );
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);

    await expect(runtime().confirmSellListCheckout(second, context, api)).resolves.toMatchObject({
      status: "confirmed",
    });
    expect([...onSale]).toEqual(["lst_slc_second_sll_one"]);
  });

  it("does not list a sold line again after a sale stopped part way, until the seller changes the list", async () => {
    await addLine("one");
    await addLine("two");
    const names = ["one", "two"];
    const [first, second] = [await prepared("slc_first", names), await prepared("slc_second", names)];
    const { api, onSale } = marketplace();
    const publish = api.publishListing.getMockImplementation()!;
    api.publishListing.mockImplementation(async (id, body) => {
      if (id === "lst_slc_first_sll_two") throw refused();
      return publish(id, body);
    });
    await expect(runtime().confirmSellListCheckout(first, context, api)).rejects.toMatchObject({
      lines: [{ lineId: "sll_one", status: "completed" }, { lineId: "sll_two" }],
    });
    await expect(runtime().confirmSellListCheckout(second, context, api)).rejects.toMatchObject(saleOpen);
    expect([...onSale]).toEqual(["lst_slc_first_sll_one"]);

    await runtime().commandHandler({
      streamId,
      context,
      command: { type: "RemoveSellListLine", lineId: "sll_one" as never },
    });
    await project();
    const rest = await prepared("slc_rest", ["two"]);
    await expect(runtime().confirmSellListCheckout(rest, context, api)).resolves.toMatchObject({
      completedLineIds: ["sll_two"],
    });
    expect([...onSale]).toEqual(["lst_slc_first_sll_one", "lst_slc_rest_sll_two"]);
  });
});
