import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../../index";
import { buildSourceObservationProjectionHandlers } from "../../read-model/projection";
import { buildApp, context, profileVersion } from "./route-test-harness";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for provider profile retirement tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const version = "2026.01.Synthetic";
const otherPerson = {
  ...context,
  audit: { performedByUserId: "usr_somebody_else", forAccountId: "acc_somebody_else" },
};
const blocked = { allowed: false, blockers: [{ code: "profile-lifecycle-active-jobs" }] };

describeDb("Retiring a provider profile version", () => {
  let pool: PgTransactionalPool;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "catalog_profile_retirement");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).catalog;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await bootstrapContextDatabase(catalogModule, pool);
    const services = catalogModule.createServices(createProjectionAwarePool(pool), {});
    await services.providerIntegrationProfiles.seedProfileVersions([
      profileVersion("tcgdex", { profileVersion: version, lifecycle: "deprecated", active: false }),
    ]);
    app = buildApp(services.sourceObservations, services.providerIntegrationProfiles);
  });

  afterAll(async () => closeMultiContextTestPools({ catalog: pool }));

  const path = (providerKey: string, profile: string, action: string) =>
    `/source-observations/provider-profiles/${encodeURIComponent(providerKey)}/${encodeURIComponent(profile)}/${action}`;
  const preview = async (providerKey = "tcgdex", profile = version) => {
    const response = await app.request(path(providerKey, profile, "lifecycle-impact?operation=retire"));
    return { status: response.status, body: await response.json() };
  };
  const command = (action: "deprecate" | "retire" | "rollback", providerKey: string, profile: string) =>
    app.request(path(providerKey, profile, action), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lifecycleConfirmation: `confirm:provider-profile.${action}:${providerKey}:${profile}` }),
    });
  const retire = (providerKey = "tcgdex", profile = version) => command("retire", providerKey, profile);
  const lifecycle = async () =>
    (
      await pool.query<{ lifecycle: string }>(
        `SELECT lifecycle FROM catalog_provider_integration_profile_versions
         WHERE provider_key = 'tcgdex' AND profile_version = $1`,
        [version],
      )
    ).rows.map((row) => row.lifecycle);

  async function addReference() {
    await buildSourceObservationProjectionHandlers(pool)["catalog.source-observation.recorded"]({
      streamId: "catalog.source-observation-obs-synthetic",
      type: "catalog.source-observation.recorded",
      data: {
        observationId: "obs-synthetic",
        providerKey: "tcgdex",
        externalKey: "synthetic",
        sourceUrl: "https://example.test/synthetic.json",
        languageCode: "en",
        sourceRecordHash: "hash:synthetic",
        sourceUpdatedAt: null,
        observedAt: "2026-11-06T00:00:00.000Z",
        sourceProfileKey: "pokemon-tcg",
        sourceProfileVersion: version,
        sourceMappingFingerprint: "fingerprint:synthetic",
        normalized: { kind: "pokemon-card", languageCode: "en", name: "Synthetic Card" },
        sourcePayload: {},
      },
      timing: { recordedAt: "2026-11-06T00:00:01.000Z" },
    } as never);
  }

  type Job = Readonly<{
    id: string;
    action?: string;
    provider?: string | null;
    snapshot?: string;
    status?: string;
    by?: unknown;
    minute?: number;
  }>;
  async function addJob(table: "integration" | "bulk", job: Job) {
    const { action = "import", provider = "tcgdex", status = "queued", by = otherPerson, minute = 0 } = job;
    const jobsTable =
      table === "integration"
        ? "catalog_source_observation_integration_durable_jobs"
        : "catalog_source_observation_bulk_review_jobs";
    await pool.query(
      `INSERT INTO ${jobsTable} (job_id, job_kind, status, payload, progress, event_context, created_at, updated_at)
       VALUES ($1, $2, $3, $4, '{}', $5, '2026-11-06T00:00:00Z'::timestamptz + make_interval(mins => $6), now())`,
      [
        job.id,
        action,
        status,
        JSON.stringify({
          action,
          scope: provider === null ? {} : { provider },
          ...(job.snapshot ? { profileSnapshot: { providerKey: job.snapshot, profileVersion: version } } : {}),
        }),
        JSON.stringify(by),
        minute,
      ],
    );
  }

  it.each([
    ["TCGdex", version],
    [" tcgdex ", ` ${version} `],
  ])("counts the references of %j %j, which the command finds as well", async (providerKey, profile) => {
    await addReference();

    expect((await preview(providerKey, profile)).body).toMatchObject({
      profile: { providerKey: "tcgdex", profileVersion: version },
      referencedObservationCount: 1,
      sampleObservationIds: ["obs-synthetic"],
      allowed: false,
      blockers: [{ code: "profile-retirement-referenced-observations" }],
    });
    expect((await retire(providerKey, profile)).ok).toBe(false);
    expect(await lifecycle()).toEqual(["deprecated"]);
  });

  it.each([version.toLowerCase(), "2026.01.Unknown", " "])("refuses the unknown version %j", async (profile) => {
    await addReference();

    const refused = { error: { code: "profile_version_not_found" } };
    expect(await preview("tcgdex", profile)).toMatchObject({ status: 404, body: refused });
    const response = await retire("tcgdex", profile);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject(refused);
  });

  it.each([version.toLowerCase(), "2026.01.Unknown", " "])(
    "answers every command on the unknown version %j alike",
    async (profile) => {
      const retired = await retire("tcgdex", profile);
      const refusal = await retired.json();

      for (const action of ["rollback", "deprecate"] as const) {
        const response = await command(action, "tcgdex", profile);
        expect([action, response.status, await response.json()]).toEqual([action, 404, refusal]);
      }
      const dryRun = await app.request(path("tcgdex", profile, "dry-run"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload: {} }),
      });
      expect([dryRun.status, await dryRun.json()]).toEqual([404, refusal]);
      expect(await lifecycle()).toEqual(["deprecated"]);
    },
  );

  it("counts another person's job without saying whose or which it is", async () => {
    await addJob("integration", { id: "job_private" });

    const { body } = await preview();
    expect(body).toMatchObject({ ...blocked, impactedJobCount: 1 });
    const response = await retire();
    expect(response.status).toBe(409);
    const refusal = await response.json();
    expect(refusal).toMatchObject({
      error: { code: "profile_lifecycle_job_conflict", blockingJobCount: 1, blockingJobs: [] },
    });
    expect(JSON.stringify([body, refusal])).not.toMatch(/job_private|somebody_else/);
    expect(await lifecycle()).toEqual(["deprecated"]);
  });

  it.each(["integration", "bulk"] as const)("looks past the fifty oldest %s jobs", async (table) => {
    const action = table === "bulk" ? "promote" : "import";
    for (let minute = 0; minute < 50; minute += 1)
      await addJob(table, { id: `job_scryfall_${minute}`, action, provider: "scryfall", minute, by: context });
    await expect(preview()).resolves.toMatchObject({ body: { allowed: true, impactedJobCount: 0 } });

    for (let minute = 50; minute < 62; minute += 1)
      await addJob(table, { id: `job_tcgdex_${minute}`, action, minute, by: context, status: "running" });
    await expect(preview()).resolves.toMatchObject({ body: { ...blocked, impactedJobCount: 12 } });
    const response = await retire();
    expect(response.status).toBe(409);
    const { error } = (await response.json()) as { error: { blockingJobCount: number; blockingJobs: unknown[] } };
    expect(error.blockingJobCount).toBe(12);
    expect(error.blockingJobs).toHaveLength(10);
    expect(error.blockingJobs[0]).toMatchObject({ jobId: "job_tcgdex_50", action, status: "running" });
    expect(await lifecycle()).toEqual(["deprecated"]);
  });

  it("counts a job by the provider of its profile, or as any provider's when it names none", async () => {
    await addJob("integration", { id: "job_profile", action: "reapply", provider: null, snapshot: " TCGdex" });
    await addJob("integration", { id: "job_other_profile", provider: "tcgdex", snapshot: "scryfall" });
    await addJob("integration", { id: "job_unnamed", provider: null });
    await addJob("bulk", { id: "job_unnamed_reapply", action: "reapply", provider: null });

    await expect(preview()).resolves.toMatchObject({ body: { ...blocked, impactedJobCount: 3 } });
    expect((await retire()).status).toBe(409);
  });

  it("retires the version when no job executes its mapping any more", async () => {
    await addJob("bulk", { id: "job_reject", action: "reject" });
    await addJob("bulk", { id: "job_defer", action: "defer" });
    await addJob("integration", { id: "job_completed", status: "completed" });
    await addJob("integration", { id: "job_failed", status: "failed" });

    await expect(preview()).resolves.toMatchObject({ body: { allowed: true, impactedJobCount: 0, blockers: [] } });
    expect((await retire(" TCGdex", ` ${version}`)).status).toBe(200);
    expect(await lifecycle()).toEqual(["retired"]);
  });
});
