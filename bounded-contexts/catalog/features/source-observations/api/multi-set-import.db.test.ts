import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { WorkerStoppedError } from "@chase-sets/platform-runtime/worker-stop";
import { module as catalogModule } from "../../../index";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import type { CatalogItemServices } from "../../catalog-items/api/runtime";
import { createReferenceDataRuntime } from "../../reference-data/api/runtime";
import { createSourceObservationRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["catalog"] as const;

const context = {
  tenantId: "tnt_identity" as never,
  audit: {
    performedByUserId: "usr_identity_system" as never,
    forAccountId: "acc_identity_system" as never,
  },
};
const seriesUrl = "https://api.tcgdex.net/v2/en/series/synthetic";
const setUrlPrefix = "https://api.tcgdex.net/v2/en/sets/";
const cardUrlPrefix = "https://api.tcgdex.net/v2/en/cards/";

type JobRow = Readonly<{
  status: string;
  attempt_count: number;
  error_message: string | null;
  result: Readonly<{
    requested: number;
    failed: number;
    outcomes: readonly Readonly<{ expansionId: string; status: string }>[];
  }> | null;
}>;

describeDb("import of several sets in one job", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "catalog_source_observation_multi_set_import",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.catalog.query(composeModuleSchemaSql(catalogModule));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function createRuntime(db: CatalogRuntimeDeps["db"] = pools.catalog) {
    const deps = {
      db,
      eventStore: createPostgresEventStore({ pool: pools.catalog }),
      checkpointStore: createPostgresProjectionStore({ db: pools.catalog }),
    } as CatalogRuntimeDeps;
    return createSourceObservationRuntime(deps, {} as CatalogItemServices, createReferenceDataRuntime(deps));
  }

  /** Every set has one card; a failing set answers 404. An answer of `onSet` or `onSeries` comes instead of theirs. */
  function stubProvider(
    setIds: readonly string[],
    failing: Set<string>,
    onSet?: (setId: string) => Promise<Response | void>,
    onSeries?: () => Response | void,
  ) {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === seriesUrl) {
          const instead = onSeries?.();
          if (instead) return instead;
          return Response.json({ id: "synthetic", name: "Synthetic", sets: setIds.map((id) => ({ id, name: id })) });
        }
        if (url.startsWith(cardUrlPrefix)) {
          const id = url.slice(cardUrlPrefix.length);
          const setId = id.slice(0, -"-1".length);
          return Response.json({
            id,
            localId: "1",
            name: "Synthetic card",
            category: "Pokemon",
            rarity: "Common",
            set: { id: setId, name: setId },
            variants: { normal: true },
          });
        }
        if (!url.startsWith(setUrlPrefix)) throw new Error(`Unexpected synthetic TCGdex request: ${url}`);
        const setId = url.slice(setUrlPrefix.length);
        asked.push(setId);
        const instead = await onSet?.(setId);
        if (instead) return instead;
        return failing.has(setId)
          ? new Response("missing", { status: 404 })
          : Response.json({
              id: setId,
              name: setId,
              serie: { id: "synthetic", name: "Synthetic" },
              cardCount: { official: 1, total: 1 },
              cards: [{ id: `${setId}-1`, localId: "1", name: "Synthetic card" }],
            });
      }),
    );
    return asked;
  }

  async function enqueueImport(runtime: ReturnType<typeof createRuntime>) {
    const job = await runtime.enqueueIntegrationJob({
      action: "import",
      scope: { provider: "tcgdex", language: "en", seriesId: "synthetic" },
      context,
    });
    return job.jobId;
  }

  async function readJob(jobId: string): Promise<JobRow> {
    const { rows } = await pools.catalog.query<JobRow>(
      `SELECT status, attempt_count, error_message, result
         FROM catalog_source_observation_integration_durable_jobs
        WHERE job_id = $1`,
      [jobId],
    );
    return rows[0]!;
  }

  /** Runs one turn without waiting for the pause after the last one, or for an abandoned claim to expire. */
  async function runTurn(runtime: ReturnType<typeof createRuntime>, signal?: AbortSignal) {
    await pools.catalog.query(
      `UPDATE catalog_source_observation_integration_durable_jobs
          SET next_eligible_at = now(),
              claimed_until = CASE WHEN status = 'running' THEN now() - interval '1 second' ELSE claimed_until END`,
    );
    return runtime.processNextIntegrationJob({ claimOwnerId: "multi-set-worker", claimTtlMs: 60_000, signal });
  }

  async function runUntilEnded(runtime: ReturnType<typeof createRuntime>, jobId: string, maxTurns: number) {
    for (let turn = 1; turn <= maxTurns; turn += 1) {
      await runTurn(runtime);
      const job = await readJob(jobId);
      if (job.status === "completed" || job.status === "failed") return { job, turns: turn };
    }
    throw new Error(`The job did not end within ${maxTurns} turns.`);
  }

  const outcomesOf = (job: JobRow) => job.result?.outcomes.map(({ expansionId, status }) => [expansionId, status]);

  it("asks for every set once when an earlier set fails, and a retry asks only for the failed one", async () => {
    const failing = new Set(["set-a"]);
    const asked = stubProvider(["set-a", "set-b", "set-c"], failing);
    const runtime = createRuntime();
    const jobId = await enqueueImport(runtime);

    const { job } = await runUntilEnded(runtime, jobId, 5);

    expect(asked).toEqual(["set-a", "set-b", "set-c"]);
    expect(job).toMatchObject({ status: "completed", result: { requested: 3, failed: 1 } });
    expect(outcomesOf(job)).toEqual([
      ["set-a", "failed"],
      ["set-b", "imported"],
      ["set-c", "imported"],
    ]);
    await expect(runtime.getIntegrationJob(jobId, context)).resolves.toMatchObject({ operatorStatus: "partial" });

    asked.length = 0;
    failing.clear();
    await runtime.retryIntegrationJob({ jobId, context });
    const retried = await runUntilEnded(runtime, jobId, 3);

    expect(asked).toEqual(["set-a"]);
    expect(retried.job).toMatchObject({ status: "completed", result: { requested: 3, failed: 0 } });
    await expect(runtime.getIntegrationJob(jobId, context)).resolves.toMatchObject({ operatorStatus: "completed" });
  });

  it("imports a set that TCGdex could not send at once", async () => {
    let isBusy = true;
    const asked = stubProvider(["set-a", "set-b"], new Set(), async () => {
      if (!isBusy) return;
      isBusy = false;
      return new Response("busy", { status: 502 });
    });
    const runtime = createRuntime();
    const jobId = await enqueueImport(runtime);

    const { job } = await runUntilEnded(runtime, jobId, 3);

    expect(asked).toEqual(["set-a", "set-a", "set-b"]);
    expect(job).toMatchObject({ status: "completed", result: { requested: 2, failed: 0 } });
  });

  it("completes a job over a series when TCGdex could not send its list for a later set", async () => {
    let lists = 0;
    const asked = stubProvider(["set-a", "set-b"], new Set(), undefined, () => {
      lists += 1;
      if (lists === 2) return new Response("busy", { status: 502 });
    });
    const runtime = createRuntime();
    const jobId = await enqueueImport(runtime);
    lists = 0;

    const { job, turns } = await runUntilEnded(runtime, jobId, 3);

    expect(job).toMatchObject({ status: "completed", error_message: null, result: { requested: 2, failed: 0 } });
    expect([lists, turns]).toEqual([3, 2]);
    expect(asked).toEqual(["set-a", "set-b"]);
  });

  it("hands the job back without a failed set when its worker stops during a pause", async () => {
    const worker = new AbortController();
    let isBusy = true;
    const asked = stubProvider(["set-a", "set-b"], new Set(), async () => {
      if (!isBusy) return;
      isBusy = false;
      setTimeout(() => worker.abort(new WorkerStoppedError()), 500);
      return new Response("busy", { status: 503, headers: { "Retry-After": "30" } });
    });
    const runtime = createRuntime();
    const jobId = await enqueueImport(runtime);

    await expect(runTurn(runtime, worker.signal)).resolves.toBe(0);

    const handedBack = await readJob(jobId);
    expect(handedBack).toMatchObject({ status: "queued", attempt_count: 0, error_message: null });
    expect(outcomesOf(handedBack) ?? []).toEqual([]);
    expect(asked).toEqual(["set-a"]);

    const { job } = await runUntilEnded(runtime, jobId, 3);
    expect(job).toMatchObject({ status: "completed", result: { requested: 2, failed: 0 } });
    expect(asked).toEqual(["set-a", "set-a", "set-b"]);
  }, 45_000);

  it("ends the wait for TCGdex when an operator stops the job", async () => {
    const runtime = createRuntime();
    let jobId = "";
    const asked = stubProvider(["set-a", "set-b"], new Set(), async () => {
      await runtime.cancelIntegrationJob({ jobId, context });
      return new Response("busy", { status: 503, headers: { "Retry-After": "30" } });
    });
    jobId = await enqueueImport(runtime);

    await runTurn(runtime);

    // A wait that went on to its end would have asked for the set again.
    expect(asked).toEqual(["set-a"]);
    const job = await readJob(jobId);
    expect(job.status).not.toBe("completed");
    expect(outcomesOf(job) ?? []).toEqual([]);
  }, 45_000);

  it("finishes an import of more sets than a job has attempts", async () => {
    const setIds = Array.from({ length: 13 }, (_, index) => `set-${index + 1}`);
    const asked = stubProvider(setIds, new Set(["set-4"]));
    const runtime = createRuntime();
    const jobId = await enqueueImport(runtime);

    const { job, turns } = await runUntilEnded(runtime, jobId, 20);

    expect(job).toMatchObject({ status: "completed", error_message: null, result: { requested: 13, failed: 1 } });
    expect(asked).toEqual(setIds);
    expect(turns).toBe(13);
  });

  it("continues a job the previous release left with a set recorded twice and one attempt to go", async () => {
    const asked = stubProvider(["set-a", "set-b", "set-c"], new Set(["set-a"]));
    const runtime = createRuntime();
    const jobId = await enqueueImport(runtime);
    const failedOutcome = {
      providerKey: "tcgdex",
      languageCode: "en",
      expansionId: "set-a",
      status: "failed",
      observed: 0,
      reapplied: 0,
      reason: "TCGdex request failed with 404.",
    };
    await pools.catalog.query(
      `UPDATE catalog_source_observation_integration_durable_jobs
          SET attempt_count = 9, result = $2::jsonb
        WHERE job_id = $1`,
      [
        jobId,
        JSON.stringify({
          requested: 3,
          imported: 0,
          observed: 0,
          reapplied: 0,
          skipped: 0,
          failed: 2,
          outcomes: [failedOutcome, failedOutcome],
        }),
      ],
    );

    const { job } = await runUntilEnded(runtime, jobId, 5);

    expect(asked).toEqual(["set-b", "set-c"]);
    expect(job).toMatchObject({ status: "completed", result: { requested: 3, failed: 1 } });
    expect(outcomesOf(job)).toEqual([
      ["set-a", "failed"],
      ["set-b", "imported"],
      ["set-c", "imported"],
    ]);
  });

  it("still ends a job whose turns stop making progress", async () => {
    let interrupted: AbortController | null = null;
    const asked = stubProvider(["set-a", "set-b"], new Set(), async (setId) => {
      if (setId === "set-b") interrupted?.abort();
    });
    const runtime = createRuntime();
    const jobId = await enqueueImport(runtime);

    await expect(runTurn(runtime)).resolves.toBe(1);
    expect(await readJob(jobId)).toMatchObject({ status: "queued", attempt_count: 0 });

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      interrupted = new AbortController();
      await expect(runTurn(runtime, interrupted.signal)).resolves.toBe(0);
      expect(await readJob(jobId)).toMatchObject({ status: "running", attempt_count: attempt });
    }
    interrupted = null;
    await runTurn(runtime);

    const job = await readJob(jobId);
    expect(job).toMatchObject({ status: "failed", error_message: "Durable job retry attempts exhausted." });
    expect(outcomesOf(job)).toEqual([["set-a", "imported"]]);
    expect(asked).toEqual(["set-a", ...Array<string>(10).fill("set-b")]);
  });

  it("keeps a set's outcome when the worker dies before it gives the claim back", async () => {
    const asked = stubProvider(["set-a", "set-b"], new Set());
    const jobId = await enqueueImport(createRuntime());
    const dyingRuntime = createRuntime({
      query: async (sql: string, values?: readonly unknown[]) => {
        if (sql.includes("SET status = 'queued'")) throw new Error("synthetic: claim was lost");
        return pools.catalog.query(sql, values as unknown[]);
      },
    } as CatalogRuntimeDeps["db"]);

    await expect(runTurn(dyingRuntime)).resolves.toBe(0);
    const abandoned = await readJob(jobId);
    expect(abandoned).toMatchObject({ status: "running", attempt_count: 0 });
    expect(outcomesOf(abandoned)).toEqual([["set-a", "imported"]]);

    const { job } = await runUntilEnded(createRuntime(), jobId, 3);
    expect(job).toMatchObject({ status: "completed", result: { requested: 2, failed: 0 } });
    expect(asked).toEqual(["set-a", "set-b"]);
  });

  it("asks for no further set once the job is cancelled, between turns or during one", async () => {
    let cancelDuring: string | null = null;
    const runtime = createRuntime();
    const asked = stubProvider(["set-a", "set-b", "set-c"], new Set(), async (setId) => {
      if (setId === cancelDuring) await runtime.cancelIntegrationJob({ jobId, context });
    });

    let jobId = await enqueueImport(runtime);
    await runTurn(runtime);
    await runtime.cancelIntegrationJob({ jobId, context });
    await expect(runTurn(runtime)).resolves.toBe(0);
    expect(asked).toEqual(["set-a"]);
    await expect(runtime.getIntegrationJob(jobId, context)).resolves.toMatchObject({ operatorStatus: "cancelled" });

    asked.length = 0;
    jobId = await enqueueImport(runtime);
    await runTurn(runtime);
    cancelDuring = "set-b";
    await expect(runTurn(runtime)).resolves.toBe(0);
    await expect(runTurn(runtime)).resolves.toBe(0);
    expect(asked).toEqual(["set-a", "set-b"]);
    await expect(runtime.getIntegrationJob(jobId, context)).resolves.toMatchObject({
      status: "failed",
      operatorStatus: "cancelled",
      result: { outcomes: [{ expansionId: "set-a" }] },
    });
  });

  it("finishes a reapply without work units over more observations than ten turns take", async () => {
    await pools.catalog.query(
      `INSERT INTO catalog_source_observations
         (observation_id, provider_key, external_key, source_url, language_code, source_record_hash, observed_at,
          source_profile_key, source_profile_version, source_mapping_fingerprint, normalized, source_payload, status)
       SELECT 'obs_' || n, 'tcgdex', 'card:' || n, 'https://example.test/' || n, 'en', 'hash', now(),
              'synthetic', '1', 'synthetic', '{"kind":"synthetic","name":"Synthetic"}'::jsonb, '{}'::jsonb, 'promoted'
         FROM generate_series(1, 115) AS n`,
    );
    const jobId = "job_reapply_without_units";
    await pools.catalog.query(
      `INSERT INTO catalog_source_observation_integration_durable_jobs
         (job_id, job_kind, status, payload, progress, event_context, attempt_count, next_eligible_at,
          created_at, updated_at)
       VALUES ($1, 'reapply', 'queued', $2::jsonb, $3::jsonb, $4::jsonb, 0, now(), now(), now())`,
      [
        jobId,
        JSON.stringify({
          action: "reapply",
          scope: { provider: "tcgdex", language: "en" },
          reapplyProfileMode: "original-source-profile",
        }),
        JSON.stringify({ phase: "queued", completed: 0, total: 115, currentName: null, status: null }),
        JSON.stringify(context),
      ],
    );

    const { job, turns } = await runUntilEnded(createRuntime(), jobId, 15);

    expect(job).toMatchObject({ status: "completed", error_message: null, result: { requested: 115 } });
    expect(new Set(job.result?.outcomes.map(({ expansionId }) => expansionId)).size).toBe(115);
    expect(turns).toBe(12);
  });
});
