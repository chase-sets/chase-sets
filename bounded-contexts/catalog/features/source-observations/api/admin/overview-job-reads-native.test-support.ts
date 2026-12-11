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

export function readIncumbent(input: JobReadFixture) {
  return readIncumbentWithCapability(input);
}

export async function readIncumbentWithCapability(input: JobReadFixture, database?: PgQueryable) {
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
        return { rows: Array.from(input.rows) as unknown as Row[] };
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
    setNames: input.extensions ? {} : undefined,
  } as unknown as SourceObservationIntegrationJobRuntimeDeps);
  const { listActiveIntegrationJobSnapshot, listRecentIntegrationJobs } = services;
  if (input.active && !listActiveIntegrationJobSnapshot) {
    throw new Error("Missing incumbent active-snapshot service.");
  }
  const body =
    input.active && listActiveIntegrationJobSnapshot
      ? await listActiveIntegrationJobSnapshot({ context })
      : await listRecentIntegrationJobs({ context });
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
