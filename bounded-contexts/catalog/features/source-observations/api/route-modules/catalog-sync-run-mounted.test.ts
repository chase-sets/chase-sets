import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import { Hono } from "hono";
import type { AccountId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import { describe, expect, it, vi } from "vitest";
import { createCatalogIntegrationRolloutControlPolicy } from "../governance/catalog-integration-rollout-controls";
import { ProviderAdapterRegistry } from "../provider-adapters/registry";
import type { SourceObservationRouteServices } from "../route";
import { createCatalogScopeSyncStateRuntime } from "../source-observation-catalog-sync-run-runtime";
import { isDurableJobClaimExpired } from "../source-observation-job-serialization";
import {
  staticCatalogProviderIntegrationProfileVersions,
  type CatalogSyncRunChildJobLink,
  type CatalogSyncRunDurableJobRecord,
  type CatalogSyncRunJobStore,
  type SourceObservationIntegrationDurableJobRecord,
  type SourceObservationIntegrationJobStore,
} from "../source-observation-runtime-contracts";
import { buildApp, context, viewOnlyActor } from "./route-test-harness";

const runId = "run_fixture/%+";
const path = "/api/catalog/source-observations/catalog-sync-scope/runs/" + encodeURIComponent(runId);
const createdAt = "2026-01-02T00:00:00.000Z";
const updatedAt = "2026-01-02T00:01:00.000Z";
const otherOwner = {
  ...context,
  audit: { ...context.audit, performedByUserId: "usr_other" as UserId },
};
const jobRecord = {
  status: "completed",
  errorMessage: null,
  eventContext: context,
  claimOwnerId: null,
  claimedUntil: null,
  attemptCount: 1,
  nextEligibleAt: createdAt,
  createdAt,
  startedAt: createdAt,
  completedAt: updatedAt,
  updatedAt,
} as const;
const scope = {
  scopeVersion: "catalog-sync-scope-v2",
  productDomain: "pokemon",
  reference: { kind: "expansion", scopeRecordId: "scope_fixture" },
} as const;
const unit = {
  providerKey: "tcgdex",
  unitKey: "tcgdex:pokemon:single-card:source-observation-import",
  profileKey: "fixture-profile",
  profileVersion: "v1",
  displayName: "Fixture provider",
  role: "primary-source-observation",
  requirement: "required",
  childExecutionScope: { provider: "tcgdex", setId: "base1" },
} as const;
const preview = {
  previewVersion: "catalog-sync-provider-participation-preview-v1",
  scope,
  status: "ready",
  startAllowed: true,
  units: [],
  estimate: {
    totalEstimatedRequestCount: null,
    estimateState: "estimate-unavailable",
    estimateReason: null,
    creditConsumingProviders: [],
  },
  blockers: [],
  explanation: "Synthetic stored preview.",
} as const;
const childResult = { requested: 3, imported: 3, observed: 4, reapplied: 0, skipped: 0, failed: 0, outcomes: [] };
const child = {
  ...jobRecord,
  jobId: "child_fixture",
  jobKind: "import",
  payload: { action: "import", syncRunId: runId, scope: { provider: " tcgdex ", setId: " base1 " } },
  progress: { phase: "completed", completed: 3, total: 3, currentName: null, status: null },
  result: childResult,
} satisfies SourceObservationIntegrationDurableJobRecord;

function link(syncRunLinkState: CatalogSyncRunChildJobLink["syncRunLinkState"]): CatalogSyncRunChildJobLink {
  const { role: _role, requirement: _requirement, ...fields } = unit;
  return { ...fields, childJobId: child.jobId, syncRunLinkState, errorMessage: null };
}

function parent(
  childLink: CatalogSyncRunChildJobLink = link("attached-to-child-payload"),
): CatalogSyncRunDurableJobRecord {
  return {
    ...jobRecord,
    jobId: runId,
    jobKind: "catalog-sync-scope",
    payload: {
      runVersion: "catalog-sync-run-v1",
      idempotencyKey: "fixture-key",
      scope,
      selectedUnits: [unit],
      preview,
    },
    progress: { phase: "completed", completed: 1, total: 1, currentName: null, status: "child-job-enqueued" },
    result: { childJobs: [childLink] },
  };
}

function mount(
  storedParent: CatalogSyncRunDurableJobRecord | null,
  storedChild: SourceObservationIntegrationDurableJobRecord | null = child,
  actor = viewOnlyActor,
) {
  const getParent = vi.fn<CatalogSyncRunJobStore["get"]>().mockResolvedValue(storedParent);
  const getChild = vi.fn<SourceObservationIntegrationJobStore["get"]>().mockResolvedValue(storedChild);
  const db = {
    query() {
      throw new Error("The mounted read may use only its two recording store methods.");
    },
  };
  const tables = {
    jobsTable: "catalog_source_observation_integration_durable_jobs",
    eventsTable: "catalog_source_observation_integration_job_events",
  };
  const parentStore: CatalogSyncRunJobStore = createPostgresDurableJobStore(db, tables);
  const childStore: SourceObservationIntegrationJobStore = createPostgresDurableJobStore(db, tables);
  const { services } = createCatalogScopeSyncStateRuntime({
    // Only the two recording reads are installed; the fixture has no DB or provider capability.
    deps: {} as Parameters<typeof createCatalogScopeSyncStateRuntime>[0]["deps"],
    catalogSyncRunStore: { ...parentStore, get: getParent },
    integrationJobStore: { ...childStore, get: getChild },
    profileVersions: staticCatalogProviderIntegrationProfileVersions,
    rolloutControlPolicy: createCatalogIntegrationRolloutControlPolicy(),
    providerAdapterRegistry: new ProviderAdapterRegistry([]),
  });
  const route = buildApp(
    { getCatalogSyncRun: services.getCatalogSyncRun } as SourceObservationRouteServices,
    undefined,
    actor,
  );
  return { app: new Hono().route("/api/catalog", route), getParent, getChild };
}

describe("mounted Catalog sync-run read", () => {
  it("serializes the owned run and its child for a view-only actor", async () => {
    const { app, getParent, getChild } = mount(parent());
    const response = await app.request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    await expect(response.json()).resolves.toStrictEqual({
      syncRunId: runId,
      scope,
      status: "completed",
      progress: {
        childJobs: { total: 1, queued: 0, running: 0, completed: 1, partial: 0, failed: 0, cancelled: 0, stale: 0 },
        providerTargets: { completed: 3, total: 3 },
      },
      selectedUnits: [unit],
      childJobs: [
        {
          ...link("attached-to-child-payload"),
          status: "completed",
          job: {
            jobId: child.jobId,
            syncRunId: runId,
            action: "import",
            scope: { provider: "tcgdex", setId: "base1" },
            profileSnapshot: null,
            reapplyProfileMode: null,
            status: "completed",
            operatorStatus: "completed",
            consistency: {
              duplicateSubmissionPolicy: "reuse-active-job",
              profileSnapshotPolicy: "snapshotted-at-enqueue",
              retryResumePolicy: "skip-completed-outcomes",
              partialFailurePolicy: "mixed-outcomes",
              workUnitClaimPolicy: "leased-job-turns",
            },
            progress: child.progress,
            result: childResult,
            errorMessage: null,
            createdAt,
            startedAt: createdAt,
            completedAt: updatedAt,
            updatedAt,
          },
        },
      ],
      consistency: {
        duplicateSubmissionPolicy: "reuse-active-sync-run",
        childScopePolicy: "deterministic-from-provider-participation-preview",
        profileSnapshotPolicy: "selected-active-provider-units-snapshotted-at-enqueue",
        childRetryResumeCancelPolicy: "delegated-to-provider-import-jobs",
        partialFailurePolicy: "visible-per-provider-child-job",
      },
      preview,
      errorMessage: null,
      createdAt,
      updatedAt,
    });
    expect(getParent).toHaveBeenCalledExactlyOnceWith(runId);
    expect(getChild).toHaveBeenCalledExactlyOnceWith(child.jobId);
  });

  it("serves bodyless HEAD with the same admitted read", async () => {
    const { app, getParent, getChild } = mount(parent());
    const response = await app.request(path, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    await expect(response.text()).resolves.toBe("");
    expect(getParent).toHaveBeenCalledExactlyOnceWith(runId);
    expect(getChild).toHaveBeenCalledExactlyOnceWith(child.jobId);
  });

  it("denies missing Catalog view permission before either read", async () => {
    const { app, getParent, getChild } = mount(parent(), child, { permissions: [] });
    const response = await app.request(path);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({
      error: { code: "authorization_forbidden", message: "Forbidden." },
    });
    expect(getParent).not.toHaveBeenCalled();
    expect(getChild).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", null],
    ["foreign owner", { ...parent(), eventContext: otherOwner }],
    ["wrong job kind", { ...parent(), jobKind: "import" }],
  ] as const)("hides a %s parent without reading its child", async (_label, storedParent) => {
    const { app, getParent, getChild } = mount(storedParent);
    const response = await app.request(path);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toStrictEqual({
      error: { code: "not_found", message: "Catalog sync run was not found." },
    });
    expect(getParent).toHaveBeenCalledExactlyOnceWith(runId);
    expect(getChild).not.toHaveBeenCalled();
  });

  it.each([
    ["another user", otherOwner],
    ["another account", { ...context, audit: { ...context.audit, forAccountId: "acc_other" as AccountId } }],
    ["another tenant", { ...context, tenantId: "tnt_other" as TenantId }],
    ["no stored actor", null],
  ] as const)("keeps settled reuse complete without exposing a child owned by %s", async (_label, eventContext) => {
    const run = parent(link("reused-settled-child-job"));
    const missing = await mount(run, null).app.request(path);
    expect(missing.status).toBe(200);
    const body = await missing.text();
    expect(JSON.parse(body)).toMatchObject({
      status: "completed",
      childJobs: [{ childJobId: child.jobId, status: "completed", job: null }],
      progress: { providerTargets: { completed: 1, total: 1 } },
    });

    const { app, getChild } = mount(run, { ...child, eventContext, errorMessage: "foreign fixture detail" });
    const foreign = await app.request(path);
    expect(foreign.status).toBe(missing.status);
    await expect(foreign.text()).resolves.toBe(body);
    expect(getChild).toHaveBeenCalledExactlyOnceWith(child.jobId);
  });

  it.each(["attached-to-child-payload", "reused-active-child-job"] as const)(
    "does not infer completion or progress from a foreign %s link",
    async (state) => {
      const run = parent(link(state));
      const missing = await mount(run, null).app.request(path);
      expect(missing.status).toBe(200);
      const body = await missing.text();
      expect(JSON.parse(body)).toMatchObject({
        status: "queued",
        childJobs: [{ childJobId: child.jobId, status: "queued", job: null }],
        progress: { providerTargets: { completed: 0, total: 1 } },
      });
      const { app, getChild } = mount(run, { ...child, eventContext: otherOwner });
      const foreign = await app.request(path);
      expect(foreign.status).toBe(missing.status);
      await expect(foreign.text()).resolves.toBe(body);
      expect(getChild).toHaveBeenCalledExactlyOnceWith(child.jobId);
    },
  );
});

const publicRunProbe = process.env.CATALOG_PUBLIC_SYNC_RUN_PARITY_BINARY;

it.skipIf(!publicRunProbe)(
  "matches the mounted authorized Catalog sync-run responses from the same durable records",
  async () => {
    if (!publicRunProbe || !isAbsolute(publicRunProbe)) throw new Error("Expected an absolute native parity binary.");
    const settled = parent(link("reused-settled-child-job"));
    const active = parent(link("reused-active-child-job"));
    const partial = { ...child, result: { ...childResult, failed: 1 } };
    const empty = { ...parent(), result: null };
    const queued = {
      ...child,
      status: "queued" as const,
      progress: { ...child.progress, phase: "queued" as const, completed: 0, total: 0 },
    };
    const expired = {
      ...child,
      status: "running" as const,
      progress: { ...child.progress, phase: "processing" as const },
    };
    const sealed = {
      ...child,
      status: "running" as const,
      payload: {
        ...child.payload,
        scope: {
          ...child.payload.scope,
          execution: "extension-sealed-products" as const,
          setName: "  Exact name  ",
          provider: "\uFEFFtcgdex ",
        },
      },
      progress: { ...child.progress, phase: "waiting-for-extension" as const },
    };
    const foreign = { ...child, eventContext: otherOwner, errorMessage: "foreign fixture detail" };
    const cases = [
      [parent(), child, 200],
      [parent(), partial, 200],
      [active, queued, 200],
      [parent(), expired, 200],
      [parent(), sealed, 200],
      [settled, null, 200],
      [settled, foreign, 200],
      [active, foreign, 200],
      [empty, null, 200],
      [{ ...empty, status: "failed" }, null, 200],
      [{ ...parent(), eventContext: otherOwner }, child, 404],
      [{ ...parent(), jobKind: "import" }, child, 404],
      [null, child, 404],
    ] as const;
    for (const [storedParent, storedChild, status] of cases) {
      const { app } = mount(storedParent, storedChild);
      const response = await app.request(path);
      expect(response.status).toBe(status);
      const reply = await response.json();
      const native = JSON.parse(
        execFileSync(publicRunProbe, {
          input: JSON.stringify({
            run_id: runId,
            tenant: context.tenantId,
            account: context.audit.forAccountId,
            user: context.audit.performedByUserId,
            parent: storedParent,
            child: storedChild && {
              id: storedChild.jobId,
              record: storedChild,
              lease_expired: isDurableJobClaimExpired(storedChild),
            },
          }),
          encoding: "utf8",
          env: {},
          timeout: 5_000,
          maxBuffer: 64 * 1024,
        }),
      );
      expect(native).toStrictEqual(status === 200 ? reply : null);
    }
  },
);
