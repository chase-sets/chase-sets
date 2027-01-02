import { createHash } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import type { ProviderScopeObservationKind } from "./discovery-targets";
import type { ProviderRefreshCadenceConfig } from "./provider-refresh-cadence";

export type ProviderRefreshRunStatus = "succeeded" | "failed" | "skipped-no-targets";

export type ProviderRefreshScheduleRecord = Readonly<{
  providerKey: string;
  scheduleEnabled: boolean;
  manualOnly: boolean;
  creditAware: boolean;
  intervalMs: number;
  paused: boolean;
  pausedBy: string | null;
  pausedReason: string | null;
  pausedAt: string | null;
  nextRunAt: string | null;
  lastRunStartedAt: string | null;
  lastRunCompletedAt: string | null;
  lastRunStatus: ProviderRefreshRunStatus | null;
  lastRunObservationCount: number | null;
  lastRunError: string | null;
  lastRunTriggeredBy: string | null;
}>;

export type ProviderScopeObservationInput = Readonly<{
  providerKey: string;
  unitKey: string;
  scopeKind: ProviderScopeObservationKind;
  sourceQueryKind: string;
  languageCode: string;
  externalId: string;
  label: string;
  parents: readonly string[];
  imageUrl: string | null;
  metadata: JsonObject;
}>;

export type ProviderScopeObservationRecord = ProviderScopeObservationInput &
  Readonly<{
    scanId: string;
    scannedAt: string;
    firstObservedAt: string;
    observationHash: string;
    /** True when this scan was the first time the option was ever observed. */
    newlyObserved: boolean;
    /** True when this scan inserted the option or changed its hashed provider evidence. */
    changed: boolean;
  }>;

type ScheduleRow = Readonly<{
  provider_key: string;
  schedule_enabled: boolean;
  manual_only: boolean;
  credit_aware: boolean;
  interval_ms: string | number;
  paused: boolean;
  paused_by: string | null;
  paused_reason: string | null;
  paused_at: string | Date | null;
  next_run_at: string | Date | null;
  last_run_started_at: string | Date | null;
  last_run_completed_at: string | Date | null;
  last_run_status: ProviderRefreshRunStatus | null;
  last_run_observation_count: number | null;
  last_run_error: string | null;
  last_run_triggered_by: string | null;
}>;

// Reconcile the schedule table with the code-reviewed cadence config. Policy
// columns (enabled/manual-only/credit-aware/interval) always follow config so a
// config change lands on deploy; operator pause state and run bookkeeping are
// preserved across reconciles.
export async function reconcileProviderRefreshSchedules(
  db: PgQueryable,
  cadences: readonly ProviderRefreshCadenceConfig[],
): Promise<void> {
  for (const cadence of cadences) {
    await db.query(
      `INSERT INTO catalog_provider_refresh_schedule (
         provider_key, schedule_enabled, manual_only, credit_aware, interval_ms, paused, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, false, now())
       ON CONFLICT (provider_key) DO UPDATE SET
         schedule_enabled = EXCLUDED.schedule_enabled,
         manual_only = EXCLUDED.manual_only,
         credit_aware = EXCLUDED.credit_aware,
         interval_ms = EXCLUDED.interval_ms,
         updated_at = now()`,
      [cadence.providerKey, cadence.scheduleEnabled, cadence.manualOnly, cadence.creditAware, cadence.intervalMs],
    );
  }
}

export async function listProviderRefreshSchedules(db: PgQueryable): Promise<readonly ProviderRefreshScheduleRecord[]> {
  const result = await db.query<ScheduleRow>(
    `SELECT *
     FROM catalog_provider_refresh_schedule
     ORDER BY provider_key ASC`,
  );
  return result.rows.map(toScheduleRecord);
}

export async function getProviderRefreshSchedule(
  db: PgQueryable,
  providerKey: string,
): Promise<ProviderRefreshScheduleRecord | null> {
  const result = await db.query<ScheduleRow>(
    `SELECT * FROM catalog_provider_refresh_schedule WHERE provider_key = $1`,
    [providerKey.trim().toLowerCase()],
  );
  const row = result.rows[0];
  return row ? toScheduleRecord(row) : null;
}

export async function setProviderRefreshPaused(
  db: PgQueryable,
  input: Readonly<{ providerKey: string; paused: boolean; actor: string; reason?: string | null }>,
): Promise<ProviderRefreshScheduleRecord | null> {
  const result = await db.query<ScheduleRow>(
    `UPDATE catalog_provider_refresh_schedule
     SET paused = $2,
         paused_by = CASE WHEN $2 THEN $3 ELSE NULL END,
         paused_reason = CASE WHEN $2 THEN $4 ELSE NULL END,
         paused_at = CASE WHEN $2 THEN now() ELSE NULL END,
         updated_at = now()
     WHERE provider_key = $1
     RETURNING *`,
    [input.providerKey.trim().toLowerCase(), input.paused, input.actor, input.reason?.trim() || null],
  );
  const row = result.rows[0];
  return row ? toScheduleRecord(row) : null;
}

// Atomically claim the provider that has been due for a scheduled scan the
// longest, and no other: a scan holds the provider's whole set list in memory,
// so those that fall due together take one pass each. Advancing next_run_at
// inside the claim keeps concurrent worker replicas from double scanning the
// same provider even without an external lock: only the UPDATE that wins the
// row advances the clock, and every later claimant sees the pushed-out
// next_run_at.
export async function claimDueProviderRefreshes(
  db: PgQueryable,
  input: Readonly<{ now?: Date }> = {},
): Promise<readonly ProviderRefreshScheduleRecord[]> {
  const now = input.now ?? new Date();
  const result = await db.query<ScheduleRow>(
    `UPDATE catalog_provider_refresh_schedule
     SET next_run_at = $1::timestamptz + make_interval(secs => interval_ms / 1000.0),
         last_run_started_at = $1::timestamptz,
         updated_at = now()
     WHERE provider_key = (
       SELECT provider_key
       FROM catalog_provider_refresh_schedule
       WHERE schedule_enabled = true
         AND manual_only = false
         AND paused = false
         AND (next_run_at IS NULL OR next_run_at <= $1::timestamptz)
       ORDER BY next_run_at NULLS FIRST, provider_key
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING *`,
    [now.toISOString()],
  );
  return result.rows.map(toScheduleRecord);
}

// A run names the turn it took. When another run has taken one since, that run's outcome is
// the newer, and the older run leaves it alone.
export async function recordProviderRefreshRun(
  db: PgQueryable,
  input: Readonly<{
    providerKey: string;
    turn?: Date;
    status: ProviderRefreshRunStatus;
    observationCount: number;
    errorMessage?: string | null;
    triggeredBy: string;
    completedAt?: Date;
  }>,
): Promise<void> {
  await db.query(
    `UPDATE catalog_provider_refresh_schedule
     SET last_run_completed_at = $2,
         last_run_status = $3,
         last_run_observation_count = $4,
         last_run_error = $5,
         last_run_triggered_by = $6,
         updated_at = now()
     WHERE provider_key = $1
       AND ($7::timestamptz IS NULL OR last_run_started_at = $7::timestamptz)`,
    [
      input.providerKey.trim().toLowerCase(),
      (input.completedAt ?? new Date()).toISOString(),
      input.status,
      input.observationCount,
      input.errorMessage?.trim() || null,
      input.triggeredBy,
      input.turn?.toISOString() ?? null,
    ],
  );
}

// Upsert one scan's worth of option evidence for a provider. Returns every
// written record with `newlyObserved` marking first sight and `changed`
// marking the hash delta the mapping matcher consumes. `preserveRawIdentity`
// keeps provider text (external id, label, parents, image URL) byte-for-byte
// for producers whose identity is exact, such as operator-extension posts.
export async function upsertProviderScopeObservations(
  db: PgQueryable,
  input: Readonly<{
    scanId: string;
    scannedAt?: Date;
    observations: readonly ProviderScopeObservationInput[];
    preserveRawIdentity?: boolean;
  }>,
): Promise<readonly ProviderScopeObservationRecord[]> {
  const scannedAt = (input.scannedAt ?? new Date()).toISOString();
  const written: ProviderScopeObservationRecord[] = [];
  const normalize = input.preserveRawIdentity
    ? normalizeProviderScopeObservationKeys
    : normalizeProviderScopeObservation;

  for (const observation of input.observations) {
    const normalized = normalize(observation);
    const observationHash = hashNormalizedProviderScopeObservation(normalized);
    const result = await db.query<{
      first_observed_at: string | Date;
      inserted: boolean;
      changed: boolean;
    }>(
      `WITH prior AS (
         SELECT observation_hash
         FROM catalog_provider_scope_observations
         WHERE provider_key = $1
           AND unit_key = $2
           AND scope_kind = $3
           AND language_code = $5
           AND external_id = $6
       ), written AS (
       INSERT INTO catalog_provider_scope_observations (
         provider_key, unit_key, scope_kind, source_query_kind, language_code,
         external_id, label, parents, image_url, metadata, observation_hash,
         scan_id, scanned_at, first_observed_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11, $12, $13::timestamptz, $13::timestamptz, now())
       ON CONFLICT (provider_key, unit_key, scope_kind, language_code, external_id) DO UPDATE SET
         source_query_kind = EXCLUDED.source_query_kind,
         label = EXCLUDED.label,
         parents = EXCLUDED.parents,
         image_url = EXCLUDED.image_url,
         metadata = EXCLUDED.metadata,
         observation_hash = EXCLUDED.observation_hash,
         scan_id = EXCLUDED.scan_id,
         scanned_at = EXCLUDED.scanned_at,
         updated_at = now()
       RETURNING first_observed_at, (xmax = 0) AS inserted
       )
       SELECT first_observed_at,
              inserted,
              inserted OR COALESCE((SELECT observation_hash FROM prior), '') <> $11 AS changed
       FROM written`,
      [
        normalized.providerKey,
        normalized.unitKey,
        normalized.scopeKind,
        normalized.sourceQueryKind,
        normalized.languageCode,
        normalized.externalId,
        normalized.label,
        JSON.stringify(normalized.parents),
        normalized.imageUrl,
        JSON.stringify(normalized.metadata),
        observationHash,
        input.scanId,
        scannedAt,
      ],
    );

    const row = result.rows[0];
    written.push({
      ...normalized,
      scanId: input.scanId,
      scannedAt,
      firstObservedAt: toIsoString(row?.first_observed_at ?? scannedAt),
      observationHash,
      newlyObserved: Boolean(row?.inserted),
      changed: Boolean(row?.changed),
    });
  }

  return written;
}

export async function listProviderScopeObservations(
  db: PgQueryable,
  input: Readonly<{
    providerKey?: string | null;
    unitKey?: string | null;
    scopeKind?: ProviderScopeObservationKind | null;
    limit?: number;
  }> = {},
): Promise<readonly ProviderScopeObservationRecord[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (input.providerKey?.trim()) {
    params.push(input.providerKey.trim().toLowerCase());
    conditions.push(`provider_key = $${params.length}`);
  }
  if (input.unitKey?.trim()) {
    params.push(input.unitKey.trim().toLowerCase());
    conditions.push(`unit_key = $${params.length}`);
  }
  if (input.scopeKind?.trim()) {
    params.push(input.scopeKind.trim());
    conditions.push(`scope_kind = $${params.length}`);
  }
  params.push(Math.min(Math.max(input.limit ?? 500, 1), 2_000));

  const result = await db.query<{
    provider_key: string;
    unit_key: string;
    scope_kind: ProviderScopeObservationKind;
    source_query_kind: string;
    language_code: string;
    external_id: string;
    label: string;
    parents: readonly string[];
    image_url: string | null;
    metadata: JsonObject;
    observation_hash: string;
    scan_id: string;
    scanned_at: string | Date;
    first_observed_at: string | Date;
  }>(
    `SELECT provider_key, unit_key, scope_kind, source_query_kind, language_code,
            external_id, label, parents, image_url, metadata, observation_hash,
            scan_id, scanned_at, first_observed_at
     FROM catalog_provider_scope_observations
     ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
     ORDER BY first_observed_at DESC, provider_key ASC, unit_key ASC, external_id ASC
     LIMIT $${params.length}`,
    params,
  );

  return result.rows.map((row) => ({
    providerKey: row.provider_key,
    unitKey: row.unit_key,
    scopeKind: row.scope_kind,
    sourceQueryKind: row.source_query_kind,
    languageCode: row.language_code,
    externalId: row.external_id,
    label: row.label,
    parents: row.parents,
    imageUrl: row.image_url,
    metadata: row.metadata,
    observationHash: row.observation_hash,
    scanId: row.scan_id,
    scannedAt: toIsoString(row.scanned_at),
    firstObservedAt: toIsoString(row.first_observed_at),
    newlyObserved: false,
    changed: false,
  }));
}

export function hashProviderScopeObservation(input: ProviderScopeObservationInput): string {
  return hashNormalizedProviderScopeObservation(normalizeProviderScopeObservation(input));
}

/** They describe the file a provider publishes, not the scope: a newer file alone changes no scope. */
const PROVIDER_FILE_METADATA_KEYS: ReadonlySet<string> = new Set(["mtgjsonVersion", "formatVersion", "generatedOn"]);

function hashNormalizedProviderScopeObservation(normalized: ProviderScopeObservationInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        providerKey: normalized.providerKey,
        unitKey: normalized.unitKey,
        scopeKind: normalized.scopeKind,
        externalId: normalized.externalId,
        label: normalized.label,
        parents: normalized.parents,
        languageCode: normalized.languageCode,
        imageUrl: normalized.imageUrl,
        metadata: Object.fromEntries(
          Object.entries(normalized.metadata).filter(([key]) => !PROVIDER_FILE_METADATA_KEYS.has(key)),
        ),
      }),
    )
    .digest("hex");
}

// Normalizes only Chase Sets-owned keys; provider text and metadata values stay exact.
function normalizeProviderScopeObservationKeys(input: ProviderScopeObservationInput): ProviderScopeObservationInput {
  return {
    providerKey: input.providerKey.trim().toLowerCase(),
    unitKey: input.unitKey.trim().toLowerCase(),
    scopeKind: input.scopeKind,
    sourceQueryKind: input.sourceQueryKind.trim().toLowerCase(),
    languageCode: input.languageCode.trim().toLowerCase(),
    externalId: input.externalId,
    label: input.label,
    parents: [...input.parents],
    imageUrl: input.imageUrl,
    metadata: normalizeJsonValue(input.metadata) as JsonObject,
  };
}

function normalizeProviderScopeObservation(input: ProviderScopeObservationInput): ProviderScopeObservationInput {
  return {
    providerKey: input.providerKey.trim().toLowerCase(),
    unitKey: input.unitKey.trim().toLowerCase(),
    scopeKind: input.scopeKind,
    sourceQueryKind: input.sourceQueryKind.trim().toLowerCase(),
    languageCode: input.languageCode.trim().toLowerCase(),
    externalId: input.externalId.trim(),
    label: input.label.trim(),
    parents: [...new Set(input.parents.map((parent) => parent.trim()).filter(Boolean))].sort((left, right) =>
      left.localeCompare(right),
    ),
    imageUrl: input.imageUrl?.trim() || null,
    metadata: normalizeJsonValue(input.metadata) as JsonObject,
  };
}

function normalizeJsonValue(input: JsonValue): JsonValue {
  if (Array.isArray(input)) {
    return input.map(normalizeJsonValue);
  }
  if (input !== null && typeof input === "object") {
    return Object.fromEntries(
      Object.entries(input)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => [key, normalizeJsonValue(value)]),
    );
  }
  return input;
}

function toScheduleRecord(row: ScheduleRow): ProviderRefreshScheduleRecord {
  return {
    providerKey: row.provider_key,
    scheduleEnabled: row.schedule_enabled,
    manualOnly: row.manual_only,
    creditAware: row.credit_aware,
    intervalMs: Number(row.interval_ms),
    paused: row.paused,
    pausedBy: row.paused_by,
    pausedReason: row.paused_reason,
    pausedAt: toIsoStringOrNull(row.paused_at),
    nextRunAt: toIsoStringOrNull(row.next_run_at),
    lastRunStartedAt: toIsoStringOrNull(row.last_run_started_at),
    lastRunCompletedAt: toIsoStringOrNull(row.last_run_completed_at),
    lastRunStatus: row.last_run_status,
    lastRunObservationCount: row.last_run_observation_count,
    lastRunError: row.last_run_error,
    lastRunTriggeredBy: row.last_run_triggered_by,
  };
}

function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoStringOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIsoString(value);
}
