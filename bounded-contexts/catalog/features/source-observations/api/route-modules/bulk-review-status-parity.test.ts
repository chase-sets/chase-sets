import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import { expect, it, vi } from "vitest";
import type { SourceObservationRouteServices } from "../route";
import {
  createSourceObservationBulkReviewJobRuntime,
  type SourceObservationBulkReviewJobRuntimeDeps,
} from "../source-observation-bulk-review-job-runtime";
import {
  createSourceObservationMergeCandidateBulkJobRuntime,
  type SourceObservationMergeCandidateBulkJobRuntimeDeps,
} from "../source-observation-merge-candidate-bulk-job-runtime";
import { buildApp, context, viewOnlyActor } from "./route-test-harness";

const binary = process.env.CATALOG_OBSERVATION_BULK_STATUS_PARITY_BINARY;
if (binary !== undefined && (!isAbsolute(binary) || /^[/\\]{2}/u.test(binary))) {
  throw new Error("Bulk status parity requires a local absolute probe path.");
}
const id = " fixture'/opaque ";
const url = "/source-observations/bulk-jobs/" + encodeURIComponent(id);
const at = new Date("2026-12-01T04:03:02.123Z");
const tables = {
  jobsTable: "catalog_source_observation_bulk_review_jobs",
  eventsTable: "catalog_source_observation_bulk_review_job_events",
  notifyChannel: "catalog_source_observation_durable_job_events",
};

const row = {
  job_id: id,
  job_kind: "reapply",
  status: "completed",
  payload: JSON.stringify({
    action: "reapply",
    observationIds: ["obs_one"],
    selectionMode: "ids",
    scope: {
      expansionId: "\uFEFFfixture",
      setId: "ignored",
      provider: " fixture-feed ",
      seriesId: " ",
      syncRunId: "ignored",
    },
    reason: "Synthetic",
    reapplyProfileMode: "original-source-profile",
    promoteAsDraft: "true",
  }),
  progress: JSON.stringify({ phase: "completed", completed: 1, total: 1, currentName: null, status: null }),
  result: null,
  error_message: null,
  event_context: JSON.stringify(context),
  claim_owner_id: "not-for-clients",
  claimed_until: null,
  attempt_count: 2,
  next_eligible_at: null,
  created_at: at,
  started_at: at,
  completed_at: at,
  updated_at: at,
};
const completedApplication = {
  candidateId: "candidate_1",
  status: "promoted",
  appliedCatalogItemId: "cat_fixture",
  appliedMode: "refresh",
  approvalVersion: 1,
  planFingerprint: "sha256:fixture",
  catalogItemId: null,
  reason: null,
};
const unsuccessful = {
  candidateId: "candidate_2",
  status: "failed",
  appliedCatalogItemId: null,
  appliedMode: null,
  approvalVersion: null,
  planFingerprint: null,
  catalogItemId: null,
  reason: "Synthetic",
};
function promoted(outcome: Record<string, unknown>, counters = { promoted: 1, failed: 0, skippedNotEligible: 0 }) {
  return {
    ...row,
    job_kind: "merge-candidate-promote-application-v1",
    payload: { scopeRecordId: "scope_fixture", reason: null, promotionApplicationVersion: 1 },
    result: { requested: 1, deferred: 0, ...counters, outcomes: [outcome] },
  };
}
const application = promoted(completedApplication);
const legacy = {
  ...row,
  job_kind: "merge-candidate-promote",
  payload: { scopeRecordId: "scope_fixture", reason: null },
  result: {
    requested: 1,
    promoted: 1,
    deferred: 0,
    failed: 0,
    skippedNotEligible: 0,
    outcomes: [{ status: "promoted" }],
  },
};
const foreignAccount = { ...context, audit: { ...context.audit, forAccountId: "acc_other" } };
const foreignUser = { ...context, audit: { ...context.audit, performedByUserId: "usr_other" } };
const foreignTenant = { ...context, tenantId: "tnt_other" };

function mount(replies: readonly unknown[], actor = viewOnlyActor) {
  const reads: { sql: string; parameters: readonly unknown[] }[] = [];
  const db: PgQueryable = {
    query: vi.fn(async (sql: string, parameters: readonly unknown[] = []) => {
      const n = reads.push({ sql, parameters }) - 1;
      const selected = replies[n];
      if (selected === undefined) throw new Error("Unexpected fixture query.");
      return { rows: selected === null ? [] : [selected], rowCount: selected === null ? 0 : 1 };
    }),
  };
  const store = createPostgresDurableJobStore(db, tables);
  // Leave write ports uninstalled; the fixture calls the actual owner readers
  // and the actual durable store with a recording read-only driver substitute.
  const observation = createSourceObservationBulkReviewJobRuntime({
    deps: { db },
    bulkReviewJobStore: store,
    promotionReapply: {},
  } as unknown as SourceObservationBulkReviewJobRuntimeDeps).services;
  const candidate = createSourceObservationMergeCandidateBulkJobRuntime({
    deps: { db },
    jobStore: store,
  } as unknown as SourceObservationMergeCandidateBulkJobRuntimeDeps).services;
  const services = {
    getBulkReviewJob: observation.getBulkReviewJob,
    getCatalogMergeCandidateBulkJob: candidate.getCatalogMergeCandidateBulkJob,
  } satisfies Pick<SourceObservationRouteServices, "getBulkReviewJob" | "getCatalogMergeCandidateBulkJob">;
  return { app: buildApp(services as SourceObservationRouteServices, undefined, actor), reads };
}

function probe(executable: string, rows: readonly unknown[]): unknown {
  try {
    return JSON.parse(
      execFileSync(executable, [], {
        env: {},
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 128 * 1024,
        input: JSON.stringify({ id, owner: context, rows }),
      }),
    );
  } catch {
    throw new Error("Bulk status probe did not return one valid bounded frame.");
  }
}

it("denies a missing Catalog permission before either job-family lookup", async () => {
  const refused = mount([], { permissions: [] });
  expect((await refused.app.request(url)).status).toBe(403);
  expect(refused.reads).toEqual([]);
});

it("normalizes retained scope without leaking claim state, and never performs a fallback on a hit", async () => {
  const mounted = mount([row]);
  const response = await mounted.app.request(url);
  expect(response.status).toBe(200);
  const result: unknown = await response.json();
  expect(result).toMatchObject({
    jobId: id,
    scope: { setId: "fixture", provider: "fixture-feed" },
    promoteAsDraft: false,
    profileSnapshot: null,
    reapplyProfileMode: "original-source-profile",
    createdAt: "2026-12-01T04:03:02.123Z",
  });
  expect(result).not.toHaveProperty("claimOwnerId");
  expect(result).not.toHaveProperty("eventContext");
  expect(mounted.reads.map((query) => query.parameters)).toEqual([[id]]);
});

it.skipIf(!binary).each([
  { name: "scoped observation", rows: [row], status: 200 },
  { name: "scoped legacy promotion", rows: [legacy, legacy], status: 200 },
  {
    name: "scoped defer after an initial miss",
    rows: [null, { ...legacy, job_kind: "merge-candidate-defer" }],
    status: 200,
  },
  { name: "version-1 facts", rows: [application, application], status: 200 },
  {
    name: "accepted diagnostic",
    rows: [
      null,
      promoted(
        {
          ...unsuccessful,
          failureDiagnosticCode: "promotion-plan-blocked:display-identity-unresolvable",
          displayIdentity: { fact: "synthetic" },
        },
        { promoted: 0, failed: 1, skippedNotEligible: 0 },
      ),
    ],
    status: 200,
  },
  {
    name: "foreign tenant",
    rows: [
      { ...row, event_context: foreignTenant },
      { ...legacy, event_context: foreignTenant },
    ],
    status: 404,
  },
  {
    name: "foreign account",
    rows: [
      { ...row, event_context: foreignAccount },
      { ...legacy, event_context: foreignAccount },
    ],
    status: 404,
  },
  {
    name: "foreign user",
    rows: [
      { ...row, event_context: foreignUser },
      { ...legacy, event_context: foreignUser },
    ],
    status: 404,
  },
  {
    name: "unknown job kind",
    rows: [
      { ...row, job_kind: "unrelated" },
      { ...row, job_kind: "unrelated" },
    ],
    status: 404,
  },
  { name: "absent job", rows: [null, null], status: 404 },
  {
    name: "malformed foreign job not disclosed",
    rows: [null, { ...application, event_context: foreignUser, payload: {} }],
    status: 404,
  },
  {
    name: "missing version discriminator",
    rows: [null, { ...application, payload: { scopeRecordId: "scope_fixture" } }],
    status: 500,
  },
  {
    name: "inconsistent result totals",
    rows: [null, promoted(completedApplication, { promoted: 0, failed: 0, skippedNotEligible: 0 })],
    status: 500,
  },
  {
    name: "unknown diagnostic is not prefix admitted",
    rows: [
      null,
      promoted(
        {
          ...unsuccessful,
          failureDiagnosticCode: "promotion-plan-blocked:synthetic-unknown",
        },
        { promoted: 0, failed: 1, skippedNotEligible: 0 },
      ),
    ],
    status: 500,
  },
  { name: "observation decode failure does not fall through", rows: [{ ...row, payload: "{" }], status: 500 },
])("matches mounted status, read sequence and successful body for $name", async ({ rows, status }) => {
  if (!binary) throw new Error("Expected the status parity probe.");
  const mounted = mount(rows);
  const response = await mounted.app.request(url);
  expect(response.status).toBe(status);
  const body: unknown = status === 200 ? await response.json() : null;
  if (status === 404)
    expect(await response.json()).toEqual({ error: { code: "not_found", message: "Bulk job was not found." } });
  expect(mounted.reads.map((query) => query.parameters)).toEqual(rows.map(() => [id]));
  expect(probe(binary, rows)).toStrictEqual({ status, body, reads: mounted.reads });
});
