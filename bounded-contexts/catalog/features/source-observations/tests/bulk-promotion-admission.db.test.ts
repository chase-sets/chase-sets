import { describe, expect, it, vi } from "vitest";
import { createTestDatabaseSnapshot } from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPgPool,
  type PgPoolClient,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import { seedContext as context } from "../../../support/seed-support/context";
import { runCatalogWithoutProviderSends } from "../api/providers/provider-send-admission";
import {
  sourceObservationPromotionPreviewToken,
  type SourceObservationPromotionConfirmation,
} from "../api/promotion/promotion-preview-token";
import { buildApp, context as routeContext } from "../api/route-modules/route-test-harness";
import { usePromotionTargetExclusionFixture } from "./promotion-target-exclusion-fixture";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for bulk promotion admission DB proof.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const confirmation: SourceObservationPromotionConfirmation = {
  unitKey: null,
  importScope: null,
  profileVersion: null,
  scope: {},
};

type Writes = Readonly<{ jobs: number; jobEvents: number; units: number; bindings: number; events: number }>;

async function writes(db: PgQueryable): Promise<Writes> {
  const count = async (table: string) =>
    Number((await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${table}`)).rows[0]?.count ?? 0);
  return {
    jobs: await count("catalog_source_observation_bulk_review_jobs"),
    jobEvents: await count("catalog_source_observation_bulk_review_job_events"),
    units: await count("catalog_source_observation_bulk_review_work_units"),
    bindings: await count("catalog_provider_send_job_bindings"),
    events: await count("event_store_events"),
  };
}

async function unitIds(db: PgQueryable, jobId: string): Promise<readonly string[]> {
  const result = await db.query<{ unit_id: string }>(
    "SELECT unit_id FROM catalog_source_observation_bulk_review_work_units WHERE job_id = $1 ORDER BY unit_id",
    [jobId],
  );
  return result.rows.map((row) => row.unit_id);
}

/** One job, its unit and its send binding committed; the job's own events record its admission. */
async function expectOneAdmittedJob(db: PgQueryable, before: Writes, jobId: string): Promise<void> {
  const after = await writes(db);
  expect({ jobs: after.jobs, units: after.units, bindings: after.bindings, events: after.events }).toEqual({
    jobs: before.jobs + 1,
    units: before.units + 1,
    bindings: before.bindings + 1,
    events: before.events,
  });
  const jobEvents = await db.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM catalog_source_observation_bulk_review_job_events WHERE job_id = $1",
    [jobId],
  );
  expect(Number(jobEvents.rows[0]?.count)).toBeGreaterThan(0);
  expect(after.jobEvents - before.jobEvents).toBe(Number(jobEvents.rows[0]?.count));
}

/**
 * Catalog services with the provider send window on, so an admission retains its job's send
 * binding (the window is read once, when the services are made). The admission is not a provider
 * call, so it binds no window: the binding row records none.
 */
function sendingServices(db: PgTransactionalPool): CatalogServices {
  vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "staging");
  vi.stubEnv("CATALOG_PROVIDER_SEND_WINDOW_ENABLED", "true");
  try {
    return createCatalogServices(db);
  } finally {
    vi.unstubAllEnvs();
  }
}

async function lockWaiters(db: PgQueryable): Promise<number> {
  const result = await db.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
  );
  return Number(result.rows[0]?.count ?? 0);
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Condition was not reached within five seconds.");
}

/** A pool whose transaction clients pause after the first statement that holds `marker` until `release` resolves. */
function pausingAfter(
  marker: string,
  pool: PgTransactionalPool,
  reached: () => void,
  release: Promise<void>,
): PgTransactionalPool {
  return {
    query: pool.query.bind(pool),
    connect: async () => {
      const client = (await pool.connect()) as PgPoolClient;
      const query = (async (text: string, values?: readonly unknown[]) => {
        const result = await client.query(text, values);
        if (text.includes(marker)) {
          reached();
          await release;
        }
        return result;
      }) as PgPoolClient["query"];
      return { query, release: client.release.bind(client) };
    },
  };
}

// The admission locks the selected rows, previews them again on its own
// transaction's client, compares the token and enqueues, all in one
// repeatable-read transaction. These run the real Catalog services on PostgreSQL.
describeDb("bulk promotion admission through real Catalog services", () => {
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  let catalogUrl: string;
  const { record, retainedPlan } = usePromotionTargetExclusionFixture(
    (prepare) => createTestDatabaseSnapshot(databaseBaseUrl!, "catalog", "bulk_promotion_admission", prepare),
    (fresh) => {
      ({ pool, services, databaseUrl: catalogUrl } = fresh);
    },
  );

  async function confirmedPreview(observationId: string, promoteAsDraft = false) {
    const preview = await services.sourceObservations.previewPromoteObservations({
      observationIds: [observationId],
      promoteAsDraft,
    });
    expect(preview).toMatchObject({ matched: 1, eligible: 1 });
    expect(preview.validation.diagnostics.filter((diagnostic) => diagnostic.blocking)).toEqual([]);
    return sourceObservationPromotionPreviewToken({ observationIds: [observationId] }, preview, confirmation);
  }

  function admit(on: CatalogServices, observationId: string, previewToken: string, promoteAsDraft = false) {
    return on.sourceObservations.admitBulkPromotionJob({
      observationIds: [observationId],
      promoteAsDraft,
      previewToken,
      confirmation,
      context,
    });
  }

  it("admits a real preview token on a one-connection pool without a second checkout", async () => {
    await retainedPlan("admit-one-client");
    const previewToken = await confirmedPreview("admit-one-client");
    const before = await writes(pool);
    const oneConnection = createPgPool(catalogUrl, { max: 1, connectionTimeoutMillis: 500 });
    try {
      const job = await admit(sendingServices(oneConnection), "admit-one-client", previewToken);

      expect(job).not.toBeNull();
      expect(await unitIds(pool, job!.jobId)).toEqual(["admit-one-client"]);
      await expectOneAdmittedJob(pool, before, job!.jobId);
    } finally {
      await (oneConnection as unknown as { end: () => Promise<void> }).end();
    }
  });

  /** A card whose set has no record yet. Its title cannot name the set, so it is promoted as a draft. */
  async function recordCardOfNewSet(observationId: string) {
    await record(observationId, undefined, {
      sourceImageUrls: [],
      set: { id: "synthetic-new", name: "Synthetic New Set" },
      mergeIdentity: { tcg: "pokemon", setId: "synthetic-new", cardNumber: "001", variant: "standard" },
    });
    const sets = await pool.query("SELECT 1 FROM event_store_events WHERE payload->>'key' = $1", ["synthetic-new"]);
    expect(sets.rows).toEqual([]);
  }

  it("admits a card whose set has no record yet on a one-connection pool", async () => {
    await recordCardOfNewSet("admit-new-set");
    const previewToken = await confirmedPreview("admit-new-set", true);
    const before = await writes(pool);
    const oneConnection = createPgPool(catalogUrl, { max: 1, connectionTimeoutMillis: 500 });
    try {
      const job = await admit(sendingServices(oneConnection), "admit-new-set", previewToken, true);

      expect(job).not.toBeNull();
      await expectOneAdmittedJob(pool, before, job!.jobId);
    } finally {
      await (oneConnection as unknown as { end: () => Promise<void> }).end();
    }
  });

  it("lets other events be appended while it admits a card whose set has no record yet", async () => {
    await recordCardOfNewSet("admit-append");
    const previewToken = await confirmedPreview("admit-append", true);
    let enqueued!: () => void;
    const jobWritten = new Promise<void>((resolve) => {
      enqueued = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const admitting = sendingServices(
      pausingAfter("INSERT INTO catalog_source_observation_bulk_review_jobs", pool, enqueued, released),
    );
    const admission = admit(admitting, "admit-append", previewToken, true);
    let append: Promise<unknown> | undefined;
    try {
      // An admission that refuses never writes the job; its answer then ends the wait.
      await Promise.race([jobWritten, admission]);
      append = services.referenceData.referenceRecordCommandHandler({
        streamId: "catalog.reference-record-ref_admission_unrelated",
        command: {
          type: "CreateReferenceRecord",
          referenceRecordId: "ref_admission_unrelated" as never,
          typeKey: "artist",
          key: "admission-unrelated",
          name: { defaultLocale: "en", values: { en: "Unrelated" } },
        },
        context,
      });
      const waited = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 3000));
      await expect(Promise.race([append.then(() => "appended"), waited])).resolves.toBe("appended");
    } finally {
      release();
      await Promise.allSettled([admission, append]);
    }
    expect(await admission).not.toBeNull();
  });

  it("promotes a confirmed card into the set as execution finds it, whatever the preview could not see", async () => {
    await recordCardOfNewSet("admit-late-holder");
    const previewToken = await confirmedPreview("admit-late-holder", true);
    // Another game takes the set's key, and no read model shows it when the card is admitted or promoted.
    await services.referenceData.referenceRecordCommandHandler({
      streamId: "catalog.reference-record-ref_admission_holder",
      command: {
        type: "CreateReferenceRecord",
        referenceRecordId: "ref_admission_holder" as never,
        typeKey: "set",
        key: "synthetic-new",
        name: { defaultLocale: "en", values: { en: "Holder" } },
      },
      context,
    });
    const job = await admit(sendingServices(pool), "admit-late-holder", previewToken, true);
    expect(job).not.toBeNull();

    await services.sourceObservations.promoteObservation({
      observationId: "admit-late-holder",
      promoteAsDraft: true,
      context,
    });
    const created = await pool.query<{ key: string }>(
      `SELECT payload->>'key' AS key FROM event_store_events
       WHERE event_type = 'catalog.reference-record.created' AND payload->>'typeKey' = 'expansion'
         AND payload->'name'->'values'->>'en' = 'Synthetic New Set'`,
    );
    expect(created.rows).toEqual([{ key: "pokemon-synthetic-new" }]);
  });

  it("refuses with no writes when a selected row changes before the admission locks it", async () => {
    await retainedPlan("admit-changed-first");
    const previewToken = await confirmedPreview("admit-changed-first");
    const before = await writes(pool);
    const writer = (await pool.connect()) as PgPoolClient;
    try {
      await writer.query("BEGIN");
      await writer.query(
        "UPDATE catalog_source_observations SET source_record_hash = 'changed-' || source_record_hash WHERE observation_id = $1",
        ["admit-changed-first"],
      );
      const admission = admit(sendingServices(pool), "admit-changed-first", previewToken);
      // The admission's row lock waits behind the writer; the writer then commits a change its snapshot cannot see.
      await waitFor(async () => (await lockWaiters(pool)) === 1);
      await writer.query("COMMIT");

      await expect(admission).resolves.toBeNull();
    } finally {
      writer.release();
    }
    expect(await writes(pool)).toEqual(before);
  });

  it("admits exactly the checked snapshot when a writer waits on the admission's row lock", async () => {
    await retainedPlan("admit-locked-first");
    const previewToken = await confirmedPreview("admit-locked-first");
    const before = await writes(pool);
    let locked!: () => void;
    const rowLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const admitting = sendingServices(pausingAfter("FOR SHARE", pool, locked, released));
    const admission = admit(admitting, "admit-locked-first", previewToken);
    await rowLocked;
    const change = pool.query(
      "UPDATE catalog_source_observations SET source_record_hash = 'changed-' || source_record_hash WHERE observation_id = $1",
      ["admit-locked-first"],
    );
    await waitFor(async () => (await lockWaiters(pool)) === 1);
    release();

    const job = await admission;
    await change;
    expect(job).not.toBeNull();
    expect(await unitIds(pool, job!.jobId)).toEqual(["admit-locked-first"]);
    await expectOneAdmittedJob(pool, before, job!.jobId);
    const hash = await pool.query<{ source_record_hash: string }>(
      "SELECT source_record_hash FROM catalog_source_observations WHERE observation_id = $1",
      ["admit-locked-first"],
    );
    expect(hash.rows[0]?.source_record_hash).toMatch(/^changed-/);
  });

  it("rolls back the job, its event, binding and units when a write after the job insert fails", async () => {
    await retainedPlan("admit-rollback");
    const previewToken = await confirmedPreview("admit-rollback");
    const before = await writes(pool);
    await pool.query(
      `CREATE FUNCTION fail_bulk_review_units() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'synthetic work unit failure'; END $$`,
    );
    await pool.query(
      `CREATE TRIGGER fail_bulk_review_units BEFORE INSERT ON catalog_source_observation_bulk_review_work_units
       FOR EACH ROW EXECUTE FUNCTION fail_bulk_review_units()`,
    );
    try {
      await expect(admit(sendingServices(pool), "admit-rollback", previewToken)).rejects.toThrow(
        /synthetic work unit failure/,
      );
    } finally {
      await pool.query("DROP TRIGGER fail_bulk_review_units ON catalog_source_observation_bulk_review_work_units");
      await pool.query("DROP FUNCTION fail_bulk_review_units()");
    }
    expect(await writes(pool)).toEqual(before);
  });

  it("keeps no deferral whose units cannot be written, and ends only an old one that has none", async () => {
    const mountedServices = sendingServices(pool);
    const app = buildApp(mountedServices.sourceObservations);
    const errors: Error[] = [];
    app.onError((error, c) => {
      errors.push(error);
      return c.text("fixture caught enqueue failure", 500);
    });
    const post = (body: unknown) =>
      runCatalogWithoutProviderSends(async () =>
        app.request("/source-observations/bulk-defer/jobs", {
          method: "POST",
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        }),
      );
    const before = await writes(pool);
    const ids = ["deferral_fixture_unaffected_unit", "deferral_fixture_blocked_unit"];
    await pool.query(
      `ALTER TABLE catalog_source_observation_bulk_review_work_units
       ADD CONSTRAINT deferral_fixture_reject_unit CHECK (unit_id <> 'deferral_fixture_blocked_unit')`,
    );
    try {
      expect((await post({ observationIds: ids })).status).toBe(500);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: "23514", constraint: "deferral_fixture_reject_unit" });
      expect(await writes(pool)).toEqual(before);
    } finally {
      await pool.query(
        "ALTER TABLE catalog_source_observation_bulk_review_work_units DROP CONSTRAINT deferral_fixture_reject_unit",
      );
    }

    // As a release that wrote the job before its units could leave it.
    const accepted = await post({ observationIds: ids });
    expect(accepted.status).toBe(202);
    const stranded = (await accepted.json()) as { jobId: string };
    expect(await unitIds(pool, stranded.jobId)).toEqual([...ids].sort());
    await pool.query("DELETE FROM catalog_source_observation_bulk_review_work_units WHERE job_id = $1", [
      stranded.jobId,
    ]);

    const empty = await post({ scope: { provider: "tcgdex", search: "no-deferral-fixture-row-matches" } });
    expect(empty.status).toBe(202);
    const emptyJob = (await empty.json()) as { jobId: string };
    expect(emptyJob.jobId).not.toBe(stranded.jobId);
    await expect(
      mountedServices.sourceObservations.getBulkReviewJob(emptyJob.jobId, routeContext),
    ).resolves.toMatchObject({
      status: "queued",
      progress: { total: 0, completed: 0 },
    });

    const processNext = () =>
      runCatalogWithoutProviderSends(() =>
        mountedServices.sourceObservations.processNextBulkReviewJob({
          claimOwnerId: "deferral-fixture",
          claimTtlMs: 10_000,
        }),
      );
    const read = (jobId: string) => mountedServices.sourceObservations.getBulkReviewJob(jobId, routeContext);

    // The units of a young job may still be on their way. An empty selection has none to wait for.
    await expect(processNext()).resolves.toBe(1);
    await expect(read(emptyJob.jobId)).resolves.toMatchObject({
      status: "completed",
      progress: { total: 0, completed: 0 },
      result: { requested: 0, deferred: 0, outcomes: [] },
    });
    await expect(read(stranded.jobId)).resolves.toMatchObject({
      status: "queued",
      progress: { total: 2, completed: 0 },
    });

    await pool.query(
      "UPDATE catalog_source_observation_bulk_review_jobs SET created_at = created_at - interval '5 minutes' WHERE job_id = $1",
      [stranded.jobId],
    );
    await expect(processNext()).resolves.toBe(1);
    await expect(read(stranded.jobId)).resolves.toMatchObject({
      status: "failed",
      progress: { phase: "failed", total: 2, completed: 0 },
      result: null,
      errorMessage: "Source Observation bulk job is missing enumerated work units.",
    });
    await expect(processNext()).resolves.toBe(0);
  });
});
