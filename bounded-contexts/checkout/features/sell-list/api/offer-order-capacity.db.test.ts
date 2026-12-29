import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import { defineBoundedContextModule, type BcApiEntry } from "@chase-sets/bounded-context-module";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createAccountUserTestRequestContext,
  createMountedContextTestRuntime,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import { createMarketplaceApiClient } from "@chase-sets/marketplace/server";
import { contextManifest as orderingManifest, module as orderingModule } from "@chase-sets/ordering";
import { createOfferOrderAdmission } from "@chase-sets/ordering/server";
import type { CheckoutSellListLineRow } from "../read-model/queries";
import type { SellListReviewedLine } from "./handoff-contracts";
import { performMarketplaceHandoff } from "./marketplace-handoff";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Sell List order capacity proof.");
const describeDb = databaseUrl ? describe : describe.skip;
const names = ["marketplace", "ordering"] as const;
const seller = "acc_capacity_seller";
const buyers = ["one", "two", "three"] as const;
const batchId = "offer-acceptance:slc_capacity:sll_capacity";
const address = {
  name: "Synthetic",
  company: null,
  line1: "1 Main St",
  line2: null,
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
  phone: null,
  email: null,
};
const eventSource = defineBoundedContextModule({
  manifest: { contextName: "marketplace", apiBasePath: "/api/marketplace", streamPrefix: "marketplace." },
  schemaSql: "",
  createServices: () => ({}),
  buildApis: (): readonly BcApiEntry[] => [],
});

// Checkout's hand-off, Marketplace's API and commit, Ordering's admission and Ordering's reaction, on two databases.
describeDb("a Sell List line of several buyers at the seller's open order limit", () => {
  let pools: Readonly<Record<(typeof names)[number], PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, names, "sell_list_order_capacity");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
    await bootstrapContextDatabase(orderingModule, pools.ordering);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function setup() {
    const services = marketplaceModule.createServices(pools.marketplace, {
      commercialTermsResolver: createNoopCommercialTermsResolver(),
      offerOrderAdmission: { kind: "available", port: createOfferOrderAdmission(pools.ordering) },
    });
    const actorFor = (accountId: string) =>
      createAccountUserTestRequestContext({
        actor: { accountId, permissions: ["offers.view", "offers.manage", "listings.view"] },
      });
    await pools.marketplace.query(
      "INSERT INTO marketplace_catalog_items (catalog_item_id, title, status) VALUES ('cat_one', 'Card', 'active')",
    );
    for (const account of [seller, ...buyers.map((name) => `acc_${name}`)])
      await pools.marketplace.query(
        "INSERT INTO marketplace_account_pages (account_id, display_name, status) VALUES ($1, 'Synthetic', 'active')",
        [account],
      );
    await pools.marketplace.query(
      `INSERT INTO marketplace_supply_items
         (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
       VALUES ('inv_one', $1, 'cat_one', 'cat_one::', 'loc_one', 10)`,
      [seller],
    );
    await pools.marketplace.query(
      `INSERT INTO marketplace_listing_pages
         (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
          price_currency_code, listing_stream_version, marketplace_sales_fee_unit_amount, seller_net_unit_amount,
          fee_quote_fingerprint, quantity_cap, status)
       VALUES ('lst_one', $1, 'inv_one', 'cat_one', 'cat_one::', 10, 'USD', 2, 0, 10, 'fixture', 10, 'active')`,
      [seller],
    );
    await createPostgresEventStore({ pool: pools.marketplace }).appendToStream({
      streamId: "marketplace.listing-lst_one",
      expectedVersion: "no_stream",
      context: actorFor(seller).context!,
      events: [
        {
          eventType: "marketplace.listing.created",
          payload: {
            listingId: "lst_one",
            accountId: seller,
            inventoryItemId: "inv_one",
            catalogItemId: "cat_one",
            productId: "cat_one::",
            itemTitle: "Card",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            productMeasureSnapshot: null,
            gradedCard: null,
            storageLocationName: "Warehouse",
            shipFromCode: "CHI",
            shipFromAddress: null,
            priceAmount: "10.00",
            priceCurrencyCode: "USD",
            marketplaceSalesFeeUnitAmount: "0.00",
            sellerNetUnitAmount: "10.00",
            shippingAllowancePercentageBps: 500,
            termsScheduleId: null,
            termsAgreementId: null,
            termsResolvedAt: "2026-01-01T00:00:00.000Z",
            feeQuoteFingerprint: "fixture",
            feeLocks: [],
            quantityCap: 10,
            purchaseLimits: { maxUnitsPerOrder: null, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null },
            evidenceRequirements: null,
            evidence: [],
          },
        },
        { eventType: "marketplace.listing.published", payload: { listingId: "lst_one" } },
      ],
    });
    await pools.ordering.query(
      `INSERT INTO ordering_inventory_item_inputs
         (item_id, seller_account_id, catalog_catalog_item_id, product_id, total_quantity, updated_at,
          last_stream_version)
       VALUES ('inv_one', $1, 'cat_one', 'cat_one::', 10, now(), 1)`,
      [seller],
    );
    await pools.ordering.query(
      `INSERT INTO ordering_market_listing_inputs
         (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_title,
          ship_from_code, ship_from_address, product_measure_snapshot, price_amount, price_currency_code,
          listing_stream_version, marketplace_sales_fee_unit_amount, seller_net_unit_amount, terms_resolved_at,
          quantity_cap, status, updated_at)
       VALUES ('lst_one', $1, 'inv_one', 'cat_one', 'cat_one::', 'Card', 'CHI', $2::jsonb, $3::jsonb, 10, 'USD', 100, 0,
          10, now(), 10, 'active', now())`,
      [
        seller,
        JSON.stringify({ ...address, name: "Seller" }),
        JSON.stringify({
          catalogItemId: "cat_one",
          productId: "cat_one::",
          selectedOptions: [],
          measureVersion: "test-raw-card-v1",
          unitLengthInches: 3.5,
          unitWidthInches: 2.5,
          unitHeightInches: 0.012,
          unitWeightOunces: 0.064,
          physicalFlags: ["bendable"],
          stackBehavior: "stackable-thickness",
          source: "profile",
          confidence: "measured",
        }),
      ],
    );

    const targets = [];
    for (const name of buyers) {
      const offerId = `off_${name}` as const;
      const buyerAccountId = `acc_${name}` as const;
      await services.offers.submitOffer(
        {
          attemptId: `submit_attempt_identity_${name}`,
          offerId,
          buyerAccountId,
          catalogItemId: "cat_one",
          productId: "cat_one::",
          itemTitle: "Card",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          shippingDestinationSnapshot: address,
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityRequested: 1,
        },
        actorFor(buyerAccountId).context!,
      );
      await pools.marketplace.query(
        `INSERT INTO marketplace_offer_pages
           (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, price_amount,
            price_currency_code, last_stream_version, quantity_requested, status)
         VALUES ($1, $2, 'cat_one', 'cat_one::', 'Card', 10, 'USD', 1, 1, 'submitted')`,
        [offerId, buyerAccountId],
      );
      const quote = await services.offers.previewOfferAcceptanceTerms({
        offerId,
        sellerAccountId: seller,
        listingId: "lst_one",
      });
      targets.push({ offerId, listingId: "lst_one", feeQuoteFingerprint: quote.fee_quote_fingerprint, quantity: 1 });
    }

    const app = new Hono<AuthenticatedApiEnv>();
    app.use("*", async (c, next) => {
      const { actor, context } = actorFor(seller);
      c.set("actor", actor);
      c.set("context", context);
      await next();
    });
    for (const api of marketplaceModule.buildApis(services)) app.route(api.mountPath, api.router as never);
    const accepting: string[] = [];
    const hooks: { beforeAcceptance?: (index: number) => Promise<void> } = {};
    const client = createMarketplaceApiClient({
      baseUrl: "http://marketplace.test/api/marketplace",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.method === "POST") {
          await hooks.beforeAcceptance?.(accepting.length);
          accepting.push(new URL(request.url).pathname);
        }
        return app.fetch(request);
      },
    });
    const reviewed: SellListReviewedLine = {
      line: {
        seller_account_id: seller,
        line_id: "sll_capacity",
        line_type: "product",
        item_title: "Card",
        product_id: "cat_one::",
        quantity: buyers.length,
      } as CheckoutSellListLineRow,
      readinessAction: "smart-match",
      review: {
        lineId: "sll_capacity",
        lineType: "product",
        itemTitle: "Card",
        productId: "cat_one::",
        quantity: buyers.length,
        selectedOffer: null,
        productOfferTargets: targets,
        fallbackListing: null,
        skippedReasons: [],
      },
    };
    return { accepting, hooks, confirm: () => performMarketplaceHandoff(client, "slc_capacity", [reviewed], seller) };
  }

  async function limit(value: number) {
    await pools.ordering.query(
      `INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders) VALUES ($1, $2)
       ON CONFLICT (seller_account_id) DO UPDATE SET max_open_orders = EXCLUDED.max_open_orders`,
      [seller, value],
    );
  }

  async function acceptedOffers() {
    const { rows } = await pools.marketplace.query<{ offer_id: string }>(
      "SELECT payload->>'offerId' AS offer_id FROM event_store_events WHERE event_type = 'marketplace.offer.accepted' ORDER BY global_position",
    );
    return rows.map((row) => row.offer_id);
  }

  async function orderedBuyers() {
    const sources = new Set(
      [...orderingManifest.eventSubscriptions, ...orderingManifest.eventReactions].map(
        (subscription) => subscription.sourceContextName,
      ),
    );
    sources.delete("ordering");
    const runtime = createMountedContextTestRuntime([
      ...[...sources].map((contextName) => ({
        contextName,
        module: eventSource,
        pool: pools.marketplace,
        ports: {},
        mountRole: "source-only" as const,
      })),
      {
        contextName: "ordering",
        module: orderingModule,
        pool: pools.ordering,
        ports: { inventoryCleanupAuthority: { kind: "not-mounted" as const } },
      },
    ]);
    await runtime.subscriptionRunners
      .find((runner) => runner.projectionName === "ordering-marketplace-offer-acceptance")!
      .runOnce();
    const { rows } = await pools.ordering.query<{ buyer: string; source: string }>(
      "SELECT payload->>'buyerAccountId' AS buyer, payload->>'sourceReferenceId' AS source FROM event_store_events WHERE event_type = 'ordering.order.created'",
    );
    expect(rows.every((row) => row.source === batchId)).toBe(true);
    return rows.map((row) => row.buyer).sort();
  }

  it("refuses the line before anything is accepted when its orders don't all fit, and sells it once they do", async () => {
    const { accepting, confirm } = await setup();
    await limit(2);
    const message =
      "This sale needs 3 open orders. Your limit (2) leaves room for 2, counting sales still in progress. Ship orders or raise your limit, then try again.";
    await expect(confirm()).rejects.toMatchObject({
      message,
      reason: { status: 409, body: { error: { code: "seller_order_capacity_reached" } } },
      lines: [{ lineId: "sll_capacity", status: "not-attempted", detail: message }],
    });
    expect(accepting).toHaveLength(1);
    expect(await acceptedOffers()).toEqual([]);
    expect(await orderedBuyers()).toEqual([]);

    await limit(3);
    await expect(confirm()).resolves.toMatchObject({ completedLineIds: ["sll_capacity"] });
    expect(await acceptedOffers()).toEqual(["off_one", "off_two", "off_three"]);
    expect(await orderedBuyers()).toEqual(["acc_one", "acc_three", "acc_two"]);
  });

  it("sells the whole line, and orders for every buyer, when the limit is reached after its first acceptance", async () => {
    const { hooks, confirm } = await setup();
    await limit(3);
    hooks.beforeAcceptance = async (index) => {
      if (index !== 1) return;
      // The line's places expire, and other sales take the room.
      await pools.ordering.query("UPDATE ordering_offer_order_admissions SET expires_at = now() - interval '1 second'");
      for (const order of ["ord_1", "ord_2", "ord_3"])
        await pools.ordering.query(
          "INSERT INTO ordering_seller_open_order_claims (order_id, seller_account_id) VALUES ($1, $2)",
          [order, seller],
        );
    };
    await expect(confirm()).resolves.toMatchObject({ completedLineIds: ["sll_capacity"] });
    expect(await acceptedOffers()).toEqual(["off_one", "off_two", "off_three"]);
    expect(await orderedBuyers()).toEqual(["acc_one", "acc_three", "acc_two"]);
  });
});
