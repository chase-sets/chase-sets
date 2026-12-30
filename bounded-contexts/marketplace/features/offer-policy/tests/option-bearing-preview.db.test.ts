import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { MarketplaceApiEnv } from "../../../api";
import { module as marketplaceModule } from "../../../index";
import {
  decideMarketplaceOffer,
  initialMarketplaceOfferState,
  type MarketplaceOfferEvent,
} from "../../offers/domain/domain";
import { createBuyerOfferPolicyRuntime } from "../api/runtime";
import { createBuyerOfferPolicyRoutes } from "../api/route";
import { context, preview as previewPolicy, seedOffer, terms } from "./fixtures";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

describeDb("option-bearing Offer policy Preview on Postgres", () => {
  let pools: Readonly<Record<"marketplace", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["marketplace"], "offer_policy_options");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("previews a submitted Offer after jsonb persists its two selected options", async () => {
    const pool = pools.marketplace;
    const store = createPostgresEventStore({ pool });
    const selectedOptions = [
      { dimensionId: "dim_condition", optionId: "opt_excellent" },
      { dimensionId: "dim_form", optionId: "opt_regular" },
    ];
    const submitted = decideMarketplaceOffer(initialMarketplaceOfferState, {
      type: "SubmitOffer",
      offerId: "off_one" as never,
      buyerAccountId: "acc_buyer" as never,
      catalogItemId: "cat_one" as never,
      productId: "cat_one::" as never,
      itemTitle: "Item",
      itemSubtitle: null,
      selectedOptions,
      productSummary: null,
      shippingDestinationSnapshot: {
        name: "Buyer",
        line1: "1 Main",
        line2: null,
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        country: "US",
      },
      priceAmount: "10.00",
      priceCurrencyCode: "USD",
      quantityRequested: 2,
    });
    await store.appendToStream({
      streamId: "marketplace.offer-off_one",
      expectedVersion: 0,
      events: submitted.map(createPassthroughDomainEventCodec<MarketplaceOfferEvent>().encode),
      context,
    });
    const persisted = await store.readStream({ streamId: "marketplace.offer-off_one" });
    expect(Object.keys((persisted[0]?.payload.selectedOptions as Record<string, string>[])[0]!)).toEqual([
      "optionId",
      "dimensionId",
    ]);
    expect(persisted[0]?.payload.selectedOptions).toEqual([
      { optionId: "opt_excellent", dimensionId: "dim_condition" },
      { optionId: "opt_regular", dimensionId: "dim_form" },
    ]);
    const runtime = createBuyerOfferPolicyRuntime({
      eventStore: store,
      db: pool,
      enforcement: { assertInstalled() {} },
      managedOfferPricing: {
        evaluateTargets: async (requests) =>
          requests.map(() => ({
            status: "held" as const,
            reason: "market-price-unavailable",
            evidence: { marketPrice: null },
          })),
      },
    });
    await runtime.execute(
      "bop_one",
      {
        attemptId: String("create").padEnd(22, "_"),
        type: "CreateBuyerOfferPolicy",
        expectedVersion: 0,
        operationId: "create",
      },
      context,
    );
    const preview = await runtime.execute(
      "bop_one",
      {
        attemptId: String("preview").padEnd(22, "_"),
        type: "PreviewBuyerOfferPolicy",
        expectedVersion: 1,
        operationId: "preview",
        terms: { ...terms, offers: [{ ...terms.offers[0]!, selectedOptions }] },
      },
      context,
    );
    expect(preview.preview?.terms.offers[0]?.selectedOptions).toEqual(selectedOptions);
    expect(preview.preview?.outcomes?.[0]?.result.status).toBe("held");
  });

  it("tells a buyer whose selection does not fit to choose fewer Offers, and stores nothing", async () => {
    const store = createPostgresEventStore({ pool: pools.marketplace });
    const ids = Array.from({ length: 100 }, (_, index) => `off_${String(index).padStart(26, "0")}`);
    for (const id of ids) await seedOffer(store, id);
    const runtime = createBuyerOfferPolicyRuntime({
      eventStore: store,
      db: pools.marketplace,
      enforcement: { assertInstalled() {} },
      managedOfferPricing: {
        evaluateTargets: async (requests) =>
          requests.map(() => ({
            status: "held" as const,
            reason: "market-price-unavailable",
            evidence: { marketPrice: null, detail: "x".repeat(600) },
          })),
      },
    });
    await runtime.execute(
      "bop_one",
      {
        attemptId: "create".padEnd(22, "_"),
        type: "CreateBuyerOfferPolicy",
        expectedVersion: 0,
        operationId: "create",
      },
      context,
    );
    const chosen = (count: number) => ({
      ...terms,
      offers: ids.slice(0, count).map((offerId) => ({ ...terms.offers[0]!, offerId })),
    });
    const app = new Hono<MarketplaceApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_test",
        tenantId: "tnt_test",
        userId: "usr_buyer",
        accountId: "acc_buyer",
        membershipId: "mbr_test",
        roleKey: "owner",
        permissions: ["offers.view", "offers.manage"],
      });
      c.set("context", context);
      await next();
    });
    app.route("/", createBuyerOfferPolicyRoutes(runtime));
    const response = await app.request("/bop_one/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        attemptId: "too_many".padEnd(22, "_"),
        type: "PreviewBuyerOfferPolicy",
        expectedVersion: 1,
        operationId: "too_many",
        terms: chosen(100),
      }),
    });
    expect([response.status, await response.json()]).toEqual([
      400,
      {
        error: {
          code: "validation_failed",
          message:
            "That's too many offers for one automatic price, so nothing was changed. Choose fewer and try again.",
        },
      },
    ]);
    expect(await store.readStream({ streamId: "marketplace.offer-policy-bop_one" })).toHaveLength(1);

    expect((await previewPolicy(runtime, chosen(10))).preview?.terms.offers).toHaveLength(10);
  });
});
