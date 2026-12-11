import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import { createPostgresDurableJobStore, durableJobSchemaSql } from "@chase-sets/platform-runtime/durable-job-store";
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
import {
  admitPublicRunFrame,
  assertLinkedRunParityDatabase,
  databaseName,
  linkedRunParityConfig,
  observeMountedPublicRun,
  observeNativePublicRun,
} from "../sync-run-linked-read-parity.test-support";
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

const tables = {
  jobsTable: "catalog_source_observation_integration_durable_jobs",
  eventsTable: "catalog_source_observation_integration_job_events",
};

function mountRead(
  deps: Parameters<typeof createCatalogScopeSyncStateRuntime>[0]["deps"],
  catalogSyncRunStore: CatalogSyncRunJobStore,
  integrationJobStore: SourceObservationIntegrationJobStore,
  actor = viewOnlyActor,
) {
  const { services } = createCatalogScopeSyncStateRuntime({
    deps,
    catalogSyncRunStore,
    integrationJobStore,
    profileVersions: staticCatalogProviderIntegrationProfileVersions,
    rolloutControlPolicy: createCatalogIntegrationRolloutControlPolicy(),
    providerAdapterRegistry: new ProviderAdapterRegistry([]),
  });
  const route = buildApp(
    { getCatalogSyncRun: services.getCatalogSyncRun } as SourceObservationRouteServices,
    undefined,
    actor,
  );
  return new Hono().route("/api/catalog", route);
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
  const parentStore: CatalogSyncRunJobStore = createPostgresDurableJobStore(db, tables);
  const childStore: SourceObservationIntegrationJobStore = createPostgresDurableJobStore(db, tables);
  const app = mountRead(
    // Only the two recording reads are installed; the fixture has no DB or provider capability.
    {} as Parameters<typeof createCatalogScopeSyncStateRuntime>[0]["deps"],
    { ...parentStore, get: getParent },
    { ...childStore, get: getChild },
    actor,
  );
  return { app, getParent, getChild };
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

const input = {
  run_id: runId,
  tenant: context.tenantId,
  account: context.audit.forAccountId,
  user: context.audit.performedByUserId,
};

function syncRunCases() {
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
  const otherTenant = { ...child, eventContext: { ...context, tenantId: "tnt_foreign" as TenantId } };
  const otherAccount = {
    ...child,
    eventContext: { ...context, audit: { ...context.audit, forAccountId: "acc_foreign" as AccountId } },
  };
  const ownedChildIds = [child.jobId];
  return [
    ["owned", parent(), child, 200, ownedChildIds],
    ["legacy owned", settled, child, 200, ownedChildIds],
    ["partial", parent(), partial, 200, ownedChildIds],
    ["reused active", active, queued, 200, ownedChildIds],
    ["expired lease", parent(), expired, 200, ownedChildIds],
    ["extension wait", parent(), sealed, 200, ownedChildIds],
    ["settled missing child", settled, null, 200, []],
    ["settled foreign child", settled, foreign, 200, []],
    ["active foreign child", active, foreign, 200, []],
    ["same-user sibling tenant", active, otherTenant, 200, []],
    ["same-user sibling account", settled, otherAccount, 200, []],
    ["no links", empty, null, 200, []],
    ["fanout failed", { ...empty, status: "failed" }, null, 200, []],
    ["foreign parent", { ...parent(), eventContext: otherOwner }, child, 404, null],
    ["wrong parent kind", { ...parent(), jobKind: "import" }, child, 404, null],
    ["missing parent", null, child, 404, null],
  ] as const;
}

it.skipIf(!publicRunProbe)(
  "matches the mounted authorized Catalog sync-run responses from the same durable records",
  async () => {
    if (!publicRunProbe || !isAbsolute(publicRunProbe)) throw new Error("Expected an absolute native parity binary.");
    for (const [label, storedParent, storedChild, status] of syncRunCases()) {
      const { app } = mount(storedParent, storedChild);
      const response = await app.request(path);
      expect(response.status, label).toBe(status);
      const reply = await response.json();
      const native = JSON.parse(
        execFileSync(publicRunProbe, {
          input: JSON.stringify({
            ...input,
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
      expect(native, label).toStrictEqual(status === 200 ? reply : null);
    }
  },
);

const cortenReadProbe = process.env.CATALOG_PUBLIC_SYNC_RUN_CORTEN_PARITY_BINARY;

it.skipIf(!cortenReadProbe)("matches the mounted Hono and Corten GET and HEAD responses", async () => {
  if (!cortenReadProbe || !isAbsolute(cortenReadProbe)) {
    throw new Error("Expected an absolute Corten HTTP parity binary.");
  }
  const allowedActor = viewOnlyActor;
  if (!allowedActor) throw new Error("Expected the resolved Catalog view fixture actor.");
  const { run_id: _id, ...owner } = input;
  const cases = [
    ...syncRunCases().map(([label, storedParent, storedChild, status]) => ({
      label,
      storedParent,
      storedChild,
      status,
      actor: allowedActor,
      requestPath: path,
      id: runId,
    })),
    {
      label: "requires Catalog view",
      storedParent: parent(),
      storedChild: child,
      status: 403,
      actor: { permissions: ["catalog.manage"] } satisfies NonNullable<typeof viewOnlyActor>,
      requestPath: path,
      id: runId,
    },
    {
      label: "decodes only once",
      storedParent: null,
      storedChild: null,
      status: 404,
      actor: allowedActor,
      requestPath: path.replace(encodeURIComponent(runId), encodeURIComponent(encodeURIComponent(runId))),
      id: encodeURIComponent(runId),
    },
  ];
  for (const { label, storedParent, storedChild, status, actor, requestPath, id } of cases) {
    for (const method of ["GET", "HEAD"]) {
      const { app, getParent } = mount(storedParent, storedChild, actor);
      const incumbent = await app.request(requestPath, { method });
      expect(incumbent.status, label).toBe(status);
      const body = await incumbent.text();
      const native = JSON.parse(
        execFileSync(cortenReadProbe, {
          input: JSON.stringify({
            ...owner,
            method,
            path: requestPath,
            permissions: actor.permissions,
            parent: storedParent,
            children: storedChild
              ? {
                  [storedChild.jobId]: {
                    record: storedChild,
                    lease_expired: isDurableJobClaimExpired(storedChild),
                  },
                }
              : {},
          }),
          encoding: "utf8",
          env: {},
          timeout: 5_000,
          maxBuffer: 64 * 1024,
        }),
      );
      const note = `${method}: ${label}`;
      expect(native.status, note).toBe(status);
      expect(native.contentType, note).toBe(incumbent.headers.get("content-type"));
      if (method === "HEAD") {
        expect(body, note).toBe("");
        expect(native.body, note).toBe("");
      } else {
        expect(JSON.parse(native.body), note).toStrictEqual(JSON.parse(body));
      }
      if (status === 403) {
        expect(getParent, note).not.toHaveBeenCalled();
        expect(native.opens, note).toBe(0);
        expect(native.bindings, note).toStrictEqual([]);
      } else {
        expect(getParent, note).toHaveBeenCalledExactlyOnceWith(id);
        expect(native.opens, note).toBe(1);
        expect(native.bindings, note).toStrictEqual([[id, owner.tenant, owner.account, owner.user]]);
      }
    }
  }
});

const database = linkedRunParityConfig(
  process.env.CATALOG_PUBLIC_SYNC_RUN_PARITY_PG_URL,
  process.env.CATALOG_PUBLIC_SYNC_RUN_PARITY_MARKER,
  process.env.CATALOG_PUBLIC_SYNC_RUN_MOUNTED_PARITY_SQL_BINARY,
);

it("refuses incomplete public sync-run proof authority and changed probe SQL or bindings", () => {
  const url = `postgres://${databaseName}:synthetic@127.0.0.1:38507/${databaseName}`;
  const mark = "2".repeat(64);
  const binary = resolve("fixture-probe");
  expect(linkedRunParityConfig(url, mark, binary)).toEqual({ url, marker: mark, executable: binary });
  expect(() => linkedRunParityConfig(url.replace("127.0.0.1", "localhost"), mark, binary)).toThrow("IPv4 loopback");
  expect(() => linkedRunParityConfig(url, undefined, binary)).toThrow("complete");
  const sql = readFileSync(
    new URL("../../read-model/sync-run-status-native/src/public-run.sql", import.meta.url),
    "utf8",
  );
  const params = [input.run_id, input.tenant, input.account, input.user];
  expect(admitPublicRunFrame({ sql, params }, input)).toEqual({ sql, params });
  expect(() => admitPublicRunFrame({ sql: sql + "; SELECT 1", params }, input)).toThrow("statement");
  for (const [index, replacement] of ["different-run", "other-tenant", "other-account", "other-user"].entries()) {
    const changed = [...params];
    changed[index] = replacement;
    expect(() => admitPublicRunFrame({ sql, params: changed }, input)).toThrow("binding");
  }
});

async function seedStoredRecord(
  db: PgQueryable,
  record: CatalogSyncRunDurableJobRecord | SourceObservationIntegrationDurableJobRecord,
  legacy = false,
) {
  const persisted = (value: unknown) => JSON.stringify(legacy ? JSON.stringify(value) : value);
  await db.query(
    `INSERT INTO catalog_source_observation_integration_durable_jobs
       (job_id, job_kind, status, payload, progress, result, error_message, event_context,
        claimed_until, created_at, started_at, completed_at, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8::jsonb, $9, $10, $11, $12, $13)`,
    [
      record.jobId,
      record.jobKind,
      record.status,
      persisted(record.payload),
      persisted(record.progress),
      record.result === null ? null : persisted(record.result),
      record.errorMessage,
      persisted(record.eventContext),
      record.claimedUntil,
      record.createdAt,
      record.startedAt,
      record.completedAt,
      record.updatedAt,
    ],
  );
}

async function verifyProbeWithoutStorage(executable: string) {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  await expect(observeNativePublicRun({ query }, executable, input)).resolves.toEqual({
    result: null,
    childIds: null,
  });
  expect(query).toHaveBeenCalledOnce();
}

it.skipIf(!publicRunProbe)("exchanges an admitted public read frame before contacting storage", async () => {
  if (!publicRunProbe || !isAbsolute(publicRunProbe)) throw new Error("Expected an absolute native parity binary.");
  await verifyProbeWithoutStorage(publicRunProbe);
});

function mountedRead(method: "GET" | "HEAD", permissions = viewOnlyActor?.permissions) {
  if (!permissions) throw new Error("Expected the resolved Catalog view fixture actor.");
  return { path, method, permissions };
}

async function verifyMountedProbeWithoutStorage(executable: string) {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const read = await observeMountedPublicRun({ query }, executable, input, mountedRead("GET"));
  expect(read).toEqual({
    status: 404,
    childIds: null,
    contentType: "application/json",
    body: expect.any(String),
  });
  expect(JSON.parse(read.body)).toEqual({
    error: { code: "not_found", message: "Catalog sync run was not found." },
  });
  expect(query).toHaveBeenCalledOnce();
  query.mockClear();
  await expect(observeMountedPublicRun({ query }, executable, input, mountedRead("GET", []))).rejects.toThrow(
    "statement or owner binding",
  );
  expect(query).not.toHaveBeenCalled();
}

it.skipIf(!cortenReadProbe)("admits only the fixed SQL from an allowed mounted Corten request", async () => {
  if (!cortenReadProbe || !isAbsolute(cortenReadProbe)) {
    throw new Error("Expected an absolute Corten HTTP parity binary.");
  }
  await verifyMountedProbeWithoutStorage(cortenReadProbe);
});

it.skipIf(!database)(
  "matches mounted Hono and Corten sync-run reads on the same disposable PostgreSQL rows",
  async () => {
    if (!database) throw new Error("Public sync-run parity opt-in is missing.");
    await verifyMountedProbeWithoutStorage(database.executable);
    const pools = createMultiContextTestPools({ catalog: database.url });
    try {
      const db = await pools.catalog.connect();
      try {
        await assertLinkedRunParityDatabase(db, database.marker);
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        try {
          await db.query("SET LOCAL statement_timeout = '3s'");
          expect((await db.query("SELECT pg_try_advisory_xact_lock(94, 441813) AS held")).rows).toEqual([
            { held: true },
          ]);
          await assertLinkedRunParityDatabase(db, database.marker);
          await db.query("CREATE SCHEMA catalog_linked_run_parity");
          await db.query("SET LOCAL search_path = catalog_linked_run_parity, pg_catalog");
          await db.query("SET LOCAL TIME ZONE 'Pacific/Honolulu'");
          await db.query(durableJobSchemaSql(tables));
          const app = mountRead(
            {
              db,
              eventStore: createPostgresEventStore({ pool: pools.catalog }),
              checkpointStore: createPostgresProjectionStore({ db }),
            },
            createPostgresDurableJobStore(db, tables),
            createPostgresDurableJobStore(db, tables),
          );
          await seedStoredRecord(db, { ...child, jobId: "unlinked_same_owner" });
          for (const [label, storedParent, storedChild, status, childIds] of syncRunCases()) {
            await db.query("SAVEPOINT sync_run_case");
            const legacy = label === "legacy owned";
            if (storedParent) await seedStoredRecord(db, storedParent, legacy);
            if (storedChild) await seedStoredRecord(db, storedChild, legacy);
            const incumbent = await app.request(path);
            expect(incumbent.status, label).toBe(status);
            const native = await observeMountedPublicRun(db, database.executable, input, mountedRead("GET"));
            expect(native.childIds, label).toStrictEqual(childIds);
            expect(native.status, label).toBe(status);
            expect(native.contentType, label).toBe(incumbent.headers.get("content-type"));
            expect(JSON.parse(native.body), label).toStrictEqual(await incumbent.json());
            if (label === "owned") {
              const incumbentHead = await app.request(path, { method: "HEAD" });
              const nativeHead = await observeMountedPublicRun(db, database.executable, input, mountedRead("HEAD"));
              expect(incumbentHead.status).toBe(200);
              await expect(incumbentHead.text()).resolves.toBe("");
              expect(nativeHead).toStrictEqual({
                status: 200,
                contentType: incumbentHead.headers.get("content-type"),
                body: "",
                childIds,
              });
            }
            await db.query("ROLLBACK TO SAVEPOINT sync_run_case");
            await db.query("RELEASE SAVEPOINT sync_run_case");
          }
        } finally {
          await db.query("ROLLBACK");
        }
        await assertLinkedRunParityDatabase(db, database.marker);
      } finally {
        db.release();
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  20_000,
);
