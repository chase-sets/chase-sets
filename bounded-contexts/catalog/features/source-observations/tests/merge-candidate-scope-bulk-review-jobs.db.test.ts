import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  createTestDatabaseSnapshot,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import { createPostgresDurableJobWorkUnitStore } from "@chase-sets/platform-runtime/durable-job-work-units";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as catalogModule } from "../../../index";
import type { CatalogItemId, ReferenceRecordId } from "../../../ids";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import { evolveCatalogItem, initialCatalogItemState, type CatalogItemEvent } from "../../catalog-items/domain/domain";
import type { ProviderScopeMappingRow } from "../../provider-scope-mapping/read-model/queries";
import { queryProductionCatalogCompletionFacts } from "../../completion-report/read-model/query";
import { defaultScopeSyncBatchBudget } from "../../scope-sync-batches/domain/batch";
import { createScopeSyncBatchStore } from "../../scope-sync-batches/read-model/store";
import fixture from "../api/__fixtures__/tcgdex/normal.json";
import { unitKeyForCatalogProviderProfileVersion } from "../api/governance/catalog-integration-impact-analysis";
import { createCatalogIntegrationRolloutControlPolicyFromEnv } from "../api/governance/catalog-integration-rollout-controls";
import { catalogMergeCandidateTargetId } from "../api/promotion/catalog-merge-candidate-application";
import { buildCatalogMergeCandidatesFromObservations } from "../api/promotion/catalog-merge-candidate-matcher";
import {
  createPostgresPromotionTargetExclusion,
  type PromotionTargetExclusion,
  type PromotionTargetSession,
} from "../api/promotion/promotion-target-exclusion";
import { PROMOTION_READER_CHECK_MS, PROMOTION_READER_STALLED_MS } from "../api/promotion/promotion-reader-wait";
import { sourceObservationTargetId } from "../api/promotion/promotion-target-identity";
import {
  normalizeCatalogProviderSourceObservation,
  type CatalogProviderSourceObservationInput,
} from "../api/promotion/provider-source-observation-normalizer";
import type { CatalogProviderExecutableMappingContract } from "../api/providers/provider-integration-mapping-contract";
import { scrydexLorcanaCardPrintSourceObservationMappingContract } from "../api/providers/scrydex/lorcana-executable-mapping-contract";
import { createCatalogProviderIntegrationProfileVersionStore } from "../api/providers/provider-integration-profile-store";
import {
  loadCatalogItemPromotionProfile,
  requireCatalogItemPromotionObservation,
  requireCatalogPromotionProfileVersion,
  requireSourceObservationMappingContract,
} from "../api/source-observation-promotion-execution";
import { tcgdexPokemonCardSourceObservationMappingContract } from "../api/tcgdex-executable-mapping-contract";
import type { CatalogItemServices } from "../../catalog-items/api/runtime";
import type { ReferenceDataServices } from "../../reference-data/api/runtime";
import {
  evolveReferenceRecord,
  initialReferenceRecordState,
  type ReferenceRecordCommand,
  type ReferenceRecordEvent,
} from "../../reference-data/domain/domain";
import {
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  type CatalogMergeCandidateCommand,
  type CatalogMergeCandidateEvent,
  type CatalogMergeCandidateReviewSnapshot,
  type CatalogMergeCandidateState,
} from "../domain/catalog-merge-candidate";
import { buildCatalogMergeCandidateProjectionHandlers } from "../read-model/catalog-merge-candidate-projection";
import { createSourceObservationRuntime, type CatalogMergeCandidateBulkJob } from "../api/runtime";
import {
  bulkJobReasonMarker,
  catalogMergeCandidatePromotionApplicationJobKind,
  CatalogMergeCandidateBulkJobMalformedError,
  reconcileCatalogMergeCandidateApplications,
} from "../api/source-observation-merge-candidate-bulk-job-runtime";
import { OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE } from "../api/source-observation-runtime-contracts";
import { catalogMergeCandidateStreamId } from "../api/source-observation-stream-identity";
import { getSourceObservationDetail, listCatalogMergeCandidates } from "../read-model/queries";
import { furySliver, magicCandidate, magicObservation, registeredMagicProfile } from "./magic-provider-role-fixture";
import { usePromotionPictures } from "./promotion-picture-fixture";
import { useSeededCatalogDatabase } from "./seeded-catalog-database";
import { reserveKeys, stepwisePromotionSession } from "./stepwise-promotion-session";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["catalog"] as const;
const scopeRecordId = "scope_bulk_base_set";

const context = {
  tenantId: "tnt_identity" as never,
  audit: {
    performedByUserId: "usr_catalog_operator" as never,
    forAccountId: "acc_identity_system" as never,
  },
};

type Runtime = ReturnType<typeof createSourceObservationRuntime>;

describeDb("Catalog Merge Candidate scope bulk review jobs (db)", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let eventStore: EventStore;
  let runtime: Runtime;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "catalog_merge_candidate_scope_bulk_review",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.catalog.query(catalogModule.schemaSql);
    await seedScopeRecord(pools.catalog, scopeRecordId);
    eventStore = createPostgresEventStore({ pool: pools.catalog });
    runtime = runtimeWith(eventStore);
  });

  const runtimeWith = (store: EventStore) =>
    createSourceObservationRuntime(
      {
        db: pools.catalog,
        eventStore: store,
        checkpointStore: createPostgresProjectionStore({ db: pools.catalog }),
      } as CatalogRuntimeDeps,
      {} as CatalogItemServices,
      {} as ReferenceDataServices,
    );

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  it("F1: an empty English page still enumerates eligible Japanese scope candidates for promotion", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    await pools.catalog.query(
      `INSERT INTO catalog_source_observations (
        observation_id, provider_key, external_key, source_url, language_code, source_record_hash,
        observed_at, source_profile_key, source_profile_version, source_mapping_fingerprint, normalized, source_payload
      ) VALUES ('obs_cand_japanese', 'tcgdex', 'cand_japanese', 'https://synthetic.invalid/candidate', 'ja', 'sha256:synthetic',
        now(), 'pokemon-tcg', '2026.06.24', 'sha256:mapping', '{}'::jsonb, '{}'::jsonb)`,
    );
    const candidateSnapshot = snapshot("cand_japanese");
    await candidates.create("cand_japanese", {
      ...candidateSnapshot,
      identity: { ...candidateSnapshot.identity, languageCode: "ja" },
    });
    const page = await listCatalogMergeCandidates(pools.catalog, { scopeRecordId, language: "en", limit: 25 });
    expect(page.items).toEqual([]);
    const japanesePage = await listCatalogMergeCandidates(pools.catalog, { scopeRecordId, language: "ja", limit: 25 });
    expect(japanesePage.items.map((candidate) => candidate.candidate_id)).toEqual(["cand_japanese"]);
    const job = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId,
      context,
    });
    await drainWorker(runtime);
    // Enumerated despite the empty English page; with no retained member stream
    // the application preflight blocks visibly and leaves the candidate ready.
    const completed = await requireJob(runtime, job.jobId);
    expect(completed).toMatchObject({ status: "completed", result: { requested: 1, promoted: 0, failed: 1 } });
    expect(completed.result?.outcomes[0]?.reason).toMatch(/^promotion-plan-blocked:member-revision-missing/);
    expect((await candidates.load("cand_japanese")).status).toBe("ready");
  });

  it("F3: filters active jobs before the 50-row limit and retains a bounded matching window", async () => {
    for (let index = 0; index < 60; index += 1) {
      await runtime.enqueueCatalogMergeCandidateBulkJob({
        kind: "merge-candidate-promote",
        scopeRecordId: index % 2 === 0 ? "scope_foreign" : scopeRecordId,
        context:
          index % 2 === 0
            ? context
            : { ...context, audit: { ...context.audit, performedByUserId: "usr_foreign" as never } },
      });
    }
    const matching = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId,
      context,
    });
    expect(
      (await runtime.listActiveCatalogMergeCandidateBulkJobs({ scopeRecordId, context })).map((job) => job.jobId),
    ).toEqual([matching.jobId]);
    for (let index = 0; index < 50; index += 1) {
      await runtime.enqueueCatalogMergeCandidateBulkJob({ kind: "merge-candidate-promote", scopeRecordId, context });
    }
    const page = await runtime.listActiveCatalogMergeCandidateBulkJobs({ scopeRecordId, context });
    expect(page).toHaveLength(50);
    expect(page[0]?.jobId).toBe(matching.jobId);
    expect(page.every((job) => job.scopeRecordId === scopeRecordId && job.kind === "merge-candidate-promote")).toBe(
      true,
    );
  });

  it("F2: failed readback stays scope/operator isolated and bounded without joining completed pages", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    await candidates.create("cand_missing", snapshot("cand_missing"));
    const matchingIds: string[] = [];
    for (let index = 0; index < 51; index += 1) {
      const job = await runtime.enqueueCatalogMergeCandidateBulkJob({
        kind: "merge-candidate-promote",
        scopeRecordId,
        context,
      });
      matchingIds.push(job.jobId);
    }
    const foreignInputs = [
      { scopeRecordId: "scope_foreign", context },
      { scopeRecordId, context: { ...context, tenantId: "tnt_foreign" as never } },
      { scopeRecordId, context: { ...context, audit: { ...context.audit, forAccountId: "acc_foreign" as never } } },
      {
        scopeRecordId,
        context: { ...context, audit: { ...context.audit, performedByUserId: "usr_foreign" as never } },
      },
    ];
    for (const input of foreignInputs) {
      await runtime.enqueueCatalogMergeCandidateBulkJob({ kind: "merge-candidate-promote", ...input });
    }
    await pools.catalog.query(
      `UPDATE catalog_source_observation_bulk_review_jobs SET status = 'failed', error_message = 'Synthetic lost units.', progress = jsonb_set(progress, '{phase}', '"failed"'::jsonb)`,
    );
    const failed = await runtime.listFailedCatalogMergeCandidateBulkJobs({ scopeRecordId, context });
    expect(failed).toHaveLength(50);
    expect(failed.every((job) => matchingIds.includes(job.jobId))).toBe(true);
    expect(failed[0]).toMatchObject({
      status: "failed",
      errorMessage: "Synthetic lost units.",
      progress: { completed: 0, total: 1 },
    });
    expect((await runtime.listCompletedCatalogMergeCandidateBulkJobs({ scopeRecordId, context })).items).toEqual([]);
    expect(await runtime.listActiveCatalogMergeCandidateBulkJobs({ scopeRecordId, context })).toEqual([]);
    const foreignContext = foreignInputs[3]!.context;
    expect(await runtime.getCatalogMergeCandidateBulkJob(matchingIds[0]!, foreignContext)).toBeNull();
  });

  it("AC1: one submit enumerates 125 candidates; ready ones without retained evidence fail visibly and none is approved", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    const readyIds = range(120).map((index) => `cand_ready_${pad(index)}`);
    const conflictIds = range(5).map((index) => `cand_conflict_${pad(index)}`);
    for (const candidateId of readyIds) {
      await candidates.create(candidateId, snapshot(candidateId));
    }
    for (const candidateId of conflictIds) {
      await candidates.create(candidateId, snapshot(candidateId, { blocking: true }));
    }
    const conflictVersionsBefore = await streamVersions(eventStore, conflictIds);

    const job = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId,
      context,
    });
    expect(job).toMatchObject({ kind: "merge-candidate-promote", scopeRecordId, status: "queued" });
    expect(job.progress).toMatchObject({ phase: "queued", completed: 0, total: 125 });

    await drainWorker(runtime);

    const completed = await requireJob(runtime, job.jobId);
    expect(completed.status).toBe("completed");
    expect(completed.progress).toMatchObject({ phase: "completed", completed: 125, total: 125 });
    expect(completed).toMatchObject({ promotionApplicationVersion: 1 });
    expect(completed.result).toMatchObject({
      requested: 125,
      promoted: 0,
      deferred: 0,
      skippedNotEligible: 5,
      failed: 120,
    });
    // Approval-only success is gone: a blocked preflight appends no approval.
    for (const candidateId of readyIds) {
      expect((await candidates.load(candidateId)).status).toBe("ready");
      await expect(promotionEventCount(eventStore, candidateId)).resolves.toBe(0);
    }
    for (const candidateId of conflictIds) {
      expect((await candidates.load(candidateId)).status).toBe("has-conflicts");
    }
    expect(await streamVersions(eventStore, conflictIds)).toEqual(conflictVersionsBefore);
    expect(
      completed.result?.outcomes
        .filter((outcome) => outcome.status === "skipped-not-eligible")
        .map((o) => o.candidateId),
    ).toEqual(conflictIds);
  });

  it("AC2: reports progress, then resumes after a killed worker with one terminal per unit and no second approval", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    const readyIds = range(12).map((index) => `cand_ready_${pad(index)}`);
    for (const candidateId of readyIds) {
      await candidates.create(candidateId, snapshot(candidateId));
    }
    const job = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId,
      reason: "Seed the scope.",
      context,
    });

    for (let index = 0; index < 4; index += 1) {
      await expect(processOne(runtime)).resolves.toBe(1);
    }
    const midJob = await requireJob(runtime, job.jobId);
    expect(midJob.status).toBe("running");
    expect(midJob.progress).toMatchObject({
      phase: "processing",
      completed: 4,
      total: 12,
      counts: { promoted: 0, deferred: 0, skippedNotEligible: 0, failed: 4 },
    });
    expect(midJob.result).toBeNull();

    // Worker killed after appending one promotion but before recording its
    // terminal, and killed on another unit before it acted: both units are left
    // running under a claim that has expired.
    const [appendedId, unappliedId] = await queuedUnitIds(pools.catalog, job.jobId, 2);
    await candidates.command(appendedId!, {
      type: "PromoteCatalogMergeCandidate",
      reason: `Seed the scope. ${bulkJobReasonMarker(job.jobId)}`,
      actor: { userId: "usr_catalog_operator", accountId: "acc_identity_system" },
      promotedAt: new Date().toISOString(),
    });
    await abandonUnitClaims(pools.catalog, job.jobId, [appendedId!, unappliedId!]);

    await drainWorker(runtime);

    const resumed = await requireJob(runtime, job.jobId);
    expect(resumed.status).toBe("completed");
    expect(resumed.progress).toEqual({
      phase: "completed",
      completed: 12,
      total: 12,
      currentName: null,
      status: "failed",
    });
    expect(resumed.result).toMatchObject({ requested: 12, promoted: 0, skippedNotEligible: 0, failed: 12 });
    // The approved unit is catch-up work; it still needs retained evidence to apply.
    expect(resumed.result?.outcomes.find((outcome) => outcome.candidateId === appendedId)).toMatchObject({
      status: "failed",
      appliedCatalogItemId: null,
    });
    // Exactly one terminal per unit and never a second approval.
    expect(new Set(resumed.result?.outcomes.map((outcome) => outcome.candidateId)).size).toBe(12);
    for (const candidateId of readyIds) {
      await expect(promotionEventCount(eventStore, candidateId)).resolves.toBe(candidateId === appendedId ? 1 : 0);
    }
  });

  it("AC3: blocked scope submits promote and approve nothing, however often they repeat", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    for (const candidateId of ["cand_ready_000", "cand_ready_001"]) {
      await candidates.create(candidateId, snapshot(candidateId));
    }
    await candidates.create("cand_conflict_000", snapshot("cand_conflict_000", { blocking: true }));

    const first = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId,
      context,
    });
    await drainWorker(runtime);
    await candidates.reproject(["cand_ready_000", "cand_ready_001", "cand_conflict_000"]);
    expect((await requireJob(runtime, first.jobId)).result).toMatchObject({ promoted: 0, failed: 2 });

    const second = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId,
      context,
    });
    await drainWorker(runtime);

    const rerun = await requireJob(runtime, second.jobId);
    expect(rerun.status).toBe("completed");
    expect(rerun.result).toMatchObject({ requested: 3, promoted: 0, skippedNotEligible: 1, failed: 2 });
    for (const candidateId of ["cand_ready_000", "cand_ready_001"]) {
      await expect(promotionEventCount(eventStore, candidateId)).resolves.toBe(0);
    }
  });

  it("re-checks eligibility when each unit runs: a candidate that turns has-conflicts after submit is not promoted", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    for (const candidateId of ["cand_ready_000", "cand_ready_001"]) {
      await candidates.create(candidateId, snapshot(candidateId));
    }
    const job = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId,
      context,
    });
    await candidates.command("cand_ready_001", {
      type: "UpdateCatalogMergeCandidate",
      snapshot: snapshot("cand_ready_001", { blocking: true }),
      reason: "A provider reported a conflicting rarity.",
      actor: { userId: "usr_catalog_operator", accountId: "acc_identity_system" },
      updatedAt: new Date().toISOString(),
    });

    await drainWorker(runtime);

    const completed = await requireJob(runtime, job.jobId);
    expect(completed.result).toMatchObject({ promoted: 0, failed: 1, skippedNotEligible: 1 });
    expect(completed.result?.outcomes.find((outcome) => outcome.candidateId === "cand_ready_001")).toMatchObject({
      status: "skipped-not-eligible",
      reason: "Catalog Merge Candidate is has-conflicts.",
    });
    expect((await candidates.load("cand_ready_001")).status).toBe("has-conflicts");
  });

  it("AC4: completed promotion jobs and their outcomes page newest first, each exactly once", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    await candidates.create("cand_decisive", snapshot("cand_decisive", { catalogItemId: "item_decisive" }));
    await candidates.create("cand_conflict_000", snapshot("cand_conflict_000", { blocking: true }));
    await seedScopeRecord(pools.catalog, "scope_other_set");

    const jobIds: string[] = [];
    for (let index = 0; index < 51; index += 1) {
      const job = await runtime.enqueueCatalogMergeCandidateBulkJob({
        kind: "merge-candidate-promote",
        scopeRecordId,
        context,
      });
      jobIds.push(job.jobId);
      await drainWorker(runtime);
      if (index === 0) {
        // Only the oldest job enumerates the decisive candidate.
        await candidates.command("cand_decisive", {
          type: "IgnoreCatalogMergeCandidate",
          reason: "Retired after the first submit.",
          actor: { userId: "usr_catalog_operator", accountId: "acc_identity_system" },
          ignoredAt: new Date().toISOString(),
        });
        await candidates.reproject(["cand_decisive"]);
      }
    }
    // Neither another scope's job nor another operator's job joins this list.
    await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId: "scope_other_set",
      context,
    });
    await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId,
      context: { ...context, audit: { ...context.audit, performedByUserId: "usr_other_operator" as never } },
    });
    await drainWorker(runtime);

    const firstWalk = await walkCompletedJobs(runtime);
    expect(firstWalk.pages.map((page) => page.length)).toEqual([50, 1]);
    expect(firstWalk.jobIds).toHaveLength(51);
    expect(new Set(firstWalk.jobIds)).toEqual(new Set(jobIds));
    // Newest first: the oldest job — the only one with the decisive outcome —
    // is reachable only on the last page.
    expect(firstWalk.pages[1]).toEqual([jobIds[0]]);
    expect(firstWalk.decisiveOutcomes).toEqual(["cand_decisive"]);
    expect(firstWalk.decisiveOutcomesOnFirstPage).toEqual([]);

    // Identical completion times still page every job exactly once.
    await pools.catalog.query(
      `UPDATE catalog_source_observation_bulk_review_jobs
       SET completed_at = '2026-10-09T12:00:00.123456Z'
       WHERE job_id = ANY($1::text[])`,
      [jobIds],
    );
    const tiedWalk = await walkCompletedJobs(runtime);
    expect(tiedWalk.pages.map((page) => page.length)).toEqual([50, 1]);
    expect(tiedWalk.jobIds).toHaveLength(51);
    expect(new Set(tiedWalk.jobIds)).toEqual(new Set(jobIds));
    expect(tiedWalk.decisiveOutcomes).toEqual(["cand_decisive"]);
  });

  it("AC5: defer-remainder defers only has-conflicts and stale candidates through the same job path", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    await candidates.create("cand_ready_000", snapshot("cand_ready_000"));
    await candidates.create("cand_conflict_000", snapshot("cand_conflict_000", { blocking: true }));
    await candidates.create("cand_stale_000", snapshot("cand_stale_000"));
    await candidates.command("cand_stale_000", {
      type: "MarkCatalogMergeCandidateStale",
      reason: "Source Observation changed.",
      staleAt: new Date().toISOString(),
      triggeredByObservationIds: ["obs_cand_stale_000"],
    });
    await candidates.reproject(["cand_stale_000"]);

    const job = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-defer",
      scopeRecordId,
      reason: "Deferred pending conflict review.",
      context,
    });
    await drainWorker(runtime);

    const completed = await requireJob(runtime, job.jobId);
    expect(completed).toMatchObject({ kind: "merge-candidate-defer", status: "completed" });
    expect(completed.result).toMatchObject({ requested: 3, promoted: 0, deferred: 2, skippedNotEligible: 1 });
    expect((await candidates.load("cand_ready_000")).status).toBe("ready");
    expect((await candidates.load("cand_conflict_000")).status).toBe("deferred");
    expect((await candidates.load("cand_stale_000")).status).toBe("deferred");
    expect((await candidates.load("cand_stale_000")).statusReason).toBe(
      `Deferred pending conflict review. ${bulkJobReasonMarker(job.jobId)}`,
    );
  });

  it("fails a malformed job with what is wrong with it, and goes on with the job behind it", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    await candidates.create("cand_one", snapshot("cand_one", { blocking: true }));
    const submit = () =>
      runtime.enqueueCatalogMergeCandidateBulkJob({ kind: "merge-candidate-defer", scopeRecordId, context });
    const malformed = await submit();
    const behind = await submit();
    const settled = await submit();
    await pools.catalog.query(
      `UPDATE catalog_source_observation_bulk_review_jobs
       SET payload = payload || '{"promotionApplicationVersion": 1}'::jsonb WHERE job_id = ANY($1::text[])`,
      [[malformed.jobId, settled.jobId]],
    );
    // A malformed job whose units have all ended is only waiting to be completed.
    await pools.catalog.query(
      `UPDATE catalog_source_observation_bulk_review_work_units
       SET state = 'skipped', completed_at = now(),
           result = '{"candidateId": "cand_one", "status": "skipped-not-eligible", "catalogItemId": null}'::jsonb
       WHERE job_id = $1`,
      [settled.jobId],
    );

    await drainWorker(runtime);

    const jobs = await pools.catalog.query<{ job_id: string; status: string; says: string | null }>(
      `SELECT job.job_id, job.status, unit.result->>'reason' AS says
       FROM catalog_source_observation_bulk_review_jobs AS job
       JOIN catalog_source_observation_bulk_review_work_units AS unit USING (job_id)
       ORDER BY job.created_at`,
    );
    expect(jobs.rows).toEqual([
      {
        job_id: malformed.jobId,
        status: "completed",
        says: `Catalog Merge Candidate bulk job ${malformed.jobId} is malformed: unexpected promotionApplicationVersion`,
      },
      { job_id: behind.jobId, status: "completed", says: null },
      { job_id: settled.jobId, status: "completed", says: null },
    ]);
    expect((await requireJob(runtime, behind.jobId)).result).toMatchObject({ deferred: 1 });
    await expect(runtime.getCatalogMergeCandidateBulkJob(malformed.jobId, context)).rejects.toThrow(
      CatalogMergeCandidateBulkJobMalformedError,
    );
  });

  it("waits longer after each attempt that met a conflict, so one of a few seconds passes", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    await candidates.create("cand_one", snapshot("cand_one", { blocking: true }));
    const job = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-defer",
      scopeRecordId,
      context,
    });
    await pools.catalog.query(
      `CREATE FUNCTION refuse_append() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'synthetic refusal' USING ERRCODE = '55P03'; END $$`,
    );
    await pools.catalog.query(
      "CREATE TRIGGER refuse_append BEFORE INSERT ON event_store_events FOR EACH ROW EXECUTE FUNCTION refuse_append()",
    );
    const attempts = async () =>
      (
        await pools.catalog.query<{ attempt_count: number }>(
          "SELECT attempt_count FROM catalog_source_observation_bulk_review_work_units WHERE job_id = $1",
          [job.jobId],
        )
      ).rows[0]!.attempt_count;
    const wait = (seconds: number) =>
      pools.catalog.query(
        `UPDATE catalog_source_observation_bulk_review_work_units
         SET updated_at = updated_at - make_interval(secs => $1::double precision)`,
        [seconds],
      );

    await expect(processOne(runtime)).resolves.toBe(0);
    for (const [attempt, seconds] of [
      [1, 1],
      [2, 2],
      [3, 4],
      [4, 8],
    ] as const) {
      await wait(seconds - 0.9);
      await expect(processOne(runtime)).resolves.toBe(0);
      expect(await attempts()).toBe(attempt);
      await wait(0.9);
      if (attempt === 4) {
        await pools.catalog.query("DROP TRIGGER refuse_append ON event_store_events");
      }
      await processOne(runtime);
      expect(await attempts()).toBe(attempt + 1);
    }

    expect(await requireJob(runtime, job.jobId)).toMatchObject({ status: "completed", result: { deferred: 1 } });
  });

  it("counts right after a worker of an earlier release wrote the progress", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    const candidateIds = range(5).map((index) => `cand_mixed_${pad(index)}`);
    for (const [index, candidateId] of candidateIds.entries()) {
      await candidates.create(candidateId, snapshot(candidateId, { blocking: index !== 1 }));
    }
    const job = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-defer",
      scopeRecordId,
      context,
    });
    for (const _ of range(2)) await expect(processOne(runtime)).resolves.toBe(1);
    expect((await requireJob(runtime, job.jobId)).progress.counts).toEqual({
      promoted: 0,
      deferred: 1,
      skippedNotEligible: 1,
      failed: 0,
    });

    // It stored the outcomes so far and no counts with the progress.
    await pools.catalog.query(
      `UPDATE catalog_source_observation_bulk_review_jobs
       SET progress = progress - 'counts',
           result = jsonb_build_object('requested', 5, 'promoted', 0, 'deferred', 1, 'skippedNotEligible', 1, 'failed', 0,
             'outcomes', (SELECT jsonb_agg(result ORDER BY unit_id) FROM catalog_source_observation_bulk_review_work_units
                          WHERE job_id = $1 AND result IS NOT NULL))
       WHERE job_id = $1`,
      [job.jobId],
    );
    for (const deferred of [2, 3]) {
      await expect(processOne(runtime)).resolves.toBe(1);
      expect((await requireJob(runtime, job.jobId)).progress).toMatchObject({
        completed: deferred + 1,
        counts: { promoted: 0, deferred, skippedNotEligible: 1, failed: 0 },
      });
    }

    await drainWorker(runtime);
    const completed = await requireJob(runtime, job.jobId);
    expect(completed).toMatchObject({
      status: "completed",
      progress: { completed: 5, total: 5 },
      result: { requested: 5, deferred: 4, skippedNotEligible: 1 },
    });
    expect(completed.result?.outcomes.map((outcome) => outcome.candidateId)).toEqual(candidateIds);
  });

  it("completes once, with every outcome, when its last two candidates end at the same moment", async () => {
    const candidates = candidateWriter(pools.catalog, eventStore);
    const candidateIds = range(3).map((index) => `cand_last_${pad(index)}`);
    for (const candidateId of candidateIds) {
      await candidates.create(candidateId, snapshot(candidateId, { blocking: true }));
    }
    const job = await runtime.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-defer",
      scopeRecordId,
      context,
    });
    await expect(processOne(runtime)).resolves.toBe(1);

    let release = () => {};
    const together = new Promise<void>((resolve) => (release = resolve));
    let writing = 0;
    const waiting = runtimeWith({
      ...eventStore,
      async appendToStream(append: Parameters<EventStore["appendToStream"]>[0]) {
        writing += 1;
        await together;
        return eventStore.appendToStream(append);
      },
    } as EventStore);
    const holder = await pools.catalog.connect();
    let ending: Promise<number[]> | undefined;
    try {
      ending = Promise.all(
        ["worker_a", "worker_b"].map((claimOwnerId) =>
          waiting.processNextBulkReviewJob({
            claimOwnerId,
            claimTtlMs: 120_000,
            workflowMaxActiveClaims: 2,
            jobMaxActiveClaims: 2,
          }),
        ),
      );
      await vi.waitFor(() => expect(writing).toBe(2), { timeout: 10_000 });
      // Both have ended their unit before either may write to the job.
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM catalog_source_observation_bulk_review_jobs WHERE job_id = $1 FOR UPDATE", [
        job.jobId,
      ]);
      release();
      await vi.waitFor(
        async () => {
          const blocked = await pools.catalog.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          expect(blocked.rows).toHaveLength(2);
        },
        { timeout: 10_000, interval: 50 },
      );
    } finally {
      await holder.query("COMMIT");
      holder.release();
    }
    expect(await ending).toEqual([1, 1]);

    const completed = await requireJob(runtime, job.jobId);
    expect(completed).toMatchObject({
      status: "completed",
      progress: { completed: 3, total: 3 },
      result: { deferred: 3 },
    });
    expect(completed.result?.outcomes.map((outcome) => outcome.candidateId)).toEqual(candidateIds);
    const ended = await pools.catalog.query(
      "SELECT 1 FROM catalog_source_observation_bulk_review_job_events WHERE job_id = $1 AND snapshot->>'status' = 'completed'",
      [job.jobId],
    );
    expect(ended.rows).toHaveLength(1);
  });

  describe("a set's promotion while search and the item pages are behind", () => {
    const otherScopeRecordId = "scope_bulk_other_set";
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let behind: bigint | Error;
    let standsStill = false;
    let reads = 0;

    beforeEach(() => {
      // Only the clock that the lanes and their wait read; the database driver keeps its timers.
      vi.useFakeTimers({ toFake: ["performance"] });
      logger.info.mockClear();
      logger.warn.mockClear();
      behind = 0n;
      standsStill = false;
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** The worker's two lanes, told by the host how far one reader is behind. */
    function twoLanes() {
      const lanes = catalogModule.workerJobFactories
        .createCatalogBulkJobRunners({
          services: { catalog: { sourceObservations: runtime } },
          config: {
            workerId: "waiting",
            leaseTtlMs: 30_000,
            sourceObservationBulkJobLaneCount: 2,
            sourceObservationBulkJobWorkflowMaxActiveClaims: 2,
            sourceObservationBulkJobMaxActiveClaimsPerJob: 2,
          },
          ports: {
            readCatalogPromotionReaderLag: async () => {
              if (behind instanceof Error) throw behind;
              return [
                {
                  targetContextName: "discovery",
                  projectionName: "discovery-search-item-projection",
                  eventsBehind: behind,
                  // A reader that works has moved at every read.
                  checkpoint: String(standsStill ? 7 : (reads += 1)),
                  rebuilding: false,
                },
              ];
            },
          },
          logger,
        } as unknown as Parameters<typeof catalogModule.workerJobFactories.createCatalogBulkJobRunners>[0])
        .filter((runner) => runner.name.includes("source-observation-bulk-jobs"));
      expect(lanes).toHaveLength(2);
      /** A pass of each lane; how many units the two ended. */
      const pass = async () =>
        (await Promise.all(lanes.map((lane) => lane.runOnce()))).reduce((sum, { processed }) => sum + processed, 0);
      return {
        lanes,
        pass,
        async drain() {
          let ended = 0;
          for (let handled = await pass(); handled > 0; handled = await pass()) ended += handled;
          return ended;
        },
      };
    }

    const atTheNextCheck = (worst: bigint | Error) => {
      behind = worst;
      vi.advanceTimersByTime(PROMOTION_READER_CHECK_MS);
    };
    const logged = (level: "info" | "warn") => logger[level].mock.calls.map(([, fields]) => fields.type);

    async function promoteSetOf(cards: number) {
      const candidates = candidateWriter(pools.catalog, eventStore);
      for (const index of range(cards)) {
        await candidates.create(`cand_wait_${pad(index)}`, snapshot(`cand_wait_${pad(index)}`));
      }
      return runtime.enqueueCatalogMergeCandidateBulkJob({ kind: "merge-candidate-promote", scopeRecordId, context });
    }

    it("claims no further card above the upper limit, and goes on only at the lower one", async () => {
      const promotion = await promoteSetOf(6);
      const { lanes, pass, drain } = twoLanes();

      // Nothing promoted lately, so nothing is read for the first card. The readers are read before the second.
      behind = 1_500n;
      expect((await lanes[0]!.runOnce()).processed).toBe(1);
      expect((await lanes[1]!.runOnce()).processed).toBe(0);
      expect(await requireJob(runtime, promotion.jobId)).toMatchObject({
        status: "running",
        progress: { completed: 1, total: 6 },
      });

      // Below the upper limit, above the lower one: still waiting.
      atTheNextCheck(600n);
      expect(await pass()).toBe(0);

      // A deferral of another set is not held up.
      await seedScopeRecord(pools.catalog, otherScopeRecordId);
      const conflict = snapshot("cand_other_conflict", { blocking: true });
      await candidateWriter(pools.catalog, eventStore).create("cand_other_conflict", {
        ...conflict,
        identity: { ...conflict.identity, scopeRecordId: otherScopeRecordId },
      });
      const deferral = await runtime.enqueueCatalogMergeCandidateBulkJob({
        kind: "merge-candidate-defer",
        scopeRecordId: otherScopeRecordId,
        reason: "Deferred while a promotion waits.",
        context,
      });
      expect(await drain()).toBeGreaterThan(0);
      expect(await requireJob(runtime, deferral.jobId)).toMatchObject({ status: "completed" });
      expect(await requireJob(runtime, promotion.jobId)).toMatchObject({
        status: "running",
        progress: { completed: 1, total: 6 },
      });

      atTheNextCheck(500n);
      await drain();
      expect(await requireJob(runtime, promotion.jobId)).toMatchObject({
        status: "completed",
        progress: { completed: 6, total: 6 },
      });
      expect(logged("info")).toEqual(["catalog.promotion.reader_wait_started", "catalog.promotion.reader_wait_ended"]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("goes on when the readers cannot be read", async () => {
      const promotion = await promoteSetOf(4);
      const { lanes, pass, drain } = twoLanes();
      behind = 5_000n;
      expect((await lanes[0]!.runOnce()).processed).toBe(1);
      expect(await pass()).toBe(0);

      atTheNextCheck(new Error("connection refused"));
      await drain();

      expect(await requireJob(runtime, promotion.jobId)).toMatchObject({
        status: "completed",
        progress: { completed: 4, total: 4 },
      });
      expect(logged("warn")).toEqual(["catalog.promotion.reader_lag_unread"]);
    });

    it("ends the wait, and says nothing more, once the set's promotion is cancelled", async () => {
      const promotion = await promoteSetOf(4);
      const { lanes, pass } = twoLanes();
      behind = 5_000n;
      expect((await lanes[0]!.runOnce()).processed).toBe(1);
      expect(await pass()).toBe(0);

      // A promotion is left, so the log repeats that it waits.
      vi.advanceTimersByTime(5 * 60_000);
      expect(await pass()).toBe(0);
      expect(logged("info")).toEqual([
        "catalog.promotion.reader_wait_started",
        "catalog.promotion.reader_wait_continues",
      ]);

      await runtime.cancelCatalogMergeCandidateBulkJob({ jobId: promotion.jobId, context });
      vi.advanceTimersByTime(5 * 60_000);
      await pass();
      expect(logged("info")).toEqual([
        "catalog.promotion.reader_wait_started",
        "catalog.promotion.reader_wait_continues",
        "catalog.promotion.reader_wait_ended",
      ]);
      expect(logger.info.mock.calls.at(-1)![0]).toContain("no set's promotion is left");
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("goes on without a reader that is behind and does not move, also with the next set", async () => {
      const promotion = await promoteSetOf(4);
      const { lanes, pass, drain } = twoLanes();
      behind = 5_000_000n;
      standsStill = true;
      expect((await lanes[0]!.runOnce()).processed).toBe(1);
      vi.advanceTimersByTime(PROMOTION_READER_STALLED_MS - PROMOTION_READER_CHECK_MS);
      expect(await pass()).toBe(0);

      atTheNextCheck(5_000_000n);
      await drain();
      expect(await requireJob(runtime, promotion.jobId)).toMatchObject({
        status: "completed",
        progress: { completed: 4, total: 4 },
      });
      expect(logged("warn")).toEqual(["catalog.promotion.reader_stalled"]);

      const next = await runtime.enqueueCatalogMergeCandidateBulkJob({
        kind: "merge-candidate-promote",
        scopeRecordId,
        context,
      });
      atTheNextCheck(5_000_000n);
      await drain();
      expect(await requireJob(runtime, next.jobId)).toMatchObject({ status: "completed" });
      expect(logger.warn).toHaveBeenCalledOnce();
    });
  });

  describe("operator cancel", () => {
    const conflictIds = range(4).map((index) => `cand_conflict_${pad(index)}`);
    const cancel = (jobId: string) => runtime.cancelCatalogMergeCandidateBulkJob({ jobId, context });
    const deferScope = () =>
      runtime.enqueueCatalogMergeCandidateBulkJob({ kind: "merge-candidate-defer", scopeRecordId, context });

    async function conflictingCandidates() {
      const candidates = candidateWriter(pools.catalog, eventStore);
      for (const candidateId of conflictIds) {
        await candidates.create(candidateId, snapshot(candidateId, { blocking: true }));
      }
      const statuses = async () =>
        Promise.all(conflictIds.map(async (candidateId) => (await candidates.load(candidateId)).status));
      return { candidates, statuses };
    }

    it("finishes the candidate in progress, starts no later one, and leaves the rest to a second job", async () => {
      const { candidates, statuses } = await conflictingCandidates();
      const job = await deferScope();
      await expect(processOne(runtime)).resolves.toBe(1);

      // The operator cancels while the second candidate is being written.
      let duringWork: CatalogMergeCandidateBulkJob | null = null;
      const cancellingStore = {
        ...eventStore,
        async appendToStream(append: Parameters<EventStore["appendToStream"]>[0]) {
          duringWork ??= await cancel(job.jobId);
          return eventStore.appendToStream(append);
        },
      } as EventStore;
      await expect(processOne(runtimeWith(cancellingStore))).resolves.toBe(1);
      expect(duringWork).toMatchObject({
        status: "cancelled",
        cancellation: { done: 1, left: 3 },
        result: { requested: 4, deferred: 1, outcomes: [{ candidateId: conflictIds[0], status: "deferred" }] },
      });

      const cancelled = await requireJob(runtime, job.jobId);
      expect(cancelled).toMatchObject({
        status: "cancelled",
        cancellation: { done: 2, left: 2 },
        progress: { phase: "cancelled", completed: 2, total: 4 },
        result: { requested: 4, deferred: 2 },
        errorMessage: null,
      });
      await expect(processOne(runtime)).resolves.toBe(0);
      expect(await statuses()).toEqual(["deferred", "deferred", "has-conflicts", "has-conflicts"]);
      expect(await cancel(job.jobId)).toEqual(cancelled);
      expect(await runtime.listActiveCatalogMergeCandidateBulkJobs({ scopeRecordId, context })).toEqual([]);
      expect(await runtime.listFailedCatalogMergeCandidateBulkJobs({ scopeRecordId, context })).toEqual([cancelled]);

      const versionsBefore = await streamVersions(eventStore, conflictIds.slice(0, 2));
      await candidates.reproject(conflictIds.slice(0, 2));
      const second = await deferScope();
      await drainWorker(runtime);
      const completed = await requireJob(runtime, second.jobId);
      expect(completed).toMatchObject({ status: "completed", result: { deferred: 2, failed: 0 } });
      expect(await statuses()).toEqual(["deferred", "deferred", "deferred", "deferred"]);
      expect(await streamVersions(eventStore, conflictIds.slice(0, 2))).toEqual(versionsBefore);
      // A job that already completed stays completed.
      expect(await cancel(second.jobId)).toEqual(completed);
      expect(await requireJob(runtime, job.jobId)).toEqual(cancelled);
    });

    it("is not resumed by the worker that replaces one lost in the middle of a candidate", async () => {
      const { statuses } = await conflictingCandidates();
      const job = await deferScope();
      await expect(processOne(runtime)).resolves.toBe(1);
      await abandonUnitClaims(pools.catalog, job.jobId, [conflictIds[1]!]);

      expect(await cancel(job.jobId)).toMatchObject({ status: "cancelled", cancellation: { done: 1, left: 3 } });
      await drainWorker(runtime);

      expect(await requireJob(runtime, job.jobId)).toMatchObject({
        status: "cancelled",
        cancellation: { done: 1, left: 3 },
      });
      expect(await statuses()).toEqual(["deferred", "has-conflicts", "has-conflicts", "has-conflicts"]);
    });

    it("is not undone by a worker claiming the next candidate at the same moment", async () => {
      const { statuses } = await conflictingCandidates();
      const job = await deferScope();
      const operator = await pools.catalog.connect();
      let claiming: Promise<number>;
      try {
        await operator.query("BEGIN");
        await operator.query(
          `UPDATE catalog_source_observation_bulk_review_jobs
           SET status = 'failed', error_message = $2, completed_at = now(),
               progress = jsonb_set(progress, '{phase}', '"cancelled"'::jsonb)
           WHERE job_id = $1`,
          [job.jobId, OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE],
        );
        claiming = processOne(runtime);
        await vi.waitFor(
          async () => {
            const waiting = await pools.catalog.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
            );
            expect(waiting.rows).toHaveLength(1);
          },
          { timeout: 10_000, interval: 50 },
        );
        await operator.query("COMMIT");
      } catch (error) {
        await operator.query("ROLLBACK");
        throw error;
      } finally {
        operator.release();
      }

      await expect(claiming).resolves.toBe(0);
      expect(await requireJob(runtime, job.jobId)).toMatchObject({
        status: "cancelled",
        cancellation: { done: 0, left: 4 },
      });
      expect(new Set(await statuses())).toEqual(new Set(["has-conflicts"]));
    });

    it("keeps every outcome when it comes while the last candidate is being written", async () => {
      await conflictingCandidates();
      const job = await deferScope();
      for (const _ of range(3)) await expect(processOne(runtime)).resolves.toBe(1);

      let cancelled = false;
      const cancellingStore = {
        ...eventStore,
        async appendToStream(append: Parameters<EventStore["appendToStream"]>[0]) {
          if (!cancelled) {
            cancelled = true;
            await cancel(job.jobId);
          }
          return eventStore.appendToStream(append);
        },
      } as EventStore;
      await expect(processOne(runtimeWith(cancellingStore))).resolves.toBe(1);

      const ended = await requireJob(runtime, job.jobId);
      expect(ended).toMatchObject({
        status: "cancelled",
        cancellation: { done: 4, left: 0 },
        result: { requested: 4, deferred: 4 },
      });
      expect(ended.result?.outcomes.map((outcome) => outcome.candidateId)).toEqual(conflictIds);
    });

    it("is refused to another operator", async () => {
      await conflictingCandidates();
      const job = await deferScope();
      await expect(
        runtime.cancelCatalogMergeCandidateBulkJob({
          jobId: job.jobId,
          context: { ...context, audit: { ...context.audit, performedByUserId: "usr_foreign" as never } },
        }),
      ).resolves.toBeNull();
      expect((await requireJob(runtime, job.jobId)).status).toBe("queued");
    });
  });
});

async function seedScopeRecord(db: PgTransactionalPool, id: string): Promise<void> {
  await db.query(
    `INSERT INTO catalog_scope_records (
       scope_record_id, product_domain, scope_kind, reference_type_key, reference_record_id, reference_record_key, name
     ) VALUES ($1, 'pokemon', 'expansion', 'expansion', $2, $3, $4)`,
    [id, `ref_${id}`, id, `Scope ${id}`],
  );
}

// Writes candidates through the Catalog Merge Candidate aggregate and projects
// their streams into the review read model the job enumerates from.
function candidateWriter(db: PgTransactionalPool, eventStore: EventStore) {
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore,
    codec: createPassthroughDomainEventCodec<CatalogMergeCandidateEvent>(),
    initialState: () => initialCatalogMergeCandidateState,
    evolve: evolveCatalogMergeCandidate,
    decide: decideCatalogMergeCandidate,
  });
  const projection = buildCatalogMergeCandidateProjectionHandlers(db);

  async function reproject(candidateIds: readonly string[]): Promise<void> {
    for (const candidateId of candidateIds) {
      const streamId = catalogMergeCandidateStreamId(candidateId);
      for (const event of await eventStore.readStream({ streamId })) {
        await projection[event.eventType]?.({
          streamId,
          streamVersion: event.streamVersion,
          data: event.payload,
          timing: { recordedAt: event.recordedAt },
        } as never);
      }
    }
  }

  return {
    async create(candidateId: string, candidateSnapshot: CatalogMergeCandidateReviewSnapshot): Promise<void> {
      await commandHandler({
        streamId: catalogMergeCandidateStreamId(candidateId),
        command: {
          type: "CreateCatalogMergeCandidate",
          candidateId,
          snapshot: candidateSnapshot,
          createdAt: new Date().toISOString(),
        },
        context,
      });
      await reproject([candidateId]);
    },
    async command(candidateId: string, command: CatalogMergeCandidateCommand): Promise<void> {
      await commandHandler({ streamId: catalogMergeCandidateStreamId(candidateId), command, context });
    },
    async load(candidateId: string): Promise<CatalogMergeCandidateState> {
      return (await repository.load(catalogMergeCandidateStreamId(candidateId))).state;
    },
    reproject,
  };
}

function snapshot(
  candidateId: string,
  options: Readonly<{ blocking?: boolean; catalogItemId?: string }> = {},
): CatalogMergeCandidateReviewSnapshot {
  const observationId = `obs_${candidateId}`;
  return {
    identityFingerprint: `sha256:${candidateId}`,
    syncRunIds: ["run_bulk_review"],
    identity: {
      scopeRecordId,
      collectorNumber: candidateId,
      languageCode: "en",
      productForm: "single-card",
      variantKey: "standard",
      barcode: null,
    },
    membership: [
      {
        observationId,
        syncRunId: "run_bulk_review",
        providerKey: "tcgdex",
        externalKey: candidateId,
        sourceRecordHash: `sha256:${observationId}`,
        sourceProfileKey: "pokemon-tcg",
        sourceProfileVersion: "2026.06.24",
        sourceMappingFingerprint: "sha256:mapping",
        observedAt: "2026-10-09T00:00:00.000Z",
        addedAt: "2026-10-09T00:00:00.000Z",
      },
    ],
    matches: { catalogItemId: options.catalogItemId ?? null, productIds: [] },
    proposedCatalogItemFacts: { name: candidateId },
    proposedExternalCatalogItemReferences: [{ providerKey: "tcgdex", externalKey: candidateId }],
    proposedExternalProductReferences: [],
    conflicts: options.blocking
      ? [
          {
            code: "rarity-mismatch",
            severity: "blocking",
            message: "Providers disagree on rarity.",
            fieldPath: "catalogItem.rarity",
            observationIds: [observationId],
            existingValue: "Rare",
            proposedValue: "Common",
          },
        ]
      : [],
    warnings: [],
    fieldProvenance: [],
    promotionIntent: options.catalogItemId ? "link-existing-catalog-item" : "create-catalog-item",
  };
}

async function processOne(runtime: Runtime): Promise<number> {
  return runtime.processNextBulkReviewJob({ claimOwnerId: "bulk-review-db-proof", claimTtlMs: 120_000 });
}

async function drainWorker(runtime: Runtime): Promise<void> {
  for (let iteration = 0; iteration < 1_000; iteration += 1) {
    if ((await processOne(runtime)) === 0) {
      return;
    }
  }
  throw new Error("Bulk review worker did not drain within 1000 iterations.");
}

/** Drains after a worker stopped halfway. The unit it gave back waits a moment first, which has passed here. */
async function resumeWorker(pool: PgTransactionalPool, runtime: Runtime): Promise<void> {
  await pool.query(
    "UPDATE catalog_source_observation_bulk_review_work_units SET updated_at = now() - interval '1 minute' WHERE state = 'queued'",
  );
  await drainWorker(runtime);
}

async function requireJob(runtime: Runtime, jobId: string): Promise<CatalogMergeCandidateBulkJob> {
  const job = await runtime.getCatalogMergeCandidateBulkJob(jobId, context);
  if (!job) {
    throw new Error(`Catalog Merge Candidate bulk job ${jobId} was not found.`);
  }
  return job;
}

async function walkCompletedJobs(runtime: Runtime) {
  const pages: string[][] = [];
  const decisiveOutcomes: string[] = [];
  let decisiveOutcomesOnFirstPage: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await runtime.listCompletedCatalogMergeCandidateBulkJobs({
      context,
      scopeRecordId,
      kind: "merge-candidate-promote",
      cursor,
    });
    const decisive = page.items.flatMap((job) =>
      (job.result?.outcomes ?? []).flatMap((outcome) =>
        outcome.candidateId === "cand_decisive" ? [outcome.candidateId] : [],
      ),
    );
    if (pages.length === 0) {
      decisiveOutcomesOnFirstPage = decisive;
    }
    pages.push(page.items.map((job) => job.jobId));
    decisiveOutcomes.push(...decisive);
    cursor = page.cursor;
  } while (cursor && pages.length < 10);

  return { pages, jobIds: pages.flat(), decisiveOutcomes, decisiveOutcomesOnFirstPage };
}

async function queuedUnitIds(db: PgTransactionalPool, jobId: string, count: number): Promise<readonly string[]> {
  const result = await db.query<{ unit_id: string }>(
    `SELECT unit_id
     FROM catalog_source_observation_bulk_review_work_units
     WHERE job_id = $1 AND state = 'queued'
     ORDER BY created_at ASC, unit_id ASC
     LIMIT $2`,
    [jobId, count],
  );
  return result.rows.map((row) => row.unit_id);
}

async function abandonUnitClaims(db: PgTransactionalPool, jobId: string, unitIds: readonly string[]): Promise<void> {
  await db.query(
    `UPDATE catalog_source_observation_bulk_review_work_units
     SET state = 'running',
         claim_owner_id = 'killed-worker',
         claim_token = 'killed-claim',
         claimed_until = now() - interval '1 second',
         attempt_count = attempt_count + 1,
         updated_at = now()
     WHERE job_id = $1 AND unit_id = ANY($2::text[])`,
    [jobId, [...unitIds]],
  );
}

async function streamVersions(eventStore: EventStore, candidateIds: readonly string[]): Promise<readonly number[]> {
  return Promise.all(
    candidateIds.map(
      async (candidateId) =>
        (await eventStore.readStream({ streamId: catalogMergeCandidateStreamId(candidateId) })).length,
    ),
  );
}

async function promotionEventCount(eventStore: EventStore, candidateId: string): Promise<number> {
  return (await eventStore.readStream({ streamId: catalogMergeCandidateStreamId(candidateId) })).filter(
    (event) => event.eventType === "catalog.merge-candidate.promoted",
  ).length;
}

function range(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index);
}

function pad(index: number): string {
  return String(index).padStart(3, "0");
}

const applicationScopeId = "scope_application";
type CrashPoint = "a" | "b" | "bound" | "c" | "d" | "e";
const crashPoints: readonly CrashPoint[] = ["a", "b", "c", "d", "e"];
const lostLease = () => new Error("Lost lease (synthetic crash)");
const bulkReviewJobTables = {
  jobsTable: "catalog_source_observation_bulk_review_jobs",
  eventsTable: "catalog_source_observation_bulk_review_job_events",
  workUnitsTable: "catalog_source_observation_bulk_review_work_units",
  notifyChannel: "catalog_source_observation_durable_job_events",
};

describeDb("Catalog Merge Candidate application through real Catalog services (db)", () => {
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  let store: ReturnType<typeof createPostgresEventStore>;
  const pictures = usePromotionPictures();

  useSeededCatalogDatabase(
    (prepare) =>
      createTestDatabaseSnapshot(databaseBaseUrl!, "catalog", "catalog_merge_candidate_application", prepare),
    (fresh) => {
      ({ pool, services } = fresh);
      store = createPostgresEventStore({ pool });
    },
  );
  beforeEach(async () => {
    await seedScopeRecord(pool, applicationScopeId);
  });

  async function mappingContract(
    identity: Pick<
      CatalogProviderExecutableMappingContract,
      "providerKey" | "profileVersion" | "profileKey"
    > = tcgdexPokemonCardSourceObservationMappingContract,
  ) {
    const version = await services.providerIntegrationProfiles.getProfileVersion(
      identity.providerKey,
      identity.profileVersion,
      { profileKey: identity.profileKey },
    );
    if (!version) throw new Error("Seeded executable mapping profile is missing");
    return { version, contract: requireSourceObservationMappingContract(version) };
  }

  // Observations come from the executable mapper over the checked-in fixture,
  // varied only by card number so each one is its own candidate identity.
  async function record(
    id: string,
    localId: string,
    overrides: Record<string, unknown> = {},
    illustrator: string = fixture.card.illustrator,
  ) {
    const mapped = normalizeCatalogProviderSourceObservation({
      contract: (await mappingContract()).contract,
      payload: {
        ...fixture,
        ...overrides,
        card: { ...fixture.card, localId, illustrator },
        mergeIdentity: { ...fixture.mergeIdentity, cardNumber: localId },
        catalogHashMaterial: {
          ...fixture.catalogHashMaterial,
          id: `${fixture.mergeIdentity.setId}-${localId}`,
          ...(illustrator === fixture.card.illustrator ? {} : { illustrator }),
        },
        observationId: id,
        externalKey: id,
        sourceUrl: `https://synthetic.invalid/source/${id}`,
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: `product:synthetic-${id}` }],
      },
      observedAt: "2026-10-11T00:00:00.000Z",
    });
    expect(mapped.diagnostics).toEqual([]);
    if (!mapped.observation) throw new Error("Executable mapper did not produce an observation");
    await services.sourceObservations.commandHandler({
      streamId: `catalog.source-observation-${id}`,
      command: { type: "RecordSourceObservation", ...mapped.observation },
      context,
    });
    await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
    return mapped.observation;
  }

  // Candidates come from the real matcher over the recorded observation rows.
  async function candidateFrom(
    observationIds: readonly string[],
    change: (snapshot: CatalogMergeCandidateReviewSnapshot) => CatalogMergeCandidateReviewSnapshot = (s) => s,
    profile?: Awaited<ReturnType<typeof mappingContract>>["version"],
  ): Promise<string> {
    const rows = [];
    for (const id of observationIds) rows.push((await getSourceObservationDetail(pool, id))!);
    const version = profile ?? (await mappingContract()).version;
    const unitKey = unitKeyForCatalogProviderProfileVersion(version);
    const normalized = rows[0]!.normalized as unknown as Readonly<Record<string, unknown>>;
    const now = new Date().toISOString();
    const batch = buildCatalogMergeCandidatesFromObservations(rows, {
      addedAt: now,
      acceptedScopeMappings: [
        {
          mapping_id: "map_application",
          scope_record_id: applicationScopeId,
          provider_key: version.providerKey,
          unit_key: unitKey,
          product_line_id: null,
          series_id: null,
          set_id: null,
          set_name: String(normalized.expansionName ?? normalized.setName),
          language_coordinates: null,
          confidence: "exact",
          review_status: "accepted",
          provenance: {},
          evidence: {},
          last_actor: null,
          last_reason: null,
          policy_version: "synthetic",
          proposed_at: now,
          reviewed_at: now,
          updated_at: now,
        } as unknown as ProviderScopeMappingRow,
      ],
      providerUnitKeyByObservationId: Object.fromEntries(rows.map((row) => [row.observation_id, unitKey])),
    });
    expect(batch.exclusions).toEqual([]);
    expect(batch.candidates).toHaveLength(1);
    const candidate = batch.candidates[0]!;
    await candidateWriter(pool, store).create(candidate.candidateId, change(candidate.snapshot));
    return candidate.candidateId;
  }

  async function submit() {
    return services.sourceObservations.enqueueCatalogMergeCandidateBulkJob({
      kind: "merge-candidate-promote",
      scopeRecordId: applicationScopeId,
      context,
    });
  }

  it("applies imported Scrydex Lorcana cards in a scope with and without a TCGplayer ID", async () => {
    const { contract, version } = await mappingContract(scrydexLorcanaCardPrintSourceObservationMappingContract);
    const candidates = [];
    for (const [number, tcgplayerId] of [
      [1, null],
      [2, 987654321],
    ] as const) {
      const observedAt = "2026-11-25T00:00:00.000Z";
      const { observation, diagnostics } = normalizeCatalogProviderSourceObservation({
        contract,
        observedAt,
        payload: {
          sourceUrl: `https://example.invalid/lorcana/cards/synthetic-${number}`,
          card: {
            id: `synthetic-${number}`,
            name: `Synthetic Lorcana Card ${number}`,
            number,
            printed_number: `${number}/SYN`,
            language: "English",
            language_code: "EN",
            // The Lorcana display template requires ink and rarity, which Scrydex returns.
            rarity: "Common",
            ink_types: ["Amber"],
            tcgplayer_id: tcgplayerId,
            expansion: { id: "SYN24", code: "SYN24", name: "Synthetic Collection" },
          },
        },
      });
      expect(diagnostics).toEqual([]);
      if (!observation) throw new Error("Synthetic Scrydex import did not produce an observation.");
      await services.sourceObservations.commandHandler({
        streamId: `catalog.source-observation-${observation.observationId}`,
        command: { type: "RecordSourceObservation", ...observation },
        context,
      });
      await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
      // Candidates carry no ink color; promotion takes it from the Scrydex member's own revision.
      const candidateId = await candidateFrom(
        [observation.observationId],
        (snapshot) => {
          expect(snapshot.proposedCatalogItemFacts).not.toHaveProperty("inkColor");
          return snapshot;
        },
        version,
      );
      candidates.push({ candidateId, tcgplayerId });
    }

    const job = await submit();
    await drainWorker(services.sourceObservations);
    const settled = await requireJob(services.sourceObservations, job.jobId);
    expect(settled.result).toMatchObject({ requested: 2, promoted: 2, failed: 0 });
    for (const { candidateId, tcgplayerId } of candidates) {
      const itemId = catalogMergeCandidateTargetId(candidateId);
      expect(settled.result?.outcomes.find((outcome) => outcome.candidateId === candidateId)).toMatchObject({
        status: "promoted",
        appliedCatalogItemId: itemId,
        appliedMode: "create",
      });
      const events = await readCompleteStream(store, { streamId: `catalog.item-${itemId}` });
      const item = events
        .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
        .reduce(evolveCatalogItem, initialCatalogItemState);
      expect(item.status).toBe("draft");
      expect(item.externalCatalogItemReferences.filter((reference) => reference.providerKey === "tcgplayer")).toEqual(
        tcgplayerId ? [expect.objectContaining({ externalKey: `product:${tcgplayerId}` })] : [],
      );
      expect(item.fieldValues).toContainEqual({ fieldId: catalogSeedIds.fields.inkColor, value: "Amber" });
      expect(item.fieldValues).toContainEqual({ fieldId: catalogSeedIds.fields.rarity, value: "Common" });
      expect(item.fieldValues).toContainEqual(expect.objectContaining({ fieldId: catalogSeedIds.fields.set }));
    }
  });

  async function completionFacts() {
    const candidates = await pool.query<{ candidate_id: string }>(
      "SELECT candidate_id FROM catalog_merge_candidates WHERE scope_record_id = $1 ORDER BY candidate_id",
      [applicationScopeId],
    );
    await candidateWriter(pool, store).reproject(candidates.rows.map((row) => row.candidate_id));
    const batchId = "batch_application_completion";
    const batches = createScopeSyncBatchStore(pool);
    if (!(await batches.get(batchId, context))) {
      await batches.create({
        batchId,
        preview: {
          selection: { mode: "ids", scopeRecordIds: [applicationScopeId] },
          budget: defaultScopeSyncBatchBudget,
          planFingerprint: "fp_application_completion",
        } as never,
        plans: [],
        context,
      });
    }
    const at = new Date().toISOString();
    return queryProductionCatalogCompletionFacts(pool, {
      batchId,
      observedAt: at,
      frozenManifest: {
        manifestVersion: "production-catalog-completion-manifest-v1",
        frozenAt: at,
        launchCutoff: at,
        batch: { batchId, planFingerprint: "fp_application_completion", status: "completed" },
        providerUnits: [],
        scopes: [{ scopeRecordId: applicationScopeId, eligible: true, acceptedMappings: [] }],
        expectedUnits: [],
        observedUnits: [],
        mergeCandidates: [],
        promotions: { create: 0, update: 0, ignore: 0, defer: 0 },
        catalogItems: { draft: 0, published: 0 },
        sourceObservations: { total: 0, observed: 0, changed: 0, promoted: 0, rejected: 0, terminalJobFailures: 0 },
        assetProcessing: { approvedFailures: 0, exclusions: 0 },
        providerUsage: [],
        exclusions: [],
      },
    });
  }

  // The same composition as production. With a crash it is a worker of an earlier
  // release, which stored the approval, the plan, the Item and the completion one
  // by one, and which dies right after (or, for d, right before) one of them: its
  // claim is released, so the next worker resumes the unit from durable state.
  function runtimeWith(
    input: Readonly<{
      crash?: CrashPoint;
      rollout?: Parameters<typeof createCatalogIntegrationRolloutControlPolicyFromEnv>[0];
      assetStorage?: CatalogRuntimeDeps["assetStorage"];
      /** What another writer does once this worker chose the Item, right before it writes it, or right after. */
      chosen?: () => Promise<unknown>;
      beforeItem?: () => Promise<unknown>;
      afterItem?: () => Promise<unknown>;
      /** Runs once the set a source record described is published, before the record says it was promoted. */
      afterSet?: (streamId: string) => Promise<unknown>;
    }>,
  ): Runtime {
    const has = (append: { events: readonly { eventType: string }[] }, eventType: string) =>
      append.events.some((event) => event.eventType === eventType);
    const eventStore = {
      ...store,
      async appendToStream(append: Parameters<typeof store.appendToStream>[0]) {
        if (input.crash === "d" && has(append, "catalog.merge-candidate.promotion-applied")) throw lostLease();
        const appended = await store.appendToStream(append);
        if (
          (input.crash === "a" && has(append, "catalog.merge-candidate.promoted")) ||
          (input.crash === "b" && has(append, "catalog.merge-candidate.promotion-planned")) ||
          (input.crash === "e" && has(append, "catalog.merge-candidate.promotion-applied"))
        )
          throw lostLease();
        return appended;
      },
    } as typeof store;
    const exclusion = createPostgresPromotionTargetExclusion({ pool, eventStore: store });
    const promotionTargetExclusion: PromotionTargetExclusion = {
      detach: async () => {
        throw new Error("Synthetic promotion target exclusion does not detach references");
      },
      sharedReferences: exclusion.sharedReferences,
      async acquire(request) {
        const session = await exclusion.acquire(request);
        await input.chosen?.();
        if (input.crash) {
          const stopping: PromotionTargetSession = {
            ...session,
            async applyCommands(commands, commandContext) {
              if (input.crash === "bound") throw lostLease();
              if (input.crash !== "c") return session.applyCommands(commands, commandContext);
              // They once committed each command on its own, so their worker could die between two.
              await session.applyCommands(commands.slice(0, 1), commandContext);
              throw lostLease();
            },
          };
          return stepwisePromotionSession(await reserveKeys(stopping, request.context), eventStore);
        }
        return {
          ...session,
          async applyPlan(plan, commandContext, keeper) {
            await input.beforeItem?.();
            await session.applyPlan(plan, commandContext, keeper);
            await input.afterItem?.();
          },
          async applyCommands(commands, commandContext) {
            await input.beforeItem?.();
            const applied = await session.applyCommands(commands, commandContext);
            await input.afterItem?.();
            return applied;
          },
        };
      },
    };
    const deps = {
      db: pool,
      eventStore,
      checkpointStore: createPostgresProjectionStore({ db: pool }),
      promotionTargetExclusion,
      assetStorage: input.assetStorage,
    } as CatalogRuntimeDeps;
    return createSourceObservationRuntime(
      deps,
      services.items,
      {
        ...services.referenceData,
        async referenceRecordCommandHandler(request) {
          const written = await services.referenceData.referenceRecordCommandHandler(request);
          if (request.command.type === "PublishReferenceRecord") await input.afterSet?.(request.streamId);
          return written;
        },
      },
      services.providerIntegrationProfiles,
      createCatalogIntegrationRolloutControlPolicyFromEnv(input.rollout ?? {}),
    );
  }

  async function readItem(catalogItemId: string) {
    const history = await readCompleteStream(store, { streamId: `catalog.item-${catalogItemId}` });
    const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
    return { history, state: history.map(codec.decode).reduce(evolveCatalogItem, initialCatalogItemState) };
  }

  async function itemCreations(): Promise<number> {
    const result = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM event_store_events WHERE event_type = 'catalog.catalog-item.created'",
    );
    return Number(result.rows[0]!.count);
  }

  async function candidateEvents(candidateId: string) {
    const events = await readCompleteStream(store, { streamId: catalogMergeCandidateStreamId(candidateId) });
    const count = (eventType: string) => events.filter((event) => event.eventType === eventType).length;
    return {
      length: events.length,
      approved: count("catalog.merge-candidate.promoted"),
      planned: count("catalog.merge-candidate.promotion-planned"),
      applied: count("catalog.merge-candidate.promotion-applied"),
      payloadOf: (eventType: string) => events.find((event) => event.eventType === eventType)?.payload,
    };
  }

  async function promotionProfile(observationId: string) {
    const detail = (await getSourceObservationDetail(pool, observationId))!;
    return requireCatalogPromotionProfileVersion(
      services.providerIntegrationProfiles,
      detail.provider_key,
      requireCatalogItemPromotionObservation(detail.normalized, detail.provider_key),
    );
  }

  type Mode = "create" | "refresh" | "link-existing";
  // create: a fresh identity. refresh: the candidate was reviewed as a create,
  // then its member was promoted by Source Observation promotion before the job
  // ran (create intent becomes refresh). link-existing: a reviewed link to the
  // member's existing item.
  async function arrange(mode: Mode, id: string, localId: string) {
    await record(id, localId);
    if (mode === "create") {
      const candidateId = await candidateFrom([id]);
      return { candidateId, expectedTarget: catalogMergeCandidateTargetId(candidateId), creationsBefore: 0 };
    }
    const reviewedAsCreate = mode === "refresh" ? await candidateFrom([id]) : null;
    const promoted = await services.sourceObservations.promoteObservation({ observationId: id, context });
    await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
    const expectedTarget = sourceObservationTargetId(id);
    expect(promoted.catalogItemId).toBe(expectedTarget);
    const candidateId =
      reviewedAsCreate ??
      (await candidateFrom([id], (snapshot) => ({ ...snapshot, promotionIntent: "link-existing-catalog-item" })));
    return { candidateId, expectedTarget, creationsBefore: 1 };
  }

  describe.each(["create", "refresh", "link-existing"] as const)("AC1/AC2 %s application", (mode) => {
    it.each(crashPoints)(
      "survives interruption at %s with one completion and the same applied id and mode",
      async (point) => {
        const observationId = `obs_${mode}_${point}`;
        const { candidateId, expectedTarget, creationsBefore } = await arrange(
          mode,
          observationId,
          `9${crashPoints.indexOf(point)}`,
        );
        const targetBefore = mode === "create" ? null : (await readItem(expectedTarget)).state;
        await completionFacts();
        const job = await submit();
        // link-existing's only command is the already-held external reference.
        // The decider emits no event for that duplicate, so crash point c has
        // no durable command boundary at which to interrupt the worker.
        const completesWithoutCrash = mode === "link-existing" && point === "c";

        await expect(processOne(runtimeWith({ crash: point }))).resolves.toBe(completesWithoutCrash ? 1 : 0);
        const interrupted = await candidateEvents(candidateId);
        const itemLengthAtCrash = (await readItem(expectedTarget)).history.length;
        expect(interrupted.applied).toBe(point === "e" || completesWithoutCrash ? 1 : 0);
        const incompleteReport = await completionFacts();
        if (completesWithoutCrash || point === "e") {
          // The candidate's `promotion-applied` fact is durable, so the report
          // counts the application before the job records its outcome.
          expect(incompleteReport.manifest.promotions).toEqual({
            create: mode === "create" ? 1 : 0,
            update: mode === "create" ? 0 : 1,
            ignore: 0,
            defer: 0,
          });
          expect(incompleteReport.unknownFacts).toEqual([]);
        } else {
          expect(incompleteReport.manifest.promotions).toEqual({ create: 0, update: 0, ignore: 0, defer: 0 });
          expect(incompleteReport.unknownFacts).toContain(`merge-candidate-application:${candidateId}`);
        }

        await resumeWorker(pool, services.sourceObservations);
        const completed = await requireJob(services.sourceObservations, job.jobId);
        expect(completed).toMatchObject({ status: "completed", promotionApplicationVersion: 1 });
        expect(completed.result).toMatchObject({ requested: 1, promoted: 1, failed: 0 });
        expect(completed.result?.outcomes[0]).toMatchObject({
          candidateId,
          status: "promoted",
          appliedCatalogItemId: expectedTarget,
          appliedMode: mode,
        });
        const appliedReport = await completionFacts();
        expect(appliedReport.manifest.promotions).toEqual({
          create: mode === "create" ? 1 : 0,
          update: mode === "create" ? 0 : 1,
          ignore: 0,
          defer: 0,
        });
        expect(appliedReport.unknownFacts).toEqual([]);
        const after = await candidateEvents(candidateId);
        expect(after).toMatchObject({ approved: 1, planned: 1, applied: 1 });
        if (point === "e") {
          // The completion was already durable: recovery appends nothing anywhere.
          expect(after.length).toBe(interrupted.length);
          expect((await readItem(expectedTarget)).history.length).toBe(itemLengthAtCrash);
        }

        const { state } = await readItem(expectedTarget);
        const mapping = await loadCatalogItemPromotionProfile(
          {
            db: pool,
            eventStore: store,
            checkpointStore: createPostgresProjectionStore({ db: pool }),
          } as CatalogRuntimeDeps,
          (await promotionProfile(observationId)).profile,
        );
        expect(await itemCreations()).toBe(mode === "create" ? 1 : creationsBefore);
        expect(state.status).toBe(mode === "create" ? "draft" : targetBefore!.status);
        expect(state.blueprintId).toBe(mapping.blueprintId);
        expect(state.externalCatalogItemReferences).toEqual(
          expect.arrayContaining([expect.objectContaining({ externalKey: `product:synthetic-${observationId}` })]),
        );

        const later = await submit();
        await drainWorker(services.sourceObservations);
        expect((await requireJob(services.sourceObservations, later.jobId)).result).toMatchObject({
          requested: 1,
          promoted: 0,
          skippedNotEligible: 1,
        });
        expect(await itemCreations()).toBe(mode === "create" ? 1 : creationsBefore);
        expect((await candidateEvents(candidateId)).applied).toBe(1);
        expect((await completionFacts()).manifest.promotions).toEqual(appliedReport.manifest.promotions);

        // Retention sweeps completed jobs; the candidate's projected application
        // still proves the item it applied.
        const swept = await services.sourceObservations.pruneSourceObservationJobRetention!({
          completedBefore: new Date(Date.now() + 60_000),
          limit: 5_000,
        });
        expect(swept.bulkReviewJobs).toBeGreaterThanOrEqual(2);
        await expect(requireJob(services.sourceObservations, job.jobId)).rejects.toThrow("was not found");
        const afterSweep = await completionFacts();
        expect(afterSweep.manifest.promotions).toEqual(appliedReport.manifest.promotions);
        expect(afterSweep.unknownFacts).toEqual([]);
        const projected = await pool.query<{ applied_catalog_item_id: string; applied_mode: string }>(
          "SELECT applied_catalog_item_id, applied_mode FROM catalog_merge_candidates WHERE candidate_id = $1",
          [candidateId],
        );
        expect(projected.rows).toEqual([{ applied_catalog_item_id: expectedTarget, applied_mode: mode }]);
      },
    );
  });

  it("AC2: a competing job finishes another job's bound plan once; the initiator recovers the same result", async () => {
    const { candidateId, expectedTarget } = await arrange("create", "obs_competing", "81");
    const first = await submit();
    await expect(processOne(runtimeWith({ crash: "c" }))).resolves.toBe(0);
    // The first job's worker is only slow: its unit stays claimed.
    await pool.query(
      `UPDATE catalog_source_observation_bulk_review_work_units
       SET state = 'running', claim_owner_id = 'slow-worker', claim_token = 'slow-claim',
           claimed_until = now() + interval '1 hour'
       WHERE job_id = $1`,
      [first.jobId],
    );
    const second = await submit();
    for (let iteration = 0; iteration < 10; iteration += 1) {
      const processed = await services.sourceObservations.processNextBulkReviewJob({
        claimOwnerId: "competing-worker",
        claimTtlMs: 120_000,
        workflowMaxActiveClaims: 2,
      });
      if (processed === 0) break;
    }
    const competing = await requireJob(services.sourceObservations, second.jobId);
    expect(competing.result?.outcomes[0]).toMatchObject({
      status: "promoted",
      appliedCatalogItemId: expectedTarget,
      appliedMode: "create",
    });
    expect((await candidateEvents(candidateId)).payloadOf("catalog.merge-candidate.promotion-applied")).toMatchObject({
      jobId: first.jobId,
      unitId: candidateId,
    });

    await abandonUnitClaims(pool, first.jobId, [candidateId]);
    const lengthBefore = (await candidateEvents(candidateId)).length;
    await resumeWorker(pool, services.sourceObservations);
    const initiator = await requireJob(services.sourceObservations, first.jobId);
    expect(initiator.result?.outcomes[0]).toEqual(competing.result?.outcomes[0]);
    expect((await candidateEvents(candidateId)).length).toBe(lengthBefore);
    expect(await itemCreations()).toBe(1);
    expect(reconcileCatalogMergeCandidateApplications([initiator, competing]).applied.size).toBe(1);
  });

  it("works through several candidates in one pass of the lane, past one that fails", async () => {
    await arrange("create", "obs_pass_a", "91");
    // No storage takes this one's picture, so it fails for good.
    await record("obs_pass_b", "92", { imageBaseUrl: "https://assets.tcgdex.net/synthetic/obs_pass_b" });
    const failing = await candidateFrom(["obs_pass_b"]);
    await arrange("create", "obs_pass_c", "93");
    const job = await submit();
    const [lane] = catalogModule.workerJobFactories.createCatalogBulkJobRunners({
      services: { catalog: { sourceObservations: services.sourceObservations } },
      config: {
        workerId: "one-pass",
        leaseTtlMs: 30_000,
        sourceObservationBulkJobLaneCount: 1,
        sourceObservationBulkJobWorkflowMaxActiveClaims: 1,
        sourceObservationBulkJobMaxActiveClaimsPerJob: 1,
      },
    } as unknown as Parameters<typeof catalogModule.workerJobFactories.createCatalogBulkJobRunners>[0]);
    // A slow machine must not end the pass early.
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      expect((await lane!.runOnce()).processed).toBeGreaterThanOrEqual(3);
    } finally {
      clock.mockRestore();
    }

    const completed = await requireJob(services.sourceObservations, job.jobId);
    expect(completed).toMatchObject({ status: "completed", result: { requested: 3, promoted: 2, failed: 1 } });
    expect(completed.result!.outcomes.filter((outcome) => outcome.status === "failed")).toMatchObject([
      { candidateId: failing },
    ]);
    expect(await itemCreations()).toBe(2);
  });

  describe("an import that changes a record while it is being applied", () => {
    const observation = async (id: string) => (await getSourceObservationDetail(pool, id))!;
    const project = () => drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
    const fieldsOf = async (catalogItemId: string | null) =>
      JSON.stringify((await readItem(catalogItemId!)).state.fieldValues);
    const changedSince = "An import changed this source observation while it was being applied. Apply it again.";

    it("leaves a promoted record open, and its next promotion applies the change", async () => {
      await record("obs_moved", "241");
      const { catalogItemId } = await services.sourceObservations.promoteObservation({
        observationId: "obs_moved",
        context,
      });
      await record("obs_moved", "241", {}, "Second Illustrator");
      const during = runtimeWith({ afterItem: () => record("obs_moved", "241", {}, "Third Illustrator") });
      await expect(during.promoteObservation({ observationId: "obs_moved", context })).rejects.toThrow(changedSince);
      expect(await fieldsOf(catalogItemId)).toContain("Second Illustrator");
      expect(await observation("obs_moved")).toMatchObject({ status: "changed" });

      await services.sourceObservations.promoteObservation({ observationId: "obs_moved", context });
      await project();
      expect(await fieldsOf(catalogItemId)).toContain("Third Illustrator");
      expect(await observation("obs_moved")).toMatchObject({ status: "promoted" });
    });

    it("leaves a new record open, and its next promotions bring the change to the same Item", async () => {
      await record("obs_moved_new", "242");
      for (const since of ["Second Illustrator", "Third Illustrator"]) {
        const during = runtimeWith({ afterItem: () => record("obs_moved_new", "242", {}, since) });
        await expect(during.promoteObservation({ observationId: "obs_moved_new", context })).rejects.toThrow(
          changedSince,
        );
        expect(await observation("obs_moved_new")).toMatchObject({
          status: "observed",
          promoted_catalog_item_id: null,
        });
      }
      // A worker that stops after the Item was written leaves the same record behind, and is finished the same way.
      const stopping = runtimeWith({ afterItem: () => Promise.reject(new Error("worker stopped")) });
      await expect(stopping.promoteObservation({ observationId: "obs_moved_new", context })).rejects.toThrow(
        "worker stopped",
      );
      const { catalogItemId } = await services.sourceObservations.promoteObservation({
        observationId: "obs_moved_new",
        context,
      });
      await project();

      expect(await fieldsOf(catalogItemId)).toContain("Third Illustrator");
      expect(await itemCreations()).toBe(1);
      expect(await observation("obs_moved_new")).toMatchObject({
        status: "promoted",
        promoted_catalog_item_id: catalogItemId,
      });
      // The proof of what was recorded still holds.
      const again = await services.sourceObservations.reapplyObservations({
        observationIds: ["obs_moved_new"],
        context,
        reapplyProfileMode: "current-active-profile",
      });
      expect(again.outcomes).toMatchObject([{ status: "reapplied", catalogItemId }]);
    });

    it("keeps an operator's edit when only the provider's date moved after a worker stopped", async () => {
      const said = await record("obs_redated", "245");
      const stopping = runtimeWith({ afterItem: () => Promise.reject(new Error("worker stopped")) });
      await expect(stopping.promoteObservation({ observationId: "obs_redated", context })).rejects.toThrow(
        "worker stopped",
      );
      const catalogItemId = sourceObservationTargetId("obs_redated");
      await services.items.commandHandler({
        streamId: `catalog.item-${catalogItemId}`,
        command: { type: "SetCatalogItemTags", tags: ["operator-choice"] },
        context,
      });
      const edited = await readItem(catalogItemId);
      await services.sourceObservations.commandHandler({
        streamId: "catalog.source-observation-obs_redated",
        command: { type: "RecordSourceObservation", ...said, sourceUpdatedAt: "2026-11-01T00:00:00.000Z" },
        context,
      });
      await project();

      await services.sourceObservations.promoteObservation({ observationId: "obs_redated", context });
      await project();
      expect((await readItem(catalogItemId)).history).toEqual(edited.history);
      expect(await observation("obs_redated")).toMatchObject({
        status: "promoted",
        promoted_catalog_item_id: catalogItemId,
      });
    });

    it("keeps the plan of a reapplied record with the revision it was made from", async () => {
      await record("obs_reapplied", "243");
      await services.sourceObservations.promoteObservation({ observationId: "obs_reapplied", context });
      await project();
      const during = runtimeWith({ afterItem: () => record("obs_reapplied", "243", {}, "Second Illustrator") });
      const reapplied = await during.reapplyObservations({
        observationIds: ["obs_reapplied"],
        context,
        reapplyProfileMode: "current-active-profile",
      });
      expect(reapplied.outcomes).toMatchObject([{ status: "failed", reason: changedSince }]);
      expect(await observation("obs_reapplied")).toMatchObject({ status: "changed" });

      const { catalogItemId } = await services.sourceObservations.promoteObservation({
        observationId: "obs_reapplied",
        context,
      });
      expect(await fieldsOf(catalogItemId)).toContain("Second Illustrator");
    });

    it.each([
      { kind: "a new", promotedBefore: false },
      { kind: "a changed", promotedBefore: true },
    ])(
      "writes nothing from an earlier revision of $kind record when only its hash moved",
      async ({ promotedBefore }) => {
        const promote = () =>
          services.sourceObservations.promoteObservation({ observationId: "obs_rehashed", context });
        let said = await record("obs_rehashed", "246");
        if (promotedBefore) {
          await promote();
          said = await record("obs_rehashed", "246", {}, "Second Illustrator");
        }
        // The import is stored, but what the promotion reads is still the earlier revision.
        await services.sourceObservations.commandHandler({
          streamId: "catalog.source-observation-obs_rehashed",
          command: { type: "RecordSourceObservation", ...said, sourceRecordHash: "synthetic-next-hash" },
          context,
        });
        const stored = async () =>
          (await pool.query<{ count: number }>("SELECT count(*)::integer AS count FROM event_store_events")).rows[0]!
            .count;
        const before = await stored();
        await expect(promote()).rejects.toMatchObject({ code: "concurrency_conflict", message: changedSince });
        expect(await stored()).toBe(before);

        await project();
        await promote();
        await project();
        expect(await observation("obs_rehashed")).toMatchObject({
          status: "promoted",
          source_record_hash: "synthetic-next-hash",
        });
      },
    );

    it("leaves a set open whose record changed, and its next promotion ends it", async () => {
      const set = magicObservation("mtgjson-set");
      const say = async (revision: string) => {
        await services.sourceObservations.commandHandler({
          streamId: `catalog.source-observation-${set.observationId}`,
          command: { type: "RecordSourceObservation", ...set, sourceRecordHash: revision },
          context,
        });
        await project();
      };
      await say("revision-a");
      const during = runtimeWith({ afterSet: () => say("revision-b") });
      await expect(during.promoteObservation({ observationId: set.observationId, context })).rejects.toThrow(
        changedSince,
      );
      expect(await observation(set.observationId)).toMatchObject({
        status: "observed",
        source_record_hash: "revision-b",
      });

      await services.sourceObservations.promoteObservation({ observationId: set.observationId, context });
      await project();
      expect(await observation(set.observationId)).toMatchObject({
        status: "promoted",
        source_record_hash: "revision-b",
      });
    });

    it("leaves the record of an applied candidate open, and names the revision that was applied", async () => {
      const { candidateId, expectedTarget } = await arrange("create", "obs_moved_candidate", "244");
      const reviewed = (await observation("obs_moved_candidate")).source_record_hash;
      const job = await submit();
      await drainWorker(
        runtimeWith({ afterItem: () => record("obs_moved_candidate", "244", {}, "Second Illustrator") }),
      );

      expect((await requireJob(services.sourceObservations, job.jobId)).result).toMatchObject({
        promoted: 1,
        failed: 0,
      });
      expect(await fieldsOf(expectedTarget)).not.toContain("Second Illustrator");
      const now = await observation("obs_moved_candidate");
      expect(now).toMatchObject({ status: "observed", promoted_catalog_item_id: null });
      expect(now.source_record_hash).not.toBe(reviewed);
      expect((await candidateEvents(candidateId)).payloadOf("catalog.merge-candidate.promotion-planned")).toMatchObject(
        {
          plan: { membership: [{ observationId: "obs_moved_candidate", sourceRecordHash: reviewed }] },
        },
      );
    });
  });

  describe("the events of a promotion", () => {
    /** How often the work stored each type of event. */
    async function eventsOf(work: () => Promise<unknown>): Promise<Readonly<Record<string, number>>> {
      const last = await pool.query<{ position: string }>(
        "SELECT coalesce(max(global_position), 0)::text AS position FROM event_store_events",
      );
      await work();
      const stored = await pool.query<{ event_type: string; count: number }>(
        `SELECT event_type, count(*)::integer AS count FROM event_store_events
         WHERE global_position > $1 GROUP BY event_type`,
        [last.rows[0]!.position],
      );
      return Object.fromEntries(stored.rows.map((row) => [row.event_type, row.count]));
    }
    const bound = "catalog.promotion-target.bound";
    /** Whether each binding of the Item carries the events that created it. */
    async function bindingsCarryEvents(catalogItemId: string): Promise<readonly boolean[]> {
      const stored = await pool.query<{ carries: boolean }>(
        `SELECT payload ? 'execution' AS carries FROM event_store_events
         WHERE event_type = $1 AND payload->>'targetId' = $2`,
        [bound, catalogItemId],
      );
      return stored.rows.map((row) => row.carries);
    }

    it("are none when a record is promoted again unchanged, and only its change afterwards", async () => {
      let catalogItemId = "";
      const promote = async () => {
        const promoted = await services.sourceObservations.promoteObservation({
          observationId: "obs_counted",
          context,
        });
        catalogItemId = promoted.catalogItemId!;
        await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
      };
      await record("obs_counted", "251");
      // The record itself, its card at the provider and the product it names.
      expect(await eventsOf(promote)).toMatchObject({ [bound]: 3, "catalog.catalog-item.created": 1 });
      // The record is marked after this append, so a retry still reads from them what created the Item.
      expect(await bindingsCarryEvents(catalogItemId)).toEqual([true, true, true]);
      expect(await eventsOf(promote)).toEqual({});

      await record("obs_counted", "251", {}, "Second Illustrator");
      expect(await eventsOf(promote)).toEqual({
        "catalog.catalog-item.field-value-set": 1,
        "catalog.source-observation.promoted": 1,
      });
      expect(await eventsOf(promote)).toEqual({});
    });

    it("are none when a candidate is promoted again unchanged, and only its change afterwards", async () => {
      const promote = async () => {
        await submit();
        await drainWorker(services.sourceObservations);
      };
      const { expectedTarget } = await arrange("create", "obs_counted_card", "252");
      expect(await eventsOf(promote)).toMatchObject({
        [bound]: 3,
        "catalog.catalog-item.created": 1,
        "catalog.merge-candidate.promotion-applied": 1,
      });
      // The candidate keeps the plan, and the Item has the events.
      expect(await bindingsCarryEvents(expectedTarget)).toEqual([false, false, false]);
      expect(await eventsOf(promote)).toEqual({});

      await record("obs_counted_card", "252", { releaseYear: 2024 }, "Second Illustrator");
      expect(await eventsOf(promote)).toEqual({ "catalog.catalog-item.field-value-set": 1 });
      expect(await eventsOf(promote)).toEqual({});
    });

    it("let no candidate correct a value that a record promoted on its own said last", async () => {
      const promoteCandidate = async () => {
        await submit();
        await drainWorker(services.sourceObservations);
      };
      const promoteRecord = async () => {
        const promoted = await services.sourceObservations.promoteObservation({ observationId: "obs_said", context });
        await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
        return promoted.catalogItemId!;
      };
      const { expectedTarget } = await arrange("create", "obs_said", "253");
      const other = await arrange("create", "obs_unsaid", "254");
      await promoteCandidate();
      const before = await readItem(expectedTarget);
      // The record says what the candidate wrote, so nothing changes but who said it last.
      const repeated = await eventsOf(async () => expect(await promoteRecord()).toBe(expectedTarget));
      expect(repeated["catalog.catalog-item.field-value-set"]).toBeGreaterThan(1);
      const after = await readItem(expectedTarget);
      const releaseYears = after.history.filter(
        ({ payload }) => (payload as { fieldId?: string }).fieldId === catalogSeedIds.fields.releaseYear,
      );
      expect(releaseYears.map(({ metadata }) => metadata.promotedFromObservationId)).toEqual([undefined, "obs_said"]);
      expect(releaseYears[1]!.payload).toEqual(releaseYears[0]!.payload);
      expect(releaseYears[1]!.streamVersion).toBeGreaterThan(before.history.length);
      expect(await eventsOf(promoteRecord)).toEqual({});

      await record("obs_said", "253", { releaseYear: 2024 }, "Second Illustrator");
      await record("obs_unsaid", "254", { releaseYear: 2024 }, "Second Illustrator");
      expect(await eventsOf(promoteCandidate)).toEqual({ "catalog.catalog-item.field-value-set": 1 });
      expect((await readItem(expectedTarget)).history).toEqual(after.history);
      expect((await readItem(other.expectedTarget)).state.fieldValues).toContainEqual(
        expect.objectContaining({ value: 2024 }),
      );
    });
  });

  describe("two promotion lanes", () => {
    const lanesOf = (sourceObservations: Runtime) =>
      catalogModule.workerJobFactories
        .createCatalogBulkJobRunners({
          services: { catalog: { sourceObservations } },
          config: {
            workerId: "two-lanes",
            leaseTtlMs: 30_000,
            sourceObservationBulkJobLaneCount: 2,
            sourceObservationBulkJobWorkflowMaxActiveClaims: 2,
            sourceObservationBulkJobMaxActiveClaimsPerJob: 2,
          },
        } as unknown as Parameters<typeof catalogModule.workerJobFactories.createCatalogBulkJobRunners>[0])
        .filter((runner) => runner.name.includes("source-observation-bulk-jobs"));

    /** Both lanes take passes, as the worker's two slots give them, until every job has ended. */
    async function workInTwoLanes(sourceObservations: Runtime, jobIds: readonly string[]): Promise<void> {
      const lanes = lanesOf(sourceObservations);
      expect(lanes).toHaveLength(2);
      const open = async () => {
        const jobs = await Promise.all(jobIds.map((jobId) => requireJob(services.sourceObservations, jobId)));
        return jobs.some((job) => job.status === "queued" || job.status === "running");
      };
      await Promise.all(
        lanes.map(async (lane) => {
          while (await open()) {
            if ((await lane.runOnce()).processed === 0) await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }),
      );
    }

    /** Holds the first lane where this runs until the other one comes there too, so the two cards overlap. */
    function meeting(): () => Promise<void> {
      let arrived = 0;
      let meet = () => {};
      const met = new Promise<void>((resolve) => (meet = resolve));
      return async () => {
        arrived += 1;
        if (arrived === 2) meet();
        await Promise.race([
          met,
          new Promise((_, reject) => setTimeout(() => reject(new Error("The other lane never came")), 20_000).unref()),
        ]);
      };
    }

    async function arrangeCards(prefix: string, firstLocalId: number, count: number): Promise<readonly string[]> {
      const candidateIds: string[] = [];
      for (const index of range(count)) {
        candidateIds.push(
          (await arrange("create", `obs_${prefix}_${index}`, String(firstLocalId + index))).candidateId,
        );
      }
      return candidateIds;
    }

    async function expectAppliedOnce(candidateIds: readonly string[]): Promise<void> {
      for (const candidateId of candidateIds) {
        expect(await candidateEvents(candidateId)).toMatchObject({ approved: 1, planned: 1, applied: 1 });
      }
    }

    /** No record of a set or series exists twice, whichever card came first. */
    async function expectReferenceRecordsOnce(): Promise<void> {
      const twice = await pool.query(
        `SELECT payload->>'typeKey' AS type_key, payload->>'key' AS key FROM event_store_events
         WHERE event_type = 'catalog.reference-record.created' GROUP BY 1, 2 HAVING count(*) > 1`,
      );
      expect(twice.rows).toEqual([]);
    }

    /** The counts only rise, reach the total, and the job ends once. */
    async function expectOneEnding(jobId: string, total: number): Promise<void> {
      const told = await pool.query<{ status: string; completed: number }>(
        `SELECT snapshot->>'status' AS status, (snapshot->'progress'->>'completed')::integer AS completed
         FROM catalog_source_observation_bulk_review_job_events WHERE job_id = $1 ORDER BY sequence`,
        [jobId],
      );
      const counts = told.rows.map((row) => row.completed);
      expect(counts).toEqual([...counts].sort((left, right) => left - right));
      expect(counts.at(-1)).toBe(total);
      expect(told.rows.filter((row) => row.status === "completed")).toHaveLength(1);
      expect(told.rows.at(-1)!.status).toBe("completed");
    }

    it("apply each card of a new set once, with one set and one ending", async () => {
      const candidateIds = await arrangeCards("lanes", 201, 6);
      const job = await submit();
      await workInTwoLanes(runtimeWith({ beforeItem: meeting() }), [job.jobId]);

      const completed = await requireJob(services.sourceObservations, job.jobId);
      expect(completed).toMatchObject({
        status: "completed",
        progress: { completed: 6, total: 6 },
        result: { requested: 6, promoted: 6, failed: 0 },
      });
      expect(completed.result!.outcomes.map((outcome) => outcome.candidateId).sort()).toEqual([...candidateIds].sort());
      await expectAppliedOnce(candidateIds);
      expect(await itemCreations()).toBe(6);
      await expectReferenceRecordsOnce();
      await expectOneEnding(job.jobId, 6);
    });

    it("apply a card once that two jobs ask for at the same moment", async () => {
      // Each job has this card only, so both lanes hold it, planned on the same history, when they meet.
      const candidateIds = await arrangeCards("jobs", 211, 1);
      const jobs = [await submit(), await submit()];
      await workInTwoLanes(
        runtimeWith({ beforeItem: meeting() }),
        jobs.map((job) => job.jobId),
      );

      const ended = await Promise.all(jobs.map((job) => requireJob(services.sourceObservations, job.jobId)));
      expect(ended.map((job) => job.result!.outcomes[0]!.status).sort()).toEqual(["promoted", "skipped-not-eligible"]);
      await expectAppliedOnce(candidateIds);
      expect(await itemCreations()).toBe(1);
      expect(reconcileCatalogMergeCandidateApplications(ended).applied.size).toBe(1);
      await expectReferenceRecordsOnce();
      for (const job of jobs) await expectOneEnding(job.jobId, 1);
    });

    it("bring two cards to an item they share when both planned on the same history of it", async () => {
      await record("obs_shared_first", "221");
      await services.sourceObservations.promoteObservation({ observationId: "obs_shared_first", context });
      const itemId = sourceObservationTargetId("obs_shared_first");
      const candidateIds: string[] = [];
      for (const [id, localId] of [
        ["obs_shared_a", "222"],
        ["obs_shared_b", "223"],
      ] as const) {
        await record(id, localId);
        candidateIds.push(
          await candidateFrom([id], (snapshot) => ({
            ...snapshot,
            promotionIntent: "update-catalog-item",
            matches: { ...snapshot.matches, catalogItemId: itemId },
          })),
        );
      }
      const job = await submit();
      await workInTwoLanes(runtimeWith({ beforeItem: meeting() }), [job.jobId]);

      const { outcomes } = (await requireJob(services.sourceObservations, job.jobId)).result!;
      expect(outcomes.map((outcome) => outcome.appliedCatalogItemId ?? outcome.reason)).toEqual([itemId, itemId]);
      await expectAppliedOnce(candidateIds);
      expect(await itemCreations()).toBe(1);
      await expectOneEnding(job.jobId, 2);
    });

    it("bring two cards to one new item when each was about to make its own", async () => {
      const candidateIds: string[] = [];
      for (const [id, localId] of [
        ["obs_shared_c", "224"],
        ["obs_shared_d", "225"],
      ] as const) {
        await record(id, localId);
        candidateIds.push(
          await candidateFrom([id], (snapshot) => ({
            ...snapshot,
            proposedExternalCatalogItemReferences: snapshot.proposedExternalCatalogItemReferences.map((reference) => ({
              ...reference,
              externalKey: "product:synthetic-shared",
            })),
          })),
        );
      }
      const job = await submit();
      await workInTwoLanes(runtimeWith({ beforeItem: meeting() }), [job.jobId]);

      const { outcomes } = (await requireJob(services.sourceObservations, job.jobId)).result!;
      expect(outcomes.map((outcome) => outcome.reason ?? outcome.status)).toEqual(["promoted", "promoted"]);
      expect(new Set(outcomes.map((outcome) => outcome.appliedCatalogItemId)).size).toBe(1);
      await expectAppliedOnce(candidateIds);
      expect(await itemCreations()).toBe(1);
      await expectOneEnding(job.jobId, 2);
    });

    it.each(["lost", "new"] as const)(
      "apply a card once when its lost owner still runs and the %s owner writes first",
      async (writesFirst) => {
        const candidateIds = await arrangeCards("late", 241, 1);
        const job = await submit();
        /** An owner that stops right before it writes the Item, until it is let go. */
        function ownerThatWaits() {
          let arrive = () => {};
          let go = () => {};
          const arrived = new Promise<void>((resolve) => (arrive = resolve));
          const released = new Promise<void>((resolve) => (go = resolve));
          const pass = processOne(
            runtimeWith({
              beforeItem: () => {
                arrive();
                return released;
              },
            }),
          );
          return { arrived, finish: () => (go(), pass) };
        }
        const lost = ownerThatWaits();
        await lost.arrived;
        await abandonUnitClaims(pool, job.jobId, candidateIds);
        const next = ownerThatWaits();
        await next.arrived;
        for (const owner of writesFirst === "lost" ? [lost, next] : [next, lost]) await owner.finish();
        await resumeWorker(pool, services.sourceObservations);

        expect(await requireJob(services.sourceObservations, job.jobId)).toMatchObject({
          status: "completed",
          result: { requested: 1, promoted: 1, failed: 0 },
        });
        await expectAppliedOnce(candidateIds);
        expect(await itemCreations()).toBe(1);
        await expectOneEnding(job.jobId, 1);
      },
    );

    it("finish a card that a lost worker left half applied, beside the other cards", async () => {
      const candidateIds = await arrangeCards("half", 231, 4);
      const job = await submit();
      await expect(processOne(runtimeWith({ crash: "c" }))).resolves.toBe(0);
      const planned = await Promise.all(candidateIds.map((candidateId) => candidateEvents(candidateId)));
      const half = candidateIds.filter((_, index) => planned[index]!.planned === 1);
      expect(half).toHaveLength(1);
      expect(await itemCreations()).toBe(1);
      await abandonUnitClaims(pool, job.jobId, half);

      await workInTwoLanes(services.sourceObservations, [job.jobId]);

      expect(await requireJob(services.sourceObservations, job.jobId)).toMatchObject({
        status: "completed",
        progress: { completed: 4, total: 4 },
        result: { requested: 4, promoted: 4, failed: 0 },
      });
      await expectAppliedOnce(candidateIds);
      expect(await itemCreations()).toBe(4);
      await expectReferenceRecordsOnce();
      await expectOneEnding(job.jobId, 4);
    });
  });

  it("keeps what a cancelled promotion applied, and a second job applies the rest once", async () => {
    const candidateIds: string[] = [];
    for (const [id, localId] of [
      ["obs_cancel_a", "95"],
      ["obs_cancel_b", "96"],
      ["obs_cancel_c", "97"],
    ] as const)
      candidateIds.push((await arrange("create", id, localId)).candidateId);
    const applied = async () =>
      Promise.all(candidateIds.map(async (candidateId) => (await candidateEvents(candidateId)).applied));

    const first = await submit();
    await expect(processOne(services.sourceObservations)).resolves.toBe(1);
    await expect(
      services.sourceObservations.cancelCatalogMergeCandidateBulkJob({ jobId: first.jobId, context }),
    ).resolves.toMatchObject({ status: "cancelled", cancellation: { done: 1, left: 2 }, result: { promoted: 1 } });
    await drainWorker(services.sourceObservations);
    expect((await applied()).sort()).toEqual([0, 0, 1]);
    expect(await itemCreations()).toBe(1);

    const second = await submit();
    await drainWorker(services.sourceObservations);
    expect(await requireJob(services.sourceObservations, second.jobId)).toMatchObject({
      status: "completed",
      result: { failed: 0 },
    });
    expect(await applied()).toEqual([1, 1, 1]);
    expect(await itemCreations()).toBe(3);
  });

  it("AC3: a profile activation between interruption and resume completes the pinned plan, even with a lagging read model", async () => {
    const { candidateId, expectedTarget } = await arrange("create", "obs_pinned", "82");
    const pinned = await promotionProfile("obs_pinned");
    const job = await submit();
    await expect(processOne(runtimeWith({ crash: "c" }))).resolves.toBe(0);
    const planned = (await candidateEvents(candidateId)).payloadOf("catalog.merge-candidate.promotion-planned") as {
      plan: { profiles: unknown; planFingerprint: string };
    };

    const profiles = createCatalogProviderIntegrationProfileVersionStore(pool);
    const next = "synthetic-activated-b";
    await profiles.upsertProfileVersion({
      ...pinned,
      profileVersion: next,
      lifecycle: "draft",
      active: false,
      executableMappingContract: {
        ...requireSourceObservationMappingContract(pinned),
        profileVersion: next,
        lifecycle: "draft",
      },
    });
    await profiles.activateProfileVersion(pinned.providerKey, next, { profileKey: pinned.profileKey });
    // Projections never authorize replay writes: drop the target's read model row.
    await pool.query("DELETE FROM catalog_items WHERE catalog_item_id = $1", [expectedTarget]);

    await resumeWorker(pool, services.sourceObservations);
    expect((await requireJob(services.sourceObservations, job.jobId)).result?.outcomes[0]).toMatchObject({
      status: "promoted",
      appliedCatalogItemId: expectedTarget,
      appliedMode: "create",
      planFingerprint: planned.plan.planFingerprint,
    });
    expect(planned.plan.profiles).toEqual([
      { providerKey: pinned.providerKey, profileKey: pinned.profileKey, profileVersion: pinned.profileVersion },
    ]);
    expect(await candidateEvents(candidateId)).toMatchObject({ planned: 1, applied: 1 });
    expect(await itemCreations()).toBe(1);
  });

  it("AC3: unrelated history after the bound baseline refuses without overwriting or completing", async () => {
    const { candidateId, expectedTarget } = await arrange("refresh", "obs_unrelated", "83");
    const job = await submit();
    await expect(processOne(runtimeWith({ crash: "b" }))).resolves.toBe(0);
    await services.items.commandHandler({
      streamId: `catalog.item-${expectedTarget}`,
      command: {
        type: "ReviseCatalogItemMetadata",
        languageCode: "en",
        title: { defaultLocale: "en", values: { en: "Operator edit" } },
        subtitle: { defaultLocale: "en", values: { en: "" } },
        description: { defaultLocale: "en", values: { en: "" } },
      },
      context,
    });
    const before = (await readItem(expectedTarget)).history.length;
    await resumeWorker(pool, services.sourceObservations);
    const refused = (await requireJob(services.sourceObservations, job.jobId)).result?.outcomes[0];
    expect(refused).toMatchObject({ status: "failed", appliedCatalogItemId: null });
    expect(refused?.reason).toMatch(/^promotion-application-target-history-conflict/);
    expect((await readItem(expectedTarget)).history.length).toBe(before);
    expect(await candidateEvents(candidateId)).toMatchObject({ planned: 1, applied: 0 });
  });

  it.each([
    { refused: "its item is archived", tries: 2, reason: /^promotion-plan-blocked:inactive-target/ },
    { refused: "its profile is revoked", tries: 1, reason: /^promotion-application-profile-revoked/ },
  ])("stores no approval or plan of a card when $refused before it is written", async ({ refused, tries, reason }) => {
    const { candidateId, expectedTarget } = await arrange("link-existing", "obs_refused_late", "224");
    const pinned = await promotionProfile("obs_refused_late");
    const before = (await readItem(expectedTarget)).history.length;
    const job = await submit();
    const archive = () =>
      services.items.commandHandler({
        streamId: `catalog.item-${expectedTarget}`,
        command: { type: "ArchiveCatalogItem" },
        context,
      });
    const revoke = () =>
      createCatalogProviderIntegrationProfileVersionStore(pool).deprecateProfileVersion(
        pinned.providerKey,
        pinned.profileVersion,
        { profileKey: pinned.profileKey },
      );
    const archives = refused === "its item is archived";
    const runtime = runtimeWith({ beforeItem: archives ? archive : revoke });
    // A changed Item is tried again, and the next attempt meets what it is now. A revoked profile ends the unit.
    expect(await processOne(runtime)).toBe(tries === 1 ? 1 : 0);
    await resumeWorker(pool, services.sourceObservations);
    expect((await requireJob(services.sourceObservations, job.jobId)).result!.outcomes).toMatchObject([
      { candidateId, status: "failed", reason: expect.stringMatching(reason) },
    ]);
    expect(await candidateEvents(candidateId)).toMatchObject({ approved: 0, planned: 0, applied: 0 });
    expect((await readItem(expectedTarget)).history).toHaveLength(before + (archives ? 1 : 0));
  });

  const itemChanged = {
    code: "concurrency_conflict",
    message: "This item changed while it was being promoted. Promote it again.",
  };

  describe.each(["chosen", "beforeItem", "afterItem"] as const)("another writer of the same item (%s)", (moment) => {
    /** Runs the other writer once at the moment, and proves that it wrote the Item. */
    function interrupted(itemId: string, write: () => Promise<unknown>) {
      const interruption = { ran: false };
      const runtime = runtimeWith({
        [moment]: async () => {
          if (interruption.ran) return;
          interruption.ran = true;
          const before = (await readItem(itemId)).history.length;
          await write();
          expect((await readItem(itemId)).history.length).toBeGreaterThan(before);
        },
      });
      return { runtime, interruption };
    }

    const edit = (itemId: string) =>
      services.items.commandHandler({
        streamId: `catalog.item-${itemId}`,
        command: { type: "SetCatalogItemTags", tags: ["operator-choice"] },
        context,
      });

    async function existingItem(): Promise<string> {
      await record("obs_shared_first", "221");
      await services.sourceObservations.promoteObservation({ observationId: "obs_shared_first", context });
      return sourceObservationTargetId("obs_shared_first");
    }

    async function cardFor(itemId: string, id: string, localId: string): Promise<string> {
      await record(id, localId);
      return candidateFrom([id], (snapshot) => ({
        ...snapshot,
        promotionIntent: "update-catalog-item",
        matches: { ...snapshot.matches, catalogItemId: itemId },
      }));
    }

    async function expectPromoted(jobId: string, cards: readonly string[]): Promise<void> {
      const completed = await requireJob(services.sourceObservations, jobId);
      expect(completed.result!.outcomes.map((outcome) => outcome.reason ?? outcome.status)).toEqual(
        cards.map(() => "promoted"),
      );
      for (const candidateId of cards)
        expect(await candidateEvents(candidateId)).toMatchObject({ approved: 1, planned: 1, applied: 1 });
    }

    it("leaves a card promotable after an operator's edit", async () => {
      const itemId = await existingItem();
      const card = await cardFor(itemId, "obs_shared_a", "222");
      const job = await submit();
      const { runtime, interruption } = interrupted(itemId, () => edit(itemId));
      await processOne(runtime);
      expect(interruption.ran).toBe(true);
      await resumeWorker(pool, services.sourceObservations);
      await expectPromoted(job.jobId, [card]);
      expect((await readItem(itemId)).state.tags).toContain("operator-choice");
    });

    it("leaves a card promotable after another card of its job", async () => {
      const itemId = await existingItem();
      const cards = [await cardFor(itemId, "obs_shared_a", "222"), await cardFor(itemId, "obs_shared_b", "223")];
      const job = await submit();
      const { runtime, interruption } = interrupted(itemId, () =>
        services.sourceObservations.processNextBulkReviewJob({
          claimOwnerId: "other-lane",
          claimTtlMs: 120_000,
          workflowMaxActiveClaims: 2,
          jobMaxActiveClaims: 2,
        }),
      );
      await processOne(runtime);
      expect(interruption.ran).toBe(true);
      await resumeWorker(pool, services.sourceObservations);
      await expectPromoted(job.jobId, cards);
    });

    it("leaves a record promotable after an operator's edit", async () => {
      const itemId = await existingItem();
      await record("obs_shared_first", "221", {}, "Second Illustrator");
      const { runtime, interruption } = interrupted(itemId, () => edit(itemId));
      const promoted = runtime.promoteObservation({ observationId: "obs_shared_first", context });
      if (moment === "afterItem") await promoted;
      else await expect(promoted).rejects.toMatchObject(itemChanged);
      expect(interruption.ran).toBe(true);
      await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
      await expect(
        services.sourceObservations.promoteObservation({ observationId: "obs_shared_first", context }),
      ).resolves.toMatchObject({ catalogItemId: itemId });
      expect(JSON.stringify((await readItem(itemId)).state.fieldValues)).toContain("Second Illustrator");
    });
  });

  describe("a set that moves to another Reference Record while a card is promoted", () => {
    const nextSet = "ref_next_set" as ReferenceRecordId;

    async function setOf(itemId: string): Promise<string> {
      const { fieldValues } = (await readItem(itemId)).state;
      const value = fieldValues.find((entry) => entry.fieldId === catalogSeedIds.fields.expansion)?.value;
      return (value as { referenceId: string }).referenceId;
    }

    /** Gives the key and attributes of the set to a new record. */
    async function move(streamId: string): Promise<boolean> {
      const write = (stream: string, command: ReferenceRecordCommand) =>
        services.referenceData.referenceRecordCommandHandler({ streamId: stream, command, context });
      const set = (await readCompleteStream(store, { streamId }))
        .map(createPassthroughDomainEventCodec<ReferenceRecordEvent>().decode)
        .reduce(evolveReferenceRecord, initialReferenceRecordState);
      if (set.typeKey !== "expansion") return false;
      const facts = { typeKey: set.typeKey, name: set.name!, relationships: set.relationships };
      const next = `catalog.reference-record-${nextSet}`;
      await write(streamId, { type: "ReviseReferenceRecord", ...facts, key: "former-set", attributes: {} });
      await write(next, {
        type: "CreateReferenceRecord",
        referenceRecordId: nextSet,
        ...facts,
        key: set.key!,
        attributes: set.attributes,
      });
      await write(next, { type: "PublishReferenceRecord" });
      await drainLocalProjectionHandlerSets("catalog", pool, services.referenceData.projectors);
      return true;
    }

    it("plans a candidate again with the record the set has now", async () => {
      await record("obs_set_known", "231");
      await services.sourceObservations.promoteObservation({ observationId: "obs_set_known", context });
      const setId = await setOf(sourceObservationTargetId("obs_set_known"));
      const { candidateId, expectedTarget } = await arrange("create", "obs_set_moved", "232");
      const job = await submit();
      let moved = false;
      const runtime = runtimeWith({
        chosen: async () => {
          moved ||= await move(`catalog.reference-record-${setId}`);
        },
      });
      await expect(processOne(runtime)).resolves.toBe(0);
      expect(moved).toBe(true);
      expect(await candidateEvents(candidateId)).toMatchObject({ approved: 0, planned: 0, applied: 0 });
      expect((await readItem(expectedTarget)).history).toEqual([]);

      await resumeWorker(pool, services.sourceObservations);
      expect((await requireJob(services.sourceObservations, job.jobId)).result).toMatchObject({ promoted: 1 });
      expect(await candidateEvents(candidateId)).toMatchObject({ approved: 1, planned: 1, applied: 1 });
      expect(await setOf(expectedTarget)).toBe(nextSet);
    });

    it("refuses a record until it is promoted again", async () => {
      await record("obs_set_moved", "232");
      let moved = false;
      // A record's own promotion holds the Item before it looks the set up, and creates the set when there is none.
      const runtime = runtimeWith({
        afterSet: async (streamId) => {
          moved ||= await move(streamId);
        },
      });
      const itemId = sourceObservationTargetId("obs_set_moved");
      await expect(runtime.promoteObservation({ observationId: "obs_set_moved", context })).rejects.toMatchObject(
        itemChanged,
      );
      expect(moved).toBe(true);
      expect((await readItem(itemId)).history).toEqual([]);
      await services.sourceObservations.promoteObservation({ observationId: "obs_set_moved", context });
      expect(await setOf(itemId)).toBe(nextSet);
    });
  });

  it("keeps a candidate's bound plan when its member is promoted on its own before the candidate resumes", async () => {
    await pictures.serve("#884422");
    await record("obs_member_alone", "85", { imageBaseUrl: "https://assets.tcgdex.net/en/sv/sv01/085" });
    const candidateId = await candidateFrom(["obs_member_alone"]);
    const target = catalogMergeCandidateTargetId(candidateId);
    const job = await submit();
    const namesOfNow = pictures.otherNames();
    await expect(processOne(runtimeWith({ crash: "bound", assetStorage: pictures.storage }))).resolves.toBe(0);
    namesOfNow();
    const stored = [...pictures.files];

    await expect(
      createCatalogServices(pool, { catalogAssetStorage: pictures.storage }).sourceObservations.promoteObservation({
        observationId: "obs_member_alone",
        context,
      }),
    ).rejects.toThrow("promotion-target-resume-conflict");
    expect((await readItem(target)).history).toEqual([]);

    await resumeWorker(pool, services.sourceObservations);
    expect((await requireJob(services.sourceObservations, job.jobId)).result?.outcomes[0]).toMatchObject({
      status: "promoted",
      appliedCatalogItemId: target,
    });
    const [picture] = (await readItem(target)).state.productAssetSets;
    expect([picture!.source, ...picture!.variants].map(({ storageKey }) => storageKey)).toEqual(stored);
  });

  it("AC3: revoking the pinned profile between interruption and resume refuses and keeps the checkpoint", async () => {
    const revoked = await arrange("create", "obs_revoked", "84");
    const pinned = await promotionProfile("obs_revoked");
    const revokedJob = await submit();
    await expect(processOne(runtimeWith({ crash: "b" }))).resolves.toBe(0);
    await createCatalogProviderIntegrationProfileVersionStore(pool).deprecateProfileVersion(
      pinned.providerKey,
      pinned.profileVersion,
      { profileKey: pinned.profileKey },
    );
    await resumeWorker(pool, services.sourceObservations);
    const outcome = (await requireJob(services.sourceObservations, revokedJob.jobId)).result?.outcomes.find(
      (entry) => entry.candidateId === revoked.candidateId,
    );
    expect(outcome?.reason).toMatch(/^promotion-application-profile-revoked/);
    expect((await readItem(revoked.expectedTarget)).history).toEqual([]);
    expect(await candidateEvents(revoked.candidateId)).toMatchObject({ planned: 1, applied: 0 });
  });

  // Retained checkpoints count only as the decider admits them. Each poison is
  // appended raw to the real candidate stream for the running job's own unit, so
  // a reader that trusted it would report that unit applied without any Catalog Item write.
  const poisons = ["poisoned-plan", "repeated-completion", "wrong-candidate", "reordered"] as const;
  it.each(poisons)("AC3: retained %s checkpoint history refuses visibly with no writes", async (poison) => {
    const observationId = `obs_${poison.replaceAll("-", "_")}`;
    const { candidateId, expectedTarget } = await arrange("create", observationId, `7${poisons.indexOf(poison)}`);
    await services.sourceObservations.promoteCatalogMergeCandidate({
      candidateId,
      expectedVersion: (await readCompleteStream(store, { streamId: catalogMergeCandidateStreamId(candidateId) })).at(
        -1,
      )!.streamVersion,
      reason: "Approved.",
      context,
    });
    const job = await submit();
    const streamId = catalogMergeCandidateStreamId(candidateId);
    const approvedHistory = await readCompleteStream(store, { streamId });
    const approvalVersion = approvedHistory.find(
      (event) => event.eventType === "catalog.merge-candidate.promoted",
    )!.streamVersion;
    const { snapshot } = await candidateWriter(pool, store).load(candidateId);
    const plan: JsonObject = {
      approvalVersion,
      jobId: job.jobId,
      unitId: candidateId,
      catalogItemId: expectedTarget,
      mode: "create",
      targetBaseline: { streamVersion: 0, status: null },
      identityFingerprint: snapshot!.identityFingerprint,
      membership: snapshot!.membership,
      profiles: [{ providerKey: "tcgdex", profileKey: "pokemon-tcg", profileVersion: "synthetic" }],
      catalogMapping: {},
      referenceRecordIds: {},
      assetPlan: null,
      commands: [{ type: "CreateCatalogItem", itemId: expectedTarget }],
      planFingerprint: `sha256:${"a".repeat(64)}`,
    };
    const at = new Date().toISOString();
    const planned = (retained: JsonObject, owner = candidateId) => ({
      eventType: "catalog.merge-candidate.promotion-planned",
      payload: { candidateId: owner, plan: retained, plannedAt: at },
    });
    const applied = (retained: JsonObject, owner = candidateId) => ({
      eventType: "catalog.merge-candidate.promotion-applied",
      payload: {
        candidateId: owner,
        approvalVersion,
        catalogItemId: expectedTarget,
        appliedMode: "create",
        planFingerprint: retained.planFingerprint!,
        jobId: job.jobId,
        unitId: candidateId,
        appliedAt: at,
      },
    });
    const poisoned = { ...plan, commands: [], planFingerprint: "synthetic-invalid-fingerprint" };
    const events = {
      "poisoned-plan": [planned(poisoned), applied(poisoned)],
      "repeated-completion": [planned(plan), applied(plan), applied(plan)],
      "wrong-candidate": [planned(plan, "cand_synthetic_other"), applied(plan, "cand_synthetic_other")],
      reordered: [applied(plan), planned(plan)],
    }[poison];
    await store.appendToStream({ streamId, expectedVersion: approvedHistory.length, events, context });

    await drainWorker(services.sourceObservations);
    const outcome = (await requireJob(services.sourceObservations, job.jobId)).result?.outcomes[0];
    expect(outcome).toMatchObject({ candidateId, status: "failed", appliedCatalogItemId: null });
    expect(outcome?.reason).toMatch(/^promotion-application-conflicting-history/);
    expect((await candidateEvents(candidateId)).length).toBe(approvedHistory.length + events.length);
    expect((await readItem(expectedTarget)).history).toEqual([]);
    expect(await itemCreations()).toBe(0);
  });

  it("AC3: a completion repeated after a real application refuses later units without new writes", async () => {
    const { candidateId, expectedTarget } = await arrange("create", "obs_repeated", "79");
    const first = await submit();
    await drainWorker(services.sourceObservations);
    const initiated = (await requireJob(services.sourceObservations, first.jobId)).result?.outcomes[0];
    expect(initiated).toMatchObject({ status: "promoted", appliedCatalogItemId: expectedTarget });
    const streamId = catalogMergeCandidateStreamId(candidateId);
    const history = await readCompleteStream(store, { streamId });
    const completion = history.find((event) => event.eventType === "catalog.merge-candidate.promotion-applied")!;
    await store.appendToStream({
      streamId,
      expectedVersion: history.length,
      events: [{ eventType: completion.eventType, payload: completion.payload }],
      context,
    });
    const itemLength = (await readItem(expectedTarget)).history.length;

    const later = await submit();
    await drainWorker(services.sourceObservations);
    const outcome = (await requireJob(services.sourceObservations, later.jobId)).result?.outcomes[0];
    expect(outcome).toMatchObject({ candidateId, status: "failed", appliedCatalogItemId: null });
    expect(outcome?.reason).toMatch(/^promotion-application-conflicting-history/);
    expect((await candidateEvents(candidateId)).length).toBe(history.length + 1);
    expect((await readItem(expectedTarget)).history.length).toBe(itemLength);
    expect(await itemCreations()).toBe(1);
    expect((await requireJob(services.sourceObservations, first.jobId)).result?.outcomes[0]).toEqual(initiated);
  });

  it("AC4: retained member targets are reused under lag; partial targets, degraded display and revoked units refuse without item writes", async () => {
    // A complete retained cat_source_ item with a lagging read model is refreshed; no cat_candidate_ is minted.
    const retained = await arrange("refresh", "obs_retained", "85");
    await pool.query("DELETE FROM catalog_items WHERE catalog_item_id = $1", [retained.expectedTarget]);
    // A partial Source Observation prefix: the deterministic item exists, but its member never recorded completion.
    await record("obs_partial", "86");
    const partialCandidate = await candidateFrom(["obs_partial"]);
    const partialTarget = sourceObservationTargetId("obs_partial");
    await services.items.commandHandler({
      streamId: `catalog.item-${partialTarget}`,
      command: {
        type: "CreateCatalogItem",
        itemId: partialTarget as CatalogItemId,
        languageCode: "en",
        title: { defaultLocale: "en", values: { en: "Partial" } },
        subtitle: { defaultLocale: "en", values: { en: "" } },
        description: { defaultLocale: "en", values: { en: "" } },
      },
      context,
    });
    // A reviewed snapshot without the collector number leaves an unresolvable display identity.
    await record("obs_degraded", "87");
    const degradedCandidate = await candidateFrom(["obs_degraded"], (snapshot) => ({
      ...snapshot,
      proposedCatalogItemFacts: { ...snapshot.proposedCatalogItemFacts, collectorNumber: null },
    }));
    const creationsBefore = await itemCreations();

    const job = await submit();
    await drainWorker(services.sourceObservations);
    const outcomes = new Map(
      (await requireJob(services.sourceObservations, job.jobId)).result!.outcomes.map((outcome) => [
        outcome.candidateId,
        outcome,
      ]),
    );
    expect(outcomes.get(retained.candidateId)).toMatchObject({
      status: "promoted",
      appliedCatalogItemId: retained.expectedTarget,
      appliedMode: "refresh",
    });
    expect(outcomes.get(partialCandidate)?.reason).toMatch(/^promotion-application-partial-target/);
    expect(outcomes.get(degradedCandidate)?.reason).toMatch(/^promotion-plan-blocked:display-identity-unresolvable/);
    expect(await itemCreations()).toBe(creationsBefore);
    expect((await readItem(catalogMergeCandidateTargetId(retained.candidateId))).history).toEqual([]);
    expect((await readItem(catalogMergeCandidateTargetId(partialCandidate))).history).toEqual([]);
    expect((await readItem(partialTarget)).history).toHaveLength(1);
    for (const candidateId of [partialCandidate, degradedCandidate]) {
      expect(await candidateEvents(candidateId)).toMatchObject({ approved: 0, planned: 0, applied: 0 });
    }

    await record("obs_denied", "88");
    const deniedCandidate = await candidateFrom(["obs_denied"]);
    const denied = await submit();
    await drainWorker(runtimeWith({ rollout: { CATALOG_INTEGRATION_PROMOTION_DISABLED: "tcgdex" } }));
    const deniedOutcome = (await requireJob(services.sourceObservations, denied.jobId)).result!.outcomes.find(
      (outcome) => outcome.candidateId === deniedCandidate,
    );
    expect(deniedOutcome).toMatchObject({ status: "failed", appliedCatalogItemId: null });
    expect(await candidateEvents(deniedCandidate)).toMatchObject({ approved: 0, planned: 0 });
    expect(await itemCreations()).toBe(creationsBefore);
  });

  it("AC5: legacy bytes stay unchanged, legacy approvals catch up once, malformed version-1 jobs fail closed, asset failures are classified", async () => {
    await completionFacts();
    const legacyJobs = createPostgresDurableJobStore<
      { scopeRecordId: string; reason: string },
      ReturnType<typeof queuedProgress>,
      unknown,
      unknown
    >(pool, bulkReviewJobTables);
    const { candidateId, expectedTarget } = await arrange("create", "obs_legacy", "89");
    // Approved by single-candidate promotion (approval only) and reported by a retained #9219 job.
    await services.sourceObservations.promoteCatalogMergeCandidate({
      candidateId,
      expectedVersion: (await readCompleteStream(store, { streamId: catalogMergeCandidateStreamId(candidateId) })).at(
        -1,
      )!.streamVersion,
      reason: "Approved earlier.",
      context,
    });
    await legacyJobs.enqueue({
      jobId: "job_legacy_retained",
      jobKind: "merge-candidate-promote",
      payload: { scopeRecordId: applicationScopeId, reason: "Legacy." },
      progress: queuedProgress(),
      eventContext: context,
    });
    await pool.query(
      `UPDATE catalog_source_observation_bulk_review_jobs
       SET status = 'completed', completed_at = now() - interval '1 day', result = $2::jsonb
       WHERE job_id = $1`,
      [
        "job_legacy_retained",
        JSON.stringify({
          requested: 1,
          promoted: 1,
          deferred: 0,
          skippedNotEligible: 0,
          failed: 0,
          outcomes: [{ candidateId, status: "promoted", catalogItemId: null, reason: null }],
        }),
      ],
    );
    const legacyBytes = async () =>
      (
        await pool.query<{ payload: string; result: string }>(
          "SELECT payload::text AS payload, result::text AS result FROM catalog_source_observation_bulk_review_jobs WHERE job_id = $1",
          ["job_legacy_retained"],
        )
      ).rows[0];
    const bytesBefore = await legacyBytes();
    const legacy = await requireJob(services.sourceObservations, "job_legacy_retained");
    expect(legacy).toMatchObject({ kind: "merge-candidate-promote", promotionApplicationVersion: null });
    expect(reconcileCatalogMergeCandidateApplications([legacy]).approvalOnly).toEqual(new Set([candidateId]));
    const approvalReport = await completionFacts();
    expect(approvalReport.manifest.promotions.create).toBe(0);
    expect(approvalReport.unknownFacts).toContain(`merge-candidate-application:${candidateId}`);

    const catchUp = await submit();
    await drainWorker(services.sourceObservations);
    const caughtUp = await requireJob(services.sourceObservations, catchUp.jobId);
    expect(caughtUp.result?.outcomes[0]).toMatchObject({
      candidateId,
      status: "promoted",
      appliedCatalogItemId: expectedTarget,
      appliedMode: "create",
    });
    // Catch-up of an approval recorded outside any job is attributed to the applying unit.
    expect((await candidateEvents(candidateId)).payloadOf("catalog.merge-candidate.promotion-planned")).toMatchObject({
      plan: { jobId: catchUp.jobId, unitId: candidateId },
    });
    expect(await candidateEvents(candidateId)).toMatchObject({ approved: 1, planned: 1, applied: 1 });
    expect(await legacyBytes()).toEqual(bytesBefore);
    const mixed = reconcileCatalogMergeCandidateApplications([legacy, caughtUp]);
    expect([...mixed.applied.keys()]).toEqual([candidateId]);
    expect(mixed.approvalOnly.size).toBe(0);
    expect((await completionFacts()).manifest.promotions.create).toBe(1);
    const again = await submit();
    await drainWorker(services.sourceObservations);
    expect((await requireJob(services.sourceObservations, again.jobId)).result).toMatchObject({ promoted: 0 });
    expect(await itemCreations()).toBe(1);

    expect((await completionFacts()).manifest.promotions.create).toBe(1);

    const recordedResult = (
      await pool.query<{ result: string }>(
        "SELECT result::text AS result FROM catalog_source_observation_bulk_review_jobs WHERE job_id = $1",
        [catchUp.jobId],
      )
    ).rows[0]!.result;
    await pool.query(
      `UPDATE catalog_source_observation_bulk_review_jobs
       SET result = jsonb_set(result, '{outcomes,0}', (result->'outcomes'->0) - 'appliedCatalogItemId')
       WHERE job_id = $1`,
      [catchUp.jobId],
    );
    await expect(services.sourceObservations.getCatalogMergeCandidateBulkJob(catchUp.jobId, context)).rejects.toThrow(
      CatalogMergeCandidateBulkJobMalformedError,
    );
    await expect(completionFacts()).rejects.toThrow(CatalogMergeCandidateBulkJobMalformedError);
    await expect(
      services.sourceObservations.listCompletedCatalogMergeCandidateBulkJobs({
        context,
        scopeRecordId: applicationScopeId,
      }),
    ).rejects.toThrow(CatalogMergeCandidateBulkJobMalformedError);
    // An unknown or missing outcome status is malformed even when the stored counts agree with it.
    const recorded = JSON.parse(recordedResult) as NonNullable<CatalogMergeCandidateBulkJob["result"]>;
    for (const status of ["unrecognized-synthetic-status", undefined]) {
      const outcome = {
        ...recorded.outcomes[0]!,
        status,
        appliedCatalogItemId: null,
        appliedMode: null,
        approvalVersion: null,
        planFingerprint: null,
      };
      await pool.query("UPDATE catalog_source_observation_bulk_review_jobs SET result = $2::jsonb WHERE job_id = $1", [
        catchUp.jobId,
        JSON.stringify({ ...recorded, promoted: 0, outcomes: [outcome] }),
      ]);
      await expect(services.sourceObservations.getCatalogMergeCandidateBulkJob(catchUp.jobId, context)).rejects.toThrow(
        CatalogMergeCandidateBulkJobMalformedError,
      );
      await expect(
        services.sourceObservations.listCompletedCatalogMergeCandidateBulkJobs({
          context,
          scopeRecordId: applicationScopeId,
        }),
      ).rejects.toThrow(CatalogMergeCandidateBulkJobMalformedError);
    }
    await pool.query("UPDATE catalog_source_observation_bulk_review_jobs SET result = $2::jsonb WHERE job_id = $1", [
      catchUp.jobId,
      recordedResult,
    ]);

    await record("obs_asset", "90", { imageBaseUrl: "https://assets.tcgdex.net/synthetic/obs_asset" });
    const assetCandidate = await candidateFrom(["obs_asset"]);
    const creations = await itemCreations();
    const assetJob = await submit();
    await drainWorker(services.sourceObservations);
    const assetOutcome = (await requireJob(services.sourceObservations, assetJob.jobId)).result!.outcomes.find(
      (outcome) => outcome.candidateId === assetCandidate,
    );
    expect(assetOutcome).toMatchObject({ status: "failed", diagnosticCode: "asset-processing-failed" });
    expect(await itemCreations()).toBe(creations);
    expect((await candidateWriter(pool, store).load(assetCandidate)).status).toBe("ready");
    const assetReport = await completionFacts();
    expect(assetReport.manifest.promotions.create).toBe(1);
    expect(assetReport.manifest.assetProcessing.approvedFailures).toBe(1);
  });

  it("AC6: a pre-application worker cannot claim a version-1 job, and a queued legacy job never reports approval as success", async () => {
    const { candidateId } = await arrange("create", "obs_version_skew", "91");
    const legacyJobs = createPostgresDurableJobStore<
      { scopeRecordId: string; reason: string },
      ReturnType<typeof queuedProgress>,
      unknown,
      unknown
    >(pool, bulkReviewJobTables);
    const legacyWorkUnits = createPostgresDurableJobWorkUnitStore<
      { scopeRecordId: string; reason: string },
      ReturnType<typeof queuedProgress>,
      unknown,
      { candidateId: string },
      unknown
    >(pool, bulkReviewJobTables, { workflowName: "catalog.source-observation-bulk-review" });
    const job = await submit();
    const stored = await pool.query<{ job_kind: string; payload: unknown }>(
      "SELECT job_kind, payload FROM catalog_source_observation_bulk_review_jobs WHERE job_id = $1",
      [job.jobId],
    );
    expect(stored.rows[0]).toMatchObject({
      job_kind: catalogMergeCandidatePromotionApplicationJobKind,
      payload: { promotionApplicationVersion: 1 },
    });
    // The #9219 worker claims only the stored kinds it knows.
    const oldClaim = await legacyWorkUnits.claimNext({
      claimOwnerId: "pre-application-worker",
      claimTtlMs: 60_000,
      workflowMaxActiveClaims: 1,
      jobMaxActiveClaims: 1,
      jobKinds: ["merge-candidate-promote", "merge-candidate-defer"],
      laneName: null,
    });
    expect(oldClaim.claim).toBeNull();
    await drainWorker(services.sourceObservations);
    expect((await requireJob(services.sourceObservations, job.jobId)).result).toMatchObject({ promoted: 1 });

    // A legacy job left queued across the cutover fails visibly instead.
    await record("obs_straggler", "92");
    const straggler = await candidateFrom(["obs_straggler"]);
    await legacyJobs.enqueue({
      jobId: "job_legacy_queued",
      jobKind: "merge-candidate-promote",
      payload: { scopeRecordId: applicationScopeId, reason: "Legacy." },
      progress: queuedProgress(),
      eventContext: context,
    });
    await legacyWorkUnits.enqueue({
      jobId: "job_legacy_queued",
      units: [{ unitId: straggler, unitKind: "merge-candidate-promote", payload: { candidateId: straggler } }],
    });
    // A pre-cutover job holds no provider-send binding, so drain it without the send gate.
    await drainWorker(runtimeWith({}));
    const legacy = await requireJob(services.sourceObservations, "job_legacy_queued");
    expect(legacy).toMatchObject({ promotionApplicationVersion: null, result: { promoted: 0, failed: 1 } });
    expect(legacy.result?.outcomes[0]?.reason).toMatch(/^promotion-application-legacy-job/);
    expect(await candidateEvents(straggler)).toMatchObject({ approved: 0, planned: 0 });
    expect(await candidateEvents(candidateId)).toMatchObject({ applied: 1 });
  });

  describe("registered Magic provider roles", () => {
    const scryfallCardPrint = registeredMagicProfile("scryfall-card-print");
    const scryfallPin = [
      {
        providerKey: "scryfall",
        profileKey: scryfallCardPrint.profileKey,
        profileVersion: scryfallCardPrint.profileVersion,
      },
    ];

    // Observations come from the registered MTGJSON and Scryfall mappers; the
    // real matcher builds each candidate in the application scope.
    async function magicCandidateFrom(observations: readonly CatalogProviderSourceObservationInput[]) {
      const rows = [];
      for (const observation of observations) {
        await services.sourceObservations.commandHandler({
          streamId: `catalog.source-observation-${observation.observationId}`,
          command: { type: "RecordSourceObservation", ...observation },
          context,
        });
        await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
        rows.push((await getSourceObservationDetail(pool, observation.observationId))!);
      }
      const candidate = magicCandidate(rows, applicationScopeId);
      await candidateWriter(pool, store).create(candidate.candidateId, candidate.snapshot);
      return candidate.candidateId;
    }

    const mixed = () => magicCandidateFrom([magicObservation("mtgjson-card"), magicObservation("scryfall-card-print")]);
    const referenceOnly = (collectorNumber: string) =>
      magicCandidateFrom([magicObservation("mtgjson-card", { collectorNumber })]);

    async function streamEvents(prefix: string): Promise<number> {
      const result = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM event_store_events WHERE stream_id LIKE $1",
        [`${prefix}%`],
      );
      return Number(result.rows[0]!.count);
    }

    async function plannedProfiles(candidateId: string) {
      const planned = (await candidateEvents(candidateId)).payloadOf("catalog.merge-candidate.promotion-planned") as
        | { plan: { profiles: unknown } }
        | undefined;
      return planned?.plan.profiles;
    }

    async function completedJobs(): Promise<readonly CatalogMergeCandidateBulkJob[]> {
      const jobs: CatalogMergeCandidateBulkJob[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const listed = await services.sourceObservations.listCompletedCatalogMergeCandidateBulkJobs({
          context,
          scopeRecordId: applicationScopeId,
          kind: "merge-candidate-promote",
          cursor,
        });
        jobs.push(...listed.items);
        cursor = listed.cursor ?? undefined;
        if (!cursor) return jobs;
      }
      throw new Error("Completed promotion jobs did not end within 20 pages.");
    }

    it.each(["b", "e"] as const)(
      "AC4: a mixed MTGJSON/Scryfall candidate interrupted at %s recovers its bound plan into one Scryfall-authored Item; a second submit is zero",
      async (point) => {
        const candidateId = await mixed();
        const target = catalogMergeCandidateTargetId(candidateId);
        const job = await submit();

        const processResult = await processOne(runtimeWith({ crash: point }));
        expect(processResult).toBe(0);
        expect(await candidateEvents(candidateId)).toMatchObject({
          approved: 1,
          planned: 1,
          applied: point === "e" ? 1 : 0,
        });

        await resumeWorker(pool, services.sourceObservations);
        const completed = await requireJob(services.sourceObservations, job.jobId);
        const outcome = completed.result?.outcomes[0];
        expect(completed.result).toMatchObject({ requested: 1, promoted: 1, skippedNotEligible: 0, failed: 0 });
        expect(completed.result?.outcomes[0]).toMatchObject({
          candidateId,
          status: "promoted",
          appliedCatalogItemId: target,
          appliedMode: "create",
        });
        expect(await candidateEvents(candidateId)).toMatchObject({ approved: 1, planned: 1, applied: 1 });
        expect(await plannedProfiles(candidateId)).toEqual(scryfallPin);
        expect(await itemCreations()).toBe(1);

        const later = await submit();
        await drainWorker(services.sourceObservations);
        expect((await requireJob(services.sourceObservations, later.jobId)).result).toMatchObject({
          requested: 1,
          promoted: 0,
          skippedNotEligible: 1,
          failed: 0,
        });
        expect(await itemCreations()).toBe(1);
        expect((await candidateEvents(candidateId)).applied).toBe(1);
      },
    );

    it("AC4: reference-only MTGJSON candidates skip with zero approval, plan, Item or Reference Record writes, however often submitted", async () => {
      const candidateIds = [await referenceOnly(furySliver), await referenceOnly("158")];
      const writes = async () => ({
        items: await streamEvents("catalog.item-"),
        referenceRecords: await streamEvents("catalog.reference-record-"),
      });
      const before = await writes();

      for (let submission = 0; submission < 2; submission += 1) {
        const job = await submit();
        await drainWorker(services.sourceObservations);
        const completed = await requireJob(services.sourceObservations, job.jobId);
        expect(completed.result).toMatchObject({ requested: 2, promoted: 0, skippedNotEligible: 2, failed: 0 });
        for (const outcome of completed.result!.outcomes) {
          expect(outcome).toMatchObject({
            status: "skipped-not-eligible",
            disposition: "reference-only",
            appliedCatalogItemId: null,
          });
          expect(outcome).not.toHaveProperty("diagnosticCode");
        }
      }

      for (const candidateId of candidateIds) {
        expect(await candidateEvents(candidateId)).toMatchObject({ length: 1, approved: 0, planned: 0, applied: 0 });
      }
      expect(await writes()).toEqual(before);
      expect(await itemCreations()).toBe(0);
    });

    it("AC5: a job over mixed and reference-only candidates never settles from a prefix and reads back one terminal per unit from complete pages", async () => {
      const mixedId = await mixed();
      const referenceIds = [];
      for (const collectorNumber of ["158", "159", "160"]) referenceIds.push(await referenceOnly(collectorNumber));
      const independent = await pool.query<{ candidate_id: string }>(
        "SELECT candidate_id FROM catalog_merge_candidates WHERE scope_record_id = $1 ORDER BY candidate_id",
        [applicationScopeId],
      );
      const expected = independent.rows.map((row) => row.candidate_id);
      expect(new Set(expected)).toEqual(new Set([mixedId, ...referenceIds]));

      const job = await submit();
      await expect(processOne(services.sourceObservations)).resolves.toBe(1);
      const prefix = await requireJob(services.sourceObservations, job.jobId);
      expect(prefix).toMatchObject({ status: "running", completedAt: null });
      expect(prefix.progress).toMatchObject({ completed: 1, total: expected.length });
      expect((await completedJobs()).map((completed) => completed.jobId)).not.toContain(job.jobId);

      await drainWorker(services.sourceObservations);
      const completed = await requireJob(services.sourceObservations, job.jobId);
      expect(completed.status).toBe("completed");
      expect(completed.result).toMatchObject({
        requested: expected.length,
        promoted: 1,
        skippedNotEligible: referenceIds.length,
        failed: 0,
      });
      const outcomes = new Map(completed.result!.outcomes.map((outcome) => [outcome.candidateId, outcome]));
      expect(completed.result!.outcomes).toHaveLength(expected.length);
      expect([...outcomes.keys()].sort()).toEqual([...expected].sort());
      expect(outcomes.get(mixedId)).toMatchObject({
        status: "promoted",
        appliedCatalogItemId: catalogMergeCandidateTargetId(mixedId),
        appliedMode: "create",
      });
      for (const candidateId of referenceIds) {
        expect(outcomes.get(candidateId)).toMatchObject({
          status: "skipped-not-eligible",
          disposition: "reference-only",
        });
      }

      const units = await pool.query<{ unit_id: string; state: string }>(
        `SELECT unit_id, state
         FROM catalog_source_observation_bulk_review_work_units
         WHERE job_id = $1
         ORDER BY unit_id`,
        [job.jobId],
      );
      expect(units.rows).toEqual(
        expected.map((candidateId) => ({
          unit_id: candidateId,
          state: candidateId === mixedId ? "completed" : "skipped",
        })),
      );

      const readBack = (await completedJobs()).filter((listed) => listed.jobId === job.jobId);
      expect(readBack).toHaveLength(1);
      expect(readBack[0]!.result).toEqual(completed.result);
      expect(await plannedProfiles(mixedId)).toEqual(scryfallPin);
      expect(await itemCreations()).toBe(1);
    });
  });
});

function queuedProgress() {
  return { phase: "queued" as const, completed: 0, total: 1, currentName: null, status: null };
}
