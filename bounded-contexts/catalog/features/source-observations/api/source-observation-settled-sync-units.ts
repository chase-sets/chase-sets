import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  catalogScopeSyncUnitIsFastForwardable,
  computeCatalogSyncScopeKey,
  type CatalogScopeSyncUnitState,
} from "../../scope-sync-state/domain/state";
import { listCatalogScopeSyncUnitCompletion } from "../../scope-sync-state/read-model/queries";
import { listCatalogScopesHoldingConflictedMergeCandidates } from "../read-model/queries";
import {
  catalogSyncProviderConsumesCredits,
  catalogSyncUnitIsFreeToRepeat,
  type CatalogSyncProviderParticipationPreview,
  type CatalogSyncScope,
} from "./providers/catalog-sync-scope-planner";
import { cardRequestProductLine } from "./providers/tcgplayer/sealed-request-coordinates";
import {
  catalogScopeSyncStateChildScope,
  catalogScopeSyncStateDescriptor,
  recordFromUnknownStringRecord,
  selectedCatalogSyncRunUnits,
} from "./source-observation-job-serialization";
import type { CatalogSyncRunSelectedUnitSnapshot } from "./source-observation-runtime-contracts";

/**
 * Whether a sync may skip a provider unit it already imported. The fanout and
 * the batch preview both decide it here, so a preview names what a run skips.
 */
export function catalogSyncUnitMayBeSkipped(
  unit: CatalogSyncRunSelectedUnitSnapshot,
  scopeHoldsConflicts: boolean,
): boolean {
  if (unit.childExecutionScope.execution === "extension-set-names") return false;
  // Cards are linked to the Items a scope has when they are read, so promoting more Items is a reason to ask again.
  if (cardRequestProductLine(unit.unitKey) !== null) return false;
  // Candidates are built when a provider is read, so a blocked one is only checked against today's rules by asking again.
  return !(scopeHoldsConflicts && catalogSyncUnitIsFreeToRepeat(unit));
}

export function catalogSyncUnitIsSettled(
  unit: CatalogSyncRunSelectedUnitSnapshot,
  row: Readonly<{ state: string; child_execution_scope: unknown }>,
): boolean {
  return catalogScopeSyncUnitIsFastForwardable({
    state: row.state as CatalogScopeSyncUnitState,
    storedChildExecutionScope: recordFromUnknownStringRecord(row.child_execution_scope),
    currentChildExecutionScope: catalogScopeSyncStateChildScope(unit.childExecutionScope, unit.profileContentDigest),
    legacyRowFastForwards: catalogSyncProviderConsumesCredits(unit.providerKey),
  });
}

/**
 * The keys a unit's durable state may be stored under, the scope's own first.
 * A scope that names no product form also covers what was settled while the
 * scope page still named the form of one unit, so a provider that spends
 * credits is not asked again only because the page now offers every unit.
 */
export function catalogSyncUnitScopeKeys(scope: CatalogSyncScope, unitKey: string): readonly string[] {
  const descriptor = catalogScopeSyncStateDescriptor(scope);
  const exact = computeCatalogSyncScopeKey(descriptor);
  const unitForm = unitKey.split(":")[2];
  return descriptor.productForm || !unitForm
    ? [exact]
    : [exact, computeCatalogSyncScopeKey({ ...descriptor, productForm: unitForm })];
}

/** How many scopes a sync would skip whole, because every selected provider unit is already imported. */
export async function countCatalogSyncScopesAlreadyImported(
  db: PgQueryable,
  previews: readonly CatalogSyncProviderParticipationPreview[],
): Promise<number> {
  const scopes = previews
    .map((preview) => ({ scope: preview.scope, units: selectedCatalogSyncRunUnits(preview) }))
    .filter(({ units }) => units.length > 0);
  if (scopes.length === 0) return 0;

  const [rows, conflicted] = await Promise.all([
    listCatalogScopeSyncUnitCompletion(db, [
      ...new Set(
        scopes.flatMap(({ scope, units }) => units.flatMap((unit) => catalogSyncUnitScopeKeys(scope, unit.unitKey))),
      ),
    ]),
    listCatalogScopesHoldingConflictedMergeCandidates(
      db,
      scopes.map(({ scope }) => scope.reference.scopeRecordId),
    ),
  ]);
  const rowKey = (scopeKey: string, providerKey: string, unitKey: string) =>
    JSON.stringify([scopeKey, providerKey, unitKey]);
  const states = new Map(rows.map((row) => [rowKey(row.scope_key, row.provider_key, row.unit_key), row]));

  return scopes.filter(({ scope, units }) =>
    units.every((unit) => {
      if (!catalogSyncUnitMayBeSkipped(unit, conflicted.has(scope.reference.scopeRecordId))) return false;
      const row = catalogSyncUnitScopeKeys(scope, unit.unitKey)
        .map((scopeKey) => states.get(rowKey(scopeKey, unit.providerKey, unit.unitKey)))
        .find((state) => state !== undefined);
      return row !== undefined && row.job_completed && catalogSyncUnitIsSettled(unit, row);
    }),
  ).length;
}
