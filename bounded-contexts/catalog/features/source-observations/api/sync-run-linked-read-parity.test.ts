import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import { createPostgresDurableJobStore, durableJobSchemaSql } from "@chase-sets/platform-runtime/durable-job-store";
import { createId } from "@chase-sets/primitives/typed-ids";
import { describe, expect, it, vi } from "vitest";
import { createScopeSyncBatchWorker, type ScopeSyncBatchWorkerRepository } from "../../scope-sync-batches/api/worker";
import { createCatalogIntegrationRolloutControlPolicy } from "./governance/catalog-integration-rollout-controls";
import { ProviderAdapterRegistry } from "./provider-adapters/registry";
import { createCatalogScopeSyncStateRuntime } from "./source-observation-catalog-sync-run-runtime";
import {
  OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE,
  staticCatalogProviderIntegrationProfileVersions,
  type CatalogSyncRunJobStore,
  type CatalogSyncRunChildJobLink,
  type CatalogSyncRunOperatorStatus,
  type SourceObservationIntegrationJobStore,
} from "./source-observation-runtime-contracts";
import {
  admitLinkedRunFrame,
  assertLinkedRunParityDatabase,
  databaseName,
  linkedRunParityConfig,
  observeNativeLinkedRun,
  type LinkedRunRequest,
} from "./sync-run-linked-read-parity.test-support";

const config = linkedRunParityConfig(
  process.env.CATALOG_LINKED_RUN_PARITY_PG_URL,
  process.env.CATALOG_LINKED_RUN_PARITY_MARKER,
  process.env.CATALOG_LINKED_RUN_PARITY_BINARY,
);
const tables = {
  jobsTable: "catalog_source_observation_integration_durable_jobs",
  eventsTable: "catalog_source_observation_integration_job_events",
};
const context: EventStoreContext = {
  tenantId: createId("tnt"),
  audit: { forAccountId: createId("acc"), performedByUserId: createId("usr") },
};
const otherTenant = { ...context, tenantId: createId("tnt") };
const otherAccount = { ...context, audit: { ...context.audit, forAccountId: createId("acc") } };
const otherUser = { ...context, audit: { ...context.audit, performedByUserId: createId("usr") } };
const mark = "1".repeat(64);
const safe = `postgres://${databaseName}:fixture-only@127.0.0.1:38507/${databaseName}`;
const executable = resolve("fixture-binary");

function request(run: string, owner: EventStoreContext): LinkedRunRequest {
  return {
    run_id: run,
    tenant: owner.tenantId,
    account: owner.audit.forAccountId,
    user: owner.audit.performedByUserId,
  };
}

describe("Catalog linked-run parity admission", () => {
  it("opts out only with no settings and refuses unsafe or incomplete targets", () => {
    expect(linkedRunParityConfig()).toBeUndefined();
    expect(linkedRunParityConfig(safe, mark, executable)).toEqual({ url: safe, marker: mark, executable });
    for (const url of [
      safe.replace("127.0.0.1", "localhost"),
      safe.replace("127.0.0.1", "192.0.2.1"),
      safe.replace("38507", "5432"),
      safe.replace("38507", "65536"),
      safe.replace(`/${databaseName}`, "/postgres"),
      safe + "?sslmode=require",
    ])
      expect(() => linkedRunParityConfig(url, mark, executable)).toThrow("IPv4 loopback");
    expect(() => linkedRunParityConfig(safe, mark)).toThrow("complete");
    expect(() => linkedRunParityConfig(safe, "short", executable)).toThrow("complete");
  });

  it("refuses a changed statement or actor, even when a probe supplies the right parent", () => {
    const target = request("run-ready", context);
    const sql = readFileSync(
      new URL("../read-model/sync-run-status-native/src/linked-run.sql", import.meta.url),
      "utf8",
    );
    const params = [
      target.run_id,
      target.tenant,
      target.account,
      target.user,
      OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE,
    ];
    expect(admitLinkedRunFrame({ sql, params }, target)).toEqual({ sql, params });
    expect(() => admitLinkedRunFrame({ sql: sql + "; SELECT 1", params }, target)).toThrow("statement");
    expect(() => admitLinkedRunFrame({ sql, params }, request(target.run_id, otherTenant))).toThrow("binding");
    expect(() => admitLinkedRunFrame({ sql, params }, request(target.run_id, otherAccount))).toThrow("binding");
    expect(() => admitLinkedRunFrame({ sql, params }, request(target.run_id, otherUser))).toThrow("binding");
  });

  it("requires the external identity marker, correct major, and an empty target schema", async () => {
    const identity = { role: databaseName, major: 18, marked: true, empty: true };
    for (const observed of [
      { ...identity, role: "different" },
      { ...identity, major: 17 },
      { ...identity, marked: false },
      { ...identity, empty: false },
    ]) {
      const query = vi.fn().mockResolvedValue({ rows: [observed] });
      await expect(assertLinkedRunParityDatabase({ query }, mark)).rejects.toThrow("unbound or nonempty");
      expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("pg_catalog.pg_database"), [
        databaseName,
        `catalog-linked-run-parity:${mark}`,
      ]);
    }
    const query = vi.fn().mockResolvedValue({ rows: [identity] });
    await expect(assertLinkedRunParityDatabase({ query }, mark)).resolves.toBeUndefined();
  });
});

type JobSeed = Readonly<{
  id: string;
  kind: string;
  status: "queued" | "running" | "completed" | "failed";
  payload: object;
  phase: string;
  result?: object;
  error?: string;
  owner?: EventStoreContext;
}>;

async function seedJob(db: PgQueryable, seed: JobSeed) {
  await db.query(
    `INSERT INTO catalog_source_observation_integration_durable_jobs
       (job_id, job_kind, status, payload, progress, result, error_message, event_context, created_at, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8::jsonb, now(), now())`,
    [
      seed.id,
      seed.kind,
      seed.status,
      JSON.stringify(seed.payload),
      JSON.stringify({ phase: seed.phase, completed: 0, total: 1 }),
      seed.result ? JSON.stringify(seed.result) : null,
      seed.error ?? null,
      JSON.stringify(seed.owner ?? context),
    ],
  );
}

function link(
  childJobId: string,
  syncRunLinkState: CatalogSyncRunChildJobLink["syncRunLinkState"] = "attached-to-child-payload",
) {
  return { childJobId, syncRunLinkState };
}

async function seedRun(
  db: PgQueryable,
  id: string,
  childJobs: readonly ReturnType<typeof link>[],
  options: { selected?: number; result?: object; error?: string } = {},
) {
  return seedJob(db, {
    id,
    kind: "catalog-sync-scope",
    status: "completed",
    payload: { selectedUnits: Array.from({ length: options.selected ?? childJobs.length }, () => ({})), scope: {} },
    phase: "completed",
    result: options.result ?? { childJobs },
    ...(options.error === undefined ? {} : { error: options.error }),
  });
}

async function incumbentDiagnostic(
  getCatalogSyncRun: Parameters<typeof createScopeSyncBatchWorker>[0]["getCatalogSyncRun"],
  syncRunId: string,
) {
  const scopeRecordId = "synthetic-scope";
  const scope = {
    scopeVersion: "catalog-sync-scope-v2",
    productDomain: "pokemon",
    reference: { kind: "expansion", scopeRecordId },
  } as const;
  const recordTerminal = vi.fn<ScopeSyncBatchWorkerRepository["recordTerminal"]>();
  const enqueueCatalogSyncRun = vi.fn().mockRejectedValue(new Error("unexpected enqueue"));
  const worker = createScopeSyncBatchWorker({
    repository: {
      claimNext: vi
        .fn()
        .mockResolvedValueOnce({
          batchId: "synthetic-batch",
          scopeRecordId,
          state: "running",
          syncRunId,
          budget: { maxScopesPerTurn: 1 },
          context,
          plan: { scope },
        })
        .mockResolvedValueOnce(null),
      recordRunning: vi.fn(),
      recordTerminal,
    },
    enqueueCatalogSyncRun,
    getCatalogSyncRun,
  });
  await worker.processNext({ claimOwnerId: "fixture-worker", claimTtlMs: 30_000 });
  expect(enqueueCatalogSyncRun).not.toHaveBeenCalled();
  expect(recordTerminal).toHaveBeenCalledOnce();
  expect(recordTerminal).toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
  return recordTerminal.mock.calls[0]![0].errorMessage;
}

describe.skipIf(!config)("Catalog linked-run disposable PostgreSQL parity", () => {
  it("matches the incumbent owned read and fails closed on corrupt linked-run snapshots", async () => {
    if (!config) throw new Error("Linked-run parity opt-in is missing.");
    const pools = createMultiContextTestPools({ catalog: config.url });
    try {
      const db = await pools.catalog.connect();
      try {
        await assertLinkedRunParityDatabase(db, config.marker);
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        try {
          const lock = await db.query("SELECT pg_try_advisory_xact_lock(94, 441813) AS held");
          expect(lock.rows).toEqual([{ held: true }]);
          await assertLinkedRunParityDatabase(db, config.marker);
          await db.query("CREATE SCHEMA catalog_linked_run_parity");
          await db.query("SET LOCAL search_path = catalog_linked_run_parity, pg_catalog");
          await db.query("SET LOCAL statement_timeout = '3s'");
          await db.query(durableJobSchemaSql(tables));
          const integrationJobStore: SourceObservationIntegrationJobStore = createPostgresDurableJobStore(db, tables);
          const catalogSyncRunStore: CatalogSyncRunJobStore = createPostgresDurableJobStore(db, tables);
          const incumbent = createCatalogScopeSyncStateRuntime({
            deps: {
              db,
              eventStore: createPostgresEventStore({ pool: pools.catalog }),
              checkpointStore: createPostgresProjectionStore({ db }),
            },
            profileVersions: staticCatalogProviderIntegrationProfileVersions,
            rolloutControlPolicy: createCatalogIntegrationRolloutControlPolicy(),
            providerAdapterRegistry: new ProviderAdapterRegistry([]),
            integrationJobStore,
            catalogSyncRunStore,
          }).services.getCatalogSyncRun;
          const payload = { action: "import", scope: {} };
          await seedJob(db, { id: "ready", kind: "import", status: "completed", payload, phase: "completed" });
          await seedJob(db, {
            id: "extension",
            kind: "extension-set-names",
            status: "running",
            payload: { action: "import", scope: { execution: "extension-set-names" } },
            phase: "waiting-for-extension",
          });
          await seedJob(db, {
            id: "cancelled",
            kind: "import",
            status: "failed",
            payload,
            phase: "completed",
            error: OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE,
          });
          await seedJob(db, {
            id: "partial",
            kind: "import",
            status: "completed",
            payload,
            phase: "completed",
            result: { failed: 1 },
          });
          await seedJob(db, {
            id: "other-actor-settled",
            kind: "import",
            status: "completed",
            payload,
            phase: "completed",
            error: "extension-unavailable",
            owner: otherUser,
          });
          await seedRun(db, "run-ready", [link("ready")]);
          await seedRun(db, "run-incomplete-fanout", [], { selected: 1 });
          await seedRun(db, "run-missing-child", [link("pruned")]);
          await seedRun(db, "run-extension", [link("extension")]);
          await seedRun(db, "run-cancelled", [link("cancelled")]);
          await seedRun(db, "run-partial", [link("partial")]);
          await seedRun(db, "run-reused", [
            link("other-actor-settled", "reused-settled-child-job"),
            link("pruned", "reused-settled-child-job"),
          ]);
          const cases: readonly [string, EventStoreContext, CatalogSyncRunOperatorStatus | null][] = [
            ["run-ready", context, "completed"],
            ["run-incomplete-fanout", context, "queued"],
            ["run-missing-child", context, "queued"],
            ["run-extension", context, "running"],
            ["run-cancelled", context, "cancelled"],
            ["run-partial", context, "partial"],
            ["run-reused", context, "completed"],
            ["run-ready", otherTenant, null],
            ["run-ready", otherAccount, null],
            ["run-ready", otherUser, null],
            ["ready", context, null],
            ["not-found", context, null],
          ];
          for (const [run, owner, status] of cases) {
            const ts = await incumbent({ syncRunId: run, context: owner });
            const expected = ts && { runId: ts.syncRunId, status: ts.status };
            expect(expected, run).toEqual(status && { runId: run, status });
            const supportDiagnostic =
              status === "partial" || status === "cancelled" ? await incumbentDiagnostic(incumbent, run) : null;
            expect(await observeNativeLinkedRun(db, config.executable, request(run, owner)), run).toEqual(
              expected && { ...expected, supportDiagnostic },
            );
          }
          const rawMarker = "SYNTHETIC_PROVIDER_DETAIL";
          await seedJob(db, {
            id: "partial-scrydex",
            kind: "import",
            status: "completed",
            payload,
            phase: "completed",
            error: rawMarker,
            result: {
              failed: 2,
              outcomes: [
                { status: "imported", reason: "MTGJSON request failed with HTTP 500." },
                { status: "failed", reason: `MTGJSON request failed with HTTP 503. ${rawMarker}` },
                {
                  status: "failed",
                  reason: `Catalog provider 'scrydex' source observation normalization failed at normalizedObservation.fields.setName.0: ${rawMarker}`,
                },
              ],
            },
          });
          const diagnosticLink = {
            ...link("partial-scrydex"),
            providerKey: "scrydex",
            unitKey: "scrydex:lorcana:single-card:source-observation-import",
            errorMessage: rawMarker,
          };
          const classified = "source-observation-normalization-failed: normalizedObservation.fields.setName";
          await seedRun(db, "run-diagnostic", [diagnosticLink], { error: rawMarker });
          expect(await incumbentDiagnostic(incumbent, "run-diagnostic")).toBe(classified);
          expect(await observeNativeLinkedRun(db, config.executable, request("run-diagnostic", context))).toEqual({
            runId: "run-diagnostic",
            status: "partial",
            supportDiagnostic: classified,
          });
          // A settled reuse proves status, not authority to read another actor's error.
          await seedRun(db, "run-diagnostic-with-foreign-reuse", [
            link("other-actor-settled", "reused-settled-child-job"),
            diagnosticLink,
          ]);
          expect(
            await observeNativeLinkedRun(db, config.executable, request("run-diagnostic-with-foreign-reuse", context)),
          ).toEqual({
            runId: "run-diagnostic-with-foreign-reuse",
            status: "partial",
            supportDiagnostic: classified,
          });
          await seedRun(db, "run-corrupt-links", [], { result: { childJobs: {} } });
          expect(await observeNativeLinkedRun(db, config.executable, request("run-corrupt-links", context))).toEqual({
            error: "invalid-snapshot",
          });
          // The legacy reader trusts persisted links. A corrupt cross-actor
          // active link is not a native completion, unlike trusted settled reuse.
          await seedRun(db, "run-foreign-active-link", [link("other-actor-settled", "reused-active-child-job")]);
          expect(
            await observeNativeLinkedRun(db, config.executable, request("run-foreign-active-link", context)),
          ).toEqual({
            runId: "run-foreign-active-link",
            status: "queued",
            supportDiagnostic: null,
          });
        } finally {
          await db.query("ROLLBACK");
        }
      } finally {
        db.release();
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  }, 40_000);
});
