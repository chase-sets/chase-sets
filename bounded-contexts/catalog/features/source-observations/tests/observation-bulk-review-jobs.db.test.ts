import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
  type PgPoolClient,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../index";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import type { CatalogItemServices } from "../../catalog-items/api/runtime";
import type { ReferenceDataServices } from "../../reference-data/api/runtime";
import { createSourceObservationRuntime } from "../api/runtime";
import { context, pokemonObservation } from "../api/seeding/runtime-test-harness";
import { sourceObservationStreamId } from "../api/source-observation-stream-identity";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["catalog"] as const;

type Runtime = ReturnType<typeof createSourceObservationRuntime>;
type Review = "reject" | "defer";

describeDb("bulk reviews of source observations (db)", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let eventStore: PostgresEventStore;
  let runtime: Runtime;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "catalog_observation_review",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.catalog.query(catalogModule.schemaSql);
    eventStore = createPostgresEventStore({ pool: pools.catalog });
    runtime = runtimeOn(pools.catalog);
  });

  afterAll(async () => closeMultiContextTestPools(pools));

  const runtimeOn = (db: PgTransactionalPool) =>
    createSourceObservationRuntime(
      { db, eventStore, checkpointStore: createPostgresProjectionStore({ db }) } as CatalogRuntimeDeps,
      {} as CatalogItemServices,
      {} as ReferenceDataServices,
    );

  /** An observation in its stream and in the read model, which nothing moves on here: it stays behind. */
  async function observe(observationId: string) {
    const recorded = {
      observationId,
      syncRunId: "job_import",
      providerKey: "tcgdex",
      externalKey: observationId,
      sourceUrl: "https://synthetic.invalid/card",
      languageCode: "en",
      sourceRecordHash: "sha256:synthetic",
      sourceUpdatedAt: null,
      observedAt: "2026-12-01T00:00:00.000Z",
      sourceProfileKey: "pokemon-tcg",
      sourceProfileVersion: "2026.06.24",
      sourceMappingFingerprint: "sha256:mapping",
      normalized: pokemonObservation({ expansionName: "Base Set", seriesName: "Base", name: observationId }),
      sourcePayload: {},
    };
    await append(observationId, 0, "catalog.source-observation.recorded", recorded);
    await pools.catalog.query(
      `INSERT INTO catalog_source_observations (
         observation_id, provider_key, external_key, source_url, language_code, source_record_hash,
         observed_at, source_profile_key, source_profile_version, source_mapping_fingerprint, normalized, source_payload
       ) VALUES ($1, 'tcgdex', $1, 'https://synthetic.invalid/card', 'en', 'sha256:synthetic',
         now(), 'pokemon-tcg', '2026.06.24', 'sha256:mapping', $2::jsonb, '{}'::jsonb)`,
      [observationId, JSON.stringify(recorded.normalized)],
    );
  }

  async function append(observationId: string, expectedVersion: number, eventType: string, payload: object) {
    await eventStore.appendToStream({
      streamId: sourceObservationStreamId(observationId),
      expectedVersion,
      context,
      events: [{ eventType, payload: payload as never }],
    } as never);
  }

  const submit = async (action: Review, ...observationIds: string[]) =>
    (await runtime.enqueueBulkReviewJob({ action, observationIds, reason: "Out of scope.", context })).jobId;

  const processOne = (on: Runtime = runtime) =>
    on.processNextBulkReviewJob({ claimOwnerId: "observation-review-proof", claimTtlMs: 120_000 });

  const reviewEvents = async (observationId: string) =>
    (await eventStore.readStream({ streamId: sourceObservationStreamId(observationId) }))
      .slice(1)
      .map((event) => event.eventType.replace("catalog.source-observation.", ""));

  async function unit(observationId: string) {
    const { rows } = await pools.catalog.query<{ state: string; attempts: number; says: string | null }>(
      `SELECT state, attempt_count AS attempts, concat_ws(' ', result->>'status', result->>'reason') AS says
       FROM catalog_source_observation_bulk_review_work_units WHERE unit_id = $1`,
      [observationId],
    );
    return rows[0]!;
  }

  /** The units that were given back are due now. */
  const passPause = () =>
    pools.catalog.query(
      `UPDATE catalog_source_observation_bulk_review_work_units SET updated_at = now() - interval '1 minute'
       WHERE state = 'queued'`,
    );

  /** Storing an event of this observation fails as PostgreSQL reports it, until it is lifted. */
  async function refuseAppends(observationId: string, sqlState: string) {
    await pools.catalog.query(
      `CREATE OR REPLACE FUNCTION refuse_append() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'synthetic refusal' USING ERRCODE = TG_ARGV[0]; END $$`,
    );
    await pools.catalog.query(
      `CREATE TRIGGER refuse_append BEFORE INSERT ON event_store_events FOR EACH ROW
       WHEN (NEW.stream_id = '${sourceObservationStreamId(observationId)}')
       EXECUTE FUNCTION refuse_append('${sqlState}')`,
    );
    return () => pools.catalog.query("DROP TRIGGER refuse_append ON event_store_events");
  }

  /** A pool that runs `meanwhile` once, before the first statement that holds `marker`. */
  function interrupted(marker: string, meanwhile: () => Promise<void>): PgTransactionalPool {
    let pending = true;
    const on = (query: PgTransactionalPool["query"]) =>
      (async (text: string, values?: readonly unknown[]) => {
        if (pending && text.includes(marker)) {
          pending = false;
          await meanwhile();
        }
        return query(text, values);
      }) as PgTransactionalPool["query"];
    return {
      query: on(pools.catalog.query.bind(pools.catalog)),
      connect: async () => {
        const client = await pools.catalog.connect();
        return { query: on(client.query.bind(client)), release: client.release.bind(client) } as PgPoolClient;
      },
    };
  }

  const reviews = [
    ["reject", "rejected"],
    ["defer", "deferred"],
  ] as const;

  it.each(reviews)("stores a %s and the end of its unit together or not at all", async (action, status) => {
    await observe("obs_one");
    await submit(action, "obs_one");
    const failing = runtimeOn(
      interrupted("WITH terminal_unit", async () => {
        throw Object.assign(new Error("synthetic lock timeout"), { code: "55P03" });
      }),
    );

    await expect(processOne(failing)).resolves.toBe(0);
    expect(await reviewEvents("obs_one")).toEqual([]);
    expect(await unit("obs_one")).toMatchObject({ state: "queued", attempts: 1 });

    await passPause();
    await expect(processOne()).resolves.toBe(1);
    expect(await reviewEvents("obs_one")).toEqual([status]);
    expect(await unit("obs_one")).toEqual({ state: "completed", attempts: 2, says: status });
  });

  it.each(reviews)(
    "does not store a %s a second time when another worker took its unit over",
    async (action, status) => {
      await observe("obs_one");
      const jobId = await submit(action, "obs_one");
      const slow = runtimeOn(
        interrupted("FROM catalog_source_observations", async () => {
          await pools.catalog.query(
            "UPDATE catalog_source_observation_bulk_review_work_units SET claimed_until = now() - interval '1 second'",
          );
          await expect(processOne()).resolves.toBe(1);
        }),
      );

      await expect(processOne(slow)).resolves.toBe(0);

      expect(await reviewEvents("obs_one")).toEqual([status]);
      expect(await unit("obs_one")).toEqual({ state: "completed", attempts: 2, says: status });
      expect(await runtime.getBulkReviewJob(jobId)).toMatchObject({
        status: "completed",
        result: { requested: 1, [status]: 1, failed: 0 },
      });
    },
  );

  it.each(reviews)("decides a %s again when the observation changed meanwhile", async (action, status) => {
    await observe("obs_one");
    await submit(action, "obs_one");
    const overtaken = runtimeOn(
      interrupted("INSERT INTO event_store_events", async () => {
        throw Object.assign(new Error("synthetic"), { code: "23505" });
      }),
    );

    await expect(processOne(overtaken)).resolves.toBe(0);
    await passPause();
    await expect(processOne()).resolves.toBe(1);

    expect(await reviewEvents("obs_one")).toEqual([status]);
    expect(await unit("obs_one")).toEqual({ state: "completed", attempts: 2, says: status });
  });

  it.each(reviews)(
    "waits with a %s while the database cannot store it, and other jobs go on",
    async (action, status) => {
      for (const id of ["obs_one", "obs_two", "obs_other"]) {
        await observe(id);
      }
      await submit(action, "obs_one", "obs_two");
      await submit(action, "obs_other");
      const lift = await refuseAppends("obs_one", "55P03");

      await expect(processOne()).resolves.toBe(0);
      // The rest of its job waits with it.
      await expect(processOne()).resolves.toBe(1);
      expect(await unit("obs_other")).toEqual({ state: "completed", attempts: 1, says: status });
      await expect(processOne()).resolves.toBe(0);
      expect(await unit("obs_one")).toMatchObject({ state: "queued", attempts: 1 });
      expect(await unit("obs_two")).toMatchObject({ state: "queued", attempts: 0 });

      await lift();
      await passPause();
      await processOne();
      await processOne();
      for (const id of ["obs_one", "obs_two"]) {
        expect(await reviewEvents(id)).toEqual([status]);
        expect(await unit(id)).toMatchObject({ state: "completed", says: status });
      }
    },
  );

  it.each([
    ["reject", "Rejection failed."],
    ["defer", "Deferral failed."],
  ] as const)("says in plain words that a %s could not be stored", async (action, words) => {
    await observe("obs_lasting");
    await submit(action, "obs_lasting");
    let lift = await refuseAppends("obs_lasting", "22000");
    await expect(processOne()).resolves.toBe(1);
    expect(await unit("obs_lasting")).toEqual({ state: "failed", attempts: 1, says: `failed ${words}` });
    await lift();

    // What passes is tried fifteen times.
    await observe("obs_busy");
    await submit(action, "obs_busy");
    lift = await refuseAppends("obs_busy", "55P03");
    await pools.catalog.query(
      "UPDATE catalog_source_observation_bulk_review_work_units SET attempt_count = 13 WHERE unit_id = 'obs_busy'",
    );
    await passPause();
    await expect(processOne()).resolves.toBe(0);
    await passPause();
    await expect(processOne()).resolves.toBe(1);
    expect(await unit("obs_busy")).toEqual({ state: "failed", attempts: 15, says: `failed ${words}` });
    await lift();
  });

  it("keeps Catalog's own words for an observation that can no longer be rejected", async () => {
    await observe("obs_one");
    await append("obs_one", 1, "catalog.source-observation.rejected", { reason: "Rejected before." });
    await submit("reject", "obs_one", "obs_missing");

    await processOne();
    await processOne();

    expect((await unit("obs_one")).says).toBe("failed Only observed source observations can transition.");
    expect((await unit("obs_missing")).says).toBe("failed Source observation was not found.");
    expect(await reviewEvents("obs_one")).toEqual(["rejected"]);
  });
});
