import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../index";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import type { CatalogItemServices } from "../../catalog-items/api/runtime";
import type { ReferenceDataServices } from "../../reference-data/api/runtime";
import { scopePromotionRoutes } from "../api/route-modules/scope-promotion-routes";
import { createSourceObservationRuntime } from "../api/runtime";
import type { CatalogScopePromotionResponse } from "../api/source-observation-runtime-contracts";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const jobs = "catalog_source_observation_bulk_review_jobs";

const operator = (performedByUserId: string): EventStoreContext => ({
  tenantId: "tnt_identity" as never,
  audit: { performedByUserId: performedByUserId as never, forAccountId: "acc_identity_system" as never },
});
const me = operator("usr_me");
const colleague = operator("usr_colleague");

describeDb("how far the promotion of a scope is", () => {
  let pool: PgTransactionalPool;
  let runtime: ReturnType<typeof createSourceObservationRuntime>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "scope_promotion_15015");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).catalog;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await pool.query(catalogModule.schemaSql);
    runtime = createSourceObservationRuntime(
      {
        db: pool,
        eventStore: createPostgresEventStore({ pool }),
        checkpointStore: createPostgresProjectionStore({ db: pool }),
      } as CatalogRuntimeDeps,
      {} as CatalogItemServices,
      {} as ReferenceDataServices,
    );
  });

  afterAll(async () => {
    await closeMultiContextTestPools({ catalog: pool });
  });

  /** Queues a job; `minute` puts it in the order the worker takes it in. */
  async function queue(
    minute: number,
    scopeRecordId: string,
    options: { kind?: "merge-candidate-promote" | "merge-candidate-defer"; context?: EventStoreContext } = {},
  ): Promise<string> {
    const { jobId } = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: options.kind ?? "merge-candidate-promote",
      scopeRecordId,
      context: options.context ?? me,
    });
    await pool.query(
      `UPDATE ${jobs} SET created_at = '2026-12-31T10:00:00Z'::timestamptz + make_interval(mins => $2::integer),
                          progress = progress || '{"total": 227}'::jsonb
        WHERE job_id = $1`,
      [jobId, minute],
    );
    return jobId;
  }

  async function become(jobId: string, status: string, progress: object, result: object | null = null) {
    await pool.query(
      `UPDATE ${jobs} SET status = $2, progress = progress || $3::jsonb, result = $4::jsonb WHERE job_id = $1`,
      [jobId, status, JSON.stringify(progress), result && JSON.stringify(result)],
    );
  }

  async function read(scopeRecordId: string, context = me, permissions = ["catalog.view"]) {
    const app = new Hono<CatalogAuthoringEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { permissions });
      c.set("context", context);
      await next();
    });
    app.route("/", scopePromotionRoutes(runtime));
    const response = await app.request(`/scopes/${scopeRecordId}/promotion`);
    return { status: response.status, body: (await response.json()) as CatalogScopePromotionResponse };
  }

  const promotion = async (scopeRecordId: string, context = me) => (await read(scopeRecordId, context)).body.promotion;

  it("has none before the first one, and is only for who may see the jobs", async () => {
    await queue(1, "ref_other");
    await queue(2, "ref_set", { kind: "merge-candidate-defer" });
    expect(await read("ref_set")).toEqual({ status: 200, body: { promotion: null } });
    expect((await read("ref_set", me, [])).status).toBe(403);
  });

  it("counts what the worker takes before a queued one, whoever started it", async () => {
    await queue(1, "ref_other", { context: colleague });
    await queue(2, "ref_other", { kind: "merge-candidate-defer" });
    const ended = await queue(3, "ref_ended");
    await become(ended, "completed", { completed: 227 });
    const mine = await queue(4, "ref_set");
    await queue(5, "ref_later");
    const waiting = { status: "queued", completed: 0, total: 227, failed: 0, ahead: 2 };
    expect(await promotion("ref_set")).toEqual({ ...waiting, ownJobId: mine });
    expect(await promotion("ref_set", colleague)).toEqual({ ...waiting, ownJobId: null });

    // A Source Observation review job is taken first even when it came later.
    await runtime.enqueueBulkReviewJob({ action: "reject", observationIds: ["obs_1"], reason: "Wrong", context: me });
    expect(await promotion("ref_set")).toMatchObject({ ahead: 3 });
  });

  it("says how far a running one is, before any that waits or ended", async () => {
    const old = await queue(1, "ref_set");
    await become(old, "failed", { completed: 3 });
    const running = await queue(2, "ref_set", { context: colleague });
    await become(running, "running", {
      completed: 120,
      counts: { promoted: 100, deferred: 0, skippedNotEligible: 18, failed: 2 },
    });
    await queue(3, "ref_set");
    expect(await promotion("ref_set")).toEqual({
      status: "running",
      completed: 120,
      total: 227,
      failed: 2,
      ahead: 0,
      ownJobId: null,
    });
  });

  it("says how the last one ended", async () => {
    const done = await queue(1, "ref_set");
    const result = { requested: 227, promoted: 220, deferred: 0, skippedNotEligible: 4, failed: 3, outcomes: [] };
    await become(done, "completed", { completed: 227 }, result);
    expect(await promotion("ref_set")).toEqual({
      status: "completed",
      completed: 227,
      total: 227,
      failed: 3,
      ahead: 0,
      ownJobId: done,
    });

    const cancelled = await queue(2, "ref_set");
    await become(cancelled, "running", { completed: 0 });
    await runtime.cancelCatalogMergeCandidateBulkJob({ jobId: cancelled, context: me });
    expect(await promotion("ref_set")).toMatchObject({ status: "cancelled", ownJobId: cancelled });

    const broken = await queue(3, "ref_set");
    await become(broken, "failed", { completed: 9 });
    expect(await promotion("ref_set")).toMatchObject({ status: "failed", completed: 9, ownJobId: broken });
  });

  it("reads a promotion stored under the kind of earlier releases", async () => {
    const legacy = await queue(1, "ref_set");
    await pool.query(
      `UPDATE ${jobs} SET job_kind = 'merge-candidate-promote', payload = payload - 'promotionApplicationVersion'
        WHERE job_id = $1`,
      [legacy],
    );
    expect(await promotion("ref_set")).toMatchObject({ status: "queued", ownJobId: legacy });
  });
});
