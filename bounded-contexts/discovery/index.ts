import { createDiscoverySearchEmbeddingEnrichmentRunners } from "./support/runtime-support/worker-jobs";
import {
  createGoogleShoppingJobRunners,
  createGoogleShoppingScheduledRunners,
} from "./support/runtime-support/google-shopping-worker-jobs";
import { createCheckpointKey } from "@chase-sets/bounded-context-runtime";
import { resetProductMeasurePublicationParts, type PgQueryable } from "@chase-sets/event-core-postgres";
export { default as contextManifest } from "./context.json" with { type: "json" };

import {
  buildEventSubscriptionsFromManifest,
  defineBcProjectionGroupReset,
  defineBoundedContextModule,
  type BcProjectionGroup,
} from "@chase-sets/bounded-context-module";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import contextManifest from "./context.json" with { type: "json" };
import { discoveryRetentionSweeps } from "./support/runtime-support/retention-policy";
import type { DiscoveryServices } from "./support/runtime-support/services";
import { buildDiscoveryApi } from "./api";
import { buildDiscoveryReferenceArtworkProjectionHandlers } from "./features/browse/integrations/catalog/reference-artwork";
import { buildDiscoveryItemDetailProjectionHandlers } from "./features/item-detail/read-model/projection";
import { buildProductAlertNotificationProjectionHandlers } from "./features/product-alerts/integrations/notifications/notification-projector";
import { buildProductAlertPageProjectionHandlers } from "./features/product-alerts/read-model/projection";
import { buildGoogleShoppingFeedRowProjectionHandlers } from "./features/google-shopping-operations/api/projection";
import { buildDiscoveryMarketProjectionHandlers } from "./support/market-support/projection";
import { buildDiscoveryListingPhotoProjectionHandlers } from "./support/market-support/listing-photo-invalidation";
import { buildDiscoveryBuyerOfferStandingHandlers } from "./support/market-support/offer-standing";
import { buildDiscoverySavedListPickerProjectionHandlers } from "./features/saved-list-addition/integrations/collections/projection";
import { createDiscoveryServices, type DiscoveryHostPorts } from "./support/runtime-support/services";
import { discoverySchemaMigrations, discoverySchemaSql } from "./support/runtime-support/schema";
import { platformPolicySchemaMigrations } from "@chase-sets/platform-policy/schema";
import { discoveryUnloggedProjectionSchemaMigrations } from "./support/runtime-support/unlogged-projection-migrations";
import { createDiscoveryItemMcpHandlers } from "./support/item-support/mcp";
import { createGoogleShoppingMcpHandlers } from "./features/google-shopping-operations/api/mcp";
import type { RealtimeContextOwner } from "@chase-sets/platform-runtime/realtime";
import { discoveryRealtimeManifest, discoveryRealtimeTopicPolicyManifest } from "./support/realtime-support/topics";

const baseModule = defineBoundedContextModule<DiscoveryServices, PgTransactionalPool, DiscoveryHostPorts>({
  manifest: contextManifest,
  schemaSql: discoverySchemaSql,
  retentionSweeps: discoveryRetentionSweeps,
  schemaMigrations: [
    ...discoveryUnloggedProjectionSchemaMigrations,
    ...discoverySchemaMigrations,
    ...platformPolicySchemaMigrations,
  ],
  createServices: (pool, ports) => createDiscoveryServices(pool, ports),
  buildApis: (services) => [
    { mountPath: "/api/marketplace", contextMountOrdinal: 1, router: buildDiscoveryApi(services) },
  ],
  buildMcpHandlers: (services) => {
    const itemHandlers = createDiscoveryItemMcpHandlers(services.items);
    const googleShoppingHandlers = createGoogleShoppingMcpHandlers(services.googleShoppingSync);
    return {
      toolHandlers: { ...itemHandlers.toolHandlers, ...googleShoppingHandlers.toolHandlers },
      resourceHandlers: { ...itemHandlers.resourceHandlers },
    };
  },
  projectionHandlerSets: (services) => services.projectors,
  buildSubscriptions: (services) => {
    const marketProjectionHandlers = buildDiscoveryMarketProjectionHandlers(services.db);

    // Search/detail rebuild large buyer-facing documents from Catalog facts.
    // Their manifest declarations batch ordinary events and keep structural
    // cascades resumable when they outgrow a single transaction.
    return buildEventSubscriptionsFromManifest({
      contextName: "discovery",
      manifest: contextManifest,
      handlers: {
        "discovery.discovery-product-alert-page-projection": () => buildProductAlertPageProjectionHandlers(services.db),
        "collections.discovery-saved-list-picker-projection": () =>
          buildDiscoverySavedListPickerProjectionHandlers(services.db),
        "catalog.discovery-reference-artwork-projection": () =>
          buildDiscoveryReferenceArtworkProjectionHandlers(services.db),
        // Applied only by the native Discovery host (nativeHost in context.json).
        "catalog.discovery-category-projection": () => ({}),
        "catalog.discovery-search-item-projection": () => ({}),
        "catalog.discovery-item-detail-projection": () => buildDiscoveryItemDetailProjectionHandlers(services.db),
        "catalog.discovery-google-shopping-feed-row-projection": () =>
          buildGoogleShoppingFeedRowProjectionHandlers(services.db),
        "catalog.discovery-market-projection": () => marketProjectionHandlers,
        "identity.discovery-market-projection": () => marketProjectionHandlers,
        "inventory.discovery-market-projection": () => marketProjectionHandlers,
        "checkout.discovery-market-projection": () => marketProjectionHandlers,
        "marketplace.discovery-market-projection": () => marketProjectionHandlers,
        "marketplace.discovery-listing-photo-projection": () =>
          buildDiscoveryListingPhotoProjectionHandlers(services.db),
        "marketplace.discovery.offer-standing-projection": () => buildDiscoveryBuyerOfferStandingHandlers(services.db),
        "ordering.discovery-market-projection": () => marketProjectionHandlers,
        "marketplace.discovery-product-alert-notification-projection": (subscription) =>
          buildProductAlertNotificationProjectionHandlers(
            services.db,
            services.notificationOutbox,
            subscription.projectionName,
          ),
      },
    });
  },
});

function buildDiscoveryProjectionGroups(services: DiscoveryServices): readonly BcProjectionGroup[] {
  return (baseModule.projectionGroups ?? []).map((group) =>
    // A native-host group refuses a TypeScript reset; this one serves only harnesses that stand in
    // for the host with the reference runner (features/search/tests/native-host-reference-test-support).
    group.projectionName === "discovery-search-item-projection"
      ? {
          ...group,
          reset: defineBcProjectionGroupReset(services.items.search.rebuildSearchIndex),
        }
      : group.projectionName === "discovery-market-projection"
        ? {
            ...group,
            reset: defineBcProjectionGroupReset(async (db: PgQueryable) => {
              await resetProductMeasurePublicationParts(
                db,
                createCheckpointKey(
                  contextManifest.eventSubscriptions.find(
                    (subscription) =>
                      subscription.sourceContextName === "catalog" &&
                      subscription.projectionName === group.projectionName,
                  )!,
                ),
              );
            }),
          }
        : group,
  );
}

const contextModule = {
  ...baseModule,
  buildProjectionGroups: buildDiscoveryProjectionGroups,
};

export const module = {
  ...contextModule,
  realtime: {
    store: discoveryRealtimeManifest,
    wakeAndMaintenance: true,
    topicPolicy: discoveryRealtimeTopicPolicyManifest,
  } satisfies RealtimeContextOwner,
  workerJobFactories: {
    createDiscoverySearchEmbeddingEnrichmentRunners,
    createGoogleShoppingJobRunners,
    createGoogleShoppingScheduledRunners,
  },
};
