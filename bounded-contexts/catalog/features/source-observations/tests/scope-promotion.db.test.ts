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
    expect(await read("ref_set")).toEqual({ status: 200, body: { promotion: null, newerCards: 0 } });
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

  /** A card with one source record, which reads now as it was reviewed or `differs`. */
  async function card(
    id: string,
    options: { differs?: boolean; applied?: boolean; status?: string; scopeRecordId?: string } = {},
  ) {
    await pool.query(
      `INSERT INTO catalog_merge_candidates (
         candidate_id, scope_record_id, identity_fingerprint, status, identity_json, promotion_intent, applied_catalog_item_id
       ) VALUES ($1, $2, $1, $3, '{}', 'create-catalog-item', $4)`,
      [
        id,
        options.scopeRecordId ?? "ref_set",
        options.status ?? "promoted",
        options.applied === false ? null : `cat_${id}`,
      ],
    );
    await pool.query(
      `INSERT INTO catalog_merge_candidate_observations (
         candidate_id, observation_id, provider_key, external_key, source_record_hash,
         source_profile_key, source_profile_version, source_mapping_fingerprint, observed_at, added_at
       ) VALUES ($1, $1, 'tcgdex', $1, 'reviewed', 'pokemon', 'v1', 'synthetic', now(), now())`,
      [id],
    );
    await pool.query(
      `INSERT INTO catalog_source_observations (
         observation_id, provider_key, external_key, source_url, language_code, source_record_hash, observed_at,
         source_profile_key, source_profile_version, source_mapping_fingerprint, normalized, source_payload, updated_at
       ) VALUES ($1, 'tcgdex', $1, 'https://synthetic.invalid/observation', 'en', $2, now(), 'pokemon', 'v1',
                 'synthetic', '{}', '{}', now())`,
      [id, options.differs ? "changed" : "reviewed"],
    );
  }

  /**
   * An import that read the card's record at `minute`. One that found it changed stores `recorded` again while the
   * record was never promoted by itself, which is how a set's promotion leaves it, else `changed`.
   */
  async function imported(id: string, minute: number, found: "recorded" | "changed" | "refreshed" = "changed") {
    const stream = `catalog.source-observation-${id}`;
    const { rows } = await pool.query<{ version: string }>(
      `INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ($1, 1, now())
       ON CONFLICT (stream_id) DO UPDATE SET current_version = event_store_streams.current_version + 1
       RETURNING current_version AS version`,
      [stream],
    );
    await pool.query(
      `INSERT INTO event_store_events (
         event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category, event_type, payload,
         occurred_at, recorded_at, performed_by_user_id, for_account_id
       ) SELECT $1 || ':' || $2, $1, $2::bigint, 'tnt_identity', 'catalog', 'source-observation', $3, '{}', at, at, 'usr_me', 'acc_me'
           FROM (SELECT '2026-12-31T10:00:00Z'::timestamptz + make_interval(mins => $4::integer) AS at) AS moment`,
      [stream, rows[0]!.version, `catalog.source-observation.${found}`, minute],
    );
  }

  const newerCards = async () => (await read("ref_set")).body.newerCards;

  it("counts the promoted cards an import changed, until a promotion has finished", async () => {
    await card("before");
    await imported("before", 1, "recorded");
    const first = await queue(2, "ref_set");
    await become(first, "completed", { completed: 227 });
    await queue(9, "ref_other");
    expect(await newerCards()).toBe(0);

    await card("newer", { differs: true });
    // A record that reads as it was reviewed again can still differ from the Item.
    await card("changed_back");
    await card("same");
    await card("not_applied", { applied: false });
    await card("ready", { status: "ready", applied: false });
    await card("elsewhere", { scopeRecordId: "ref_other" });
    for (const id of ["newer", "not_applied", "ready", "elsewhere"]) await imported(id, 3);
    await imported("changed_back", 1, "recorded");
    await imported("changed_back", 3, "recorded");
    await imported("same", 3, "refreshed");
    expect(await newerCards()).toBe(2);

    // One that waits, runs, stopped early or only defers has not brought the Items up to date.
    const deferred = await queue(4, "ref_set", { kind: "merge-candidate-defer" });
    await become(deferred, "completed", { completed: 1 });
    const again = await queue(5, "ref_set");
    for (const status of ["queued", "running", "failed"]) {
      await become(again, status, { completed: 1 });
      expect(await newerCards(), status).toBe(2);
    }
    await become(again, "completed", { completed: 6 });
    expect(await newerCards()).toBe(0);

    // The next import finds nothing new.
    await imported("newer", 6, "refreshed");
    expect(await newerCards()).toBe(0);
  });

  it("keeps counting a card the finished promotion failed for, until one doesn't", async () => {
    for (const id of ["fails", "skipped", "promoted"]) {
      await card(id);
      await imported(id, 1);
    }
    const finish = async (minute: number, outcomes: Record<string, string>) => {
      const jobId = await queue(minute, "ref_set");
      for (const [id, status] of Object.entries(outcomes))
        await pool.query(
          `INSERT INTO catalog_source_observation_bulk_review_work_units (job_id, unit_id, payload, state, result, created_at, updated_at)
           VALUES ($1, $2, '{}', $4, $3::jsonb, now(), now())
           ON CONFLICT (job_id, unit_id) DO UPDATE SET state = excluded.state, result = excluded.result`,
          [jobId, id, JSON.stringify({ candidateId: id, status }), status === "failed" ? "failed" : "completed"],
        );
      await become(jobId, "completed", { completed: 3 });
    };
    await finish(2, { fails: "failed", skipped: "skipped-not-eligible", promoted: "promoted" });
    expect(await newerCards()).toBe(1);
    await finish(3, { fails: "promoted", skipped: "skipped-not-eligible", promoted: "skipped-not-eligible" });
    expect(await newerCards()).toBe(0);
  });

  it("counts every promoted card that differs when no finished promotion is kept", async () => {
    await card("differs", { differs: true });
    await card("same");
    expect((await read("ref_set")).body).toEqual({ promotion: null, newerCards: 1 });

    // A promotion of before the cutover only approved cards.
    const legacy = await queue(5, "ref_set");
    await pool.query(`UPDATE ${jobs} SET job_kind = 'merge-candidate-promote' WHERE job_id = $1`, [legacy]);
    await become(legacy, "completed", { completed: 2 });
    expect(await newerCards()).toBe(1);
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
