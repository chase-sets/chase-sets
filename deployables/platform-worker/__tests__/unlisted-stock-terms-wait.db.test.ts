import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eventSubscriptionSchemaSql } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as commercialTermsModule } from "@chase-sets/commercial-terms";
import { createCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import type { MarketplaceServices } from "@chase-sets/marketplace/server";
import { module as pricingModule } from "@chase-sets/pricing";
import { createOpeningPriceReader } from "@chase-sets/pricing/server";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contexts = ["marketplace", "pricing", "commercial-terms"] as const;
const seller = "acc_synthetic_new_seller";
const product = "cat_card::";

/** A cent below the market's estimate, weighed against what the seller is charged. */
const rules = [
  {
    conditions: [],
    directive: {
      currencyCode: "USD",
      anchorChain: [{ source: "market-estimate" }],
      offset: { mode: "absolute", amount: "-0.01" },
      floor: { mode: "absolute", amount: "5.00" },
      ceiling: null,
      tolerance: { mode: "absolute", amount: "0.25" },
      rounding: { mode: "none" },
      maxMovePercent: null,
      terminal: { kind: "hold" },
      guardrails: [
        {
          kind: "shipping-threshold-snap",
          thresholdsCents: "founder-usd",
          netCostCents: [0, 0, 0, 0],
          minimumSamples: 20,
          rangeBps: 500,
        },
      ],
    },
  },
];

describeDb("opening prices of a seller whose Commercial Terms record is late", () => {
  let pools: Readonly<Record<(typeof contexts)[number], PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contexts, "unlisted_stock_terms_wait");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.marketplace.query(marketplaceModule.schemaSql);
    await pools.pricing.query(pricingModule.schemaSql);
    await pools.pricing.query(eventSubscriptionSchemaSql);
    await pools["commercial-terms"].query(commercialTermsModule.schemaSql);
    await seed();
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  async function seed() {
    await pools.marketplace.query(
      `INSERT INTO marketplace_catalog_items (catalog_item_id, title, status, product_measure_snapshots)
       VALUES ('cat_card', 'Synthetic Card', 'published', $1)`,
      [
        JSON.stringify([
          {
            catalogItemId: "cat_card",
            productId: product,
            selectedOptions: [],
            measureVersion: "pm_synthetic",
            unitLengthInches: 3.5,
            unitWidthInches: 2.5,
            unitHeightInches: 0.01,
            unitWeightOunces: 0.1,
            physicalFlags: ["bendable"],
            stackBehavior: "stackable-thickness",
            source: "profile",
            confidence: "measured",
          },
        ]),
      ],
    );
    await pools.marketplace.query(
      `INSERT INTO marketplace_supply_locations
         (storage_location_id, account_id, name, ship_from_code, ship_from_address)
       VALUES ('loc_synthetic', $1, 'Main', 'CHI', $2)`,
      [
        seller,
        JSON.stringify({
          name: "Seller",
          line1: "1 Test Way",
          city: "Testville",
          state: "IL",
          postalCode: "60601",
          country: "US",
        }),
      ],
    );
    await pools.marketplace.query(
      `INSERT INTO marketplace_supply_items
         (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
       VALUES ('inv_synthetic', $1, 'cat_card', $2, 'loc_synthetic', 1)`,
      [seller, product],
    );
    await pools.pricing.query(
      `INSERT INTO pricing_market_price_estimates
         (catalog_catalog_item_id, product_id, estimate_version, window_started_at, window_ended_at, amount,
          currency_code, confidence, platform_verified_trade_count, platform_trade_count, external_comp_count,
          estimated_at, fresh_until, disclosure, updated_at)
       VALUES ('cat_card', $1, 1, now(), now(), 9.00, 'USD', 'medium', 3, 3, 0, now(), '2100-01-01', 'account', now())`,
      [product],
    );
    await pools.pricing.query(
      `INSERT INTO pricing_repricing_policies
         (policy_id, seller_account_id, name, status, scope_kind, rules, max_changes_per_day, created_at, updated_at)
       VALUES ('rpp_synthetic', $1, 'Synthetic', 'active', 'all-listings', $2::jsonb, 5, now(), now())`,
      [seller, JSON.stringify(rules)],
    );
    await pools["commercial-terms"].query(
      `INSERT INTO platform_policy_documents
         (document_id, policy_key, context_name, schema_summary, status, value, effective_from, created_at, updated_at)
       VALUES ('cts_synthetic', 'commercial-terms.marketplace-sales-fee-schedule', 'commercial-terms', 'synthetic',
         'active', $1::jsonb, '2026-01-01', '2026-01-01', '2026-01-01')`,
      [
        JSON.stringify({
          label: "Standard",
          marketplaceSalesFeePercentageBps: 500,
          marketplaceSalesFeeFixedAmount: "0.00",
          marketplaceSalesFeeCapAmount: "25.00",
          shippingAllowancePercentageBps: 500,
        }),
      ],
    );
  }

  /** The worker's own runner over its own services. Identity already knows the seller, as it does in production. */
  function worker() {
    const commercialTermsResolver = createCommercialTermsResolver({
      db: pools["commercial-terms"],
      accountSource: {
        getAccount: async (accountId) => ({ account_id: accountId, account_type: "personal", status: "active" }),
      },
    });
    const pricing = pricingModule.createServices(pools.pricing, {
      commercialTermsResolver,
      channelConnectionIdentityReader: { resolve: async () => null },
    });
    const marketplace = marketplaceModule.createServices(pools.marketplace, {
      commercialTermsResolver,
      openingPrices: createOpeningPriceReader(() => pricing),
    }) as MarketplaceServices;
    const error = vi.fn();
    const [runner] = marketplaceModule.workerJobFactories.createMarketplaceUnlistedStockWorkRunners({
      services: { marketplace },
      controlPlane: { claimScheduledRunner: async () => true, recordScheduledRunnerCompleted: vi.fn() },
      logger: { info: vi.fn(), warn: vi.fn(), error },
    } as never);
    return { unlistedStock: marketplace.unlistedStock, runner: runner!, error };
  }

  const items = async () =>
    (
      await pools.marketplace.query<{ price_amount: string | null; price_basis: string | null }>(
        "SELECT price_amount::text AS price_amount, price_basis FROM marketplace_unlisted_stock_review_items",
      )
    ).rows;
  const due = () => pools.marketplace.query("UPDATE marketplace_unlisted_stock_reviews SET available_at = now()");

  it("waits for the record instead of pricing on what Identity knows, and prices once it is there", async () => {
    const { unlistedStock, runner, error } = worker();
    await unlistedStock.start(seller);
    await runner.runOnce();
    expect((await unlistedStock.read(seller)).review).toMatchObject({ status: "pricing", revision: 1 });
    expect(await items()).toEqual([]);
    expect(error.mock.calls.map(([, fields]) => [fields.item, fields.errorCode])).toEqual([
      [seller, "prices-wait-account-terms"],
    ]);

    await pools["commercial-terms"].query(
      `INSERT INTO commercial_terms_account_pages
         (account_id, name, display_name, account_type, status, updated_at)
       VALUES ($1, 'Synthetic', 'Synthetic', 'personal', 'active', now())`,
      [seller],
    );
    await due();
    await runner.runOnce();
    expect((await unlistedStock.read(seller)).review).toMatchObject({ status: "ready", revision: 2 });
    expect(await items()).toEqual([{ price_amount: "8.99", price_basis: "rules" }]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("waits while the fee schedule states a share that is no whole number", async () => {
    const { unlistedStock, runner, error } = worker();
    await pools["commercial-terms"].query(
      `INSERT INTO commercial_terms_account_pages
         (account_id, name, display_name, account_type, status, updated_at)
       VALUES ($1, 'Synthetic', 'Synthetic', 'personal', 'active', now())`,
      [seller],
    );
    await pools["commercial-terms"].query(
      `UPDATE platform_policy_documents SET value = value || '{"marketplaceSalesFeePercentageBps":"x"}'::jsonb`,
    );
    await unlistedStock.start(seller);
    await runner.runOnce();
    expect(await items()).toEqual([]);
    expect(error.mock.calls.map(([, fields]) => fields.errorCode)).toEqual(["prices-wait-fee-document"]);
  });
});
