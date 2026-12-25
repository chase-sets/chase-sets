import { beforeEach, describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import { createPostgresDurableJobWorkUnitStore } from "@chase-sets/platform-runtime/durable-job-work-units";
import {
  createPricingRecommendationRuntime,
  dismissedRecommendationsMessage,
  toPricingRecommendationJobStatus,
  type PricingMarketplaceListingGateway,
  type PricingRecommendationJob,
  type PricingRecommendationJobPayload,
} from "./runtime";

vi.mock("@chase-sets/platform-runtime/durable-job-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/platform-runtime/durable-job-store")>()),
  createPostgresDurableJobStore: vi.fn(),
}));
vi.mock("@chase-sets/platform-runtime/durable-job-work-units", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/platform-runtime/durable-job-work-units")>()),
  createPostgresDurableJobWorkUnitStore: vi.fn(),
}));

const context: EventStoreContext = {
  tenantId: "tnt_1" as never,
  audit: { performedByUserId: "usr_1" as never, forAccountId: "acc_1" as never },
};
const notShown = "Check the suggested price, then apply it again.";
const approvedPrices = [
  { recommendationId: "rec_1", priceAmount: "17.99", priceCurrencyCode: "USD", currentPriceAmount: "20.00" },
];

/** One suggestion, 17.99 for a listing at 20.00, and a job store that hands out the jobs given to `run`. */
async function setup() {
  const claims: PricingRecommendationJob[] = [];
  const jobStore = {
    enqueue: vi.fn(async (input: unknown) => input),
    claimNext: vi.fn(async () => claims.shift() ?? null),
    updateProgress: vi.fn(async () => true),
    renewClaim: vi.fn(async () => true),
    complete: vi.fn(async (_input: unknown) => true),
    fail: vi.fn(async (_input: unknown) => true),
  };
  vi.mocked(createPostgresDurableJobStore).mockReturnValue(jobStore as never);
  const unitClaims: unknown[] = [];
  const workUnitStore = {
    enqueue: vi.fn(async () => 1),
    claimNext: vi.fn(async () => ({ claim: unitClaims.shift() ?? null })),
    recordTerminal: vi.fn(async (_input: unknown) => "recorded"),
  };
  vi.mocked(createPostgresDurableJobWorkUnitStore).mockReturnValue(workUnitStore as never);

  const { eventStore: memoryStore } = createInMemoryEventStore();
  /** Told each stream that is read. */
  const reading = vi.fn(async (_streamId: string) => {});
  const eventStore: typeof memoryStore = {
    ...memoryStore,
    readStream: async (input) => {
      await reading(input.streamId);
      return memoryStore.readStream(input);
    },
  };
  const feed = { status: "proposed", failure: null as Error | null };
  const services = createPricingRecommendationRuntime({
    eventStore,
    checkpointStore: {} as never,
    db: {
      query: async <T>() => {
        if (feed.failure) throw feed.failure;
        const row = {
          recommendation_id: "rec_1",
          action_type: "active-listing-price-update",
          status: feed.status,
          listing_id: "lst_1",
          current_price_currency_code: "USD",
          updated_at: new Date().toISOString(),
        };
        return { rows: [row] as T[] };
      },
    },
  });
  const streamId = "pricing.recommendation-rec_1";
  await services.commandHandler({
    streamId,
    command: {
      type: "ProposeRecommendation",
      recommendationId: "rec_1",
      catalogItemId: "cat_1",
      sellerAccountId: "acc_1",
      actionType: "active-listing-price-update",
      listingId: "lst_1",
      marketPriceAmount: 18,
      marketCurrency: "USD",
      marketSignalType: "competition",
      currentPriceAmount: 20,
      recommendedListAmount: 17.99,
      reason: "Priced one cent below the lowest competing active listing.",
      observedAt: "2026-12-01T00:00:00.000Z",
    },
    context,
  });

  const listing = { price: "20.00", version: 1 };
  const sent: Parameters<PricingMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0]["updates"][number][] = [];
  /** What the next price call throws after it was received. */
  const answers: Error[] = [];
  const gateway: PricingMarketplaceListingGateway = {
    applyBulkListingPriceUpdates: async ({ updates }) => {
      sent.push(...updates);
      const failure = answers.shift();
      if (failure) throw failure;
      listing.price = updates[0]!.priceAmount;
      listing.version += 1;
      return { items: [{ listingId: "lst_1", outcome: "applied", version: listing.version }] };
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
  const jobFailures: unknown[] = [];
  return {
    answers,
    feed,
    jobFailures,
    jobStore,
    listing,
    reading,
    sent,
    services,
    workUnitStore,
    lastEvent: async () => (await memoryStore.readStream({ streamId })).at(-1),
    /** One worker's run of a request to dismiss the recommendation. */
    runDismiss: () => {
      unitClaims.push({
        job: {
          jobId: "job_1",
          payload: { action: "dismiss", accountId: "acc_1", recommendationIds: ["rec_1"] },
          progress: { phase: "queued", completed: 0, total: 1, message: null },
          result: null,
          eventContext: context,
        },
        unit: { unitId: "rec_1", payload: { recommendationId: "rec_1" } },
        claimOwnerId: "worker",
        claimToken: "token",
      });
      return services.processNextRecommendationJob({
        claimOwnerId: "worker",
        claimTtlMs: 60_000,
        marketplaceListingGatewayForAccount: () => gateway,
        onJobFailed: (error, job) => jobFailures.push({ error, job }),
      });
    },
    /** One worker's run of the job. */
    run: (
      jobId: string,
      payload: Partial<PricingRecommendationJobPayload> = { approvedPrices },
      times: Partial<Pick<PricingRecommendationJob, "createdAt" | "startedAt">> = {},
    ) => {
      const now = new Date().toISOString();
      claims.push({
        jobId,
        jobKind: payload.action ?? "apply",
        payload: { action: "apply", accountId: "acc_1", recommendationIds: ["rec_1"], ...payload },
        progress: { phase: "queued", completed: 0, total: 1, message: null },
        eventContext: context,
        createdAt: now,
        startedAt: now,
        ...times,
      } as PricingRecommendationJob);
      return services.processNextRecommendationJob({
        claimOwnerId: "worker",
        claimTtlMs: 60_000,
        marketplaceListingGatewayForAccount: () => gateway,
        onJobFailed: (error, job) => jobFailures.push({ error, job }),
      });
    },
  };
}

describe("running a price recommendation job", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["refresh", "refresh"],
    ["apply", "apply-approved"],
    ["dismiss", "dismiss"],
  ] as const)("queues a request to %s as %s", async (action, jobKind) => {
    const f = await setup();
    const job = await f.services.enqueueRecommendationJob(
      { action, accountId: "acc_1", recommendationIds: ["rec_1"], approvedPrices },
      context,
    );
    expect(job).toMatchObject({ jobKind, payload: { action } });
    // Callers see what was asked for, whatever the queue calls it.
    expect(toPricingRecommendationJobStatus(job).jobKind).toBe(action);
  });

  it("takes requests to apply from this release and from the ones before it", async () => {
    const f = await setup();
    await f.run("job_1");
    expect(f.jobStore.claimNext).toHaveBeenCalledWith(
      expect.objectContaining({ jobKinds: ["refresh", "apply", "apply-approved"] }),
    );
  });

  it("gives the reason for a refusal with the result", async () => {
    const f = await setup();
    f.listing.price = "25.00";
    await f.run("job_1");
    const reason =
      "The listing's price has changed since this was recommended. Choose Refresh to update the suggestions, then choose again.";
    expect(f.jobStore.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        result: {
          appliedCount: 0,
          failedCount: 1,
          refusedRecommendations: [{ recommendationId: "rec_1", reason }],
        },
      }),
    );
    expect(await f.lastEvent()).toMatchObject({ payload: { errorMessage: reason } });
  });

  it("keeps its claim while it reads the recommendations", async () => {
    const f = await setup();
    let renewals = 0;
    f.reading.mockImplementationOnce(async () => {
      renewals = f.jobStore.renewClaim.mock.calls.length;
    });
    await f.run("job_1");
    expect(renewals).toBe(1);
  });

  it("applies at the prices the claimed job carries", async () => {
    const f = await setup();
    await expect(f.run("job_1")).resolves.toBe(1);
    expect(f.sent).toEqual([expect.objectContaining({ listingId: "lst_1", priceAmount: "17.99" })]);
    expect(f.jobStore.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: "job_1",
        result: { appliedCount: 1, failedCount: 0 },
        progress: expect.objectContaining({ message: "1 recommendation applied." }),
      }),
    );
  });

  it("sends nothing for a job queued by a release that did not record the prices", async () => {
    const f = await setup();
    await f.run("job_1", {});
    expect(f.sent).toEqual([]);
    expect(await f.lastEvent()).toMatchObject({
      eventType: "pricing.recommendation.failed",
      payload: { errorMessage: notShown },
    });
  });

  it("is one Marketplace attempt on every run, and the next job is another", async () => {
    const f = await setup();
    for (const jobId of ["job_1", "job_1", "job_2"]) {
      f.answers.push(new Error("Connection reset."));
      await f.run(jobId);
    }
    const [first, again, next] = f.sent.map(({ idempotencyKey }) => idempotencyKey);
    expect(first).toMatch(/^pricing_rec_/);
    expect(again).toBe(first);
    expect(next).not.toBe(first);
  });

  it("counts what its own earlier run applied", async () => {
    const f = await setup();
    const times = { createdAt: new Date().toISOString(), startedAt: new Date().toISOString() };
    await f.run("job_1", undefined, times);
    await f.run("job_1", undefined, times);
    expect(f.sent).toHaveLength(1);
    expect(f.jobStore.complete).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: { appliedCount: 1, failedCount: 0 } }),
    );
  });

  it("does not claim an earlier price as its own when it does not know when it first ran", async () => {
    const f = await setup();
    await f.run("job_1");
    await f.run("job_2", undefined, { startedAt: null });
    expect(f.sent).toHaveLength(1);
    expect(f.jobStore.complete).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: { appliedCount: 0, failedCount: 0, alreadyHandledCount: 1 } }),
    );
  });

  it("sends nothing when the price was applied after the seller asked", async () => {
    const f = await setup();
    const createdAt = new Date().toISOString();
    await f.run("job_1");
    await f.run("job_2", undefined, { createdAt, startedAt: new Date(Date.now() + 1_000).toISOString() });
    expect(f.sent).toHaveLength(1);
    expect(f.jobStore.complete).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: { appliedCount: 0, failedCount: 0, alreadyHandledCount: 1 } }),
    );
  });

  it.each([
    ["refresh", "We couldn't finish refreshing these. Try again."],
    ["apply", "We couldn't finish applying these. Check the list, then apply the rest again."],
  ] as const)("says in plain words that a %s stopped, and hands the error to the log", async (action, message) => {
    const f = await setup();
    const error = new Error('relation "pricing_recommendation_feed" does not exist');
    f.feed.failure = error;
    await expect(f.run("job_1", { action })).resolves.toBe(1);
    expect(f.jobStore.fail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        jobId: "job_1",
        errorMessage: message,
        progress: expect.objectContaining({ phase: "failed", message }),
      }),
    );
    expect(f.jobFailures).toEqual([{ error, job: { jobId: "job_1", action } }]);
  });

  it("says in plain words that one could not be dismissed, and hands the error to the log", async () => {
    const f = await setup();
    const error = new Error('relation "pricing_recommendation_feed" does not exist');
    f.feed.failure = error;
    await expect(f.runDismiss()).resolves.toBe(1);
    const message = "We couldn't dismiss this one. Try again.";
    expect(f.workUnitStore.recordTerminal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        state: "failed",
        errorMessage: message,
        unitResult: { recommendationId: "rec_1", status: "failed", message },
      }),
    );
    expect(f.jobFailures).toEqual([{ error, job: { jobId: "job_1", action: "dismiss" } }]);
  });

  it.each([
    [{ dismissedCount: 1 }, "1 recommendation dismissed."],
    [{ dismissedCount: 3 }, "3 recommendations dismissed."],
    [{ dismissedCount: 2, failedCount: 1 }, "2 recommendations dismissed. 1 couldn't be dismissed. Try again."],
    [{ dismissedCount: 0, failedCount: 2 }, "2 couldn't be dismissed. Try again."],
    [{ dismissedCount: 1, alreadyHandledCount: 1 }, "1 recommendation dismissed. 1 was already applied or dismissed."],
    [{ dismissedCount: 0, alreadyHandledCount: 2 }, "Nothing to dismiss. 2 were already applied or dismissed."],
  ])("says what became of a request to dismiss: %j", (result, message) => {
    expect(dismissedRecommendationsMessage(result)).toBe(message);
  });
});
