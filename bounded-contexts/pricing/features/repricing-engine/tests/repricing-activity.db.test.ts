import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createPostgresEventStore, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import { readSellerListingNames } from "@chase-sets/marketplace/server";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as pricingModule } from "../../../index";
import { buildPricingApi, type PricingApiEnv } from "../../../api";
import { projectListingOutcomeFacts } from "../read-model/listing-outcomes";
import { getRepricingAttentionSummary, listRepricingActivity, repricingActivityFilters } from "../api/activity";
import type { RepricingEvaluationSkipReason, RepricingPolicyEvaluatedEvent } from "../domain/fact";
import { createRepricingActivityServices } from "../api/activity-route";
import { repricingManagementPolicy } from "../domain/management-policy";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const now = "2026-09-16T12:00:00.000Z";
const freeze = "2026-09-16T14:00:00.000Z";
const syntheticPricingHostPorts = {
  commercialTermsResolver: createNoopCommercialTermsResolver(),
  channelConnectionIdentityReader: { resolve: async () => null },
} satisfies Parameters<typeof pricingModule.createServices>[1];
const skipReasons: RepricingEvaluationSkipReason[] = [
  "within-tolerance",
  "anchor-chain-exhausted",
  "terminal-hold",
  "no-wrapper-rule",
  "terminal-pause",
  "terminal-notify-only",
  "currency-input-incomplete-or-mismatched",
  "budget-exhausted",
  "manual-edit-conflict",
  "domain-no-op",
  "policy-precondition-failed",
  "spiral-breaker-frozen",
  "resume-hysteresis",
  "repause-cooldown",
  "command-error",
];

describeDb("repricing activity and attention", () => {
  let pools: Readonly<Record<"pricing" | "marketplace", PgTransactionalPool>>;
  let db: PgTransactionalPool;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      ["pricing", "marketplace"],
      "repricing_activity_7912",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    db = pools.pricing;
    await resetMultiContextTestSchemas(pools);
    await db.query(pricingModule.schemaSql);
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
  });
  beforeEach(async () => {
    await db.query(`TRUNCATE pricing_repricing_listing_outcome_facts, pricing_repricing_listing_outcomes,
      pricing_repricing_policy_listing_pauses, pricing_repricing_policies, pricing_repricing_halts,
      pricing_repricing_daily_change_budgets, platform_policy_documents, platform_policy_document_history`);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  async function seedPolicy(account: string, policy: string) {
    await db.query(
      `INSERT INTO pricing_repricing_policies
      (policy_id, seller_account_id, name, status, scope_kind, rules, max_changes_per_day, created_at, updated_at)
      VALUES ($1, $2, $1, 'active', 'all-listings', '[]', 10, $3, $3)`,
      [policy, account, now],
    );
  }
  async function seed(
    account: string,
    policy: string,
    listing: string,
    options: {
      skip?: RepricingEvaluationSkipReason;
      floor?: boolean;
      frozen?: string;
      at?: string;
    } = {},
  ) {
    const evaluatedAt = options.at ?? now;
    const data: RepricingPolicyEvaluatedEvent["data"] = {
      schemaVersion: 1,
      evaluationId: `evaluation-${listing}`,
      sellerAccountId: account,
      policyId: policy,
      policyRevision: "1",
      catalogItemId: "catalog-a",
      productId: "product-a",
      evaluatedAt,
      trigger: { kind: "daily-drift-sweep", eventId: "event-a", signalVersion: "1", occurredAt: evaluatedAt },
      listingsEvaluated: 1,
      listingsChanged: options.skip ? 0 : 1,
      listingsSkipped: options.skip ? 1 : 0,
      signalToEvaluationLatencyMs: 0,
      listings: [
        {
          listingId: listing,
          currentPriceAmount: "10.00",
          targetPriceAmount: "5.00",
          ruleIndex: 0,
          anchor: null,
          exhaustedAnchors: [],
          clamps: { floor: options.floor ?? false, ceiling: false, maxMove: false },
          flags: [],
          outcome: options.skip ? "skipped" : "changed",
          skipReason: options.skip ?? null,
          frozenUntil: options.frozen,
        },
      ],
    };
    await withPgTransaction(db, (tx) => projectListingOutcomeFacts(tx, data, "1"));
  }
  async function pause(listing: string, policy: string, resumed = false) {
    await db.query(
      `INSERT INTO pricing_repricing_policy_listing_pauses
      (listing_id, policy_id, paused_at, resumed_at, updated_at) VALUES ($1, $2, $3, $4, $3)`,
      [listing, policy, now, resumed ? now : null],
    );
  }
  const page = (policyId: string, filter?: (typeof repricingActivityFilters)[number], after?: string) =>
    listRepricingActivity(db, { accountId: "account-a", policyId, filter, after, limit: 2, now });

  it("filter counts reconcile to complete current-state paging for every filter and policy", async () => {
    await seedPolicy("account-a", "policy-a");
    await seedPolicy("account-a", "policy-b");
    await seedPolicy("account-b", "foreign");
    for (const skip of skipReasons) {
      await seed("account-a", "policy-a", `a-${skip}`, { skip });
      await seed("account-b", "foreign", `foreign-${skip}`, { skip, floor: true, frozen: freeze });
    }
    for (let i = 0; i < 5; i++) {
      await seed("account-a", "policy-a", `floor-${i}`, { floor: true, frozen: freeze });
      await pause(`floor-${i}`, "policy-a", i === 4);
    }
    await seed("account-a", "policy-b", "b-one", { skip: "budget-exhausted" });
    // Same listing, different policy: the pause must not bleed into the current outcome.
    await pause("b-one", "policy-a");
    const countsA = (await page("policy-a")).filterCounts;
    const countsB = (await page("policy-b")).filterCounts;
    expect(countsA).not.toEqual(countsB);
    expect(countsA["paused-for-missing-input"]).toBe(4);
    expect(countsA["floor-binding"]).toBe(5);
    expect(countsB["paused-for-missing-input"]).toBe(0);
    for (const policyId of ["policy-a", "policy-b"]) {
      for (const filter of repricingActivityFilters) {
        let after: string | undefined;
        const listings: string[] = [];
        const counts = (await page(policyId, filter)).filterCounts;
        do {
          const result = await page(policyId, filter, after);
          expect(result.filterCounts).toEqual(counts);
          expect(result.rows.length).toBeLessThanOrEqual(2);
          listings.push(...result.rows.map((row) => row.listingId));
          after = result.next ?? undefined;
        } while (after);
        expect(new Set(listings).size).toBe(listings.length);
        expect(listings.length).toBe(counts[filter]);
        expect(listings.some((id) => id.startsWith("foreign"))).toBe(false);
      }
    }
    const query = vi.spyOn(db, "query");
    try {
      const result = await page("policy-a", "spiral-breaker");
      expect(query).toHaveBeenCalledTimes(2);
      expect(result.rows.every((row) => row.affectedListingCount === 5)).toBe(true);
    } finally {
      query.mockRestore();
    }
  });

  it("names each row's listing from Marketplace in one read, however long the page", async () => {
    await seedPolicy("account-a", "policy-a");
    for (const listing of ["lst_graded", "lst_gone", "lst_raw", "lst_theirs", "lst_untitled", "lst_withdrawn"]) {
      await seed("account-a", "policy-a", listing);
    }
    await pools.marketplace.query(
      `INSERT INTO marketplace_listing_pages (
         listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id,
         item_title, item_subtitle, product_summary, price_amount, quantity_cap, status
       ) VALUES
         ('lst_graded', 'account-a', 'inv_1', 'catalog-a', 'product-a', 'Umbreon VMAX', NULL,
          'Form: Graded | Grading Company: PSA | Grade: Gem Mint 10', 100, 1, 'active'),
         ('lst_raw', 'account-a', 'inv_2', 'catalog-a', 'product-a', 'Air Balloon', 'Black Bolt 79',
          'Form: Raw | Condition: Near Mint', 10, 1, 'active'),
         ('lst_theirs', 'account-b', 'inv_3', 'catalog-a', 'product-a', 'Not yours', NULL, NULL, 10, 1, 'active'),
         ('lst_untitled', 'account-a', 'inv_4', 'catalog-a', 'product-a', NULL, NULL, NULL, 10, 1, 'active'),
         ('lst_withdrawn', 'account-a', 'inv_5', 'catalog-a', 'product-a', 'Old Rod', NULL, NULL, 10, 1, 'withdrawn')`,
    );
    const services = pricingModule.createServices(db, {
      ...syntheticPricingHostPorts,
      sellerListingNames: (accountId: string, listingIds: readonly string[]) =>
        readSellerListingNames(pools.marketplace, accountId, listingIds),
    });
    const app = new Hono<PricingApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_synthetic",
        tenantId: "tnt_synthetic",
        userId: "usr_synthetic",
        accountId: "account-a",
        membershipId: "mbr_synthetic",
        roleKey: "owner",
        permissions: ["pricing.view"],
      });
      return next();
    });
    app.route("/", buildPricingApi(services));
    const pricingQueries = vi.spyOn(db, "query");
    const marketplaceQueries = vi.spyOn(pools.marketplace, "query");
    const read = async (limit: number) => {
      pricingQueries.mockClear();
      marketplaceQueries.mockClear();
      const response = await app.request(`/account/repricing-policies/policy-a/activity?limit=${limit}`);
      expect(response.status).toBe(200);
      const { rows } = (await response.json()) as { rows: { listingId: string; listing: unknown }[] };
      expect(marketplaceQueries).toHaveBeenCalledTimes(1);
      return { rows, pricing: pricingQueries.mock.calls.length };
    };
    try {
      const one = await read(1);
      const all = await read(50);
      expect(one.rows).toHaveLength(1);
      expect(all.pricing).toBe(one.pricing);
      expect(Object.fromEntries(all.rows.map((row) => [row.listingId, row.listing]))).toEqual({
        lst_gone: { status: "missing" },
        lst_graded: {
          status: "found",
          title: "Umbreon VMAX",
          subtitle: null,
          productSummary: "Form: Graded | Grading Company: PSA | Grade: Gem Mint 10",
        },
        lst_raw: {
          status: "found",
          title: "Air Balloon",
          subtitle: "Black Bolt 79",
          productSummary: "Form: Raw | Condition: Near Mint",
        },
        // Another seller's listing is not named here.
        lst_theirs: { status: "missing" },
        lst_untitled: { status: "found", title: null, subtitle: null, productSummary: null },
        lst_withdrawn: { status: "found", title: "Old Rod", subtitle: null, productSummary: null },
      });
    } finally {
      pricingQueries.mockRestore();
      marketplaceQueries.mockRestore();
    }
  });

  it("attention uses retained facts, UTC-day budgets, active pauses and account halt without live breaker reads", async () => {
    await seedPolicy("account-a", "policy-a");
    await seedPolicy("account-b", "foreign");
    await seed("account-a", "policy-a", "old-floor", { floor: true, at: "2026-09-09T12:00:00.000Z", frozen: freeze });
    await seed("account-a", "policy-a", "new-floor", { floor: true, at: "2026-09-09T12:00:00.001Z", frozen: freeze });
    await seed("account-a", "policy-a", "budget", { skip: "budget-exhausted", at: "2026-09-16T00:00:00.000Z" });
    await seed("account-a", "policy-a", "yesterday", { skip: "budget-exhausted", at: "2026-09-15T23:59:59.999Z" });
    await seed("account-a", "policy-a", "tomorrow", { skip: "budget-exhausted", at: "2026-09-17T00:00:00.000Z" });
    await seed("account-a", "policy-a", "expired-freeze", { frozen: now });
    await seed("account-a", "policy-a", "asked", { skip: "terminal-notify-only", at: "2026-09-15T12:00:00.001Z" });
    await seed("account-a", "policy-a", "asked-long-ago", {
      skip: "terminal-notify-only",
      at: "2026-09-15T12:00:00.000Z",
    });
    await seed("account-b", "foreign", "foreign-asked", { skip: "terminal-notify-only" });
    await seed("account-b", "foreign", "foreign", { floor: true, at: "2026-01-01T00:00:00.000Z", frozen: freeze });
    await pause("old-floor", "policy-a");
    await pause("new-floor", "policy-a", true);
    await pause("foreign", "foreign");
    await db.query(
      `INSERT INTO pricing_repricing_daily_change_budgets VALUES ('account-a', '2026-09-16', 10, $1), ('account-b', '2026-09-16', 500, $1)`,
      [now],
    );
    await db.query(
      `INSERT INTO pricing_repricing_halts VALUES ('account-a', true, $1, NULL, $1, 1), ('account-b', false, NULL, $1, $1, 1)`,
      [now],
    );
    const query = vi.spyOn(db, "query");
    try {
      const result = await getRepricingAttentionSummary(db, { accountId: "account-a", now, floorBindingAlertDays: 7 });
      expect(query).toHaveBeenCalledTimes(6);
      expect(query.mock.calls.some(([sql]) => sql.includes("product_round_cooldowns"))).toBe(false);
      expect(result).toEqual({
        floorBinding: 1,
        pausedForMissingInput: 1,
        notifyRequested: 1,
        budgetExhaustedToday: [{ policyId: "policy-a", count: 1 }],
        haltEngaged: true,
        frozenProducts: [
          { productKey: { catalogItemId: "catalog-a", productId: "product-a" }, listingCount: 2, frozenUntil: freeze },
        ],
      });
    } finally {
      query.mockRestore();
    }
    const nextDay = await getRepricingAttentionSummary(db, {
      accountId: "account-a",
      now: "2026-09-17T12:00:00.000Z",
      floorBindingAlertDays: 7,
    });
    expect(nextDay).toMatchObject({ floorBinding: 2, frozenProducts: [] });
    const services = createRepricingActivityServices(pricingModule.createServices(db, syntheticPricingHostPorts));
    expect(await services.getAccountRepricingPolicy("account-a", "foreign")).toBeNull();
    expect(await services.attention("account-b", now)).toMatchObject({
      floorBinding: 1,
      pausedForMissingInput: 1,
      haltEngaged: false,
    });
    expect(await getRepricingAttentionSummary(db, { accountId: "absent", now, floorBindingAlertDays: 7 })).toEqual({
      floorBinding: 0,
      pausedForMissingInput: 0,
      notifyRequested: 0,
      budgetExhaustedToday: [],
      haltEngaged: false,
      frozenProducts: [],
    });
  });

  it("production attention uses a revised management policy without rebuilding services", async () => {
    await seedPolicy("account-a", "policy-a");
    await seed("account-a", "policy-a", "two-day-floor", {
      floor: true,
      at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    });
    const services = pricingModule.createServices(db, syntheticPricingHostPorts);
    const eventStore = createPostgresEventStore({ pool: db });
    const context: EventStoreContext = {
      tenantId: "tnt_synthetic" as never,
      audit: { performedByUserId: "usr_synthetic" as never, forAccountId: "account-a" as never },
    };
    const document = {
      status: "active" as const,
      effectiveFrom: "2000-01-01T00:00:00.000Z",
      effectiveUntil: null,
      actorUserId: "usr_synthetic",
    };
    const { documentId } = await services.policies.createPolicyDocument(
      repricingManagementPolicy,
      { ...document, value: { ...repricingManagementPolicy.defaultValue, floorBindingAlertDays: 7 } },
      context,
    );
    const projectVersion = async (version: number) => {
      const events = await eventStore.readStream({ streamId: `platform-policy.document-${documentId}` });
      expect(events).toHaveLength(version);
      const stored = events[version - 1]!;
      await services.policies.projectors[0]!.handlers[stored.eventType]!(toTransportEvent(stored));
    };
    await projectVersion(1);

    const app = new Hono<PricingApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_synthetic",
        tenantId: "tnt_synthetic",
        userId: "usr_synthetic",
        accountId: "account-a",
        membershipId: "mbr_synthetic",
        roleKey: "owner",
        permissions: ["pricing.view"],
      });
      return next();
    });
    app.route("/", buildPricingApi(services));
    const query = vi.spyOn(db, "query");
    const attention = async (days: number, floorBinding: number) => {
      query.mockClear();
      const response = await app.request("/account/repricing-policies/attention-summary");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ floorBinding });
      const floorQueries = query.mock.calls.filter(([sql]) => sql.includes("make_interval(days => $3)"));
      expect(floorQueries).toHaveLength(1);
      expect(floorQueries[0]![1]).toEqual(["account-a", expect.any(String), days]);
    };
    try {
      await attention(7, 0);
      await services.policies.revisePolicyDocument(
        repricingManagementPolicy,
        documentId,
        { ...document, value: { ...repricingManagementPolicy.defaultValue, floorBindingAlertDays: 1 } },
        context,
      );
      // Appending alone does not update the read model or invalidate its cached candidates.
      await attention(7, 0);
      await projectVersion(2);
      await attention(1, 1);
      await attention(1, 1);
    } finally {
      query.mockRestore();
    }
  });
});
