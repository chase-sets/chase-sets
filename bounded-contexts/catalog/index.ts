import {
  createCatalogProviderScopeRefreshRunners,
  createCatalogDisplayIdentityRecomputeRunners,
  createCatalogProductMeasureSweepRunners,
  createCatalogBulkJobRunners,
} from "./support/runtime-support/worker-jobs";
import { catalogProductMeasureSubscription } from "./features/product-measures/api/runtime";
import { defineBcProjectionGroupReset, type BcProjectionGroup } from "@chase-sets/bounded-context-module";
import { createCheckpointKey } from "@chase-sets/bounded-context-runtime";
import { resetProductMeasurePublicationParts, type PgQueryable } from "@chase-sets/event-core-postgres";
export { default as contextManifest } from "./context.json" with { type: "json" };

import {
  buildEventReactionsFromManifest,
  defineBoundedContextModule,
  type BcContextManifest,
} from "@chase-sets/bounded-context-module";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import contextManifest from "./context.json" with { type: "json" };
import { catalogRetentionSweeps } from "./support/runtime-support/retention-policy";
import { buildCatalogAuthoringApi } from "./support/authoring-support";
import type { CatalogHostPorts, CatalogServices } from "./support/authoring-support";
import { createCatalogServices } from "./support/authoring-support";
import { catalogAuthoringSchemaMigrations, catalogAuthoringSchemaSql } from "./support/authoring-support";
import { catalogUnloggedProjectionSchemaMigrations } from "./support/runtime-support/unlogged-projection-migrations";
import { seedCatalogDatabase } from "./support/authoring-support";
import { inspectCatalogSeedState } from "./support/seed-support/catalog-integration-state";
import { createCatalogItemMcpHandlers } from "./features/catalog-items/api/mcp";
import { createFieldMcpHandlers } from "./features/fields/api/mcp";
import { createProductContentsMcpHandlers } from "./features/product-contents/api/mcp";
import { createProductMeasureProfileMcpHandlers } from "./features/product-measures/api/mcp";
import { operatorSessionPublicRoutes } from "./features/operator-session/api/route";
import { createProviderScopeDiscoveryMcpHandlers } from "./features/provider-scope-discovery/api/mcp";
import { createProviderScopeMappingMcpHandlers } from "./features/provider-scope-mapping/api/mcp";
import { createReferenceArtworkMcpHandlers } from "./features/reference-artwork/api/mcp";
import { createReferenceDataMcpHandlers } from "./features/reference-data/api/mcp";
import { createScopeRegistryMcpHandlers } from "./features/scope-registry/api/mcp";
import { createScopeSyncBatchMcpHandlers } from "./features/scope-sync-batches/api/mcp";
import { createSourceObservationsMcpHandlers } from "./features/source-observations/api/mcp";
import { createBlueprintMcpHandlers } from "./features/blueprints/api/mcp";
import { createCategoryMcpHandlers } from "./features/categories/api/mcp";
import type { RealtimeContextOwner } from "@chase-sets/platform-runtime/realtime";
import { catalogRealtimeManifest, catalogRealtimeTopicPolicyManifest } from "./support/realtime-support/topics";

const catalogContextManifest = contextManifest as BcContextManifest;

const baseModule = defineBoundedContextModule<CatalogServices, PgTransactionalPool, CatalogHostPorts>({
  manifest: catalogContextManifest,
  schemaSql: catalogAuthoringSchemaSql,
  retentionSweeps: catalogRetentionSweeps,
  schemaMigrations: [...catalogUnloggedProjectionSchemaMigrations, ...catalogAuthoringSchemaMigrations],
  createServices: (pool, ports, options) => createCatalogServices(pool, ports, options),
  buildApis: (services) => [
    { mountPath: "/api/catalog", contextMountOrdinal: 1, router: buildCatalogAuthoringApi(services) },
    {
      mountPath: "/api/public/catalog/operator-session",
      contextMountOrdinal: 2,
      router: operatorSessionPublicRoutes(services.operatorSession),
    },
  ],
  buildMcpHandlers: (services) => {
    const items = createCatalogItemMcpHandlers(services.items, services.authoringBulkJobs);
    const fields = createFieldMcpHandlers(services.fields);
    const contents = createProductContentsMcpHandlers(services.productContents);
    const measures = createProductMeasureProfileMcpHandlers(services.productMeasureProfiles);
    const discovery = createProviderScopeDiscoveryMcpHandlers(services.providerScopeDiscovery);
    const mappings = createProviderScopeMappingMcpHandlers(services.providerScopeMappings);
    const references = createReferenceDataMcpHandlers(services.referenceData);
    const artwork = createReferenceArtworkMcpHandlers(services.referenceArtwork);
    const registry = createScopeRegistryMcpHandlers(services.scopeRegistry);
    const batches = createScopeSyncBatchMcpHandlers(services.scopeSyncBatches);
    const observations = createSourceObservationsMcpHandlers(services.sourceObservations);
    const blueprints = createBlueprintMcpHandlers(services.blueprints, services.authoringBulkJobs);
    const categories = createCategoryMcpHandlers(services.categories, services.authoringBulkJobs);
    return {
      toolHandlers: {
        ...items.toolHandlers,
        ...fields.toolHandlers,
        ...contents.toolHandlers,
        ...measures.toolHandlers,
        ...discovery.toolHandlers,
        ...mappings.toolHandlers,
        ...references.toolHandlers,
        ...artwork.toolHandlers,
        ...registry.toolHandlers,
        ...batches.toolHandlers,
        ...observations.toolHandlers,
        ...blueprints.toolHandlers,
        ...categories.toolHandlers,
      },
      resourceHandlers: {},
    };
  },
  projectionHandlerSets: (services) => services.projectors,
  buildSubscriptions: (services) =>
    buildEventReactionsFromManifest({
      contextName: "catalog",
      manifest: catalogContextManifest,
      handlers: {
        "catalog.catalog-product-measure-resolution": () => ({
          "catalog.catalog-item.published": services.productMeasures.resolveMeasuresForCatalogItemEvent,
          "catalog.catalog-item.category-assigned": services.productMeasures.resolveMeasuresForCatalogItemEvent,
          "catalog.catalog-item.blueprint-assigned": services.productMeasures.resolveMeasuresForCatalogItemEvent,
          "catalog.catalog-item.category-removed": services.productMeasures.resolveMeasuresForCatalogItemEvent,
          "catalog.catalog-item.field-value-set": services.productMeasures.resolveMeasuresForCatalogItemEvent,
          "catalog.catalog-item.field-value-cleared": services.productMeasures.resolveMeasuresForCatalogItemEvent,
        }),
      },
    }),
  seedProfiles: [
    "catalog-integration-bootstrap",
    "scenario-seed",
    "representative-commerce-state",
    "representative-catalog",
  ],
  seed: seedCatalogDatabase,
  inspectSeedState: (pool) => inspectCatalogSeedState(pool),
});

const contextModule = {
  ...baseModule,
  buildProjectionGroups: (): readonly BcProjectionGroup[] => [
    ...(baseModule.projectionGroups ?? []),
    {
      projectionName: catalogProductMeasureSubscription.projectionName,
      projectionRevision: 1,
      sourceContextNames: ["catalog"],
      ownedTables: [],
      requiredDuringBootstrap: false,
      reset: defineBcProjectionGroupReset(async (db: PgQueryable) => {
        await resetProductMeasurePublicationParts(db, createCheckpointKey(catalogProductMeasureSubscription));
      }),
    },
  ],
};

export const module = {
  ...contextModule,
  realtime: {
    store: catalogRealtimeManifest,
    wakeAndMaintenance: true,
    topicPolicy: catalogRealtimeTopicPolicyManifest,
  } satisfies RealtimeContextOwner,
  workerJobFactories: {
    createCatalogProviderScopeRefreshRunners,
    createCatalogDisplayIdentityRecomputeRunners,
    createCatalogProductMeasureSweepRunners,
    createCatalogBulkJobRunners,
  },
};
