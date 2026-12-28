import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { expect, it, vi } from "vitest";
import { OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE } from "../source-observation-runtime-contracts";
import { bulkStatusProbePath, mountBulkStatus, observeBulkStatus } from "./bulk-review-status-parity.test-support";
import { context, viewOnlyActor } from "./route-test-harness";

const binary = bulkStatusProbePath(process.env.CATALOG_OBSERVATION_BULK_STATUS_PARITY_BINARY);
const id = " fixture'/opaque ";
const url = "/source-observations/bulk-jobs/" + encodeURIComponent(id);
const at = new Date("2026-12-01T04:03:02.123Z");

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
const cancelled = {
  ...application,
  status: "failed",
  progress: { phase: "cancelled", completed: 1, total: 3, currentName: null, status: null },
  error_message: OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE,
};
const foreignAccount = { ...context, audit: { ...context.audit, forAccountId: "acc_other" } };
const foreignUser = { ...context, audit: { ...context.audit, performedByUserId: "usr_other" } };
const foreignTenant = { ...context, tenantId: "tnt_other" };

function mount(replies: readonly (Record<string, unknown> | null)[], actor = viewOnlyActor) {
  const reads: { sql: string; parameters: readonly unknown[] }[] = [];
  const db: PgQueryable = {
    query: vi.fn(async (sql: string, parameters: readonly unknown[] = []) => {
      const n = reads.push({ sql, parameters }) - 1;
      const selected = replies[n];
      if (selected === undefined) throw new Error("Unexpected fixture query.");
      return { rows: selected === null ? [] : [selected], rowCount: selected === null ? 0 : 1 };
    }),
  };
  return { app: mountBulkStatus(db, actor), reads };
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
    name: "a promotion an operator cancelled, with what was done and left",
    rows: [null, cancelled],
    status: 200,
    job: { status: "cancelled", errorMessage: null, cancellation: { done: 1, left: 2 } },
  },
  {
    name: "a cancelled deferral with nothing left",
    rows: [
      null,
      {
        ...legacy,
        job_kind: "merge-candidate-defer",
        status: "failed",
        progress: JSON.stringify({ ...cancelled.progress, completed: 4 }),
        result: null,
        error_message: cancelled.error_message,
      },
    ],
    status: 200,
    job: { status: "cancelled", errorMessage: null, cancellation: { done: 4, left: 0 } },
  },
  {
    name: "a cancelled promotion whose counts were never stored",
    rows: [null, { ...cancelled, progress: {} }],
    status: 200,
    job: { status: "cancelled", errorMessage: null, cancellation: { left: null } },
  },
  {
    name: "a candidate job that failed for another reason",
    rows: [null, { ...cancelled, error_message: "Synthetic failure." }],
    status: 200,
    job: { status: "failed", errorMessage: "Synthetic failure." },
  },
  {
    name: "an Observation job that failed with the candidate jobs' cancel message",
    rows: [{ ...row, status: "failed", error_message: cancelled.error_message }],
    status: 200,
    job: { status: "failed", errorMessage: cancelled.error_message },
  },
  {
    name: "a cancelled promotion with no stored progress",
    rows: [null, { ...cancelled, progress: null }],
    status: 500,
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
])("matches mounted status, read sequence and successful body for $name", async ({ rows, status, job }) => {
  if (!binary) throw new Error("Expected the status parity probe.");
  const mounted = mount(rows);
  const response = await mounted.app.request(url);
  expect(response.status).toBe(status);
  const body: unknown = status === 200 ? await response.json() : null;
  if (job) expect(body).toMatchObject(job);
  if (status === 404)
    expect(await response.json()).toEqual({ error: { code: "not_found", message: "Bulk job was not found." } });
  expect(mounted.reads.map((query) => query.parameters)).toEqual(rows.map(() => [id]));
  expect(observeBulkStatus(binary, id, rows)).toStrictEqual({ status, body, reads: mounted.reads });
});
