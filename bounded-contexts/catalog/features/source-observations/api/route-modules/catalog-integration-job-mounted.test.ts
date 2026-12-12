import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createSourceObservationIntegrationJobRuntime } from "../source-observation-integration-job-runtime";
import { OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE } from "../source-observation-runtime-contracts";
import type { SourceObservationRouteServices } from "../route";
import { buildApp, context, viewOnlyActor } from "./route-test-harness";

const jobId = "job_fixture/%+";
const path = "/api/catalog/source-observations/integration-jobs/" + encodeURIComponent(jobId);
const date = new Date("2026-01-02T03:04:05.123Z");
const tables = {
  jobsTable: "catalog_source_observation_integration_durable_jobs",
  eventsTable: "catalog_source_observation_integration_job_events",
};
const progress = { phase: "queued", completed: 0, total: 2, currentName: null, status: null };
const payload = {
  action: "import",
  scope: { provider: " tcgdex ", language: "en", setId: "base1 " },
  syncRunId: "sync_fixture",
};
const record = {
  job_id: jobId,
  job_kind: "import",
  status: "queued",
  payload: payload as unknown,
  progress: progress as unknown,
  result: null as unknown,
  error_message: null as string | null,
  event_context: context as unknown,
  claim_owner_id: null,
  claimed_until: null as Date | null,
  attempt_count: 0,
  created_at: date,
  started_at: null as Date | null,
  completed_at: null as Date | null,
  updated_at: date,
};

function mount(row: typeof record | null, { actor = viewOnlyActor, extensions = false } = {}) {
  const query = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: row ? [row] : [] });
  const db: PgQueryable = { query };
  const integrationJobStore = createPostgresDurableJobStore(db, tables);
  const services = createSourceObservationIntegrationJobRuntime({
    deps: { db },
    integrationJobStore,
    integrationWorkUnitStore: {},
    profileVersions: {},
    rolloutControlPolicy: {},
    promotionReapply: {},
    scopeSyncState: {},
    providerImport: {},
    setNames: extensions ? {} : undefined,
  } as unknown as Parameters<typeof createSourceObservationIntegrationJobRuntime>[0]).services;
  const app = new Hono().route(
    "/api/catalog",
    buildApp(
      {
        getIntegrationJob: services.getIntegrationJob,
        listIntegrationJobEvents: services.listIntegrationJobEvents,
        waitForIntegrationJobEvents: services.waitForIntegrationJobEvents,
      } as SourceObservationRouteServices,
      undefined,
      actor,
    ),
  );
  return { app, query };
}

const notFound = { error: { code: "not_found", message: "Integration job was not found." } };

describe("mounted Catalog integration job read", () => {
  it("returns the complete stored import snapshot for a Catalog viewer", async () => {
    // The real durable-store decoder must handle historical JSON strings.
    const { app, query } = mount({
      ...record,
      event_context: JSON.stringify(record.event_context),
      payload: JSON.stringify(payload),
      progress: JSON.stringify(progress),
    });
    const response = await app.request(path + "?jobId=not-the-path-id");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    await expect(response.json()).resolves.toStrictEqual({
      jobId,
      syncRunId: "sync_fixture",
      action: "import",
      scope: { provider: "tcgdex", language: "en", setId: "base1" },
      reapplyProfileMode: null,
      profileSnapshot: null,
      status: "queued",
      operatorStatus: "queued",
      consistency: {
        duplicateSubmissionPolicy: "reuse-active-job",
        profileSnapshotPolicy: "snapshotted-at-enqueue",
        retryResumePolicy: "skip-completed-outcomes",
        partialFailurePolicy: "mixed-outcomes",
        workUnitClaimPolicy: "leased-job-turns",
      },
      progress,
      result: null,
      errorMessage: null,
      createdAt: date.toISOString(),
      startedAt: null,
      completedAt: null,
      updatedAt: date.toISOString(),
    });
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/FROM catalog_source_observation_integration_durable_jobs\s+WHERE job_id = \$1/u),
      [jobId],
    );
  });

  it("serves bodyless HEAD through the same authorized read", async () => {
    const { app, query } = mount(record);
    const response = await app.request(path, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    await expect(response.text()).resolves.toBe("");
    expect(query).toHaveBeenCalledOnce();
  });

  it.each([
    [null, 401, { error: { code: "authentication_required", message: "Authentication required." } }],
    [{ permissions: ["catalog.manage"] }, 403, { error: { code: "authorization_forbidden", message: "Forbidden." } }],
  ] as const)("refuses an unresolved or unauthorized viewer before storage (%s)", async (actor, status, body) => {
    const { app, query } = mount(record, { actor: actor && { permissions: [...actor.permissions] } });
    const response = await app.request(path, { headers: { "x-catalog-permission": "catalog.view" } });
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toStrictEqual(body);
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", null],
    ["ownerless", { ...record, event_context: null }],
    ["other tenant", { ...record, event_context: { ...context, tenantId: "tnt_other" } }],
    [
      "other account",
      { ...record, event_context: { ...context, audit: { ...context.audit, forAccountId: "acc_other" } } },
    ],
    [
      "other user",
      { ...record, event_context: { ...context, audit: { ...context.audit, performedByUserId: "usr_other" } } },
    ],
  ] as const)("does not distinguish a %s snapshot from a missing job", async (_label, row) => {
    const { app, query } = mount(row);
    const response = await app.request(path);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual(notFound);
    expect(query).toHaveBeenCalledOnce();
  });

  it.each([
    ["stale", { status: "running", progress: { ...progress, phase: "processing" } }],
    ["partial", { status: "completed", result: { failed: 1 } }],
    ["cancelled", { status: "failed", error_message: OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE }],
  ] as const)("derives %s operator status from the stored snapshot", async (operatorStatus, changes) => {
    const response = await mount({ ...record, ...changes }).app.request(path);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ operatorStatus });
  });

  it.each([
    ["extension-set-names", "Exact Name"],
    ["extension-sealed-products", " Exact Name "],
  ] as const)("keeps an installed %s wait running without a worker lease", async (jobKind, expectedName) => {
    const { app } = mount(
      {
        ...record,
        job_kind: jobKind,
        status: "running",
        progress: { ...progress, phase: "waiting-for-extension" },
        payload: {
          ...payload,
          scope: { ...payload.scope, setName: " Exact Name ", execution: jobKind },
        },
      },
      { extensions: true },
    );
    const response = await app.request(path);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      operatorStatus: "running",
      scope: { setName: expectedName, execution: jobKind },
    });
  });

  it("admits a visible completed import to the event history", async () => {
    const row = {
      ...record,
      status: "completed",
    };
    const { app, query } = mount(row);
    query.mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce({ rows: [] });
    const response = await app.request(path + "/events");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    await expect(response.text()).resolves.toBe("");
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining(tables.eventsTable), [jobId, 0]);
  });

  it("returns the reapply profile and leased-unit policy", async () => {
    const { app } = mount({
      ...record,
      job_kind: "reapply",
      payload: {
        ...payload,
        action: "reapply",
        reapplyProfileMode: "original-source-profile",
        profileSnapshot: { profileKey: "fixture-profile" },
      },
    });
    const response = await app.request(path);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      action: "reapply",
      reapplyProfileMode: "original-source-profile",
      profileSnapshot: { profileKey: "fixture-profile" },
      consistency: { workUnitClaimPolicy: "leased-work-units" },
    });
  });

  it.each([
    ["catalog-sync-scope", true],
    ["extension-set-names", false],
    ["extension-sealed-products", false],
  ] as const)("refuses an owned but invisible %s before history", async (jobKind, extensions) => {
    for (const suffix of ["", "/events"]) {
      const { app, query } = mount(
        {
          ...record,
          job_kind: jobKind,
          status: "completed",
          payload: { scope: payload.scope },
          result: { childJobs: [{ childJobId: "fanout_fixture" }] },
        },
        { extensions },
      );
      const response = await app.request(path + suffix);
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toStrictEqual(notFound);
      expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(tables.jobsTable), [jobId]);
    }
  });
});
