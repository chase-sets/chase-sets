import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createNoopCommercialTermsResolver, type CommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { createPostgresEventStore, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createPolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { bootstrapContextDatabase, eventSubscriptionSchemaSql } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as pricingModule } from "../../../index";
import { createEconomicsServices, type EconomicsServices } from "../../economics/api/services";
import { toEconomicsForPricingGoal, type EconomicsResolution } from "../../economics/domain/resolution";
import { listDemandCurvesAsOf } from "../../market-estimates/read-model/demand-curve-queries";
import { shippingEvidenceHandlers } from "../../market-trades/integrations/source/shipping-evidence";
import { sha256 } from "../../repricing-policies/domain/portfolio/portfolio";
import { resolvePricingGoal, type RepricingRule } from "../../repricing-policies/domain/domain";
import { listRepricingActivity } from "../api/activity";
import type { ChannelUnitsSoldTogetherReader } from "../read-model/channel-units-sold-together";
import { createRepricingEngineRuntime, type RepricingMarketplaceGateway } from "../api/runtime";
import type { RepricingListingEvaluation } from "../domain/evaluate";
import {
  repricingPolicyEvaluatedEventType,
  type RepricingPolicyEvaluatedEvent,
  type RepricingPolicyListingTrace,
} from "../domain/fact";
import * as roundPlanner from "../domain/round";
import { goalAnchor, goalDirective, parityCurve } from "./curve-objective-fixture";
import { interceptedPool } from "./intercepted-pool";
import type { RepricingHealthContribution } from "../api/health-summary";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const product = { catalogItemId: "cat_goal_round", productId: "prod_goal_round" };
const seller = "acc_goal_round";
const policyId = "rpp_goal_round";
// Listing ids sort in this order, which the daily change budget admits.
const listings = {
  noInventoryItem: "lst_goal_a_no_item",
  percentile: "lst_goal_b_percentile",
  profit: "lst_goal_c_profit",
} as const;
const context: EventStoreContext = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_goal_round", forAccountId: seller },
};
// Quantity 2 matches the profit-per-day rule; the default rule prices at a fixed percentile.
const rules: RepricingRule[] = [
  {
    conditions: [{ type: "quantity-at-least", quantity: 2 }],
    directive: goalDirective({ anchorChain: [goalAnchor("profit-per-day", {}), { source: "market-estimate" }] }),
  },
  { conditions: [], directive: goalDirective() },
];
const syntheticTerms: CommercialTermsResolver = {
  ...createNoopCommercialTermsResolver(),
  resolveListingTerms: async (input) => ({
    accountId: input.accountId,
    accountType: "business",
    basisAmount: input.amount,
    marketplaceSalesFeeUnitAmount: "0.00",
    sellerNetUnitAmount: input.amount,
    marketplaceSalesFeePercentageBps: 1_075,
    marketplaceSalesFeeFixedAmount: "0.30",
    marketplaceSalesFeeCapAmount: null,
    shippingAllowancePercentageBps: 0,
    scheduleId: "synthetic-goal-round-schedule",
    agreementId: null,
    resolvedAt: input.effectiveAt!,
  }),
};

function normalized(trace: RepricingListingEvaluation | RepricingPolicyListingTrace) {
  const { listingId, targetPriceAmount, ruleIndex, anchor, exhaustedAnchors, clamps, flags, skipReason } = trace;
  return { listingId, targetPriceAmount, ruleIndex, anchor, exhaustedAnchors, clamps, flags, skipReason };
}

describeDb("curve-objective rounds through live, preview and dry-run pages", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<"pricing", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["pricing"], "curve_objective_round_9309");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.pricing;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pool.query(pricingModule.schemaSql);
    // Economics reads projection checkpoints, which the runtime composes beside every module schema.
    await pool.query(eventSubscriptionSchemaSql);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => closeMultiContextTestPools(pools));

  async function seed(maxChangesPerDay = 100) {
    await pool.query(
      `INSERT INTO pricing_market_listing_inputs
         (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
          price_currency_code, quantity_cap, status, updated_at, last_stream_version)
       VALUES ($1, $4, NULL, $5, $6, 10, 'USD', 2, 'active', now(), 1),
              ($2, $4, 'inv_goal_percentile', $5, $6, 10, 'USD', 1, 'active', now(), 1),
              ($3, $4, 'inv_goal_profit', $5, $6, 10, 'USD', 2, 'active', now(), 1)`,
      [
        listings.noInventoryItem,
        listings.percentile,
        listings.profit,
        seller,
        product.catalogItemId,
        product.productId,
      ],
    );
    await pool.query(
      `INSERT INTO pricing_repricing_policies
         (policy_id, seller_account_id, name, status, scope_kind, rules, max_changes_per_day, created_at, updated_at)
       VALUES ($1, $2, 'Goals', 'active', 'all-listings', $3::jsonb, $4, now(), now())`,
      [policyId, seller, JSON.stringify(rules), maxChangesPerDay],
    );
    await pool.query(
      `INSERT INTO pricing_market_price_estimates
         (catalog_catalog_item_id, product_id, estimate_version, window_started_at, window_ended_at, amount,
          currency_code, band_low_amount, band_high_amount, confidence, platform_verified_trade_count,
          platform_trade_count, external_comp_count, estimated_at, fresh_until, disclosure, updated_at)
       VALUES ($1, $2, 1, now(), now(), 9.00, 'USD', 9.00, 9.00, 'medium', 3, 3, 0, now(), '2100-01-01', 'account', now())`,
      [product.catalogItemId, product.productId],
    );
    await pool.query(
      `INSERT INTO pricing_demand_curve_versions
         (catalog_item_id, product_id, version, provider_condition, provider_variant, provider_language, fingerprint,
          model_version, policy_revision_id, ladder_method, anchor_condition, exposure_start_reason, sales_coverage,
          supply_status, own_seller_exclusion_applied, built_at, currency_code, fresh_until)
       VALUES ($1, $2, 1, 'Near Mint', 'Normal', 'English', 'synthetic-goal-round', 'synthetic', 'synthetic-policy',
         'synthetic', NULL, 'history-window', 'synthetic', 'observed', true, now() - interval '1 hour', 'USD',
         '2100-01-01')`,
      [product.catalogItemId, product.productId],
    );
    await pool.query(
      `INSERT INTO pricing_demand_curve_points
         (catalog_item_id, product_id, version, percentile, price_amount, buyer_arrival_interval_days,
          competing_seller_count, store_win_share, median_sell_days, qualifying_sale_count, history_capped, hopeless,
          supply_status)
       SELECT $1, $2, 1, point.percentile, point.price_amount, point.buyer_arrival_interval_days,
         point.competing_seller_count, point.store_win_share, point.median_sell_days, point.qualifying_sale_count,
         point.history_capped, point.hopeless, point.supply_status
       FROM jsonb_to_recordset($3::jsonb) AS point(percentile integer, price_amount numeric(12,2),
         buyer_arrival_interval_days numeric(20,8), competing_seller_count integer, store_win_share numeric(12,10),
         median_sell_days numeric(20,8), qualifying_sale_count integer, history_capped boolean, hopeless boolean,
         supply_status text)`,
      [
        product.catalogItemId,
        product.productId,
        JSON.stringify(
          parityCurve.points.map((point) => ({
            percentile: point.percentile,
            price_amount: point.priceAmount,
            buyer_arrival_interval_days: point.buyerArrivalIntervalDays,
            competing_seller_count: point.competingSellerCount,
            store_win_share: point.storeWinShare,
            median_sell_days: point.medianSellDays,
            qualifying_sale_count: point.qualifyingSaleCount,
            history_capped: point.historyCapped,
            hopeless: point.hopeless,
            supply_status: point.supplyStatus,
          })),
        ),
      ],
    );
  }

  function harness(
    options: Readonly<{
      commercialTermsResolver?: CommercialTermsResolver;
      failingSql?: RegExp | undefined;
      afterStatement?: (sql: string) => Promise<void>;
      channelUnitsSoldTogether?: ChannelUnitsSoldTogetherReader;
    }> = {},
  ) {
    const eventStore = createPostgresEventStore({ pool });
    const real = createEconomicsServices({
      eventStore,
      db: pool,
      policies: createPolicyRuntime({ eventStore, db: pool }),
      commercialTermsResolver: options.commercialTermsResolver ?? syntheticTerms,
      channelConnectionIdentityReader: { resolve: async () => null },
    });
    const resolve = vi.fn<EconomicsServices["resolve"]>((request) => real.resolve(request));
    const statements: string[] = [];
    const basketReads: { sql: string; values?: readonly unknown[] }[] = [];
    const db = interceptedPool(pool, async (sql, values, next) => {
      statements.push(sql);
      if (sql.includes("remaining_cents")) basketReads.push({ sql, values });
      if (options.failingSql?.test(sql)) throw new Error("synthetic curve read outage");
      const result = await next();
      await options.afterStatement?.(sql);
      return result;
    });
    const services = createRepricingEngineRuntime({
      db,
      eventStore,
      economics: { ...real, resolve },
      channelUnitsSoldTogether: options.channelUnitsSoldTogether,
    });
    const curveQueries = () => ({
      versions: statements.filter((sql) => sql.includes("pricing_demand_curve_versions")).length,
      points: statements.filter((sql) => sql.includes("pricing_demand_curve_points")).length,
    });
    const gateway: RepricingMarketplaceGateway = {
      readListing: async () => null,
      applyBulkListingPriceUpdates: vi.fn<RepricingMarketplaceGateway["applyBulkListingPriceUpdates"]>(
        async ({ updates }) => ({
          items: updates.map((item) => ({ listingId: item.listingId, outcome: "applied", version: 3 })),
        }),
      ),
      pauseListing: vi.fn(async () => undefined),
      publishListing: vi.fn(async () => undefined),
    };
    const runLive = async () => {
      await services.enqueueMarketPriceSignal({
        ...product,
        amount: "9.00",
        previousAmount: "8.00",
        context,
        trigger: {
          kind: "market-price-estimated",
          eventId: "goal-round",
          signalVersion: "1",
          occurredAt: new Date().toISOString(),
        },
      });
      return services.processNextEvaluationJob({
        claimOwnerId: "goal-round-live",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => gateway,
      });
    };
    const reset = () => {
      statements.length = 0;
      resolve.mockClear();
    };
    return { eventStore, services, resolve, curveQueries, runLive, reset, basketReads, gateway };
  }

  const expectedRequest = (effectiveAt: string) => ({
    accountId: seller,
    scope: { kind: "native-marketplace" },
    catalogItemId: product.catalogItemId,
    inventoryItemId: "inv_goal_profit",
    marketUnitPrice: { amount: "9.00", currency: "usd" },
    quantity: 1,
    effectiveAt,
  });

  it("reads one curve per page, resolves Economics once per listing that needs it, and evaluates identically", async () => {
    await seed();
    const { eventStore, services, resolve, curveQueries, runLive, reset } = harness();
    const plan = vi.spyOn(roundPlanner, "planRepricingRound");

    reset();
    const now = new Date().toISOString();
    const preview = await services.previewProductRound({ ...product, now });
    expect(curveQueries()).toEqual({ versions: 1, points: 1 });
    expect(resolve.mock.calls).toEqual([[expectedRequest(now)]]);
    const resolution: EconomicsResolution = await resolve.mock.results[0]!.value;
    expect(resolution.kind).toBe("resolved");

    reset();
    const run = await services.enqueueDryRun(
      {
        sellerAccountId: seller,
        body: { scope: { kind: "all-listings" }, excludedListingIds: [], rules, maxChangesPerDay: 100 },
        replacingPolicyId: policyId,
      },
      context,
    );
    await services.processNextDryRunJob({ claimOwnerId: "goal-round-dry", claimTtlMs: 30_000 });
    expect(curveQueries()).toEqual({ versions: 1, points: 1 });
    const capturedAt = new Date(run!.requestedAt).toISOString();
    expect(resolve.mock.calls).toEqual([
      [expectedRequest(capturedAt)],
      [{ ...expectedRequest(capturedAt), inventoryItemId: "inv_goal_percentile" }],
    ]);
    const dry = await services.listDryRunTraces(seller, run!.dryRunId);
    const healthRows = await pool.query<{ listing_id: string; health: RepricingHealthContribution }>(
      "SELECT listing_id, health FROM pricing_repricing_dry_run_traces WHERE dry_run_id = $1",
      [run!.dryRunId],
    );
    for (const trace of dry.filter((trace) => trace.anchor?.source === "curve-objective")) {
      const contribution = healthRows.rows.find((row) => row.listing_id === trace.listingId)!.health;
      expect(contribution.modeled?.medianDays).toBe(trace.anchor!.goal!.forecastMedianSellDays);
      expect(contribution.modeled?.forecastStatus).toBe(trace.anchor!.goal!.forecastStatus);
    }

    reset();
    const plannedBefore = plan.mock.results.length;
    await expect(runLive()).resolves.toBe(1);
    expect(curveQueries()).toEqual({ versions: 1, points: 1 });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls[0]![0]).toMatchObject({ ...expectedRequest(now), effectiveAt: expect.any(String) });
    const live: readonly RepricingListingEvaluation[] = plan.mock.results[plannedBefore]!.value;

    const curve = (await listDemandCurvesAsOf(pool, { identities: [product], asOf: now }))[0]!;
    const profit = resolvePricingGoal("profit-per-day", 1)!.solve({
      curve: { currencyCode: curve.currencyCode!, version: curve.version, points: curve.points },
      economics: toEconomicsForPricingGoal(resolution),
      parameters: {},
    });
    if (profit.kind !== "decision") throw new Error(`profit-per-day returned ${profit.reason}.`);
    const goalAnchorTrace = (goalId: string, amount: string) => ({
      source: "curve-objective",
      amount,
      stratum: "curve-objective",
      contributingListingCount: 0,
      goal: expect.objectContaining({ goalId, goalVersion: 1, curveVersion: 1 }),
    });
    const expected = [
      {
        listingId: listings.noInventoryItem,
        targetPriceAmount: "9.00",
        ruleIndex: 0,
        anchor: { source: "market-estimate", amount: "9.00", stratum: "market-estimate", contributingListingCount: 0 },
        exhaustedAnchors: [{ source: "curve-objective", state: "absent", reason: "economics-unavailable" }],
        clamps: { floor: false, ceiling: false, maxMove: false },
        flags: [],
        skipReason: null,
      },
      {
        listingId: listings.percentile,
        targetPriceAmount: "8.75",
        ruleIndex: 1,
        anchor: goalAnchorTrace("fixed-percentile", "8.75"),
        exhaustedAnchors: [],
        clamps: { floor: false, ceiling: false, maxMove: false },
        flags: [],
        skipReason: null,
      },
      {
        listingId: listings.profit,
        targetPriceAmount: profit.selectedPriceAmount,
        ruleIndex: 0,
        anchor: goalAnchorTrace("profit-per-day", profit.selectedPriceAmount),
        exhaustedAnchors: [],
        clamps: { floor: false, ceiling: false, maxMove: false },
        flags: [],
        skipReason: null,
      },
    ];
    const byListing = (items: readonly (RepricingListingEvaluation | RepricingPolicyListingTrace)[]) =>
      [...items].sort((left, right) => left.listingId.localeCompare(right.listingId)).map(normalized);
    expect(byListing(preview)).toEqual(expected);
    expect(byListing(live)).toEqual(byListing(preview));
    expect(byListing(dry)).toEqual(byListing(preview));

    const fact = (await eventStore.readAll()).find((event) => event.eventType === repricingPolicyEvaluatedEventType)!;
    const data = fact.payload as RepricingPolicyEvaluatedEvent["data"];
    expect(data.goalInputs).toEqual({ curveVersion: 1, economicsResolved: 1, economicsUnavailable: 1 });
    expect(data.listings.map((trace) => [trace.listingId, trace.outcome])).toEqual([
      [listings.noInventoryItem, "changed"],
      [listings.percentile, "changed"],
      [listings.profit, "changed"],
    ]);
  });

  async function seedShippingRule(fromOrders = false) {
    await seed();
    const shippingRules: RepricingRule[] = [
      {
        conditions: [],
        directive: goalDirective({
          anchorChain: [{ source: "market-estimate" }],
          guardrails: [
            {
              kind: "shipping-threshold-snap",
              thresholdsCents: [900],
              ...(fromOrders ? { costSource: "orders" as const, netCostCents: [] } : { netCostCents: [0, 100] }),
              minimumSamples: 20,
              rangeBps: 1000,
            },
          ],
        }),
      },
    ];
    await pool.query("UPDATE pricing_repricing_policies SET rules = $1::jsonb WHERE policy_id = $2", [
      JSON.stringify(shippingRules),
      policyId,
    ]);
    return shippingRules;
  }

  it("snaps from native delivered orders and versions both the observed costs and their nearby units", async () => {
    await seedShippingRule(true);
    // One extra trade has no postage, so the unfiltered sample cannot pass as the observed one.
    await pool.query(
      `INSERT INTO pricing_market_trades(order_id,line_id,inventory_item_id,seller_account_id,buyer_account_id,
        catalog_catalog_item_id,product_id,unit_price_amount,currency_code,quantity,sale_channel,shipment_id,
        sold_at,settled_at,updated_at)
        SELECT 'o'||n,'line','sku',$1,'buyer','other','product',CASE WHEN n<30 THEN 8.99 ELSE 9.00 END,
          'USD',1,'listing','s'||n,now()-interval '1 day',now()-interval '1 hour',now()-interval '1 hour'
        FROM generate_series(10,50) AS n`,
      [seller],
    );
    const handlers = shippingEvidenceHandlers(pool);
    const recordedAt = new Date(Date.now() - 3_600_000).toISOString();
    const project = (id: string, type: string, data: object, streamVersion = 1) =>
      handlers[type]!({ id, type, data, streamVersion, timing: { recordedAt } } as never);
    const observations = [];
    for (let n = 10; n < 50; n++) {
      const orderId = "o" + n;
      const shipmentId = "s" + n;
      const shipping = n < 30 ? "1.00" : "0.00";
      observations.push({ subtotal: n < 30 ? 899 : 900, netCents: n < 30 ? 0 : 100 });
      await project("order" + n, "ordering.order.created", {
        orderId,
        sellerAccountId: seller,
        lines: [{ lineId: "line" }],
        itemSubtotalAmount: n < 30 ? "8.99" : "9.00",
        shippingChargeAmount: shipping,
      });
      await project("payout" + n, "payments.payment-captured", {
        orderIds: [orderId],
        processorName: "stripe",
        currencyCode: "USD",
        sellerPayouts: [{ orderId, sellerAccountId: seller, sellerShippingPayoutAmount: shipping }],
      });
      await project("pack" + n, "fulfillment.shipment.created", {
        orderId,
        shipmentId,
        sellerAccountId: seller,
        lines: [{ orderLineId: "line", quantity: 1 }],
        shippingPlanSnapshot: { packageCount: 1, packages: [{ packageId: "p" + n }] },
      });
      await project(
        "label" + n,
        "fulfillment.shipment.label-attached",
        {
          shipmentId,
          postageProviderMode: "production",
          postageProviderLabelId: "l" + n,
          postageCurrency: "USD",
          postageAmountCents: 100,
        },
        2,
      );
    }
    const { services } = harness();
    const preview = async () =>
      (await services.previewProductRound({ ...product, now: new Date().toISOString() })).find(
        (trace) => trace.listingId === listings.percentile,
      )!;
    const samples = [
      { unitCents: 899, remainingCents: 0, units: 20 },
      { unitCents: 900, remainingCents: 0, units: 21 },
    ];
    const observedSamples = observations.map(({ subtotal }) => ({ unitCents: subtotal, remainingCents: 0, units: 1 }));
    const basketVersion = sha256([seller, "USD", samples, observations, observedSamples]);
    expect(await preview()).toMatchObject({
      targetPriceAmount: "8.99",
      shippingThresholdSnap: {
        outcome: "snapped",
        sampleCount: 40,
        basketVersion,
        policy: { expectedCost: 1 },
        candidate: { expectedCost: 0 },
      },
    });
    await project("void", "fulfillment.shipment.label-voided", { shipmentId: "s30" }, 3);
    const held = await preview();
    expect(held).toMatchObject({
      targetPriceAmount: "9.00",
      shippingThresholdSnap: { sampleCount: 39, reason: "insufficient-samples" },
    });
    expect(held.shippingThresholdSnap!.basketVersion).not.toBe(basketVersion);
  });

  it("learns from the seller's TCGplayer orders too in preview, dry run and live when the rule names its own costs", async () => {
    const shippingRules = await seedShippingRule();
    await pool.query(
      `INSERT INTO pricing_market_trades (order_id,line_id,seller_account_id,buyer_account_id,
         catalog_catalog_item_id,product_id,unit_price_amount,currency_code,quantity,sale_channel,sold_at,updated_at)
       SELECT 'ord_' || n,'line',$1,'buyer','other','product',9,'USD',1,'listing',
         now() - interval '1 day',now() - interval '1 hour'
       FROM generate_series(1,5) AS n`,
      [seller],
    );
    const channelUnitsSoldTogether = vi.fn<ChannelUnitsSoldTogetherReader>(async () => [
      { unitCents: 900, remainingCents: 0, units: 13 },
      { unitCents: 900, remainingCents: 500, units: 2 },
    ]);
    const { eventStore, services, runLive } = harness({ channelUnitsSoldTogether });
    const now = new Date().toISOString();
    const preview = await services.previewProductRound({ ...product, now });
    expect(channelUnitsSoldTogether.mock.calls).toEqual([
      [
        {
          accountId: seller,
          since: new Date(Date.parse(now) - 90 * 86_400_000).toISOString(),
          asOf: now,
          unitCents: [{ minimum: 450, maximum: 1_800 }],
        },
      ],
    ]);
    const run = await services.enqueueDryRun(
      {
        sellerAccountId: seller,
        body: { scope: { kind: "all-listings" }, rules: shippingRules, maxChangesPerDay: 100 },
        replacingPolicyId: policyId,
      },
      context,
    );
    await services.processNextDryRunJob({ claimOwnerId: "shipping-dry", claimTtlMs: 30_000 });
    const dry = await services.listDryRunTraces(seller, run!.dryRunId);
    await expect(runLive()).resolves.toBe(1);
    const event = (await eventStore.readAll()).find((entry) => entry.eventType === repricingPolicyEvaluatedEventType)!;
    const samples = [
      { unitCents: 900, remainingCents: 0, units: 18 },
      { unitCents: 900, remainingCents: 500, units: 2 },
    ];
    for (const traces of [preview, dry, (event.payload as RepricingPolicyEvaluatedEvent["data"]).listings])
      expect(traces.find((trace) => trace.listingId === listings.percentile)).toMatchObject({
        targetPriceAmount: "8.99",
        shippingThresholdSnap: {
          outcome: "snapped",
          sampleCount: 20,
          basketVersion: sha256([seller, "USD", samples]),
        },
      });
    // Without those orders the five sales here are too few.
    expect(
      (await harness().services.previewProductRound({ ...product, now })).find(
        (trace) => trace.listingId === listings.percentile,
      ),
    ).toMatchObject({
      targetPriceAmount: "9.00",
      shippingThresholdSnap: { sampleCount: 5, reason: "insufficient-samples" },
    });
  });

  it("does not ask for TCGplayer orders when a rule takes its costs from Chase Sets orders, and fails a round that cannot read them", async () => {
    const channelUnitsSoldTogether = vi.fn<ChannelUnitsSoldTogetherReader>(async () => {
      throw new Error("synthetic order history outage");
    });
    const { services } = harness({ channelUnitsSoldTogether });
    await seedShippingRule(true);
    await services.previewProductRound({ ...product });
    expect(channelUnitsSoldTogether).not.toHaveBeenCalled();
    await pool.query("UPDATE pricing_repricing_policies SET rules = $1::jsonb WHERE policy_id = $2", [
      JSON.stringify([
        {
          conditions: [],
          directive: goalDirective({
            anchorChain: [{ source: "market-estimate" }],
            guardrails: [
              {
                kind: "shipping-threshold-snap",
                thresholdsCents: [900],
                netCostCents: [0, 100],
                minimumSamples: 20,
                rangeBps: 1000,
              },
            ],
          }),
        },
      ]),
      policyId,
    ]);
    await expect(services.previewProductRound({ ...product })).rejects.toThrow("synthetic order history outage");
  });
  it("learns the same seller baskets in preview, dry run and live and keeps applied sales through a no-op", async () => {
    const shippingRules = await seedShippingRule();
    await pool.query(
      `INSERT INTO pricing_market_trades (order_id,line_id,seller_account_id,buyer_account_id,
         catalog_catalog_item_id,product_id,unit_price_amount,currency_code,quantity,sale_channel,
         sold_at,updated_at,excluded,exclusion_reason)
       SELECT 'ord_' || n,'line',CASE WHEN n = 22 THEN 'acc_other' ELSE $1 END,'buyer','other','product',
         9,CASE WHEN n=23 THEN 'CAD' ELSE 'USD' END,CASE WHEN n=21 THEN 2 ELSE 1 END,'listing',
         now() - CASE WHEN n=24 THEN interval '91 days' ELSE interval '1 day' END, now() - interval '1 hour',
         n=25,CASE WHEN n=25 THEN 'cancelled' END
       FROM generate_series(1,25) AS n`,
      [seller],
    );
    // A partial order must not be counted as a solo sale after window filtering.
    await pool.query(
      `INSERT INTO pricing_market_trades (order_id,line_id,seller_account_id,buyer_account_id,
      catalog_catalog_item_id,product_id,unit_price_amount,currency_code,quantity,sale_channel,sold_at,updated_at)
      VALUES ('ord_24','recent',$1,'buyer','other','product',9,'USD',1,'listing',now() - interval '1 day',now() - interval '1 hour')`,
      [seller],
    );
    const { eventStore, services, runLive } = harness();
    const preview = await services.previewProductRound({ ...product, now: new Date().toISOString() });
    const run = await services.enqueueDryRun(
      {
        sellerAccountId: seller,
        body: { scope: { kind: "all-listings" }, rules: shippingRules, maxChangesPerDay: 100 },
        replacingPolicyId: policyId,
      },
      context,
    );
    await services.processNextDryRunJob({ claimOwnerId: "shipping-dry", claimTtlMs: 30_000 });
    const dry = await services.listDryRunTraces(seller, run!.dryRunId);
    await expect(runLive()).resolves.toBe(1);
    const event = (await eventStore.readAll()).find((entry) => entry.eventType === repricingPolicyEvaluatedEventType)!;
    const data = event.payload as RepricingPolicyEvaluatedEvent["data"];
    for (const traces of [preview, dry, data.listings]) {
      const priced = traces.find((trace) => trace.listingId === listings.percentile)!;
      expect(priced).toMatchObject({
        targetPriceAmount: "8.99",
        shippingThresholdSnap: {
          outcome: "snapped",
          sampleCount: 22,
          curveVersion: 1,
          basketVersion: expect.any(String),
          economicsRevision: expect.any(String),
        },
      });
      expect(priced.shippingThresholdSnap!.policy!.expectedCost).toBeCloseTo(20 / 22);
      expect(traces.find((trace) => trace.listingId === listings.noInventoryItem)).toMatchObject({
        targetPriceAmount: "9.00",
        shippingThresholdSnap: { outcome: "kept", reason: "economics-unavailable" },
      });
    }
    await services.projectors[0]!.handlers[event.eventType]!(toTransportEvent(event));
    // The new evaluation is visible in Activity but does not publish a price.
    const noOp = {
      ...data,
      evaluationId: "evl_later_noop",
      evaluatedAt: new Date(Date.parse(data.evaluatedAt) + 60_000).toISOString(),
      listingsChanged: 0,
      listingsSkipped: data.listings.length,
      listings: data.listings.map(({ shippingThresholdSnap: _comparison, ...trace }) => ({
        ...trace,
        currentPriceAmount: trace.targetPriceAmount!,
        outcome: "skipped" as const,
        skipReason: "within-tolerance" as const,
      })),
    };
    await eventStore.appendToStream({
      streamId: "pricing.repricing-evaluation-later-noop",
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: repricingPolicyEvaluatedEventType, payload: noOp }],
    });
    const last = (await eventStore.readAll()).find(
      (entry) => (entry.payload as { evaluationId?: string }).evaluationId === noOp.evaluationId,
    )!;
    await services.projectors[0]!.handlers[last.eventType]!(toTransportEvent(last));
    await pool.query(
      `INSERT INTO pricing_market_trades (order_id,line_id,seller_account_id,buyer_account_id,inventory_item_id,
         catalog_catalog_item_id,product_id,unit_price_amount,currency_code,quantity,sale_channel,
         order_created_at,sold_at,updated_at)
       SELECT 'later_' || n,'line',$1,'buyer','inv_goal_percentile',$2,$3,
         CASE WHEN n=2 THEN 9 ELSE 8.99 END,'USD',2,'listing',
         $4::timestamptz + CASE WHEN n=3 THEN interval '-1 day' ELSE interval '1 hour' END,
         $4::timestamptz + interval '2 hours',$4::timestamptz + interval '2 hours'
       FROM generate_series(1,3) AS n`,
      [seller, product.catalogItemId, product.productId, data.evaluatedAt],
    );
    const activity = await listRepricingActivity(pool, {
      accountId: seller,
      policyId,
      limit: 10,
      now: new Date(Date.parse(data.evaluatedAt) + 86_400_000).toISOString(),
    });
    expect(activity.rows.find((row) => row.listingId === listings.percentile)).toMatchObject({
      evaluationId: noOp.evaluationId,
      trace: { outcome: "skipped" },
      shippingThresholdSales: {
        evaluationId: data.evaluationId,
        priceAmount: "8.99",
        decision: "snapped",
        units: 2,
        firstSoldAt: expect.any(String),
        currencyCode: "USD",
      },
    });
    expect(data.listings.find((trace) => trace.listingId === listings.percentile)).toMatchObject({
      outcome: "changed",
      priceCurrencyCode: "USD",
    });
    const salesAt = async () =>
      (
        await listRepricingActivity(pool, {
          accountId: seller,
          policyId,
          limit: 10,
          now: new Date(Date.parse(data.evaluatedAt) + 86_400_000).toISOString(),
        })
      ).rows.find((row) => row.listingId === listings.percentile)!.shippingThresholdSales;

    // The seller then edits the listing to EUR at the same amount. Sales stay counted in the applied USD.
    await pool.query(`UPDATE pricing_market_listing_inputs SET price_currency_code = 'EUR' WHERE listing_id = $1`, [
      listings.percentile,
    ]);
    await pool.query(
      `INSERT INTO pricing_market_trades (order_id,line_id,seller_account_id,buyer_account_id,inventory_item_id,
         catalog_catalog_item_id,product_id,unit_price_amount,currency_code,quantity,sale_channel,
         order_created_at,sold_at,updated_at)
       VALUES ('later_eur','line',$1,'buyer','inv_goal_percentile',$2,$3,8.99,'EUR',5,'listing',
         $4::timestamptz + interval '1 hour',$4::timestamptz + interval '2 hours',$4::timestamptz + interval '2 hours')`,
      [seller, product.catalogItemId, product.productId, data.evaluatedAt],
    );
    expect(await salesAt()).toMatchObject({ evaluationId: data.evaluationId, units: 2, currencyCode: "USD" });

    // A change recorded before the currency was traced names none, and no sales are counted against a guess.
    const legacy = {
      ...data,
      evaluationId: "evl_legacy_changed",
      evaluatedAt: new Date(Date.parse(data.evaluatedAt) + 120_000).toISOString(),
      listings: data.listings.map(({ priceCurrencyCode: _currency, ...trace }) => trace),
    };
    await eventStore.appendToStream({
      streamId: "pricing.repricing-evaluation-legacy-changed",
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: repricingPolicyEvaluatedEventType, payload: legacy }],
    });
    const recorded = (await eventStore.readAll()).find(
      (entry) => (entry.payload as { evaluationId?: string }).evaluationId === legacy.evaluationId,
    )!;
    await services.projectors[0]!.handlers[recorded.eventType]!(toTransportEvent(recorded));
    expect(await salesAt()).toMatchObject({
      evaluationId: legacy.evaluationId,
      priceAmount: "8.99",
      decision: "snapped",
      units: null,
      currencyCode: null,
    });
  });

  it("prefilters seller orders with the indexed evidence window before qualifying all their lines", async () => {
    await bootstrapContextDatabase(pricingModule, pool);
    await seedShippingRule();
    const { services, basketReads } = harness();
    await services.previewProductRound({ ...product, now: new Date().toISOString() });
    // Most of this seller's tape is outside the evidence window. Check the
    // real query plan, not just the presence of a date predicate in the SQL.
    await pool.query(
      `INSERT INTO pricing_market_trades (order_id,line_id,seller_account_id,buyer_account_id,
      catalog_catalog_item_id,product_id,unit_price_amount,currency_code,quantity,sale_channel,sold_at,updated_at)
      SELECT 'old_' || n,'line',$1,'buyer','other','product',9,'USD',1,'listing',
        now() - CASE WHEN n <= 20 THEN interval '1 day' ELSE interval '1 year' END,now()
      FROM generate_series(1,5000) AS n`,
      [seller],
    );
    await pool.query("ANALYZE pricing_market_trades");
    type Node = {
      Plans?: Node[];
      "Actual Rows"?: number;
      "Subplan Name"?: string;
      "Index Name"?: string;
      "Index Cond"?: string;
    };
    type Plan = { "QUERY PLAN": { Plan: Node }[] };
    const nodes = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
    expect(basketReads).toHaveLength(1);
    const { sql: basketRead, values } = basketReads[0]!;
    const measured = await pool.query<Plan>(`EXPLAIN (ANALYZE, FORMAT JSON) ${basketRead}`, values);
    const actual = nodes(measured.rows[0]!["QUERY PLAN"][0]!.Plan);
    expect(actual.find((node) => node["Subplan Name"] === "CTE candidates")?.["Actual Rows"]).toBe(20);

    // Check index eligibility independently of the optimizer's preferred
    // plan on a small fixture. The setting is local to this transaction.
    await withPgTransaction(pool, async (db) => {
      await db.query("SET LOCAL enable_seqscan = off");
      const eligible = await db.query<Plan>(`EXPLAIN (FORMAT JSON) ${basketRead}`, values);
      const scans = nodes(eligible.rows[0]!["QUERY PLAN"][0]!.Plan);
      const index = scans.find((node) => node["Index Name"] === "pricing_market_trades_seller_sold_order_idx");
      expect(index?.["Index Cond"]).toMatch(/seller_account_id.*sold_at.*sold_at/s);
    });
  });

  it("applies the daily change budget to goal-priced listings exactly as to existing anchors", async () => {
    await seed(2);
    const { eventStore, runLive } = harness();
    await expect(runLive()).resolves.toBe(1);
    const fact = (await eventStore.readAll()).find((event) => event.eventType === repricingPolicyEvaluatedEventType)!;
    expect(
      (fact.payload as RepricingPolicyEvaluatedEvent["data"]).listings.map((trace) => [
        trace.listingId,
        trace.outcome,
        trace.skipReason,
      ]),
    ).toEqual([
      [listings.noInventoryItem, "changed", null],
      [listings.percentile, "changed", null],
      [listings.profit, "skipped", "budget-exhausted"],
    ]);
  });

  it("traces unavailable Economics as a reason and completes the round", async () => {
    await seed();
    const { eventStore, resolve, runLive } = harness({
      commercialTermsResolver: {
        ...syntheticTerms,
        resolveListingTerms: async () => {
          throw new Error("synthetic Commercial Terms outage");
        },
      },
    });
    await expect(runLive()).resolves.toBe(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(await resolve.mock.results[0]!.value).toMatchObject({ kind: "unavailable", reason: "terms-unavailable" });
    const data = (await eventStore.readAll()).find((event) => event.eventType === repricingPolicyEvaluatedEventType)!
      .payload as RepricingPolicyEvaluatedEvent["data"];
    expect(data.goalInputs).toEqual({ curveVersion: 1, economicsResolved: 0, economicsUnavailable: 2 });
    expect(data.listings.find((trace) => trace.listingId === listings.profit)).toMatchObject({
      targetPriceAmount: "9.00",
      anchor: { source: "market-estimate" },
      exhaustedAnchors: [{ source: "curve-objective", state: "absent", reason: "economics-unavailable" }],
      outcome: "changed",
    });
  });

  it.each([
    { failure: "an Economics resolve", economicsOutage: true, name: "RepricingEconomicsResolveError" },
    { failure: "a curve read", failingSql: /pricing_demand_curve_versions/, name: "RepricingDemandCurveReadError" },
  ])("fails the round job with a named error when $failure throws", async ({ economicsOutage, failingSql, name }) => {
    await seed();
    const { eventStore, resolve, runLive } = harness({ failingSql });
    const outage = new Error(economicsOutage ? "synthetic Economics outage" : "synthetic curve read outage");
    if (economicsOutage) resolve.mockRejectedValue(outage);
    await expect(runLive()).rejects.toMatchObject({ name, cause: { message: outage.message } });
    expect(
      (await eventStore.readAll()).filter((event) => event.eventType === repricingPolicyEvaluatedEventType),
    ).toEqual([]);
  });

  it("completes the round when a stored purchase date is far outside the observation window", async () => {
    await seed();
    const other = "acc_goal_round_other";
    const otherListing = "lst_goal_d_other";
    await pool.query(
      `INSERT INTO pricing_market_listing_inputs
         (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
          price_currency_code, quantity_cap, status, updated_at, last_stream_version)
       VALUES ($1, $2, 'inv_goal_other', $3, $4, 10, 'USD', 1, 'active', now(), 1)`,
      [otherListing, other, product.catalogItemId, product.productId],
    );
    await pool.query(
      `INSERT INTO pricing_repricing_policies
         (policy_id, seller_account_id, name, status, scope_kind, rules, max_changes_per_day, created_at, updated_at)
       VALUES ('rpp_goal_round_other', $1, 'Goals', 'active', 'all-listings', $2::jsonb, 100, now(), now())`,
      [other, JSON.stringify(rules)],
    );
    await pool.query(
      `INSERT INTO pricing_inventory_acquisition_lots
         (account_id, inventory_item_id, event_stream_version, quantity, occurrence_kind, acquired_at,
          occurrence_source, last_source_event_id, last_source_event_recorded_at)
       VALUES ($1, 'inv_goal_profit', 1, 1, 'occurred', '0026-12-01T00:00:00Z', 'seller-supplied', 'evt_0026', now()),
              ($1, 'inv_goal_profit', 2, 1, 'occurred', '0005-12-25T00:00:00Z', 'import-supplied', 'evt_0005', now()),
              ($1, 'inv_goal_profit', 3, 1, 'occurred', '0044-03-15 00:00:00+00 BC', 'import-supplied', 'evt_bc', now()),
              ($1, 'inv_goal_profit', 4, 1, 'occurred', now() - interval '3 days', 'seller-supplied', 'evt_recent', now())`,
      [seller],
    );
    const { eventStore, resolve, runLive } = harness();

    await expect(runLive()).resolves.toBe(1);
    expect(await resolve.mock.results[0]!.value).toMatchObject({ kind: "resolved" });
    const evaluated = (await eventStore.readAll())
      .filter((event) => event.eventType === repricingPolicyEvaluatedEventType)
      .flatMap((event) => (event.payload as RepricingPolicyEvaluatedEvent["data"]).listings);
    expect(evaluated.map((trace) => [trace.listingId, trace.outcome]).sort()).toEqual([
      [listings.noInventoryItem, "changed"],
      [listings.percentile, "changed"],
      [listings.profit, "changed"],
      [otherListing, "changed"],
    ]);
  });

  it("requeues a round whose goal-curve read meets a previous-release round and runs that trigger after", async () => {
    await seed();
    const leaseKey = JSON.stringify(["pricing:product-round", product.catalogItemId, product.productId]);
    const legacy = await pool.connect();
    let entered = false;
    // The old round takes the session lock while this round reads its goal curve, after admission.
    const { eventStore, services, runLive, gateway } = harness({
      afterStatement: async (sql) => {
        if (entered || !sql.includes("pricing_demand_curve_versions")) return;
        entered = true;
        await legacy.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [leaseKey]);
      },
    });
    const jobs = async () =>
      (await pool.query("SELECT status, attempt_count FROM pricing_repricing_evaluation_jobs")).rows;
    const facts = async () =>
      (await eventStore.readAll()).filter((event) => event.eventType === repricingPolicyEvaluatedEventType);
    try {
      await expect(runLive()).resolves.toBe(0);
      expect(entered).toBe(true);
      expect(gateway.applyBulkListingPriceUpdates).not.toHaveBeenCalled();
      expect(await facts()).toEqual([]);
      expect((await pool.query("SELECT 1 FROM pricing_repricing_daily_change_budgets")).rows).toEqual([]);
      expect(await jobs()).toEqual([{ status: "queued", attempt_count: 1 }]);
      await legacy.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [leaseKey]);
    } finally {
      legacy.release();
    }
    await pool.query("UPDATE pricing_repricing_evaluation_jobs SET next_eligible_at = now()");
    await expect(
      services.processNextEvaluationJob({
        claimOwnerId: "goal-round-live-after",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => gateway,
      }),
    ).resolves.toBe(1);
    expect(gateway.applyBulkListingPriceUpdates).toHaveBeenCalledOnce();
    expect(
      (await facts()).map((event) => (event.payload as RepricingPolicyEvaluatedEvent["data"]).trigger.eventId),
    ).toEqual(["goal-round"]);
    expect(await jobs()).toEqual([{ status: "completed", attempt_count: 2 }]);
  });

  it("decodes and projects a recorded v1 evaluated event without the goal fields", async () => {
    const { eventStore, services } = harness();
    await pool.query(
      `INSERT INTO pricing_repricing_policies
         (policy_id, seller_account_id, name, status, scope_kind, rules, max_changes_per_day, created_at, updated_at)
       VALUES ($1, $2, 'Recorded', 'active', 'all-listings', '[]', 10, now(), now())`,
      [policyId, seller],
    );
    const evaluatedAt = "2026-10-01T12:00:00.000Z";
    const recorded: RepricingPolicyEvaluatedEvent["data"] = {
      schemaVersion: 1,
      evaluationId: "evaluation-recorded-v1",
      policyId,
      policyRevision: "1",
      sellerAccountId: seller,
      ...product,
      trigger: { kind: "daily-drift-sweep", eventId: "event-recorded-v1", signalVersion: "1", occurredAt: evaluatedAt },
      listingsEvaluated: 1,
      listingsChanged: 1,
      listingsSkipped: 0,
      listings: [
        {
          listingId: listings.percentile,
          currentPriceAmount: "10.00",
          targetPriceAmount: "9.50",
          ruleIndex: 0,
          anchor: {
            source: "market-estimate",
            amount: "9.50",
            stratum: "market-estimate",
            contributingListingCount: 0,
          },
          exhaustedAnchors: [{ source: "lowest-competing-ask", state: "absent" }],
          clamps: { floor: true, ceiling: false, maxMove: false },
          flags: ["floor-binding"],
          outcome: "changed",
          skipReason: null,
        },
      ],
      signalToEvaluationLatencyMs: 0,
      evaluatedAt,
    };
    await eventStore.appendToStream({
      streamId: "pricing.repricing-evaluation-recorded-v1",
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: repricingPolicyEvaluatedEventType, payload: recorded }],
    });
    const [stored] = await eventStore.readAll();
    expect(stored!.payload).toEqual(recorded);
    await services.projectors[0]!.handlers[stored!.eventType]!(toTransportEvent(stored!));
    const activity = await listRepricingActivity(pool, {
      accountId: seller,
      policyId,
      limit: 10,
      now: "2026-10-02T00:00:00.000Z",
    });
    expect(activity.rows.map((row) => [row.listingId, row.trace])).toEqual([
      [listings.percentile, recorded.listings[0]],
    ]);
    expect(activity.filterCounts).toMatchObject({ changed: 1, "floor-binding": 1 });
  });
});
