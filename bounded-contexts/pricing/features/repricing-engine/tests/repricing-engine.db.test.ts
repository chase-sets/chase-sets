import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { createPolicyResolver } from "@chase-sets/platform-policy/resolver";
import {
  createMultiContextTestSnapshots,
  resetMultiContextTestSchemas,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgPoolClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { RepricingPolicyId } from "@chase-sets/primitives/typed-ids";
import { module as pricingModule } from "../../../index";
import { buildPricingMarketplaceInputProjectionHandlers } from "../../recommendations/integrations/source/source-projection";
import { buildRepricingPolicyProjectionHandlers } from "../../repricing-policies/read-model/projection";
import type { RepricingRule } from "../../repricing-policies/domain/domain";
import { createRepricingPolicyRuntime } from "../../repricing-policies/api/runtime";
import { createRepricingConfigurationWriter } from "../../repricing-policies/api/configuration";
import type { RepricingPolicyEvaluatedEvent, RepricingPolicyListingTrace } from "../domain/fact";
import { REPRICING_ENGINE_LAUNCH_POLICY_VALUE, repricingEnginePolicy } from "../domain/policy";
import {
  readProductRoundState,
  recordProductRoundDirection,
  reserveProductRoundCooldown,
} from "../read-model/product-round-state";
import { pricingProductRoundLeaseTable, pricingRepricingEngineSchemaMigrations } from "../read-model/schema";
import { createRepricingEngineRuntime, type RepricingMarketplaceGateway } from "../api/runtime";
import { buildCompetingAskRepricingReactionHandlers } from "../integrations/signal-reactions";
import { buildRepricingEvaluationProjectionHandlers } from "../read-model/projection";
import { listAssignedRepricingProducts, loadRepricingRoundInputs } from "../read-model/queries";
import { buildRepricingHaltProjectionHandlers } from "../../repricing-policies/read-model/halt-projection";
import { RowLeaseLostError } from "@chase-sets/event-core-postgres/row-lease";
import { economicsNeverResolved, roundCapture } from "./round-capture-fixture";
import { interceptedPool } from "./intercepted-pool";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

function event(type: string, data: Record<string, unknown>, streamId: string, streamVersion: number) {
  return {
    type,
    streamId,
    streamVersion,
    data,
    timing: { recordedAt: "2026-07-17T12:00:00.000Z" },
  } as never;
}

const context = {
  tenantId: "ten_1" as never,
  audit: { performedByUserId: "usr_system" as never, forAccountId: "acc_seller" as never },
};

const defaultRule: RepricingRule = {
  conditions: [],
  directive: {
    currencyCode: "USD",
    anchorChain: [{ source: "lowest-competing-ask" }, { source: "market-estimate" }],
    offset: { mode: "absolute", amount: "-0.01" },
    floor: { mode: "absolute", amount: "5.00" },
    ceiling: null,
    tolerance: { mode: "absolute", amount: "0.25" },
    rounding: { mode: "none" },
    maxMovePercent: null,
    terminal: { kind: "hold" },
  },
};

describeDb("pricing signal-reactive repricing engine (#4331)", () => {
  let snapshots: MultiContextTestSnapshots<"pricing"> | undefined;
  let pools: Readonly<Record<"pricing", PgTransactionalPool>>;

  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(databaseBaseUrl!, "pricing_repricing_engine", {
      pricing: (pool) => pool.query(pricingModule.schemaSql),
    });
  });

  beforeEach(async () => {
    pools = await snapshots!.restore();
  });

  afterAll(async () => snapshots?.close());
  afterEach(() => vi.useRealTimers());

  async function seedRound(
    pool: PgTransactionalPool,
    input: Readonly<{
      listingPrices: readonly string[];
      maxChangesPerDay?: number;
      policyId?: RepricingPolicyId;
      rule?: RepricingRule;
      product?: Readonly<{ catalogItemId: string; productId: string }>;
      listingPrefix?: string;
    }>,
  ) {
    const listingHandlers = buildPricingMarketplaceInputProjectionHandlers(pool);
    const policyId = input.policyId ?? "rpp_1";
    const seededProduct = input.product ?? { catalogItemId: "cat_1", productId: "cat_1::" };
    const listingIds = input.listingPrices.map((_, index) => `${input.listingPrefix ?? "lst_policy"}_${index + 1}`);
    for (const [index, priceAmount] of input.listingPrices.entries()) {
      const listingId = listingIds[index]!;
      await listingHandlers["marketplace.listing.created"]!(
        event(
          "marketplace.listing.created",
          {
            listingId,
            accountId: "acc_seller",
            ...seededProduct,
            priceAmount,
            priceCurrencyCode: "USD",
            quantityCap: 1,
          },
          `marketplace.listing-${listingId}`,
          1,
        ),
      );
      await listingHandlers["marketplace.listing.published"]!(
        event("marketplace.listing.published", {}, `marketplace.listing-${listingId}`, 2),
      );
    }
    await listingHandlers["marketplace.listing.created"]!(
      event(
        "marketplace.listing.created",
        {
          listingId: "lst_competitor",
          accountId: "acc_competitor",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          priceAmount: "12.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
        },
        "marketplace.listing-lst_competitor",
        1,
      ),
    );
    await listingHandlers["marketplace.listing.published"]!(
      event("marketplace.listing.published", {}, "marketplace.listing-lst_competitor", 2),
    );

    const policyHandlers = buildRepricingPolicyProjectionHandlers(pool);
    const policies = createRepricingPolicyRuntime({
      configuration: createRepricingConfigurationWriter({ pool, eventStore: createPostgresEventStore({ pool }) }),
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
      goalAdoptions: async () => [],
    });
    const created = await policies.commandHandler({
      streamId: policies.streamIdForPolicy(policyId),
      context,
      command: {
        type: "CreateRepricingPolicy",
        policyId,
        accountId: "acc_seller",
        name: "Reactive",
        scope: { kind: "listing-set", listingIds },
        excludedListingIds: [],
        rules: [input.rule ?? defaultRule],
        maxChangesPerDay: input.maxChangesPerDay ?? 100,
        createdAt: "2026-07-17T11:00:00.000Z",
      },
    });
    for (const stored of created.storedEvents) {
      await policyHandlers[stored.eventType]!(toTransportEvent(stored));
    }
    await pool.query(
      `INSERT INTO pricing_market_price_estimates (
         catalog_catalog_item_id, product_id, estimate_version,
         window_started_at, window_ended_at, amount, currency_code,
         band_low_amount, band_high_amount, confidence,
         platform_verified_trade_count, platform_trade_count, external_comp_count,
         previous_amount, estimated_at, fresh_until, disclosure, updated_at
       ) VALUES (
         $1, $2, 2,
         '2026-07-01T00:00:00.000Z', '2026-07-17T12:00:00.000Z', '11.00', 'usd',
         '10.00', '12.00', 'medium', 3, 5, 0,
         '10.00', '2026-07-17T12:00:00.000Z', '2026-07-18T12:00:00.000Z', 'account',
         '2026-07-17T12:00:00.000Z'
       )`,
      [seededProduct.catalogItemId, seededProduct.productId],
    );
    return { listingIds, policyId };
  }

  function gateway(
    outcomeForListing: (listingId: string) => "applied" | "no_op" | "conflict" | "error",
    beforePublish?: (listingId: string) => void,
    beforePause?: (listingId: string) => void,
  ) {
    const calls: Parameters<RepricingMarketplaceGateway["applyBulkListingPriceUpdates"]>[0]["updates"][] = [];
    const pauseCalls: string[] = [];
    const publishCalls: string[] = [];
    const expectedVersions: Array<readonly ["price" | "pause" | "publish", string, number | undefined]> = [];
    const value: RepricingMarketplaceGateway & {
      calls: typeof calls;
      pauseCalls: typeof pauseCalls;
      publishCalls: typeof publishCalls;
      expectedVersions: typeof expectedVersions;
    } = {
      calls,
      pauseCalls,
      publishCalls,
      expectedVersions,
      readListing: async () => null,
      applyBulkListingPriceUpdates: async (body) => {
        calls.push(body.updates);
        return {
          items: body.updates.map(({ listingId, expectedVersion }) => {
            expectedVersions.push(["price", listingId, expectedVersion]);
            const outcome = outcomeForListing(listingId);
            return { listingId, outcome, version: expectedVersion + (outcome === "applied" ? 1 : 0) };
          }),
        };
      },
      pauseListing: async (listingId, body) => {
        expectedVersions.push(["pause", listingId, body.expectedVersion]);
        beforePause?.(listingId);
        pauseCalls.push(listingId);
      },
      publishListing: async (listingId, body) => {
        expectedVersions.push(["publish", listingId, body.expectedVersion]);
        beforePublish?.(listingId);
        publishCalls.push(listingId);
      },
    };
    return value;
  }

  async function evaluationFacts(pool: PgTransactionalPool) {
    const eventStore = createPostgresEventStore({ pool });
    const events = await eventStore.readAll();
    return events.filter((stored) => stored.eventType === "pricing.repricing-policy.evaluated");
  }

  const product = { catalogItemId: "cat_1", productId: "cat_1::" };
  const launch = REPRICING_ENGINE_LAUNCH_POLICY_VALUE;
  const now = "2026-07-17T12:00:00.000Z";

  function signal(eventId: string) {
    return {
      ...product,
      amount: "11.00",
      previousAmount: "10.00",
      context,
      trigger: {
        kind: "market-price-estimated" as const,
        eventId,
        signalVersion: eventId,
        occurredAt: new Date().toISOString(),
      },
    };
  }

  const pausingRule: RepricingRule = {
    conditions: [],
    directive: {
      ...defaultRule.directive,
      anchorChain: [{ source: "market-estimate" }],
      terminal: { kind: "pause", reason: "Required pricing input is unavailable." },
    },
  };

  /** Runs one signalled round and returns what its fact says about each listing. */
  async function runSignalRound(
    pool: PgTransactionalPool,
    eventId: string,
    marketplace: RepricingMarketplaceGateway,
    options: Readonly<{ afterRoundPlanned?: () => Promise<void> }> = {},
  ) {
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    await runtime.enqueueMarketPriceSignal(signal(eventId));
    await runtime.processNextEvaluationJob({
      claimOwnerId: `worker:${eventId}`,
      claimTtlMs: 30_000,
      marketplaceGatewayForAccount: () => marketplace,
      ...options,
    });
    return (await evaluationFacts(pool))
      .map(({ payload }) => payload as RepricingPolicyEvaluatedEvent["data"])
      .filter(({ trigger }) => trigger.eventId === eventId)
      .flatMap(({ listings }) =>
        listings.map(({ listingId, outcome, skipReason }) => ({ listingId, outcome, skipReason })),
      );
  }

  async function stopPolicy(mode: "pause" | "halt") {
    const pool = pools.pricing;
    const eventStore = createPostgresEventStore({ pool });
    const controls = createRepricingPolicyRuntime({
      eventStore,
      db: pool,
      configuration: createRepricingConfigurationWriter({ pool, eventStore }),
      goalAdoptions: async () => [],
    });
    if (mode === "pause")
      await controls.executeOwnedRepricingPolicy({
        policyId: "rpp_1",
        accountId: "acc_seller",
        context,
        command: { type: "PauseRepricingPolicy", pausedAt: new Date().toISOString() },
      });
    else await controls.setHalt("acc_seller", true, context);
    const handlers = { ...buildRepricingPolicyProjectionHandlers(pool), ...buildRepricingHaltProjectionHandlers(pool) };
    for (const stored of await eventStore.readAll()) await handlers[stored.eventType]?.(toTransportEvent(stored));
  }

  it.each(["marketplace.listing.auto-unlisted", "marketplace.listing.operator-unlisted"] as const)(
    "prices the product again without the listings that %s took off sale",
    async (removal) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00", "9.00"] });
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        db: pool,
        eventStore: createPostgresEventStore({ pool }),
      });
      const inputs = buildPricingMarketplaceInputProjectionHandlers(pool);
      const reactions = buildCompetingAskRepricingReactionHandlers(runtime);
      const removed = (listingId: string) => event(removal, {}, `marketplace.listing-${listingId}`, 3);
      await inputs[removal]!(removed("lst_policy_2"));
      await inputs[removal]!(removed("lst_competitor"));
      await reactions[removal]!({
        ...(removed("lst_competitor") as object),
        id: "evt_removed",
        ...context,
        timing: { occurredAt: now, recordedAt: now },
      } as never);
      const marketplace = gateway(() => "applied");
      expect(
        await runtime.processNextEvaluationJob({
          claimOwnerId: "worker:removed",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => marketplace,
        }),
      ).toBe(1);

      // The market estimate less a cent, not the removed competitor's 12.00 less a cent.
      expect(marketplace.calls.flat()).toEqual([
        expect.objectContaining({ listingId: "lst_policy_1", priceAmount: "10.99" }),
      ]);

      // A later deliberate publish puts a listing back.
      await inputs["marketplace.listing.published"]!(
        event("marketplace.listing.published", {}, "marketplace.listing-lst_policy_2", 4),
      );
      const { listings } = await loadRepricingRoundInputs(pool, { product, ...roundCapture() });
      expect(listings.map(({ listingId }) => listingId)).toEqual(["lst_policy_1", "lst_policy_2"]);
    },
  );

  it.each(["pause", "halt"] as const)(
    "BEFORE selection %s omits assignments and inputs with no command or fact",
    async (mode) => {
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00", "9.00"] });
      expect((await loadRepricingRoundInputs(pool, { product, ...roundCapture() })).listings).toHaveLength(2);
      expect(await listAssignedRepricingProducts(pool, { after: null, limit: 10 })).toEqual([product]);
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: createPostgresEventStore({ pool }),
        db: pool,
      });
      await runtime.enqueueMarketPriceSignal(signal(`evt_synthetic_before_${mode}`));
      await stopPolicy(mode);
      expect((await loadRepricingRoundInputs(pool, { product, ...roundCapture() })).listings).toEqual([]);
      expect(await listAssignedRepricingProducts(pool, { after: null, limit: 10 })).toEqual([]);
      const marketplace = gateway(() => "applied");
      expect(
        await runtime.processNextEvaluationJob({
          claimOwnerId: "synthetic_7911",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => marketplace,
        }),
      ).toBe(1);
      expect(marketplace.calls).toEqual([]);
      expect(marketplace.pauseCalls).toEqual([]);
      expect(marketplace.publishCalls).toEqual([]);
      expect(await evaluationFacts(pool)).toEqual([]);
    },
  );

  it.each(["pause", "halt"] as const)(
    "AFTER captured load %s records policy-precondition-failed for every listing without a command",
    async (mode) => {
      const pool = pools.pricing;
      const { listingIds } = await seedRound(pool, { listingPrices: ["8.00", "9.00"] });
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: createPostgresEventStore({ pool }),
        db: pool,
      });
      await runtime.enqueueMarketPriceSignal(signal(`evt_synthetic_after_${mode}`));
      const marketplace = gateway(() => "applied");
      const afterRoundPlanned = vi.fn(async () => {
        expect((await loadRepricingRoundInputs(pool, { product, ...roundCapture() })).listings).toHaveLength(2);
        await stopPolicy(mode);
      });
      expect(
        await runtime.processNextEvaluationJob({
          claimOwnerId: "synthetic_7911",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => marketplace,
          afterRoundPlanned,
        }),
      ).toBe(1);
      expect(afterRoundPlanned).toHaveBeenCalledOnce();
      expect(marketplace.calls).toEqual([]);
      expect(marketplace.pauseCalls).toEqual([]);
      expect(marketplace.publishCalls).toEqual([]);
      const facts = await evaluationFacts(pool);
      expect(facts).toHaveLength(1);
      const data = facts[0]!.payload as RepricingPolicyEvaluatedEvent["data"];
      expect(data.listings).toHaveLength(listingIds.length);
      for (const listingId of listingIds)
        expect(data.listings).toContainEqual(
          expect.objectContaining({ listingId, outcome: "skipped", skipReason: "policy-precondition-failed" }),
        );
    },
  );

  it("does not report a pause it never asked for when the policy stops after the round was planned", async () => {
    const pool = pools.pricing;
    const { listingIds } = await seedRound(pool, { listingPrices: ["8.00"], rule: pausingRule });
    await pool.query("DELETE FROM pricing_market_price_estimates");
    const marketplace = gateway(() => "applied");
    const traces = await runSignalRound(pool, "evt_stopped_before_pause", marketplace, {
      afterRoundPlanned: () => stopPolicy("pause"),
    });
    expect(marketplace.pauseCalls).toEqual([]);
    expect(traces).toEqual([
      { listingId: listingIds[0], outcome: "skipped", skipReason: "policy-precondition-failed" },
    ]);
  });

  describe("when a listing has moved past the version Pricing last recorded", () => {
    type CurrentListing = NonNullable<Awaited<ReturnType<RepricingMarketplaceGateway["readListing"]>>>;
    const unchanged: CurrentListing = {
      version: 7,
      status: "active",
      pauseReason: null,
      priceAmount: "8.0",
      priceCurrencyCode: "USD",
    };
    const reading = (listing: Partial<CurrentListing> | null, beforePause?: (listingId: string) => void) => ({
      ...gateway(() => "applied", undefined, beforePause),
      readListing: async () => (listing ? { ...unchanged, ...listing } : null),
    });

    it("writes the price over the listing's own version when only something else about it changed", async () => {
      const pool = pools.pricing;
      const { listingIds } = await seedRound(pool, { listingPrices: ["8.00"] });
      const marketplace = reading({});
      await runSignalRound(pool, "evt_listing_photo_added", marketplace);
      expect(marketplace.expectedVersions).toEqual([["price", listingIds[0], 7]]);
    });

    it.each<readonly [string, Partial<CurrentListing> | null]>([
      ["its price changed", { priceAmount: "9.00" }],
      ["its price cannot be read", { priceAmount: "unknown" }],
      ["its currency changed", { priceCurrencyCode: "CAD" }],
      ["it was taken off sale", { status: "paused", pauseReason: "seller" }],
      ["it cannot be found", null],
    ])("sends the version it planned on, which Marketplace refuses, when %s", async (_case, listing) => {
      const pool = pools.pricing;
      const { listingIds } = await seedRound(pool, { listingPrices: ["8.00"] });
      const marketplace = reading(listing);
      await runSignalRound(pool, "evt_listing_changed", marketplace);
      expect(marketplace.expectedVersions).toEqual([["price", listingIds[0], 2]]);
    });

    it("still sends the price when the listing cannot be read", async () => {
      const pool = pools.pricing;
      const { listingIds } = await seedRound(pool, { listingPrices: ["8.00"] });
      const marketplace = {
        ...gateway(() => "applied"),
        readListing: async () => {
          throw new Error("synthetic listing read failure");
        },
      };
      await runSignalRound(pool, "evt_listing_unreadable", marketplace);
      expect(marketplace.expectedVersions).toEqual([["price", listingIds[0], 2]]);
    });

    it.each<readonly [string, Partial<CurrentListing>, number]>([
      ["over its own version when only its price changed", { priceAmount: "9.00" }, 7],
      ["with a version it has moved past when it is already paused", { version: 2, status: "paused" }, 1],
    ])("pauses a listing %s", async (_case, listing, expectedVersion) => {
      const pool = pools.pricing;
      const { listingIds } = await seedRound(pool, { listingPrices: ["8.00"], rule: pausingRule });
      await pool.query("DELETE FROM pricing_market_price_estimates");
      const marketplace = reading(listing);
      await runSignalRound(pool, "evt_listing_changed_before_pause", marketplace);
      expect(marketplace.expectedVersions).toEqual([["pause", listingIds[0], expectedVersion]]);
    });

    it.each([
      [
        "another change got there first",
        () => createEventStoreError("concurrency_conflict", "The Listing changed after the caller decided."),
        "manual-edit-conflict",
        [],
      ],
      [
        "Marketplace fails to pause it",
        () => new Error("synthetic pause failure"),
        "command-error",
        [["pricing.repricing.pause-failed", { listingId: "lst_policy_1", errorName: "Error", errorCode: null }]],
      ],
    ] as const)("finishes the round for the other listing when %s", async (_case, failure, skipReason, warnings) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const pool = pools.pricing;
      const { listingIds } = await seedRound(pool, { listingPrices: ["8.00", "8.00"], rule: pausingRule });
      await pool.query("DELETE FROM pricing_market_price_estimates");
      const marketplace = reading({}, (listingId) => {
        if (listingId === listingIds[0]) throw failure();
      });
      const traces = await runSignalRound(pool, "evt_paused_by_seller", marketplace);
      expect(marketplace.expectedVersions).toEqual([
        ["pause", listingIds[0], 7],
        ["pause", listingIds[1], 7],
      ]);
      expect(traces).toEqual([
        { listingId: listingIds[0], outcome: "skipped", skipReason },
        { listingId: listingIds[1], outcome: "pause-requested", skipReason: "terminal-pause" },
      ]);
      expect(warn.mock.calls).toEqual(warnings);
      warn.mockRestore();
      expect((await pool.query("SELECT listing_id FROM pricing_repricing_policy_listing_pauses")).rows).toEqual([
        { listing_id: listingIds[1] },
      ]);
    });

    it("ends the round when the product lease is lost while a listing is being paused", async () => {
      const pool = pools.pricing;
      const { listingIds } = await seedRound(pool, { listingPrices: ["8.00", "8.00"], rule: pausingRule });
      await pool.query("DELETE FROM pricing_market_price_estimates");
      const lost = new RowLeaseLostError("synthetic_round_leases");
      const marketplace = reading({}, () => {
        throw lost;
      });
      await expect(runSignalRound(pool, "evt_lease_lost", marketplace)).rejects.toBe(lost);
      expect(marketplace.expectedVersions).toEqual([["pause", listingIds[0], 7]]);
    });
  });

  it("keeps a graded card's daily sweep price key within what Marketplace accepts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const pool = pools.pricing;
    const id = (prefix: string) => `${prefix}_01K00000000000000000000000`;
    const catalogItemId = id("cat");
    const options = ["form", "company", "grade"].map(() => `${id("dim")}:${id("opt")}`).join("|");
    await seedRound(pool, {
      listingPrices: ["8.00", "8.00"],
      listingPrefix: id("lst"),
      product: { catalogItemId, productId: `${catalogItemId}::${options}` },
    });
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    await expect(runtime.enqueueDailyDriftSweep()).resolves.toBe(1);
    const marketplace = gateway(() => "applied");
    await runtime.processNextEvaluationJob({
      claimOwnerId: "worker:graded",
      claimTtlMs: 30_000,
      marketplaceGatewayForAccount: () => marketplace,
    });
    const keys = marketplace.calls.flat().map(({ idempotencyKey }) => idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) {
      expect(key).toMatch(/^repricing:/u);
      expect(key.length).toBeLessThanOrEqual(512);
    }
  });

  function holdQuery(pool: PgTransactionalPool, matches: (sql: string) => boolean) {
    let resolveReached!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => {
      resolveReached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const updates: Array<number | null | undefined> = [];
    const db = interceptedPool(pool, async (sql, _values, next) => {
      const result = await next();
      if (sql.includes("UPDATE pricing_repricing_product_round_cooldowns")) updates.push(result.rowCount);
      if (!held && matches(sql)) {
        held = true;
        resolveReached();
        await released;
      }
      return result;
    });
    return { db, reached, release, updates };
  }

  function gate() {
    let reach!: () => void;
    let open!: () => void;
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return {
      reached,
      open,
      pass: async () => {
        reach();
        await opened;
      },
    };
  }

  // Readiness is owned by the work: the awaited step happens, the work settles first, or the test aborts.
  function beforeSettlement<T>(ready: Promise<T>, work: Promise<unknown>, step: string, signal: AbortSignal) {
    const settledFirst = work.then(
      (value) => Promise.reject(new Error(`${step}: work settled with ${String(value)} first`)),
      (error: unknown) => Promise.reject(new Error(`${step}: work failed first: ${String(error)}`)),
    );
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return Promise.race([ready, settledFirst, aborted]);
  }

  async function untilBeforeSettlement(
    check: () => Promise<boolean>,
    work: Promise<unknown>,
    step: string,
    signal: AbortSignal,
  ) {
    let settled: string | undefined;
    void work.then(
      (value) => (settled = `settled with ${String(value)}`),
      (error: unknown) => (settled = `failed: ${String(error)}`),
    );
    while (!(await check())) {
      if (settled) throw new Error(`${step}: work ${settled} first`);
      signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  // Observes the product-round lease attempts a runtime issues; lease statements bypass `hooks.query`.
  function leaseSessionDb(
    pool: PgTransactionalPool,
    hooks: Readonly<{
      query?: PgTransactionalPool["query"];
      afterClaimCommit?: () => Promise<void>;
      beforeLeaseAttempt?: () => Promise<void>;
      onAdmitted?: () => void;
    }> = {},
  ) {
    let markAttempted!: () => void;
    const attempted = new Promise<void>((resolve) => {
      markAttempted = resolve;
    });
    let markRefused!: () => void;
    const refused = new Promise<void>((resolve) => {
      markRefused = resolve;
    });
    let claimCommitted = false;
    let progressGated = false;
    let leaseAttempts = 0;
    const query = hooks.query ?? pool.query.bind(pool);
    const db: PgTransactionalPool = {
      query: (async <Row>(sql: string, values?: readonly unknown[]) => {
        if (!sql.includes(pricingProductRoundLeaseTable)) return query<Row>(sql, values);
        if (!sql.includes("INSERT INTO")) return pool.query<Row>(sql, values);
        if (leaseAttempts === 0) await hooks.beforeLeaseAttempt?.();
        leaseAttempts += 1;
        markAttempted();
        const result = await pool.query<Row>(sql, values);
        if (result.rows.length === 1) hooks.onAdmitted?.();
        else markRefused();
        return result;
      }) as PgTransactionalPool["query"],
      connect: async () => {
        if (claimCommitted && !progressGated) {
          progressGated = true;
          await hooks.afterClaimCommit?.();
        }
        const client = await pool.connect();
        let claimTransaction = false;
        return {
          release: client.release.bind(client),
          query: async <Row>(sql: string, values?: readonly unknown[]) => {
            if (sql.includes("FOR UPDATE SKIP LOCKED")) claimTransaction = true;
            if (sql === "COMMIT" && claimTransaction) claimCommitted = true;
            return client.query<Row>(sql, values);
          },
        };
      },
    };
    return { db, attempted, refused, leaseAttempts: () => leaseAttempts };
  }

  // Exact scope: the one product-round lease row for this product.
  async function productLeases(pool: PgTransactionalPool, leaseKey: string) {
    return (
      await pool.query<{ holder_id: string; live: boolean }>(
        `SELECT holder_id, expires_at > clock_timestamp() AS live
         FROM ${pricingProductRoundLeaseTable} WHERE lease_key = $1`,
        [leaseKey],
      )
    ).rows;
  }

  async function evaluationJobs(pool: PgTransactionalPool) {
    return (
      await pool.query(
        `SELECT job_id, claim_owner_id, status, attempt_count, claimed_until::text AS claimed_until,
           claimed_until > clock_timestamp() AS claim_valid, next_eligible_at <= clock_timestamp() AS retry_ready
         FROM pricing_repricing_evaluation_jobs ORDER BY job_id`,
      )
    ).rows;
  }

  const expireStaleClaim = `UPDATE pricing_repricing_evaluation_jobs
     SET claimed_until = now() - interval '2 seconds', next_eligible_at = now() - interval '1 second'
     WHERE job_id = $1 AND claim_owner_id = $2 AND status = 'running' AND attempt_count = 1`;

  it.for(["catalog", "product"] as const)(
    "serializes claimed product rounds through fact append while a different %s runs",
    async (differentKey, { signal: testSignal }) => {
      const now = new Date().toISOString();
      const pool = pools.pricing;
      const syntheticProduct = { catalogItemId: "cat_synthetic_f1", productId: "prd_synthetic_f1" };
      const otherProduct = {
        catalogItemId: differentKey === "catalog" ? "cat_synthetic_other" : syntheticProduct.catalogItemId,
        productId: differentKey === "product" ? "prd_synthetic_other" : syntheticProduct.productId,
      };
      const rule = {
        ...defaultRule,
        directive: { ...defaultRule.directive, anchorChain: [{ source: "market-estimate" as const }] },
      };
      const { listingIds } = await seedRound(pool, {
        product: syntheticProduct,
        policyId: "rpp_synthetic_f1" as RepricingPolicyId,
        listingPrefix: "lst_synthetic_f1",
        listingPrices: ["16.00", "17.00"],
        rule,
      });
      await seedRound(pool, {
        product: otherProduct,
        policyId: "rpp_synthetic_other" as RepricingPolicyId,
        listingPrefix: "lst_synthetic_other",
        listingPrices: ["16.00"],
        rule,
      });
      await pool.query("UPDATE pricing_market_price_estimates SET fresh_until = $1", [
        new Date(Date.now() + 86_400_000).toISOString(),
      ]);
      await recordProductRoundDirection(pool, syntheticProduct, "down", launch, now);
      await recordProductRoundDirection(pool, syntheticProduct, "down", launch, now);
      const precondition = holdQuery(
        pool,
        (sql) => sql.includes("SELECT EXISTS (") && sql.includes("FROM pricing_repricing_policies"),
      );
      const store = createPostgresEventStore({ pool });
      let appended!: () => void;
      let releaseAppend!: () => void;
      const factAppended = new Promise<void>((resolve) => {
        appended = resolve;
      });
      const appendReleased = new Promise<void>((resolve) => {
        releaseAppend = resolve;
      });
      const winnerSession = leaseSessionDb(precondition.db);
      const winner = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        db: winnerSession.db,
        eventStore: {
          ...store,
          appendToStreamInTransaction: async (client, request) => {
            const result = await store.appendToStreamInTransaction(client, request);
            appended();
            await appendReleased;
            return result;
          },
        },
      });
      let loserInputReads = 0;
      const loserSession = leaseSessionDb(
        interceptedPool(pool, async (sql, _values, next) => {
          if (sql.includes("AS policy_revision")) loserInputReads += 1;
          return next();
        }),
      );
      const loser = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: store,
        db: loserSession.db,
      });
      const lockKey = JSON.stringify([
        "pricing:product-round",
        syntheticProduct.catalogItemId,
        syntheticProduct.productId,
      ]);
      const other = createRepricingEngineRuntime({ economics: economicsNeverResolved, db: pool, eventStore: store });
      const winnerGateway = gateway(() => "applied");
      const loserGateway = gateway(() => "applied");
      const otherGateway = gateway(() => "applied");
      const run = (runtime: typeof winner, name: string, value: RepricingMarketplaceGateway) =>
        runtime.processNextEvaluationJob({
          claimOwnerId: `worker:synthetic-f1-${name}`,
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => value,
        });
      await winner.enqueueMarketPriceSignal({ ...signal("evt_synthetic_f1_winner"), ...syntheticProduct });
      const winnerWork = run(winner, "winner", winnerGateway);
      let loserWork: Promise<number> | undefined;
      try {
        await beforeSettlement(precondition.reached, winnerWork, "winner admission", testSignal);
        await beforeSettlement(winnerSession.attempted, winnerWork, "winner lease attempt", testSignal);
        expect(await productLeases(pool, lockKey)).toEqual([{ holder_id: expect.any(String), live: true }]);
        await loser.enqueueMarketPriceSignal({ ...signal("evt_synthetic_f1_loser"), ...syntheticProduct });
        loserWork = run(loser, "loser", loserGateway);
        await beforeSettlement(loserSession.refused, loserWork, "loser product-lease refusal", testSignal);
        expect(await productLeases(pool, lockKey)).toHaveLength(1);
        const jobs = await pool.query(
          "SELECT claim_owner_id FROM pricing_repricing_evaluation_jobs WHERE status = 'running'",
        );
        expect(jobs.rows).toHaveLength(2);
        expect(loserInputReads).toBe(0);
        await other.enqueueMarketPriceSignal({ ...signal("evt_synthetic_f1_other"), ...otherProduct });
        expect(await run(other, "other", otherGateway)).toBe(1);
        expect(otherGateway.calls).toHaveLength(1);
        expect(winnerGateway.calls).toHaveLength(0);
        precondition.release();
        await beforeSettlement(factAppended, winnerWork, "winner fact append", testSignal);
        // The freeze commits with the fact, so neither is there before the other.
        expect(await readProductRoundState(pool, syntheticProduct)).toMatchObject({
          same_direction_rounds: 2,
          frozen_until: null,
        });
        expect(loserInputReads).toBe(0);
        expect(loserGateway.calls).toHaveLength(0);
        releaseAppend();
        expect(await winnerWork).toBe(1);
        const frozen = await readProductRoundState(pool, syntheticProduct);
        expect(Date.parse(frozen!.frozen_until!)).toBeGreaterThan(Date.now());
        expect(
          (
            await pool.query(
              "SELECT frozen_until > clock_timestamp() AS future FROM pricing_repricing_product_round_cooldowns WHERE catalog_catalog_item_id = $1 AND product_id = $2",
              [syntheticProduct.catalogItemId, syntheticProduct.productId],
            )
          ).rows,
        ).toEqual([{ future: true }]);
        expect(frozen!.same_direction_rounds).toBe(0);
        expect(await loserWork).toBe(1);
        expect(winnerGateway.calls).toHaveLength(1);
        expect(loserGateway.calls).toHaveLength(0);
        expect(loserGateway.pauseCalls).toHaveLength(0);
        expect(loserGateway.publishCalls).toHaveLength(0);
        const facts = (await evaluationFacts(pool)).map(
          ({ payload }) => payload as RepricingPolicyEvaluatedEvent["data"],
        );
        const winningFact = facts.find((fact) => fact.trigger.eventId === "evt_synthetic_f1_winner")!;
        const losingFact = facts.find((fact) => fact.trigger.eventId === "evt_synthetic_f1_loser")!;
        expect(winningFact.spiralBreaker?.tripped).toBe(true);
        expect(losingFact.listings).toHaveLength(listingIds.length);
        for (const trace of losingFact.listings) {
          expect(trace).toMatchObject({
            outcome: "skipped",
            skipReason: "spiral-breaker-frozen",
            frozenUntil: winningFact.spiralBreaker!.frozenUntil,
          });
        }
        expect(losingFact.spiralBreaker).toEqual({
          tripped: false,
          frozenUntil: winningFact.spiralBreaker!.frozenUntil,
        });
      } finally {
        precondition.release();
        releaseAppend();
        await Promise.allSettled([winnerWork, ...(loserWork ? [loserWork] : [])]);
      }
      expect(await productLeases(pool, lockKey)).toEqual([]);
    },
  );

  it.each(["acquire", "input", "pause-record", "fact", "unlock", "input-and-unlock"] as const)(
    "preserves the error after %s failure and frees the product lease for recovery",
    async (failure) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      const pool = pools.pricing;
      const syntheticProduct = { catalogItemId: "cat_synthetic_failure", productId: "prd_synthetic_failure" };
      await seedRound(pool, {
        product: syntheticProduct,
        listingPrefix: "lst_synthetic_failure",
        listingPrices: ["16.00"],
        rule: {
          ...defaultRule,
          directive: {
            ...defaultRule.directive,
            anchorChain: [{ source: "market-estimate" }],
            terminal: { kind: "pause", reason: "Synthetic unavailable input." },
          },
        },
      });
      if (failure === "pause-record") await pool.query("DELETE FROM pricing_market_price_estimates");
      const originalError = new Error(`synthetic ${failure} failure`);
      const cleanupError = new Error("synthetic unlock failure");
      const store = createPostgresEventStore({ pool });
      const leaseKey = JSON.stringify([
        "pricing:product-round",
        syntheticProduct.catalogItemId,
        syntheticProduct.productId,
      ]);
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: {
          ...store,
          appendToStreamInTransaction: async (client, request) => {
            if (failure === "fact") throw originalError;
            return store.appendToStreamInTransaction(client, request);
          },
        },
        db: interceptedPool(pool, async (sql, _values, next) => {
          if ((failure === "input" || failure === "input-and-unlock") && sql.includes("AS policy_revision"))
            throw originalError;
          if (failure === "acquire" && sql.includes(`INSERT INTO ${pricingProductRoundLeaseTable}`))
            throw originalError;
          if (failure === "pause-record" && sql.includes("INSERT INTO pricing_repricing_policy_listing_pauses"))
            throw originalError;
          if (sql.startsWith(`DELETE FROM ${pricingProductRoundLeaseTable}`)) {
            if (failure === "unlock") throw originalError;
            if (failure === "input-and-unlock") throw cleanupError;
          }
          return next();
        }),
      });
      await runtime.enqueueMarketPriceSignal({ ...signal(`evt_synthetic_failure_${failure}`), ...syntheticProduct });
      await expect(
        runtime.processNextEvaluationJob({
          claimOwnerId: "worker:synthetic-failure",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => gateway(() => "applied"),
        }),
      ).rejects.toBe(originalError);
      if (failure === "unlock" || failure === "input-and-unlock") {
        // An unreleased lease holds the product only until it expires; expire it rather than wait.
        expect(await productLeases(pool, leaseKey)).toEqual([{ holder_id: expect.any(String), live: true }]);
        await pool.query(
          `UPDATE ${pricingProductRoundLeaseTable} SET expires_at = clock_timestamp() - interval '1 second'`,
        );
      } else {
        expect(await productLeases(pool, leaseKey)).toEqual([]);
      }
      const next = createRepricingEngineRuntime({ economics: economicsNeverResolved, db: pool, eventStore: store });
      await next.enqueueMarketPriceSignal({ ...signal(`evt_synthetic_recovery_${failure}`), ...syntheticProduct });
      expect(
        await next.processNextEvaluationJob({
          claimOwnerId: "worker:synthetic-recovery",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => gateway(() => "applied"),
        }),
      ).toBe(1);
    },
  );

  it.for(["cancelled", "lease-lost", "claim-expired", "claim-expired-unreclaimed"] as const)(
    "rejects %s work after product admission before inputs, Marketplace, state or facts",
    async (failure, { signal: testSignal }) => {
      const pool = pools.pricing;
      const syntheticProduct = { catalogItemId: "cat_synthetic_claim_fence", productId: "prd_synthetic_claim_fence" };
      const { listingIds } = await seedRound(pool, {
        product: syntheticProduct,
        listingPrefix: "lst_synthetic_claim_fence",
        listingPrices: ["16.00"],
        rule: {
          ...defaultRule,
          directive: { ...defaultRule.directive, anchorChain: [{ source: "market-estimate" }] },
        },
      });
      await pool.query("UPDATE pricing_market_price_estimates SET fresh_until = $1", [
        new Date(Date.now() + 86_400_000).toISOString(),
      ]);
      const store = createPostgresEventStore({ pool });
      const append = vi.fn(store.appendToStreamInTransaction);
      const afterAdmissionQueries: string[] = [];
      let admitted = false;
      const progressGate = gate();
      const leaseGate = gate();
      const staleSession = leaseSessionDb(pool, {
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          if (admitted && !sql.includes("pricing_repricing_evaluation_jobs")) afterAdmissionQueries.push(sql);
          return pool.query<Row>(sql, values);
        },
        afterClaimCommit: progressGate.pass,
        beforeLeaseAttempt: leaseGate.pass,
        onAdmitted: () => {
          admitted = true;
        },
      });
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: { ...store, appendToStreamInTransaction: append },
        db: staleSession.db,
      });
      await runtime.enqueueMarketPriceSignal({
        ...signal(`evt_synthetic_claim_fence_${failure}`),
        ...syntheticProduct,
      });
      const lockKey = JSON.stringify([
        "pricing:product-round",
        syntheticProduct.catalogItemId,
        syntheticProduct.productId,
      ]);
      const staleOwner = "worker:synthetic-stale-owner";
      const recoveryOwner = "worker:synthetic-recovery-owner";
      // Another round holds this product's lease until the deliberate stimulus is in place.
      await pool.query(
        `INSERT INTO ${pricingProductRoundLeaseTable} (lease_key, holder_id, expires_at)
         VALUES ($1, 'synthetic-holder', clock_timestamp() + interval '1 hour')`,
        [lockKey],
      );
      const releaseHolder = () =>
        pool.query(`DELETE FROM ${pricingProductRoundLeaseTable} WHERE holder_id = 'synthetic-holder'`);
      const controller = new AbortController();
      const leaseError = new Error("Synthetic platform runner lease lost.");
      let leaseLost = false;
      const staleGateway = gateway(() => "applied");
      const recoveryGateway = gateway(() => "applied");
      const work = runtime.processNextEvaluationJob({
        claimOwnerId: staleOwner,
        claimTtlMs: 30_000,
        signal: controller.signal,
        throwIfLeaseLost: () => {
          if (leaseLost) throw leaseError;
        },
        marketplaceGatewayForAccount: () => staleGateway,
      });
      const outcome = work.then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error }),
      );
      let recoveryWork: Promise<number> | undefined;
      try {
        // Held setup: progress acquisition and the first lease attempt wait on gates, never on a clock.
        await beforeSettlement(progressGate.reached, work, "stale progress acquisition", testSignal);
        expect(await evaluationJobs(pool)).toMatchObject([
          { claim_owner_id: staleOwner, status: "running", attempt_count: 1, claim_valid: true },
        ]);
        expect(staleSession.leaseAttempts()).toBe(0);
        progressGate.open();
        await beforeSettlement(leaseGate.reached, work, "stale lease attempt", testSignal);
        expect(await productLeases(pool, lockKey)).toEqual([{ holder_id: "synthetic-holder", live: true }]);
        leaseGate.open();
        await beforeSettlement(staleSession.refused, work, "stale product-lease refusal", testSignal);
        const [setup] = await evaluationJobs(pool);
        expect(setup, "30 000 ms setup claim expired before the deliberate stimulus").toMatchObject({
          claim_owner_id: staleOwner,
          status: "running",
          attempt_count: 1,
          claim_valid: true,
        });
        if (failure === "cancelled") controller.abort();
        if (failure === "lease-lost") leaseLost = true;
        if (failure === "claim-expired" || failure === "claim-expired-unreclaimed") {
          expect((await pool.query(expireStaleClaim, [setup!.job_id, staleOwner])).rowCount).toBe(1);
          expect(await evaluationJobs(pool)).toMatchObject([
            { claim_owner_id: staleOwner, status: "running", attempt_count: 1, claim_valid: false, retry_ready: true },
          ]);
        }
        if (failure === "claim-expired") {
          const recoverySession = leaseSessionDb(pool);
          const recovery = createRepricingEngineRuntime({
            economics: economicsNeverResolved,
            db: recoverySession.db,
            eventStore: store,
          });
          recoveryWork = recovery.processNextEvaluationJob({
            claimOwnerId: recoveryOwner,
            claimTtlMs: 30_000,
            marketplaceGatewayForAccount: () => recoveryGateway,
          });
          await beforeSettlement(recoverySession.refused, recoveryWork, "recovery product-lease refusal", testSignal);
          expect(await productLeases(pool, lockKey)).toEqual([{ holder_id: "synthetic-holder", live: true }]);
          const reclaimed = await evaluationJobs(pool);
          expect(reclaimed).toMatchObject([
            { claim_owner_id: recoveryOwner, status: "running", attempt_count: 2, claim_valid: true },
          ]);
          // A newer owner/generation must reject the stale expiry predicate and keep the row unchanged.
          expect((await pool.query(expireStaleClaim, [setup!.job_id, staleOwner])).rowCount).toBe(0);
          expect(await evaluationJobs(pool)).toEqual(reclaimed);
        }
        expect(admitted).toBe(false);
        await releaseHolder();
        const result = await outcome;
        expect(result.value).toBeUndefined();
        if (failure === "lease-lost") expect(result.error).toBe(leaseError);
        else
          expect(result.error).toMatchObject(
            failure === "cancelled"
              ? { message: "Repricing evaluation job was cancelled." }
              : { name: "RepricingEvaluationClaimLostError" },
          );
        expect(admitted).toBe(true);
        expect(afterAdmissionQueries).toEqual([]);
        expect(staleGateway.calls).toEqual([]);
        expect(staleGateway.pauseCalls).toEqual([]);
        expect(staleGateway.publishCalls).toEqual([]);
        expect(append).not.toHaveBeenCalled();
        if (recoveryWork) {
          expect(await recoveryWork).toBe(1);
          expect(recoveryGateway.calls).toHaveLength(1);
          expect(recoveryGateway.calls[0]!.map(({ listingId }) => listingId)).toEqual(listingIds);
          const facts = await evaluationFacts(pool);
          expect(facts).toHaveLength(1);
          expect((facts[0]!.payload as RepricingPolicyEvaluatedEvent["data"]).trigger.eventId).toBe(
            "evt_synthetic_claim_fence_claim-expired",
          );
          expect(
            (
              await pool.query(
                "SELECT status, claim_owner_id, attempt_count, result FROM pricing_repricing_evaluation_jobs",
              )
            ).rows,
          ).toEqual([
            expect.objectContaining({
              status: "completed",
              claim_owner_id: recoveryOwner,
              attempt_count: 2,
              result: expect.objectContaining({ listingsChanged: 1 }),
            }),
          ]);
          expect(await productLeases(pool, lockKey)).toEqual([]);
        } else {
          if (failure === "claim-expired-unreclaimed")
            expect(await evaluationJobs(pool)).toMatchObject([
              { claim_owner_id: staleOwner, status: "running", attempt_count: 1, claim_valid: false },
            ]);
          expect(await evaluationFacts(pool)).toEqual([]);
          expect(await readProductRoundState(pool, syntheticProduct)).toBeNull();
        }
      } finally {
        progressGate.open();
        leaseGate.open();
        await releaseHolder();
        await Promise.allSettled([outcome, ...(recoveryWork ? [recoveryWork] : [])]);
      }
      expect(await productLeases(pool, lockKey)).toEqual([]);
    },
  );

  async function seedMarketRound(pool: PgTransactionalPool, name: string) {
    const syntheticProduct = { catalogItemId: `cat_synthetic_${name}`, productId: `prd_synthetic_${name}` };
    await seedRound(pool, {
      product: syntheticProduct,
      listingPrefix: `lst_synthetic_${name}`,
      listingPrices: ["16.00"],
      rule: {
        ...defaultRule,
        directive: { ...defaultRule.directive, anchorChain: [{ source: "market-estimate" }] },
      },
    });
    await pool.query("UPDATE pricing_market_price_estimates SET fresh_until = $1", [
      new Date(Date.now() + 86_400_000).toISOString(),
    ]);
    const leaseKey = JSON.stringify([
      "pricing:product-round",
      syntheticProduct.catalogItemId,
      syntheticProduct.productId,
    ]);
    return { syntheticProduct, leaseKey };
  }

  it("refuses the writes and Marketplace calls of a round that resumes after another round took over its lease", async ({
    signal: testSignal,
  }) => {
    const pool = pools.pricing;
    const { syntheticProduct, leaseKey } = await seedMarketRound(pool, "takeover");
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    await runtime.enqueueMarketPriceSignal({ ...signal("evt_synthetic_takeover_stale"), ...syntheticProduct });
    const planned = gate();
    const staleGateway = gateway(() => "applied");
    const stale = runtime.processNextEvaluationJob({
      claimOwnerId: "worker:synthetic-stale-round",
      claimTtlMs: 30_000,
      marketplaceGatewayForAccount: () => staleGateway,
      afterRoundPlanned: planned.pass,
    });
    const outcome = stale.then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );
    try {
      // The stale round has read and planned under its lease; it pauses before any write or Marketplace call.
      await beforeSettlement(planned.reached, stale, "stale round planned", testSignal);
      await pool.query(
        `UPDATE ${pricingProductRoundLeaseTable} SET expires_at = clock_timestamp() - interval '1 second'
         WHERE lease_key = $1`,
        [leaseKey],
      );
      await runtime.enqueueMarketPriceSignal({ ...signal("evt_synthetic_takeover_fresh"), ...syntheticProduct });
      const freshGateway = gateway(() => "applied");
      expect(
        await runtime.processNextEvaluationJob({
          claimOwnerId: "worker:synthetic-fresh-round",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => freshGateway,
        }),
      ).toBe(1);
      expect(freshGateway.calls).toHaveLength(1);
    } finally {
      planned.open();
    }
    const result = await outcome;
    expect(result.value).toBeUndefined();
    expect(result.error).toBeInstanceOf(RowLeaseLostError);
    expect(staleGateway.calls).toEqual([]);
    expect(staleGateway.pauseCalls).toEqual([]);
    expect(staleGateway.publishCalls).toEqual([]);
    expect(
      (await evaluationFacts(pool)).map(
        ({ payload }) => (payload as RepricingPolicyEvaluatedEvent["data"]).trigger.eventId,
      ),
    ).toEqual(["evt_synthetic_takeover_fresh"]);
    expect(await productLeases(pool, leaseKey)).toEqual([]);
  });

  it("refuses the fact append of a round whose lease is taken over after its last confirmation", async ({
    onTestFinished,
  }) => {
    const pool = pools.pricing;
    const { syntheticProduct, leaseKey } = await seedMarketRound(pool, "late_fact");
    const competitor = await pool.connect();
    onTestFinished(() => competitor.release());
    const store = createPostgresEventStore({ pool });
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: {
        ...store,
        appendToStreamInTransaction: async (client, request) => {
          const result = await store.appendToStreamInTransaction(client, request);
          // The append is written but not committed when another round's takeover expires this lease.
          await competitor.query(
            `UPDATE ${pricingProductRoundLeaseTable} SET expires_at = clock_timestamp() - interval '1 second'
             WHERE lease_key = $1`,
            [leaseKey],
          );
          return result;
        },
      },
      db: pool,
    });
    await runtime.enqueueMarketPriceSignal({ ...signal("evt_synthetic_late_fact"), ...syntheticProduct });
    const lateGateway = gateway(() => "applied");
    await expect(
      runtime.processNextEvaluationJob({
        claimOwnerId: "worker:synthetic-late-fact",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => lateGateway,
      }),
    ).rejects.toBeInstanceOf(RowLeaseLostError);
    expect(lateGateway.calls).toHaveLength(1);
    expect(await evaluationFacts(pool)).toEqual([]);
    expect(await productLeases(pool, leaseKey)).toEqual([]);
  });

  it("requeues a round admitted while a previous-release round holds the product's session lock and runs that trigger after", async () => {
    const pool = pools.pricing;
    const { syntheticProduct, leaseKey } = await seedMarketRound(pool, "legacy_holder");
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    const blockedGateway = gateway(() => "applied");
    const jobId = "repricing-evaluation:evt_synthetic_legacy_blocked";
    const legacy = await pool.connect();
    try {
      await legacy.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [leaseKey]);
      expect(
        await runtime.enqueueMarketPriceSignal({ ...signal("evt_synthetic_legacy_blocked"), ...syntheticProduct }),
      ).toBe(true);
      expect(
        await runtime.processNextEvaluationJob({
          claimOwnerId: "worker:synthetic-legacy-blocked",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => blockedGateway,
        }),
      ).toBe(0);
      expect(blockedGateway.calls).toEqual([]);
      expect(blockedGateway.pauseCalls).toEqual([]);
      expect(await evaluationFacts(pool)).toEqual([]);
      expect(await productLeases(pool, leaseKey)).toEqual([]);
      // The trigger is queued again with backoff, not failed, so re-enqueueing it is still a duplicate.
      expect(await evaluationJobs(pool)).toEqual([
        expect.objectContaining({ job_id: jobId, status: "queued", claim_owner_id: null, attempt_count: 1 }),
      ]);
      expect(
        await runtime.enqueueMarketPriceSignal({ ...signal("evt_synthetic_legacy_blocked"), ...syntheticProduct }),
      ).toBe(false);
      await legacy.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [leaseKey]);
    } finally {
      legacy.release();
    }
    // Skip the remaining backoff rather than sleep through it.
    await pool.query("UPDATE pricing_repricing_evaluation_jobs SET next_eligible_at = now() WHERE job_id = $1", [
      jobId,
    ]);
    const admittedGateway = gateway(() => "applied");
    expect(
      await runtime.processNextEvaluationJob({
        claimOwnerId: "worker:synthetic-legacy-after",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => admittedGateway,
      }),
    ).toBe(1);
    expect(admittedGateway.calls).toHaveLength(1);
    expect(
      (await evaluationFacts(pool)).map(
        ({ payload }) => (payload as RepricingPolicyEvaluatedEvent["data"]).trigger.eventId,
      ),
    ).toEqual(["evt_synthetic_legacy_blocked"]);
    expect(await evaluationJobs(pool)).toEqual([
      expect.objectContaining({ job_id: jobId, status: "completed", attempt_count: 2 }),
    ]);
  });

  it("requeues a round whose input capture meets a previous-release round and runs that trigger after", async () => {
    const pool = pools.pricing;
    const { syntheticProduct, leaseKey } = await seedMarketRound(pool, "legacy_input");
    const jobId = "repricing-evaluation:evt_synthetic_legacy_input";
    const legacy = await pool.connect();
    let entered = false;
    try {
      // The old round takes the session lock after admission, while this round reads its inputs.
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: createPostgresEventStore({ pool }),
        db: interceptedPool(pool, async (sql, _values, next) => {
          const result = await next();
          if (!entered && sql.includes("AS policy_revision")) {
            entered = true;
            await legacy.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [leaseKey]);
          }
          return result;
        }),
      });
      await runtime.enqueueMarketPriceSignal({ ...signal("evt_synthetic_legacy_input"), ...syntheticProduct });
      const blockedGateway = gateway(() => "applied");
      expect(
        await runtime.processNextEvaluationJob({
          claimOwnerId: "worker:synthetic-legacy-input",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => blockedGateway,
        }),
      ).toBe(0);
      expect(entered).toBe(true);
      expect(blockedGateway.calls).toEqual([]);
      expect(blockedGateway.pauseCalls).toEqual([]);
      expect(await evaluationFacts(pool)).toEqual([]);
      expect((await pool.query("SELECT * FROM pricing_repricing_daily_change_budgets")).rows).toEqual([]);
      expect(await productLeases(pool, leaseKey)).toEqual([]);
      expect(await evaluationJobs(pool)).toEqual([
        expect.objectContaining({ job_id: jobId, status: "queued", claim_owner_id: null, attempt_count: 1 }),
      ]);
      await legacy.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [leaseKey]);
      await pool.query("UPDATE pricing_repricing_evaluation_jobs SET next_eligible_at = now() WHERE job_id = $1", [
        jobId,
      ]);
      const admittedGateway = gateway(() => "applied");
      expect(
        await runtime.processNextEvaluationJob({
          claimOwnerId: "worker:synthetic-legacy-input-after",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => admittedGateway,
        }),
      ).toBe(1);
      expect(admittedGateway.calls).toHaveLength(1);
      expect(
        (await evaluationFacts(pool)).map(
          ({ payload }) => (payload as RepricingPolicyEvaluatedEvent["data"]).trigger.eventId,
        ),
      ).toEqual(["evt_synthetic_legacy_input"]);
      expect(await evaluationJobs(pool)).toEqual([
        expect.objectContaining({ job_id: jobId, status: "completed", attempt_count: 2 }),
      ]);
    } finally {
      legacy.release();
    }
  });

  it("fails rather than requeues a round that meets a previous-release round after its budget reservation commits", async () => {
    const pool = pools.pricing;
    const { syntheticProduct, leaseKey } = await seedMarketRound(pool, "legacy_effect");
    const jobId = "repricing-evaluation:evt_synthetic_legacy_effect";
    const legacy = await pool.connect();
    try {
      let reserving = false;
      let entered = false;
      // The old round takes the session lock as soon as this round's budget reservation has committed.
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: createPostgresEventStore({ pool }),
        db: interceptedPool(pool, async (sql, _values, next) => {
          if (sql.includes("pricing_repricing_daily_change_budgets")) reserving = true;
          const result = await next();
          if (reserving && !entered && /^\s*commit\b/i.test(sql)) {
            entered = true;
            await legacy.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [leaseKey]);
          }
          return result;
        }),
      });
      await runtime.enqueueMarketPriceSignal({ ...signal("evt_synthetic_legacy_effect"), ...syntheticProduct });
      const blockedGateway = gateway(() => "applied");
      await expect(
        runtime.processNextEvaluationJob({
          claimOwnerId: "worker:synthetic-legacy-effect",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => blockedGateway,
        }),
      ).rejects.toThrow("session advisory lock holder");
      expect(entered).toBe(true);
      expect(blockedGateway.calls).toEqual([]);
      expect(
        (await pool.query("SELECT changes_reserved FROM pricing_repricing_daily_change_budgets")).rows.map((row) =>
          Number(row.changes_reserved),
        ),
      ).toEqual([1]);
      // The round has already changed something, so the trigger fails instead of returning to the queue.
      expect(await evaluationJobs(pool)).toEqual([expect.objectContaining({ job_id: jobId, status: "failed" })]);
      expect(await evaluationFacts(pool)).toEqual([]);
      await legacy.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [leaseKey]);
    } finally {
      legacy.release();
    }
  });

  describe("when a round's worker stops partway and the job is claimed again", () => {
    type StopAt =
      | "before Marketplace is asked"
      | "after Marketplace changed the prices"
      | "while the round is being recorded"
      | "after the round is recorded";

    /** Runs the round on a worker that stops for good at `stopAt`: none of its later statements reach the database. */
    async function runAndStop(pool: PgTransactionalPool, eventId: string, stopAt: StopAt) {
      let stopped = false;
      let appended = false;
      const store = createPostgresEventStore({ pool });
      const marketplace = gateway(() => {
        if (stopAt === "before Marketplace is asked" || stopAt === "after Marketplace changed the prices")
          stopped = true;
        if (stopAt === "before Marketplace is asked") throw new Error("synthetic worker stop");
        return "applied";
      });
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: {
          ...store,
          appendToStreamInTransaction: async (client, request) => {
            const result = await store.appendToStreamInTransaction(client, request);
            if (stopAt === "while the round is being recorded") {
              stopped = true;
              throw new Error("synthetic worker stop");
            }
            appended = true;
            return result;
          },
        },
        db: interceptedPool(pool, async (sql, _values, next) => {
          if (stopped) throw new Error("synthetic worker stop");
          const result = await next();
          if (appended && /^\s*commit\b/i.test(sql)) stopped = true;
          return result;
        }),
      });
      await runtime.enqueueMarketPriceSignal(signal(eventId));
      await expect(
        runtime.processNextEvaluationJob({
          claimOwnerId: "worker:synthetic-stopped",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => marketplace,
        }),
      ).rejects.toThrow("synthetic worker stop");
      expect(stopped).toBe(true);
      expect(
        (await pool.query(expireStaleClaim, [`repricing-evaluation:${eventId}`, "worker:synthetic-stopped"])).rowCount,
      ).toBe(1);
      await pool.query(
        `UPDATE ${pricingProductRoundLeaseTable} SET expires_at = clock_timestamp() - interval '1 second'`,
      );
      return marketplace;
    }

    async function runAgain(pool: PgTransactionalPool, marketplace: RepricingMarketplaceGateway) {
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: createPostgresEventStore({ pool }),
        db: pool,
      });
      expect(
        await runtime.processNextEvaluationJob({
          claimOwnerId: "worker:synthetic-second",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => marketplace,
        }),
      ).toBe(1);
    }

    const changesUsed = async (pool: PgTransactionalPool) =>
      (
        await pool.query<{ day: string; changes: number }>(
          "SELECT budget_day::text AS day, changes_reserved AS changes FROM pricing_repricing_daily_change_budgets ORDER BY 1",
        )
      ).rows;

    const recorded = async (pool: PgTransactionalPool) =>
      (await evaluationFacts(pool)).map(({ payload }) =>
        (payload as RepricingPolicyEvaluatedEvent["data"]).listings.map(
          ({ listingId, outcome, skipReason }) => [listingId, outcome, skipReason] as const,
        ),
      );

    it.each<StopAt>([
      "before Marketplace is asked",
      "after Marketplace changed the prices",
      "while the round is being recorded",
      "after the round is recorded",
    ])("counts each change once when it stops %s", async (stopAt) => {
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00", "9.00", "10.00"], maxChangesPerDay: 2 });
      await runAndStop(pool, "evt_synthetic_stop", stopAt);
      expect(await changesUsed(pool)).toEqual([{ day: expect.any(String), changes: 2 }]);
      const second = gateway(() => "applied");
      await runAgain(pool, second);

      expect(await changesUsed(pool)).toEqual([{ day: expect.any(String), changes: 2 }]);
      expect(await recorded(pool)).toEqual([
        [
          ["lst_policy_1", "changed", null],
          ["lst_policy_2", "changed", null],
          ["lst_policy_3", "skipped", "budget-exhausted"],
        ],
      ]);
      expect(second.calls).toHaveLength(stopAt === "after the round is recorded" ? 0 : 1);
      expect(await readProductRoundState(pool, product)).toMatchObject({
        same_direction_rounds: 1,
        last_direction: "up",
        frozen_until: null,
      });
      expect(await evaluationJobs(pool)).toEqual([expect.objectContaining({ status: "completed", attempt_count: 2 })]);
      // The listings a job reserved for are its own bookkeeping, not part of its published status.
      expect(
        (await pool.query("SELECT 1 FROM pricing_repricing_evaluation_job_events WHERE snapshot::text LIKE '%lst_%'"))
          .rows,
      ).toEqual([]);
    });

    it("records what a round changed when it stops while it freezes the product", async () => {
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00"] });
      const startedAt = new Date().toISOString();
      for (let round = 1; round <= 2; round += 1)
        await recordProductRoundDirection(pool, product, "up", launch, startedAt);
      await runAndStop(pool, "evt_synthetic_freeze", "while the round is being recorded");
      expect(await readProductRoundState(pool, product)).toMatchObject({
        same_direction_rounds: 2,
        frozen_until: null,
      });
      await runAgain(
        pool,
        gateway(() => "applied"),
      );

      expect(await recorded(pool)).toEqual([[["lst_policy_1", "changed", null]]]);
      const { frozen_until: frozenAt } = (await readProductRoundState(pool, product))!;
      expect((await evaluationFacts(pool)).map(({ payload }) => payload)).toEqual([
        expect.objectContaining({
          spiralBreaker: { tripped: true, frozenUntil: new Date(frozenAt!).toISOString() },
        }),
      ]);
    });

    it("does not hand a changed listing's place to another one once that listing is off sale", async () => {
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00", "9.00"], maxChangesPerDay: 1 });
      const first = await runAndStop(pool, "evt_synthetic_place", "after Marketplace changed the prices");
      expect(first.calls.flat().map(({ listingId }) => listingId)).toEqual(["lst_policy_1"]);
      await buildPricingMarketplaceInputProjectionHandlers(pool)["marketplace.listing.auto-unlisted"]!(
        event("marketplace.listing.auto-unlisted", {}, "marketplace.listing-lst_policy_1", 3),
      );
      const second = gateway(() => "applied");
      await runAgain(pool, second);

      expect(second.calls).toEqual([]);
      expect(await recorded(pool)).toEqual([[["lst_policy_2", "skipped", "budget-exhausted"]]]);
      expect(await changesUsed(pool)).toEqual([{ day: expect.any(String), changes: 1 }]);
    });

    it("gives back nothing the first run reserved, whatever Marketplace answers the second", async () => {
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00", "9.00", "10.00"] });
      await runAndStop(pool, "evt_synthetic_give_back", "after Marketplace changed the prices");
      // Each answer can hide a change the first run made; "no_op" hides a listing it put back on sale.
      const outcomes = { lst_policy_1: "no_op", lst_policy_2: "conflict", lst_policy_3: "error" } as const;
      await runAgain(
        pool,
        gateway((listingId) => outcomes[listingId as keyof typeof outcomes]),
      );

      expect(await changesUsed(pool)).toEqual([{ day: expect.any(String), changes: 3 }]);
    });

    it("counts against the day it runs on when the first run was the day before", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00"] });
      vi.setSystemTime("2026-07-17T23:59:00.000Z");
      await runAndStop(pool, "evt_synthetic_midnight", "before Marketplace is asked");
      vi.setSystemTime("2026-07-18T00:01:00.000Z");
      await runAgain(
        pool,
        gateway(() => "applied"),
      );

      expect(await changesUsed(pool)).toEqual([
        { day: "2026-07-17", changes: 1 },
        { day: "2026-07-18", changes: 1 },
      ]);
    });
  });

  describe("when recording a round meets a conflict", () => {
    type Append = ReturnType<typeof createPostgresEventStore>["appendToStreamInTransaction"];

    async function runRound(
      pool: PgTransactionalPool,
      append: (store: Append, attempt: number) => Append,
      db: PgTransactionalPool = pool,
    ) {
      const store = createPostgresEventStore({ pool });
      let attempts = 0;
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: {
          ...store,
          appendToStreamInTransaction: (client, request) =>
            append(store.appendToStreamInTransaction, (attempts += 1))(client, request),
        },
        db,
      });
      const marketplace = gateway((listingId) => (listingId === "lst_policy_1" ? "applied" : "conflict"));
      const onSpiralBreakerTrip = vi.fn();
      await runtime.enqueueMarketPriceSignal(signal("evt_synthetic_conflict"));
      const processed = runtime.processNextEvaluationJob({
        claimOwnerId: "worker:synthetic-conflict",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => marketplace,
        onSpiralBreakerTrip,
      });
      await processed.catch(() => undefined);
      expect(marketplace.calls).toHaveLength(1);
      return { processed, attempts, onSpiralBreakerTrip };
    }

    /** Commits the first transaction that appends an evaluation, and loses the answer. */
    function losingTheAnswer(pool: PgTransactionalPool) {
      let recording = false;
      return {
        append: (append: Append): Append => {
          return (client, request) => {
            recording = true;
            return append(client, request);
          };
        },
        db: interceptedPool(pool, async (sql, _values, next) => {
          const result = await next();
          if (recording && /^\s*commit\b/i.test(sql)) {
            recording = false;
            throw new Error("Connection terminated unexpectedly");
          }
          return result;
        }),
      };
    }

    const reportedTrips = async (pool: PgTransactionalPool) =>
      (
        await pool.query<{ trips: unknown[] }>(
          "SELECT result->'spiralBreakerTrips' AS trips FROM pricing_repricing_evaluation_jobs",
        )
      ).rows.flatMap(({ trips }) => trips);

    const changesUsed = async (pool: PgTransactionalPool) =>
      (
        await pool.query<{ changes_reserved: number }>(
          "SELECT changes_reserved FROM pricing_repricing_daily_change_budgets",
        )
      ).rows.map(({ changes_reserved: changes }) => changes);

    const passing = () => createEventStoreError("concurrency_conflict", "Retryable Postgres conflict.");

    it.each([
      ["the event store reports", passing],
      ["PostgreSQL reports", () => Object.assign(new Error("deadlock detected"), { code: "40P01" })],
    ])("records the round once a conflict that %s has passed", async (_case, conflict) => {
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00", "9.00"] });
      const { processed, attempts } = await runRound(pool, (append, attempt) => async (client, request) => {
        const stored = await append(client, request);
        if (attempt === 1) throw conflict();
        return stored;
      });

      await expect(processed).resolves.toBe(1);
      expect(attempts).toBe(2);
      const facts = (await evaluationFacts(pool)).map(
        ({ payload }) => payload as RepricingPolicyEvaluatedEvent["data"],
      );
      expect(facts).toEqual([expect.objectContaining({ listingsChanged: 1, listingsSkipped: 1 })]);
      expect(await changesUsed(pool)).toEqual([1]);
      expect(await readProductRoundState(pool, product)).toMatchObject({ same_direction_rounds: 1 });
    });

    it("fails the round and keeps none of its record when the conflict does not pass", async () => {
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00", "9.00"] });
      const { processed, attempts } = await runRound(pool, () => async () => {
        throw passing();
      });

      await expect(processed).rejects.toMatchObject({ code: "concurrency_conflict" });
      expect(attempts).toBe(3);
      expect(await evaluationFacts(pool)).toEqual([]);
      expect(await changesUsed(pool)).toEqual([2]);
      expect(await readProductRoundState(pool, product)).toMatchObject({ same_direction_rounds: 0 });
      expect(await evaluationJobs(pool)).toEqual([expect.objectContaining({ status: "failed" })]);
    });

    it("records the round once when only the answer to its commit is lost", async () => {
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00", "9.00"] });
      const { append, db } = losingTheAnswer(pool);
      const { processed, attempts, onSpiralBreakerTrip } = await runRound(pool, append, db);

      await expect(processed).resolves.toBe(1);
      expect(attempts).toBe(1);
      expect(await evaluationFacts(pool)).toHaveLength(1);
      expect(await changesUsed(pool)).toEqual([1]);
      expect(await readProductRoundState(pool, product)).toMatchObject({ same_direction_rounds: 1 });
      expect(onSpiralBreakerTrip).not.toHaveBeenCalled();
    });

    it("reports the freeze it made when only the answer to its commit is lost", async () => {
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00", "9.00"] });
      for (let round = 1; round <= 2; round += 1)
        await recordProductRoundDirection(pool, product, "up", launch, new Date().toISOString());
      const { append, db } = losingTheAnswer(pool);
      const { processed, attempts, onSpiralBreakerTrip } = await runRound(pool, append, db);

      await expect(processed).resolves.toBe(1);
      expect(attempts).toBe(1);
      const frozenUntil = new Date((await readProductRoundState(pool, product))!.frozen_until!).toISOString();
      expect((await evaluationFacts(pool)).map(({ payload }) => payload)).toEqual([
        expect.objectContaining({ spiralBreaker: { tripped: true, frozenUntil } }),
      ]);
      const trip = { ...product, direction: "up", roundCount: 3, affectedSellerCount: 1, frozenUntil };
      expect(onSpiralBreakerTrip).toHaveBeenCalledExactlyOnceWith(trip);
      expect(await reportedTrips(pool)).toEqual([trip]);
    });

    it("leaves the round as another run recorded it", async () => {
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["8.00", "9.00"] });
      for (let round = 1; round <= 2; round += 1)
        await recordProductRoundDirection(pool, product, "up", launch, new Date().toISOString());
      let refused: Parameters<Append>[1] | undefined;
      const { processed, attempts, onSpiralBreakerTrip } = await runRound(
        pool,
        () => async (_client, request) => {
          refused = request;
          throw passing();
        },
        interceptedPool(pool, async (sql, _values, next) => {
          if (refused && sql.includes("FROM event_store_streams WHERE stream_id")) {
            await createPostgresEventStore({ pool }).appendToStream(refused);
            refused = undefined;
          }
          return next();
        }),
      );

      await expect(processed).resolves.toBe(1);
      expect(attempts).toBe(1);
      expect(await evaluationFacts(pool)).toHaveLength(1);
      expect(await changesUsed(pool)).toEqual([2]);
      // This run's own count and freeze were undone, so it reports none.
      expect(await readProductRoundState(pool, product)).toMatchObject({
        same_direction_rounds: 2,
        frozen_until: null,
      });
      expect(onSpiralBreakerTrip).not.toHaveBeenCalled();
      expect(await reportedTrips(pool)).toEqual([]);
    });
  });

  it("rejects a native 100 ms claim that expires before progress acquisition without taking the product lease", async ({
    signal: testSignal,
  }) => {
    const pool = pools.pricing;
    const syntheticProduct = { catalogItemId: "cat_synthetic_native_expiry", productId: "prd_synthetic_native_expiry" };
    await seedRound(pool, {
      product: syntheticProduct,
      listingPrefix: "lst_synthetic_native_expiry",
      listingPrices: ["16.00"],
      rule: {
        ...defaultRule,
        directive: { ...defaultRule.directive, anchorChain: [{ source: "market-estimate" }] },
      },
    });
    const store = createPostgresEventStore({ pool });
    const append = vi.fn(store.appendToStreamInTransaction);
    const queriesAfterClaim: string[] = [];
    let claimed = false;
    const progressGate = gate();
    const session = leaseSessionDb(pool, {
      query: async <Row>(sql: string, values?: readonly unknown[]) => {
        if (claimed) queriesAfterClaim.push(sql);
        return pool.query<Row>(sql, values);
      },
      afterClaimCommit: async () => {
        claimed = true;
        await progressGate.pass();
      },
    });
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: { ...store, appendToStreamInTransaction: append },
      db: session.db,
    });
    await runtime.enqueueMarketPriceSignal({ ...signal("evt_synthetic_native_expiry"), ...syntheticProduct });
    const lockKey = JSON.stringify([
      "pricing:product-round",
      syntheticProduct.catalogItemId,
      syntheticProduct.productId,
    ]);
    const nativeGateway = gateway(() => "applied");
    const work = runtime.processNextEvaluationJob({
      claimOwnerId: "worker:synthetic-native-owner",
      claimTtlMs: 100,
      marketplaceGatewayForAccount: () => nativeGateway,
    });
    try {
      await beforeSettlement(progressGate.reached, work, "native progress acquisition", testSignal);
      await untilBeforeSettlement(
        async () => (await evaluationJobs(pool))[0]?.claim_valid === false,
        work,
        "native claim expiry",
        testSignal,
      );
      expect(await evaluationJobs(pool)).toMatchObject([
        { claim_owner_id: "worker:synthetic-native-owner", status: "running", attempt_count: 1, claim_valid: false },
      ]);
      progressGate.open();
      await expect(work).rejects.toMatchObject({ name: "RepricingEvaluationClaimLostError" });
      // Early rejection is legitimate here, so the settlement race must report it rather than wait for a PID.
      await expect(beforeSettlement(session.attempted, work, "native lease attempt", testSignal)).rejects.toThrow(
        "native lease attempt: work failed first: RepricingEvaluationClaimLostError",
      );
      expect(session.leaseAttempts()).toBe(0);
      expect(queriesAfterClaim).toEqual([]);
      expect(nativeGateway.calls).toEqual([]);
      expect(nativeGateway.pauseCalls).toEqual([]);
      expect(nativeGateway.publishCalls).toEqual([]);
      expect(append).not.toHaveBeenCalled();
      expect(await evaluationFacts(pool)).toEqual([]);
      expect(await readProductRoundState(pool, syntheticProduct)).toBeNull();
      expect(await evaluationJobs(pool)).toMatchObject([
        { claim_owner_id: "worker:synthetic-native-owner", status: "running", attempt_count: 1, claim_valid: false },
      ]);
    } finally {
      progressGate.open();
      await Promise.allSettled([work]);
    }
    expect(await productLeases(pool, lockKey)).toEqual([]);
  });

  it.each(["complete", "fail-claim-lost", "fail-write-error"] as const)(
    "does not report stale terminal success or replace the operation error after %s",
    async (failure) => {
      const pool = pools.pricing;
      const originalError = new Error("Synthetic round input failure.");
      const cleanupError = new Error("Synthetic terminal persistence failure.");
      let terminalAttempted = false;
      let gateHolder: PgPoolClient | undefined;
      let observer: PgPoolClient | undefined;
      let readerPid: number | undefined;
      let readerFinished = false;
      let siblingFailure: { error: unknown } | undefined;
      let heldClients = 0;
      let peakClients = 0;
      const acquired = () => {
        heldClients += 1;
        peakClients = Math.max(peakClients, heldClients);
      };
      let releaseReader!: () => void;
      const readerActive = new Promise<void>((resolve) => {
        releaseReader = resolve;
      });
      let markInputRejected!: () => void;
      const inputRejected = new Promise<void>((resolve) => {
        markInputRejected = resolve;
      });
      const siblingReads: Promise<unknown>[] = [];
      let settled = false;
      let outcome: Promise<unknown> | undefined;
      try {
        if (failure !== "complete") {
          // Existing pool: gate holder + observer + one lease statement + four inputs <= 7 of 10.
          await seedRound(pool, { listingPrices: ["16.00"] });
          gateHolder = await pool.connect();
          acquired();
          await gateHolder.query("SELECT pg_advisory_lock(8232, 1)");
          observer = await pool.connect();
          acquired();
        }
        const runtime = createRepricingEngineRuntime({
          economics: economicsNeverResolved,
          eventStore: createPostgresEventStore({ pool }),
          db: {
            query: async <Row>(sql: string, values?: readonly unknown[]) => {
              const client = await pool.connect();
              acquired();
              try {
                return await client.query<Row>(sql, values);
              } finally {
                heldClients -= 1;
                client.release();
              }
            },
            connect: async () => {
              const client = await pool.connect();
              acquired();
              return {
                release: (error?: unknown) => {
                  heldClients -= 1;
                  client.release(error);
                },
                query: async <Row>(sql: string, values?: readonly unknown[]) => {
                  // The round's input reads are fenced transactions, each on its own connected client.
                  if (failure !== "complete" && sql.includes("AS policy_revision")) {
                    await readerActive;
                    markInputRejected();
                    throw originalError;
                  }
                  if (sql.includes("FROM products")) {
                    const read = (async () => {
                      try {
                        if (failure !== "complete" && sql.includes("AS pricing_mode")) {
                          readerPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!
                            .pid;
                          return await client.query<Row>(
                            sql.replace(
                              "FROM products",
                              "FROM products CROSS JOIN (SELECT pg_advisory_xact_lock(8232, 1)) AS sibling_gate",
                            ),
                            values,
                          );
                        }
                        return await client.query<Row>(sql, values);
                      } finally {
                        if (sql.includes("AS pricing_mode")) readerFinished = true;
                      }
                    })();
                    siblingReads.push(read);
                    void read.catch((error: unknown) => {
                      siblingFailure ??= { error };
                    });
                    return read;
                  }
                  if (
                    sql.includes("WHERE job_id = $1") &&
                    (sql.includes("SET status = 'completed'") || sql.includes("SET status = 'failed'"))
                  ) {
                    terminalAttempted = true;
                    if (failure === "fail-write-error") throw cleanupError;
                    await pool.query(
                      `UPDATE pricing_repricing_evaluation_jobs SET claim_owner_id = $1
                    WHERE job_id = $2 AND claim_owner_id = $3`,
                      ["worker:synthetic-terminal-recovery", values![0], "worker:synthetic-terminal-stale"],
                    );
                  }
                  return client.query<Row>(sql, values);
                },
              };
            },
          },
        });
        await runtime.enqueueMarketPriceSignal(signal(`evt_synthetic_terminal_${failure}`));
        const trip = vi.fn();
        const work = runtime.processNextEvaluationJob({
          claimOwnerId: "worker:synthetic-terminal-stale",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => gateway(() => "applied"),
          onSpiralBreakerTrip: trip,
        });
        outcome = work.then(
          (value) => {
            settled = true;
            return { value };
          },
          (error: unknown) => {
            settled = true;
            return { error };
          },
        );
        if (failure !== "complete") {
          const gatePid = (await gateHolder!.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
          const readActivity = async () =>
            (
              await observer!.query<{ state: string; blocked: boolean; query: string }>(
                // The lock it waits for: wait_event_type is empty for a moment each time PostgreSQL wakes the session.
                `SELECT state, $2::integer = ANY(pg_blocking_pids(pid)) AS blocked, query FROM pg_stat_activity
           WHERE pid = $1 AND datname = current_database() AND usename = current_user`,
                [readerPid, gatePid],
              )
            ).rows;
          while (true) {
            if (siblingFailure) throw siblingFailure.error;
            expect(readerFinished, "gated SQL settled before the active-backend checkpoint").toBe(false);
            expect(settled).toBe(false);
            const activity = await readActivity();
            if (activity[0]?.state === "active" && activity[0].blocked) {
              expect(activity[0].query).toContain("AS pricing_mode");
              expect(activity[0].query).toContain("pg_advisory_xact_lock(8232, 1)");
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          releaseReader();
          await inputRejected;
          // Probe the actual backend while the original error propagates through the runtime.
          for (let checkpoint = 0; checkpoint < 10; checkpoint += 1) {
            expect((await readActivity())[0]).toMatchObject({ state: "active", blocked: true });
            expect(settled, "operation settled while its competing-asks backend was active").toBe(false);
            expect(terminalAttempted).toBe(false);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          console.info(
            `repricing sibling-read checkpoint: ${failure}; backend=${readerPid}; active; operation=pending; peak-held-clients=${peakClients}`,
          );
          observer!.release();
          observer = undefined;
          heldClients -= 1;
          await gateHolder!.query("SELECT pg_advisory_unlock(8232, 1)");
          gateHolder!.release();
          gateHolder = undefined;
          heldClients -= 1;
        }
        if (failure === "complete")
          await expect(work).rejects.toMatchObject({ name: "RepricingEvaluationClaimLostError" });
        else await expect(work).rejects.toBe(originalError);
        expect(terminalAttempted).toBe(true);
        expect(trip).not.toHaveBeenCalled();
        expect((await pool.query("SELECT status, result FROM pricing_repricing_evaluation_jobs")).rows).toEqual([
          { status: "running", result: null },
        ]);
        if (failure !== "complete") {
          expect(
            (
              await pool.query(
                `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND usename = current_user
           AND pid <> pg_backend_pid() AND state = 'active'`,
              )
            ).rows,
          ).toHaveLength(0);
          expect(peakClients).toBeLessThanOrEqual(7);
          expect(heldClients).toBe(0);
          await resetMultiContextTestSchemas(pools);
          await pool.query(pricingModule.schemaSql);
          console.info(
            `repricing sibling-read cleanup: ${failure}; peak-held-clients=${peakClients}; active-readers=0; controls=released; work=drained; reset/bootstrap=complete`,
          );
        }
      } finally {
        releaseReader();
        try {
          if (gateHolder) await gateHolder.query("SELECT pg_advisory_unlock(8232, 1)");
        } finally {
          gateHolder?.release();
          observer?.release();
          await Promise.allSettled([...(outcome ? [outcome] : []), ...siblingReads]);
        }
      }
    },
  );

  it.each(["down", "up"] as const)(
    "trips across sellers on three net %s rounds and retains routine state",
    async (direction) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      const pool = pools.pricing;
      await seedRound(pool, {
        listingPrices: direction === "down" ? ["16.00", "10.00", "12.00"] : ["8.00", "13.00", "12.00"],
      });
      await pool.query(
        "UPDATE pricing_market_listing_inputs SET seller_account_id = 'acc_other' WHERE listing_id = 'lst_policy_2'",
      );
      const policies = createRepricingPolicyRuntime({
        configuration: createRepricingConfigurationWriter({ pool, eventStore: createPostgresEventStore({ pool }) }),
        eventStore: createPostgresEventStore({ pool }),
        db: pool,
        goalAdoptions: async () => [],
      });
      const created = await policies.commandHandler({
        streamId: policies.streamIdForPolicy("rpp_other"),
        context,
        command: {
          type: "CreateRepricingPolicy",
          policyId: "rpp_other",
          accountId: "acc_other",
          name: "Other seller",
          scope: { kind: "listing-set", listingIds: ["lst_policy_2"] },
          rules: [
            { ...defaultRule, directive: { ...defaultRule.directive, anchorChain: [{ source: "market-estimate" }] } },
          ],
          maxChangesPerDay: 100,
          createdAt: now,
        },
      });
      const handlers = buildRepricingPolicyProjectionHandlers(pool);
      for (const stored of created.storedEvents) await handlers[stored.eventType]!(toTransportEvent(stored));
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        db: pool,
        eventStore: createPostgresEventStore({ pool }),
      });
      const marketplace = gateway((id) => (id === "lst_policy_3" ? "no_op" : "applied"));
      const onSpiralBreakerTrip = vi.fn();
      expect(await readProductRoundState(pool, product)).toBeNull();
      for (let index = 1; index <= 3; index += 1) {
        expect(await runtime.enqueueMarketPriceSignal(signal(`evt_trip_${index}`))).toBe(true);
        expect(
          await runtime.processNextEvaluationJob({
            claimOwnerId: "worker:trip",
            claimTtlMs: 30_000,
            marketplaceGatewayForAccount: () => marketplace,
            onSpiralBreakerTrip,
          }),
        ).toBe(1);
        expect(await readProductRoundState(pool, product)).toMatchObject({
          same_direction_rounds: index === 3 ? 0 : index,
          last_direction: index === 3 ? null : direction,
        });
      }
      const frozenUntil = "2026-07-17T14:00:00.000Z";
      expect(onSpiralBreakerTrip).toHaveBeenCalledExactlyOnceWith({
        ...product,
        direction,
        roundCount: 3,
        affectedSellerCount: 2,
        frozenUntil,
      });
      const state = (await readProductRoundState(pool, product))!;
      expect(state.frozen_until).toBe(state.next_eligible_at);
      expect(new Date(state.frozen_until!).toISOString()).toBe(frozenUntil);
      const facts = await evaluationFacts(pool);
      const tripFacts = facts.filter(
        (stored) => (stored.payload as RepricingPolicyEvaluatedEvent["data"]).trigger.eventId === "evt_trip_3",
      );
      expect(tripFacts).toHaveLength(2);
      const projection = buildRepricingEvaluationProjectionHandlers(pool);
      for (const stored of tripFacts) {
        const data = stored.payload as RepricingPolicyEvaluatedEvent["data"];
        expect(data.spiralBreaker).toEqual({ tripped: true, frozenUntil });
        expect(data.listings.length).toBeGreaterThan(0);
        for (const trace of data.listings)
          expect(trace).toMatchObject({ flags: expect.arrayContaining(["spiral-breaker"]), frozenUntil });
        await projection[stored.eventType]!(toTransportEvent(stored));
      }
      const projected = await pool.query<{ listing_traces: RepricingPolicyListingTrace[] }>(
        "SELECT listing_traces FROM pricing_repricing_policy_evaluations",
      );
      expect(projected.rows.flatMap((row) => row.listing_traces)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ listingId: "lst_policy_3", outcome: "skipped", frozenUntil }),
        ]),
      );
      const jobs = await pool.query<{ result: { spiralBreakerTrips: unknown[] } }>(
        "SELECT result FROM pricing_repricing_evaluation_jobs WHERE job_id = 'repricing-evaluation:evt_trip_3'",
      );
      expect(jobs.rows[0]?.result.spiralBreakerTrips).toEqual([onSpiralBreakerTrip.mock.calls[0]![0]]);
    },
  );

  it.each(["opposite", "unchanged", "net-zero"] as const)(
    "resets the retained direction on an %s round",
    async (reset) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["16.00", "16.00"] });
      await pool.query("UPDATE pricing_repricing_policies SET rules = $1", [
        JSON.stringify([
          {
            ...defaultRule,
            directive: {
              ...defaultRule.directive,
              anchorChain: [{ source: "market-estimate" }],
              offset: { mode: "absolute", amount: "0.00" },
            },
          },
        ]),
      ]);
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        db: pool,
        eventStore: createPostgresEventStore({ pool }),
      });
      const onSpiralBreakerTrip = vi.fn();
      for (let round = 0; round < 4; round += 1) {
        const prices =
          round === 1
            ? reset === "opposite"
              ? ["8.00", "8.00"]
              : reset === "net-zero"
                ? ["10.00", "12.00"]
                : ["11.00", "11.00"]
            : ["16.00", "16.00"];
        await pool.query(
          "UPDATE pricing_market_listing_inputs SET price_amount = CASE listing_id WHEN 'lst_policy_1' THEN $1::numeric ELSE $2::numeric END WHERE listing_id LIKE 'lst_policy_%'",
          prices,
        );
        await runtime.enqueueMarketPriceSignal(signal(`evt_reset_${round}`));
        await runtime.processNextEvaluationJob({
          claimOwnerId: "worker:reset",
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => gateway(() => "applied"),
          onSpiralBreakerTrip,
        });
        if (round === 1)
          expect(await readProductRoundState(pool, product)).toMatchObject({
            same_direction_rounds: reset === "opposite" ? 1 : 0,
            last_direction: reset === "opposite" ? "up" : null,
          });
      }
      expect(onSpiralBreakerTrip).not.toHaveBeenCalled();
      expect(await readProductRoundState(pool, product)).toMatchObject({
        same_direction_rounds: 2,
        last_direction: "down",
        frozen_until: null,
      });
    },
  );

  it.each(["2026-07-17T14:00:00.000Z", "2026-07-18T14:00:00.000Z"])(
    "blocks every signal and cooling sweeps, then re-enters at %s from zero",
    async (releasedAt) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      const pool = pools.pricing;
      await seedRound(pool, { listingPrices: ["16.00"] });
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        db: pool,
        eventStore: createPostgresEventStore({ pool }),
      });
      const ask = (id: string) => ({
        listingId: "lst_policy_1",
        trigger: { ...signal(id).trigger, kind: "competing-ask-changed" as const },
        context,
      });
      expect(await runtime.enqueueCompetingAskSignal(ask("evt_cooling"))).toBe(true);
      expect(await runtime.enqueueDailyDriftSweep({ now })).toBe(0);
      await pool.query("DELETE FROM pricing_repricing_evaluation_jobs");
      for (let index = 0; index < 3; index += 1) await recordProductRoundDirection(pool, product, "down", launch, now);
      const frozenState = await readProductRoundState(pool, product);
      expect(await runtime.enqueueMarketPriceSignal(signal("evt_frozen_market"))).toBe(false);
      expect(await runtime.enqueueCompetingAskSignal(ask("evt_frozen_ask"))).toBe(false);
      await pool.query("DELETE FROM pricing_repricing_daily_sweep_cursor");
      await pool.query("DELETE FROM pricing_repricing_evaluation_jobs");
      expect(await runtime.enqueueDailyDriftSweep({ now })).toBe(0);
      expect(await readProductRoundState(pool, product)).toEqual(frozenState);
      expect((await pool.query("SELECT job_id FROM pricing_repricing_evaluation_jobs")).rows).toEqual([]);
      vi.setSystemTime(releasedAt);
      expect(await readProductRoundState(pool, product)).toMatchObject({ same_direction_rounds: 0 });
      expect(await runtime.enqueueCompetingAskSignal(ask("evt_expiry_ask"))).toBe(true);
      await runtime.processNextEvaluationJob({
        claimOwnerId: "worker:expiry",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => gateway(() => "applied"),
      });
      expect(await readProductRoundState(pool, product)).toMatchObject({
        same_direction_rounds: 1,
        last_direction: "down",
        frozen_until: null,
      });
      vi.setSystemTime(new Date(Date.parse(releasedAt) + 60_000));
      expect(await runtime.enqueueMarketPriceSignal(signal("evt_day_after"))).toBe(true);
      await runtime.processNextEvaluationJob({
        claimOwnerId: "worker:day-after",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => gateway(() => "applied"),
      });
      expect(await readProductRoundState(pool, product)).toMatchObject({
        same_direction_rounds: 2,
        last_direction: "down",
        frozen_until: null,
      });
    },
  );

  it.each(["price", "pause"] as const)(
    "rejects previously claimed %s work after a post-load freeze with zero Marketplace commands",
    async (action) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      const pool = pools.pricing;
      await seedRound(pool, {
        listingPrices: ["16.00", "16.00"],
        ...(action === "pause"
          ? {
              rule: {
                ...defaultRule,
                directive: {
                  ...defaultRule.directive,
                  anchorChain: [{ source: "last-sold" }],
                  terminal: { kind: "pause", reason: "Required input unavailable." },
                },
              },
            }
          : {}),
      });
      const barrier = holdQuery(pool, (sql) => sql.includes("AS policy_revision"));
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        db: barrier.db,
        eventStore: createPostgresEventStore({ pool }),
      });
      await runtime.enqueueMarketPriceSignal(signal("evt_claimed"));
      const marketplace = gateway(() => "applied");
      const work = runtime.processNextEvaluationJob({
        claimOwnerId: "worker:claimed",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => marketplace,
      });
      await barrier.reached;
      try {
        expect((await pool.query("SELECT status FROM pricing_repricing_evaluation_jobs")).rows).toEqual([
          { status: "running" },
        ]);
        for (let index = 0; index < 3; index += 1)
          await recordProductRoundDirection(pool, product, "down", launch, now);
      } finally {
        barrier.release();
      }
      await work;
      expect(marketplace.calls).toEqual([]);
      expect(marketplace.pauseCalls).toEqual([]);
      expect(marketplace.publishCalls).toEqual([]);
      const facts = await evaluationFacts(pool);
      expect(facts).toHaveLength(1);
      expect((facts[0]!.payload as RepricingPolicyEvaluatedEvent["data"]).listings).toEqual([
        expect.objectContaining({ skipReason: "spiral-breaker-frozen", outcome: "skipped" }),
        expect.objectContaining({ skipReason: "spiral-breaker-frozen", outcome: "skipped" }),
      ]);
    },
  );

  it("clears retained direction when a claimed product has no remaining assignments", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const pool = pools.pricing;
    await recordProductRoundDirection(pool, product, "down", launch, now);
    await recordProductRoundDirection(pool, product, "down", launch, now);
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      db: pool,
      eventStore: createPostgresEventStore({ pool }),
    });
    const marketplace = gateway(() => "applied");
    await runtime.enqueueMarketPriceSignal(signal("evt_unassigned"));
    await runtime.processNextEvaluationJob({
      claimOwnerId: "worker:unassigned",
      claimTtlMs: 30_000,
      marketplaceGatewayForAccount: () => marketplace,
    });
    expect(await readProductRoundState(pool, product)).toMatchObject({
      same_direction_rounds: 0,
      last_direction: null,
      frozen_until: null,
    });
    expect(marketplace.calls).toEqual([]);
    expect(await evaluationFacts(pool)).toEqual([]);
  });

  it.each(["same", "opposite", "undirected", "reservation", "freeze"] as const)(
    "fences a stale round against a newer %s ledger write",
    async (newer) => {
      const pool = pools.pricing;
      await recordProductRoundDirection(pool, product, "down", launch, now);
      const barrier = holdQuery(pool, (sql) => sql.startsWith("SELECT next_eligible_at::text"));
      const stale = recordProductRoundDirection(barrier.db, product, "down", launch, now);
      await barrier.reached;
      try {
        if (newer === "reservation")
          await reserveProductRoundCooldown(
            pool,
            { ...product, triggerEventId: "evt_newer", cooldownMinutes: 30 },
            now,
          );
        else {
          await recordProductRoundDirection(
            pool,
            product,
            newer === "opposite" ? "up" : newer === "undirected" ? null : "down",
            launch,
            now,
          );
          if (newer === "freeze") await recordProductRoundDirection(pool, product, "down", launch, now);
        }
      } finally {
        barrier.release();
      }
      const trip = await stale;
      expect(barrier.updates[0]).toBe(0);
      const state = (await readProductRoundState(pool, product))!;
      if (newer === "same" || newer === "freeze") {
        expect(state.same_direction_rounds).toBe(0);
        expect(new Date(state.frozen_until!).toISOString()).toBe("2026-07-17T14:00:00.000Z");
        expect(Boolean(trip)).toBe(newer === "same");
      } else {
        expect(state).toMatchObject({
          same_direction_rounds: newer === "reservation" ? 2 : 1,
          last_direction: "down",
          frozen_until: null,
        });
        if (newer === "reservation")
          expect(new Date(state.next_eligible_at).toISOString()).toBe("2026-07-17T12:30:00.000Z");
      }
    },
  );

  it("admits only one simultaneous first reservation and counts simultaneous first rounds without lost updates", async () => {
    const pool = pools.pricing;
    const admissions = await Promise.all(
      ["evt_first_a", "evt_first_b"].map((triggerEventId) =>
        reserveProductRoundCooldown(pool, { ...product, triggerEventId, cooldownMinutes: 30 }, now),
      ),
    );
    expect(admissions.sort()).toEqual([false, true]);
    const otherProduct = { ...product, productId: "cat_1::other" };
    const rounds = await Promise.all(
      [1, 2, 3].map(() => recordProductRoundDirection(pool, otherProduct, "up", launch, now)),
    );
    expect(rounds.filter(Boolean)).toEqual([
      { direction: "up", roundCount: 3, frozenUntil: "2026-07-17T14:00:00.000Z" },
    ]);
    expect(await readProductRoundState(pool, product)).toMatchObject({ same_direction_rounds: 0, frozen_until: null });
    expect(await readProductRoundState(pool, otherProduct)).toMatchObject({
      same_direction_rounds: 0,
      last_direction: null,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      db: pool,
      eventStore: createPostgresEventStore({ pool }),
    });
    expect(await runtime.enqueueMarketPriceSignal({ ...signal("evt_other_frozen"), ...otherProduct })).toBe(false);
    expect(await runtime.enqueueMarketPriceSignal(signal("evt_not_frozen"))).toBe(true);
  });

  it.each(["reservation", "freeze"] as const)(
    "fences a stale cooldown reservation against a newer %s",
    async (newer) => {
      const pool = pools.pricing;
      await recordProductRoundDirection(pool, product, "down", launch, now);
      const barrier = holdQuery(pool, (sql) => sql.startsWith("SELECT next_eligible_at::text"));
      const stale = reserveProductRoundCooldown(
        barrier.db,
        { ...product, triggerEventId: "evt_stale", cooldownMinutes: 30 },
        now,
      );
      await barrier.reached;
      try {
        if (newer === "reservation")
          await reserveProductRoundCooldown(
            pool,
            { ...product, triggerEventId: "evt_newer", cooldownMinutes: 30 },
            now,
          );
        else
          for (let index = 0; index < 2; index += 1)
            await recordProductRoundDirection(pool, product, "down", launch, now);
      } finally {
        barrier.release();
      }
      expect(await stale).toBe(false);
      expect(barrier.updates).toEqual([0]);
      const row = (
        await pool.query<{ last_trigger_event_id: string; same_direction_rounds: number }>(
          "SELECT last_trigger_event_id, same_direction_rounds FROM pricing_repricing_product_round_cooldowns",
        )
      ).rows[0]!;
      expect(row).toEqual({
        last_trigger_event_id: newer === "reservation" ? "evt_newer" : "",
        same_direction_rounds: newer === "reservation" ? 1 : 0,
      });
    },
  );

  it.each(["boot-first", "ledger-first"])(
    "upgrades a retained ledger %s, twice, without losing the cooldown",
    async (order) => {
      const pool = pools.pricing;
      await pool.query(
        "ALTER TABLE pricing_repricing_product_round_cooldowns DROP COLUMN same_direction_rounds, DROP COLUMN last_direction, DROP COLUMN frozen_until, DROP COLUMN tripped_at",
      );
      await pool.query(
        "INSERT INTO pricing_repricing_product_round_cooldowns VALUES ('cat_1', 'cat_1::', $1, 'evt_retained', $1)",
        [now],
      );
      if (order === "ledger-first") {
        const spiralBreakerMigration = pricingRepricingEngineSchemaMigrations.find(
          (migration) => migration.migrationId === "20260914_pricing_repricing_spiral_breaker",
        );
        expect(spiralBreakerMigration).toBeDefined();
        for (const statement of spiralBreakerMigration!.statements) await pool.query(statement);
      } else await pool.query(pricingModule.schemaSql);
      expect(await readProductRoundState(pool, product)).toMatchObject({
        same_direction_rounds: 0,
        last_direction: null,
        frozen_until: null,
      });
      const shape = await pool.query(`SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns WHERE table_name = 'pricing_repricing_product_round_cooldowns'
      AND column_name IN ('same_direction_rounds', 'last_direction', 'frozen_until', 'tripped_at') ORDER BY column_name`);
      expect(shape.rows).toEqual([
        {
          column_name: "frozen_until",
          data_type: "timestamp with time zone",
          is_nullable: "YES",
          column_default: null,
        },
        { column_name: "last_direction", data_type: "text", is_nullable: "YES", column_default: null },
        { column_name: "same_direction_rounds", data_type: "integer", is_nullable: "NO", column_default: "0" },
        { column_name: "tripped_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
      ]);
      await bootstrapContextDatabase(pricingModule, pool);
      await bootstrapContextDatabase(pricingModule, pool);
      expect(
        (
          await pool.query(
            "SELECT migration_id FROM bounded_context_schema_migrations WHERE migration_id = '20260914_pricing_repricing_spiral_breaker'",
          )
        ).rows,
      ).toHaveLength(1);
      expect(
        (await pool.query("SELECT last_trigger_event_id FROM pricing_repricing_product_round_cooldowns")).rows,
      ).toEqual([{ last_trigger_event_id: "evt_retained" }]);
      await expect(
        pool.query("UPDATE pricing_repricing_product_round_cooldowns SET last_direction = 'sideways'"),
      ).rejects.toMatchObject({ code: "23514" });
    },
  );

  it("resolves a real stored policy revision without the two new keys", async () => {
    const pool = pools.pricing;
    const { spiralBreakerRounds: _rounds, spiralBreakerFreezeMinutes: _minutes, ...stored } = launch;
    await pool.query(
      `INSERT INTO platform_policy_documents (document_id, policy_key, context_name, schema_summary, status, value, effective_from, created_at, updated_at)
      VALUES ('synthetic-old-repricing-revision', 'pricing.repricing-engine', 'pricing', 'old revision', 'active', $1, '2026-01-01', '2026-01-01', '2026-01-01')`,
      [JSON.stringify(stored)],
    );
    const resolved = await createPolicyResolver({ db: pool }).resolvePolicy(repricingEnginePolicy);
    expect(resolved).toMatchObject({ source: "policy", documentId: "synthetic-old-repricing-revision", value: launch });
  });

  it("records an any-mode round through the persisted policy, product worker, fact, and evaluation projection", async () => {
    const pool = pools.pricing;
    const rule: RepricingRule = {
      conditions: [],
      directive: {
        ...defaultRule.directive,
        anchorChain: [
          {
            source: "lowest-competing-ask",
            strata: "any",
            band: { ground: "market-estimate", minPercentOfGround: 90 },
          },
        ],
        offset: { mode: "absolute", amount: "0.00" },
      },
    };
    const { policyId } = await seedRound(pool, { listingPrices: ["12.00"], rule });
    const eventStore = createPostgresEventStore({ pool });
    const policies = createRepricingPolicyRuntime({
      eventStore,
      db: pool,
      configuration: createRepricingConfigurationWriter({ pool, eventStore }),
      goalAdoptions: async () => [],
    });
    expect((await policies.getAccountRepricingPolicy({ accountId: "acc_seller", policyId }))?.rules).toEqual([rule]);
    const competitor = await policies.commandHandler({
      streamId: policies.streamIdForPolicy("rpp_competitor"),
      context,
      command: {
        type: "CreateRepricingPolicy",
        policyId: "rpp_competitor",
        accountId: "acc_competitor",
        name: "Synthetic competing policy",
        scope: { kind: "listing-set", listingIds: ["lst_competitor"] },
        rules: [defaultRule],
        maxChangesPerDay: 100,
        createdAt: new Date().toISOString(),
      },
    });
    for (const stored of competitor.storedEvents) {
      await policies.projectors[0]!.handlers[stored.eventType]!(toTransportEvent(stored));
    }
    await pool.query(
      "UPDATE pricing_market_listing_inputs SET price_amount = '6.00' WHERE listing_id = 'lst_competitor'",
    );
    const listingHandlers = buildPricingMarketplaceInputProjectionHandlers(pool);
    await listingHandlers["marketplace.listing.created"]!(
      event(
        "marketplace.listing.created",
        {
          listingId: "lst_hard_competitor",
          accountId: "acc_hard_competitor",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
        },
        "marketplace.listing-lst_hard_competitor",
        1,
      ),
    );
    await listingHandlers["marketplace.listing.published"]!(
      event("marketplace.listing.published", {}, "marketplace.listing-lst_hard_competitor", 2),
    );
    await pool.query(
      "UPDATE pricing_market_price_estimates SET amount = '9.00', fresh_until = now() + interval '1 day'",
    );

    const runtime = createRepricingEngineRuntime({ economics: economicsNeverResolved, eventStore, db: pool });
    const marketplace = gateway(() => "applied");
    expect(await runtime.enqueueDailyDriftSweep()).toBe(1);
    expect(
      await runtime.processNextEvaluationJob({
        claimOwnerId: "worker:any-mode",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => marketplace,
      }),
    ).toBe(1);
    expect(marketplace.calls.flat()).toContainEqual(
      expect.objectContaining({ listingId: "lst_policy_1", priceAmount: "8.10" }),
    );
    const facts = await evaluationFacts(pool);
    const ownFact = facts.find((stored) => stored.payload.policyId === policyId)!;
    expect(ownFact).toBeDefined();
    const expectedTrace = expect.objectContaining({
      listingId: "lst_policy_1",
      targetPriceAmount: "8.10",
      outcome: "changed",
      anchor: { source: "lowest-competing-ask", amount: "8.10", stratum: "any-ask", contributingListingCount: 2 },
      flags: ["band-binding"],
    });
    expect(ownFact.payload.listings).toEqual([expectedTrace]);
    for (const stored of facts) {
      await runtime.projectors[0]!.handlers[stored.eventType]!(toTransportEvent(stored));
    }
    const recorded = await pool.query<{ listing_traces: readonly RepricingPolicyListingTrace[] }>(
      "SELECT listing_traces FROM pricing_repricing_policy_evaluations WHERE policy_id = $1",
      [policyId],
    );
    expect(recorded.rows[0]?.listing_traces).toEqual([expectedTrace]);
    for (const serialized of [JSON.stringify(ownFact.payload), JSON.stringify(recorded.rows)]) {
      for (const forbidden of ["lst_competitor", "lst_hard_competitor", "pricingMode", "derived"]) {
        expect(serialized).not.toContain(forbidden);
      }
    }
  });

  it("deduplicates a moved estimate reaction, changes only beyond-tolerance listings, and publishes a complete fact", async () => {
    const pool = pools.pricing;
    await seedRound(pool, { listingPrices: ["10.00", "11.90"] });
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    const trigger = {
      kind: "market-price-estimated" as const,
      eventId: "evt_estimate_2",
      signalVersion: "2",
      occurredAt: new Date(Date.now() - 500).toISOString(),
    };
    await expect(
      runtime.enqueueMarketPriceSignal({
        catalogItemId: "cat_1",
        productId: "cat_1::",
        amount: "11.00",
        previousAmount: "10.00",
        trigger,
        context,
      }),
    ).resolves.toBe(true);
    await expect(
      runtime.enqueueMarketPriceSignal({
        catalogItemId: "cat_1",
        productId: "cat_1::",
        amount: "11.00",
        previousAmount: "10.00",
        trigger,
        context,
      }),
    ).resolves.toBe(false);
    const marketplace = gateway((listingId) => (listingId === "lst_policy_1" ? "applied" : "no_op"));
    await expect(
      runtime.processNextEvaluationJob({
        claimOwnerId: "worker:1",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => marketplace,
      }),
    ).resolves.toBe(1);

    expect(marketplace.calls[0]).toEqual([
      expect.objectContaining({
        listingId: "lst_policy_1",
        priceAmount: "11.99",
        priceCurrencyCode: "USD",
        expectedVersion: 2,
      }),
      expect.objectContaining({
        listingId: "lst_policy_2",
        priceAmount: "11.99",
        priceCurrencyCode: "USD",
        expectedVersion: 2,
      }),
    ]);
    const facts = await evaluationFacts(pool);
    expect(facts).toHaveLength(1);
    const payload = facts[0]!.payload as {
      listingsEvaluated: number;
      listingsChanged: number;
      listingsSkipped: number;
      listings: readonly { listingId: string; outcome: string; skipReason: string | null }[];
      signalToEvaluationLatencyMs: number;
    };
    expect(payload).toMatchObject({ listingsEvaluated: 2, listingsChanged: 1, listingsSkipped: 1 });
    expect(payload.listings).toEqual([
      expect.objectContaining({ listingId: "lst_policy_1", outcome: "changed", skipReason: null }),
      expect.objectContaining({ listingId: "lst_policy_2", outcome: "skipped", skipReason: "domain-no-op" }),
    ]);
    expect(payload.signalToEvaluationLatencyMs).toBeGreaterThanOrEqual(0);

    const projection = buildRepricingEvaluationProjectionHandlers(pool);
    await projection["pricing.repricing-policy.evaluated"]!(toTransportEvent(facts[0]!));
    const page = await pool.query<{ listings_changed: number; listings_skipped: number }>(
      `SELECT listings_changed, listings_skipped FROM pricing_repricing_policy_evaluations`,
    );
    expect(page.rows).toEqual([{ listings_changed: 1, listings_skipped: 1 }]);
  });

  it("enforces the policy's daily budget and records a manual-edit conflict without consuming budget", async () => {
    const pool = pools.pricing;
    await seedRound(pool, { listingPrices: ["8.00", "9.00"], maxChangesPerDay: 1 });
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    await runtime.enqueueMarketPriceSignal({
      catalogItemId: "cat_1",
      productId: "cat_1::",
      amount: "11.00",
      previousAmount: "10.00",
      trigger: {
        kind: "market-price-estimated",
        eventId: "evt_budget",
        signalVersion: "3",
        occurredAt: new Date().toISOString(),
      },
      context,
    });
    const marketplace = gateway(() => "conflict");
    await runtime.processNextEvaluationJob({
      claimOwnerId: "worker:budget",
      claimTtlMs: 30_000,
      marketplaceGatewayForAccount: () => marketplace,
    });

    const facts = await evaluationFacts(pool);
    const payload = facts[0]!.payload as {
      listingsChanged: number;
      listings: readonly { listingId: string; skipReason: string | null }[];
    };
    expect(payload.listingsChanged).toBe(0);
    expect(payload.listings).toEqual([
      expect.objectContaining({ listingId: "lst_policy_1", skipReason: "manual-edit-conflict" }),
      expect.objectContaining({ listingId: "lst_policy_2", skipReason: "budget-exhausted" }),
    ]);
    const budget = await pool.query<{ changes_reserved: number }>(
      `SELECT changes_reserved FROM pricing_repricing_daily_change_budgets WHERE seller_account_id = 'acc_seller'`,
    );
    expect(budget.rows[0]?.changes_reserved).toBe(0);
  });

  it("records every listing of a round too large for one event, and does not repeat it", async () => {
    const pool = pools.pricing;
    const { listingIds } = await seedRound(pool, { listingPrices: Array<string>(200).fill("8.00") });
    const marketplace = gateway(() => "applied");
    const outcomes = await runSignalRound(pool, "evt_large_round", marketplace);

    expect(outcomes.map(({ listingId }) => listingId).sort()).toEqual([...listingIds].sort());
    expect(outcomes.filter(({ outcome }) => outcome === "changed")).toHaveLength(100);
    expect(outcomes.filter(({ skipReason }) => skipReason === "budget-exhausted")).toHaveLength(100);

    const facts = await evaluationFacts(pool);
    const evaluations = facts.map(({ payload }) => payload as RepricingPolicyEvaluatedEvent["data"]);
    expect(evaluations.length).toBeGreaterThan(1);
    expect(new Set(facts.map(({ streamId }) => streamId)).size).toBe(1);
    expect(new Set(evaluations.map(({ evaluationId }) => evaluationId)).size).toBe(evaluations.length);
    for (const evaluation of evaluations) {
      const changed = evaluation.listings.filter(({ outcome }) => outcome === "changed").length;
      expect(evaluation).toMatchObject({
        policyId: "rpp_1",
        listingsEvaluated: evaluation.listings.length,
        listingsChanged: changed,
        listingsSkipped: evaluation.listings.length - changed,
      });
    }

    const projection = buildRepricingEvaluationProjectionHandlers(pool);
    for (const fact of facts) await projection["pricing.repricing-policy.evaluated"]!(toTransportEvent(fact));
    const recorded = await pool.query<{ evaluated: number; changed: number; outcomes: number }>(
      `SELECT sum(listings_evaluated)::integer AS evaluated, sum(listings_changed)::integer AS changed,
         (SELECT count(*)::integer FROM pricing_repricing_listing_outcomes) AS outcomes
       FROM pricing_repricing_policy_evaluations`,
    );
    expect(recorded.rows).toEqual([{ evaluated: 200, changed: 100, outcomes: 200 }]);

    // The same trigger again finds the round recorded, so it sends and records nothing.
    await pool.query("DELETE FROM pricing_repricing_evaluation_jobs");
    expect(await runSignalRound(pool, "evt_large_round", marketplace)).toHaveLength(200);
    expect(marketplace.calls).toHaveLength(1);
  });

  it("records the price freeze on every listing of a round too large for one event", async () => {
    const pool = pools.pricing;
    const { listingIds } = await seedRound(pool, { listingPrices: Array<string>(200).fill("8.00") });
    const startedAt = new Date().toISOString();
    for (let round = 1; round <= 2; round += 1)
      await recordProductRoundDirection(pool, product, "up", launch, startedAt);
    await runSignalRound(
      pool,
      "evt_large_freeze",
      gateway(() => "applied"),
    );

    const { frozen_until: frozenAt } = (await readProductRoundState(pool, product))!;
    expect(frozenAt).not.toBeNull();
    const frozenUntil = new Date(frozenAt!).toISOString();
    const evaluations = (await evaluationFacts(pool)).map(
      ({ payload }) => payload as RepricingPolicyEvaluatedEvent["data"],
    );
    expect(evaluations.length).toBeGreaterThan(1);
    for (const evaluation of evaluations) {
      expect(evaluation.spiralBreaker).toEqual({ tripped: true, frozenUntil });
      for (const trace of evaluation.listings)
        expect(trace).toMatchObject({ flags: expect.arrayContaining(["spiral-breaker"]), frozenUntil });
    }
    expect(evaluations.flatMap(({ listings }) => listings.map(({ listingId }) => listingId)).sort()).toEqual(
      [...listingIds].sort(),
    );
  });

  it("does not react to an unchanged daily estimate and enqueues each quiet product only once per drift-sweep day", async () => {
    const pool = pools.pricing;
    await seedRound(pool, { listingPrices: ["8.00"] });
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    await expect(
      runtime.enqueueMarketPriceSignal({
        catalogItemId: "cat_1",
        productId: "cat_1::",
        amount: "11.00",
        previousAmount: "11.00",
        trigger: {
          kind: "market-price-estimated",
          eventId: "evt_unchanged",
          signalVersion: "4",
          occurredAt: "2026-07-17T12:00:00.000Z",
        },
        context,
      }),
    ).resolves.toBe(false);
    await expect(runtime.enqueueDailyDriftSweep({ now: "2026-07-17T13:00:00.000Z" })).resolves.toBe(1);
    await expect(runtime.enqueueDailyDriftSweep({ now: "2026-07-17T14:00:00.000Z" })).resolves.toBe(0);
  });

  it("damps competing-ask cascades with a per-product cooldown", async () => {
    const pool = pools.pricing;
    await seedRound(pool, { listingPrices: ["100.00"] });
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    const signal = (eventId: string) => ({
      listingId: "lst_competitor",
      trigger: {
        kind: "competing-ask-changed" as const,
        eventId,
        signalVersion: eventId,
        occurredAt: "2026-07-17T12:00:00.000Z",
      },
      context,
    });

    await expect(runtime.enqueueCompetingAskSignal(signal("evt_90"))).resolves.toBe(true);
    await expect(runtime.enqueueCompetingAskSignal(signal("evt_81"))).resolves.toBe(false);
    await expect(runtime.enqueueCompetingAskSignal(signal("evt_72_90"))).resolves.toBe(false);
  });

  it("threads projected grading and listing age into first-match rule selection", async () => {
    const pool = pools.pricing;
    const seeded = await seedRound(pool, { listingPrices: ["10.00"] });
    const conditionalRules: readonly RepricingRule[] = [
      {
        conditions: [
          { type: "item-grading", grading: "graded" },
          { type: "listing-age-at-least", days: 10 },
        ],
        directive: { ...defaultRule.directive, offset: { mode: "absolute", amount: "-1.00" } },
      },
      defaultRule,
    ];
    await pool.query(
      `UPDATE pricing_market_listing_inputs
       SET grading = 'graded', created_at = '2026-07-01T00:00:00.000Z'
       WHERE listing_id = $1`,
      [seeded.listingIds[0]],
    );
    await pool.query(`UPDATE pricing_repricing_policies SET rules = $2::jsonb WHERE policy_id = $1`, [
      seeded.policyId,
      JSON.stringify(conditionalRules),
    ]);

    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    const [evaluation] = await runtime.previewProductRound({
      catalogItemId: "cat_1",
      productId: "cat_1::",
      now: "2026-07-17T12:00:00.000Z",
    });
    expect(evaluation).toMatchObject({ ruleIndex: 0, targetPriceAmount: "11.00" });
  });

  it("drains every daily-sweep page in one invocation", async () => {
    const pool = pools.pricing;
    const seeded = await seedRound(pool, { listingPrices: ["8.00"] });
    await pool.query(
      `UPDATE pricing_repricing_policies SET scope_kind = 'all-listings', scope_listing_ids = NULL WHERE policy_id = $1`,
      [seeded.policyId],
    );
    await pool.query(
      `INSERT INTO pricing_market_listing_inputs (
         listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id,
         price_amount, price_currency_code, quantity_cap, status, grading, created_at, updated_at, last_stream_version
       )
       SELECT 'lst_page_2', seller_account_id, inventory_item_id, catalog_catalog_item_id, 'cat_1::page-2',
              price_amount, price_currency_code, quantity_cap, status, grading, created_at, updated_at, last_stream_version
       FROM pricing_market_listing_inputs WHERE listing_id = $1
       UNION ALL
       SELECT 'lst_page_3', seller_account_id, inventory_item_id, catalog_catalog_item_id, 'cat_1::page-3',
              price_amount, price_currency_code, quantity_cap, status, grading, created_at, updated_at, last_stream_version
       FROM pricing_market_listing_inputs WHERE listing_id = $1`,
      [seeded.listingIds[0]],
    );
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });

    await expect(runtime.enqueueDailyDriftSweep({ now: "2026-07-17T13:00:00.000Z", limit: 1 })).resolves.toBe(3);
    const cursor = await pool.query<{ completed: boolean }>(
      `SELECT completed FROM pricing_repricing_daily_sweep_cursor WHERE sweep_name = 'assigned-products'`,
    );
    expect(cursor.rows[0]?.completed).toBe(true);
  });

  it("shares one seller daily budget across multiple policies", async () => {
    const pool = pools.pricing;
    await seedRound(pool, { listingPrices: ["8.00"], maxChangesPerDay: 1 });
    const listingHandlers = buildPricingMarketplaceInputProjectionHandlers(pool);
    await listingHandlers["marketplace.listing.created"]!(
      event(
        "marketplace.listing.created",
        {
          listingId: "lst_policy_two",
          accountId: "acc_seller",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          priceAmount: "8.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
        },
        "marketplace.listing-lst_policy_two",
        1,
      ),
    );
    await listingHandlers["marketplace.listing.published"]!(
      event("marketplace.listing.published", {}, "marketplace.listing-lst_policy_two", 2),
    );
    const policyHandlers = buildRepricingPolicyProjectionHandlers(pool);
    await policyHandlers["pricing.repricing-policy.created"]!(
      event(
        "pricing.repricing-policy.created",
        {
          policyId: "rpp_2",
          accountId: "acc_seller",
          name: "Second",
          scope: { kind: "listing-set", listingIds: ["lst_policy_two"] },
          excludedListingIds: [],
          rules: [defaultRule],
          maxChangesPerDay: 1,
          createdAt: "2026-07-17T11:30:00.000Z",
        },
        "pricing.repricing-policy-rpp_2",
        1,
      ),
    );
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    await runtime.enqueueMarketPriceSignal({
      catalogItemId: "cat_1",
      productId: "cat_1::",
      amount: "11.00",
      previousAmount: "10.00",
      trigger: {
        kind: "market-price-estimated",
        eventId: "evt_shared_budget",
        signalVersion: "5",
        occurredAt: "2026-07-17T12:00:00.000Z",
      },
      context,
    });
    const marketplace = gateway(() => "applied");
    await runtime.processNextEvaluationJob({
      claimOwnerId: "worker:shared-budget",
      claimTtlMs: 30_000,
      marketplaceGatewayForAccount: () => marketplace,
    });

    expect(marketplace.calls.flat()).toHaveLength(1);
    const budget = await pool.query<{ changes_reserved: number }>(
      `SELECT changes_reserved FROM pricing_repricing_daily_change_budgets WHERE seller_account_id = 'acc_seller'`,
    );
    expect(budget.rows[0]?.changes_reserved).toBe(1);
  });

  it("pauses on missing policy input and resumes only after the input stays available through hysteresis", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-17T12:00:00.000Z"));
      const pool = pools.pricing;
      const seeded = await seedRound(pool, { listingPrices: ["10.00"] });
      const pauseRule: RepricingRule = {
        conditions: [],
        directive: {
          ...defaultRule.directive,
          anchorChain: [{ source: "market-estimate" }],
          terminal: { kind: "pause", reason: "Required pricing input is unavailable." },
        },
      };
      await pool.query(`UPDATE pricing_repricing_policies SET rules = $2::jsonb WHERE policy_id = $1`, [
        seeded.policyId,
        JSON.stringify([pauseRule]),
      ]);
      await pool.query(
        `UPDATE pricing_market_price_estimates SET fresh_until = '2026-07-17T11:00:00.000Z' WHERE product_id = 'cat_1::'`,
      );
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: createPostgresEventStore({ pool }),
        db: pool,
      });
      const marketplace = gateway(() => "applied");
      const enqueue = (eventId: string) =>
        runtime.enqueueMarketPriceSignal({
          catalogItemId: "cat_1",
          productId: "cat_1::",
          amount: "11.00",
          previousAmount: "10.00",
          trigger: {
            kind: "market-price-estimated",
            eventId,
            signalVersion: eventId,
            occurredAt: new Date().toISOString(),
          },
          context,
        });

      await enqueue("evt_pause_missing");
      await runtime.processNextEvaluationJob({
        claimOwnerId: "worker:pause",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => marketplace,
      });
      expect(marketplace.pauseCalls).toEqual([seeded.listingIds[0]]);

      const listingHandlers = buildPricingMarketplaceInputProjectionHandlers(pool);
      await listingHandlers["marketplace.listing.paused"]!(
        event(
          "marketplace.listing.paused",
          { reason: "policy-input-missing" },
          `marketplace.listing-${seeded.listingIds[0]}`,
          3,
        ),
      );
      await pool.query(
        `UPDATE pricing_market_price_estimates SET fresh_until = '2026-07-20T00:00:00.000Z' WHERE product_id = 'cat_1::'`,
      );
      vi.setSystemTime(new Date("2026-07-17T12:01:00.000Z"));
      await enqueue("evt_input_returned");
      await runtime.processNextEvaluationJob({
        claimOwnerId: "worker:wait",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => marketplace,
      });
      expect(marketplace.publishCalls).toHaveLength(0);

      vi.setSystemTime(new Date("2026-07-18T00:02:00.000Z"));
      await enqueue("evt_input_stable");
      await runtime.processNextEvaluationJob({
        claimOwnerId: "worker:resume",
        claimTtlMs: 30_000,
        marketplaceGatewayForAccount: () => marketplace,
      });
      expect(marketplace.publishCalls).toEqual([seeded.listingIds[0]]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("when a listing's price is settled but putting it back on sale fails", () => {
    /** Two listings the policy paused, with their pricing input back for long enough to resume in the next round. */
    async function resumeRound(
      outcomeForListing: Parameters<typeof gateway>[0],
      change: Readonly<{
        beforePublish?: (listingId: string) => void;
        beforeResume?: (pool: PgTransactionalPool) => Promise<unknown>;
      }>,
    ) {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-17T12:00:00.000Z"));
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const pool = pools.pricing;
      const seeded = await seedRound(pool, {
        listingPrices: ["10.00", "10.00"],
        rule: pausingRule,
      });
      const attempted: string[] = [];
      const marketplace = gateway(outcomeForListing, (listingId) => {
        attempted.push(listingId);
        change.beforePublish?.(listingId);
      });
      const runtime = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore: createPostgresEventStore({ pool }),
        db: pool,
      });
      const runRound = async (eventId: string) => {
        await runtime.enqueueMarketPriceSignal(signal(eventId));
        await runtime.processNextEvaluationJob({
          claimOwnerId: `worker:${eventId}`,
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => marketplace,
        });
      };

      await pool.query(`UPDATE pricing_market_price_estimates SET fresh_until = '2026-07-17T11:00:00.000Z'`);
      await runRound("evt_input_missing");
      const listingHandlers = buildPricingMarketplaceInputProjectionHandlers(pool);
      for (const listingId of seeded.listingIds) {
        await listingHandlers["marketplace.listing.paused"]!(
          event(
            "marketplace.listing.paused",
            { reason: "policy-input-missing" },
            `marketplace.listing-${listingId}`,
            3,
          ),
        );
      }
      await pool.query(`UPDATE pricing_market_price_estimates SET fresh_until = '2026-07-20T00:00:00.000Z'`);
      vi.setSystemTime(new Date("2026-07-17T12:01:00.000Z"));
      await runRound("evt_input_back");
      expect(attempted).toEqual([]);
      vi.setSystemTime(new Date("2026-07-18T00:02:00.000Z"));
      await change.beforeResume?.(pool);
      await runRound("evt_input_stable");

      const facts = (await evaluationFacts(pool))
        .map(({ payload }) => payload as RepricingPolicyEvaluatedEvent["data"])
        .filter(({ trigger }) => trigger.eventId === "evt_input_stable");
      expect(facts).toHaveLength(1);
      const budget = await pool.query<{ changes_reserved: number }>(
        "SELECT changes_reserved FROM pricing_repricing_daily_change_budgets WHERE budget_day = '2026-07-18'::date",
      );
      return {
        nextRound: () => runRound("evt_input_next"),
        attempted,
        published: marketplace.publishCalls,
        expectedVersions: marketplace.expectedVersions,
        traces: facts[0]!.listings.map(({ listingId, outcome, skipReason }) => ({ listingId, outcome, skipReason })),
        listingsChanged: facts[0]!.listingsChanged,
        changesReserved: budget.rows[0]?.changes_reserved,
      };
    }
    const refuseFirst = (listingId: string) => {
      if (listingId === "lst_policy_1") throw new Error("synthetic publish refusal");
    };
    afterEach(() => vi.restoreAllMocks());

    it("counts every applied price and still puts the other listing back on sale", async () => {
      expect(await resumeRound(() => "applied", { beforePublish: refuseFirst })).toMatchObject({
        attempted: ["lst_policy_1", "lst_policy_2"],
        published: ["lst_policy_2"],
        traces: [
          { listingId: "lst_policy_1", outcome: "changed", skipReason: null },
          { listingId: "lst_policy_2", outcome: "changed", skipReason: null },
        ],
        listingsChanged: 2,
        changesReserved: 2,
      });
      expect(console.warn).toHaveBeenCalledExactlyOnceWith("pricing.repricing.resume-publish-failed", {
        listingId: "lst_policy_1",
        errorName: "Error",
        errorCode: null,
      });
    });

    it.each([
      ["applied", 4],
      ["no_op", 3],
    ] as const)("puts a listing back on sale only as the %s price left it", async (outcome, version) => {
      const round = await resumeRound(() => outcome, {});
      expect(round.expectedVersions.filter(([command]) => command === "publish")).toEqual([
        ["publish", "lst_policy_1", version],
        ["publish", "lst_policy_2", version],
      ]);
    });

    it("leaves a listing that changed meanwhile alone", async () => {
      expect(
        await resumeRound(() => "no_op", {
          beforePublish: (listingId) => {
            if (listingId === "lst_policy_1")
              throw createEventStoreError("concurrency_conflict", "The Listing changed after the caller decided.");
          },
        }),
      ).toMatchObject({
        published: ["lst_policy_2"],
        traces: [
          { listingId: "lst_policy_1", outcome: "skipped", skipReason: "manual-edit-conflict" },
          { listingId: "lst_policy_2", outcome: "changed", skipReason: null },
        ],
      });
    });

    it("puts the listing back on sale in the next round once it can be published", async () => {
      let refusals = 0;
      const round = await resumeRound(() => "applied", {
        beforePublish: (listingId) => {
          if (listingId === "lst_policy_1" && refusals++ === 0) throw new Error("synthetic publish refusal");
        },
      });
      expect(round.published).toEqual(["lst_policy_2"]);
      await round.nextRound();
      expect(round.published).toContain("lst_policy_1");
    });

    it("reports only the listing that changed nothing, and gives back only its change", async () => {
      expect(await resumeRound(() => "no_op", { beforePublish: refuseFirst })).toMatchObject({
        attempted: ["lst_policy_1", "lst_policy_2"],
        published: ["lst_policy_2"],
        traces: [
          { listingId: "lst_policy_1", outcome: "skipped", skipReason: "command-error" },
          { listingId: "lst_policy_2", outcome: "changed", skipReason: null },
        ],
        listingsChanged: 1,
        changesReserved: 1,
      });
    });

    it("keeps a listing that is back on sale as changed when noting the resume fails", async () => {
      const round = await resumeRound(() => "no_op", {
        beforeResume: (pool) =>
          pool.query(
            `CREATE FUNCTION refuse_resume_record() RETURNS trigger LANGUAGE plpgsql AS $body$
             BEGIN RAISE EXCEPTION 'synthetic record failure' USING ERRCODE = '53100'; END $body$;
             CREATE TRIGGER refuse_resume_record BEFORE UPDATE ON pricing_repricing_policy_listing_pauses
             FOR EACH ROW WHEN (NEW.resumed_at IS NOT NULL AND NEW.listing_id = 'lst_policy_1')
             EXECUTE FUNCTION refuse_resume_record()`,
          ),
      });
      expect(round).toMatchObject({
        published: ["lst_policy_1", "lst_policy_2"],
        listingsChanged: 2,
        changesReserved: 2,
      });
      expect(console.warn).toHaveBeenCalledExactlyOnceWith("pricing.repricing.resume-record-failed", {
        listingId: "lst_policy_1",
        errorName: expect.any(String),
        errorCode: "53100",
      });
    });

    it("ends the round when the product lease is lost while a listing is being put back on sale", async () => {
      const lost = new RowLeaseLostError("synthetic_round_leases");
      await expect(
        resumeRound(() => "applied", {
          beforePublish: () => {
            throw lost;
          },
        }),
      ).rejects.toBe(lost);
    });
  });

  it("aborts a resume round without rewriting applied outcomes or refunding budget when a lease confirmation fails", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-17T12:00:00.000Z"));
      const pool = pools.pricing;
      const seeded = await seedRound(pool, { listingPrices: ["10.00"] });
      const pauseRule: RepricingRule = {
        conditions: [],
        directive: {
          ...defaultRule.directive,
          anchorChain: [{ source: "market-estimate" }],
          terminal: { kind: "pause", reason: "Required pricing input is unavailable." },
        },
      };
      await pool.query(`UPDATE pricing_repricing_policies SET rules = $2::jsonb WHERE policy_id = $1`, [
        seeded.policyId,
        JSON.stringify([pauseRule]),
      ]);
      await pool.query(
        `UPDATE pricing_market_price_estimates SET fresh_until = '2026-07-17T11:00:00.000Z' WHERE product_id = 'cat_1::'`,
      );
      const eventStore = createPostgresEventStore({ pool });
      const runtime = createRepricingEngineRuntime({ economics: economicsNeverResolved, eventStore, db: pool });
      const confirmationError = new Error("synthetic transient lease confirmation failure");
      let leaseConfirmations = 0;
      const failing = createRepricingEngineRuntime({
        economics: economicsNeverResolved,
        eventStore,
        db: {
          query: async <Row>(sql: string, values?: readonly unknown[]) => {
            // The first confirmation precedes the bulk price command; the second precedes the resume publish,
            // outside the Marketplace command error handling.
            if (sql.trimStart().startsWith(`UPDATE ${pricingProductRoundLeaseTable}`) && ++leaseConfirmations === 2)
              throw confirmationError;
            return pool.query<Row>(sql, values);
          },
          connect: pool.connect.bind(pool),
        },
      });
      const marketplace = gateway(() => "applied");
      const enqueue = (target: typeof runtime, eventId: string) => target.enqueueMarketPriceSignal(signal(eventId));
      const runRound = (target: typeof runtime, owner: string) =>
        target.processNextEvaluationJob({
          claimOwnerId: owner,
          claimTtlMs: 30_000,
          marketplaceGatewayForAccount: () => marketplace,
        });

      await enqueue(runtime, "evt_confirm_pause");
      await runRound(runtime, "worker:confirm-pause");
      expect(marketplace.pauseCalls).toEqual([seeded.listingIds[0]]);
      const listingHandlers = buildPricingMarketplaceInputProjectionHandlers(pool);
      await listingHandlers["marketplace.listing.paused"]!(
        event(
          "marketplace.listing.paused",
          { reason: "policy-input-missing" },
          `marketplace.listing-${seeded.listingIds[0]}`,
          3,
        ),
      );
      await pool.query(
        `UPDATE pricing_market_price_estimates SET fresh_until = '2026-07-20T00:00:00.000Z' WHERE product_id = 'cat_1::'`,
      );
      vi.setSystemTime(new Date("2026-07-17T12:01:00.000Z"));
      await enqueue(runtime, "evt_confirm_input_returned");
      await runRound(runtime, "worker:confirm-wait");
      expect(marketplace.publishCalls).toHaveLength(0);

      vi.setSystemTime(new Date("2026-07-18T00:02:00.000Z"));
      const commandsBefore = marketplace.calls.length;
      await enqueue(failing, "evt_confirm_resume");
      await expect(runRound(failing, "worker:confirm-resume")).rejects.toBe(confirmationError);
      expect(leaseConfirmations).toBe(2);
      expect(marketplace.calls.slice(commandsBefore)).toEqual([
        [expect.objectContaining({ listingId: seeded.listingIds[0] })],
      ]);
      expect(marketplace.publishCalls).toEqual([]);
      // Before the fix the catch rewrote the applied price to an error, refunded its budget and recorded the fact.
      expect(
        (await evaluationFacts(pool)).filter(
          ({ payload }) => (payload as RepricingPolicyEvaluatedEvent["data"]).trigger.eventId === "evt_confirm_resume",
        ),
      ).toEqual([]);
      expect(
        (
          await pool.query(
            "SELECT changes_reserved FROM pricing_repricing_daily_change_budgets WHERE budget_day = $1::date",
            ["2026-07-18"],
          )
        ).rows,
      ).toEqual([{ changes_reserved: 1 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors a policy pause/revision precondition before Marketplace mutation", async () => {
    const pool = pools.pricing;
    const seeded = await seedRound(pool, { listingPrices: ["8.00"] });
    const runtime = createRepricingEngineRuntime({
      economics: economicsNeverResolved,
      eventStore: createPostgresEventStore({ pool }),
      db: pool,
    });
    await runtime.enqueueMarketPriceSignal({
      catalogItemId: "cat_1",
      productId: "cat_1::",
      amount: "11.00",
      previousAmount: "10.00",
      trigger: {
        kind: "market-price-estimated",
        eventId: "evt_policy_precondition",
        signalVersion: "6",
        occurredAt: "2026-07-17T12:00:00.000Z",
      },
      context,
    });
    const policyHandlers = buildRepricingPolicyProjectionHandlers(pool);
    await policyHandlers["pricing.repricing-policy.paused"]!(
      event(
        "pricing.repricing-policy.paused",
        { pausedAt: "2026-07-17T12:00:01.000Z" },
        `pricing.repricing-policy-${seeded.policyId}`,
        2,
      ),
    );
    const marketplace = gateway(() => "applied");
    await runtime.processNextEvaluationJob({
      claimOwnerId: "worker:precondition",
      claimTtlMs: 30_000,
      marketplaceGatewayForAccount: () => marketplace,
    });
    expect(marketplace.calls).toHaveLength(0);
  });
});
