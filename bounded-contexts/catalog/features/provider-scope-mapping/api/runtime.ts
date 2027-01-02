import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import type { CatalogScopeProductDomain } from "../../scope-registry/domain/contract";
import {
  decideProviderScopeMapping,
  evolveProviderScopeMapping,
  initialProviderScopeMappingState,
  type ProviderScopeMappingCommand,
  type ProviderScopeMappingEvent,
  type ProviderScopeMappingState,
} from "../domain/domain";
import { buildProviderScopeMappingProjectionHandlers } from "../read-model/projection";
import {
  countScopeItemsWithProviderReference,
  getProviderScopeMapping,
  listAcceptedProviderScopeMappingsByProviderUnit,
  listAcceptedProviderScopeMappingsByScopeRecord,
  listProviderScopeMappingsByScopeRecord,
} from "../read-model/queries";
import {
  getScopeRecordSummary,
  listScopeObservationSyncStatuses,
  listUnmappedScopeInboxRows,
} from "../read-model/scope-coverage-queries";
import {
  catalogSyncDefaultRequiredProviderUnits,
  catalogSyncProviderProfileUnits,
  catalogSyncProviderUnitMatchesScope,
  type CatalogSyncScope,
} from "../../source-observations/api/providers/catalog-sync-scope-planner";
import type { CatalogProviderIntegrationProfileVersionStore } from "../../source-observations/api/providers/provider-integration-profile-store";
import {
  buildScopeCoverageMatrix,
  buildUnmappedScopeInboxReadModel,
  type ScopeCoverageMatrix,
  type UnmappedScopeInboxReadModel,
} from "./scope-coverage-admin-contracts";

export type ProviderScopeMappingServices = Readonly<{
  commandHandler: CommandHandler<ProviderScopeMappingCommand, ProviderScopeMappingState, ProviderScopeMappingEvent>;
  listAcceptedMappingsByScopeRecord: (
    scopeRecordId: string,
  ) => ReturnType<typeof listAcceptedProviderScopeMappingsByScopeRecord>;
  listAcceptedMappingsByProviderUnit: (
    input: Parameters<typeof listAcceptedProviderScopeMappingsByProviderUnit>[1],
  ) => ReturnType<typeof listAcceptedProviderScopeMappingsByProviderUnit>;
  getMapping: (mappingId: string) => ReturnType<typeof getProviderScopeMapping>;
  /** The unmapped-scope inbox: every `proposed` mapping, grouped by canonical scope record. */
  getUnmappedScopeInbox: (input?: {
    limit?: number;
    productDomain?: CatalogScopeProductDomain;
  }) => Promise<UnmappedScopeInboxReadModel>;
  /** The per-provider coverage ladder for one canonical scope record; null if the scope record does not exist. */
  getScopeCoverageMatrix: (scopeRecordId: string) => Promise<ScopeCoverageMatrix | null>;
  countItemsWithProductId: (scopeRecordId: string, providerKey: string) => Promise<number>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createProviderScopeMappingRuntime(
  deps: CatalogRuntimeDeps & { providerIntegrationProfiles?: CatalogProviderIntegrationProfileVersionStore },
): ProviderScopeMappingServices {
  const { commandHandler } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<ProviderScopeMappingEvent>(),
    initialState: () => initialProviderScopeMappingState,
    evolve: evolveProviderScopeMapping,
    decide: decideProviderScopeMapping,
  });

  return {
    commandHandler,
    listAcceptedMappingsByScopeRecord: (scopeRecordId) =>
      listAcceptedProviderScopeMappingsByScopeRecord(deps.db, scopeRecordId),
    listAcceptedMappingsByProviderUnit: (input) => listAcceptedProviderScopeMappingsByProviderUnit(deps.db, input),
    getMapping: (mappingId) => getProviderScopeMapping(deps.db, mappingId),
    getUnmappedScopeInbox: async (input) => {
      const rows = await listUnmappedScopeInboxRows(deps.db, {
        limit: input?.limit,
        productDomain: input?.productDomain,
      });
      return buildUnmappedScopeInboxReadModel({ generatedAt: new Date().toISOString(), rows });
    },
    getScopeCoverageMatrix: async (scopeRecordId) => {
      const scope = await getScopeRecordSummary(deps.db, scopeRecordId);
      if (!scope) {
        return null;
      }
      const mappingRows = await listProviderScopeMappingsByScopeRecord(deps.db, scopeRecordId);
      const requiredProviderUnits = deps.providerIntegrationProfiles
        ? await coverageRequiredProviderUnits(deps.providerIntegrationProfiles, scope, mappingRows)
        : [];
      const syncStatuses = await listScopeObservationSyncStatuses(deps.db, scope.scope_record_id);
      return buildScopeCoverageMatrix({
        generatedAt: new Date().toISOString(),
        scope,
        mappingRows,
        requiredProviderUnits,
        loadSyncStatus: async (row) =>
          syncStatuses.get(row.provider_key) ?? { totalObservations: 0, promotedObservations: 0 },
      });
    },
    countItemsWithProductId: (scopeRecordId, providerKey) =>
      countScopeItemsWithProviderReference(deps.db, scopeRecordId, providerKey),
    projectors: [
      {
        projectionName: "catalog-provider-scope-mapping-projection",
        handlers: buildProviderScopeMappingProjectionHandlers(deps.db),
      },
    ] satisfies readonly ProjectionHandlerSet[],
  };
}

async function coverageRequiredProviderUnits(
  profiles: CatalogProviderIntegrationProfileVersionStore,
  scope: Parameters<typeof buildScopeCoverageMatrix>[0]["scope"],
  mappingRows: readonly { provider_key: string; unit_key: string; disposition?: "no-equivalent" | null }[],
) {
  const catalogScope: CatalogSyncScope = {
    scopeVersion: "catalog-sync-scope-v2",
    productDomain: scope.product_domain,
    productForm: null,
    languageCode: "en",
    reference: { kind: scope.scope_kind, scopeRecordId: scope.scope_record_id },
  };
  const versions = await profiles.listProfileVersions();
  const candidates = catalogSyncProviderProfileUnits(versions).filter(({ version, unitKey }) =>
    catalogSyncProviderUnitMatchesScope(version, unitKey, catalogScope),
  );
  const noEquivalentMappings = mappingRows
    .filter((row) => row.disposition === "no-equivalent")
    .map((row) => ({
      providerKey: row.provider_key,
      unitKey: row.unit_key,
      disposition: "no-equivalent" as const,
      scopeRecordId: scope.scope_record_id,
      mappingId: "coverage",
      mappingVersion: "coverage",
      reviewStatus: "accepted",
    }));
  const required = catalogSyncDefaultRequiredProviderUnits(candidates, new Set(), noEquivalentMappings);
  return required.map((unitKey) => ({
    providerKey: candidates.find((candidate) => candidate.unitKey === unitKey)!.version.providerKey,
    unitKey,
  }));
}
