import {
  createPricingEvaluatedDecisionRecoveryRunners,
  createPricingMarketRollupsCloserRunners,
  createPricingMaintenanceRunners,
  createPricingJobRunners,
  createBulkRepriceIngestionJobRunners,
} from "./support/runtime-support/worker-jobs";
export { default as contextManifest } from "./context.json" with { type: "json" };

import {
  buildEventReactionsFromManifest,
  buildEventSubscriptionsFromManifest,
  defineBoundedContextModule,
  type BcContextManifest,
} from "@chase-sets/bounded-context-module";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import contextManifest from "./context.json" with { type: "json" };
import { buildPricingApi } from "./api";
import { buildPricingPriceSignalCatalogProjectionHandlers } from "./features/price-signals/integrations/catalog/projection";
import {
  buildPricingCatalogInputProjectionHandlers,
  buildPricingFulfillmentInputProjectionHandlers,
  buildPricingInventoryInputProjectionHandlers,
  buildPricingMarketplaceInputProjectionHandlers,
  buildPricingOrderingInputProjectionHandlers,
} from "./features/recommendations/integrations/source/source-projection";
import { buildPricingOwnSaleObservationProjectionHandlers } from "./features/own-sale-observations/integrations/inventory/projection";
import { buildPricingSellerMarketEvidenceProjectionHandlers } from "./features/price-signals/integrations/channels/seller-market-evidence-projection";
import { pricingSellerMarketEvidenceRetentionSweeps } from "./features/price-signals/read-model/seller-market-evidence-retention-policy";
import { buildPricingMarketTradesProjectionHandlers } from "./features/market-trades/integrations/source/source-projection";
import { shippingEvidenceHandlers } from "./features/market-trades/integrations/source/shipping-evidence";
import {
  buildPricingMarketTradesAuthenticityIntegrityProjectionHandlers,
  buildPricingMarketTradesIdentityIntegrityProjectionHandlers,
  buildPricingMarketTradesPaymentsIntegrityProjectionHandlers,
  buildPricingMarketTradesSettlementIntegrityProjectionHandlers,
} from "./features/market-trades/integrations/integrity/integrity-projection";
import { pricingFeatureSchemaMigrations, pricingSchemaSql } from "./support/runtime-support/schema";
import { platformPolicySchemaMigrations } from "@chase-sets/platform-policy/schema";
import { pricingUnloggedProjectionSchemaMigrations } from "./support/runtime-support/unlogged-projection-migrations";
import { seedPricingDatabase } from "./support/runtime-support/seed";
import type { PricingHostPorts, PricingServices } from "./support/runtime-support/services";
import { createPricingServices } from "./support/runtime-support/services";
import { createPricingRecommendationMcpHandlers } from "./features/recommendations/api/mcp";
import {
  buildCompetingAskRepricingReactionHandlers,
  buildMarketPriceRepricingReactionHandlers,
} from "./features/repricing-engine/integrations/signal-reactions";
import { composePricingInventoryEconomicsProjectionHandlers } from "./features/economics/integrations/inventory/projection";
import type { RealtimeContextOwner } from "@chase-sets/platform-runtime/realtime";
import { pricingRealtimeManifest } from "./features/market-rollups/read-model/realtime-topics";

const pricingContextManifest = contextManifest as BcContextManifest;

const contextModule = defineBoundedContextModule<PricingServices, PgTransactionalPool, PricingHostPorts>({
  manifest: pricingContextManifest,
  schemaSql: pricingSchemaSql,
  // Evolve feature tables before applying their physical replay posture. This
  // ordering matters on an upgrade where a newly introduced projection table
  // does not exist yet for its later SET UNLOGGED migration.
  schemaMigrations: [
    ...pricingFeatureSchemaMigrations,
    ...pricingUnloggedProjectionSchemaMigrations,
    ...platformPolicySchemaMigrations,
  ],
  retentionSweeps: pricingSellerMarketEvidenceRetentionSweeps,
  createServices: (pool, ports) => createPricingServices(pool, ports),
  buildApis: (services) => [
    { mountPath: "/api/marketplace", contextMountOrdinal: 1, router: buildPricingApi(services) },
  ],
  buildMcpHandlers: (services) => createPricingRecommendationMcpHandlers(services.recommendations),
  projectionHandlerSets: (services) => services.projectors,
  buildSubscriptions: (services) => {
    const marketTradesHandlers = buildPricingMarketTradesProjectionHandlers(services.db);
    const shipping = shippingEvidenceHandlers(services.db);

    return [
      ...buildEventSubscriptionsFromManifest({
        contextName: "pricing",
        manifest: pricingContextManifest,
        handlers: {
          "catalog.pricing-catalog-input-projection": () => ({
            ...buildPricingCatalogInputProjectionHandlers(services.db),
            ...buildPricingPriceSignalCatalogProjectionHandlers(services.db),
          }),
          "inventory.pricing-inventory-input-projection": () =>
            composePricingInventoryEconomicsProjectionHandlers(services.db, {
              ...buildPricingInventoryInputProjectionHandlers(services.db),
              ...buildPricingOwnSaleObservationProjectionHandlers(services.db),
            }),
          "marketplace.pricing-market-input-projection": () =>
            buildPricingMarketplaceInputProjectionHandlers(services.db),
          "ordering.pricing-order-input-projection": () => buildPricingOrderingInputProjectionHandlers(services.db),
          "fulfillment.pricing-fulfillment-input-projection": () =>
            buildPricingFulfillmentInputProjectionHandlers(services.db),
          "ordering.pricing-market-trades-projection": () => marketTradesHandlers,
          "ordering.pricing-shipping-evidence-projection": () => shipping,
          "payments.pricing-shipping-evidence-projection": () => shipping,
          "fulfillment.pricing-shipping-evidence-projection": () => shipping,
          "fulfillment.pricing-market-trades-projection": () => marketTradesHandlers,
          "identity.pricing-market-trades-projection": () =>
            buildPricingMarketTradesIdentityIntegrityProjectionHandlers(services.db),
          "payments.pricing-market-trades-projection": () => ({
            ...marketTradesHandlers,
            ...buildPricingMarketTradesPaymentsIntegrityProjectionHandlers(services.db),
          }),
          "settlement.pricing-market-trades-projection": () =>
            buildPricingMarketTradesSettlementIntegrityProjectionHandlers(services.db),
          "authenticity.pricing-market-trades-projection": () =>
            buildPricingMarketTradesAuthenticityIntegrityProjectionHandlers(services.db),
          "channels.pricing-seller-market-evidence-projection": () =>
            buildPricingSellerMarketEvidenceProjectionHandlers(services.db, services.sellerMarketEvidenceSubjects),
          "identity.pricing-seller-market-evidence-projection": () =>
            buildPricingSellerMarketEvidenceProjectionHandlers(services.db, services.sellerMarketEvidenceSubjects),
        },
      }),
      ...buildEventReactionsFromManifest({
        contextName: "pricing",
        manifest: pricingContextManifest,
        handlers: {
          "marketplace.pricing-repricing-evaluation-reaction": () =>
            buildCompetingAskRepricingReactionHandlers(services.repricingEngine),
          "pricing.pricing-repricing-evaluation-reaction": () =>
            buildMarketPriceRepricingReactionHandlers(services.repricingEngine),
        },
      }),
    ];
  },
  seed: seedPricingDatabase,
});

export const module = {
  ...contextModule,
  realtime: { store: pricingRealtimeManifest, wakeAndMaintenance: false } satisfies RealtimeContextOwner,
  workerJobFactories: {
    createPricingMarketRollupsCloserRunners,
    createPricingMaintenanceRunners,
    createPricingEvaluatedDecisionRecoveryRunners,
    createPricingJobRunners,
    createBulkRepriceIngestionJobRunners,
  },
};
