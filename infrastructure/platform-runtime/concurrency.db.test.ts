import {
  createCheckpointReadinessRecorder,
  collectProjectionOperationRunners,
  createProjectionGroupRunnerName,
  createProjectionGroupWorkerRunner,
  createWorkerRunnerLeaseName,
  createWorkerRunnerLoop,
} from "./worker";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { WorkerHolderLifecycleEvent, WorkerRuntimeObserver } from "./worker";
import type { ProjectorHandler, ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  attachReadConsistencyMiddleware,
  bootstrapContextDatabase,
  loadProjectionGroupGeneration,
  resetProjectionGroup,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import { Hono } from "hono";
import {
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  CHASE_SETS_READ_TARGET_CONTEXT_HEADER,
  encodeFreshWriteReceipt,
} from "@chase-sets/http/responses";
import { defineBoundedContextModule, type BcApiMount } from "@chase-sets/bounded-context-module";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  type PgQueryFunction,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMountedContextTestRuntime,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { eventSubscriptionSchemaSql } from "../bounded-context-runtime/schema";
import {
  restoreZeroSubscriptionRecoveryMarker,
  saveSubscriptionCheckpoint,
} from "../bounded-context-runtime/subscription-store";
import {
  bootstrapPlatformControlPlane,
  createDueScheduledRunnersRead,
  createPostgresEvidenceWindowRegistration,
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
  reapStaleProjectionOperations,
} from "./control-plane";
import { createPostgresDurableJobStore, durableJobSchemaSql } from "./durable-job-store";
import {
  createPostgresDurableJobWorkUnitStore,
  durableJobWorkUnitSchemaSql,
  refuseDurableJobWorkUnitWhoseClaimsRanOut,
} from "./durable-job-work-units";
import { createPostgresUcpIdempotencyStore } from "./ucp";
import { createProjectionWakeSchedulerRunners } from "./projection-wake-scheduler";
import {
  createPostgresWorkSignalStore,
  platformWorkSignalStoreSchemaSql,
  type ProjectionWakeIntentEnqueuedEvent,
} from "./work-signal-store";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;

const durableJobTables = {
  jobsTable: "test_durable_jobs",
  eventsTable: "test_durable_job_events",
  notifyChannel: "test_durable_job_events",
} as const;

const durableWorkUnitTables = {
  ...durableJobTables,
  workUnitsTable: "test_durable_job_work_units",
} as const;

type JobPayload = Readonly<{ task: string }>;
type JobProgress = Readonly<{ completed: number }>;
type JobResult = Readonly<{ ok: boolean }>;
type UnitPayload = Readonly<{ item: string }>;
type UnitResult = Readonly<{ ok: boolean }>;

async function expectGroupLeaseRow(
  pool: PgTransactionalPool,
  leaseName: string,
  ownerId: string,
  fencingToken: string,
): Promise<void> {
  const row = await pool.query<{ owner_id: string; lease_fencing_token: string }>(
    `SELECT owner_id, fencing_token::text AS lease_fencing_token
     FROM platform_control_leases
     WHERE lease_name = $1`,
    [leaseName],
  );
  expect(row.rows).toEqual([{ owner_id: ownerId, lease_fencing_token: fencingToken }]);
}

function testGate() {
  let resolve!: () => void;
  let enteredResolve!: () => void;
  const entered = new Promise<void>((done) => {
    enteredResolve = done;
  });
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    entered,
    promise,
    enter: enteredResolve,
    resolve,
  };
}

type PlanNode = Readonly<{
  Alias?: string;
  "Actual Loops": number;
  "Actual Rows": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: readonly PlanNode[];
}>;

/** How often a plan looks into the table that has this name in the query, and how many of its rows it reads. */
function reads(node: PlanNode, alias: string): Readonly<{ times: number; rows: number }> {
  // PostgreSQL numbers a name that the query uses again.
  const times = node.Alias?.replace(/_\d+$/u, "") === alias ? node["Actual Loops"] : 0;
  const each =
    node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Index Recheck"] ?? 0);
  return (node.Plans ?? [])
    .map((child) => reads(child, alias))
    .reduce((sum, child) => ({ times: sum.times + child.times, rows: sum.rows + child.rows }), {
      times,
      rows: times * each,
    });
}

const claimTerms = { claimTtlMs: 30_000, workflowMaxActiveClaims: 10, jobMaxActiveClaims: 10 } as const;

const importStores = (pool: PgTransactionalPool) => ({
  jobStore: createPostgresDurableJobStore<JobPayload, JobProgress, JobResult>(pool, durableJobTables),
  unitStore: createPostgresDurableJobWorkUnitStore<JobPayload, JobProgress, JobResult, UnitPayload, UnitResult>(
    pool,
    durableWorkUnitTables,
    { workflowName: "catalog-import" },
  ),
});

/** Import stores that keep the last statement a claim was made with. */
function recordedClaims(pool: PgTransactionalPool) {
  const claim: { sql: string; params: readonly unknown[] } = { sql: "", params: [] };
  const recording = {
    query: (sql: string, params?: readonly unknown[]) => pool.query(sql, params as unknown[]),
    connect: async () => {
      const client = await pool.connect();
      return {
        release: (error?: Error | boolean) => client.release(error),
        query: (sql: string, params?: readonly unknown[]) => {
          if (sql.includes("WITH workflow_budget")) Object.assign(claim, { sql, params: params ?? [] });
          return client.query(sql, params as unknown[]);
        },
      };
    },
  } as unknown as PgTransactionalPool;
  return { claim, ...importStores(recording) };
}

/** Runs a claim once more to see what it reads, and takes it back. */
async function claimPlan(pool: PgTransactionalPool, claim: Readonly<{ sql: string; params: readonly unknown[] }>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const explained = await client.query<{ "QUERY PLAN": readonly [{ Plan: PlanNode }] }>(
      `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${claim.sql}`,
      [...claim.params],
    );
    return explained.rows[0]!["QUERY PLAN"][0].Plan;
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

/** Queues jobs, each a second younger than the one before, with this many units. */
async function queueImports(pool: PgTransactionalPool, jobs: Readonly<Record<string, number>>) {
  const { jobsTable, workUnitsTable } = durableWorkUnitTables;
  for (const [at, [jobId, units]] of Object.entries(jobs).entries()) {
    const created = `now() - interval '1 hour' + ${at} * interval '1 second'`;
    await pool.query(
      `INSERT INTO ${jobsTable} (job_id, job_kind, status, payload, progress, created_at, updated_at)
       VALUES ($1, 'import', 'queued', '{"task":"sync"}', '{"completed":0}', ${created}, now())`,
      [jobId],
    );
    await pool.query(
      `INSERT INTO ${workUnitsTable} (job_id, unit_id, unit_kind, state, payload, created_at, updated_at)
       SELECT $1, 'unit_' || lpad(i::text, 3, '0'), 'default', 'queued', '{"item":"x"}', now(), now()
       FROM generate_series(0, $2::integer - 1) AS i`,
      [jobId, units],
    );
  }
}

describe("platform runtime Postgres concurrency guards", () => {
  let pools: Readonly<Record<"platform", PgTransactionalPool>>;

  beforeAll(async () => {
    if (!adminDatabaseUrl) {
      throw new Error("TEST_DATABASE_URL is required for platform-runtime concurrency DB tests.");
    }

    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, ["platform"], "platform_concurrency");
    await ensureMultiContextTestDatabases(adminDatabaseUrl, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.platform.query(eventCorePostgresSchemaSql);
    await pools.platform.query(eventSubscriptionSchemaSql);
    await pools.platform.query(platformControlPlaneSchemaSql);
    await pools.platform.query(durableJobSchemaSql(durableJobTables));
    await pools.platform.query(durableJobWorkUnitSchemaSql(durableWorkUnitTables));
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  it("lets only one durable worker claim a queued job", async () => {
    const store = createPostgresDurableJobStore<JobPayload, JobProgress, JobResult>(pools.platform, durableJobTables);
    await store.enqueue({
      jobId: "job_double_claim",
      jobKind: "import",
      payload: { task: "sync" },
      progress: { completed: 0 },
    });

    const claims = await Promise.all([
      store.claimNext({ claimOwnerId: "worker_a", claimTtlMs: 30_000 }),
      store.claimNext({ claimOwnerId: "worker_b", claimTtlMs: 30_000 }),
    ]);

    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(new Set(claims.filter(Boolean).map((claim) => claim?.claimOwnerId)).size).toBe(1);

    const job = await store.get("job_double_claim");
    expect(job?.status).toBe("running");
    expect(job?.claimOwnerId).toBe(claims.find(Boolean)?.claimOwnerId);
  });

  it("keeps a cancelled durable-job parent terminal when its claimed work unit finishes", async () => {
    const jobStore = createPostgresDurableJobStore<JobPayload, JobProgress, JobResult>(
      pools.platform,
      durableJobTables,
    );
    const unitStore = createPostgresDurableJobWorkUnitStore<
      JobPayload,
      JobProgress,
      JobResult,
      UnitPayload,
      UnitResult
    >(pools.platform, durableWorkUnitTables, { workflowName: "catalog-import" });

    await jobStore.enqueue({
      jobId: "job_cancelled_during_unit",
      jobKind: "import",
      payload: { task: "sync" },
      progress: { completed: 0 },
    });
    await unitStore.enqueue({
      jobId: "job_cancelled_during_unit",
      units: [{ unitId: "unit_1", payload: { item: "card_1" } }],
    });

    const { claim } = await unitStore.claimNext({
      claimOwnerId: "worker_a",
      claimTtlMs: 30_000,
      workflowMaxActiveClaims: 1,
      jobMaxActiveClaims: 1,
    });
    expect(claim?.unit.unitId).toBe("unit_1");

    await expect(
      jobStore.cancel({
        jobId: "job_cancelled_during_unit",
        progress: { completed: 0 },
        errorMessage: "Operator cancelled job.",
      }),
    ).resolves.toMatchObject({ status: "failed", errorMessage: "Operator cancelled job." });

    await expect(
      unitStore.recordTerminal({
        jobId: "job_cancelled_during_unit",
        unitId: "unit_1",
        claimOwnerId: claim!.claimOwnerId,
        claimToken: claim!.claimToken,
        state: "completed",
        unitResult: { ok: true },
        parentProgress: { completed: 1 },
        parentResult: { ok: true },
        completeJob: true,
      }),
    ).resolves.toBe("parent-already-terminal");

    await expect(jobStore.get("job_cancelled_during_unit")).resolves.toMatchObject({
      status: "failed",
      progress: { completed: 0 },
      result: null,
      errorMessage: "Operator cancelled job.",
    });
    await expect(unitStore.listForJob("job_cancelled_during_unit")).resolves.toMatchObject([
      { unitId: "unit_1", state: "completed", result: { ok: true } },
    ]);
  });

  it("requeues only the last released work-unit claim without changing terminal parents or accepting stale tokens", async () => {
    const jobStore = createPostgresDurableJobStore<JobPayload, JobProgress, JobResult>(
      pools.platform,
      durableJobTables,
    );
    const unitStore = createPostgresDurableJobWorkUnitStore<
      JobPayload,
      JobProgress,
      JobResult,
      UnitPayload,
      UnitResult
    >(pools.platform, durableWorkUnitTables, { workflowName: "catalog-import" });
    const jobId = "job_release_units";
    await jobStore.enqueue({ jobId, jobKind: "import", payload: { task: "sync" }, progress: { completed: 0 } });
    await unitStore.enqueue({
      jobId,
      units: [
        { unitId: "unit_1", payload: { item: "card_1" } },
        { unitId: "unit_2", payload: { item: "card_2" } },
      ],
    });
    const claimInput = {
      claimOwnerId: "worker_a",
      claimTtlMs: 30_000,
      workflowMaxActiveClaims: 2,
      jobMaxActiveClaims: 2,
    };
    const first = (await unitStore.claimNext(claimInput)).claim!;
    const second = (await unitStore.claimNext(claimInput)).claim!;
    const fence = (claim: typeof first) => ({
      jobId,
      unitId: claim.unit.unitId,
      claimOwnerId: claim.claimOwnerId,
      claimToken: claim.claimToken,
    });
    expect(await unitStore.releaseClaim(fence(first))).toBe(true);
    expect((await jobStore.get(jobId))?.status).toBe("running");
    expect(await unitStore.releaseClaim(fence(second))).toBe(true);
    expect((await jobStore.get(jobId))?.status).toBe("queued");
    const reclaimed = (await unitStore.claimNext(claimInput)).claim!;
    expect(await unitStore.releaseClaim(fence(first))).toBe(false);
    expect((await jobStore.get(jobId))?.status).toBe("running");
    await jobStore.cancel({ jobId, progress: { completed: 0 }, errorMessage: "Operator cancelled job." });
    expect(await unitStore.releaseClaim(fence(reclaimed))).toBe(true);
    expect((await jobStore.get(jobId))?.status).toBe("failed");
  });

  it("rejects stale durable terminals and allows an expired claim to be reclaimed", async () => {
    const store = createPostgresDurableJobStore<JobPayload, JobProgress, JobResult>(pools.platform, durableJobTables);
    await store.enqueue({
      jobId: "job_expired_claim",
      jobKind: "import",
      payload: { task: "sync" },
      progress: { completed: 0 },
    });
    const firstClaim = await store.claimNext({ claimOwnerId: "worker_a", claimTtlMs: 30_000 });
    expect(firstClaim?.claimOwnerId).toBe("worker_a");

    await pools.platform.query(
      `UPDATE ${durableJobTables.jobsTable}
       SET claimed_until = now() - interval '1 second',
           next_eligible_at = now() - interval '1 second'
       WHERE job_id = $1`,
      ["job_expired_claim"],
    );

    await expect(
      store.complete({
        jobId: "job_expired_claim",
        claimOwnerId: "worker_a",
        progress: { completed: 1 },
        result: { ok: true },
      }),
    ).resolves.toBe(false);
    await expect(
      store.fail({
        jobId: "job_expired_claim",
        claimOwnerId: "worker_a",
        progress: { completed: 1 },
        errorMessage: "expired",
      }),
    ).resolves.toBe(false);

    const reclaimed = await store.claimNext({ claimOwnerId: "worker_b", claimTtlMs: 30_000 });
    expect(reclaimed?.jobId).toBe("job_expired_claim");
    expect(reclaimed?.claimOwnerId).toBe("worker_b");
  });

  it("resumes a job as often as its worker is stopped, and still quarantines one whose workers crash", async () => {
    const store = createPostgresDurableJobStore<JobPayload, JobProgress, JobResult>(pools.platform, durableJobTables, {
      maxAttempts: 2,
      retryBackoffBaseMs: 0,
      retryBackoffMaxMs: 0,
    });
    const jobId = "job_interrupted";
    const makeEligible = () =>
      pools.platform.query(
        `UPDATE ${durableJobTables.jobsTable}
         SET claimed_until = CASE WHEN status = 'running' THEN now() - interval '1 second' END,
             next_eligible_at = now() - interval '1 second'
         WHERE job_id = $1`,
        [jobId],
      );
    await store.enqueue({ jobId, jobKind: "import", payload: { task: "sync" }, progress: { completed: 0 } });

    for (let stop = 1; stop <= 4; stop += 1) {
      const claim = await store.claimNext({ claimOwnerId: "worker_a", claimTtlMs: 30_000 });
      expect(claim).toMatchObject({ jobId, attemptCount: 1, progress: { completed: stop - 1 } });
      await store.updateProgress({
        jobId,
        claimOwnerId: "worker_a",
        claimTtlMs: 30_000,
        progress: { completed: stop },
        result: { ok: true },
      });
      await expect(store.handOffClaim({ jobId, claimOwnerId: "worker_b" })).resolves.toBe(false);
      await expect(store.handOffClaim({ jobId, claimOwnerId: "worker_a" })).resolves.toBe(true);
      const queued = await store.get(jobId);
      expect(queued).toMatchObject({
        status: "queued",
        claimOwnerId: null,
        claimedUntil: null,
        attemptCount: 0,
        progress: { completed: stop },
        result: { ok: true },
      });
      // A write the stopped worker already sent settles before another worker may claim the job.
      expect(new Date(queued!.nextEligibleAt).getTime()).toBeGreaterThan(Date.now());
      await expect(store.claimNext({ claimOwnerId: "worker_b", claimTtlMs: 30_000 })).resolves.toBeNull();
      await makeEligible();
    }

    for (const claimOwnerId of ["worker_c", "worker_d"]) {
      await expect(store.claimNext({ claimOwnerId, claimTtlMs: 30_000 })).resolves.toMatchObject({ claimOwnerId });
      await makeEligible();
      await expect(store.handOffClaim({ jobId, claimOwnerId })).resolves.toBe(false);
    }
    await expect(store.claimNext({ claimOwnerId: "worker_e", claimTtlMs: 30_000 })).resolves.toBeNull();
    await expect(store.get(jobId)).resolves.toMatchObject({
      status: "failed",
      errorMessage: "Durable job retry attempts exhausted.",
    });
  });

  it("delays stale poison durable jobs, quarantines them at the cap, and lets younger jobs proceed", async () => {
    const store = createPostgresDurableJobStore<JobPayload, JobProgress, JobResult>(pools.platform, durableJobTables, {
      maxAttempts: 2,
      retryBackoffBaseMs: 60_000,
      retryBackoffMaxMs: 60_000,
    });
    await store.enqueue({
      jobId: "job_poison",
      jobKind: "import",
      payload: { task: "poison" },
      progress: { completed: 0 },
    });
    await store.enqueue({
      jobId: "job_younger",
      jobKind: "import",
      payload: { task: "younger" },
      progress: { completed: 0 },
    });

    const firstClaim = await store.claimNext({ claimOwnerId: "worker_a", claimTtlMs: 30_000 });
    expect(firstClaim?.jobId).toBe("job_poison");
    expect(firstClaim?.attemptCount).toBe(1);

    await pools.platform.query(
      `UPDATE ${durableJobTables.jobsTable}
       SET claimed_until = now() - interval '1 second'
       WHERE job_id = $1`,
      ["job_poison"],
    );

    const youngerClaim = await store.claimNext({ claimOwnerId: "worker_b", claimTtlMs: 30_000 });
    expect(youngerClaim?.jobId).toBe("job_younger");

    const delayedPoison = await store.get("job_poison");
    expect(delayedPoison?.status).toBe("running");
    expect(delayedPoison?.claimOwnerId).toBe("worker_a");
    expect(new Date(delayedPoison?.nextEligibleAt ?? 0).getTime()).toBeGreaterThan(Date.now());

    await pools.platform.query(
      `UPDATE ${durableJobTables.jobsTable}
       SET claimed_until = now() - interval '1 second',
           next_eligible_at = now() - interval '1 second',
           attempt_count = 2
       WHERE job_id = $1`,
      ["job_poison"],
    );
    await store.complete({
      jobId: "job_younger",
      claimOwnerId: "worker_b",
      progress: { completed: 1 },
      result: { ok: true },
    });

    await expect(store.claimNext({ claimOwnerId: "worker_c", claimTtlMs: 30_000 })).resolves.toBeNull();
    const quarantined = await store.get("job_poison");

    expect(quarantined).toMatchObject({
      status: "failed",
      claimOwnerId: null,
      errorMessage: "Durable job retry attempts exhausted.",
    });
    expect(quarantined?.completedAt).not.toBeNull();
  });

  it("lets only one durable work-unit worker claim the same unit", async () => {
    const jobStore = createPostgresDurableJobStore<JobPayload, JobProgress, JobResult>(
      pools.platform,
      durableJobTables,
    );
    const unitStore = createPostgresDurableJobWorkUnitStore<
      JobPayload,
      JobProgress,
      JobResult,
      UnitPayload,
      UnitResult
    >(pools.platform, durableWorkUnitTables, { workflowName: "catalog-import" });

    await jobStore.enqueue({
      jobId: "job_unit_double_claim",
      jobKind: "import",
      payload: { task: "sync" },
      progress: { completed: 0 },
    });
    await unitStore.enqueue({
      jobId: "job_unit_double_claim",
      units: [{ unitId: "unit_1", payload: { item: "card_1" } }],
    });

    const outcomes = await Promise.all([
      unitStore.claimNext({
        claimOwnerId: "worker_a",
        claimTtlMs: 30_000,
        workflowMaxActiveClaims: 10,
        jobMaxActiveClaims: 10,
      }),
      unitStore.claimNext({
        claimOwnerId: "worker_b",
        claimTtlMs: 30_000,
        workflowMaxActiveClaims: 10,
        jobMaxActiveClaims: 10,
      }),
    ]);

    const claims = outcomes.map((outcome) => outcome.claim).filter(Boolean);
    expect(claims).toHaveLength(1);
    expect(outcomes.map((outcome) => outcome.outcome.reason)).toContain("claimed");
    expect(
      (await unitStore.listForJob("job_unit_double_claim")).filter((unit) => unit.state === "running"),
    ).toHaveLength(1);
  });

  it("claims every unit of a long job in order, turn by turn with other jobs, and a lost claim's first", async () => {
    const jobStore = createPostgresDurableJobStore<JobPayload, JobProgress, JobResult>(
      pools.platform,
      durableJobTables,
    );
    const unitStore = createPostgresDurableJobWorkUnitStore<
      JobPayload,
      JobProgress,
      JobResult,
      UnitPayload,
      UnitResult
    >(pools.platform, durableWorkUnitTables, { workflowName: "catalog-import" });
    const long = Array.from({ length: 70 }, (_, index) => `unit_${String(index + 1).padStart(2, "0")}`);
    for (const [jobId, unitIds] of [
      ["job_long", long],
      ["job_short", ["unit_short"]],
    ] as const) {
      await jobStore.enqueue({ jobId, jobKind: "import", payload: { task: "sync" }, progress: { completed: 0 } });
      await unitStore.enqueue({ jobId, units: unitIds.map((unitId) => ({ unitId, payload: { item: unitId } })) });
    }
    const next = async (jobMaxActiveClaims = 100) => {
      const { claim, outcome } = await unitStore.claimNext({
        claimOwnerId: "worker_a",
        claimTtlMs: 600_000,
        workflowMaxActiveClaims: 100,
        jobMaxActiveClaims,
      });
      return claim?.unit.unitId ?? outcome.reason;
    };

    expect([await next(), await next(), await next()]).toEqual(["unit_01", "unit_short", "unit_02"]);
    expect(await next(1)).toBe("job_budget_exhausted");
    await pools.platform.query(
      "UPDATE test_durable_job_work_units SET claimed_until = now() - interval '1 second' WHERE unit_id = 'unit_01'",
    );
    const rest: string[] = [];
    while (rest.length < long.length - 1) rest.push(await next());
    expect(rest).toEqual(long.filter((unitId) => unitId !== "unit_02"));
    expect(await next()).toBe("none_available");
  });

  describe("a work unit whose claims keep running out", () => {
    const words = "The fixture's unit failed.";
    const oneAtATime = {
      claimOwnerId: "worker_a",
      claimTtlMs: 30_000,
      workflowMaxActiveClaims: 1,
      jobMaxActiveClaims: 1,
    };
    const ask = async (jobId: string, unitIds: readonly string[]) => {
      const { jobStore, unitStore } = importStores(pools.platform);
      await jobStore.enqueue({ jobId, jobKind: "import", payload: { task: "sync" }, progress: { completed: 0 } });
      await unitStore.enqueue({ jobId, units: unitIds.map((unitId) => ({ unitId, payload: { item: unitId } })) });
    };
    /** Claims the next unit `times` over, as workers that each die with it, and returns what each claim counted. */
    const loseClaims = async (times: number) => {
      const { unitStore } = importStores(pools.platform);
      const counted: string[] = [];
      for (let lost = 0; lost < times; lost += 1) {
        const claim = (await unitStore.claimNext(oneAtATime)).claim!;
        expect(claim.unit).toMatchObject({ unitId: "unit_1_deadly", claimToken: claim.claimToken });
        expect(claim.lostClaims).toBe(lost);
        expect(() => refuseDurableJobWorkUnitWhoseClaimsRanOut(claim, words)).not.toThrow();
        counted.push(claim.claimToken.replace(/^[^~]*/u, ""));
        // As when the time of the claim has passed.
        await pools.platform.query(
          "UPDATE test_durable_job_work_units SET claimed_until = now() - interval '1 second' WHERE state = 'running'",
        );
      }
      return counted;
    };

    it("has the claim after ten that ran out in a row refused, and leaves the unit's end to its workflow", async () => {
      const { jobStore, unitStore } = importStores(pools.platform);
      await ask("job_deadly", ["unit_1_deadly", "unit_2_after"]);

      expect(await loseClaims(10)).toEqual(["", "~1", "~2", "~3", "~4", "~5", "~6", "~7", "~8", "~9"]);

      // The store fails nothing itself: the eleventh claim is of the same unit, and says what came before it.
      const eleventh = (await unitStore.claimNext(oneAtATime)).claim!;
      expect(eleventh).toMatchObject({ lostClaims: 10, unit: { unitId: "unit_1_deadly", attemptCount: 11 } });
      expect(eleventh.claimToken.endsWith("~10")).toBe(true);
      expect(() => refuseDurableJobWorkUnitWhoseClaimsRanOut(eleventh, words)).toThrow(words);
      // Its workflow then ends it as it ends any unit that failed, and the rest of the job is claimed next.
      expect(
        await unitStore.recordTerminal({
          jobId: "job_deadly",
          unitId: "unit_1_deadly",
          claimOwnerId: eleventh.claimOwnerId,
          claimToken: eleventh.claimToken,
          state: "failed",
          errorMessage: words,
          parentProgress: { completed: 1 },
        }),
      ).toBe("recorded");
      const after = (await unitStore.claimNext(oneAtATime)).claim!;
      expect(after).toMatchObject({ lostClaims: 0, unit: { unitId: "unit_2_after", attemptCount: 1 } });
      expect(after.claimToken).not.toContain("~");
      expect(await jobStore.get("job_deadly")).toMatchObject({ status: "running", errorMessage: null });
    });

    it("starts the count over for a unit that a stopping worker gave back", async () => {
      const { unitStore } = importStores(pools.platform);
      await ask("job_long", ["unit_1_deadly"]);

      // Nine workers died with it, and the tenth was stopped for a deploy.
      expect((await loseClaims(9)).at(-1)).toBe("~8");
      const stopped = (await unitStore.claimNext(oneAtATime)).claim!;
      expect(stopped).toMatchObject({ lostClaims: 9 });
      expect(
        await unitStore.releaseClaim({
          jobId: "job_long",
          unitId: "unit_1_deadly",
          claimOwnerId: stopped.claimOwnerId,
          claimToken: stopped.claimToken,
        }),
      ).toBe(true);

      // So ten more may die with it before the next claim is refused.
      expect(await loseClaims(10)).toEqual(["", "~1", "~2", "~3", "~4", "~5", "~6", "~7", "~8", "~9"]);
      const refused = (await unitStore.claimNext(oneAtATime)).claim!;
      expect(refused).toMatchObject({ lostClaims: 10, unit: { attemptCount: 21 } });
      await unitStore.recordTerminal({
        jobId: "job_long",
        unitId: "unit_1_deadly",
        claimOwnerId: refused.claimOwnerId,
        claimToken: refused.claimToken,
        state: "failed",
        errorMessage: words,
        parentProgress: { completed: 1 },
        completeJob: true,
      });

      // One that is given back every time is never failed for it.
      await ask("job_deploys", ["unit_1_deadly"]);
      for (let deploy = 0; deploy < 12; deploy += 1) {
        const claim = (await unitStore.claimNext(oneAtATime)).claim!;
        expect(claim).toMatchObject({ lostClaims: 0, job: { jobId: "job_deploys" } });
        expect(claim.claimToken).not.toContain("~");
        expect(
          await unitStore.releaseClaim({
            jobId: "job_deploys",
            unitId: "unit_1_deadly",
            claimOwnerId: claim.claimOwnerId,
            claimToken: claim.claimToken,
          }),
        ).toBe(true);
      }
      expect(await unitStore.listForJob("job_deploys")).toMatchObject([{ state: "queued", attemptCount: 12 }]);
    });
  });

  it("claims past the units that other transactions hold", async () => {
    const jobStore = createPostgresDurableJobStore<JobPayload, JobProgress, JobResult>(
      pools.platform,
      durableJobTables,
    );
    const unitStore = createPostgresDurableJobWorkUnitStore<
      JobPayload,
      JobProgress,
      JobResult,
      UnitPayload,
      UnitResult
    >(pools.platform, durableWorkUnitTables, { workflowName: "catalog-import" });
    await jobStore.enqueue({
      jobId: "job_held_units",
      jobKind: "import",
      payload: { task: "sync" },
      progress: { completed: 0 },
    });
    await unitStore.enqueue({
      jobId: "job_held_units",
      units: ["unit_1", "unit_2", "unit_3"].map((unitId) => ({ unitId, payload: { item: unitId } })),
    });
    const other = await pools.platform.connect();
    try {
      await other.query("BEGIN");
      await other.query(
        "SELECT unit_id FROM test_durable_job_work_units WHERE unit_id IN ('unit_1', 'unit_2') FOR UPDATE",
      );
      const { claim } = await unitStore.claimNext({
        claimOwnerId: "worker_a",
        claimTtlMs: 30_000,
        workflowMaxActiveClaims: 10,
        jobMaxActiveClaims: 10,
      });
      expect(claim?.unit.unitId).toBe("unit_3");
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
  });

  it("claims nothing while other transactions hold all of a job's oldest units", async () => {
    const { jobStore, unitStore } = importStores(pools.platform);
    await jobStore.enqueue({
      jobId: "job_all_held",
      jobKind: "import",
      payload: { task: "sync" },
      progress: { completed: 0 },
    });
    const units = Array.from({ length: 33 }, (_, i) => `unit_${String(i).padStart(2, "0")}`);
    await unitStore.enqueue({
      jobId: "job_all_held",
      units: units.map((unitId) => ({ unitId, payload: { item: unitId } })),
    });
    const claim = {
      claimOwnerId: "worker_a",
      claimTtlMs: 30_000,
      workflowMaxActiveClaims: 10,
      jobMaxActiveClaims: 10,
    };
    const other = await pools.platform.connect();
    try {
      await other.query("BEGIN");
      await other.query(
        `SELECT unit_id FROM ${durableWorkUnitTables.workUnitsTable} WHERE unit_id < 'unit_32' FOR UPDATE`,
      );
      expect((await unitStore.claimNext(claim)).claim).toBeNull();
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
    expect((await unitStore.claimNext(claim)).claim?.unit.unitId).toBe("unit_00");
  });

  it.each([
    ["nothing", []],
    ["the jobs", [durableWorkUnitTables.jobsTable]],
    ["the units", [durableWorkUnitTables.workUnitsTable]],
    ["both tables", [durableWorkUnitTables.jobsTable, durableWorkUnitTables.workUnitsTable]],
    ["an earlier import", null],
  ])("finds each job's oldest units once for a claim with %s analyzed", async (_, analyzed) => {
    const count = 3_000;
    const others = Array.from({ length: 50 }, (_, i) => `job_other_${i}`);
    const { claim, jobStore, unitStore } = recordedClaims(pools.platform);
    if (!analyzed) {
      const { jobsTable, workUnitsTable } = durableWorkUnitTables;
      await pools.platform.query(`INSERT INTO ${jobsTable} (job_id, job_kind, status, created_at, updated_at)
        SELECT 'job_done_' || i, 'import', 'completed', now(), now() FROM generate_series(1, 300) AS i`);
      await pools.platform
        .query(`INSERT INTO ${workUnitsTable} (job_id, unit_id, unit_kind, state, created_at, updated_at)
        SELECT 'job_done_1', 'unit_' || i, 'default', 'completed', now(), now() FROM generate_series(1, ${count}) AS i`);
      for (const table of [jobsTable, workUnitsTable]) await pools.platform.query(`VACUUM ANALYZE ${table}`);
    }
    await jobStore.enqueue({
      jobId: "job_long",
      jobKind: "import",
      payload: { task: "sync" },
      progress: { completed: 0 },
    });
    await unitStore.enqueue({
      jobId: "job_long",
      units: Array.from({ length: count }, (_, i) => ({ unitId: `unit_${i}`, payload: { item: String(i) } })),
    });
    for (const jobId of others) {
      await jobStore.enqueue({ jobId, jobKind: "import", payload: { task: "sync" }, progress: { completed: 0 } });
      await unitStore.enqueue({ jobId, units: [{ unitId: "unit_0", payload: { item: "0" } }] });
    }
    for (const table of analyzed ?? []) await pools.platform.query(`ANALYZE ${table}`);
    await unitStore.claimNext({
      claimOwnerId: "worker_a",
      claimTtlMs: 30_000,
      workflowMaxActiveClaims: 10,
      jobMaxActiveClaims: 10,
    });
    const plan = await claimPlan(pools.platform, claim);
    // A plan that starts from every open unit would look for its job's oldest ones, or for all open jobs, once for
    // each: that takes minutes for an import.
    expect(reads(plan, "open_unit").times).toBe(1 + others.length);
    expect(reads(plan, "unit").rows).toBeLessThan(2 * count);
    expect(reads(plan, "job").rows).toBeLessThan(2 * count);
  });

  it.each([
    ["nothing", []],
    ["the jobs", [durableWorkUnitTables.jobsTable]],
    ["the units", [durableWorkUnitTables.workUnitsTable]],
    ["both tables", [durableWorkUnitTables.jobsTable, durableWorkUnitTables.workUnitsTable]],
  ])("reads the units of the first jobs alone, however many jobs wait, with %s analyzed", async (_, analyzed) => {
    await queueImports(
      pools.platform,
      Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`job_${String(i).padStart(2, "0")}`, 200])),
    );
    for (const table of analyzed) await pools.platform.query(`ANALYZE ${table}`);
    const { claim, unitStore } = recordedClaims(pools.platform);
    const first = await unitStore.claimNext({ ...claimTerms, claimOwnerId: "worker_a" });
    expect([first.claim?.job.jobId, first.claim?.unit.unitId]).toEqual(["job_00", "unit_000"]);
    const plan = await claimPlan(pools.platform, claim);
    expect(reads(plan, "open_unit").times).toBeLessThanOrEqual(3);
    expect(reads(plan, "open_unit").rows).toBeLessThanOrEqual(3 * 33);
    expect(reads(plan, "unit").rows).toBeLessThanOrEqual(200);
  });

  it("passes over jobs that cannot be claimed from now, and takes the oldest of the others", async () => {
    const { jobsTable, workUnitsTable } = durableWorkUnitTables;
    await queueImports(pools.platform, { job_ended: 40, job_full: 40, job_held: 32, job_next: 2, job_last: 2 });
    await pools.platform.query(`UPDATE ${jobsTable} SET status = 'failed' WHERE job_id = 'job_ended'`);
    const { unitStore } = importStores(pools.platform);
    const terms = { ...claimTerms, jobMaxActiveClaims: 1 };
    const taken = async (claimOwnerId: string) => {
      const { claim } = await unitStore.claimNext({ ...terms, claimOwnerId });
      return claim && [claim.job.jobId, claim.unit.unitId];
    };
    expect(await taken("worker_a")).toEqual(["job_full", "unit_000"]);
    const other = await pools.platform.connect();
    try {
      await other.query("BEGIN");
      await other.query(`SELECT unit_id FROM ${workUnitsTable} WHERE job_id = 'job_held' FOR UPDATE`);
      expect(await taken("worker_b")).toEqual(["job_next", "unit_000"]);
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
    expect(await taken("worker_c")).toEqual(["job_held", "unit_000"]);
    expect(await taken("worker_d")).toEqual(["job_last", "unit_000"]);
    expect(await taken("worker_e")).toBeNull();
  });

  it("goes on to the next job when the first one ends at the same moment", async () => {
    const { jobsTable } = durableWorkUnitTables;
    await queueImports(pools.platform, { job_first: 200, job_second: 1 });
    const { unitStore } = importStores(pools.platform);
    const other = await pools.platform.connect();
    try {
      await other.query("BEGIN");
      await other.query(`UPDATE ${jobsTable} SET status = 'failed' WHERE job_id = 'job_first'`);
      const claiming = unitStore.claimNext({ ...claimTerms, claimOwnerId: "worker_a" });
      await vi.waitFor(
        async () => {
          const waiting = await pools.platform.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'WITH workflow_budget%'",
          );
          expect(waiting.rows).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
      await other.query("COMMIT");
      const { claim } = await claiming;
      expect([claim?.job.jobId, claim?.unit.unitId]).toEqual(["job_second", "unit_000"]);
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
  });

  it("gives claimants at the same time a unit each until none is left", async () => {
    await queueImports(pools.platform, { job_a: 30, job_b: 1, job_c: 1, job_d: 30 });
    const { unitStore } = importStores(pools.platform);
    const terms = { ...claimTerms, workflowMaxActiveClaims: 100, jobMaxActiveClaims: 100 };
    const taken: string[] = [];
    for (let round = 0; round < 31; round += 1) {
      const both = await Promise.all(
        ["worker_a", "worker_b"].map((claimOwnerId) => unitStore.claimNext({ ...terms, claimOwnerId })),
      );
      for (const { claim } of both) {
        expect(claim).not.toBeNull();
        taken.push(`${claim?.job.jobId}/${claim?.unit.unitId}`);
      }
    }
    expect(new Set(taken).size).toBe(62);
    expect((await unitStore.claimNext({ ...terms, claimOwnerId: "worker_a" })).claim).toBeNull();
  });

  it("serializes platform lease acquisition and preserves fencing across steals", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);

    const leases = await Promise.all([
      controlPlane.acquireLease({ leaseName: "projection:catalog", ownerId: "worker_a", ttlMs: 30_000 }),
      controlPlane.acquireLease({ leaseName: "projection:catalog", ownerId: "worker_b", ttlMs: 30_000 }),
    ]);
    const acquired = leases.filter(Boolean);
    expect(acquired).toHaveLength(1);
    const firstLease = acquired[0]!;

    await pools.platform.query(
      `UPDATE platform_control_leases
       SET expires_at = now() - interval '1 second'
       WHERE lease_name = $1`,
      [firstLease.leaseName],
    );

    const stolen = await controlPlane.acquireLease({
      leaseName: "projection:catalog",
      ownerId: "worker_c",
      ttlMs: 30_000,
    });
    expect(stolen?.ownerId).toBe("worker_c");
    expect(BigInt(stolen?.fencingToken ?? "0")).toBeGreaterThan(BigInt(firstLease.fencingToken));
    await expect(controlPlane.renewLease(firstLease, 30_000)).resolves.toBe(false);
  });

  it("reads which scheduled runners are due, the latest first, without those another worker holds", async () => {
    await pools.platform.query(
      `INSERT INTO platform_scheduled_runners (runner_name, interval_ms, next_run_at, updated_at)
       SELECT name, 60000, now() + make_interval(secs => seconds), now()
       FROM (VALUES ('late', -5), ('later', -600), ('held', -900), ('mine', -30), ('lapsed', -20), ('rests', 30))
         AS rows (name, seconds)`,
    );
    await pools.platform.query(
      `INSERT INTO platform_control_leases (lease_name, owner_id, fencing_token, expires_at, acquired_at, renewed_at)
       SELECT 'native-job:' || name, owner, 1, now() + make_interval(secs => seconds), now(), now()
       FROM (VALUES ('held', 'worker-b', 30), ('mine', 'worker-a', 30), ('lapsed', 'worker-b', -1))
         AS rows (name, owner, seconds)`,
    );
    const names = ["late", "rests", "held", "never-ran", "mine", "lapsed", "later"];
    const runners = names.map((name) => ({ name, leaseName: `native-job:${name}` }));
    const read = createDueScheduledRunnersRead(pools.platform, "worker-a", runners);
    await expect(read()).resolves.toEqual(["never-ran", "later", "mine", "lapsed", "late"]);
  });

  it("takes a job's status from the runtime that runs it now, once the other has left its row", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const rows = async () => {
      const names = ["pricing.market-rollups-closer", "projection-group:catalog.items"];
      const statuses = await controlPlane.listRunnerStatuses();
      return names.map((name) => statuses.find((status) => status.runner_name === name)?.owner_id);
    };
    const record = async (ownerId: string, fencingToken: string) => {
      const status = { ownerId, fencingToken, state: "caught-up" as const };
      await controlPlane.recordRunnerStatus({
        ...status,
        runnerName: "pricing.market-rollups-closer",
        runnerKind: "job",
      });
      await controlPlane.recordRunnerStatus({
        ...status,
        runnerName: "projection-group:catalog.items",
        runnerKind: "projection-group",
      });
      return rows();
    };
    const left = (seconds: number) =>
      pools.platform.query(
        "UPDATE platform_runner_statuses SET updated_at = now() - make_interval(secs => $1::double precision)",
        [seconds],
      );

    await expect(record("typescript", "5138")).resolves.toEqual(["typescript", "typescript"]);
    await expect(record("native", "7")).resolves.toEqual(["typescript", "typescript"]);
    await left(90);
    await expect(record("native", "7")).resolves.toEqual(["typescript", "typescript"]);
    await left(150);
    // A group has one lease in both, so a lower number there is always an earlier holder's.
    await expect(record("native", "7")).resolves.toEqual(["native", "typescript"]);
    await expect(record("late", "6")).resolves.toEqual(["native", "typescript"]);
    await expect(record("typescript", "5139")).resolves.toEqual(["typescript", "typescript"]);
  });

  it("keeps the scheduled group lease fenced while every operation runner contends", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const leaseName = "projection-group:catalog.catalog-scope-registry-projection";
    const scheduledLease = await controlPlane.acquireLease({
      leaseName,
      ownerId: "worker-a",
      ttlMs: 30_000,
    });
    expect(scheduledLease).not.toBeNull();
    if (!scheduledLease) throw new Error("Scheduled runner did not acquire the group lease.");

    for (const operationRunnerName of ["projection-operations", "projection-operations-2"]) {
      await expect(
        controlPlane.acquireLease({
          leaseName,
          ownerId: `worker-a:${operationRunnerName}`,
          ttlMs: 30_000,
        }),
      ).resolves.toBeNull();
    }

    await expectGroupLeaseRow(pools.platform, leaseName, "worker-a", scheduledLease.fencingToken);
  });

  it("keeps an operation group lease fenced while the scheduled runner contends", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const leaseName = "projection-group:catalog.catalog-scope-registry-projection";
    const operationLease = await controlPlane.acquireLease({
      leaseName,
      ownerId: "worker-a:projection-operations",
      ttlMs: 30_000,
    });
    expect(operationLease).not.toBeNull();
    if (!operationLease) throw new Error("Operation runner did not acquire the group lease.");

    await expect(
      controlPlane.acquireLease({
        leaseName,
        ownerId: "worker-a",
        ttlMs: 30_000,
      }),
    ).resolves.toBeNull();

    await expectGroupLeaseRow(pools.platform, leaseName, operationLease.ownerId, operationLease.fencingToken);
  });

  it.each(["rebuild-projection-group", "rebuild-context", "retry-blocked-stream"] as const)(
    "requeues %s without reset when the scheduled runner holds the group lease",
    async (operationKind) => {
      const controlPlane = createPostgresPlatformControlPlane(pools.platform);
      const projectionName = "catalog-scope-registry-projection";
      const projectionKey = `${projectionName}:catalog:v1`;
      const leaseName = `projection-group:catalog.${projectionName}`;
      const scheduledLease = await controlPlane.acquireLease({
        leaseName,
        ownerId: "worker-a",
        ttlMs: 30_000,
      });
      expect(scheduledLease).not.toBeNull();
      if (!scheduledLease) throw new Error("Scheduled runner did not acquire the group lease.");

      const reset = vi.fn(async () => undefined);
      const subscriptionRunner = {
        checkpointKey: projectionKey,
        targetContextName: "catalog",
        projectionName,
      };
      const group = {
        targetContextName: "catalog",
        projectionName,
        subscriptionRunners: [subscriptionRunner],
        reset,
      };
      const runtime = {
        mountedContexts: [],
        services: {},
        projectionGroups: [group],
        subscriptionRunners: [subscriptionRunner],
      } as never;
      const operation = await controlPlane.enqueueProjectionOperation({
        operationKind,
        contextName: "catalog",
        ...(operationKind === "rebuild-projection-group" ? { projectionName } : {}),
        ...(operationKind === "retry-blocked-stream" ? { projectionKey, streamId: "catalog.scope-registry" } : {}),
      });
      const [runner] = collectProjectionOperationRunners(runtime, {
        controlPlane,
        leaseAcquireTimeoutMs: 0,
        maxAttempts: 5,
      });

      await expect(runner.runOnce({ ownerId: "worker-a" })).rejects.toThrow(/lease .* already active/);
      const persisted = await controlPlane.getProjectionOperation(operation.operationId);
      expect(persisted?.state).toBe("queued");
      expect(persisted?.error?.message).toMatch(/lease .* already active/);
      expect(reset).not.toHaveBeenCalled();

      await expectGroupLeaseRow(pools.platform, leaseName, scheduledLease.ownerId, scheduledLease.fencingToken);
    },
  );

  it("uses the real operation runner owner while the scheduled runner contends", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const projectionKey = "catalog-scope-registry-projection:catalog:v1";
    const leaseName = "projection-group:catalog.catalog-scope-registry-projection";
    const gate = testGate();
    let holderOperationId: string | undefined;
    const retryBlockedStream = vi.fn(async (streamId: string, context?: { operationId?: string }) => {
      if (context?.operationId === holderOperationId) {
        gate.enter();
        await gate.promise;
        return {
          projectionKey,
          streamId,
          state: "resolved" as const,
          inspectedEvents: 1,
          appliedEvents: 1,
          errorMessage: null,
        };
      }
      throw new Error("contending operation must not invoke its fixture");
    });
    const subscriptionRunner = {
      subscriptionName: "catalog.scope-registry",
      targetContextName: "catalog",
      sourceContextName: "catalog",
      projectionName: "catalog-scope-registry-projection",
      subscriptionVersion: 1,
      checkpointKey: projectionKey,
      order: 1,
      retryBlockedStream,
    };
    const group = {
      targetContextName: "catalog",
      projectionName: "catalog-scope-registry-projection",
      subscriptionRunners: [subscriptionRunner],
    };
    const runtime = {
      mountedContexts: [],
      services: {},
      projectionGroups: [group],
      subscriptionRunners: [subscriptionRunner],
    } as never;
    const operation = await controlPlane.enqueueProjectionOperation({
      operationKind: "retry-blocked-stream",
      contextName: "catalog",
      projectionKey,
      streamId: "catalog.scope-registry",
    });
    holderOperationId = operation.operationId;
    const [holderRunner] = collectProjectionOperationRunners(runtime, {
      controlPlane,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 5_000,
      leaseAcquireTimeoutMs: 0,
    });

    const holderRun = holderRunner.runOnce({ ownerId: "worker-a" });
    await gate.entered;
    const holderLease = await pools.platform.query<{ owner_id: string; fencing_token: string }>(
      `SELECT owner_id, fencing_token::text FROM platform_control_leases WHERE lease_name = $1`,
      [leaseName],
    );
    expect(holderLease.rows).toHaveLength(1);
    const holderToken = holderLease.rows[0]!.fencing_token;
    await expect(controlPlane.acquireLease({ leaseName, ownerId: "worker-a", ttlMs: 30_000 })).resolves.toBeNull();
    await expectGroupLeaseRow(pools.platform, leaseName, "worker-a:projection-operations", holderToken);

    gate.resolve();
    await expect(holderRun).resolves.toMatchObject({ processed: 1 });
    await expect(
      pools.platform.query("SELECT 1 FROM platform_control_leases WHERE lease_name = $1", [leaseName]),
    ).resolves.toMatchObject({ rows: [] });
  });

  it("keeps two real operation runners from fencing each other", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const projectionKey = "catalog-scope-registry-projection:catalog:v1";
    const leaseName = "projection-group:catalog.catalog-scope-registry-projection";
    const gate = testGate();
    let holderOperationId: string | undefined;
    let contenderInvoked = false;
    const retryBlockedStream = vi.fn(async (streamId: string, context?: { operationId?: string }) => {
      if (context?.operationId === holderOperationId) {
        gate.enter();
        await gate.promise;
        return {
          projectionKey,
          streamId,
          state: "resolved" as const,
          inspectedEvents: 1,
          appliedEvents: 1,
          errorMessage: null,
        };
      }
      contenderInvoked = true;
      throw new Error("contending operation must not invoke its fixture");
    });
    const subscriptionRunner = {
      subscriptionName: "catalog.scope-registry",
      targetContextName: "catalog",
      sourceContextName: "catalog",
      projectionName: "catalog-scope-registry-projection",
      subscriptionVersion: 1,
      checkpointKey: projectionKey,
      order: 1,
      retryBlockedStream,
    };
    const group = {
      targetContextName: "catalog",
      projectionName: "catalog-scope-registry-projection",
      subscriptionRunners: [subscriptionRunner],
    };
    const runtime = {
      mountedContexts: [],
      services: {},
      projectionGroups: [group],
      subscriptionRunners: [subscriptionRunner],
    } as never;
    const first = await controlPlane.enqueueProjectionOperation({
      operationKind: "retry-blocked-stream",
      contextName: "catalog",
      projectionKey,
      streamId: "catalog.scope-registry.first",
    });
    holderOperationId = first.operationId;
    const second = await controlPlane.enqueueProjectionOperation({
      operationKind: "retry-blocked-stream",
      contextName: "catalog",
      projectionKey,
      streamId: "catalog.scope-registry.second",
    });
    const [holderRunner, contenderRunner] = collectProjectionOperationRunners(runtime, {
      controlPlane,
      runnerCount: 2,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 5_000,
      leaseAcquireTimeoutMs: 0,
      maxAttempts: 5,
    });

    const holderRun = holderRunner.runOnce({ ownerId: "worker-a" });
    await gate.entered;
    const holderLease = await pools.platform.query<{ owner_id: string; fencing_token: string }>(
      `SELECT owner_id, fencing_token::text FROM platform_control_leases WHERE lease_name = $1`,
      [leaseName],
    );
    expect(holderLease.rows).toHaveLength(1);
    const holderToken = holderLease.rows[0]!.fencing_token;
    await expect(contenderRunner.runOnce({ ownerId: "worker-a" })).rejects.toThrow(/lease .* already active/);
    expect(contenderInvoked).toBe(false);
    await expect(controlPlane.getProjectionOperation(second.operationId)).resolves.toMatchObject({
      state: "queued",
      error: { message: expect.stringMatching(/lease .* already active/) },
    });
    await expectGroupLeaseRow(pools.platform, leaseName, "worker-a:projection-operations", holderToken);

    gate.resolve();
    await expect(holderRun).resolves.toMatchObject({ processed: 1 });
  });

  it("rejects a displaced holder checkpoint with the stale fencing token", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const leaseName = "projection-group:catalog.catalog-scope-registry-projection";
    const subscription = {
      projectionName: "catalog-scope-registry-projection",
      sourceContextName: "catalog",
      subscriptionVersion: 1,
    };
    const firstLease = await controlPlane.acquireLease({
      leaseName,
      ownerId: "worker-a:projection-operations",
      ttlMs: 200,
    });
    expect(firstLease).not.toBeNull();
    if (!firstLease) throw new Error("First lease was not acquired.");
    const firstContext = { ownerId: firstLease.ownerId, fencingToken: firstLease.fencingToken };
    await saveSubscriptionCheckpoint(pools.platform, subscription, "10" as never, firstContext);
    await pools.platform.query(
      `UPDATE platform_control_leases SET expires_at = now() - interval '1 second' WHERE lease_name = $1`,
      [leaseName],
    );
    const displacedLease = await controlPlane.acquireLease({ leaseName, ownerId: "worker-a", ttlMs: 30_000 });
    expect(displacedLease).not.toBeNull();
    if (!displacedLease) throw new Error("Displaced holder did not acquire the lease.");
    expect(BigInt(displacedLease.fencingToken)).toBeGreaterThan(BigInt(firstLease.fencingToken));
    await saveSubscriptionCheckpoint(pools.platform, subscription, "20" as never, {
      ownerId: displacedLease.ownerId,
      fencingToken: displacedLease.fencingToken,
    });

    await expect(saveSubscriptionCheckpoint(pools.platform, subscription, "30" as never, firstContext)).rejects.toThrow(
      /rejected stale lease fencing token/,
    );
    await expect(
      pools.platform.query<{
        last_global_position: string;
        lease_owner_id: string;
        lease_fencing_token: string;
      }>(
        `SELECT last_global_position::text, lease_owner_id, lease_fencing_token::text
         FROM event_subscription_checkpoints WHERE checkpoint_key = $1`,
        ["catalog-scope-registry-projection:catalog:v1"],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          last_global_position: "20",
          lease_owner_id: displacedLease.ownerId,
          lease_fencing_token: displacedLease.fencingToken,
        },
      ],
    });
  });

  it("keeps a long rebuild drain on one operation lease while the scheduled loop polls", async () => {
    const projectionName = "long-drain-projection";
    const projectionKey = `${projectionName}:catalog:v1`;
    const leaseName = `projection-group:catalog.${projectionName}`;
    const gate = testGate();
    let handlerEnteredAt = 0;
    const module = defineBoundedContextModule({
      manifest: {
        contextName: "catalog",
        apiBasePath: "/catalog",
        streamPrefix: "catalog.",
        eventSubscriptions: [
          {
            sourceContextName: "catalog",
            projectionName,
            subscriptionVersion: 1,
            projectionHandlerSetNames: [projectionName],
            eventTypes: ["catalog.item.recorded"],
            streamPrefixes: ["catalog."],
          },
        ],
        projectionGroups: [
          {
            projectionName,
            sourceContextNames: ["catalog"],
            ownedTables: ["long_drain_items"],
            resetStrategy: "truncate-owned-tables",
          },
        ],
      },
      schemaSql: "CREATE TABLE long_drain_items (stream_id text PRIMARY KEY, position bigint NOT NULL)",
      createServices: () => ({}),
      buildApis: () => [],
      buildSubscriptions: () => [
        {
          subscriptionName: "catalog.long-drain",
          projectionName,
          sourceContextName: "catalog",
          subscriptionVersion: 1,
          eventTypes: ["catalog.item.recorded"],
          streamPrefixes: ["catalog."],
          handlers: {
            "catalog.item.recorded": async (event, context) => {
              handlerEnteredAt = Date.now();
              gate.enter();
              await gate.promise;
              await context!.db!.query("INSERT INTO long_drain_items (stream_id, position) VALUES ($1, $2::bigint)", [
                event.streamId,
                event.globalPosition,
              ]);
            },
          },
        },
      ],
    });
    await bootstrapContextDatabase(module, pools.platform);
    const mounted = createMountedContextTestRuntime([
      { contextName: "catalog", module, pool: pools.platform, ports: {} },
    ]);
    const mountedGroup = mounted.projectionGroups.find((candidate) => candidate.projectionName === projectionName)!;
    const revisionSyncObservations: Array<Readonly<{ checkpoint: string | null; token: unknown }>> = [];
    const group = {
      ...mountedGroup,
      markRevisionSynced: async (
        token: Parameters<typeof mountedGroup.markRevisionSynced>[0],
        context?: ProjectionRunContext,
      ) => {
        const checkpoint = await pools.platform.query<{ last_global_position: string }>(
          "SELECT last_global_position::text FROM event_subscription_checkpoints WHERE checkpoint_key = $1",
          [projectionKey],
        );
        revisionSyncObservations.push({ checkpoint: checkpoint.rows[0]?.last_global_position ?? null, token });
        return mountedGroup.markRevisionSynced(token, context);
      },
    };
    const runtime = {
      ...mounted,
      projectionGroups: [group],
    } as never;
    const store = createPostgresEventStore({ pool: pools.platform });
    const appended = await store.appendToStream({
      streamId: "catalog.long-drain",
      expectedVersion: "no_stream",
      events: [{ eventType: "catalog.item.recorded", payload: {} }],
      context: {
        tenantId: "tenant_long_drain" as never,
        audit: { performedByUserId: "user_long_drain" as never, forAccountId: "account_long_drain" as never },
      },
    });
    const headPosition = appended.at(-1)!.globalPosition;
    const realControlPlane = createPostgresPlatformControlPlane(pools.platform);
    const acquisitions: Array<Readonly<{ ownerId: string; fencingToken: string | null }>> = [];
    const controlPlane = {
      ...realControlPlane,
      acquireLease: async (input: Parameters<typeof realControlPlane.acquireLease>[0]) => {
        const lease = await realControlPlane.acquireLease(input);
        acquisitions.push({ ownerId: input.ownerId, fencingToken: lease?.fencingToken ?? null });
        return lease;
      },
    };
    const [operationRunner] = collectProjectionOperationRunners(runtime, {
      controlPlane,
      // Outlast the rebuild deadline so this test does not require timely renewal.
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 50,
      claimTtlMs: 3_000,
      leaseAcquireTimeoutMs: 0,
      rebuildOperationTimeoutMs: 10_000,
    });
    const operation = await controlPlane.enqueueProjectionOperation({
      operationKind: "rebuild-projection-group",
      contextName: "catalog",
      projectionName,
    });
    const operationRun = operationRunner.runOnce({ ownerId: "worker-a" });
    let scheduledLoop: ReturnType<typeof createWorkerRunnerLoop> | undefined;
    try {
      await gate.entered;
      const operationAcquire = acquisitions.find((entry) => entry.ownerId === "worker-a:projection-operations");
      expect(operationAcquire?.fencingToken).toEqual(expect.any(String));
      scheduledLoop = createWorkerRunnerLoop({
        workerId: "worker-a",
        controlPlane,
        runners: [createProjectionGroupWorkerRunner(group)],
        maxConcurrentRunners: 1,
        leaseTtlMs: 200,
        leaseRenewIntervalMs: 50,
        pollIntervalMs: 20,
        failureBackoffBaseMs: 10,
        failureBackoffMaxMs: 20,
      });
      scheduledLoop.start();
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(Date.now() - handlerEnteredAt).toBeGreaterThanOrEqual(500);
      expect(
        acquisitions.filter((entry) => entry.ownerId === "worker-a" && entry.fencingToken === null).length,
      ).toBeGreaterThan(0);
      const heldTokens = acquisitions
        .filter((entry) => entry.ownerId === "worker-a:projection-operations" && entry.fencingToken)
        .map((entry) => entry.fencingToken);
      expect(new Set(heldTokens)).toEqual(new Set([operationAcquire!.fencingToken]));
      await expectGroupLeaseRow(pools.platform, leaseName, operationAcquire!.ownerId, operationAcquire!.fencingToken!);

      gate.resolve();
      await expect(operationRun).resolves.toMatchObject({ processed: 1 });
      await expect(controlPlane.getProjectionOperation(operation.operationId)).resolves.toMatchObject({
        state: "succeeded",
        error: null,
      });
      const deadline = Date.now() + 3_000;
      let scheduledAcquire: string | null = null;
      while (Date.now() < deadline && scheduledAcquire === null) {
        const candidate = acquisitions.find((entry) => entry.ownerId === "worker-a" && entry.fencingToken !== null);
        scheduledAcquire = candidate?.fencingToken ?? null;
        if (scheduledAcquire === null) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(scheduledAcquire).not.toBeNull();
      expect(BigInt(scheduledAcquire!)).toBeGreaterThan(BigInt(operationAcquire!.fencingToken!));
      expect(revisionSyncObservations.length).toBeGreaterThan(0);
      expect(revisionSyncObservations.every((observation) => observation.checkpoint === headPosition)).toBe(true);
      const events = await controlPlane.listProjectionOperationEvents(operation.operationId);
      expect(
        events.some(
          (event) =>
            typeof event.operation.error?.message === "string" &&
            event.operation.error.message.includes("rejected stale lease fencing token"),
        ),
      ).toBe(false);
    } finally {
      gate.resolve();
      await operationRun.catch(() => undefined);
      if (scheduledLoop) await scheduledLoop.stop();
    }
  });

  it("charges projection operation attempts at claim time, backs off reclaims, and quarantines at the cap", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const enqueued = await controlPlane.enqueueProjectionOperation({
      operationKind: "retry-blocked-stream",
      contextName: "discovery",
      projectionKey: "discovery-item-detail-projection:catalog:v2",
      streamId: "stream_poison",
    });

    const claimed = await controlPlane.claimProjectionOperation({
      ownerId: "worker_a",
      claimTtlMs: 30_000,
      maxAttempts: 2,
    });
    expect(claimed?.operationId).toBe(enqueued.operationId);
    expect(claimed?.attemptCount).toBe(1);

    // Simulate a worker that died without a terminal write: the claim expires
    // but the backoff horizon set at claim time still blocks a hot reclaim.
    await pools.platform.query(
      `UPDATE platform_projection_operations
       SET claimed_until = now() - interval '1 second'
       WHERE operation_id = $1`,
      [enqueued.operationId],
    );
    await expect(
      controlPlane.claimProjectionOperation({ ownerId: "worker_b", claimTtlMs: 30_000, maxAttempts: 2 }),
    ).resolves.toBeNull();

    await pools.platform.query(
      `UPDATE platform_projection_operations
       SET next_eligible_at = now() - interval '1 second'
       WHERE operation_id = $1`,
      [enqueued.operationId],
    );
    const reclaimed = await controlPlane.claimProjectionOperation({
      ownerId: "worker_b",
      claimTtlMs: 30_000,
      maxAttempts: 2,
    });
    expect(reclaimed?.operationId).toBe(enqueued.operationId);
    expect(reclaimed?.attemptCount).toBe(2);
    expect(reclaimed?.startedAt).toBe(claimed?.startedAt);

    // Second death: the attempt budget is exhausted, so the sweep dead-letters
    // the operation instead of reclaiming it forever.
    await pools.platform.query(
      `UPDATE platform_projection_operations
       SET claimed_until = now() - interval '1 second',
           next_eligible_at = now() - interval '1 second'
       WHERE operation_id = $1`,
      [enqueued.operationId],
    );
    await expect(
      controlPlane.claimProjectionOperation({ ownerId: "worker_c", claimTtlMs: 30_000, maxAttempts: 2 }),
    ).resolves.toBeNull();

    const quarantined = await controlPlane.getProjectionOperation(enqueued.operationId);
    expect(quarantined?.state).toBe("failed");
    expect(quarantined?.error).toMatchObject({ code: "attempts_exhausted" });
    expect(quarantined?.completedAt).not.toBeNull();
  });

  it("requeues a retryable projection operation failure with backoff so younger operations proceed", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const head = await controlPlane.enqueueProjectionOperation({
      operationKind: "retry-blocked-stream",
      contextName: "discovery",
      projectionKey: "discovery-search-item-projection:catalog:v5",
      streamId: "stream_head",
    });
    const younger = await controlPlane.enqueueProjectionOperation({
      operationKind: "retry-blocked-stream",
      contextName: "identity",
      projectionKey: "identity-consent-projection:identity:v1",
      streamId: "stream_younger",
    });

    const claimed = await controlPlane.claimProjectionOperation({ ownerId: "worker_a", claimTtlMs: 30_000 });
    expect(claimed?.operationId).toBe(head.operationId);

    await expect(
      controlPlane.failProjectionOperation({
        operationId: head.operationId,
        ownerId: "worker_a",
        fencingToken: claimed?.claimFencingToken ?? "0",
        error: { message: "Projection runner lease 'projection-group:x' is already active." },
        retryable: true,
      }),
    ).resolves.toBe(true);

    const requeued = await controlPlane.getProjectionOperation(head.operationId);
    expect(requeued?.state).toBe("queued");
    expect(requeued?.claimOwnerId).toBeNull();
    expect(new Date(requeued?.nextEligibleAt ?? 0).getTime()).toBeGreaterThan(Date.now());
    expect(requeued?.error).toMatchObject({
      message: "Projection runner lease 'projection-group:x' is already active.",
    });

    // The requeued head operation is parked behind its backoff, so the
    // younger operation is claimable instead of starving behind it.
    const next = await controlPlane.claimProjectionOperation({ ownerId: "worker_a", claimTtlMs: 30_000 });
    expect(next?.operationId).toBe(younger.operationId);
  });

  it("answers a projection operation that is still under way instead of adding another", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const retry = {
      operationKind: "retry-blocked-stream",
      contextName: "discovery",
      projectionKey: "discovery-item-detail-projection:catalog:v2",
      streamId: "stream_asked_twice",
      requestedByUserId: "user_1",
    } as const;
    const asked = await Promise.all(
      ["user_1", "user_2", "user_1", "user_3"].map((requestedByUserId) =>
        controlPlane.enqueueProjectionOperation({ ...retry, requestedByUserId }),
      ),
    );
    const { operationId } = asked[0]!;
    expect(asked.map((operation) => operation.operationId)).toEqual(asked.map(() => operationId));
    await expect(controlPlane.listProjectionOperationEvents(operationId)).resolves.toHaveLength(1);

    const others = await Promise.all([
      controlPlane.enqueueProjectionOperation({ ...retry, streamId: "stream_another" }),
      controlPlane.enqueueProjectionOperation({ ...retry, contextName: "identity" }),
      controlPlane.enqueueProjectionOperation({ operationKind: "rebuild-context", contextName: "discovery" }),
      controlPlane.enqueueProjectionOperation({
        operationKind: "rebuild-projection-group",
        contextName: "discovery",
        projectionName: "discovery-item-detail-projection",
      }),
    ]);
    expect(new Set([operationId, ...others.map((operation) => operation.operationId)]).size).toBe(5);

    const claimed = await controlPlane.claimProjectionOperation({ ownerId: "worker_a", claimTtlMs: 30_000 });
    expect(claimed?.operationId).toBe(operationId);
    await expect(controlPlane.enqueueProjectionOperation(retry)).resolves.toMatchObject({
      operationId,
      state: "running",
    });

    await expect(controlPlane.cancelProjectionOperation({ operationId })).resolves.toBe(true);
    const afterCancel = await controlPlane.enqueueProjectionOperation(retry);
    expect(afterCancel).toMatchObject({ state: "queued" });
    expect(afterCancel.operationId).not.toBe(operationId);
  });

  it("hands a stopped worker's projection operation back at once, fenced and without using an attempt", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const { operationId } = await controlPlane.enqueueProjectionOperation({
      operationKind: "rebuild-context",
      contextName: "discovery",
    });
    const claim = (ownerId: string) =>
      controlPlane.claimProjectionOperation({ ownerId, claimTtlMs: 30_000, maxAttempts: 2 });

    // More stops than the attempt limit: none of them may use the limit up.
    let previousToken = 0n;
    for (const ownerId of ["worker_a", "worker_b", "worker_c"]) {
      const claimed = await claim(ownerId);
      expect(claimed).toMatchObject({ operationId, attemptCount: 1 });
      const fencingToken = claimed?.claimFencingToken ?? "0";
      expect(BigInt(fencingToken)).toBeGreaterThan(previousToken);
      previousToken = BigInt(fencingToken);
      const handBack = {
        operationId,
        ownerId,
        fencingToken,
        error: { message: "The worker is stopping." },
        retryable: true,
        refundAttempt: true,
      };
      await expect(controlPlane.failProjectionOperation(handBack)).resolves.toBe(true);
      await expect(controlPlane.getProjectionOperation(operationId)).resolves.toMatchObject({
        state: "queued",
        attemptCount: 0,
        claimOwnerId: null,
        completedAt: null,
      });
      // The old claim can neither refund twice nor finish the operation.
      await expect(controlPlane.failProjectionOperation(handBack)).resolves.toBe(false);
      await expect(
        controlPlane.completeProjectionOperation({ operationId, ownerId, fencingToken, result: {} }),
      ).resolves.toBe(false);
    }

    // Failures that are charged still reach the limit.
    for (const attemptCount of [1, 2]) {
      const claimed = await claim("worker_d");
      expect(claimed).toMatchObject({ operationId, attemptCount });
      await expect(
        controlPlane.failProjectionOperation({
          operationId,
          ownerId: "worker_d",
          fencingToken: claimed?.claimFencingToken ?? "0",
          error: { message: "Connection terminated unexpectedly" },
          retryable: true,
        }),
      ).resolves.toBe(true);
      await pools.platform.query(
        `UPDATE platform_projection_operations
         SET next_eligible_at = now() - interval '1 second'
         WHERE operation_id = $1`,
        [operationId],
      );
    }
    await expect(claim("worker_e")).resolves.toBeNull();
    await expect(controlPlane.getProjectionOperation(operationId)).resolves.toMatchObject({
      state: "failed",
      attemptCount: 2,
      error: { code: "attempts_exhausted" },
    });
  });

  it("cancels an operation handed back after its cancel was requested instead of queueing it again", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const { operationId } = await controlPlane.enqueueProjectionOperation({
      operationKind: "rebuild-context",
      contextName: "discovery",
    });
    const claimed = await controlPlane.claimProjectionOperation({ ownerId: "worker_a", claimTtlMs: 30_000 });
    await expect(controlPlane.cancelProjectionOperation({ operationId })).resolves.toBe(true);

    await expect(
      controlPlane.failProjectionOperation({
        operationId,
        ownerId: "worker_a",
        fencingToken: claimed?.claimFencingToken ?? "0",
        error: { message: "The worker is stopping." },
        retryable: true,
        refundAttempt: true,
      }),
    ).resolves.toBe(true);

    const cancelled = await controlPlane.getProjectionOperation(operationId);
    expect(cancelled?.state).toBe("cancelled");
    expect(cancelled?.completedAt).not.toBeNull();
    await expect(
      controlPlane.claimProjectionOperation({ ownerId: "worker_b", claimTtlMs: 30_000 }),
    ).resolves.toBeNull();
  });

  it("reclaims a ghost running operation whose claim expiry was cleared", async () => {
    // Issue #4496 ghost shape observed on staging: state='running',
    // attempt_count=0, an old started_at, and no claim expiry. Both the
    // reclaim and dead-letter sweeps compare `claimed_until <= now()`, which
    // is NULL for this row, so without the explicit NULL arm the ghost is
    // invisible forever while every younger operation queues behind it.
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const ghost = await controlPlane.enqueueProjectionOperation({
      operationKind: "retry-blocked-stream",
      contextName: "discovery",
      projectionKey: "discovery-item-detail-projection:catalog:v2",
      streamId: "stream_ghost",
    });
    await pools.platform.query(
      `UPDATE platform_projection_operations
       SET state = 'running',
           claim_owner_id = 'pod_dead',
           claim_fencing_token = 1,
           claimed_until = NULL,
           attempt_count = 0,
           next_eligible_at = now() - interval '1 hour',
           requested_at = now() - interval '5 hours',
           started_at = now() - interval '4 hours',
           updated_at = now() - interval '4 hours'
       WHERE operation_id = $1`,
      [ghost.operationId],
    );
    const younger = await controlPlane.enqueueProjectionOperation({
      operationKind: "retry-blocked-stream",
      contextName: "discovery",
      projectionKey: "discovery-search-item-projection:catalog:v5",
      streamId: "stream_younger",
    });

    const reclaimed = await controlPlane.claimProjectionOperation({ ownerId: "worker_b", claimTtlMs: 30_000 });
    expect(reclaimed?.operationId).toBe(ghost.operationId);
    expect(reclaimed?.state).toBe("running");
    expect(reclaimed?.attemptCount).toBe(1);
    expect(reclaimed?.claimOwnerId).toBe("worker_b");
    expect(reclaimed?.claimedUntil).not.toBeNull();

    const next = await controlPlane.claimProjectionOperation({ ownerId: "worker_b", claimTtlMs: 30_000 });
    expect(next?.operationId).toBe(younger.operationId);
  });

  it("dead-letters a ghost running operation that already exhausted its attempts", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const ghost = await controlPlane.enqueueProjectionOperation({
      operationKind: "retry-blocked-stream",
      contextName: "discovery",
      projectionKey: "discovery-item-detail-projection:catalog:v2",
      streamId: "stream_ghost_exhausted",
    });
    await pools.platform.query(
      `UPDATE platform_projection_operations
       SET state = 'running',
           claim_owner_id = 'pod_dead',
           claim_fencing_token = 5,
           claimed_until = NULL,
           attempt_count = 5,
           next_eligible_at = now() - interval '1 hour',
           started_at = now() - interval '4 hours',
           updated_at = now() - interval '4 hours'
       WHERE operation_id = $1`,
      [ghost.operationId],
    );

    await expect(
      controlPlane.claimProjectionOperation({ ownerId: "worker_b", claimTtlMs: 30_000, maxAttempts: 5 }),
    ).resolves.toBeNull();

    const quarantined = await controlPlane.getProjectionOperation(ghost.operationId);
    expect(quarantined?.state).toBe("failed");
    expect(quarantined?.error).toMatchObject({ code: "attempts_exhausted" });
    expect(quarantined?.claimOwnerId).toBeNull();
    expect(quarantined?.completedAt).not.toBeNull();
  });

  it("never reaps or reclaims an actively claimed running operation", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const enqueued = await controlPlane.enqueueProjectionOperation({
      operationKind: "retry-blocked-stream",
      contextName: "discovery",
      projectionKey: "discovery-item-detail-projection:catalog:v2",
      streamId: "stream_live",
    });
    const claimed = await controlPlane.claimProjectionOperation({ ownerId: "worker_a", claimTtlMs: 60_000 });
    expect(claimed?.operationId).toBe(enqueued.operationId);

    await expect(reapStaleProjectionOperations(pools.platform)).resolves.toBe(0);
    await expect(
      controlPlane.claimProjectionOperation({ ownerId: "worker_b", claimTtlMs: 60_000 }),
    ).resolves.toBeNull();

    const untouched = await controlPlane.getProjectionOperation(enqueued.operationId);
    expect(untouched?.state).toBe("running");
    expect(untouched?.claimOwnerId).toBe("worker_a");
    expect(untouched?.attemptCount).toBe(1);
  });

  it("converges existing ghost operations at control-plane bootstrap without manual SQL", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const seedOperation = async (streamId: string) =>
      controlPlane.enqueueProjectionOperation({
        operationKind: "retry-blocked-stream",
        contextName: "discovery",
        projectionKey: "discovery-item-detail-projection:catalog:v2",
        streamId,
      });

    // A genuinely live claim must survive bootstrap untouched. Claim it
    // before seeding the ghost shapes so the claim deterministically picks it.
    const live = await seedOperation("stream_live_bootstrap");
    const liveClaim = await controlPlane.claimProjectionOperation({
      ownerId: "worker_live",
      claimTtlMs: 120_000,
      operationKinds: ["retry-blocked-stream"],
    });
    expect(liveClaim?.operationId).toBe(live.operationId);

    // The staging #4496 ghost: running, cleared claim expiry, zero attempts.
    const ghost = await seedOperation("stream_ghost_bootstrap");
    await pools.platform.query(
      `UPDATE platform_projection_operations
       SET state = 'running',
           claim_owner_id = 'pod_dead',
           claim_fencing_token = 1,
           claimed_until = NULL,
           attempt_count = 0,
           started_at = now() - interval '4 hours',
           updated_at = now() - interval '4 hours'
       WHERE operation_id = $1`,
      [ghost.operationId],
    );
    // A worker died after claiming: the claim expiry lapsed hours ago.
    const expired = await seedOperation("stream_expired_bootstrap");
    await pools.platform.query(
      `UPDATE platform_projection_operations
       SET state = 'running',
           claim_owner_id = 'pod_dead',
           claim_fencing_token = 1,
           claimed_until = now() - interval '3 hours',
           attempt_count = 1,
           started_at = now() - interval '3 hours',
           updated_at = now() - interval '3 hours'
       WHERE operation_id = $1`,
      [expired.operationId],
    );
    // A cancel request that lost its executor must terminate, not requeue.
    const cancelRequested = await seedOperation("stream_cancel_bootstrap");
    await pools.platform.query(
      `UPDATE platform_projection_operations
       SET state = 'cancel_requested',
           claim_owner_id = 'pod_dead',
           claim_fencing_token = 1,
           claimed_until = NULL,
           attempt_count = 1,
           started_at = now() - interval '2 hours',
           updated_at = now() - interval '2 hours'
       WHERE operation_id = $1`,
      [cancelRequested.operationId],
    );
    await bootstrapPlatformControlPlane(pools.platform);

    const reapedGhost = await controlPlane.getProjectionOperation(ghost.operationId);
    expect(reapedGhost?.state).toBe("queued");
    expect(reapedGhost?.attemptCount).toBe(1);
    expect(reapedGhost?.claimOwnerId).toBeNull();
    expect(reapedGhost?.claimedUntil).toBeNull();
    expect(reapedGhost?.error).toMatchObject({ code: "stale_claim_reaped" });
    expect(new Date(reapedGhost?.nextEligibleAt ?? 0).getTime()).toBeGreaterThan(Date.now());

    const reapedExpired = await controlPlane.getProjectionOperation(expired.operationId);
    expect(reapedExpired?.state).toBe("queued");
    expect(reapedExpired?.attemptCount).toBe(2);
    expect(reapedExpired?.claimOwnerId).toBeNull();

    const terminatedCancel = await controlPlane.getProjectionOperation(cancelRequested.operationId);
    expect(terminatedCancel?.state).toBe("cancelled");
    expect(terminatedCancel?.completedAt).not.toBeNull();

    const untouchedLive = await controlPlane.getProjectionOperation(live.operationId);
    expect(untouchedLive?.state).toBe("running");
    expect(untouchedLive?.claimOwnerId).toBe("worker_live");
    expect(untouchedLive?.attemptCount).toBe(1);

    // The reap publishes status events so operators watching the operation
    // observe the transition instead of a silent state jump.
    const ghostEvents = await controlPlane.listProjectionOperationEvents(ghost.operationId);
    expect(ghostEvents.length).toBeGreaterThanOrEqual(2);
    expect(ghostEvents.at(-1)?.operation.state).toBe("queued");
  });

  it("lets only one scheduled runner claimant advance the cadence row", async () => {
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);

    const claims = await Promise.all([
      controlPlane.claimScheduledRunner({ runnerName: "catalog-sync", intervalMs: 60_000 }),
      controlPlane.claimScheduledRunner({ runnerName: "catalog-sync", intervalMs: 60_000 }),
    ]);

    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it("reserves UCP idempotency keys before execution under concurrent callers", async () => {
    const store = createPostgresUcpIdempotencyStore<Readonly<{ ok: boolean }>>(pools.platform);
    const createdAt = new Date().toISOString();

    const reservations = await Promise.all([
      store.reserve({
        key: "complete_checkout:buyer:key_1",
        requestHash: "hash_a",
        createdAt,
      }),
      store.reserve({
        key: "complete_checkout:buyer:key_1",
        requestHash: "hash_a",
        createdAt,
      }),
    ]);

    expect(reservations.map((reservation) => reservation.outcome).sort()).toEqual(["pending", "reserved"]);
    const reserved = reservations.find((reservation) => reservation.outcome === "reserved");
    expect(reserved?.record.status).toBe("pending");

    await store.complete({ ...reserved!.record, response: { ok: true } });
    await expect(
      store.reserve({
        key: "complete_checkout:buyer:key_1",
        requestHash: "hash_a",
        createdAt: new Date().toISOString(),
      }),
    ).resolves.toMatchObject({ outcome: "completed", record: { response: { ok: true } } });
    await expect(
      store.reserve({
        key: "complete_checkout:buyer:key_1",
        requestHash: "hash_b",
        createdAt: new Date().toISOString(),
      }),
    ).resolves.toMatchObject({ outcome: "conflict" });
  });

  it("upgrades a pre-existing operations table missing the retry columns without failing bootstrap", async () => {
    // Reproduces issue #4599's staging bootstrap failure: the table already exists
    // from a prior deploy (so CREATE TABLE IF NOT EXISTS is a no-op) and is missing
    // attempt_count / next_eligible_at, yet holds terminal, queued, and ghost-running
    // rows. Re-applying the schema SQL must add the columns and build the claimable
    // index instead of raising 42703 ("column next_eligible_at does not exist").
    await pools.platform.query(`
      DROP TABLE IF EXISTS platform_projection_operation_events CASCADE;
      DROP TABLE IF EXISTS platform_projection_operations CASCADE;
      CREATE TABLE platform_projection_operations (
        operation_id text PRIMARY KEY,
        operation_kind text NOT NULL,
        state text NOT NULL,
        context_name text NOT NULL,
        projection_name text NULL,
        projection_key text NULL,
        stream_id text NULL,
        requested_by_user_id text NULL,
        requested_by_account_id text NULL,
        claim_owner_id text NULL,
        claim_fencing_token bigint NULL,
        claimed_until timestamptz NULL,
        event_sequence integer NOT NULL DEFAULT 0,
        progress jsonb NOT NULL DEFAULT '{}'::jsonb,
        result jsonb NULL,
        error jsonb NULL,
        requested_at timestamptz NOT NULL,
        started_at timestamptz NULL,
        updated_at timestamptz NOT NULL,
        completed_at timestamptz NULL
      );
      INSERT INTO platform_projection_operations
        (operation_id, operation_kind, state, context_name, requested_at, updated_at, started_at)
      VALUES
        ('op_failed', 'rebuild-context', 'failed', 'catalog', now() - interval '2 hours', now(), NULL),
        ('op_queued', 'rebuild-context', 'queued', 'catalog', now() - interval '1 hour', now(), NULL),
        ('op_ghost', 'rebuild-projection-group', 'running', 'catalog', now() - interval '3 hours', now(), now() - interval '3 hours');
    `);

    const upgradedAtOrAfter = new Date();
    await expect(pools.platform.query(platformControlPlaneSchemaSql)).resolves.toBeDefined();

    const rows = await pools.platform.query(
      `SELECT operation_id, attempt_count, next_eligible_at
       FROM platform_projection_operations
       ORDER BY operation_id`,
    );
    expect(rows.rows).toHaveLength(3);
    for (const row of rows.rows as unknown as ReadonlyArray<{
      attempt_count: number;
      next_eligible_at: Date;
    }>) {
      // Existing rows converge on a full attempt budget (0) and an immediate horizon
      // so queued/ghost operations become claimable right away.
      expect(Number(row.attempt_count)).toBe(0);
      expect(new Date(row.next_eligible_at).getTime()).toBeLessThanOrEqual(upgradedAtOrAfter.getTime() + 1_000);
    }

    const claimableIndex = await pools.platform.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'platform_projection_operations_claimable_idx'`,
    );
    expect(claimableIndex.rowCount).toBe(1);

    // The upgraded ghost row (running, no claim expiry) must actually be
    // claimable on the executor's first pass — before the NULL-claim arm it
    // matched neither the reclaim nor the dead-letter sweep and sat `running`
    // forever (issue #4496 ghost operations).
    const controlPlane = createPostgresPlatformControlPlane(pools.platform);
    const reclaimedGhost = await controlPlane.claimProjectionOperation({ ownerId: "worker_a", claimTtlMs: 30_000 });
    expect(reclaimedGhost?.operationId).toBe("op_ghost");
    expect(reclaimedGhost?.state).toBe("running");
    expect(reclaimedGhost?.attemptCount).toBe(1);
    expect(reclaimedGhost?.claimedUntil).not.toBeNull();
  });

  it("coalesces concurrent wake enqueues at the greatest required position", async () => {
    await pools.platform.query(platformWorkSignalStoreSchemaSql);
    const store = createPostgresWorkSignalStore(pools.platform);
    const commonIntent = {
      sourceContextName: "catalog",
      targetContextName: "checkout",
      projectionName: "checkout-session-projection",
      checkpointKey: "checkout.session-projection:catalog:v1",
      priorityLane: "hot" as const,
      origin: "relay" as const,
    };

    await Promise.all([
      store.enqueueProjectionWakeIntent({
        ...commonIntent,
        requiredPosition: 41n,
        requiredCursor: "catalog:41",
      }),
      store.enqueueProjectionWakeIntent({
        ...commonIntent,
        requiredPosition: 73n,
        requiredCursor: "catalog:73",
      }),
    ]);

    const persisted = await pools.platform.query(
      `SELECT count(*)::integer AS row_count,
              min(required_position)::text AS required_position,
              min(required_cursor) AS required_cursor
       FROM platform_projection_wake_intents`,
    );
    expect(persisted.rows[0]).toMatchObject({
      row_count: 1,
      required_position: "73",
      required_cursor: "catalog:73",
    });
  });

  it("satisfies checkpoint waiters exactly at the ready-position boundary", async () => {
    await pools.platform.query(platformWorkSignalStoreSchemaSql);
    const store = createPostgresWorkSignalStore(pools.platform);
    const commonWaiter = {
      checkpointKey: "checkout.session-projection:catalog:v1",
      sourceContextName: "catalog",
      targetContextName: "checkout",
      projectionName: "checkout-session-projection",
      origin: "api-wait" as const,
    };

    await store.addCheckpointWaiter({
      ...commonWaiter,
      waiterId: "waiter_at_boundary_before_ready",
      requiredPosition: 42n,
    });
    await store.addCheckpointWaiter({
      ...commonWaiter,
      waiterId: "waiter_above_boundary_before_ready",
      requiredPosition: 43n,
    });
    await store.recordCheckpointReady({
      checkpointKey: commonWaiter.checkpointKey,
      sourceContextName: commonWaiter.sourceContextName,
      targetContextName: commonWaiter.targetContextName,
      projectionName: commonWaiter.projectionName,
      readyPosition: 42n,
      readyCursor: "catalog:42",
    });

    const atBoundaryAfterReady = await store.addCheckpointWaiter({
      ...commonWaiter,
      waiterId: "waiter_at_boundary_after_ready",
      requiredPosition: 42n,
    });
    const aboveBoundaryAfterReady = await store.addCheckpointWaiter({
      ...commonWaiter,
      waiterId: "waiter_above_boundary_after_ready",
      requiredPosition: 43n,
    });
    const persisted = await pools.platform.query(
      `SELECT waiter_id, satisfied_at IS NOT NULL AS satisfied
       FROM platform_projection_checkpoint_waiters
       ORDER BY waiter_id`,
    );

    expect(atBoundaryAfterReady.satisfiedAt).not.toBeNull();
    expect(aboveBoundaryAfterReady.satisfiedAt).toBeNull();
    expect(persisted.rows).toEqual([
      { waiter_id: "waiter_above_boundary_after_ready", satisfied: false },
      { waiter_id: "waiter_above_boundary_before_ready", satisfied: false },
      { waiter_id: "waiter_at_boundary_after_ready", satisfied: true },
      { waiter_id: "waiter_at_boundary_before_ready", satisfied: true },
    ]);
  });

  it("lets only one concurrent wake claimer win a fencing token for an eligible hot-lane intent", async () => {
    await pools.platform.query(platformWorkSignalStoreSchemaSql);
    const store = createPostgresWorkSignalStore(pools.platform);
    const intent = await store.enqueueProjectionWakeIntent({
      sourceContextName: "checkout",
      targetContextName: "checkout",
      projectionName: "checkout-session-projection",
      checkpointKey: "checkout.session-projection:checkout:v1",
      requiredPosition: 7n,
      priorityLane: "hot",
      origin: "relay",
    });

    // Hold two physical clients before starting either statement so both
    // claim queries race the same eligible row instead of pool scheduling
    // accidentally serializing the regression.
    const clientA = await pools.platform.connect();
    const clientB = await pools.platform.connect();
    try {
      const storeA = createPostgresWorkSignalStore(clientA);
      const storeB = createPostgresWorkSignalStore(clientB);
      const claims = await Promise.all([
        storeA.claimNextProjectionWakeIntent({
          claimOwnerId: "worker-a:projection-wake-scheduler.hot.lane-1",
          claimTtlMs: 60_000,
          priorityLanes: ["hot"],
          targetContextNames: ["checkout"],
        }),
        storeB.claimNextProjectionWakeIntent({
          claimOwnerId: "worker-b:projection-wake-scheduler.hot.lane-1",
          claimTtlMs: 60_000,
          priorityLanes: ["hot"],
          targetContextNames: ["checkout"],
        }),
      ]);

      const [claim] = claims.filter((candidate) => candidate !== null);
      expect(claims.filter((candidate) => candidate !== null)).toHaveLength(1);
      expect(claim?.wakeIntentId).toBe(intent.wakeIntentId);
      expect(claim?.attemptCount).toBe(1);
      expect(claim?.claimFencingToken).toBe(1n);

      await expect(
        store.completeProjectionWakeIntent({
          wakeIntentId: intent.wakeIntentId,
          claimOwnerId: claim!.claimOwnerId!,
          claimFencingToken: claim!.claimFencingToken!,
        }),
      ).resolves.toBe("completed");
    } finally {
      clientA.release();
      clientB.release();
    }

    await expect(
      store.claimNextProjectionWakeIntent({
        claimOwnerId: "worker-c:projection-wake-scheduler.hot.lane-1",
        claimTtlMs: 60_000,
        priorityLanes: ["hot"],
        targetContextNames: ["checkout"],
      }),
    ).resolves.toBeNull();

    const persisted = await pools.platform.query(
      "SELECT state, attempt_count, claim_fencing_token::text FROM platform_projection_wake_intents WHERE wake_intent_id = $1",
      [intent.wakeIntentId],
    );
    expect(persisted.rows[0]).toMatchObject({ state: "completed", attempt_count: 0, claim_fencing_token: "1" });
  });

  describe("wake attempts count failures in a row", () => {
    const maxAttempts = 10;
    const setup = async () => {
      await pools.platform.query(platformWorkSignalStoreSchemaSql);
      const store = createPostgresWorkSignalStore(pools.platform);
      const row = async () =>
        (
          await pools.platform.query<{ state: string; attempt_count: number }>(
            "SELECT state, attempt_count FROM platform_projection_wake_intents",
          )
        ).rows[0];
      return {
        store,
        row,
        event: (requiredPosition: number) =>
          store.enqueueProjectionWakeIntent({
            sourceContextName: "checkout",
            targetContextName: "checkout",
            projectionName: "checkout-session-projection",
            checkpointKey: "checkout.session-projection:checkout:v1",
            requiredPosition,
            priorityLane: "hot",
            origin: "relay",
          }),
        claim: async () => {
          const claim = await store.claimNextProjectionWakeIntent({
            claimOwnerId: "worker-a:projection-wake-scheduler.hot.lane-1",
            claimTtlMs: 60_000,
            maxAttempts,
          });
          return (
            claim && {
              attemptCount: claim.attemptCount,
              requiredPosition: claim.claimedRequiredPosition,
              fence: {
                wakeIntentId: claim.wakeIntentId,
                claimOwnerId: claim.claimOwnerId!,
                claimFencingToken: claim.claimFencingToken!,
              },
            }
          );
        },
        // A killed worker writes nothing: its claim simply runs out.
        killWorker: () =>
          pools.platform.query(
            "UPDATE platform_projection_wake_intents SET claimed_until = now() - interval '1 second' WHERE state = 'claimed'",
          ),
        skipBackoff: () =>
          pools.platform.query(
            "UPDATE platform_projection_wake_intents SET next_eligible_at = now() - interval '1 second'",
          ),
      };
    };

    it("reclaims the wake of a killed worker after many successful wakes", async () => {
      const { store, row, event, claim, killWorker } = await setup();
      for (let position = 1; position <= maxAttempts + 2; position += 1) {
        await event(position);
        const claimed = await claim();
        expect(claimed?.attemptCount).toBe(1);
        await expect(store.completeProjectionWakeIntent(claimed!.fence)).resolves.toBe("completed");
      }

      await event(50);
      const killed = await claim();
      await killWorker();
      // More events merge into the claimed row and leave its claim and count alone.
      await event(51);
      expect(await row()).toEqual({ state: "claimed", attempt_count: 1 });

      const reclaimed = await claim();
      expect(reclaimed).toMatchObject({ attemptCount: 2, requiredPosition: 51n });
      await expect(store.completeProjectionWakeIntent(killed!.fence)).resolves.toBe("lost");

      // An event that arrives during a successful run requeues the wake with a new count.
      await event(52);
      await expect(store.completeProjectionWakeIntent(reclaimed!.fence)).resolves.toBe("requeued");
      expect(await row()).toEqual({ state: "queued", attempt_count: 0 });
      expect(await claim()).toMatchObject({ attemptCount: 1, requiredPosition: 52n });
    });

    it("stops a wake that fails ten times in a row", async () => {
      const { store, row, event, claim, skipBackoff } = await setup();
      await event(1);
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const claimed = await claim();
        expect(claimed?.attemptCount).toBe(attempt);
        await expect(store.failProjectionWakeIntent({ ...claimed!.fence, retryAfterMs: 0 })).resolves.toBe(true);
        await skipBackoff();
      }

      await expect(claim()).resolves.toBeNull();
      expect(await row()).toEqual({ state: "failed", attempt_count: maxAttempts });
    });

    it("keeps retrying a wake that made progress but is not finished", async () => {
      const { store, row, event, claim, killWorker, skipBackoff } = await setup();
      await event(1_000);
      for (let round = 0; round < maxAttempts + 2; round += 1) {
        const claimed = await claim();
        expect(claimed?.attemptCount).toBe(1);
        await store.failProjectionWakeIntent({ ...claimed!.fence, retryAfterMs: 0, madeProgress: true });
        expect(await row()).toEqual({ state: "failed", attempt_count: 0 });
        await skipBackoff();
      }

      await claim();
      await killWorker();
      expect(await claim()).toMatchObject({ attemptCount: 2 });
    });

    it("stops a wake that kills its worker every time, however many events arrive", async () => {
      const { row, event, claim, killWorker } = await setup();
      await event(1);
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        expect((await claim())?.attemptCount).toBe(attempt);
        await killWorker();
        await event(attempt + 1);
      }

      await event(100);
      await expect(claim()).resolves.toBeNull();
      expect(await row()).toEqual({ state: "claimed", attempt_count: maxAttempts });

      // Only a row that has expired starts again, and then with the same limit.
      await pools.platform.query("UPDATE platform_projection_wake_intents SET state = 'expired'");
      await event(101);
      expect(await row()).toEqual({ state: "queued", attempt_count: 0 });
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        expect((await claim())?.attemptCount).toBe(attempt);
        await killWorker();
      }
      await expect(claim()).resolves.toBeNull();
    });
  });

  it("reclaims an expired wake-intent row pinned by an orphaned transaction", async () => {
    // Regression for issue #4649 (staging drill 28950995223): four identity
    // relay intents sat `queued` with attemptCount 0 through active claim and
    // cleanup passes because a hung transaction from the deploy-churn window
    // held their row locks. Every mutating scan on the table uses
    // FOR UPDATE SKIP LOCKED (claims, cleanup-expire) or a plain FOR UPDATE
    // (the enqueue coalescing read), so a pinned row silently starves claims,
    // survives the reaper, and can wedge the relay's fan-out loop behind an
    // unbounded lock wait.
    await pools.platform.query(platformWorkSignalStoreSchemaSql);
    const enqueueEvents: ProjectionWakeIntentEnqueuedEvent[] = [];
    const store = createPostgresWorkSignalStore(pools.platform, {
      enqueueLockTimeoutMs: 250,
      orphanedWakeTransactionMinAgeMs: 0,
      observer: { projectionWakeIntentEnqueued: (event) => enqueueEvents.push(event) },
    });

    const pinned = await store.enqueueProjectionWakeIntent({
      sourceContextName: "identity",
      targetContextName: "commercial-terms",
      projectionName: "commercial-terms-account-projection",
      checkpointKey: "commercial-terms-account-projection:identity:v1",
      requiredPosition: 12n,
      priorityLane: "standard",
      origin: "relay",
    });
    const healthy = await store.enqueueProjectionWakeIntent({
      sourceContextName: "checkout",
      targetContextName: "checkout",
      projectionName: "checkout-session-projection",
      checkpointKey: "checkout.session-projection:checkout:v1",
      requiredPosition: 7n,
      priorityLane: "standard",
      origin: "relay",
    });

    const pinningClient = await pools.platform.connect();
    let pinningClientWasTerminated = false;
    try {
      await pinningClient.query("BEGIN");
      await pinningClient.query(
        "SELECT wake_intent_id FROM platform_projection_wake_intents WHERE wake_intent_id = $1 FOR UPDATE",
        [pinned.wakeIntentId],
      );

      // 1. The relay's coalescing enqueue must not wedge behind the pinned
      //    row: it returns within the bounded lock wait with an explicit
      //    `blocked` outcome and the existing durable record, without
      //    mutating the row.
      const blocked = await store.enqueueProjectionWakeIntent({
        sourceContextName: "identity",
        targetContextName: "commercial-terms",
        projectionName: "commercial-terms-account-projection",
        checkpointKey: "commercial-terms-account-projection:identity:v1",
        requiredPosition: 40n,
        priorityLane: "standard",
        origin: "relay",
      });
      expect(blocked.wakeIntentId).toBe(pinned.wakeIntentId);
      expect(enqueueEvents.at(-1)).toMatchObject({
        outcome: "blocked",
        targetContextName: "commercial-terms",
        priorityLane: "standard",
      });
      const pinnedRowAfterBlocked = await pools.platform.query(
        "SELECT required_position, attempt_count, state FROM platform_projection_wake_intents WHERE wake_intent_id = $1",
        [pinned.wakeIntentId],
      );
      expect(pinnedRowAfterBlocked.rows[0]).toMatchObject({
        required_position: "12",
        attempt_count: 0,
        state: "queued",
      });

      // 2. Claims skip the pinned row (SKIP LOCKED) instead of blocking, and
      //    still serve the rest of the lane — the drill's starvation shape:
      //    the pinned intent stays queued at attempt 0 while later intents
      //    complete around it.
      const claimed = await store.claimNextProjectionWakeIntent({
        claimOwnerId: "worker-a:projection-wake-scheduler.standard.lane-1",
        claimTtlMs: 60_000,
        priorityLanes: ["standard"],
        targetContextNames: ["checkout", "commercial-terms", "identity"],
      });
      expect(claimed?.wakeIntentId).toBe(healthy.wakeIntentId);
      await store.completeProjectionWakeIntent({
        wakeIntentId: healthy.wakeIntentId,
        claimOwnerId: "worker-a:projection-wake-scheduler.standard.lane-1",
        claimFencingToken: claimed!.claimFencingToken!,
      });

      // 3. The reaper identifies the exact expired tuple locker through
      //    xmax/backend_xid, terminates only this old same-role idle
      //    transaction, then expires and prunes the row through the normal
      //    locked state transition. The completed healthy row is pruned too.
      const horizon = new Date(Date.now() + 30 * 60 * 1000);
      const reclaimedCleanup = await store.cleanupExpiredWorkSignals({ before: horizon });
      pinningClientWasTerminated = true;
      expect(reclaimedCleanup).toMatchObject({
        reclaimedPinnedWakeIntents: 1,
        reclaimedOrphanTransactions: 1,
        expiredWakeIntents: 1,
        remainingPinnedWakeIntents: 0,
        prunedWakeIntents: 2,
      });
      await expect(pinningClient.query("SELECT 1")).rejects.toThrow();
    } finally {
      if (!pinningClientWasTerminated) {
        await pinningClient.query("ROLLBACK").catch(() => undefined);
      }
      pinningClient.release(pinningClientWasTerminated ? new Error("backend terminated by cleanup test") : undefined);
    }

    const remaining = await pools.platform.query(
      "SELECT COUNT(*)::integer AS remaining FROM platform_projection_wake_intents",
    );
    expect(remaining.rows[0]).toMatchObject({ remaining: 0 });
  });

  it("observes but does not terminate a recently-idle wake-intent locker", async () => {
    await pools.platform.query(platformWorkSignalStoreSchemaSql);
    const store = createPostgresWorkSignalStore(pools.platform, {
      orphanedWakeTransactionMinAgeMs: 60_000,
    });
    const intent = await store.enqueueProjectionWakeIntent({
      sourceContextName: "identity",
      targetContextName: "auth",
      projectionName: "auth-session-projection",
      checkpointKey: "auth-session-projection:identity:v1",
      requiredPosition: 12n,
      priorityLane: "standard",
      origin: "relay",
    });

    const pinningClient = await pools.platform.connect();
    try {
      await pinningClient.query("BEGIN");
      await pinningClient.query(
        "SELECT wake_intent_id FROM platform_projection_wake_intents WHERE wake_intent_id = $1 FOR UPDATE",
        [intent.wakeIntentId],
      );

      const result = await store.cleanupExpiredWorkSignals({
        before: new Date(Date.now() + 30 * 60 * 1000),
      });
      expect(result).toMatchObject({
        reclaimedPinnedWakeIntents: 0,
        reclaimedOrphanTransactions: 0,
        expiredWakeIntents: 0,
        remainingPinnedWakeIntents: 1,
      });
      await expect(pinningClient.query("SELECT 1 AS still_connected")).resolves.toMatchObject({
        rows: [{ still_connected: 1 }],
      });
    } finally {
      await pinningClient.query("ROLLBACK").catch(() => undefined);
      pinningClient.release();
    }

    const released = await store.cleanupExpiredWorkSignals({ before: new Date(Date.now() + 30 * 60 * 1000) });
    expect(released).toMatchObject({
      expiredWakeIntents: 1,
      remainingPinnedWakeIntents: 0,
    });
  });

  it("boots the exact evidence-window schema from empty and converges idempotently", async () => {
    await pools.platform.query("DROP TABLE evidence_window CASCADE");
    await bootstrapPlatformControlPlane(pools.platform);
    await expect(bootstrapPlatformControlPlane(pools.platform)).resolves.toBeUndefined();

    const columns = await pools.platform.query<{
      column_name: string;
      data_type: string;
      is_nullable: "YES" | "NO";
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'evidence_window'
       ORDER BY ordinal_position`,
    );
    expect(columns.rows).toEqual([
      { column_name: "window_id", data_type: "text", is_nullable: "NO", column_default: null },
      { column_name: "state", data_type: "text", is_nullable: "NO", column_default: null },
      { column_name: "opened_at", data_type: "timestamp with time zone", is_nullable: "NO", column_default: null },
      { column_name: "expires_at", data_type: "timestamp with time zone", is_nullable: "NO", column_default: null },
      { column_name: "retention_seconds", data_type: "integer", is_nullable: "NO", column_default: null },
      { column_name: "closed_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
      { column_name: "observed_mode", data_type: "text", is_nullable: "NO", column_default: null },
      { column_name: "version", data_type: "integer", is_nullable: "NO", column_default: null },
    ]);

    // Column nullability is checked above. PostgreSQL 18 also records it in pg_constraint.
    const constraints = await pools.platform.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
       WHERE conrelid = 'evidence_window'::regclass AND contype <> 'n'`,
    );
    expect(constraints.rows.map((row) => row.definition).join("\n")).toMatch(/PRIMARY KEY \(window_id\)/);
    expect(constraints.rows).toHaveLength(8);

    const indexes = await pools.platform.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'evidence_window'
       ORDER BY indexname`,
    );
    expect(indexes.rows).toHaveLength(2);
    expect(indexes.rows.find((row) => row.indexname === "evidence_window_single_open_idx")?.indexdef).toMatch(
      /UNIQUE INDEX .* \(\(true\)\) WHERE \(state = 'open'::text\)/,
    );
    const tables = await pools.platform.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name LIKE 'evidence_window%'
       ORDER BY table_name`,
    );
    expect(tables.rows).toEqual([{ table_name: "evidence_window" }, { table_name: "evidence_window_provider_write" }]);
  });

  it("admits exactly one of two concurrent opens through the database constraint", async () => {
    const registration = createPostgresEvidenceWindowRegistration(pools.platform);
    const attempts = await Promise.allSettled([
      registration.open({ windowId: "10000000000000000000000000000000", retentionSeconds: 3_600 }),
      registration.open({ windowId: "20000000000000000000000000000000", retentionSeconds: 3_600 }),
    ]);

    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1);
    expect(attempts.find((attempt) => attempt.status === "rejected")).toMatchObject({
      reason: { code: "evidence-window-already-open" },
    });
    const stored = await pools.platform.query<{ open_count: number; total_count: number }>(
      `SELECT
         COUNT(*) FILTER (WHERE state = 'open')::integer AS open_count,
         COUNT(*)::integer AS total_count
       FROM evidence_window`,
    );
    expect(stored.rows[0]).toEqual({ open_count: 1, total_count: 1 });
  });

  it("reads expiry without mutation and atomically retires it during a raced replacement", async () => {
    const registration = createPostgresEvidenceWindowRegistration(pools.platform);
    const expiredId = "30000000000000000000000000000000";
    await expect(registration.current()).resolves.toBeNull();
    await registration.open({ windowId: expiredId, retentionSeconds: 3_600 });
    await expect(registration.current()).resolves.toMatchObject({ windowId: expiredId, version: 1 });
    await pools.platform.query(
      `UPDATE evidence_window
       SET opened_at = statement_timestamp() - interval '3600 seconds',
           expires_at = statement_timestamp(),
           retention_seconds = 3600
       WHERE window_id = $1`,
      [expiredId],
    );
    const expiry = await pools.platform.query<{ expires_at: Date }>(
      "SELECT expires_at FROM evidence_window WHERE window_id = $1",
      [expiredId],
    );
    await expect(registration.current()).resolves.toBeNull();
    await expect(registration.current()).resolves.toBeNull();
    await expect(
      pools.platform.query("SELECT state, version FROM evidence_window WHERE window_id = $1", [expiredId]),
    ).resolves.toMatchObject({ rows: [{ state: "open", version: 1 }] });

    const replacements = await Promise.allSettled([
      registration.open({ windowId: "40000000000000000000000000000000", retentionSeconds: 3_600 }),
      registration.open({ windowId: "50000000000000000000000000000000", retentionSeconds: 3_600 }),
    ]);
    expect(replacements.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(replacements.find((attempt) => attempt.status === "rejected")).toMatchObject({
      reason: { code: "evidence-window-already-open" },
    });

    const rows = await pools.platform.query<{
      window_id: string;
      state: "open" | "closed";
      expires_at: Date;
      closed_at: Date | null;
      version: number;
    }>("SELECT window_id, state, expires_at, closed_at, version FROM evidence_window ORDER BY window_id");
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.find((row) => row.window_id === expiredId)).toMatchObject({ state: "closed", version: 2 });
    expect(rows.rows.find((row) => row.window_id === expiredId)?.closed_at?.toISOString()).toBe(
      expiry.rows[0]?.expires_at.toISOString(),
    );
    expect(rows.rows.filter((row) => row.state === "open")).toHaveLength(1);
  });

  it("closes current and expired windows with expected-version guards and idempotent repeats", async () => {
    const registration = createPostgresEvidenceWindowRegistration(pools.platform);
    const currentId = "60000000000000000000000000000000";
    const opened = await registration.open({ windowId: currentId, retentionSeconds: 3_600 });
    await expect(registration.close({ windowId: currentId, expectedVersion: 2 })).rejects.toMatchObject({
      code: "evidence-window-stale-write-rejected",
    });
    const closed = await registration.close({ windowId: currentId, expectedVersion: opened.version });
    expect(closed).toMatchObject({ windowId: currentId, state: "closed", version: 2 });
    await expect(registration.current()).resolves.toBeNull();
    await expect(registration.close({ windowId: currentId, expectedVersion: 1 })).resolves.toEqual(closed);
    await expect(
      registration.close({ windowId: "70000000000000000000000000000000", expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: "evidence-window-unknown" });
    await expect(registration.open({ windowId: currentId, retentionSeconds: 3_600 })).rejects.toMatchObject({
      code: "evidence-window-storage-failed",
    });

    const expiredId = "80000000000000000000000000000000";
    await registration.open({ windowId: expiredId, retentionSeconds: 3_600 });
    await pools.platform.query(
      `UPDATE evidence_window
       SET opened_at = statement_timestamp() - interval '3600 seconds',
           expires_at = statement_timestamp(),
           retention_seconds = 3600
       WHERE window_id = $1`,
      [expiredId],
    );
    const beforeClose = await pools.platform.query<{ expires_at: Date }>(
      "SELECT expires_at FROM evidence_window WHERE window_id = $1",
      [expiredId],
    );
    const expiredClose = await registration.close({ windowId: expiredId, expectedVersion: 1 });
    expect(expiredClose).toEqual({
      windowId: expiredId,
      state: "closed",
      closedAt: beforeClose.rows[0]?.expires_at.toISOString(),
      version: 2,
    });
    const retained = await pools.platform.query<{ total_count: number }>(
      "SELECT COUNT(*)::integer AS total_count FROM evidence_window",
    );
    expect(retained.rows[0]).toEqual({ total_count: 2 });
  });
});

describe("busy-group-pass-attribution Postgres", () => {
  let pools: Readonly<
    Record<"platform" | "inventory" | "catalog" | "marketplace" | "auth" | "identity", PgTransactionalPool>
  >;

  beforeAll(async () => {
    if (!adminDatabaseUrl) throw new Error("TEST_DATABASE_URL is required for busy-group attribution.");
    const urls = createMultiContextTestDatabaseUrls(
      adminDatabaseUrl,
      ["platform", "inventory", "catalog", "marketplace", "auth", "identity"],
      "busy_group_attribution",
    );
    await ensureMultiContextTestDatabases(adminDatabaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.platform.query(platformControlPlaneSchemaSql);
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it.each([
    {
      shape: "applicable-receipt",
      targetContextName: "marketplace" as const,
      sourceContextName: "marketplace" as const,
      projectionName: "receipt-projection",
      subscriptionVersion: 1,
      order: 1,
      initialCount: 1,
      concurrentCount: 1,
      createdType: "marketplace.item.created",
      changedType: "marketplace.item.changed",
      timeoutMs: 2500,
      pollIntervalMs: 75,
    },
    {
      shape: "filtered-idle-settlement",
      targetContextName: "marketplace" as const,
      sourceContextName: "marketplace" as const,
      projectionName: "receipt-projection",
      subscriptionVersion: 1,
      order: 1,
      initialCount: 1,
      concurrentCount: 1,
      createdType: "marketplace.item.created",
      changedType: "marketplace.unrelated.changed",
      timeoutMs: 2500,
      pollIntervalMs: 75,
    },
    {
      shape: "productive-handoff",
      targetContextName: "auth" as const,
      sourceContextName: "identity" as const,
      projectionName: "auth-identity-user-projection",
      subscriptionVersion: 1,
      order: 1,
      initialCount: 1,
      concurrentCount: 1,
      createdType: "identity.user.created",
      changedType: "identity.user.contact-method-verified",
      timeoutMs: 2500,
      pollIntervalMs: 75,
    },
    {
      shape: "active-timeout-negative",
      targetContextName: "auth" as const,
      sourceContextName: "identity" as const,
      projectionName: "auth-identity-user-projection",
      subscriptionVersion: 1,
      order: 1,
      initialCount: 1,
      concurrentCount: 1,
      createdType: "identity.user.created",
      changedType: "identity.user.contact-method-verified",
      timeoutMs: 2500,
      pollIntervalMs: 75,
    },
  ])("busy-group-exact-receipt-read $shape", async (fixture) => {
    const startedAt = performance.now();
    const startedAtUtc = new Date().toISOString();
    const traceLimit = 5 * 1024 * 1024;
    let traceBytes = 0;
    let omittedRecords = 0;
    let sequence = 0;
    const tracePhases: string[] = [];
    const trace = (phase: string, fields: Readonly<Record<string, unknown>> = {}) => {
      tracePhases.push(phase);
      const line = JSON.stringify({
        attribution: "busy-group-pass-attribution",
        case: fixture.shape,
        targetGroup: fixture.projectionName,
        sequence: ++sequence,
        elapsedMs: performance.now() - startedAt,
        timestamp: new Date().toISOString(),
        phase,
        ...fields,
      });
      const bytes = Buffer.byteLength(line + "\n", "utf8");
      // Reserve space for the terminal completeness record, even if a noisy runner fills the cap.
      if (traceBytes + bytes > traceLimit - 1024) {
        omittedRecords += 1;
        return;
      }
      traceBytes += bytes;
      console.info(line);
    };
    const targetPassGate =
      fixture.shape === "productive-handoff" || fixture.shape === "active-timeout-negative" ? testGate() : undefined;
    let targetPassGateEntered = false;
    const postHandoffPassGate = fixture.shape === "productive-handoff" ? testGate() : undefined;
    let postHandoffPassGateEntered = false;
    let readDurationMs: number | undefined;
    let handoffSequence: number | undefined;
    const targetRunnerName = createProjectionGroupRunnerName(fixture);
    const ownedTable = fixture.targetContextName === "auth" ? "auth_identity_users" : "busy_group_owned_items";
    // The Auth projection owns these three; a route may wait on any of them.
    const ownedTables =
      fixture.targetContextName === "auth"
        ? [ownedTable, "auth_identity_user_emails", "auth_identity_user_phones"]
        : [ownedTable];
    const applicableChangedType =
      fixture.targetContextName === "auth" ? "identity.user.contact-method-verified" : "marketplace.item.changed";
    const activeHolders = new Map<string, WorkerHolderLifecycleEvent>();
    trace("execution-identity", {
      checkout: execFileSync("git", ["show", "-s", "--format=%H %T %P", "HEAD"], { encoding: "utf8" }).trim(),
      trackedChanges: execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
        encoding: "utf8",
      }).trim(),
      fixtureSha256: createHash("sha256")
        .update(readFileSync(new URL(import.meta.url)))
        .digest("hex"),
      runId: process.env.GITHUB_RUN_ID ?? null,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
      job: process.env.GITHUB_JOB ?? null,
      workflowHead: process.env.GITHUB_SHA ?? null,
      startedAtUtc,
      monotonicOrigin: performance.timeOrigin,
      fixture,
    });
    let connectionId = 0;
    const committedPositions = new Map<string, string>();
    let initialPosition: bigint | undefined;
    let resolveInitialCheckpointCommitted!: () => void;
    const initialCheckpointCommitted = new Promise<void>((resolve) => {
      resolveInitialCheckpointCommitted = resolve;
    });
    const observedPool = (contextName: "inventory" | "catalog" | "marketplace" | "auth"): PgTransactionalPool => ({
      ...pools[contextName],
      query: <Row = Record<string, unknown>>(...[sql, values]: Parameters<PgQueryFunction>) =>
        pools[contextName].query<Row>(sql, values),
      connect: async () => {
        const connection = ++connectionId;
        trace("connection-request", { contextName, connection });
        const client = await pools[contextName].connect();
        trace("connection-acquired", { contextName, connection });
        let checkpoint: Readonly<{ checkpointKey: unknown; position: unknown }> | undefined;
        const query: PgQueryFunction = async <Row = Record<string, unknown>>(
          ...[sql, values]: Parameters<PgQueryFunction>
        ) => {
          const command = sql.trim().toUpperCase();
          const checkpointWrite = command.includes("INSERT INTO EVENT_SUBSCRIPTION_CHECKPOINTS");
          const ownedWrite = command.includes(`INSERT INTO ${ownedTable.toUpperCase()}`);
          const kind = checkpointWrite
            ? "checkpoint-write"
            : command.includes("PG_ADVISORY_XACT_LOCK")
              ? "advisory-lock"
              : ["BEGIN", "COMMIT", "ROLLBACK"].includes(command)
                ? command
                : "statement";
          const identity = {
            contextName,
            connection,
            kind,
            ...(ownedWrite ? { position: values?.[1], eventId: values?.[2] } : {}),
          };
          trace("db-request", identity);
          try {
            const result = await client.query<Row>(sql, values);
            trace("db-returned", identity);
            if (checkpointWrite) checkpoint = { checkpointKey: values?.[0], position: values?.[4] };
            if (command === "COMMIT" && checkpoint) {
              committedPositions.set(`${contextName}:${String(checkpoint.checkpointKey)}`, String(checkpoint.position));
              trace("checkpoint-committed", { contextName, connection, ...checkpoint });
              if (
                contextName === fixture.targetContextName &&
                initialPosition !== undefined &&
                String(checkpoint.position) === initialPosition.toString()
              ) {
                resolveInitialCheckpointCommitted();
              }
            }
            if (command === "COMMIT" || command === "ROLLBACK") checkpoint = undefined;
            return result;
          } catch (error) {
            trace("db-failed", { contextName, connection, kind });
            throw error;
          }
        };
        return {
          query,
          release: (error) => {
            trace("connection-release", { contextName, connection, failed: error !== undefined });
            client.release(error);
          },
        };
      },
    });
    const targetPool = observedPool(fixture.targetContextName);
    const streamId = `${fixture.sourceContextName}.attribution`;
    let preReceiptGatePosition: bigint | undefined;
    const apply: ProjectorHandler = async (event, context) => {
      const identity = { eventId: event.id, position: event.globalPosition, streamId: event.streamId };
      trace("apply-start", identity);
      try {
        if (
          targetPassGate &&
          ((fixture.shape === "productive-handoff" &&
            preReceiptGatePosition !== undefined &&
            initialPosition !== undefined &&
            BigInt(event.globalPosition) === preReceiptGatePosition) ||
            (fixture.shape === "active-timeout-negative" &&
              initialPosition !== undefined &&
              BigInt(event.globalPosition) > initialPosition)) &&
          !targetPassGateEntered &&
          event.streamId === streamId &&
          activeHolders.get(targetRunnerName)?.workerId.startsWith("attribution-poll-")
        ) {
          targetPassGateEntered = true;
          targetPassGate.enter();
          await targetPassGate.promise;
        }
        if (
          postHandoffPassGate &&
          !postHandoffPassGateEntered &&
          targetPassGateEntered &&
          preReceiptGatePosition !== undefined &&
          BigInt(event.globalPosition) > preReceiptGatePosition &&
          event.streamId === streamId &&
          activeHolders.get(targetRunnerName)?.workerId.startsWith("attribution-poll-")
        ) {
          postHandoffPassGateEntered = true;
          postHandoffPassGate.enter();
          await postHandoffPassGate.promise;
        }
        await context!.db!.query(
          `INSERT INTO ${ownedTable} (stream_id, position, event_id)
           VALUES ($1, $2::bigint, $3)
           ON CONFLICT (stream_id) DO UPDATE SET position = EXCLUDED.position, event_id = EXCLUDED.event_id`,
          [event.streamId, event.globalPosition, event.id],
        );
        trace("apply-end", identity);
      } catch (error) {
        trace("apply-failed", identity);
        throw error;
      }
    };
    const subscriptions = [
      {
        sourceContextName: fixture.sourceContextName,
        projectionName: fixture.projectionName,
        subscriptionName: `${fixture.targetContextName}.${fixture.projectionName}`,
        subscriptionVersion: fixture.subscriptionVersion,
        filterToEventTypes: true,
        eventTypes: [fixture.createdType, applicableChangedType],
        order: fixture.order,
        handlers: { [fixture.createdType]: apply, [applicableChangedType]: apply },
      },
    ];
    const sourceModule = (contextName: "inventory" | "catalog") => {
      const projectionName = `${contextName}-attribution-projection`;
      const eventTypes = ["inventory.item.created", "inventory.item.adjusted"];
      const subscription = {
        sourceContextName: "inventory",
        projectionName,
        subscriptionName: `${contextName}.attribution-projection`,
        subscriptionVersion: 1,
        order: 1,
        filterToEventTypes: true,
        eventTypes,
      };
      const applyCompetitor: ProjectorHandler = async (event, context) => {
        const identity = { contextName, projectionName, eventId: event.id, position: event.globalPosition };
        trace("apply-start", identity);
        await context!.db!.query(
          `INSERT INTO busy_group_owned_items (stream_id, position, event_id)
           VALUES ($1, $2::bigint, $3)
           ON CONFLICT (stream_id) DO UPDATE SET position = EXCLUDED.position, event_id = EXCLUDED.event_id`,
          [event.streamId, event.globalPosition, event.id],
        );
        trace("apply-end", identity);
      };
      return defineBoundedContextModule({
        manifest: {
          contextName,
          apiBasePath: `/${contextName}`,
          streamPrefix: `${contextName}.`,
          eventSubscriptions: [{ ...subscription, projectionHandlerSetNames: [projectionName] }],
          projectionGroups: [
            {
              projectionName,
              sourceContextNames: ["inventory"],
              ownedTables: ["busy_group_owned_items"],
              resetStrategy: "truncate-owned-tables",
            },
          ],
        },
        schemaSql:
          "CREATE TABLE busy_group_owned_items (stream_id text PRIMARY KEY, position bigint NOT NULL, event_id text NOT NULL)",
        createServices: () => ({}),
        buildApis: () => [],
        buildSubscriptions: () => [
          {
            ...subscription,
            handlers: Object.fromEntries(eventTypes.map((eventType) => [eventType, applyCompetitor])),
          },
        ],
      });
    };
    const authSiblingGroups =
      fixture.targetContextName === "auth"
        ? [
            {
              projectionName: "auth-session-projection",
              sourceContextName: "auth",
              eventType: "auth.session.created",
              ownedTables: ["identity_sessions", "identity_session_lookup"],
            },
            {
              projectionName: "auth-identity-membership-projection",
              sourceContextName: "identity",
              eventType: "identity.membership.granted",
              ownedTables: ["auth_identity_memberships", "auth_identity_user_memberships"],
            },
          ]
        : [];
    const siblingSubscriptions = authSiblingGroups.map((sibling) => ({
      sourceContextName: sibling.sourceContextName,
      projectionName: sibling.projectionName,
      subscriptionName: `auth.${sibling.projectionName}`,
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: [sibling.eventType],
      handlers: {
        [sibling.eventType]: async () => {
          throw new Error("The handoff fixture must append only Identity user events.");
        },
      },
    }));
    const targetModule = defineBoundedContextModule({
      manifest: {
        contextName: fixture.targetContextName,
        apiBasePath: `/${fixture.targetContextName}`,
        streamPrefix: `${fixture.targetContextName}.`,
        eventSubscriptions: [...subscriptions, ...siblingSubscriptions].map(
          ({ handlers: _handlers, ...subscription }) => ({
            ...subscription,
            projectionHandlerSetNames: [subscription.projectionName],
          }),
        ),
        projectionGroups: [
          {
            projectionName: fixture.projectionName,
            sourceContextNames: subscriptions.map((subscription) => subscription.sourceContextName),
            ownedTables,
            resetStrategy: "truncate-owned-tables",
          },
          ...authSiblingGroups.map((sibling) => ({
            projectionName: sibling.projectionName,
            sourceContextNames: [sibling.sourceContextName],
            ownedTables: sibling.ownedTables,
            resetStrategy: "truncate-owned-tables" as const,
          })),
        ],
      },
      schemaSql: [...ownedTables, ...authSiblingGroups.flatMap((sibling) => sibling.ownedTables)]
        .map(
          (table) =>
            `CREATE TABLE ${table} (stream_id text PRIMARY KEY, position bigint NOT NULL, event_id text NOT NULL)`,
        )
        .join(";"),
      createServices: () => ({}),
      buildApis: () => [],
      buildSubscriptions: () => [...subscriptions, ...siblingSubscriptions],
    });
    const identity = defineBoundedContextModule({
      manifest: { contextName: "identity", apiBasePath: "/identity", streamPrefix: "identity." },
      schemaSql: "",
      createServices: () => ({}),
      buildApis: () => [],
    });
    const inventory = sourceModule("inventory");
    const catalog = sourceModule("catalog");
    let pollLoop: ReturnType<typeof createWorkerRunnerLoop> | undefined;
    let wakeLoop: ReturnType<typeof createWorkerRunnerLoop> | undefined;
    let clientTimer: ReturnType<typeof setTimeout> | undefined;
    let onHandoff: (() => void) | undefined;
    let passed = false;
    try {
      await bootstrapContextDatabase(inventory, pools.inventory);
      await bootstrapContextDatabase(catalog, pools.catalog);
      await bootstrapContextDatabase(targetModule, pools[fixture.targetContextName]);
      if (fixture.sourceContextName === "identity") await bootstrapContextDatabase(identity, pools.identity);
      const runtime = createMountedContextTestRuntime([
        { contextName: fixture.targetContextName, module: targetModule, pool: targetPool, ports: {} },
        ...(fixture.sourceContextName === "identity"
          ? [{ contextName: "identity", module: identity, pool: pools.identity, ports: {} }]
          : []),
        { contextName: "inventory", module: inventory, pool: observedPool("inventory"), ports: {} },
        { contextName: "catalog", module: catalog, pool: observedPool("catalog"), ports: {} },
      ]);
      const group = runtime.projectionGroups.find((candidate) => candidate.projectionName === fixture.projectionName)!;
      const worker = createProjectionGroupWorkerRunner(group);
      const workerRunnerName = createProjectionGroupRunnerName(group);
      const workers = [
        worker,
        ...runtime.projectionGroups
          .filter((candidate) => candidate.targetContextName !== fixture.targetContextName)
          .map((mountedGroup) => createProjectionGroupWorkerRunner(mountedGroup)),
      ];
      const competitorEventCount = 200;
      const lifecycle: WorkerHolderLifecycleEvent[] = [];
      const wakeDeferrals: Array<Readonly<{ sequence: number; event: unknown }>> = [];
      const wakeCompletions: unknown[] = [];
      let resolveWakeCompleted!: () => void;
      const wakeCompleted = new Promise<void>((resolve) => {
        resolveWakeCompleted = resolve;
      });
      let resolveFirstWakeBusy!: () => void;
      const firstWakeBusy = new Promise<void>((resolve) => {
        resolveFirstWakeBusy = resolve;
      });
      let resolveRetainedReleased!: () => void;
      const retainedReleased = new Promise<void>((resolve) => {
        resolveRetainedReleased = resolve;
      });
      let retainedPass: WorkerHolderLifecycleEvent | undefined;
      let yieldedLeaseFencingToken: string | undefined;
      let wakeLeaseFencingToken: string | undefined;
      let firstWakeAttempt:
        | Readonly<{
            sequence: number;
            targetActive: boolean;
            targetPasses: number;
            released: boolean;
            competitorBacklogs: string[];
          }>
        | undefined;
      const realControlPlane = createPostgresPlatformControlPlane(pools.platform);
      const controlPlane: typeof realControlPlane = {
        ...realControlPlane,
        acquireLease: async (input) => {
          if (
            input.ownerId.startsWith("attribution-wake-") &&
            input.leaseName === createWorkerRunnerLeaseName(worker) &&
            !firstWakeAttempt
          ) {
            firstWakeAttempt = {
              sequence: sequence + 1,
              targetActive: activeHolders.has(worker.name),
              targetPasses: lifecycle.filter(
                (event) => event.runnerName === worker.name && event.phase === "pass-start",
              ).length,
              released: lifecycle.some(
                (event) => event.phase === "released" && event.leaseIntervalId === retainedPass?.leaseIntervalId,
              ),
              competitorBacklogs: runtime.projectionGroups
                .filter((candidate) => candidate.targetContextName !== fixture.targetContextName)
                .map((candidate) => {
                  const subscription = candidate.subscriptionRunners[0];
                  const committed =
                    committedPositions.get(`${candidate.targetContextName}:${subscription.checkpointKey}`) ?? "0";
                  return String(BigInt(competitorEventCount) - BigInt(committed));
                }),
            };
            trace("first-wake-attempt", firstWakeAttempt);
          }
          const identity = { leaseName: input.leaseName, ownerId: input.ownerId };
          trace("lease-request", identity);
          const lease = await realControlPlane.acquireLease(input);
          if (lease?.leaseName === createWorkerRunnerLeaseName(worker)) {
            if (input.ownerId.startsWith("attribution-poll-") && yieldedLeaseFencingToken === undefined) {
              yieldedLeaseFencingToken = lease.fencingToken;
            }
            if (input.ownerId.startsWith("attribution-wake-")) wakeLeaseFencingToken = lease.fencingToken;
          }
          trace(lease ? "lease-acquired" : "lease-busy", { ...identity, fencingToken: lease?.fencingToken });
          if (
            !lease &&
            input.ownerId.startsWith("attribution-wake-") &&
            input.leaseName === createWorkerRunnerLeaseName(worker)
          ) {
            trace("wake-observed-lease-busy");
          }
          return lease;
        },
        releaseLease: async (lease) => {
          const identity = { leaseName: lease.leaseName, ownerId: lease.ownerId, fencingToken: lease.fencingToken };
          trace("lease-release-request", identity);
          const releasesTargetHolder =
            retainedPass &&
            lease.leaseName === createWorkerRunnerLeaseName(worker) &&
            lease.ownerId === retainedPass.workerId;
          if (releasesTargetHolder && fixture.shape !== "productive-handoff" && handoffSequence === undefined) {
            handoffSequence = sequence;
            onHandoff?.();
            onHandoff = undefined;
          }
          await realControlPlane.releaseLease(lease);
          trace("lease-released", identity);
          if (releasesTargetHolder && fixture.shape === "productive-handoff" && handoffSequence === undefined) {
            handoffSequence = sequence;
            trace("productive-handoff-released", identity);
          }
        },
        renewLease: async (lease, ttlMs) => {
          const renewed = await realControlPlane.renewLease(lease, ttlMs);
          trace("lease-renewed", { ...lease, renewed });
          return renewed;
        },
      };
      const signals = createPostgresWorkSignalStore(pools.platform, {
        readConsistencyGateway: {},
        observer: {
          projectionWakeIntentEnqueued: (event) => {
            if (event.priorityLane === "hot" && event.outcome !== "blocked" && event.state === "queued") {
              pollLoop!.requestProjectionWakeLeaseHandoff(
                createProjectionGroupRunnerName(event),
                { wakeIntentId: event.wakeIntentId, requiredPosition: BigInt(event.requiredPosition) },
                Date.parse(event.expiresAt),
              );
            }
            wakeLoop!.nudge();
          },
        },
      });
      const observer: WorkerRuntimeObserver = {
        runnerCompleted: (event) => trace("runner-completed", event),
        runnerFailed: (event) => trace("runner-failed", { runnerName: event.runnerName }),
        holderLifecycle: (event) => {
          lifecycle.push(event);
          trace("holder-lifecycle", { event });
          if (event.phase === "pass-start") activeHolders.set(event.runnerName, event);
          if (event.phase === "pass-end") activeHolders.delete(event.runnerName);
          if (event.phase === "released" && event.leaseIntervalId === retainedPass?.leaseIntervalId) {
            resolveRetainedReleased();
          }
          if (event.runnerName === worker.name && !retainedPass) {
            if (
              event.phase === "pass-end" &&
              event.outcome === "success" &&
              (targetPassGate
                ? targetPassGateEntered && event.disposition === "release-pending"
                : event.disposition === "retained") &&
              (event.processed ?? 0) > 0
            ) {
              retainedPass = event;
              const priority = worker.priority!();
              trace("target-drained", { priority: String(priority), retainedPass });
            }
          }
        },
      };
      const loopOptions = {
        controlPlane,
        maxConcurrentRunners: Math.min(2, 4),
        priorityRefreshIntervalMs: 5000,
        leaseTtlMs: 30_000,
        leaseRenewIntervalMs: 10_000,
        pollIntervalMs: 1000,
        observer,
      };
      pollLoop = createWorkerRunnerLoop({
        ...loopOptions,
        workerId: `attribution-poll-${fixture.shape}`,
        runners: workers,
      });
      wakeLoop = createWorkerRunnerLoop({
        ...loopOptions,
        workerId: `attribution-wake-${fixture.shape}`,
        // Match platform-worker: standard and bulk wakes cannot occupy the hot lane's slot.
        reservedRunnerSlots: 1,
        runners: createProjectionWakeSchedulerRunners({
          workerId: `attribution-wake-${fixture.shape}`,
          controlPlane,
          workSignalStore: signals,
          projectionGroups: runtime.projectionGroups,
          observer: {
            wakeIntentClaimed: (event) => trace("wake-claimed", event),
            wakeIntentDeferred: (event) => {
              if (event.projectionName === fixture.projectionName) {
                wakeDeferrals.push({ sequence: sequence + 1, event });
              }
              trace("wake-deferred", event);
              if (event.projectionName === fixture.projectionName && tracePhases.includes("wake-observed-lease-busy")) {
                resolveFirstWakeBusy();
              }
            },
            wakeIntentCompleted: (event) => {
              if (event.priorityLane === "hot" && !event.requeued) {
                pollLoop!.completeProjectionWakeLeaseHandoff(createProjectionGroupRunnerName(event), {
                  wakeIntentId: event.wakeIntentId,
                  requiredPosition: BigInt(event.requiredPosition),
                });
              }
              if (event.projectionName !== fixture.projectionName) {
                trace("sibling-wake-completed", event);
                return;
              }
              wakeCompletions.push(event);
              trace("wake-completed", event);
              resolveWakeCompleted();
            },
            wakeIntentNotReady: (event) => trace("wake-not-ready", event),
            wakeIntentRunFailed: () => trace("wake-failed"),
          },
        }),
      });
      const store = createPostgresEventStore({ pool: pools[fixture.sourceContextName] });
      const eventContext = {
        tenantId: "tenant_attribution" as never,
        audit: { performedByUserId: "user_attribution" as never, forAccountId: "account_attribution" as never },
      };
      const initial = await store.appendToStream({
        streamId,
        expectedVersion: "no_stream",
        events: Array.from({ length: fixture.initialCount }, (_, index) => ({
          eventType: index === 0 ? fixture.createdType : fixture.changedType,
          payload: {},
        })),
        context: eventContext,
      });
      initialPosition = BigInt(initial.at(-1)!.globalPosition);
      trace("initial-appended", { position: initial.at(-1)!.globalPosition, count: initial.length });
      const checkpointKey = group.subscriptionRunners.find(
        (subscription) => subscription.sourceContextName === fixture.sourceContextName,
      )!.checkpointKey;
      if (fixture.shape === "productive-handoff") {
        // AC2: S is a completed real pass, never part of the transaction gated on B.
        await worker.runOnce();
        expect(await worker.runOnce()).toMatchObject({ processed: 0, state: "caught-up" });
        const seed = await targetPool.query<{ last_global_position: string }>(
          "SELECT last_global_position::text FROM event_subscription_checkpoints WHERE checkpoint_key = $1",
          [checkpointKey],
        );
        expect(seed.rows).toEqual([{ last_global_position: initialPosition.toString() }]);
        trace("seed-checkpoint-committed", { checkpointKey, position: initialPosition.toString() });
        const backlog = await store.appendToStream({
          streamId,
          expectedVersion: fixture.initialCount,
          events: [{ eventType: fixture.changedType, payload: {} }],
          context: eventContext,
        });
        preReceiptGatePosition = BigInt(backlog[0]!.globalPosition);
        expect(preReceiptGatePosition).toBeGreaterThan(initialPosition);
        await worker.refreshPriority!();
        trace("productive-backlog-appended", { position: preReceiptGatePosition.toString() });
      }
      // Both competitors consume Inventory's finite backlog, independently of the target.
      {
        const backlog = await createPostgresEventStore({ pool: pools.inventory }).appendToStream({
          streamId: "inventory.attribution",
          expectedVersion: "no_stream",
          context: eventContext,
          events: Array.from({ length: competitorEventCount }, (_, index) => ({
            eventType: index === 0 ? "inventory.item.created" : "inventory.item.adjusted",
            payload: {},
          })),
        });
        trace("competitor-appended", {
          contextName: "inventory",
          count: backlog.length,
          position: backlog.at(-1)!.globalPosition,
        });
      }
      trace("composition", {
        slots: loopOptions.maxConcurrentRunners,
        priorityRefreshIntervalMs: loopOptions.priorityRefreshIntervalMs,
        leaseTtlMs: loopOptions.leaseTtlMs,
        leaseRenewIntervalMs: loopOptions.leaseRenewIntervalMs,
        pollIntervalMs: loopOptions.pollIntervalMs,
        groups: runtime.projectionGroups
          .filter((candidate) => workers.some((runner) => runner.name === createProjectionGroupRunnerName(candidate)))
          .map((mountedGroup) => ({
            runner: workers.find((candidate) => candidate.name === createProjectionGroupRunnerName(mountedGroup))!.name,
            targetContextName: mountedGroup.targetContextName,
            projectionName: mountedGroup.projectionName,
            priority: String(
              workers.find((candidate) => candidate.name === createProjectionGroupRunnerName(mountedGroup))!
                .priority!(),
            ),
            subscriptions: mountedGroup.subscriptionRunners.map((subscription) => subscription.getStatus()),
          })),
      });
      expect(workers.length).toBeGreaterThan(loopOptions.maxConcurrentRunners);
      const handoff = new Promise<void>((resolve) => {
        onHandoff = resolve;
      });
      pollLoop.start();
      if (fixture.shape === "productive-handoff") {
        await targetPassGate!.entered;
        trace("pre-receipt-backlog-gate-entered", {
          runnerName: workerRunnerName,
          position: preReceiptGatePosition?.toString(),
        });
        const seed = await targetPool.query<{ last_global_position: string }>(
          "SELECT last_global_position::text FROM event_subscription_checkpoints WHERE checkpoint_key = $1",
          [checkpointKey],
        );
        expect(seed.rows).toEqual([{ last_global_position: initialPosition!.toString() }]);
        expect(worker.priority!()).toBeGreaterThan(0n);
        trace("gated-seed-checkpoint-readback", { checkpointKey, rows: seed.rows });
      } else if (targetPassGate) {
        await initialCheckpointCommitted;
        trace("initial-checkpoint-committed", { runnerName: workerRunnerName, position: initialPosition?.toString() });
      } else {
        await handoff;
        expect(retainedPass).toMatchObject({ processed: 1, disposition: "retained", outcome: "success" });
        expect(worker.priority!()).toBe(0n);
        expect(activeHolders.has(worker.name)).toBe(false);
        // Observe the handoff decision, not another runner's independently timed database acquisition.
        // The release is already requested, but neither it nor the other runners is paused for this read.
        expect(handoffSequence).toBeDefined();
        expect(
          lifecycle.filter(
            (event) => event.leaseIntervalId === retainedPass!.leaseIntervalId && event.phase === "pass-start",
          ),
        ).toHaveLength(1);
        trace("retained-triggered-append", { retainedPass, handoffSequence });
      }
      const appended = await store.appendToStream({
        streamId,
        expectedVersion: fixture.initialCount + (fixture.shape === "productive-handoff" ? 1 : 0),
        events: Array.from({ length: fixture.concurrentCount }, () => ({
          eventType: fixture.changedType,
          payload: {},
        })),
        context: eventContext,
      });
      const position = appended.at(-1)!.globalPosition;
      const eventIds = appended.map((event) => event.eventId);
      if (fixture.shape === "productive-handoff") {
        expect(BigInt(position)).toBeGreaterThan(preReceiptGatePosition!);
      }
      if (targetPassGate) {
        await targetPassGate.entered;
        trace("productive-pass-entered", { runnerName: workerRunnerName, position });
      }
      // Freeze non-governing Auth dependencies before the read. These groups
      // are not in the polling loop, and the wake loop has not started yet.
      for (const sibling of runtime.projectionGroups.filter(
        (candidate) => candidate !== group && candidate.targetContextName === fixture.targetContextName,
      )) {
        await createProjectionGroupWorkerRunner(sibling).runOnce({ settleIdleCheckpoints: true });
        trace("non-governing-dependency-settled", { status: sibling.getStatus() });
      }
      const observedAtMs = Date.now();
      const receipt = encodeFreshWriteReceipt({
        observedAtMs,
        sources: [{ sourceContextName: fixture.sourceContextName, maxGlobalPosition: position, eventIds }],
      });
      trace("receipt", {
        sourceContextName: fixture.sourceContextName,
        maxGlobalPosition: position,
        eventIds,
        observedAtMs,
        receiptSha256: createHash("sha256").update(receipt).digest("hex"),
      });
      const app = new Hono();
      const mountPath = `/api/${fixture.targetContextName}`;
      const readPath = `${mountPath}/${fixture.targetContextName === "auth" ? "session" : "owned"}`;
      // Use every dependency and method from the real Auth mount. Domain
      // resolver/permission controls stay in session-freshness.test.ts.
      const authManifest = JSON.parse(
        readFileSync(new URL("../../bounded-contexts/auth/context.json", import.meta.url), "utf8"),
      ) as { apiMounts: BcApiMount[] };
      const readFreshnessRoutes =
        fixture.targetContextName === "auth"
          ? authManifest.apiMounts.find((mount) => mount.mountPath === mountPath)!.readFreshnessRoutes
          : [{ routePath: "/owned", dependencies: [{ projectionName: fixture.projectionName }] }];
      attachReadConsistencyMiddleware(
        app,
        [
          {
            contextName: fixture.targetContextName,
            mountPath,
            readFreshnessRoutes,
          },
        ],
        runtime.projectionGroups,
        {
          timeoutMs: fixture.timeoutMs,
          pollIntervalMs: fixture.pollIntervalMs,
          workSignalGateway: signals.readConsistencyGateway,
          recordReadConsistencyAudit: (record) =>
            trace("read-audit", {
              outcome: record.outcome,
              durationMs: record.durationMs,
              waitMode: record.waitMode,
              pending: record.pending,
            }),
        },
      );
      app.get(readPath, async (context) => {
        const result = await targetPool.query<{ position: string; event_id: string }>(
          `SELECT position::text, event_id FROM ${ownedTable} WHERE stream_id = $1`,
          [streamId],
        );
        trace("owned-query-visible", { requiredPosition: position, rows: result.rows });
        return context.json(result.rows);
      });
      const durableBeforeRead = await targetPool.query<{ last_global_position: string }>(
        "SELECT last_global_position::text FROM event_subscription_checkpoints WHERE checkpoint_key = $1",
        [checkpointKey],
      );
      expect(durableBeforeRead.rows).toEqual([{ last_global_position: initial.at(-1)!.globalPosition }]);
      expect(BigInt(durableBeforeRead.rows[0].last_global_position)).toBeLessThan(BigInt(position));
      const readStartedAt = performance.now();
      wakeLoop.start();
      trace("read-start", {
        position,
        checkpointKey,
        durableBeforeRead: durableBeforeRead.rows,
        retainedPass,
        handoffSequence,
      });
      const read = Promise.resolve(
        app.request(readPath, {
          headers: {
            [CHASE_SETS_READ_AFTER_WRITE_HEADER]: receipt,
            [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: fixture.targetContextName,
          },
        }),
      ).then((response) => {
        readDurationMs = performance.now() - readStartedAt;
        return response;
      });
      if (fixture.shape === "productive-handoff") {
        await firstWakeBusy;
        expect(firstWakeAttempt?.targetActive).toBe(true);
        trace("first-gate-released");
        targetPassGate!.resolve();
      }
      const response =
        fixture.shape === "active-timeout-negative"
          ? await Promise.race([
              read,
              new Promise<never>((_resolve, reject) => {
                clientTimer = setTimeout(
                  () => reject(new Error("active negative control exceeded 5000ms client bound")),
                  5000,
                );
              }),
            ])
          : await Promise.race([
              read,
              new Promise<never>((_resolve, reject) => {
                clientTimer = setTimeout(
                  () => reject(new Error("busy-group exact receipt exceeded 5000ms client bound")),
                  5000,
                );
              }),
            ]);
      const elapsedMs = performance.now() - readStartedAt;
      trace("read-end", {
        status: response.status,
        requestDurationMs: readDurationMs,
        orchestrationDurationMs: elapsedMs,
        position,
      });
      if (targetPassGate && fixture.shape === "active-timeout-negative") {
        expect(response.status).toBe(503);
        expect(firstWakeAttempt?.targetActive).toBe(true);
        targetPassGate.resolve();
      }
      if (fixture.shape !== "active-timeout-negative") {
        // Read timing is independent of the observer/lease completion barrier.
        // A causal mutant must fail here with 503, not at an orchestration timeout.
        expect(response.status).toBe(200);
        await Promise.race([
          Promise.all([wakeCompleted, retainedReleased]),
          new Promise<never>((_resolve, reject) => {
            clientTimer = setTimeout(
              () => reject(new Error("productive handoff orchestration exceeded 5000ms client bound")),
              5000,
            );
          }),
        ]);
      }
      if (retainedPass) {
        const retainedInterval = lifecycle.filter((event) => event.leaseIntervalId === retainedPass!.leaseIntervalId);
        expect(retainedInterval.filter((event) => event.phase === "pass-start")).toHaveLength(1);
        expect(retainedInterval.at(-1)).toMatchObject({ phase: "released", reason: "idle" });
      }
      // A wake can encounter the in-flight release or find that a later poll pass satisfied the receipt.
      // Neither permits the original inactive holder to survive handoff or an uncommitted receipt to pass.
      if (fixture.shape !== "active-timeout-negative") {
        expect(wakeCompletions).toEqual([
          expect.objectContaining({
            outcome: expect.stringMatching(/^(ran|already-satisfied)$/),
            checkpointPosition: position,
          }),
        ]);
      }
      trace("receipt-wake-outcome", { firstWakeAttempt, wakeDeferrals, wakeCompletions });
      if (fixture.shape === "productive-handoff") {
        expect(firstWakeAttempt).toMatchObject({ targetActive: true });
        expect(retainedPass).toMatchObject({ processed: 1, outcome: "success", disposition: "release-pending" });
        expect(handoffSequence).toBeDefined();
        expect(yieldedLeaseFencingToken).toBeDefined();
        expect(wakeLeaseFencingToken).toBeDefined();
        expect(BigInt(wakeLeaseFencingToken!)).toBeGreaterThan(BigInt(yieldedLeaseFencingToken!));
        expect(wakeCompletions).toEqual([expect.objectContaining({ outcome: "ran", checkpointPosition: position })]);
        expect(wakeDeferrals.filter(({ sequence: deferredSequence }) => deferredSequence > handoffSequence!)).toEqual(
          [],
        );
        const orderedPhases = [
          "seed-checkpoint-committed",
          "productive-backlog-appended",
          "pre-receipt-backlog-gate-entered",
          "gated-seed-checkpoint-readback",
          "receipt",
          "read-start",
          "wake-observed-lease-busy",
          "first-gate-released",
          "productive-handoff-released",
          "wake-completed",
        ];
        const phaseIndices = orderedPhases.map((phase) => tracePhases.indexOf(phase));
        expect(phaseIndices.every((index) => index >= 0)).toBe(true);
        expect(phaseIndices).toEqual([...phaseIndices].sort((left, right) => left - right));
        postHandoffPassGate!.resolve();
      }
      if (fixture.shape !== "active-timeout-negative") {
        expect(readDurationMs).toBeDefined();
        expect(response.status).toBe(200);
        const expectedEvent = fixture.shape === "filtered-idle-settlement" ? initial.at(-1)! : appended.at(-1)!;
        expect(await response.json()).toEqual([
          { position: expectedEvent.globalPosition, event_id: expectedEvent.eventId },
        ]);
      }
      const durableAfterRead = await targetPool.query<{ last_global_position: string }>(
        "SELECT last_global_position::text FROM event_subscription_checkpoints WHERE checkpoint_key = $1",
        [checkpointKey],
      );
      if (fixture.shape !== "active-timeout-negative") {
        expect(durableAfterRead.rows).toEqual([{ last_global_position: position }]);
        expect(readDurationMs).toBeLessThan(fixture.timeoutMs);
      }
      expect(elapsedMs).toBeLessThan(5000);
      expect(omittedRecords).toBe(0);
      passed = true;
    } catch (error) {
      trace("case-failed", { error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      onHandoff = undefined;
      if (clientTimer) clearTimeout(clientTimer);
      try {
        trace("read-bound-snapshot-start", { passed });
        const checkpoints = await targetPool.query(
          "SELECT checkpoint_key, last_global_position::text FROM event_subscription_checkpoints ORDER BY checkpoint_key",
        );
        const visible = await targetPool.query(`SELECT position::text, event_id FROM ${ownedTable}`);
        trace("read-bound-durable-state", { checkpoints: checkpoints.rows, visible: visible.rows });
      } finally {
        trace("cleanup-start", { passed });
        targetPassGate?.resolve();
        postHandoffPassGate?.resolve();
        await Promise.all([pollLoop?.stop(), wakeLoop?.stop()]);
        console.info(
          JSON.stringify({
            attribution: "busy-group-pass-attribution",
            case: fixture.shape,
            phase: "trace-complete",
            passed,
            traceBytes,
            omittedRecords,
          }),
        );
      }
    }
  });
});

describe("subscription pass checkpoint bounds Postgres", () => {
  let pools: Readonly<Record<"checkpoint", PgTransactionalPool>>;
  let databaseName: string;

  beforeAll(async () => {
    if (!adminDatabaseUrl) throw new Error("TEST_DATABASE_URL is required for checkpoint bounds DB tests.");
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, ["checkpoint"], "checkpoint_bounds");
    databaseName = new URL(urls.checkpoint).pathname.slice(1);
    await ensureMultiContextTestDatabases(adminDatabaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it.each(["api-wait", "relay"] as const)(
    "idle-tail-wake-durable-settlement / idle-tail-wake-safety: %s survives a fresh API and repeated wakes",
    async (origin) => {
      const module = defineBoundedContextModule({
        manifest: {
          contextName: "checkpoint",
          apiBasePath: "/checkpoint",
          streamPrefix: "checkpoint.",
          eventSubscriptions: ["sell-list", "session"].map((name) => ({
            sourceContextName: "checkpoint",
            projectionName: name,
            subscriptionVersion: 1,
            projectionHandlerSetNames: [name],
            eventTypes: [`checkpoint.${name}`],
          })),
          projectionGroups: ["sell-list", "session"].map((name) => ({
            projectionName: name,
            sourceContextNames: ["checkpoint"],
            ownedTables: [name === "sell-list" ? "sell_list_owned" : "session_owned"],
            resetStrategy: "truncate-owned-tables" as const,
          })),
        },
        schemaSql: `CREATE TABLE sell_list_owned (event_id text PRIMARY KEY, position bigint NOT NULL);
          CREATE TABLE session_owned (event_id text PRIMARY KEY, position bigint NOT NULL)`,
        createServices: () => ({}),
        buildApis: () => [],
        buildSubscriptions: () =>
          ["sell-list", "session"].map((name) => ({
            subscriptionName: `checkpoint.${name}`,
            projectionName: name,
            sourceContextName: "checkpoint",
            subscriptionVersion: 1,
            eventTypes: [`checkpoint.${name}`],
            streamPrefixes: [`checkpoint.${name}-`],
            handlers: {
              [`checkpoint.${name}`]: async (event, context) => {
                const table = name === "sell-list" ? "sell_list_owned" : "session_owned";
                await context!.db!.query(`INSERT INTO ${table} VALUES ($1, $2::bigint)`, [
                  event.id,
                  event.globalPosition,
                ]);
              },
            },
          })),
      });
      await bootstrapContextDatabase(module, pools.checkpoint);
      await pools.checkpoint.query(platformControlPlaneSchemaSql);
      await pools.checkpoint.query(platformWorkSignalStoreSchemaSql);
      const mount = () =>
        createMountedContextTestRuntime([{ contextName: "checkpoint", module, pool: pools.checkpoint, ports: {} }]);
      const runtime = mount();
      const checkpointKeys = runtime.projectionGroups
        .map((group) => group.subscriptionRunners[0]!.checkpointKey)
        .sort();
      const session = runtime.projectionGroups.find((group) => group.projectionName === "session")!;
      const subscription = session.subscriptionRunners[0]!;
      const controlPlane = createPostgresPlatformControlPlane(pools.checkpoint);
      const signals = createPostgresWorkSignalStore(pools.checkpoint, { readConsistencyGateway: {} });
      const store = createPostgresEventStore({ pool: pools.checkpoint });
      const append = (name: string) =>
        store.appendToStream({
          streamId: `checkpoint.sell-list-${name}`,
          expectedVersion: "no_stream",
          events: [{ eventType: "checkpoint.sell-list", payload: {} }],
          context: {
            tenantId: "tenant_test" as never,
            audit: { performedByUserId: "user_test" as never, forAccountId: "account_test" as never },
          },
        });
      const first = (await append("first"))[0]!;
      // Prime the same runner closures used by the scheduler, without forced settlement.
      const primedAt = Date.now();
      for (const group of runtime.projectionGroups) {
        const worker = createProjectionGroupWorkerRunner(group);
        await worker.runOnce();
        await worker.runOnce();
      }
      expect((await subscription.refreshStatus()).lastGlobalPosition).toBe(first.globalPosition);
      await pools.checkpoint.query(`
        CREATE TABLE checkpoint_writes (checkpoint_key text NOT NULL);
        CREATE FUNCTION count_checkpoint_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO checkpoint_writes VALUES (NEW.checkpoint_key); RETURN NEW; END $$;
        CREATE TRIGGER count_checkpoint_write AFTER INSERT OR UPDATE ON event_subscription_checkpoints
          FOR EACH ROW EXECUTE FUNCTION count_checkpoint_write();
      `);
      const event = (await append("second"))[0]!;
      const unrelatedKey = `unrelated:${event.eventId}`;
      await pools.checkpoint.query(
        `INSERT INTO event_subscription_checkpoints
          (checkpoint_key, projection_name, source_context_name, subscription_version, last_global_position, updated_at)
         VALUES ($1, $1, 'checkpoint', 1, $2::bigint, now())`,
        [unrelatedKey, event.globalPosition],
      );
      const before = await subscription.refreshStatus();
      expect(before.lastGlobalPosition).toBe(first.globalPosition);
      expect(before.sourceHeadGlobalPosition).toBe(event.globalPosition);
      expect(BigInt(event.globalPosition) - BigInt(first.globalPosition)).toBeLessThan(100n);
      const receipt = encodeFreshWriteReceipt({
        observedAtMs: Date.now(),
        sources: [
          { sourceContextName: "checkpoint", maxGlobalPosition: event.globalPosition, eventIds: [event.eventId] },
        ],
      });
      const headers = { [CHASE_SETS_READ_AFTER_WRITE_HEADER]: receipt };
      const wakeEnqueueGate = testGate();
      const wakeEnqueues: Promise<number>[] = [];
      // A timed-out API may leave its wake enqueue running. Hold that boundary deterministically.
      const workSignalGateway: NonNullable<typeof signals.readConsistencyGateway> = {
        ...signals.readConsistencyGateway,
        requestWake: (input) => {
          const work = (async () => {
            wakeEnqueueGate.enter();
            await wakeEnqueueGate.promise;
            return signals.readConsistencyGateway!.requestWake!({
              ...input,
              metadata: { ...input.metadata, testOperationEventId: event.eventId },
            });
          })();
          wakeEnqueues.push(work);
          return work;
        },
      };
      const createApi = (groups: typeof runtime.projectionGroups) => {
        const app = new Hono();
        attachReadConsistencyMiddleware(app, [{ contextName: "checkpoint", mountPath: "/checkpoint" }], groups, {
          timeoutMs: 100,
          pollIntervalMs: 10,
          workSignalGateway,
        });
        app.get("/checkpoint/composite-review", async (c) =>
          c.json(
            (await pools.checkpoint.query("SELECT event_id, position::text FROM sell_list_owned ORDER BY position"))
              .rows,
          ),
        );
        return app;
      };
      const app = createApi(runtime.projectionGroups);
      if (origin === "relay") {
        for (const group of runtime.projectionGroups) {
          await signals.enqueueProjectionWakeIntent({
            sourceContextName: "checkpoint",
            targetContextName: "checkpoint",
            projectionName: group.projectionName,
            checkpointKey: group.subscriptionRunners[0]!.checkpointKey,
            requiredPosition: event.globalPosition,
            priorityLane: "hot",
            origin,
            metadata: { testOperationEventId: event.eventId },
          });
        }
      } else {
        const pending = await app.request("/checkpoint/composite-review", { headers });
        expect(pending.status).toBe(503);
        expect(await pending.json()).toMatchObject({
          error: { code: "projection_freshness_timeout", waitMode: "target-context" },
        });
        await wakeEnqueueGate.entered;
      }
      wakeEnqueueGate.resolve();
      expect(await Promise.all(wakeEnqueues)).toEqual(origin === "api-wait" ? [2] : []);
      const wakeRows = await pools.checkpoint.query(
        `SELECT current_database() AS database, checkpoint_key, state, required_position::text AS required
         FROM platform_projection_wake_intents
         WHERE current_database() = $1 AND checkpoint_key = ANY($2::text[])
           AND required_position = $3::bigint AND metadata->>'testOperationEventId' = $4
         ORDER BY checkpoint_key`,
        [databaseName, checkpointKeys, event.globalPosition, event.eventId],
      );
      console.info(
        JSON.stringify({
          proof: "idle-tail-wake",
          origin,
          operation: event.eventId,
          phase: "enqueued",
          rows: wakeRows.rows,
        }),
      );
      expect.soft(wakeRows.rows).toEqual(
        checkpointKeys.map((checkpoint_key) => ({
          database: databaseName,
          checkpoint_key,
          state: "queued",
          required: event.globalPosition,
        })),
      );
      const [scheduler] = createProjectionWakeSchedulerRunners({
        workerId: "idle-tail-worker",
        controlPlane,
        workSignalStore: signals,
        projectionGroups: runtime.projectionGroups,
        lanes: [{ lane: "hot", runnerCount: 1 }],
      });
      await scheduler.runOnce();
      expect(Date.now() - primedAt, "test must remain inside the ordinary idle heartbeat").toBeLessThan(60_000);
      const durable = await subscription.refreshStatus();
      const progress = await pools.checkpoint.query(
        `SELECT current_database() AS database, c.checkpoint_key, c.last_global_position::text AS checkpoint, r.ready_position::text AS readiness,
          w.state, w.origin, w.required_position::text AS required
         FROM event_subscription_checkpoints c
         JOIN platform_projection_checkpoint_readiness r USING (checkpoint_key)
         JOIN platform_projection_wake_intents w USING (checkpoint_key)
         WHERE current_database() = $1 AND c.checkpoint_key = ANY($2::text[])
           AND w.required_position = $3::bigint AND w.metadata->>'testOperationEventId' = $4
           AND r.source_context_name = w.source_context_name
           AND r.metadata->>'wakeIntentId' = w.wake_intent_id
         ORDER BY c.checkpoint_key`,
        [databaseName, checkpointKeys, event.globalPosition, event.eventId],
      );
      console.info(
        JSON.stringify({
          proof: "idle-tail-wake",
          origin,
          operation: event.eventId,
          phase: "settled",
          rows: progress.rows,
        }),
      );
      // Soft assertions retain the main's false-completion/read-failure evidence together.
      expect.soft(progress.rows).toEqual(
        checkpointKeys.map((checkpoint_key) => ({
          database: databaseName,
          checkpoint_key,
          checkpoint: event.globalPosition,
          readiness: event.globalPosition,
          state: "completed",
          origin,
          required: event.globalPosition,
        })),
      );
      expect.soft(durable.lastGlobalPosition).toBe(event.globalPosition);
      expect
        .soft(
          (
            await pools.checkpoint.query(
              "SELECT count(*)::integer AS count FROM checkpoint_writes WHERE checkpoint_key = $1",
              [subscription.checkpointKey],
            )
          ).rows,
        )
        .toEqual([{ count: 1 }]);
      const fresh = await app.request("/checkpoint/composite-review", { headers });
      expect.soft(fresh.status).toBe(200);
      if (fresh.status === 200)
        expect(await fresh.json()).toEqual([
          { event_id: first.eventId, position: first.globalPosition },
          { event_id: event.eventId, position: event.globalPosition },
        ]);
      expect((await pools.checkpoint.query("SELECT * FROM session_owned")).rows).toEqual([]);
      const freshApi = await createApi(mount().projectionGroups).request("/checkpoint/composite-review", { headers });
      expect.soft(freshApi.status).toBe(200);
      if (freshApi.status === 200)
        expect(await freshApi.json()).toEqual([
          { event_id: first.eventId, position: first.globalPosition },
          { event_id: event.eventId, position: event.globalPosition },
        ]);

      const checkpointRows = () =>
        pools.checkpoint.query(
          `SELECT checkpoint_key, last_global_position::text, xmin::text FROM event_subscription_checkpoints
           WHERE checkpoint_key = ANY($1::text[]) ORDER BY checkpoint_key`,
          [checkpointKeys],
        );
      const saved = (await checkpointRows()).rows;
      expect(saved).toHaveLength(checkpointKeys.length);
      for (const group of runtime.projectionGroups) {
        await signals.enqueueProjectionWakeIntent({
          sourceContextName: "checkpoint",
          targetContextName: "checkpoint",
          projectionName: group.projectionName,
          checkpointKey: group.subscriptionRunners[0]!.checkpointKey,
          requiredPosition: event.globalPosition,
          priorityLane: "hot",
          origin,
          metadata: { testOperationEventId: event.eventId },
        });
      }
      await scheduler.runOnce();
      await scheduler.runOnce();
      expect((await checkpointRows()).rows).toEqual(saved);
      expect(
        (
          await pools.checkpoint.query(
            `SELECT checkpoint_key, count(*)::integer AS count FROM checkpoint_writes
             WHERE checkpoint_key = ANY($1::text[]) GROUP BY checkpoint_key ORDER BY checkpoint_key`,
            [checkpointKeys],
          )
        ).rows,
      ).toEqual(
        runtime.projectionGroups
          .map((group) => ({
            checkpoint_key: group.subscriptionRunners[0]!.checkpointKey,
            count: 1,
          }))
          .sort((left, right) => left.checkpoint_key.localeCompare(right.checkpoint_key)),
      );
      expect(
        (
          await pools.checkpoint.query(
            "SELECT last_global_position::text FROM event_subscription_checkpoints WHERE checkpoint_key = $1",
            [unrelatedKey],
          )
        ).rows,
      ).toEqual([{ last_global_position: event.globalPosition }]);
    },
  );

  it.each([false, true])(
    "keeps receipt E pending until its owned application commits (refresh=%s)",
    async (refresh) => {
      const makeBarrier = () => {
        let enter!: () => void;
        let release!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          entered,
          release,
          wait: async () => {
            enter();
            await released;
          },
        };
      };
      const firstApplication = makeBarrier();
      const nextApplication = makeBarrier();
      const appliedIds: string[] = [];
      const module = defineBoundedContextModule({
        manifest: {
          contextName: "checkpoint",
          apiBasePath: "/checkpoint",
          streamPrefix: "checkpoint.",
          eventSubscriptions: [
            {
              sourceContextName: "checkpoint",
              projectionName: "checkpoint-owned",
              subscriptionVersion: 1,
              projectionHandlerSetNames: ["checkpoint-owned"],
              eventTypes: ["checkpoint.recorded"],
            },
          ],
          projectionGroups: [
            {
              projectionName: "checkpoint-owned",
              sourceContextNames: ["checkpoint"],
              ownedTables: ["checkpoint_owned"],
              resetStrategy: "truncate-owned-tables",
            },
          ],
        },
        schemaSql:
          "CREATE TABLE checkpoint_owned (id integer PRIMARY KEY, event_id text NOT NULL, position bigint NOT NULL)",
        createServices: () => ({}),
        buildApis: () => [],
        buildSubscriptions: () => [
          {
            subscriptionName: "checkpoint.owned",
            projectionName: "checkpoint-owned",
            sourceContextName: "checkpoint",
            subscriptionVersion: 1,
            batchSize: 3,
            eventTypes: ["checkpoint.recorded"],
            handlers: {
              "checkpoint.recorded": async (event, context) => {
                await context!.db!.query(
                  `INSERT INTO checkpoint_owned VALUES (1, $1, $2::bigint)
               ON CONFLICT (id) DO UPDATE SET event_id = EXCLUDED.event_id, position = EXCLUDED.position`,
                  [event.id, event.globalPosition],
                );
                appliedIds.push(String(event.id));
                await (event.globalPosition === "1" ? firstApplication : nextApplication).wait();
              },
            },
          },
        ],
      });
      await bootstrapContextDatabase(module, pools.checkpoint);
      await pools.checkpoint.query(platformControlPlaneSchemaSql);
      await pools.checkpoint.query(platformWorkSignalStoreSchemaSql);
      const runtime = createMountedContextTestRuntime([
        { contextName: "checkpoint", module, pool: pools.checkpoint, ports: {} },
      ]);
      const group = runtime.projectionGroups[0]!;
      const subscription = group.subscriptionRunners[0]!;
      const worker = createProjectionGroupWorkerRunner(group, {
        onCheckpointsAdvanced: createCheckpointReadinessRecorder(createPostgresWorkSignalStore(pools.checkpoint)),
      });
      const controlPlane = createPostgresPlatformControlPlane(pools.checkpoint);
      const lease = await controlPlane.acquireLease({
        leaseName: createWorkerRunnerLeaseName(worker),
        ownerId: "checkpoint-bound-worker",
        ttlMs: 30_000,
      });
      expect(lease).not.toBeNull();
      if (!lease) throw new Error("Checkpoint bounds worker did not acquire its group lease.");
      const context = { ownerId: lease.ownerId, fencingToken: lease.fencingToken, settleIdleCheckpoints: true };
      const store = createPostgresEventStore({ pool: pools.checkpoint });
      const append = (streamId: string) =>
        store.appendToStream({
          streamId,
          expectedVersion: "no_stream",
          events: [{ eventType: "checkpoint.recorded", payload: {} }],
          context: {
            tenantId: "tenant_test" as never,
            audit: { performedByUserId: "user_test" as never, forAccountId: "account_test" as never },
          },
        });
      const readOwned = async () =>
        (await pools.checkpoint.query("SELECT event_id, position::text FROM checkpoint_owned WHERE id = 1")).rows;
      const readProgress = async () =>
        (
          await pools.checkpoint.query(
            `SELECT c.last_global_position::text AS checkpoint, c.lease_owner_id, c.lease_fencing_token::text,
              r.ready_position::text AS readiness
       FROM event_subscription_checkpoints c
       JOIN platform_projection_checkpoint_readiness r USING (checkpoint_key)
       WHERE c.checkpoint_key = $1`,
            [subscription.checkpointKey],
          )
        ).rows;
      const app = new Hono();
      attachReadConsistencyMiddleware(app, [{ contextName: "checkpoint", mountPath: "/checkpoint" }], [group], {
        // Immediate predicate probe, not a product latency/deadline test.
        timeoutMs: 0,
      });
      app.get("/checkpoint/owned", async (c) => c.json(await readOwned()));
      let activePass: ReturnType<typeof worker.runOnce> | undefined;
      try {
        const first = await append("checkpoint.first");
        expect(first[0]!.globalPosition).toBe("1");
        activePass = worker.runOnce(context);
        await firstApplication.entered;
        const appended = await append("checkpoint.next");
        const event = appended[0]!;
        expect(event.globalPosition).toBe("2");
        if (refresh) {
          await worker.refreshPriority!();
          expect(subscription.getStatus()).toMatchObject({
            sourceHeadGlobalPosition: "2",
            lastGlobalPosition: "0",
            outstandingEventCount: "2",
            state: "running",
          });
        }
        firstApplication.release();
        expect(await activePass).toMatchObject({ processed: 1, lastGlobalPosition: "1" });
        activePass = undefined;
        expect(await readOwned()).toEqual([{ event_id: first[0]!.eventId, position: "1" }]);
        expect(await readProgress()).toEqual([
          {
            checkpoint: "1",
            readiness: "1",
            lease_owner_id: lease.ownerId,
            lease_fencing_token: lease.fencingToken,
          },
        ]);
        const headers = {
          [CHASE_SETS_READ_AFTER_WRITE_HEADER]: encodeFreshWriteReceipt({
            observedAtMs: Date.now(),
            sources: [
              { sourceContextName: "checkpoint", maxGlobalPosition: event.globalPosition, eventIds: [event.eventId] },
            ],
          }),
        };
        const pending = await app.request("/checkpoint/owned", { headers });
        expect(pending.status).toBe(503);
        expect(await pending.json()).toMatchObject({
          error: {
            code: "projection_freshness_timeout",
            pending: [
              {
                lastGlobalPosition: "1",
                requiredGlobalPosition: "2",
              },
            ],
          },
        });
        expect(appliedIds).toEqual([first[0]!.eventId]);
        activePass = worker.runOnce(context);
        await nextApplication.entered;
        expect(await readOwned()).toEqual([{ event_id: first[0]!.eventId, position: "1" }]);
        expect((await app.request("/checkpoint/owned", { headers })).status).toBe(503);
        nextApplication.release();
        expect(await activePass).toMatchObject({ processed: 1, lastGlobalPosition: "2" });
        activePass = undefined;
        expect(await readProgress()).toEqual([
          {
            checkpoint: "2",
            readiness: "2",
            lease_owner_id: lease.ownerId,
            lease_fencing_token: lease.fencingToken,
          },
        ]);
        const fresh = await app.request("/checkpoint/owned", { headers });
        expect(fresh.status).toBe(200);
        expect(await fresh.json()).toEqual([{ event_id: event.eventId, position: "2" }]);
        expect(await worker.runOnce(context)).toMatchObject({ processed: 0, lastGlobalPosition: "2" });
        expect(appliedIds).toEqual([first[0]!.eventId, event.eventId]);
      } finally {
        firstApplication.release();
        nextApplication.release();
        try {
          await activePass;
        } finally {
          await controlPlane.releaseLease(lease);
        }
      }
    },
  );
});

describe("projection-group-recovery-marker Postgres", () => {
  let pools: Readonly<Record<"marker", PgTransactionalPool>>;
  let failProjection = false;
  const makeModule = (projectionRevision = 1, includeDependent = false) =>
    defineBoundedContextModule({
      manifest: {
        contextName: "marker",
        apiBasePath: "/marker",
        streamPrefix: "marker.",
        eventSubscriptions: [
          {
            sourceContextName: "marker",
            projectionName: "worker-marker",
            subscriptionVersion: 1,
            projectionHandlerSetNames: ["worker-marker"],
            eventTypes: ["marker.recorded"],
            streamPrefixes: ["marker."],
          },
          ...(includeDependent
            ? [
                {
                  sourceContextName: "marker",
                  projectionName: "worker-marker-dependent",
                  subscriptionVersion: 1,
                  projectionHandlerSetNames: ["worker-marker-dependent"],
                  eventTypes: ["marker.recorded"],
                  streamPrefixes: ["marker."],
                },
              ]
            : []),
        ],
        projectionGroups: [
          {
            projectionName: "worker-marker",
            sourceContextNames: ["marker"],
            projectionRevision,
            ownedTables: ["worker_marker_items"],
            resetStrategy: "truncate-owned-tables",
          },
          ...(includeDependent
            ? [
                {
                  projectionName: "worker-marker-dependent",
                  sourceContextNames: ["marker"],
                  ownedTables: ["worker_marker_dependent_items"],
                  resetStrategy: "truncate-owned-tables" as const,
                },
              ]
            : []),
        ],
      },
      schemaSql: `CREATE TABLE worker_marker_items (item_id text PRIMARY KEY);
      CREATE TABLE worker_marker_truncates (projection_name text NOT NULL);
      CREATE FUNCTION record_worker_marker_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO worker_marker_truncates VALUES (TG_TABLE_NAME); RETURN NULL; END;
      $$;
      CREATE TRIGGER worker_marker_truncate AFTER TRUNCATE ON worker_marker_items
        EXECUTE FUNCTION record_worker_marker_truncate();`,
      createServices: () => ({}),
      buildApis: () => [],
      buildSubscriptions: () => [
        {
          subscriptionName: "marker.worker",
          projectionName: "worker-marker",
          sourceContextName: "marker",
          subscriptionVersion: 1,
          eventTypes: ["marker.recorded"],
          streamPrefixes: ["marker."],
          handlers: {
            "marker.recorded": async (event, context) => {
              if (failProjection) throw new Error("marker projection blocked");
              await context!.db!.query("INSERT INTO worker_marker_items VALUES ($1) ON CONFLICT DO NOTHING", [
                event.streamId,
              ]);
            },
          },
        },
        ...(includeDependent
          ? [
              {
                subscriptionName: "marker.dependent",
                projectionName: "worker-marker-dependent",
                sourceContextName: "marker",
                subscriptionVersion: 1,
                eventTypes: ["marker.recorded"],
                streamPrefixes: ["marker."],
                handlers: {
                  "marker.recorded": async (
                    event: Parameters<ProjectorHandler>[0],
                    context?: Parameters<ProjectorHandler>[1],
                  ) => {
                    await context!.db!.query(
                      "INSERT INTO worker_marker_dependent_items VALUES ($1) ON CONFLICT DO NOTHING",
                      [event.streamId],
                    );
                  },
                },
              },
            ]
          : []),
      ],
    });
  const module = makeModule();
  beforeAll(async () => {
    if (!adminDatabaseUrl) throw new Error("TEST_DATABASE_URL is required for worker recovery DB tests.");
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, ["marker"], "worker_marker");
    await ensureMultiContextTestDatabases(adminDatabaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    failProjection = false;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(module, pools.marker);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const makeGroup = (revision = 1) =>
    createMountedContextTestRuntime([
      { contextName: "marker", module: makeModule(revision), pool: pools.marker, ports: {} },
    ]).projectionGroups[0];
  const readRebuild = async () => {
    const result = await pools.marker.query(`SELECT active_generation::text, rebuilding_generation::text,
      target_projection_revision, state, started_at::text, cutover_at::text
      FROM event_projection_group_generations WHERE projection_name = 'worker-marker'`);
    return result.rows[0];
  };
  const truncateCount = async () => {
    const result = await pools.marker.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM worker_marker_truncates",
    );
    return result.rows[0].count;
  };
  const seedStaleRevision = async () => {
    const store = createPostgresEventStore({ pool: pools.marker });
    await store.appendToStream({
      streamId: "marker.rebuild",
      expectedVersion: "no_stream",
      events: [{ eventType: "marker.recorded", payload: {} }],
      context: {
        tenantId: "tenant_test" as never,
        audit: { performedByUserId: "user_test" as never, forAccountId: "account_test" as never },
      },
    });
    await syncProjectionGroup(makeGroup());
  };

  it.each([false, true])(
    "resumes one stale-revision generation and its committed checkpoint after a drain error (restart=%s)",
    async (restart) => {
      await seedStaleRevision();
      const group = makeGroup(2);
      const subscription = group.subscriptionRunners[0];
      let injectFailure = true;
      const markRevisionSynced = vi.fn(group.markRevisionSynced);
      const workerGroup = {
        ...group,
        markRevisionSynced,
        subscriptionRunners: [
          {
            ...subscription,
            runOnce: async (context?: ProjectionRunContext) => {
              const result = await subscription.runOnce(context);
              if (injectFailure) {
                injectFailure = false;
                throw new Error("injected drain error after checkpoint commit");
              }
              return result;
            },
          },
        ],
      };
      let worker = createProjectionGroupWorkerRunner(workerGroup);
      await expect(worker.runOnce()).rejects.toThrow("injected drain error");
      const rebuilding = await readRebuild();
      expect(rebuilding).toMatchObject({
        active_generation: "1",
        rebuilding_generation: "2",
        target_projection_revision: 2,
        state: "rebuilding",
      });
      expect(await truncateCount()).toBe(1);
      expect(markRevisionSynced).not.toHaveBeenCalled();
      const checkpoint = await pools.marker.query(
        "SELECT last_global_position::text FROM event_subscription_checkpoints",
      );
      expect(checkpoint.rows).toEqual([{ last_global_position: "1" }]);
      if (restart) worker = createProjectionGroupWorkerRunner({ ...makeGroup(2), markRevisionSynced });
      await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0 });
      expect(markRevisionSynced).toHaveBeenCalledTimes(1);
      const settled = await readRebuild();
      expect(settled).toMatchObject({
        active_generation: "2",
        rebuilding_generation: null,
        target_projection_revision: 2,
        state: "active",
        started_at: rebuilding.started_at,
      });
      expect(await truncateCount()).toBe(1);
      const revision = await pools.marker.query("SELECT projection_revision FROM event_projection_group_revisions");
      expect(revision.rows).toEqual([{ projection_revision: 2 }]);
      await worker.runOnce();
      expect(await readRebuild()).toEqual(settled);
      expect(await truncateCount()).toBe(1);
    },
  );

  it.each([
    { target: 1, storedRevision: 1 },
    { target: null, storedRevision: 1 },
    { target: 1, storedRevision: 2 },
    { target: null, storedRevision: 2 },
  ])(
    "projection-group-revision-mismatch replaces target $target once (stored=$storedRevision) and fences superseded completion",
    async ({ target, storedRevision }) => {
      await seedStaleRevision();
      const prior = makeGroup();
      const staleToken = await resetProjectionGroup(prior);
      await pools.marker.query("UPDATE event_projection_group_revisions SET projection_revision = $1", [
        storedRevision,
      ]);
      if (target === null) {
        await pools.marker.query(
          "ALTER TABLE event_projection_group_generations DROP COLUMN target_projection_revision",
        );
        // Upgrade it the way a release does, from the migration ledger.
        await pools.marker.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [
          "20261228_event_store_table_upgrades",
        ]);
        await bootstrapContextDatabase({ contextName: "marker", schemaSql: "" }, pools.marker);
      } else {
        await pools.marker.query("UPDATE event_projection_group_generations SET target_projection_revision = $1", [
          target,
        ]);
      }
      const group = makeGroup(2);
      await expect(group.markRevisionSynced(staleToken)).rejects.toThrow("rejected stale rebuild token");
      await expect(group.completeGenerationRebuild!(staleToken!)).rejects.toThrow("rejected stale rebuild token");
      const worker = createProjectionGroupWorkerRunner(group);
      await expect(worker.runOnce()).resolves.toMatchObject({ processed: 1 });
      const current = await readRebuild();
      expect(current).toMatchObject({ rebuilding_generation: "3", target_projection_revision: 2, state: "rebuilding" });
      expect(await truncateCount()).toBe(2);
      await expect(prior.markRevisionSynced(staleToken)).rejects.toThrow("rejected stale rebuild token");
      await expect(prior.completeGenerationRebuild!(staleToken!)).rejects.toThrow("rejected stale rebuild token");
      expect(await readRebuild()).toEqual(current);
      await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0 });
      expect(await readRebuild()).toMatchObject({
        active_generation: "3",
        rebuilding_generation: null,
        state: "active",
      });
      expect(await truncateCount()).toBe(2);
    },
  );

  it("rolls back the target revision, generation, truncate and checkpoint reset together", async () => {
    await seedStaleRevision();
    const group = makeGroup(2);
    const before = await readRebuild();
    const checkpoints = await pools.marker.query("SELECT * FROM event_subscription_checkpoints");
    const subscription = group.subscriptionRunners[0];
    await expect(
      resetProjectionGroup({
        ...group,
        subscriptionRunners: [
          {
            ...subscription,
            reset: async (context, options) => {
              await subscription.reset(context, options);
              throw new Error("injected reset failure");
            },
          },
        ],
      }),
    ).rejects.toThrow("injected reset failure");
    expect(await readRebuild()).toEqual(before);
    expect(await truncateCount()).toBe(0);
    expect((await pools.marker.query("SELECT * FROM event_subscription_checkpoints")).rows).toEqual(checkpoints.rows);
    expect((await pools.marker.query("SELECT item_id FROM worker_marker_items")).rows).toEqual([
      { item_id: "marker.rebuild" },
    ]);
  });

  it.each([false, true])("projection-group-recovery-dependent survives owner resume (restart=%s)", async (restart) => {
    await seedStaleRevision();
    await pools.marker.query(`CREATE TABLE worker_marker_dependent_items
      (item_id text PRIMARY KEY REFERENCES worker_marker_items(item_id));
      CREATE TRIGGER worker_marker_dependent_truncate AFTER TRUNCATE ON worker_marker_dependent_items
        EXECUTE FUNCTION record_worker_marker_truncate();`);
    const makeGroups = () =>
      createMountedContextTestRuntime([
        {
          contextName: "marker",
          module: makeModule(2, true),
          pool: pools.marker,
          ports: {},
        },
      ]).projectionGroups;
    const groups = makeGroups();
    const owner = groups.find((group) => group.projectionName === "worker-marker")!;
    const dependent = groups.find((group) => group.projectionName === "worker-marker-dependent")!;
    const subscription = owner.subscriptionRunners[0];
    let fail = true;
    let worker = createProjectionGroupWorkerRunner({
      ...owner,
      subscriptionRunners: [
        {
          ...subscription,
          runOnce: async (context?: ProjectionRunContext) => {
            const result = await subscription.runOnce(context);
            if (fail) {
              fail = false;
              throw new Error("owner drain failure");
            }
            return result;
          },
        },
      ],
    });
    await expect(worker.runOnce()).rejects.toThrow("owner drain failure");
    const ownerRebuild = await readRebuild();
    const readDependent = () =>
      loadProjectionGroupGeneration(pools.marker, {
        targetContextName: "marker",
        projectionName: "worker-marker-dependent",
      });
    expect(await readDependent()).toMatchObject({ state: "failed" });
    const dependentWorker = createProjectionGroupWorkerRunner(dependent);
    await expect(dependentWorker.runOnce()).resolves.toMatchObject({ processed: 1 });
    await dependentWorker.runOnce();
    const dependentSettled = await readDependent();
    expect(dependentSettled).toMatchObject({ state: "active" });
    const truncates = await truncateCount();
    if (restart)
      worker = createProjectionGroupWorkerRunner(
        makeGroups().find((group) => group.projectionName === "worker-marker")!,
      );
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(await readRebuild()).toMatchObject({
      active_generation: ownerRebuild.rebuilding_generation,
      started_at: ownerRebuild.started_at,
      state: "active",
    });
    expect(await readDependent()).toEqual(dependentSettled);
    expect(await truncateCount()).toBe(truncates);
    const rows = await pools.marker.query("SELECT item_id FROM worker_marker_dependent_items");
    expect(rows.rows).toEqual([{ item_id: "marker.rebuild" }]);
  });

  describe.each(["absent", "zero"] as const)(
    "stopped before the first checkpoint save (checkpoint=%s)",
    (checkpoint) => {
      const streams = ["marker.a", "marker.b", "marker.c"];
      const checkpoints = checkpoint === "zero" ? ["0"] : [];
      const readItems = async () => {
        const result = await pools.marker.query("SELECT item_id FROM worker_marker_items ORDER BY item_id");
        return result.rows.map((row) => row.item_id);
      };
      const readCheckpoints = async () => {
        const result = await pools.marker.query(
          "SELECT last_global_position::text AS position FROM event_subscription_checkpoints",
        );
        return result.rows.map((row) => row.position);
      };
      // A database crash empties the unlogged tables and keeps the logged ones.
      const crashDatabase = () => pools.marker.query("TRUNCATE worker_marker_items, event_projection_recovery_markers");
      const applyWithoutCheckpoint = async () => {
        await pools.marker.query(
          "ALTER TABLE event_subscription_checkpoints ADD CONSTRAINT stop_before_checkpoint CHECK (last_global_position = 0)",
        );
        await expect(createProjectionGroupWorkerRunner(makeGroup()).runOnce()).rejects.toThrow(
          "stop_before_checkpoint",
        );
        await pools.marker.query("ALTER TABLE event_subscription_checkpoints DROP CONSTRAINT stop_before_checkpoint");
        const applied = await pools.marker.query("SELECT status FROM event_subscription_applications");
        expect(applied.rows).toEqual(streams.map(() => ({ status: "applied" })));
        expect(await readItems()).toEqual(streams);
        expect(await readCheckpoints()).toEqual(checkpoints);
      };

      beforeEach(async () => {
        if (checkpoint === "zero") await createProjectionGroupWorkerRunner(makeGroup()).runOnce();
        expect(await readCheckpoints()).toEqual(checkpoints);
        const store = createPostgresEventStore({ pool: pools.marker });
        for (const streamId of streams)
          await store.appendToStream({
            streamId,
            expectedVersion: "no_stream",
            events: [{ eventType: "marker.recorded", payload: {} }],
            context: {
              tenantId: "tenant_test" as never,
              audit: { performedByUserId: "user_test" as never, forAccountId: "account_test" as never },
            },
          });
      });

      it("recovers every row a database crash emptied", async () => {
        await applyWithoutCheckpoint();
        await crashDatabase();
        const group = makeGroup();
        // Restoring the marker here would hide the loss.
        await restoreZeroSubscriptionRecoveryMarker(pools.marker, group.subscriptionRunners[0].checkpointKey);
        expect((await pools.marker.query("SELECT 1 FROM event_projection_recovery_markers")).rows).toEqual([]);
        await group.subscriptionRunners[0].refreshStatus();
        expect(group.getStatus().recoveryRequired).toBe(true);
        const worker = createProjectionGroupWorkerRunner(group);
        await worker.runOnce();
        expect(await readItems()).toEqual(streams);
        await worker.runOnce();
        expect(await readItems()).toEqual(streams);
        expect(await readRebuild()).toMatchObject({ rebuilding_generation: null, state: "active" });
      });

      it("keeps its rows without a reset when only the worker stopped", async () => {
        await applyWithoutCheckpoint();
        await createProjectionGroupWorkerRunner(makeGroup()).runOnce();
        expect(await readItems()).toEqual(streams);
        expect(await truncateCount()).toBe(0);
      });

      it("needs no reset after a database crash when nothing was applied", async () => {
        await crashDatabase();
        const truncates = await truncateCount();
        const worker = createProjectionGroupWorkerRunner(makeGroup());
        await expect(worker.runOnce()).resolves.toMatchObject({ processed: streams.length });
        expect(await readItems()).toEqual(streams);
        expect(await truncateCount()).toBe(truncates);
      });
    },
  );

  it("restores the zero recovery marker on an empty source without resetting the group", async () => {
    const group = makeGroup();
    const { checkpointKey } = group.subscriptionRunners[0];
    const worker = createProjectionGroupWorkerRunner(group);
    const readCheckpoint = async () =>
      (
        await pools.marker.query(
          "SELECT last_global_position::text, updated_at::text FROM event_subscription_checkpoints WHERE checkpoint_key = $1",
          [checkpointKey],
        )
      ).rows;
    const readMarker = async () =>
      (
        await pools.marker.query(
          `SELECT last_global_position::text FROM event_projection_recovery_markers
           WHERE projection_kind = 'subscription' AND projection_key = $1`,
          [checkpointKey],
        )
      ).rows;

    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0 });
    const checkpoint = await readCheckpoint();
    expect(checkpoint).toMatchObject([{ last_global_position: "0" }]);
    await expect(readMarker()).resolves.toEqual([{ last_global_position: "0" }]);
    const truncates = await truncateCount();
    await pools.marker.query("DELETE FROM event_projection_recovery_markers");
    await expect(readMarker()).resolves.toEqual([]);

    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0 });
    await expect(readMarker()).resolves.toEqual([{ last_global_position: "0" }]);
    await expect(readCheckpoint()).resolves.toEqual(checkpoint);
    await expect(truncateCount()).resolves.toBe(truncates);
  });

  it("restores no zero marker for a checkpoint that moves while the restore waits", async () => {
    const group = makeGroup();
    const { checkpointKey } = group.subscriptionRunners[0];
    await createProjectionGroupWorkerRunner(group).runOnce();
    await pools.marker.query("DELETE FROM event_projection_recovery_markers");
    const markers = async () =>
      (await pools.marker.query("SELECT last_global_position::text FROM event_projection_recovery_markers")).rows;

    // The dispatcher restores without the group lease, so another writer may hold the checkpoint row.
    const writer = await pools.marker.connect();
    let restore: Promise<void> | undefined;
    try {
      await writer.query("BEGIN");
      await writer.query(
        "UPDATE event_subscription_checkpoints SET last_global_position = 5 WHERE checkpoint_key = $1",
        [checkpointKey],
      );
      restore = restoreZeroSubscriptionRecoveryMarker(pools.marker, checkpointKey);
      await vi.waitFor(
        async () =>
          expect(
            (
              await pools.marker.query(
                `SELECT 1 FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock'
                   AND query LIKE 'INSERT INTO event_projection_recovery_markers%'`,
              )
            ).rows,
          ).toHaveLength(1),
        { timeout: 5_000 },
      );
      await writer.query("COMMIT");
      await restore;
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined);
      writer.release();
      await restore?.catch(() => undefined);
    }
    await expect(markers()).resolves.toEqual([]);

    await pools.marker.query("UPDATE event_subscription_checkpoints SET last_global_position = 0");
    await restoreZeroSubscriptionRecoveryMarker(pools.marker, checkpointKey);
    await expect(markers()).resolves.toEqual([{ last_global_position: "0" }]);
  });

  it("resets and replays a positive checkpoint when its existing marker is behind", async () => {
    const group = makeGroup();
    const store = createPostgresEventStore({ pool: pools.marker });
    await store.appendToStream({
      streamId: "marker.behind",
      expectedVersion: "no_stream",
      events: [{ eventType: "marker.recorded", payload: {} }],
      context: {
        tenantId: "tenant_test" as never,
        audit: { performedByUserId: "user_test" as never, forAccountId: "account_test" as never },
      },
    });
    await syncProjectionGroup(group);
    const runner = group.subscriptionRunners[0];
    const changed = await pools.marker.query(
      `UPDATE event_projection_recovery_markers SET last_global_position = 0
       WHERE projection_kind = 'subscription' AND projection_key = $1 AND last_global_position > 0`,
      [runner.checkpointKey],
    );
    expect(changed.rowCount).toBe(1);
    const truncates = await truncateCount();

    await expect(createProjectionGroupWorkerRunner(group).runOnce()).resolves.toMatchObject({ processed: 1 });
    await expect(readRebuild()).resolves.toMatchObject({ state: "rebuilding" });
    await expect(truncateCount()).resolves.toBe(truncates + 1);
  });

  it("recovery reset, busy/blocked retention, stale capture and restart settle use the database token", async () => {
    const makeGroup = () =>
      createMountedContextTestRuntime([{ contextName: "marker", module, pool: pools.marker, ports: {} }])
        .projectionGroups[0];
    const group = makeGroup();
    const key = { targetContextName: "marker", projectionName: "worker-marker" };
    const read = () => loadProjectionGroupGeneration(pools.marker, key);
    const store = createPostgresEventStore({ pool: pools.marker });
    const append = (streamId: string) =>
      store.appendToStream({
        streamId,
        expectedVersion: "no_stream",
        events: [{ eventType: "marker.recorded", payload: {} }],
        context: {
          tenantId: "tenant_test" as never,
          audit: { performedByUserId: "user_test" as never, forAccountId: "account_test" as never },
        },
      });
    await append("marker.first");
    await syncProjectionGroup(group);
    await pools.marker.query("DELETE FROM event_projection_recovery_markers");
    const runner = group.subscriptionRunners[0];
    await runner.refreshStatus();
    expect(group.getStatus().recoveryRequired).toBe(true);
    const worker = createProjectionGroupWorkerRunner(group);
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 1 });
    await expect(read()).resolves.toEqual({ activeGeneration: "1", rebuildingGeneration: "2", state: "rebuilding" });
    await append("marker.second");
    failProjection = true;
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 1, blockedStreams: 1 });
    await expect(read()).resolves.toMatchObject({ rebuildingGeneration: "2", state: "rebuilding" });
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0, blockedStreams: 1 });
    await expect(read()).resolves.toMatchObject({ rebuildingGeneration: "2", state: "rebuilding" });
    failProjection = false;
    await expect(resetProjectionGroup(group)).resolves.toMatchObject({ generation: "3" });
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 2, blockedStreams: 0 });
    const readRevision = async () => {
      const result = await pools.marker.query(
        `SELECT projection_revision FROM event_projection_group_revisions
         WHERE target_context_name = $1 AND projection_name = $2`,
        [key.targetContextName, key.projectionName],
      );
      return result.rows;
    };
    const revisionBeforeRefusal = await readRevision();
    await expect(worker.runOnce()).rejects.toThrow("rejected stale rebuild token");
    await expect(read()).resolves.toEqual({ activeGeneration: "1", rebuildingGeneration: "3", state: "rebuilding" });
    expect(await readRevision()).toEqual(revisionBeforeRefusal);
    const restarted = createProjectionGroupWorkerRunner(makeGroup());
    await expect(restarted.runOnce()).resolves.toMatchObject({ processed: 0, blockedStreams: 0 });
    await expect(read()).resolves.toEqual({ activeGeneration: "3", rebuildingGeneration: null, state: "active" });
    await resetProjectionGroup(group);
    const crashed = createProjectionGroupWorkerRunner({
      ...group,
      subscriptionRunners: [
        {
          ...runner,
          runOnce: async () => {
            throw new Error("worker process crashed");
          },
        },
      ],
    });
    await expect(crashed.runOnce()).rejects.toThrow("worker process crashed");
    await expect(read()).resolves.toMatchObject({ rebuildingGeneration: "4", state: "rebuilding" });
    const recovered = createProjectionGroupWorkerRunner(makeGroup());
    await expect(recovered.runOnce()).resolves.toMatchObject({ processed: 2 });
    await expect(read()).resolves.toMatchObject({ state: "rebuilding" });
    await recovered.runOnce();
    await expect(read()).resolves.toEqual({ activeGeneration: "4", rebuildingGeneration: null, state: "active" });
    await restarted.runOnce();
    await expect(read()).resolves.toEqual({ activeGeneration: "4", rebuildingGeneration: null, state: "active" });
  });
});

describe("projection-group-recovery-reaction Postgres", () => {
  const sources = ["reactor", "source"] as const;
  let pools: Readonly<Record<(typeof sources)[number], PgTransactionalPool>>;
  const reactor = defineBoundedContextModule({
    manifest: {
      contextName: "reactor",
      apiBasePath: "/reactor",
      streamPrefix: "reactor.",
      eventReactions: sources.map((sourceContextName) => ({
        sourceContextName,
        reactionName: "worker-reaction",
        subscriptionVersion: 1,
        reactionHandlerSetNames: ["worker-reaction"],
        eventTypes: [`${sourceContextName}.recorded`],
        streamPrefixes: [`${sourceContextName}.`],
      })),
      projectionGroups: [
        {
          projectionName: "worker-reaction",
          handlerKind: "reaction",
          sourceContextNames: [...sources],
          ownedTables: [],
          sideEffectOnly: true,
        },
      ],
    },
    // One row per handled event, so a replay shows as repeated effects.
    schemaSql: "CREATE TABLE reactor_effects (source text NOT NULL, stream_id text NOT NULL);",
    createServices: () => ({}),
    buildApis: () => [],
    buildSubscriptions: () =>
      sources.map((sourceContextName) => ({
        subscriptionName: `reactor.${sourceContextName}`,
        handlerKind: "reaction" as const,
        projectionName: "worker-reaction",
        sourceContextName,
        subscriptionVersion: 1,
        eventTypes: [`${sourceContextName}.recorded`],
        streamPrefixes: [`${sourceContextName}.`],
        handlers: {
          [`${sourceContextName}.recorded`]: async (
            event: Parameters<ProjectorHandler>[0],
            context?: Parameters<ProjectorHandler>[1],
          ) => {
            await context!.db!.query("INSERT INTO reactor_effects VALUES ($1, $2)", [
              sourceContextName,
              event.streamId,
            ]);
          },
        },
      })),
  });
  const source = defineBoundedContextModule({
    manifest: { contextName: "source", apiBasePath: "/source", streamPrefix: "source." },
    schemaSql: "",
    createServices: () => ({}),
    buildApis: () => [],
  });
  /** One worker process: its own group, so its own cached status. */
  const makeWorker = () => {
    const group = createMountedContextTestRuntime([
      { contextName: "reactor", module: reactor, pool: pools.reactor, ports: {} },
      { contextName: "source", module: source, pool: pools.source, ports: {}, mountRole: "source-only" },
    ]).projectionGroups[0]!;
    return { group, worker: createProjectionGroupWorkerRunner(group) };
  };
  const readEffects = async () => {
    const result = await pools.reactor.query<{ source: string; count: number }>(
      "SELECT source, count(*)::int AS count FROM reactor_effects GROUP BY source",
    );
    return Object.fromEntries(result.rows.map((row) => [row.source, row.count]));
  };
  const readGeneration = () =>
    loadProjectionGroupGeneration(pools.reactor, {
      targetContextName: "reactor",
      projectionName: "worker-reaction",
    });
  const memberKey = "worker-reaction:reactor:v1";

  beforeAll(async () => {
    if (!adminDatabaseUrl) throw new Error("TEST_DATABASE_URL is required for reaction recovery DB tests.");
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, [...sources], "worker_reaction");
    await ensureMultiContextTestDatabases(adminDatabaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(reactor, pools.reactor);
    await bootstrapContextDatabase(source, pools.source);
    for (const [contextName, count] of [
      ["reactor", 3],
      ["source", 1],
    ] as const)
      for (let index = 0; index < count; index += 1)
        await createPostgresEventStore({ pool: pools[contextName] }).appendToStream({
          streamId: `${contextName}.${index}`,
          expectedVersion: "no_stream",
          events: [{ eventType: `${contextName}.recorded`, payload: {} }],
          context: {
            tenantId: "tenant_test" as never,
            audit: { performedByUserId: "user_test" as never, forAccountId: "account_test" as never },
          },
        });
    const { worker } = makeWorker();
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 4 });
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(await readEffects()).toEqual({ reactor: 3, source: 1 });
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("does not reset a healthy group on a status read before another worker saved its first checkpoint", async () => {
    // An older build applies its first events without a marker, and saves both rows at the end of its pass.
    await pools.reactor.query(`CREATE TABLE held_checkpoint AS SELECT * FROM event_subscription_checkpoints;
      CREATE TABLE held_marker AS SELECT * FROM event_projection_recovery_markers;
      DELETE FROM event_subscription_checkpoints; DELETE FROM event_projection_recovery_markers;`);
    const { group, worker } = makeWorker();
    await worker.refreshPriority!();
    expect(group.getStatus().recoveryRequired).toBe(true);
    await pools.reactor.query(`INSERT INTO event_subscription_checkpoints SELECT * FROM held_checkpoint;
      INSERT INTO event_projection_recovery_markers SELECT * FROM held_marker;`);
    const generation = await readGeneration();

    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(await readEffects()).toEqual({ reactor: 3, source: 1 });
    expect(await readGeneration()).toEqual(generation);
    expect(group.getStatus().recoveryRequired).toBe(false);
  });

  it.each([1, 2])("does not repeat a recovery another worker has run for %s pass(es)", async (passes) => {
    await pools.reactor.query("TRUNCATE event_projection_recovery_markers");
    const first = makeWorker();
    const second = makeWorker();
    for (const { group, worker } of [first, second]) {
      await worker.refreshPriority!();
      expect(group.getStatus().recoveryRequired).toBe(true);
    }
    for (let pass = 0; pass < passes; pass += 1) await first.worker.runOnce();
    expect(await readEffects()).toEqual({ reactor: 6, source: 2 });
    const { rebuildingGeneration, activeGeneration } = (await readGeneration())!;

    await expect(second.worker.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(await readEffects()).toEqual({ reactor: 6, source: 2 });
    expect(await readGeneration()).toEqual({
      activeGeneration: rebuildingGeneration ?? activeGeneration,
      rebuildingGeneration: null,
      state: "active",
    });
  });

  it("replays the healthy member too when only one member of a reaction group lost its rows", async () => {
    await pools.reactor.query("DELETE FROM event_subscription_checkpoints WHERE checkpoint_key = $1", [memberKey]);
    await pools.reactor.query("DELETE FROM event_projection_recovery_markers WHERE projection_key = $1", [memberKey]);
    const { group, worker } = makeWorker();
    await worker.refreshPriority!();
    expect(
      Object.fromEntries(
        group.getStatus().subscriptions.map((member) => [member.sourceContextName, member.recoveryRequired]),
      ),
    ).toEqual({ reactor: true, source: false });

    // The reset covers the group: the healthy member handles its events again, and effects already
    // recorded stay. Only a handler that recognises its earlier effect avoids repeating it.
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 4 });
    expect(await readEffects()).toEqual({ reactor: 6, source: 2 });
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0 });
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(await readEffects()).toEqual({ reactor: 6, source: 2 });
    expect(await readGeneration()).toMatchObject({ rebuildingGeneration: null, state: "active" });
    expect(group.getStatus()).toMatchObject({ recoveryRequired: false, caughtUp: true });
  });
});
