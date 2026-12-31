import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase, drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPostgresDurableJobWorkUnitStore } from "@chase-sets/platform-runtime/durable-job-work-units";
import { module as catalogModule } from "../../../index";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import {
  createCatalogAuthoringBulkJobServices,
  toCatalogAuthoringBulkJob,
} from "../../../support/authoring-support/bulk-authoring-jobs";
import { localizedTextMapFromEnglish } from "../../../support/runtime-support/common";
import { catalogItemRoutes } from "../api/route";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const context = {
  tenantId: "tnt_remove_db" as never,
  audit: { performedByUserId: "usr_original" as never, forAccountId: "acc_remove_db" as never },
};
const kind = "catalog.authoring.items.remove-drafts" as const;

describeDb("Catalog bulk draft removal jobs (db)", () => {
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  let eventStore: ReturnType<typeof createPostgresEventStore>;
  let jobs: ReturnType<typeof createCatalogAuthoringBulkJobServices>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "catalog_bulk_remove_drafts_jobs");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).catalog;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await bootstrapContextDatabase(catalogModule, pool);
    services = createCatalogServices(pool);
    eventStore = createPostgresEventStore({ pool });
    jobs = createCatalogAuthoringBulkJobServices(pool);
  });
  afterAll(async () => closeMultiContextTestPools({ catalog: pool }));

  async function create(id: string, language = "en", title = id) {
    await services.items.commandHandler({
      streamId: `catalog.item-${id}`,
      context,
      command: {
        type: "CreateCatalogItem",
        itemId: id as never,
        languageCode: language,
        title: localizedTextMapFromEnglish(title),
        subtitle: null,
        description: localizedTextMapFromEnglish(""),
      },
    });
  }
  async function project() {
    await drainLocalProjectionHandlerSets("catalog", pool, services.items.projectors);
  }
  async function publish(id: string) {
    const history = await readCompleteStream(eventStore, { streamId: `catalog.item-${id}` });
    await eventStore.appendToStream({
      streamId: `catalog.item-${id}`,
      expectedVersion: history.length,
      context,
      events: [{ eventType: "catalog.catalog-item.published", payload: { blueprintId: "bpr_synthetic" } }],
    });
  }
  const enqueue = (itemIds: string[]) => jobs.enqueue({ kind, action: "remove-drafts", itemIds, context });
  const process = (claimOwnerId: string) => jobs.processNext({ claimOwnerId, services, workflowMaxActiveClaims: 1 });
  async function removalEvents(id: string) {
    return (await readCompleteStream(eventStore, { streamId: `catalog.item-${id}` })).filter(
      (event) => event.eventType === "catalog.catalog-item.draft-removed",
    );
  }
  function unitStore() {
    return createPostgresDurableJobWorkUnitStore(
      pool,
      {
        jobsTable: "catalog_authoring_bulk_jobs",
        eventsTable: "catalog_authoring_bulk_job_events",
        workUnitsTable: "catalog_authoring_bulk_work_units",
      },
      { workflowName: "catalog.authoring-bulk", eventSnapshot: toCatalogAuthoringBulkJob },
    );
  }

  it("D1: real filter preview spans page one, excludes a nonmatch and blocks active items", async () => {
    for (let index = 0; index < 51; index += 1)
      await create(`cat_d${index}`, "en", `Draft ${String(index).padStart(2, "0")}`);
    await create("cat_active", "en", "Active row");
    await publish("cat_active");
    await create("cat_excluded", "ja", "Excluded row");
    await project();
    const preview = await services.items.previewBulkRemoveDrafts({
      mode: "filter",
      query: { language: "en", limit: 50, offset: 100 },
    });
    expect(preview).toMatchObject({ total: 52, ready_count: 51, blocked_count: 1 });
    expect(preview.item_ids).not.toContain("cat_excluded");
    expect(preview.item_ids.indexOf("cat_d50")).toBeGreaterThanOrEqual(50);
    expect(preview.candidates).toContainEqual(
      expect.objectContaining({ catalog_item_id: "cat_d50", outcome: "ready" }),
    );
    expect(preview.candidates).toContainEqual(
      expect.objectContaining({
        catalog_item_id: "cat_active",
        outcome: "blocked",
        reason: "Only draft items can be removed.",
      }),
    );
  });

  it("D2: persists partial progress, expired-owner handoff, aggregate refusal and original attribution", async () => {
    for (const id of ["cat_1", "cat_2", "cat_3", "cat_4"]) await create(id);
    await publish("cat_4");
    await project();
    const preview = await services.items.previewBulkRemoveDrafts({
      mode: "ids",
      ids: ["cat_1", "cat_2", "cat_3", "cat_4"],
    });
    expect(preview).toMatchObject({ ready_count: 3, blocked_count: 1 });
    await publish("cat_2");
    const stale = await pool.query<{ status: string }>(
      "SELECT status FROM catalog_admin_catalog_item_list_pages WHERE catalog_item_id = 'cat_2'",
    );
    expect(stale.rows[0]!.status).toBe("draft");
    const job = await enqueue([...preview.item_ids]);
    expect(await process("owner_a")).toBe(true);
    const partial = await jobs.get(job.jobId, context);
    expect(partial).toMatchObject({
      status: "running",
      progress: { completed: 1, total: 4 },
      result: null,
    });
    const abandoned = await unitStore().claimNext({
      claimOwnerId: "owner_b",
      claimTtlMs: 20,
      workflowMaxActiveClaims: 1,
      jobMaxActiveClaims: 1,
      jobKinds: [kind],
    });
    expect(abandoned.claim?.unit.unitId).toBe("cat_2");
    await new Promise((resolve) => setTimeout(resolve, 60));
    const replacement = createCatalogAuthoringBulkJobServices(pool);
    for (let index = 0; index < 3; index += 1)
      expect(await replacement.processNext({ claimOwnerId: "owner_c", services, workflowMaxActiveClaims: 1 })).toBe(
        true,
      );
    const completed = await replacement.get(job.jobId, context);
    expect(completed).toMatchObject({
      status: "completed",
      progress: { completed: 4, total: 4 },
      result: { total: 4, succeeded_count: 2, skipped_count: 1, failed_count: 1 },
    });
    expect(completed?.result).toMatchObject({
      candidates: expect.arrayContaining([
        expect.objectContaining({
          catalog_item_id: "cat_2",
          outcome: "failed",
          reason: "Only draft items can be removed.",
        }),
      ]),
    });
    for (const id of ["cat_1", "cat_3"]) {
      const events = await removalEvents(id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        tenantId: context.tenantId,
        performedByUserId: context.audit.performedByUserId,
        forAccountId: context.audit.forAccountId,
      });
    }
    expect(await removalEvents("cat_2")).toHaveLength(0);
    expect(await removalEvents("cat_4")).toHaveLength(0);
    const summary = await replacement.getWorkUnitSummary({ jobId: job.jobId });
    expect(summary).toMatchObject({ total: 4, completed: 2, skipped: 1, failed: 1, running: 0, queued: 0 });
    const attempts = await pool.query<{ attempt_count: number }>(
      "SELECT attempt_count FROM catalog_authoring_bulk_work_units WHERE job_id = $1 AND unit_id = 'cat_2'",
      [job.jobId],
    );
    expect(Number(attempts.rows[0]!.attempt_count)).toBe(2);
  });

  it("D3: terminal and day-after polling retain an identical scoped result", async () => {
    await create("cat_1");
    await project();
    const job = await enqueue(["cat_1"]);
    expect(await process("owner_a")).toBe(true);
    const first = await jobs.get(job.jobId, context);
    expect(first?.status).toBe("completed");
    expect(await process("owner_b")).toBe(false);
    expect(await jobs.get(job.jobId, context)).toEqual(first);
    await pool.query(
      "UPDATE catalog_authoring_bulk_jobs SET completed_at = now() - interval '1 day' WHERE job_id = $1",
      [job.jobId],
    );
    expect(await jobs.pruneRetention()).toBe(0);
    expect((await jobs.get(job.jobId, context))?.result).toEqual(first?.result);
    const foreign = { ...context, tenantId: "tnt_foreign" as never };
    expect(await jobs.get(job.jobId, foreign)).toBeNull();
    expect(await jobs.listEvents(job.jobId, 0, foreign)).toEqual([]);
  });

  it("D4: exhausted real unit budget never falls back to whole-job removal", async () => {
    await create("cat_1");
    await create("cat_2");
    await project();
    const first = await enqueue(["cat_1"]);
    const second = await enqueue(["cat_2"]);
    const held = await unitStore().claimNext({
      claimOwnerId: "owner_a",
      claimTtlMs: 60000,
      workflowMaxActiveClaims: 1,
      jobMaxActiveClaims: 1,
      jobKinds: [kind],
    });
    expect(held.claim?.job.jobId).toBe(first.jobId);
    expect(await process("owner_b")).toBe(false);
    expect((await jobs.get(second.jobId, context))?.status).toBe("queued");
    expect(await removalEvents("cat_2")).toHaveLength(0);
  });

  it("D5: already removed items and repeated confirms emit no second event or terminal", async () => {
    await create("cat_1");
    await project();
    const job = await enqueue(["cat_1", "cat_1"]);
    await services.items.commandHandler({
      streamId: "catalog.item-cat_1",
      command: { type: "RemoveDraftCatalogItem" },
      context,
    });
    expect(await process("owner_a")).toBe(true);
    expect(await process("owner_b")).toBe(false);
    expect(await removalEvents("cat_1")).toHaveLength(1);
    expect(await jobs.getWorkUnitSummary({ jobId: job.jobId })).toMatchObject({
      total: 1,
      failed: 1,
      completed: 0,
      skipped: 0,
    });
    const repeat = await enqueue(["cat_1"]);
    expect(await process("owner_c")).toBe(true);
    expect(await removalEvents("cat_1")).toHaveLength(1);
    expect(await jobs.getWorkUnitSummary({ jobId: repeat.jobId })).toMatchObject({ total: 1, failed: 1 });
  });

  it("D6: keeps no job when its units cannot be written", async () => {
    await pool.query(
      "ALTER TABLE catalog_authoring_bulk_work_units ADD CONSTRAINT synthetic_refusal CHECK (unit_id <> 'cat_refused')",
    );
    await expect(enqueue(["cat_1", "cat_refused"])).rejects.toThrow("synthetic_refusal");
    for (const table of ["catalog_authoring_bulk_jobs", "catalog_authoring_bulk_job_events"]) {
      expect((await pool.query(`SELECT job_id FROM ${table}`)).rows).toEqual([]);
    }
  });

  it("D7: ends a job whose units all ended, and one whose units were never written once it is old", async () => {
    await create("cat_1");
    await project();
    const done = await enqueue(["cat_1"]);
    expect(await process("owner_a")).toBe(true);
    const completed = await jobs.get(done.jobId, context);
    await pool.query(
      "UPDATE catalog_authoring_bulk_jobs SET status = 'running', result = NULL, completed_at = NULL WHERE job_id = $1",
      [done.jobId],
    );
    expect(await process("owner_b")).toBe(true);
    expect(await jobs.get(done.jobId, context)).toMatchObject({
      status: "completed",
      progress: completed?.progress,
      result: completed?.result,
    });

    const lost = await enqueue(["cat_2", "cat_3"]);
    await pool.query("DELETE FROM catalog_authoring_bulk_work_units WHERE job_id = $1", [lost.jobId]);
    expect(await process("owner_b")).toBe(false);
    expect((await jobs.get(lost.jobId, context))?.status).toBe("queued");
    await pool.query(
      "UPDATE catalog_authoring_bulk_jobs SET created_at = created_at - interval '5 minutes' WHERE job_id = $1",
      [lost.jobId],
    );
    expect(await process("owner_b")).toBe(true);
    expect(await jobs.get(lost.jobId, context)).toMatchObject({
      status: "failed",
      progress: { phase: "failed", completed: 0, total: 2 },
      errorMessage: "Catalog authoring bulk job is missing enumerated work units.",
    });
    expect(await process("owner_b")).toBe(false);
  });

  it("D14: fails the one item whose claims kept running out, and removes the others", async () => {
    for (const id of ["cat_1", "cat_2", "cat_3"]) await create(id);
    await project();
    const job = await enqueue(["cat_1", "cat_2", "cat_3"]);
    // Ten workers in a row died with cat_1 and nine with cat_2. Those that had cat_3 gave it back each time.
    await pool.query(
      "UPDATE catalog_authoring_bulk_jobs SET status = 'running', started_at = created_at WHERE job_id = $1",
      [job.jobId],
    );
    await pool.query(
      `UPDATE catalog_authoring_bulk_work_units
       SET attempt_count = 10,
           state = CASE unit_id WHEN 'cat_3' THEN 'queued' ELSE 'running' END,
           claim_owner_id = CASE unit_id WHEN 'cat_3' THEN NULL ELSE 'lost-worker' END,
           claim_token = CASE unit_id WHEN 'cat_1' THEN 'durable-job-claim_lost~9' WHEN 'cat_2' THEN 'durable-job-claim_lost~8' END,
           claimed_until = CASE unit_id WHEN 'cat_3' THEN NULL ELSE now() - interval '1 hour' END
       WHERE job_id = $1`,
      [job.jobId],
    );

    for (let unit = 0; unit < 3; unit += 1) expect(await process("owner_a")).toBe(true);

    const failed = "Catalog authoring bulk work unit failed.";
    const units = await pool.query(
      `SELECT unit_id, state, error_message, attempt_count FROM catalog_authoring_bulk_work_units
       WHERE job_id = $1 ORDER BY unit_id`,
      [job.jobId],
    );
    expect(units.rows).toEqual([
      { unit_id: "cat_1", state: "failed", error_message: failed, attempt_count: 11 },
      { unit_id: "cat_2", state: "completed", error_message: null, attempt_count: 11 },
      { unit_id: "cat_3", state: "completed", error_message: null, attempt_count: 11 },
    ]);
    expect(await removalEvents("cat_1")).toHaveLength(0);
    expect(await removalEvents("cat_2")).toHaveLength(1);
    expect(await removalEvents("cat_3")).toHaveLength(1);
    expect(await jobs.get(job.jobId, context)).toMatchObject({
      status: "completed",
      progress: { completed: 3, total: 3 },
      result: { total: 3, succeeded_count: 2 },
    });
  });

  it("D8: a change by filter keeps to what matched when it was asked for, also after a restart", async () => {
    const tag = (id: string) =>
      services.items.commandHandler({
        streamId: `catalog.item-${id}`,
        context,
        command: { type: "SetCatalogItemTags", tags: ["old"] },
      });
    const tagged = async () => (await services.items.listCatalogItems({ tag: "old" })).items.map((item) => item.title);
    const app = new Hono<CatalogAuthoringEnv>();
    app.use("*", async (c, next) => {
      c.set("context", context);
      await next();
    });
    app.route("/items", catalogItemRoutes(services.items, jobs));
    const ask = async (phase: string) => {
      const response = await app.request(`/items/bulk-edit/${phase}`, {
        method: "POST",
        body: JSON.stringify({
          operation: { action: "clearTags" },
          selection: { mode: "filter", query: { tag: "old" } },
        }),
      });
      expect(response.ok).toBe(true);
      return (await response.json()) as Record<string, unknown>;
    };

    for (const id of ["cat_1", "cat_2", "cat_3"]) {
      await create(id);
      await tag(id);
    }
    await project();
    expect(await ask("preview")).toMatchObject({ total: 3 });
    await create("cat_4");
    await tag("cat_4");
    await project();
    const job = await ask("confirm");
    expect(job).toMatchObject({ status: "queued", progress: { completed: 0, total: 4 } });
    const jobId = String(job.jobId);

    let checks = 0;
    const stopped = await jobs.processNext({
      claimOwnerId: "owner_a",
      claimTtlMs: 1_000,
      services,
      throwIfLeaseLost: () => {
        checks += 1;
        if (checks > 6) throw new Error("Lost lease synthetic restart");
      },
    });
    expect(stopped).toBe(false);
    await project();
    const left = await tagged();
    expect(left.length).toBeGreaterThan(0);
    expect(left.length).toBeLessThan(4);

    await create("cat_5");
    await tag("cat_5");
    await project();
    await pool.query(
      "UPDATE catalog_authoring_bulk_jobs SET claimed_until = now(), next_eligible_at = now() WHERE job_id = $1",
      [jobId],
    );
    expect(await process("owner_b")).toBe(true);
    await project();

    expect(await jobs.get(jobId, context)).toMatchObject({
      status: "completed",
      progress: { phase: "completed", completed: 4, total: 4 },
      result: { total: 4, succeeded_count: left.length, skipped_count: 4 - left.length, failed_count: 0 },
    });
    expect(await tagged()).toEqual(["cat_5"]);
  });

  describe("a job's progress", () => {
    const ids = (count: number) => Array.from({ length: count }, (_, index) => `cat_${String(index).padStart(3, "0")}`);
    const removed = (id: string) => ({
      item_ids: [id],
      total: 1,
      succeeded_count: 1,
      skipped_count: 0,
      failed_count: 0,
      candidates: [{ catalog_item_id: id, title: id, status: "removed", outcome: "succeeded", reason: null }],
    });
    /** The Catalog services, with what a unit does to its item replaced. */
    const removing = (remove: (id: string) => Promise<ReturnType<typeof removed>> = async (id) => removed(id)) =>
      ({ items: { removeDraftsBulk: ([id]: string[]) => remove(id!) } }) as unknown as CatalogServices;
    const run = (claimOwnerId: string, doing = removing(), claimTtlMs = 60_000) =>
      jobs.processNext({
        claimOwnerId,
        claimTtlMs,
        services: doing,
        workflowMaxActiveClaims: 2,
        jobMaxActiveClaims: 2,
      });
    const stored = async (jobId: string) =>
      (
        await pool.query<{ progress: { completed: number; total: number }; result: unknown }>(
          "SELECT progress, result FROM catalog_authoring_bulk_jobs WHERE job_id = $1",
          [jobId],
        )
      ).rows[0]!;
    const snapshotsOf = async (jobId: string) =>
      (
        await pool.query<{ snapshot: NonNullable<Awaited<ReturnType<typeof jobs.get>>> }>(
          "SELECT snapshot FROM catalog_authoring_bulk_job_events WHERE job_id = $1 ORDER BY sequence",
          [jobId],
        )
      ).rows.map(({ snapshot }) => snapshot);
    const candidateIds = (result: unknown) =>
      (result as { candidates: { catalog_item_id: string }[] }).candidates.map(
        (candidate) => candidate.catalog_item_id,
      );
    const waitForLocks = (count: number) =>
      vi.waitFor(
        async () => {
          const waiting = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          expect(waiting.rows).toHaveLength(count);
        },
        { timeout: 10_000, interval: 50 },
      );

    it("D9: stores as much for the last unit as for the first, and the complete result once", async () => {
      const job = await enqueue(ids(60));
      while (await run("owner_a"));

      const completed = await jobs.get(job.jobId, context);
      expect(completed).toMatchObject({
        status: "completed",
        progress: { phase: "completed", completed: 60, total: 60 },
        result: { item_ids: ids(60), total: 60, succeeded_count: 60, skipped_count: 0, failed_count: 0 },
      });
      expect(candidateIds(completed?.result)).toEqual(ids(60));

      const snapshots = await snapshotsOf(job.jobId);
      expect(snapshots.at(-1)).toEqual(completed);
      const before = snapshots.slice(0, -1);
      expect(before.every((snapshot) => snapshot.status !== "completed" && snapshot.result === null)).toBe(true);
      expect(new Set(before.map((snapshot) => snapshot.progress.completed))).toEqual(new Set(range(60)));
      const sizes = before.slice(2).map((snapshot) => JSON.stringify(snapshot).length);
      // One digit more in `completed`.
      expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    });

    it("D10: counts a unit once, by the worker that ends it", async () => {
      const job = await enqueue(ids(3));
      let finishLate = () => {};
      const late = new Promise<void>((resolve) => (finishLate = resolve));
      const slow = run(
        "owner_slow",
        removing(async (id) => {
          await late;
          return removed(id);
        }),
        20,
      );
      await vi.waitFor(async () => {
        const expired = await jobs.getWorkUnitSummary({ jobId: job.jobId });
        expect(expired.expiredClaims).toBe(1);
      });

      expect(await run("owner_b")).toBe(true);
      expect((await stored(job.jobId)).progress).toMatchObject({ completed: 1, total: 3 });
      finishLate();
      expect(await slow).toBe(false);
      expect((await stored(job.jobId)).progress).toMatchObject({ completed: 1, total: 3 });

      // A unit given back has not ended.
      const handedBack = removing(async () => Promise.reject(new Error("Lost lease synthetic handoff")));
      expect(await run("owner_c", handedBack)).toBe(false);
      expect((await stored(job.jobId)).progress).toMatchObject({ completed: 1, total: 3 });

      while (await run("owner_d"));
      const completed = await jobs.get(job.jobId, context);
      expect(completed).toMatchObject({
        status: "completed",
        progress: { completed: 3, total: 3 },
        result: { total: 3 },
      });
      expect(candidateIds(completed?.result)).toEqual(ids(3));
    });

    it("D11: two units that end at the same moment leave one complete result", async () => {
      const job = await enqueue(ids(3));
      expect(await run("owner_a")).toBe(true);
      const holder = await pool.connect();
      let ending: Promise<boolean[]> | undefined;
      try {
        let release = () => {};
        const together = new Promise<void>((resolve) => (release = resolve));
        let started = 0;
        const last = removing(async (id) => {
          started += 1;
          await together;
          return removed(id);
        });
        ending = Promise.all([run("owner_b", last), run("owner_c", last)]);
        await vi.waitFor(() => expect(started).toBe(2));
        // Both have ended their unit before either may write to the job.
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM catalog_authoring_bulk_jobs WHERE job_id = $1 FOR UPDATE", [job.jobId]);
        release();
        await waitForLocks(2);
      } finally {
        await holder.query("COMMIT");
        holder.release();
      }
      expect(await ending).toEqual([true, true]);

      const completed = await jobs.get(job.jobId, context);
      expect(completed).toMatchObject({
        status: "completed",
        progress: { completed: 3, total: 3 },
        result: { total: 3 },
      });
      expect(candidateIds(completed?.result)).toEqual(ids(3));
      expect((await snapshotsOf(job.jobId)).filter(({ status }) => status === "completed")).toHaveLength(1);
    });

    it.each([
      ["in the middle", 1],
      ["last", 2],
    ])("D12: stays right when a worker of an earlier release ends the unit %s", async (_name, before) => {
      const job = await enqueue(ids(3));
      for (const _ of range(before)) expect(await run("owner_a")).toBe(true);
      const claimed = await unitStore().claimNext({
        claimOwnerId: "owner_old",
        claimTtlMs: 60_000,
        workflowMaxActiveClaims: 1,
        jobMaxActiveClaims: 1,
        jobKinds: [kind],
      });
      const { claimToken, claimOwnerId, unit } = claimed.claim!;
      // It counted every unit each time, and stored what became of them so far.
      const ended = ids(before + 1);
      const partial = {
        item_ids: ids(3),
        total: ended.length,
        succeeded_count: ended.length,
        skipped_count: 0,
        failed_count: 0,
      };
      const written = {
        parentProgress: {
          phase: before === 2 ? ("completed" as const) : ("running" as const),
          completed: ended.length,
          total: 3,
          currentName: null,
          status: before === 2 ? "completed" : "running",
        },
        parentResult: { ...partial, candidates: ended.flatMap((id) => removed(id).candidates) },
        completeJob: before === 2,
      };
      expect(
        await unitStore().recordTerminal({
          jobId: job.jobId,
          unitId: unit.unitId,
          claimOwnerId,
          claimToken,
          state: "completed",
          unitResult: { itemId: unit.unitId, result: removed(unit.unitId) },
          errorMessage: null,
          ...written,
        }),
      ).toBe("recorded");
      if (before === 1) {
        // What it stored so far is not passed on as the job's result.
        expect((await stored(job.jobId)).result).toMatchObject({ total: 2 });
        expect(await jobs.get(job.jobId, context)).toMatchObject({ status: "running", result: null });
      }

      while (await run("owner_b"));
      const completed = await jobs.get(job.jobId, context);
      expect(completed).toMatchObject({
        status: "completed",
        progress: { completed: 3, total: 3 },
        result: { total: 3 },
      });
      expect(candidateIds(completed?.result)).toEqual(ids(3));
    });

    it("D13: keeps the complete result when the last unit fails", async () => {
      const job = await enqueue(ids(3));
      for (const _ of range(2)) expect(await run("owner_a")).toBe(true);
      expect(
        await run(
          "owner_a",
          removing(async () => Promise.reject(new Error("Synthetic failure."))),
        ),
      ).toBe(true);

      const completed = await jobs.get(job.jobId, context);
      expect(completed).toMatchObject({
        status: "completed",
        progress: { completed: 3, total: 3 },
        result: { total: 2 },
      });
      expect(candidateIds(completed?.result)).toEqual(ids(2));
      expect(await jobs.getWorkUnitSummary({ jobId: job.jobId })).toMatchObject({ completed: 2, failed: 1 });
    });
  });
});

function range(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index);
}
