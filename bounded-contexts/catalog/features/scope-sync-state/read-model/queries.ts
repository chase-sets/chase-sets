import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { deriveCatalogScopeSyncUnitState, type CatalogScopeSyncUnitObservedStatus } from "../domain/state";
import { catalogIsoUtcListSql } from "../../../support/runtime-support/iso-utc-timestamp";

export type CatalogScopeSyncUnitStateUpsertInput = Readonly<{
  scopeKey: string;
  providerKey: string;
  unitKey: string;
  productDomain: string;
  productForm: string | null;
  languageCode: string | null;
  referenceKind: string | null;
  scopeRecordId: string | null;
  displayName: string;
  role: string;
  requirement: string;
  childExecutionScope: Readonly<Record<string, string>>;
  status: CatalogScopeSyncUnitObservedStatus;
  syncRunId: string | null;
  jobId: string | null;
  operatorStatus: string | null;
  observedCount?: number | null;
  changedCount?: number | null;
  requestedCount?: number | null;
  failedCount?: number | null;
  errorMessage: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  updatedAt: string;
}>;

export type CatalogScopeSyncUnitStateRow = Readonly<{
  scope_key: string;
  provider_key: string;
  unit_key: string;
  product_domain: string;
  product_form: string | null;
  language_code: string | null;
  reference_kind: string | null;
  scope_record_id: string | null;
  display_name: string;
  role: string;
  requirement: string;
  child_execution_scope: unknown;
  state: string;
  last_sync_run_id: string | null;
  last_job_id: string | null;
  last_operator_status: string | null;
  observed_count: number | null;
  changed_count: number | null;
  requested_count: number | null;
  failed_count: number | null;
  error_message: string | null;
  last_started_at: string | null;
  last_completed_at: string | null;
  updated_at: string;
}>;

// One provider unit's durable sync state within a scope, projected from
// `CatalogScopeSyncUnitStateRow`. This is what survives across runs: a fresh
// `enqueueCatalogSyncRun` reads it back to decide whether a unit can fast
// -forward, and the scope page reads it to render state that outlives any
// single in-flight run.
export async function upsertCatalogScopeSyncUnitState(
  db: PgQueryable,
  input: CatalogScopeSyncUnitStateUpsertInput,
): Promise<void> {
  const state = deriveCatalogScopeSyncUnitState(input.status);

  await db.query(
    `INSERT INTO catalog_scope_sync_state (
       scope_key,
       provider_key,
       unit_key,
       product_domain,
       product_form,
       language_code,
       reference_kind,
       scope_record_id,
       display_name,
       role,
       requirement,
       child_execution_scope,
       state,
       last_sync_run_id,
       last_job_id,
       last_operator_status,
       observed_count,
       changed_count,
       requested_count,
       failed_count,
       error_message,
       last_started_at,
       last_completed_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22::timestamptz, $23::timestamptz, $24::timestamptz)
     ON CONFLICT (scope_key, provider_key, unit_key) DO UPDATE SET
       product_domain = EXCLUDED.product_domain,
       product_form = EXCLUDED.product_form,
       language_code = EXCLUDED.language_code,
       reference_kind = EXCLUDED.reference_kind,
       scope_record_id = EXCLUDED.scope_record_id,
       display_name = EXCLUDED.display_name,
       role = EXCLUDED.role,
       requirement = EXCLUDED.requirement,
       child_execution_scope = EXCLUDED.child_execution_scope,
       state = EXCLUDED.state,
       last_sync_run_id = EXCLUDED.last_sync_run_id,
       last_job_id = EXCLUDED.last_job_id,
       last_operator_status = EXCLUDED.last_operator_status,
       observed_count = COALESCE(EXCLUDED.observed_count, catalog_scope_sync_state.observed_count),
       changed_count = COALESCE(EXCLUDED.changed_count, catalog_scope_sync_state.changed_count),
       requested_count = COALESCE(EXCLUDED.requested_count, catalog_scope_sync_state.requested_count),
       failed_count = COALESCE(EXCLUDED.failed_count, catalog_scope_sync_state.failed_count),
       error_message = EXCLUDED.error_message,
       last_started_at = COALESCE(EXCLUDED.last_started_at, catalog_scope_sync_state.last_started_at),
       last_completed_at = COALESCE(EXCLUDED.last_completed_at, catalog_scope_sync_state.last_completed_at),
       updated_at = EXCLUDED.updated_at`,
    [
      input.scopeKey,
      input.providerKey,
      input.unitKey,
      input.productDomain,
      input.productForm,
      input.languageCode,
      input.referenceKind,
      input.scopeRecordId,
      input.displayName,
      input.role,
      input.requirement,
      JSON.stringify(input.childExecutionScope),
      state,
      input.syncRunId,
      input.jobId,
      input.operatorStatus,
      input.observedCount ?? null,
      input.changedCount ?? null,
      input.requestedCount ?? null,
      input.failedCount ?? null,
      input.errorMessage,
      input.startedAt ?? null,
      input.completedAt ?? null,
      input.updatedAt,
    ],
  );
}

export async function failCatalogScopeSyncUnitsLinkedToJob(
  db: PgQueryable,
  input: Pick<
    CatalogScopeSyncUnitStateUpsertInput,
    | "observedCount"
    | "changedCount"
    | "requestedCount"
    | "failedCount"
    | "errorMessage"
    | "startedAt"
    | "completedAt"
    | "updatedAt"
  > & { jobId: string },
): Promise<boolean> {
  const result = await db.query(
    `UPDATE catalog_scope_sync_state
     SET state = $2,
         last_operator_status = 'failed',
         error_message = $3,
         observed_count = COALESCE($4, observed_count),
         changed_count = COALESCE($5, changed_count),
         requested_count = COALESCE($6, requested_count),
         failed_count = COALESCE($7, failed_count),
         last_started_at = COALESCE($8::timestamptz, last_started_at),
         last_completed_at = COALESCE($9::timestamptz, last_completed_at),
         updated_at = $10::timestamptz
     WHERE last_job_id = $1`,
    [
      input.jobId,
      deriveCatalogScopeSyncUnitState("failed"),
      input.errorMessage,
      input.observedCount ?? null,
      input.changedCount ?? null,
      input.requestedCount ?? null,
      input.failedCount ?? null,
      input.startedAt ?? null,
      input.completedAt ?? null,
      input.updatedAt,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function listCatalogScopeSyncState(
  db: PgQueryable,
  scopeKey: string,
): Promise<readonly CatalogScopeSyncUnitStateRow[]> {
  const result = await db.query<CatalogScopeSyncUnitStateRow>(
    catalogIsoUtcListSql(
      `SELECT *
     FROM catalog_scope_sync_state
     WHERE scope_key = $1
     ORDER BY provider_key ASC, unit_key ASC`,
      "last_started_at",
      "last_completed_at",
      "updated_at",
    ),
    [scopeKey],
  );

  return result.rows;
}

/** The durable unit states under these keys, latest first, and whether the job each one points at is still there and completed. */
export async function listCatalogScopeSyncUnitCompletion(
  db: PgQueryable,
  scopeKeys: readonly string[],
): Promise<
  readonly (Pick<
    CatalogScopeSyncUnitStateRow,
    "scope_key" | "provider_key" | "unit_key" | "child_execution_scope" | "state"
  > &
    Readonly<{ job_completed: boolean }>)[]
> {
  const result = await db.query<
    Pick<
      CatalogScopeSyncUnitStateRow,
      "scope_key" | "provider_key" | "unit_key" | "child_execution_scope" | "state"
    > & { job_completed: boolean }
  >(
    `SELECT state.scope_key, state.provider_key, state.unit_key, state.child_execution_scope, state.state,
            COALESCE(job.status = 'completed', false) AS job_completed
     FROM catalog_scope_sync_state state
     LEFT JOIN catalog_source_observation_integration_durable_jobs job ON job.job_id = state.last_job_id
     WHERE state.scope_key = ANY($1::text[])
     ORDER BY state.updated_at DESC`,
    [scopeKeys],
  );
  return result.rows;
}

/** A provider unit's latest durable state under any of these keys. */
export async function readCatalogScopeSyncUnitState(
  db: PgQueryable,
  input: Readonly<{ scopeKeys: readonly string[]; providerKey: string; unitKey: string }>,
): Promise<CatalogScopeSyncUnitStateRow | null> {
  const result = await db.query<CatalogScopeSyncUnitStateRow>(
    catalogIsoUtcListSql(
      `SELECT *
     FROM catalog_scope_sync_state
     WHERE scope_key = ANY($1::text[])
       AND provider_key = $2
       AND unit_key = $3
     ORDER BY catalog_scope_sync_state.updated_at DESC
     LIMIT 1`,
      "last_started_at",
      "last_completed_at",
      "updated_at",
    ),
    [input.scopeKeys, input.providerKey, input.unitKey],
  );

  return result.rows[0] ?? null;
}
