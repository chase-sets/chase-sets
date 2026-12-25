import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as pricingModule } from "../../../index";
import { createPricingRecommendationRuntime, type PricingMarketplaceListingGateway } from "../api/runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const context = {
  tenantId: "ten_1" as never,
  audit: { performedByUserId: "usr_1" as never, forAccountId: "acc_seller" as never },
};
const recommendationId = "rec_active";
const streamId = `pricing.recommendation-${recommendationId}`;

describeDb("a queued price recommendation request", () => {
  let pools: Readonly<Record<"pricing", PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      ["pricing"],
      "pricing_recommendation_job",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.pricing.query(pricingModule.schemaSql);
    await pools.pricing.query(
      `INSERT INTO pricing_market_listing_inputs (
         listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id,
         price_amount, price_currency_code, quantity_cap, status, updated_at, last_stream_version
       ) VALUES ('lst_seller', 'acc_seller', 'inv_seller', 'cat_1', 'prod_1', 20.00, 'USD', 1, 'active', CURRENT_TIMESTAMP, 1)`,
    );
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  async function setup() {
    const eventStore = createPostgresEventStore({ pool: pools.pricing });
    const services = createPricingRecommendationRuntime({
      eventStore,
      checkpointStore: {} as never,
      db: pools.pricing,
    });
    const calls: Parameters<PricingMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0][] = [];
    const answers: Error[] = [];
    const listing = { price: "20.00", version: 1 };
    const gateway: PricingMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: async (body) => {
        calls.push(body);
        const failure = answers.shift();
        if (failure) throw failure;
        expect(body.updates[0]!.expectedVersion).toBe(listing.version);
        listing.price = body.updates[0]!.priceAmount;
        listing.version += 1;
        return { items: [{ listingId: "lst_seller", outcome: "applied", version: listing.version }] };
      },
      createListing: async () => ({}),
      readListing: async () => ({
        priceAmount: listing.price,
        priceCurrencyCode: "USD",
        quantityCap: 1,
        status: "active",
        version: listing.version,
      }),
    };
    let projected = 0;
    const project = async () => {
      for (const event of (await eventStore.readStream({ streamId })).slice(projected)) {
        await services.projectors[0]!.handlers[event.eventType]?.(toTransportEvent(event));
        projected += 1;
      }
    };
    return {
      calls,
      answers,
      listing,
      services,
      project,
      suggest: async (recommendedListAmount: number) => {
        await services.commandHandler({
          streamId,
          command: {
            type: "ProposeRecommendation",
            recommendationId,
            catalogItemId: "cat_1",
            sellerAccountId: "acc_seller",
            actionType: "active-listing-price-update",
            listingId: "lst_seller",
            inventoryItemId: "inv_seller",
            marketPriceAmount: recommendedListAmount + 0.01,
            marketCurrency: "USD",
            marketSignalType: "competition",
            currentPriceAmount: Number(listing.price),
            recommendedListAmount,
            reason: "Priced one cent below the lowest competing active listing.",
            quantityCap: 1,
            observedAt: new Date().toISOString(),
          },
          context,
        });
        await project();
      },
      /** The seller's request from a page that shows `priceAmount`; null is a request that names no price. */
      request: (priceAmount: string | null = "17.99") =>
        services.enqueueRecommendationJob(
          {
            action: "apply",
            accountId: "acc_seller",
            recommendationIds: [recommendationId],
            ...(priceAmount === null
              ? {}
              : {
                  approvedPrices: [
                    { recommendationId, priceAmount, priceCurrencyCode: "USD", currentPriceAmount: listing.price },
                  ],
                }),
          },
          context,
        ),
      run: () =>
        services.processNextRecommendationJob({
          claimOwnerId: "worker",
          claimTtlMs: 60_000,
          marketplaceListingGatewayForAccount: () => gateway,
        }),
    };
  }

  it("is one Marketplace attempt, and the next request is another", async () => {
    const f = await setup();
    await f.suggest(17.99);
    const first = await f.request();
    await expect(f.run()).resolves.toBe(1);
    await f.project();
    await expect(f.services.getRecommendationJob(first.jobId)).resolves.toMatchObject({
      status: "completed",
      result: { appliedCount: 1, failedCount: 0 },
      progress: { message: "1 recommendation applied." },
    });

    await f.suggest(14.99);
    await f.request("14.99");
    await f.run();
    expect(f.calls.map(({ updates }) => updates[0]!.priceAmount)).toEqual(["17.99", "14.99"]);
    expect(new Set(f.calls.map(({ updates }) => updates[0]!.idempotencyKey)).size).toBe(2);
  });

  it("keeps a price the seller set after the first of two queued requests", async () => {
    const f = await setup();
    await f.suggest(17.99);
    const requests = [await f.request(), await f.request()];
    await f.run();
    // The feed has not caught up, so the second request still finds the recommendation proposed.
    f.listing.price = "25.00";
    f.listing.version += 1;
    await f.run();
    expect(f.listing.price).toBe("25.00");
    expect(f.calls).toHaveLength(1);
    await expect(f.services.getRecommendationJob(requests[1]!.jobId)).resolves.toMatchObject({
      result: { appliedCount: 0, failedCount: 0, alreadyHandledCount: 1 },
      progress: { message: "Nothing to apply. 1 was already applied or dismissed." },
    });
  });

  it("keeps a price the seller set that is the same as the one before the first request", async () => {
    const f = await setup();
    await f.suggest(17.99);
    await f.request();
    const second = await f.request();
    await f.run();
    await f.project();
    f.listing.price = "20.00";
    f.listing.version += 1;
    await f.suggest(17.99);
    await f.run();
    expect(f.listing.price).toBe("20.00");
    expect(f.calls).toHaveLength(1);
    await expect(f.services.getRecommendationJob(second.jobId)).resolves.toMatchObject({
      result: { appliedCount: 0, failedCount: 0, alreadyHandledCount: 1 },
    });
  });

  it.each([
    ["another price", "17.99", "The suggested price has changed. Check it, then apply it again."],
    ["no price, as earlier releases queued it", null, "Check the suggested price, then apply it again."],
  ])("sends nothing when the request names %s", async (_case, priceAmount, lastError) => {
    const f = await setup();
    await f.suggest(17.99);
    const job = await f.request(priceAmount);
    await f.suggest(4.99);
    await f.run();
    await f.project();
    expect(f.calls).toEqual([]);
    await expect(f.services.getRecommendationJob(job.jobId)).resolves.toMatchObject({
      status: "completed",
      result: { appliedCount: 0, failedCount: 1 },
      progress: { message: "1 wasn't applied. The reason is next to it." },
    });
    await expect(f.services.getAccountRecommendation(recommendationId, "acc_seller")).resolves.toMatchObject({
      status: "failed",
      last_error: lastError,
    });
  });

  it("keeps its attempt when another worker takes the job over", async () => {
    const f = await setup();
    await f.suggest(17.99);
    const job = await f.request();
    f.answers.push(new Error("Lost lease pricing.recommendation-jobs."));
    await expect(f.run()).resolves.toBe(0);
    await pools.pricing.query(
      "UPDATE pricing_recommendation_jobs SET claimed_until = now() - interval '1 second', next_eligible_at = now() WHERE job_id = $1",
      [job.jobId],
    );
    await expect(f.run()).resolves.toBe(1);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]).toEqual(f.calls[0]);
  });

  it("counts what its first worker applied when another worker finishes the job", async () => {
    const f = await setup();
    await f.suggest(17.99);
    const job = await f.request();
    await f.run();
    await f.project();
    // As if the first worker had stopped after recording the price and before completing the job.
    await pools.pricing.query(
      `UPDATE pricing_recommendation_jobs
       SET status = 'running', result = NULL, completed_at = NULL,
           claimed_until = now() - interval '1 second', next_eligible_at = now()
       WHERE job_id = $1`,
      [job.jobId],
    );
    await expect(f.run()).resolves.toBe(1);
    expect(f.calls).toHaveLength(1);
    await expect(f.services.getRecommendationJob(job.jobId)).resolves.toMatchObject({
      status: "completed",
      result: { appliedCount: 1, failedCount: 0 },
      progress: { message: "1 recommendation applied." },
    });
  });

  it("completes and says so when a price could not be confirmed", async () => {
    const f = await setup();
    await f.suggest(17.99);
    const job = await f.request();
    f.answers.push(new Error("Connection reset."));
    await f.run();
    await f.project();
    await expect(f.services.getRecommendationJob(job.jobId)).resolves.toMatchObject({
      status: "completed",
      result: { appliedCount: 0, failedCount: 0, unconfirmedRecommendationIds: [recommendationId] },
      progress: { message: "1 couldn't be confirmed. Check its price, then try again." },
    });
    await expect(f.services.getAccountRecommendation(recommendationId, "acc_seller")).resolves.toMatchObject({
      status: "proposed",
      last_error: null,
    });
  });
});
