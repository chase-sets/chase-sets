import { afterEach, describe, expect, it, vi } from "vitest";
import {
  candidateJobRowToCatalogMergeCandidateBulkJob,
  catalogMergeCandidatePromotionApplicationJobKind,
  CatalogMergeCandidateBulkJobMalformedError,
  createSourceObservationMergeCandidateBulkJobRuntime,
  reconcileCatalogMergeCandidateApplications,
  summarizeCatalogMergeCandidateBulkOutcomes,
  toCatalogMergeCandidateBulkJob,
  toCatalogMergeCandidateBulkJobEventSnapshot,
  withProjectedCatalogMergeCandidateApplications,
  type SourceObservationMergeCandidateBulkJobRuntimeDeps,
} from "./source-observation-merge-candidate-bulk-job-runtime";
import type { CatalogMergeCandidateAppliedMode } from "../domain/catalog-merge-candidate";
import { CatalogMergeCandidateApplicationError } from "./promotion/catalog-merge-candidate-application";
import { CatalogPromotionReferenceTargetUnresolvedError } from "./promotion/provider-reference-hierarchy-provisioner";
import { BoundedHttpObjectError } from "./providers/bounded-http-object";
import { context } from "./seeding/runtime-test-harness";
import { CatalogAssetStorageError } from "./source-observation-promotion-execution";
import {
  OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE,
  type CatalogMergeCandidateBulkJobStore,
  type CatalogMergeCandidateBulkUnitResult,
} from "./source-observation-runtime-contracts";

afterEach(() => vi.useRealTimers());

describe("candidate bulk job missing-unit reconciliation", () => {
  it.each([0, 1])(
    "keeps %i retained outcomes queued before grace and fails closed at five minutes",
    async (retained) => {
      vi.useFakeTimers();
      const createdAt = "2026-10-09T00:00:00.000Z";
      vi.setSystemTime(new Date(createdAt).getTime() + 299_999);
      let job: NonNullable<Awaited<ReturnType<CatalogMergeCandidateBulkJobStore["get"]>>> = {
        jobId: "job_synthetic_missing_units",
        claimOwnerId: null,
        claimedUntil: null,
        attemptCount: 0,
        nextEligibleAt: createdAt,
        jobKind: "merge-candidate-promote",
        status: "queued",
        payload: { scopeRecordId: "scope_synthetic", reason: "Synthetic missing-unit test." },
        progress: { phase: "queued", completed: 0, total: 2, currentName: null, status: null },
        result: null,
        errorMessage: null,
        eventContext: null,
        createdAt,
        updatedAt: createdAt,
        startedAt: null,
        completedAt: null,
      };
      const cancel = vi.fn<CatalogMergeCandidateBulkJobStore["cancel"]>(async (input) => {
        job = { ...job, status: "failed", progress: input.progress, errorMessage: input.errorMessage ?? null };
        return job;
      });
      const reconcileTerminalParent = vi.fn();
      const runtime = createSourceObservationMergeCandidateBulkJobRuntime({
        deps: {
          db: {
            query: vi.fn().mockResolvedValue({
              rows: Array.from({ length: retained }, () => ({
                state: "completed",
                result: { candidateId: "cand_synthetic", status: "promoted", catalogItemId: null, reason: null },
              })),
            }),
          },
        },
        jobStore: { listActive: async () => (job.status === "queued" ? [job] : []), get: async () => job, cancel },
        workUnitStore: {
          claimNext: async () => ({ claim: null }),
          summarize: async () => ({ queued: 0, running: 0, expiredClaims: 0 }),
          reconcileTerminalParent,
        },
        mergeCandidates: {},
      } as unknown as SourceObservationMergeCandidateBulkJobRuntimeDeps).services;
      const run = () =>
        runtime.processNextCatalogMergeCandidateBulkJob({ claimOwnerId: "synthetic_worker", claimTtlMs: 60_000 });
      expect(await run()).toBe(0);
      expect(job.status).toBe("queued");
      expect(cancel).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(await run()).toBe(1);
      expect(await runtime.getCatalogMergeCandidateBulkJob(job.jobId)).toMatchObject({
        status: "failed",
        progress: { phase: "failed", completed: retained, total: 2 },
        errorMessage: "Catalog Merge Candidate bulk job is missing enumerated work units.",
      });
      expect(reconcileTerminalParent).not.toHaveBeenCalled();
      expect(await run()).toBe(0);
      expect(cancel).toHaveBeenCalledTimes(1);
    },
  );
});

describe("candidate bulk job operator cancel", () => {
  type StoredJob = NonNullable<Awaited<ReturnType<CatalogMergeCandidateBulkJobStore["get"]>>>;
  const at = "2026-12-24T00:00:00.000Z";

  // The stored job row and its units, changed only by the statements the runtime sends.
  function harness(input: Readonly<{ status?: StoredJob["status"]; finished?: number; endsFirst?: boolean }> = {}) {
    let finished = input.finished ?? 1;
    let job: StoredJob = {
      jobId: "job_synthetic",
      claimOwnerId: null,
      claimedUntil: null,
      attemptCount: 0,
      nextEligibleAt: at,
      jobKind: "merge-candidate-defer",
      status: input.status ?? "running",
      payload: { scopeRecordId: "scope_synthetic", reason: "Synthetic." },
      progress: { phase: "processing", completed: finished, total: 3, currentName: null, status: null },
      result: null,
      errorMessage: null,
      eventContext: context,
      createdAt: at,
      updatedAt: at,
      startedAt: at,
      completedAt: null,
    };
    const cancel = vi.fn<CatalogMergeCandidateBulkJobStore["cancel"]>(async (request) => {
      if (input.endsFirst) job = { ...job, status: "completed" };
      if (job.status !== "queued" && job.status !== "running") return null;
      job = { ...job, status: "failed", progress: request.progress, errorMessage: request.errorMessage ?? null };
      return job;
    });
    const query = vi.fn(async (sql: string, values: readonly unknown[]) => {
      if (sql.includes("SELECT state, result")) {
        return {
          rows: Array.from({ length: 3 }, (_, index) => ({
            state: index < finished ? "completed" : index === finished ? "running" : "queued",
            result:
              index < finished
                ? { candidateId: `cand_${index}`, status: "deferred", catalogItemId: null, reason: null }
                : null,
          })),
        };
      }
      expect(sql).toContain("(progress->>'completed')::integer < $5::integer");
      expect(sql).toContain("coalesce(jsonb_array_length(result->'outcomes'), 0) < $5::integer");
      const known = Math.min(job.progress.completed, job.result?.outcomes.length ?? 0);
      if (job.status === "failed" && job.errorMessage === values[3] && known < Number(values[4])) {
        job = { ...job, progress: JSON.parse(String(values[1])), result: JSON.parse(String(values[2])) };
      }
      return { rows: [] };
    });
    const recordTerminal = vi.fn(async () => {
      finished += 1;
      return job.status === "running" ? ("recorded" as const) : ("parent-already-terminal" as const);
    });
    const services = createSourceObservationMergeCandidateBulkJobRuntime({
      deps: { db: { query }, eventStore: { readStream: vi.fn().mockRejectedValue(new Error("Synthetic.")) } },
      jobStore: { get: async () => job, cancel },
      workUnitStore: {
        claimNext: async () => ({
          claim: {
            job: { ...job, status: "running", errorMessage: null },
            unit: { unitId: "cand_1", payload: { candidateId: "cand_1" } },
            claimOwnerId: "worker",
            claimToken: "token",
          },
        }),
        recordTerminal,
      },
      mergeCandidates: {},
    } as unknown as SourceObservationMergeCandidateBulkJobRuntimeDeps).services;
    return { services, cancel, setFinished: (count: number) => (finished = count) };
  }

  it("stops a running job with how many were done and left, and repeats without another cancel", async () => {
    const h = harness();
    const cancelled = await h.services.cancelCatalogMergeCandidateBulkJob({ jobId: "job_synthetic", context });
    expect(cancelled).toMatchObject({
      status: "cancelled",
      cancellation: { done: 1, left: 2 },
      progress: { phase: "cancelled", completed: 1, total: 3 },
      result: { requested: 3, deferred: 1, outcomes: [{ candidateId: "cand_0" }] },
      errorMessage: null,
    });
    expect(await h.services.cancelCatalogMergeCandidateBulkJob({ jobId: "job_synthetic", context })).toEqual(cancelled);
    expect(h.cancel).toHaveBeenCalledTimes(1);
  });

  it("counts candidates that finished after the job was read", async () => {
    const h = harness();
    h.setFinished(2);
    expect(await h.services.cancelCatalogMergeCandidateBulkJob({ jobId: "job_synthetic", context })).toMatchObject({
      cancellation: { done: 2, left: 1 },
      result: { requested: 3, deferred: 2 },
    });
  });

  it("counts the candidate in progress as done when it finishes after the cancel", async () => {
    const h = harness();
    await h.services.cancelCatalogMergeCandidateBulkJob({ jobId: "job_synthetic", context });
    expect(
      await h.services.processNextCatalogMergeCandidateBulkJob({ claimOwnerId: "worker", claimTtlMs: 60_000 }),
    ).toBe(1);
    expect(await h.services.getCatalogMergeCandidateBulkJob("job_synthetic", context)).toMatchObject({
      status: "cancelled",
      cancellation: { done: 2, left: 1 },
    });
  });

  it("leaves a job that completes first completed", async () => {
    const h = harness({ endsFirst: true });
    const job = await h.services.cancelCatalogMergeCandidateBulkJob({ jobId: "job_synthetic", context });
    expect(job?.status).toBe("completed");
    expect(job).not.toHaveProperty("cancellation");
  });

  it.each(["completed", "failed"] as const)("does not cancel a %s job", async (status) => {
    const h = harness({ status });
    expect(await h.services.cancelCatalogMergeCandidateBulkJob({ jobId: "job_synthetic", context })).toMatchObject({
      status,
    });
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("does not find another operator's job", async () => {
    const h = harness();
    const other = { ...context, audit: { ...context.audit, performedByUserId: "usr_other" as never } };
    expect(await h.services.cancelCatalogMergeCandidateBulkJob({ jobId: "job_synthetic", context: other })).toBeNull();
    expect(h.cancel).not.toHaveBeenCalled();
  });
});

describe("candidate bulk job filtered readback", () => {
  it.each(["active", "failed"] as const)(
    "bounds %s jobs after kind, scope and operator SQL predicates",
    async (status) => {
      const query = vi.fn().mockResolvedValue({ rows: [] });
      const runtime = createSourceObservationMergeCandidateBulkJobRuntime({
        deps: { db: { query } },
      } as unknown as SourceObservationMergeCandidateBulkJobRuntimeDeps).services;
      const context = {
        tenantId: "tnt_synthetic",
        audit: { forAccountId: "acc_synthetic", performedByUserId: "usr_synthetic" },
      } as never;
      if (status === "active") {
        await runtime.listActiveCatalogMergeCandidateBulkJobs({
          context,
          scopeRecordId: " scope_synthetic ",
          kind: "merge-candidate-promote",
        });
      } else {
        await runtime.listFailedCatalogMergeCandidateBulkJobs({ context, scopeRecordId: " scope_synthetic " });
      }
      const [sql, params] = query.mock.calls[0] as [string, unknown[]];
      for (const predicate of [
        "job_kind = ANY",
        "status = ANY",
        "payload->>'scopeRecordId'",
        "event_context->>'tenantId'",
        "event_context->'audit'->>'forAccountId'",
        "event_context->'audit'->>'performedByUserId'",
      ]) {
        expect(sql.indexOf(predicate)).toBeGreaterThan(-1);
        expect(sql.indexOf(predicate)).toBeLessThan(sql.indexOf("ORDER BY"));
      }
      expect(sql).toContain("LIMIT $7");
      expect(params).toEqual([
        status === "active"
          ? ["merge-candidate-promote", "merge-candidate-promote-application-v1"]
          : ["merge-candidate-promote-application-v1", "merge-candidate-promote", "merge-candidate-defer"],
        status === "active" ? ["queued", "running"] : ["failed"],
        "scope_synthetic",
        "tnt_synthetic",
        "acc_synthetic",
        "usr_synthetic",
        50,
      ]);
    },
  );
});

describe("candidate promotion application versioning", () => {
  const createdAt = "2026-10-11T00:00:00.000Z";
  function record(
    jobKind: string,
    payload: Record<string, unknown>,
    outcomes: readonly CatalogMergeCandidateBulkUnitResult[],
  ): Parameters<typeof toCatalogMergeCandidateBulkJob>[0] {
    return {
      jobId: `job_${jobKind}`,
      claimOwnerId: null,
      claimedUntil: null,
      attemptCount: 1,
      nextEligibleAt: createdAt,
      jobKind,
      status: "completed",
      payload: { scopeRecordId: "scope_synthetic", reason: "Synthetic.", ...payload },
      progress: {
        phase: "completed",
        completed: outcomes.length,
        total: outcomes.length,
        currentName: null,
        status: null,
      },
      result: summarizeCatalogMergeCandidateBulkOutcomes(outcomes.length, outcomes),
      errorMessage: null,
      eventContext: null,
      createdAt,
      updatedAt: createdAt,
      startedAt: createdAt,
      completedAt: createdAt,
    } as Parameters<typeof toCatalogMergeCandidateBulkJob>[0];
  }
  const promoted = (
    candidateId: string,
    appliedCatalogItemId: string,
    appliedMode: CatalogMergeCandidateAppliedMode = "create",
  ) => ({
    candidateId,
    status: "promoted" as const,
    catalogItemId: null,
    reason: null,
    appliedCatalogItemId,
    appliedMode,
    approvalVersion: 2,
    planFingerprint: `sha256:${"b".repeat(64)}`,
  });
  const legacyPromoted = (candidateId: string) => ({
    candidateId,
    status: "promoted" as const,
    catalogItemId: null,
    reason: null,
  });
  const unapplied = (candidateId: string, status: string | undefined) =>
    ({
      candidateId,
      status,
      catalogItemId: null,
      reason: "Synthetic.",
      appliedCatalogItemId: null,
      appliedMode: null,
      approvalVersion: null,
      planFingerprint: null,
    }) as unknown as CatalogMergeCandidateBulkUnitResult;
  const displayIdentity = {
    missingTokens: ["ink-color", "rarity"],
    templateKey: null,
    templateReason: "missing-required-fields",
  } as const;

  it("serializes the version discriminator and keeps retained legacy bytes unchanged", () => {
    const legacy = record("merge-candidate-promote", {}, [legacyPromoted("cand_legacy")]);
    expect(toCatalogMergeCandidateBulkJob(legacy)).toMatchObject({
      kind: "merge-candidate-promote",
      promotionApplicationVersion: null,
      result: legacy.result,
    });
    const applied = record(catalogMergeCandidatePromotionApplicationJobKind, { promotionApplicationVersion: 1 }, [
      promoted("cand_new", "cat_candidate_new"),
    ]);
    expect(toCatalogMergeCandidateBulkJob(applied)).toMatchObject({
      kind: "merge-candidate-promote",
      promotionApplicationVersion: 1,
      result: { promoted: 1, outcomes: [promoted("cand_new", "cat_candidate_new")] },
    });
    expect(toCatalogMergeCandidateBulkJob(record("merge-candidate-defer", {}, []))).toMatchObject({
      kind: "merge-candidate-defer",
      promotionApplicationVersion: null,
    });
  });

  it.each([
    ["a promoted result without applied facts", [legacyPromoted("cand_malformed")]],
    ["a promoted result with an unknown mode", [{ ...promoted("cand_bad_mode", "cat_x"), appliedMode: "publish" }]],
    [
      "a promoted result with an unknown diagnostic code",
      [{ ...promoted("cand_bad_diagnostic", "cat_x"), diagnosticCode: "unrecognized-synthetic-diagnostic" }],
    ],
    [
      "a promoted result carrying a failure-only diagnostic",
      [
        {
          ...promoted("cand_failed_diagnostic", "cat_x"),
          failureDiagnosticCode: "promotion-reference-target-unresolved",
        },
      ],
    ],
    [
      "a failed result carrying both diagnostic fields",
      [
        {
          ...unapplied("cand_two_codes", "failed"),
          diagnosticCode: "asset-processing-failed",
          failureDiagnosticCode: "promotion-reference-target-unresolved",
        },
      ],
    ],
    [
      "a failed result carrying display evidence for an unrelated code",
      [
        {
          ...unapplied("cand_wrong_evidence", "failed"),
          failureDiagnosticCode: "promotion-reference-target-unresolved",
          displayIdentity,
        },
      ],
    ],
    [
      "a failed result carrying an applied id",
      [{ ...promoted("cand_failed", "cat_x"), status: "failed" as const, appliedMode: null }],
    ],
    ["an unknown outcome status", [unapplied("cand_unknown", "unrecognized-synthetic-status")]],
    ["a missing outcome status", [unapplied("cand_missing", undefined)]],
    ["a deferred outcome", [unapplied("cand_deferred", "deferred")]],
    [
      "an unknown disposition",
      [{ ...unapplied("cand_disposition", "skipped-not-eligible"), disposition: "item-producing" }],
    ],
    [
      "a reference-only disposition on a promoted result",
      [{ ...promoted("cand_promoted_reference", "cat_x"), disposition: "reference-only" }],
    ],
    [
      "a reference-only disposition on a failed result",
      [{ ...unapplied("cand_failed_reference", "failed"), disposition: "reference-only" }],
    ],
    [
      "a reference-only disposition carrying a diagnostic code",
      [
        {
          ...unapplied("cand_diagnosed_reference", "skipped-not-eligible"),
          disposition: "reference-only",
          diagnosticCode: "asset-processing-failed",
        },
      ],
    ],
    [
      "a reference-only disposition carrying application facts",
      [
        {
          ...unapplied("cand_applied_reference", "skipped-not-eligible"),
          disposition: "reference-only",
          appliedMode: "create",
        },
      ],
    ],
  ])("fails closed on version-1 jobs with %s", (_name, outcomes) => {
    expect(() =>
      toCatalogMergeCandidateBulkJob(
        record(
          catalogMergeCandidatePromotionApplicationJobKind,
          { promotionApplicationVersion: 1 },
          outcomes as CatalogMergeCandidateBulkUnitResult[],
        ),
      ),
    ).toThrow(CatalogMergeCandidateBulkJobMalformedError);
  });

  it("keeps valid version-1 failed and skipped outcomes readable with null application facts", () => {
    const outcomes = [
      {
        ...unapplied("cand_failed", "failed"),
        failureDiagnosticCode: "promotion-plan-blocked:display-identity-unresolvable" as const,
      },
      unapplied("cand_skipped", "skipped-not-eligible"),
    ];
    expect(
      toCatalogMergeCandidateBulkJob(
        record(catalogMergeCandidatePromotionApplicationJobKind, { promotionApplicationVersion: 1 }, outcomes),
      ).result,
    ).toEqual({ requested: 2, promoted: 0, deferred: 0, skippedNotEligible: 1, failed: 1, outcomes });
  });

  it.each([
    {
      failure: new CatalogPromotionReferenceTargetUnresolvedError("Synthetic profile did not resolve its set."),
      diagnosticCode: "promotion-reference-target-unresolved",
    },
    {
      failure: new CatalogMergeCandidateApplicationError(
        "promotion-plan-blocked:member-revision-missing",
        "Synthetic member.",
      ),
      diagnosticCode: "promotion-plan-blocked:member-revision-missing",
    },
    {
      failure: new CatalogMergeCandidateApplicationError(
        "promotion-plan-blocked:display-identity-unresolvable",
        "Targeted template is missing required fields.",
        displayIdentity,
      ),
      diagnosticCode: "promotion-plan-blocked:display-identity-unresolvable",
      evidence: displayIdentity,
    },
    { failure: new Error("Synthetic unexpected error."), diagnosticCode: "unexpected-promotion-error" },
  ])(
    "stores $diagnosticCode and round-trips it through the job reader",
    async ({ failure, diagnosticCode, evidence }) => {
      const candidateId = "cand_synthetic";
      const jobKind = catalogMergeCandidatePromotionApplicationJobKind;
      const payload = { promotionApplicationVersion: 1 };
      const job = { ...record(jobKind, payload, []), eventContext: context, status: "running" };
      const recordTerminal = vi
        .fn<SourceObservationMergeCandidateBulkJobRuntimeDeps["workUnitStore"]["recordTerminal"]>()
        .mockResolvedValue("recorded");
      const runtime = createSourceObservationMergeCandidateBulkJobRuntime({
        deps: { eventStore: { readStream: vi.fn().mockRejectedValue(failure) } },
        workUnitStore: {
          claimNext: async () => ({
            claim: {
              job,
              unit: { unitId: candidateId, payload: { candidateId } },
              claimOwnerId: "worker",
              claimToken: "token",
            },
          }),
          recordTerminal,
        },
        mergeCandidates: {},
      } as unknown as SourceObservationMergeCandidateBulkJobRuntimeDeps).services;

      expect(
        await runtime.processNextCatalogMergeCandidateBulkJob({ claimOwnerId: "worker", claimTtlMs: 60_000 }),
      ).toBe(1);
      const terminal = recordTerminal.mock.calls[0]?.[0];
      expect(terminal).toMatchObject({
        state: "failed",
        unitResult: {
          candidateId,
          status: "failed",
          appliedCatalogItemId: null,
          failureDiagnosticCode: diagnosticCode,
          reason: failure.message,
        },
      });
      expect(terminal?.unitResult?.diagnosticCode).toBeUndefined();
      expect(terminal?.unitResult?.displayIdentity).toEqual(evidence);
      const retained = toCatalogMergeCandidateBulkJob(record(jobKind, payload, [terminal!.unitResult!])).result;
      expect(retained).toMatchObject({
        failed: 1,
        outcomes: [{ failureDiagnosticCode: diagnosticCode, reason: failure.message }],
      });
      expect(retained?.outcomes[0]?.displayIdentity).toEqual(evidence);
    },
  );

  it.each([
    { name: "a passing append conflict", code: "concurrency_conflict", attemptCount: 1, retried: true },
    { name: "a passing database lock timeout", code: "55P03", attemptCount: 4, retried: true },
    { name: "an append conflict on its last attempt", code: "concurrency_conflict", attemptCount: 5, retried: false },
    { name: "an error that will not pass", code: "infrastructure_failure", attemptCount: 1, retried: false },
  ])("returns the unit to the queue only while a conflict can still pass: $name", async (input) => {
    const candidateId = "cand_synthetic";
    const jobKind = catalogMergeCandidatePromotionApplicationJobKind;
    const job = {
      ...record(jobKind, { promotionApplicationVersion: 1 }, []),
      eventContext: context,
      status: "running",
    };
    const releaseClaim = vi.fn(async () => true);
    const recordTerminal = vi.fn(async () => "recorded" as const);
    const recordBulkReviewWorkUnit = vi.fn();
    const failure = Object.assign(new Error("Synthetic conflict."), { code: input.code });
    const runtime = createSourceObservationMergeCandidateBulkJobRuntime({
      deps: {
        eventStore: { readStream: vi.fn().mockRejectedValue(failure) },
        sourceObservationTelemetry: { recordBulkReviewWorkUnit },
      },
      workUnitStore: {
        claimNext: async () => ({
          claim: {
            job,
            unit: { unitId: candidateId, attemptCount: input.attemptCount, payload: { candidateId } },
            claimOwnerId: "worker",
            claimToken: "token",
          },
        }),
        releaseClaim,
        recordTerminal,
      },
      mergeCandidates: {},
    } as unknown as SourceObservationMergeCandidateBulkJobRuntimeDeps).services;

    const processed = await runtime.processNextCatalogMergeCandidateBulkJob({
      claimOwnerId: "worker",
      claimTtlMs: 60_000,
    });

    if (input.retried) {
      expect(processed).toBe(0);
      expect(releaseClaim).toHaveBeenCalledExactlyOnceWith({
        jobId: job.jobId,
        unitId: candidateId,
        claimOwnerId: "worker",
        claimToken: "token",
      });
      expect(recordTerminal).not.toHaveBeenCalled();
    } else {
      expect(processed).toBe(1);
      expect(releaseClaim).not.toHaveBeenCalled();
      expect(recordTerminal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          state: "failed",
          errorMessage: "Synthetic conflict.",
          unitResult: expect.objectContaining({ failureDiagnosticCode: "unexpected-promotion-error" }),
        }),
      );
    }
    expect(recordBulkReviewWorkUnit).toHaveBeenCalledExactlyOnceWith({
      jobKind: "merge-candidate-promote",
      result: input.retried ? "released" : "failed",
    });
  });
  it("keeps reference-only skipped outcomes readable and counted as skipped, beside results that omit disposition", () => {
    const outcomes = [
      unapplied("cand_omitted", "skipped-not-eligible"),
      { ...unapplied("cand_reference_only", "skipped-not-eligible"), disposition: "reference-only" as const },
    ];
    expect(
      toCatalogMergeCandidateBulkJob(
        record(catalogMergeCandidatePromotionApplicationJobKind, { promotionApplicationVersion: 1 }, outcomes),
      ).result,
    ).toEqual({ requested: 2, promoted: 0, deferred: 0, skippedNotEligible: 2, failed: 0, outcomes });
  });

  it.each([
    { name: "could not answer", code: "transport-failed", attemptCount: 1, retried: true },
    { name: "could not answer on the last attempt", code: "transport-failed", attemptCount: 5, retried: false },
    { name: "answered something else", code: "response-invalid", attemptCount: 1, retried: false },
  ] as const)("tries a card again only while its picture's host $name", async ({ code, attemptCount, retried }) => {
    const candidateId = "cand_synthetic";
    const job = {
      ...record(catalogMergeCandidatePromotionApplicationJobKind, { promotionApplicationVersion: 1 }, []),
      eventContext: context,
      status: "running",
    };
    const releaseClaim = vi.fn(async () => true);
    const recordTerminal = vi.fn(async () => "recorded" as const);
    const failure = new CatalogMergeCandidateApplicationError("asset-processing-failed", "Synthetic.", undefined, {
      cause: new CatalogAssetStorageError("Synthetic.", {
        cause: new Error("Synthetic.", { cause: new BoundedHttpObjectError(code) }),
      }),
    });
    const claim = {
      job,
      unit: { unitId: candidateId, attemptCount, payload: { candidateId } },
      claimOwnerId: "worker",
      claimToken: "token",
    };
    const runtime = createSourceObservationMergeCandidateBulkJobRuntime({
      deps: { eventStore: { readStream: vi.fn().mockRejectedValue(failure) } },
      workUnitStore: { claimNext: async () => ({ claim }), releaseClaim, recordTerminal },
      mergeCandidates: {},
    } as unknown as SourceObservationMergeCandidateBulkJobRuntimeDeps).services;

    await runtime.processNextCatalogMergeCandidateBulkJob({ claimOwnerId: "worker", claimTtlMs: 60_000 });

    expect(releaseClaim).toHaveBeenCalledTimes(retried ? 1 : 0);
    expect(recordTerminal).toHaveBeenCalledTimes(retried ? 0 : 1);
    if (!retried) {
      const unitResult = expect.objectContaining({ status: "failed", diagnosticCode: "asset-processing-failed" });
      expect(recordTerminal).toHaveBeenCalledWith(expect.objectContaining({ state: "failed", unitResult }));
    }
  });

  it("counts a completed application with a picture diagnostic as promoted, not failed", () => {
    const outcomes = [
      {
        ...promoted("cand_picture_failed", "cat_applied"),
        diagnosticCode: "asset-processing-failed" as const,
      },
    ];
    expect(
      toCatalogMergeCandidateBulkJob(
        record(catalogMergeCandidatePromotionApplicationJobKind, { promotionApplicationVersion: 1 }, outcomes),
      ).result,
    ).toEqual({ requested: 1, promoted: 1, deferred: 0, skippedNotEligible: 0, failed: 0, outcomes });
  });

  it("refuses a stored version-1 job with an unknown outcome status on get and completed-list readback", async () => {
    const stored = record(catalogMergeCandidatePromotionApplicationJobKind, { promotionApplicationVersion: 1 }, [
      unapplied("cand_unknown", "unrecognized-synthetic-status"),
    ]);
    const row = {
      job_id: stored.jobId,
      job_kind: stored.jobKind,
      status: stored.status,
      payload: JSON.stringify(stored.payload),
      progress: JSON.stringify(stored.progress),
      result: JSON.stringify(stored.result),
      error_message: null,
      created_at: createdAt,
      started_at: createdAt,
      completed_at: createdAt,
      updated_at: createdAt,
      completed_at_key: "2026-10-11T00:00:00.000000Z",
    };
    const runtime = createSourceObservationMergeCandidateBulkJobRuntime({
      deps: { db: { query: vi.fn().mockResolvedValue({ rows: [row] }) } },
      jobStore: { get: async () => stored },
    } as unknown as SourceObservationMergeCandidateBulkJobRuntimeDeps).services;
    const context = {
      tenantId: "tnt_synthetic",
      audit: { forAccountId: "acc_synthetic", performedByUserId: "usr_synthetic" },
    } as never;

    await expect(runtime.getCatalogMergeCandidateBulkJob(stored.jobId)).rejects.toThrow(
      CatalogMergeCandidateBulkJobMalformedError,
    );
    await expect(runtime.listCompletedCatalogMergeCandidateBulkJobs({ context })).rejects.toThrow(
      CatalogMergeCandidateBulkJobMalformedError,
    );
  });

  it("reads an operator's cancel the same from the job, its event and the list, and keeps other failures failed", () => {
    const base = record("merge-candidate-defer", {}, []);
    const stored = {
      ...base,
      status: "failed" as const,
      progress: { ...base.progress, phase: "cancelled" as const, completed: 1, total: 3 },
      errorMessage: OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE,
    };
    const row = (job: typeof stored | (Omit<typeof stored, "errorMessage"> & { errorMessage: string })) =>
      candidateJobRowToCatalogMergeCandidateBulkJob({
        job_id: job.jobId,
        job_kind: job.jobKind,
        status: job.status,
        payload: job.payload,
        progress: job.progress,
        result: job.result,
        error_message: job.errorMessage,
        created_at: createdAt,
        started_at: createdAt,
        completed_at: createdAt,
        updated_at: createdAt,
      } as Parameters<typeof candidateJobRowToCatalogMergeCandidateBulkJob>[0]);
    const cancelled = toCatalogMergeCandidateBulkJob(stored);
    expect(cancelled).toMatchObject({ status: "cancelled", cancellation: { done: 1, left: 2 }, errorMessage: null });
    expect(toCatalogMergeCandidateBulkJobEventSnapshot(stored)).toEqual(cancelled);
    expect(row(stored)).toEqual(cancelled);

    const lost = { ...stored, errorMessage: "Synthetic lost units." };
    for (const job of [toCatalogMergeCandidateBulkJob(lost), row(lost)]) {
      expect(job).toMatchObject({ status: "failed", errorMessage: "Synthetic lost units." });
      expect(job).not.toHaveProperty("cancellation");
    }
  });

  it("fails closed when the stored kind and version discriminator disagree", () => {
    expect(() =>
      toCatalogMergeCandidateBulkJob(record(catalogMergeCandidatePromotionApplicationJobKind, {}, [])),
    ).toThrow(CatalogMergeCandidateBulkJobMalformedError);
    expect(() =>
      toCatalogMergeCandidateBulkJob(record("merge-candidate-promote", { promotionApplicationVersion: 1 }, [])),
    ).toThrow(CatalogMergeCandidateBulkJobMalformedError);
  });

  it("reconciles mixed history by candidate: retries once, approvals never settle, conflicts refuse", () => {
    const jobs = [
      record("merge-candidate-promote", {}, [legacyPromoted("cand_a"), legacyPromoted("cand_legacy_only")]),
      record(catalogMergeCandidatePromotionApplicationJobKind, { promotionApplicationVersion: 1 }, [
        promoted("cand_a", "cat_source_a", "refresh"),
      ]),
      record(catalogMergeCandidatePromotionApplicationJobKind, { promotionApplicationVersion: 1 }, [
        promoted("cand_a", "cat_source_a", "refresh"),
        {
          ...promoted("cand_b", "x"),
          status: "skipped-not-eligible",
          reason: "Already applied.",
          appliedCatalogItemId: null,
          appliedMode: null,
          approvalVersion: null,
          planFingerprint: null,
        },
      ]),
    ].map(toCatalogMergeCandidateBulkJob);
    const reconciled = reconcileCatalogMergeCandidateApplications(jobs);
    expect([...reconciled.applied]).toEqual([
      [
        "cand_a",
        {
          catalogItemId: "cat_source_a",
          appliedMode: "refresh",
          approvalVersion: 2,
          planFingerprint: `sha256:${"b".repeat(64)}`,
        },
      ],
    ]);
    expect([...reconciled.approvalOnly]).toEqual(["cand_legacy_only"]);

    const conflicting = [
      ...jobs,
      toCatalogMergeCandidateBulkJob(
        record(catalogMergeCandidatePromotionApplicationJobKind, { promotionApplicationVersion: 1 }, [
          promoted("cand_a", "cat_candidate_a", "create"),
        ]),
      ),
    ];
    expect(() => reconcileCatalogMergeCandidateApplications(conflicting)).toThrow("conflicting applications");
  });

  it("counts projected applications whose reporting job was age-swept, and refuses disagreement", () => {
    const fingerprint = `sha256:${"c".repeat(64)}`;
    const reported = {
      applied: new Map([
        [
          "cand_kept",
          {
            catalogItemId: "cat_kept",
            appliedMode: "create" as const,
            approvalVersion: 2,
            planFingerprint: fingerprint,
          },
        ],
      ]),
      approvalOnly: new Set(["cand_swept"]),
    };
    const projected = (candidateId: string, overrides: Record<string, unknown> = {}) => ({
      candidateId,
      catalogItemId: `cat_${candidateId.slice("cand_".length)}`,
      appliedMode: "create",
      approvalVersion: 2,
      planFingerprint: fingerprint,
      ...overrides,
    });
    const merged = withProjectedCatalogMergeCandidateApplications(reported, [
      projected("cand_kept"),
      projected("cand_swept"),
    ]);
    expect([...merged.applied.keys()].sort()).toEqual(["cand_kept", "cand_swept"]);
    expect(merged.applied.get("cand_swept")).toEqual({
      catalogItemId: "cat_swept",
      appliedMode: "create",
      approvalVersion: 2,
      planFingerprint: fingerprint,
    });
    expect([...merged.approvalOnly]).toEqual([]);

    for (const disagreement of [
      { catalogItemId: "cat_other" },
      { appliedMode: "refresh" },
      { approvalVersion: 3 },
      { planFingerprint: "sha256:other" },
    ])
      expect(() =>
        withProjectedCatalogMergeCandidateApplications(reported, [projected("cand_kept", disagreement)]),
      ).toThrow("disagrees with its job report");
    for (const malformed of [
      { catalogItemId: "" },
      { appliedMode: "invented" },
      { approvalVersion: 0 },
      { planFingerprint: "" },
    ])
      expect(() =>
        withProjectedCatalogMergeCandidateApplications(reported, [projected("cand_new", malformed)]),
      ).toThrow("malformed projected application");
  });
});
