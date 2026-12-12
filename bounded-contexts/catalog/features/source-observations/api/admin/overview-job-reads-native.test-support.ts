import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import {
  createSourceObservationIntegrationJobRuntime,
  type SourceObservationIntegrationJobRuntimeDeps,
} from "../source-observation-integration-job-runtime";
import {
  OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE,
  type BulkSourceObservationProgress,
  type SourceObservationIntegrationJob,
  type SourceObservationIntegrationJobPayload,
  type SourceObservationIntegrationJobResult,
} from "../source-observation-runtime-contracts";

const owner = ["tnt_fixture", "acc_fixture", "usr_fixture"] as const;
const context = { tenantId: owner[0], audit: { forAccountId: owner[1], performedByUserId: owner[2] } };
const at = "2026-06-25T12:00:00.000Z";
const fixturesAt = Date.parse(at);
const expired = "2000-01-01T00:00:00.000Z";
const unexpired = "2099-01-01T00:00:00.000Z";

function row(jobId: string, override: Record<string, unknown> = {}) {
  return {
    job_id: jobId,
    job_kind: "import",
    status: "queued",
    payload: { action: "import", scope: { provider: "\uFEFFscrydex ", productId: " \u0085id\u0085 " } },
    progress: { phase: "queued", completed: 0, total: 3, currentName: null, status: null },
    result: null,
    error_message: null,
    event_context: context,
    claim_owner_id: "hidden-worker",
    claimed_until: null,
    attempt_count: 2,
    next_eligible_at: at,
    created_at: at,
    started_at: null,
    completed_at: null,
    updated_at: at,
    ...override,
  };
}

function fixture(active: boolean, extensions: boolean, rows: readonly ReturnType<typeof row>[]) {
  return { active, extensions, owner, nowMs: fixturesAt, rows };
}

export const jobReadCases = [
  fixture(false, true, [
    row("latest", { status: "running", claimed_until: unexpired }),
    row("stale", { status: "running", claimed_until: expired }),
    row("foreign-tenant", { event_context: { ...context, tenantId: "foreign" } }),
    row("foreign-account", { event_context: { ...context, audit: { ...context.audit, forAccountId: "foreign" } } }),
    row("foreign-actor", { event_context: { ...context, audit: { ...context.audit, performedByUserId: "foreign" } } }),
    row("missing-owner", { event_context: null }),
    row("cancelled", { status: "failed", error_message: OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE }),
    row("partial", { status: "completed", result: { failed: 1, outcomes: [] } }),
    row("legacy-json", {
      payload: JSON.stringify({ action: "reapply", reapplyProfileMode: "current-active-profile", scope: {} }),
      event_context: JSON.stringify(context),
    }),
    row("extension", {
      job_kind: "extension-sealed-products",
      status: "running",
      payload: {
        action: "reapply",
        scope: { execution: "extension-sealed-products", setName: "  Keep exactly  " },
        syncRunId: "fixture-run",
        profileSnapshot: { profileKey: "fixture-profile" },
      },
      progress: { phase: "waiting-for-extension" },
    }),
  ]),
  fixture(true, false, [
    row("foreign-first", { event_context: { ...context, tenantId: "foreign" } }),
    ...Array.from({ length: 50 }, (_, index) => row(`same-created-${String(index).padStart(2, "0")}`)),
  ]),
  fixture(true, false, [row("only")]),
  fixture(false, false, []),
] as const;

export type Statement = { sql: string; values: readonly unknown[] };
export type JobReadFixture = (typeof jobReadCases)[number];

export const jobDetailRows = [
  ...jobReadCases[0].rows,
  row("detail/%+"),
  row("owned-sync-parent", { job_kind: "catalog-sync-scope", payload: { scope: {} } }),
  row("set-names", {
    job_kind: "extension-set-names",
    payload: { action: "import", scope: { execution: "extension-set-names", setName: "  Trim only this  " } },
  }),
] as const;

export const jobDetailCases = [
  ["detail/%+", false, true, "queued"],
  ["legacy-json", false, true, "queued"],
  ["stale", false, true, "stale"],
  ["extension", true, true, "running"],
  ["set-names", true, true, "queued"],
  ["extension", false, true, null],
  ["set-names", false, true, null],
  ["owned-sync-parent", true, true, null],
  ["foreign-tenant", true, true, null],
  ["foreign-account", true, true, null],
  ["foreign-actor", true, true, null],
  ["missing-owner", true, true, null],
  ["absent", true, false, null],
] as const;

export function detailInput(jobId: string, extensions: boolean) {
  return { active: false, extensions, owner, nowMs: fixturesAt, jobId };
}

export function readIncumbent(input: JobReadFixture) {
  return readIncumbentWithCapability(input);
}

export async function readIncumbentWithCapability(input: JobReadFixture, database?: PgQueryable) {
  return withIncumbentRead(input.rows, input.extensions, database, async (services) => {
    const { listActiveIntegrationJobSnapshot, listRecentIntegrationJobs } = services;
    if (input.active && !listActiveIntegrationJobSnapshot) {
      throw new Error("Missing incumbent active-snapshot service.");
    }
    return input.active && listActiveIntegrationJobSnapshot
      ? listActiveIntegrationJobSnapshot({ context })
      : listRecentIntegrationJobs({ context });
  });
}

export function readIncumbentDetailWithCapability(
  input: ReturnType<typeof detailInput>,
  rows: readonly Record<string, unknown>[],
  database?: PgQueryable,
) {
  return withIncumbentRead(rows, input.extensions, database, (services) =>
    services.getIntegrationJob(input.jobId, context),
  );
}

async function withIncumbentRead<T>(
  rows: readonly Record<string, unknown>[],
  extensions: boolean,
  database: PgQueryable | undefined,
  read: (services: ReturnType<typeof createSourceObservationIntegrationJobRuntime>["services"]) => Promise<T>,
) {
  let statement: Statement | undefined;
  const integrationJobStore = createPostgresDurableJobStore<
    SourceObservationIntegrationJobPayload,
    BulkSourceObservationProgress,
    SourceObservationIntegrationJobResult,
    SourceObservationIntegrationJob
  >(
    {
      query: async <Row = Record<string, unknown>>(sql: string, values: readonly unknown[] = []) => {
        if (statement) throw new Error("Expected one durable-job SELECT.");
        statement = { sql, values };
        if (database) return database.query<Row>(sql, values);
        return { rows: Array.from(rows) as unknown as Row[] };
      },
    },
    {
      jobsTable: "catalog_source_observation_integration_durable_jobs",
      eventsTable: "catalog_source_observation_integration_job_events",
    },
  );

  // Only the incumbent read facet is installed. The optional query capability
  // belongs to the disposable test, never to this helper or its input.
  const { services } = createSourceObservationIntegrationJobRuntime({
    integrationJobStore,
    promotionReapply: {},
    scopeSyncState: {},
    providerImport: {},
    setNames: extensions ? {} : undefined,
  } as unknown as SourceObservationIntegrationJobRuntimeDeps);
  const body = await read(services);
  if (!statement) throw new Error("Missing incumbent durable-job SELECT.");
  return { statement, body };
}

export function canonicalJobRead(receipt: { statement: Statement; body: unknown }) {
  return {
    statement: {
      sql: receipt.statement.sql.replace(/\s+/g, " ").trim(),
      values: receipt.statement.values,
    },
    // Undefined optional scope fields are omitted at the HTTP wire boundary.
    body: JSON.parse(JSON.stringify(receipt.body)) as unknown,
  };
}
