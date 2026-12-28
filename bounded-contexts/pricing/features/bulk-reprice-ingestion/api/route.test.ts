import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PricingApiEnv } from "../../../api";
import { BULK_REPRICE_INGESTION_LAUNCH_POLICY_VALUE } from "../domain/policy";
import { createBulkRepriceIngestionRoutes } from "./route";
import type { BulkRepriceIngestionServices, BulkRepriceJob } from "./runtime";

function actor(): NonNullable<PricingApiEnv["Variables"]["actor"]> {
  return {
    sessionId: "ses_1",
    tenantId: "ten_1",
    userId: "usr_1",
    accountId: "acc_1",
    membershipId: "mbr_1",
    roleKey: "owner",
    permissions: ["listings.manage"],
  };
}

function eventContext(): EventStoreContext {
  return {
    tenantId: "ten_1" as never,
    audit: {
      performedByUserId: "usr_1" as never,
      forAccountId: "acc_1" as never,
    },
  };
}

function queuedJob(): BulkRepriceJob {
  const now = "2026-07-16T00:00:00.000Z";
  return {
    jobId: "job_1",
    jobKind: "bulk-reprice",
    status: "queued",
    payload: { accountId: "acc_1", inputId: "bri_1", rowCount: 1 },
    progress: { phase: "queued", completed: 0, total: 1, message: "Bulk reprice job queued." },
    result: null,
    errorMessage: null,
    eventContext: eventContext(),
    claimOwnerId: null,
    claimedUntil: null,
    attemptCount: 0,
    nextEligibleAt: now,
    createdAt: now,
    startedAt: null,
    completedAt: null,
    updatedAt: now,
  };
}

function services(
  policy: Partial<typeof BULK_REPRICE_INGESTION_LAUNCH_POLICY_VALUE> = {},
): BulkRepriceIngestionServices {
  let rateLimitCount = 0;
  return {
    resolvePolicy: vi.fn(async () => ({ ...BULK_REPRICE_INGESTION_LAUNCH_POLICY_VALUE, ...policy })),
    checkCreateJobRateLimit: vi.fn(async () => {
      rateLimitCount += 1;
      const limit = policy.createJobRateLimitMax ?? BULK_REPRICE_INGESTION_LAUNCH_POLICY_VALUE.createJobRateLimitMax;
      return {
        limited: rateLimitCount > limit,
        count: rateLimitCount,
        limit,
        retryAfterSeconds: 60,
      };
    }),
    enqueueJob: vi.fn(async () => queuedJob()),
    getJob: vi.fn(async () => null),
    listJobEvents: vi.fn(async () => []),
    waitForJobEvents: vi.fn(async () => undefined),
    cancelJob: vi.fn(async () => queuedJob()),
    listJobRows: vi.fn(async () => []),
    getResultsCsv: vi.fn(async () => ""),
    pruneJobRetention: vi.fn(async () => 0),
    processNextBulkRepriceJob: vi.fn(async () => 0),
  };
}

function buildApp(featureServices: BulkRepriceIngestionServices, signedIn = true) {
  const app = new Hono<PricingApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", signedIn ? actor() : null);
    c.set("context", eventContext());
    await next();
  });
  app.route("/account/bulk-reprice", createBulkRepriceIngestionRoutes(featureServices));
  return app;
}

function createJobRequest() {
  return new Request("http://pricing.test/account/bulk-reprice", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rows: [{ listingId: "lst_1", newPriceAmount: "12.00" }] }),
  });
}

describe("bulk reprice ingestion API route", () => {
  it("hides the whole feature mount when its launch policy is disabled", async () => {
    const featureServices = services({ enabled: false });
    const response = await buildApp(featureServices).request("/account/bulk-reprice/template.csv");

    expect(response.status).toBe(404);
    expect(featureServices.enqueueJob).not.toHaveBeenCalled();
  });

  it("answers whether bulk reprice is on only while it is, and only to a signed-in actor", async () => {
    const on = await buildApp(services({ enabled: true })).request("/account/bulk-reprice");
    expect(on.status).toBe(200);
    await expect(on.json()).resolves.toEqual({ enabled: true });

    expect((await buildApp(services({ enabled: false })).request("/account/bulk-reprice")).status).toBe(404);
    const unauthenticated = await buildApp(services({ enabled: true }), false).request("/account/bulk-reprice");
    expect(unauthenticated.status).toBe(401);
    await expect(unauthenticated.json()).resolves.toEqual({
      error: { code: "authentication_required", message: "Authentication required." },
    });
  });

  it("answers an ended job's events with the counts a read of the job gives", async () => {
    const result = { applied: 1, unchanged: 0, failed: 0, unconfirmed: 1, total: 2 };
    const ended: BulkRepriceJob = { ...queuedJob(), status: "failed", result };
    const { payload: _payload, ...recorded } = { ...ended, result: null };
    const featureServices = {
      ...services({ enabled: true }),
      getJob: vi.fn(async () => ended),
      listJobEvents: vi.fn(async () => [
        { sequence: 1, eventName: "status" as const, job: recorded, snapshot: recorded, createdAt: ended.createdAt },
      ]),
    };
    const app = buildApp(featureServices);
    const read = await app.request("/account/bulk-reprice/jobs/job_1");
    await expect(read.json()).resolves.toMatchObject({ status: "failed", result });
    const events = await (await app.request("/account/bulk-reprice/jobs/job_1/events")).text();
    expect(events).toContain(JSON.stringify(result));
    expect(events).not.toContain('"result":null');
  });

  it("enforces the effective m110 create-job rate-limit policy", async () => {
    const featureServices = services({ enabled: true, createJobRateLimitMax: 1, createJobRateLimitWindowMs: 60_000 });
    const app = buildApp(featureServices);

    const first = await app.fetch(createJobRequest());
    const second = await app.fetch(createJobRequest());

    expect(first.status).toBe(202);
    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBe("60");
    await expect(second.json()).resolves.toEqual({
      error: { code: "rate_limited", message: "Too many bulk reprice uploads. Try again shortly." },
    });
    expect(featureServices.enqueueJob).toHaveBeenCalledTimes(1);
    expect(featureServices.checkCreateJobRateLimit).toHaveBeenCalledTimes(2);
  });
});
