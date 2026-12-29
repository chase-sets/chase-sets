import type { PgQueryable } from "@chase-sets/event-core-postgres";

export type PolicyDocumentRow = Readonly<{
  document_id: string;
  policy_key: string;
  context_name: string;
  schema_summary: string;
  status: string;
  value: unknown;
  effective_from: string;
  effective_until: string | null;
  created_at: string;
  updated_at: string;
  history?: readonly PolicyDocumentHistoryRow[];
}>;

export type PolicyDocumentHistoryRow = Readonly<{
  history_id: string;
  event_id: string;
  document_id: string;
  policy_key: string;
  event_type: string;
  actor_user_id: string;
  status: string;
  value: unknown;
  effective_from: string;
  effective_until: string | null;
  recorded_at: string;
}>;

export type PolicyRegistryRow = Readonly<{
  policy_key: string;
  context_name: string;
  schema_summary: string;
  status: string;
  value: unknown;
  effective_from: string;
  effective_until: string | null;
  updated_at: string;
}>;

type DatabaseTimestamp = string | Date;

type ActivePolicyDocumentDatabaseRow = Omit<
  PolicyDocumentRow,
  "effective_from" | "effective_until" | "created_at" | "updated_at"
> &
  Readonly<{
    effective_from: DatabaseTimestamp;
    effective_until: DatabaseTimestamp | null;
    created_at: DatabaseTimestamp;
    updated_at: DatabaseTimestamp;
    stream_version: string;
  }>;

export type PolicyDocumentWindowCheck = Readonly<{
  policyKey: string;
  effectiveFrom: string;
  effectiveUntil: string | null;
  excludeDocumentId?: string | null;
}>;

const policyDocumentColumns = `
    document_id,
    policy_key,
    context_name,
    schema_summary,
    status,
    value,
    effective_from,
    effective_until,
    created_at,
    updated_at
`;

function timestampToIso(value: DatabaseTimestamp): string {
  return value instanceof Date ? value.toISOString() : value;
}

function optionalTimestampToIso(value: DatabaseTimestamp | null): string | null {
  return value === null ? null : timestampToIso(value);
}

/** The driver gives a `timestamptz` as a `Date`. A policy command takes text only. */
function withIsoTimes<Row extends Pick<PolicyRegistryRow, "effective_from" | "effective_until" | "updated_at">>(
  row: Row,
): Row {
  return {
    ...row,
    effective_from: timestampToIso(row.effective_from),
    effective_until: optionalTimestampToIso(row.effective_until),
    updated_at: timestampToIso(row.updated_at),
  };
}

function normalizeActivePolicyDocumentRow(
  row: ActivePolicyDocumentDatabaseRow,
): PolicyDocumentRow & Readonly<{ stream_version: string }> {
  return {
    ...row,
    effective_from: timestampToIso(row.effective_from),
    effective_until: optionalTimestampToIso(row.effective_until),
    created_at: timestampToIso(row.created_at),
    updated_at: timestampToIso(row.updated_at),
  };
}

/**
 * Loads every `active` document row for a policy key -- the resolver's
 * candidate set. Ordered so the resolver can pick the first row whose window
 * covers the requested instant.
 */
export async function listActivePolicyDocuments(db: PgQueryable, policyKey: string) {
  const result = await db.query<ActivePolicyDocumentDatabaseRow>(
    `SELECT ${policyDocumentColumns}, stream_version::text FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC`,
    [policyKey],
  );

  return result.rows.map(normalizeActivePolicyDocumentRow);
}

export type ActivePolicyWindow = Readonly<{
  documentId: string;
  value: unknown;
  effectiveFrom: string;
  effectiveUntil: string | null;
  streamVersion: number;
}>;

/**
 * The policy's active documents, and how many of its recorded revisions were active. That count only grows, and it
 * grows with every document put in force. Both come from one statement, so they describe the same moment.
 */
export async function readActivePolicyWindows(
  db: PgQueryable,
  policyKey: string,
): Promise<Readonly<{ activeRevisions: string; windows: readonly ActivePolicyWindow[] }>> {
  const result = await db.query<
    Readonly<{
      active_revisions: string;
      document_id: string | null;
      value: unknown;
      effective_from: DatabaseTimestamp;
      effective_until: DatabaseTimestamp | null;
      stream_version: string;
    }>
  >(
    `SELECT revisions.active_revisions, document.document_id, document.value, document.effective_from,
            document.effective_until, document.stream_version::text
     FROM (
       SELECT count(*)::text AS active_revisions
       FROM platform_policy_document_history
       WHERE policy_key = $1 AND status = 'active'
     ) AS revisions
     LEFT JOIN platform_policy_documents AS document
       ON document.policy_key = $1 AND document.status = 'active'`,
    [policyKey],
  );
  return {
    activeRevisions: result.rows[0]?.active_revisions ?? "0",
    windows: result.rows.flatMap((row) =>
      row.document_id === null
        ? []
        : [
            {
              documentId: row.document_id,
              value: row.value,
              effectiveFrom: timestampToIso(row.effective_from),
              effectiveUntil: optionalTimestampToIso(row.effective_until),
              streamVersion: Number(row.stream_version),
            },
          ],
    ),
  };
}

export async function getPolicyDocument(db: PgQueryable, documentId: string) {
  const result = await db.query<PolicyDocumentRow>(
    `SELECT ${policyDocumentColumns} FROM platform_policy_documents
     WHERE document_id = $1`,
    [documentId],
  );
  const document = result.rows[0];
  if (!document) {
    return null;
  }

  return {
    ...withIsoTimes(document),
    created_at: timestampToIso(document.created_at),
    history: await listPolicyDocumentHistory(db, documentId),
  };
}

export async function listPolicyDocumentHistory(db: PgQueryable, documentId: string) {
  const result = await db.query<PolicyDocumentHistoryRow>(
    `SELECT
       history_id::text AS history_id,
       event_id,
       document_id,
       policy_key,
       event_type,
       actor_user_id,
       status,
       value,
       effective_from,
       effective_until,
       recorded_at
     FROM platform_policy_document_history
     WHERE document_id = $1
     ORDER BY recorded_at DESC, platform_policy_document_history.history_id DESC`,
    [documentId],
  );

  return result.rows.map((row) => ({
    ...row,
    effective_from: timestampToIso(row.effective_from),
    effective_until: optionalTimestampToIso(row.effective_until),
    recorded_at: timestampToIso(row.recorded_at),
  }));
}

export async function findOverlappingActivePolicyDocument(db: PgQueryable, params: PolicyDocumentWindowCheck) {
  const result = await db.query<{ document_id: string }>(
    `SELECT document_id
     FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND ($4::text IS NULL OR document_id <> $4)
       AND tstzrange(effective_from, COALESCE(effective_until, 'infinity'::timestamptz), '[)')
         && tstzrange($2::timestamptz, COALESCE($3::timestamptz, 'infinity'::timestamptz), '[)')
     LIMIT 1`,
    [params.policyKey, params.effectiveFrom, params.effectiveUntil, params.excludeDocumentId ?? null],
  );

  return result.rows[0] ?? null;
}

/**
 * The registry read model: one row per declared policy key, derived from
 * whatever documents have actually been written -- not a separately
 * authored catalog. This scopes to the calling context's own database,
 * matching how each context owns its own copy of these tables.
 */
export async function listPolicyRegistry(db: PgQueryable) {
  const result = await db.query<PolicyRegistryRow>(
    `SELECT DISTINCT ON (policy_key)
       policy_key,
       context_name,
       schema_summary,
       status,
       value,
       effective_from,
       effective_until,
       updated_at
     FROM platform_policy_documents
     ORDER BY policy_key, effective_from DESC, updated_at DESC`,
  );

  return result.rows.map(withIsoTimes);
}
