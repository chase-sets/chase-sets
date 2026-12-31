import {
  createMarketplaceReviewOpportunityPublicationRunners,
  createMarketplaceManagedOfferWorkRunners,
  createMarketplaceUnlistedStockWorkRunners,
  createMarketplaceReviewWindowSweepRunners,
  createMarketplaceReviewOpportunityReminderSweepRunners,
  createMarketplaceSellerAvailabilityRestoreSweepRunners,
  createMarketplaceSellerAwayWindowStartSweepRunners,
} from "./support/runtime-support/worker-jobs";
import { assertSqlIdentifier } from "@chase-sets/event-core-postgres/sql-identifier";
import { defineBcProjectionGroupReset, type BcProjectionGroup } from "@chase-sets/bounded-context-module";
import { createCheckpointKey } from "@chase-sets/bounded-context-runtime";
import {
  requestTerminalWitnessSchemaSql,
  resetProductMeasurePublicationParts,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
export { default as contextManifest } from "./context.json" with { type: "json" };

import {
  buildEventReactionsFromManifest,
  buildEventSubscriptionsFromManifest,
  defineBoundedContextModule,
  type BcContextManifest,
} from "@chase-sets/bounded-context-module";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import contextManifest from "./context.json" with { type: "json" };
import { marketplaceRetentionExemptions, marketplaceRetentionSweeps } from "./support/runtime-support/retention-policy";
import {
  buildMarketplaceAccountProjectionHandlers,
  buildMarketplaceCatalogProjectionHandlers,
  buildMarketplaceInventoryProjectionHandlers,
} from "./features/listings/integrations/supply/supply-projection";
import { buildMarketplaceCatalogPictureProjectionHandlers } from "./features/listings/integrations/catalog/catalog-picture";
import { buildChannelSaleQuantityReactionHandlers } from "./features/listings/integrations/supply/channel-sale-quantity-reaction";
import { buildListingQuantityReactionHandlers } from "./features/listings/integrations/supply/listing-quantity-reaction";
import { marketplaceListingQuantitySchemaMigrations } from "./features/listings/integrations/supply/listing-quantity-schema";
import { buildListingStockReactionHandlers } from "./features/listings/integrations/supply/listing-stock-reaction";
import { buildMarketplaceSettlementNegativeBalanceProjectionHandlers } from "./features/listings/integrations/settlement/negative-balance-projection";
import { buildMarketplaceListingProjectionHandlers } from "./features/listings/read-model/projection";
import { createMarketplaceListingMcpHandlers } from "./features/listings/api/mcp";
import { createMarketplaceOfferMcpHandlers } from "./features/offers/api/mcp";
import { createMarketplaceReviewMcpHandlers } from "./features/reviews/api/mcp";
import { createSellerDeskMcpHandlers } from "./features/seller-desk/api/mcp";
import { createUnlistedStockMcpHandlers } from "./features/unlisted-stock/api/mcp";
import { createListingEvidencePolicyMcpHandlers } from "./features/listing-evidence-policy/api/mcp";
import {
  buildReviewAccountProjectionHandlers,
  buildReviewOrderSourceProjectionHandlers,
  buildReviewShipmentSourceProjectionHandlers,
  buildReviewSupportSourceProjectionHandlers,
} from "./features/reviews/integrations/source/source-projection";
import { buildReviewModerationReactionHandlers } from "./features/reviews/integrations/moderation/moderation-reaction";
import { buildListingModerationReactionHandlers } from "./features/listings/integrations/moderation/listing-moderation-reaction";
import { buildReviewHoldReactionHandlers } from "./features/reviews/integrations/support/review-hold-reaction";
import { buildReviewScoringReactionHandlers } from "./features/reviews/integrations/support/review-scoring-reaction";
import {
  buildSellerMetricsOrderSourceProjectionHandlers,
  buildSellerMetricsShipmentSourceProjectionHandlers,
  buildSellerMetricsSupportSourceProjectionHandlers,
} from "./features/seller-metrics/integrations/source/source-projection";
import { buildSellerMetricsPaymentDisputeProjectionHandlers } from "./features/seller-metrics/integrations/source/payment-dispute-source";
import { marketplaceSellerMetricsSourceSchemaMigrations } from "./features/seller-metrics/integrations/source/source-schema";
import { marketplaceSellerMetricsSummarySchemaMigrations } from "./features/seller-metrics/read-model/schema";
import type { MarketplaceServiceOptions, MarketplaceServices } from "./support/runtime-support/services";
import { buildMarketplaceApi } from "./api";
import { buildReviewApi } from "./features/reviews/api/http";
import { buildSellerMetricsApi } from "./features/seller-metrics/api/http";
import { createMarketplaceServices } from "./support/runtime-support/services";
import { marketplaceSchemaSql } from "./support/runtime-support/schema";
import { platformPolicySchemaMigrations } from "@chase-sets/platform-policy/schema";
import { marketplaceUnloggedProjectionSchemaMigrations } from "./support/runtime-support/unlogged-projection-migrations";
import { marketplaceSupplyProjectionSchemaMigrations } from "./features/listings/integrations/supply/supply-schema";
import { marketplaceListingSchemaMigrations } from "./features/listings/read-model/schema";
import { marketplaceListingReadModelSchemaMigrations } from "./features/listings/read-model/schema";
import { marketplaceUnlistedStockSchemaMigrations } from "./features/unlisted-stock/read-model/schema";
import { marketplaceOfferSchemaMigrations } from "./features/offers/read-model/schema";
import { reviewSchemaMigrations } from "./features/reviews/read-model/schema";
import { reviewOpportunityPublicationMigrations } from "./features/reviews/integrations/opportunity-publication/schema";
import { inspectMarketplaceSeedState, seedMarketplaceContextDatabase } from "./support/runtime-support/seed";
import { marketplaceChannelInboundClampSchemaMigrations } from "./features/channel-inbound-clamp/read-model/schema";
import { marketplaceBuyerOfferPolicySchemaMigrations } from "./features/offer-policy/read-model/schema";
import { offerPaymentAuthorizationMigrations } from "./features/offer-payment-authorization/read-model/schema";
import {
  buildInstrumentProjection,
  buyerPaymentInstrumentProjectionName,
} from "./features/offer-payment-authorization/integrations/payments/instrument-projection";
import { buildBuyerInstrumentReconciliation } from "./features/offer-payment-authorization/integrations/payments/reconcile";
import {
  authorizationProjectionName,
  buildAuthorizationProjection,
} from "./features/offer-payment-authorization/read-model/projection";
import { marketplaceManagedOfferSchemaMigrations } from "./features/offers/read-model/managed-schema";
import { inventoryDraftReceiptMigrations } from "./features/listings/read-model/inventory-draft-receipt-schema";
import { buildManagedOfferMarketPriceReactions } from "./features/offers/integrations/managed-work";
import { emitBuyerAccountOfferMatchPatches } from "./features/offers/read-model/projection";
import type { RealtimeContextOwner } from "@chase-sets/platform-runtime/realtime";
import { marketplaceRealtimeManifest, marketplaceRealtimeTopicPolicyManifest } from "./support/realtime-support/topics";

const marketplaceContextManifest = contextManifest as BcContextManifest;

const baseModule = defineBoundedContextModule<MarketplaceServices, PgTransactionalPool, MarketplaceServiceOptions>({
  manifest: marketplaceContextManifest,
  schemaSql: marketplaceSchemaSql,
  schemaMigrations: [
    ...inventoryDraftReceiptMigrations,
    {
      migrationId: "20261123_marketplace_request_terminal_witness",
      description: "Record actual first inserts and fence never-opened terminal recovery.",
      statements: [requestTerminalWitnessSchemaSql],
    },
    ...marketplaceUnloggedProjectionSchemaMigrations,
    ...marketplaceSupplyProjectionSchemaMigrations,
    ...marketplaceListingSchemaMigrations,
    ...marketplaceListingQuantitySchemaMigrations,
    ...marketplaceListingReadModelSchemaMigrations,
    ...marketplaceUnlistedStockSchemaMigrations,
    ...marketplaceOfferSchemaMigrations,
    ...marketplaceBuyerOfferPolicySchemaMigrations,
    ...offerPaymentAuthorizationMigrations,
    ...marketplaceManagedOfferSchemaMigrations,
    ...reviewSchemaMigrations,
    ...reviewOpportunityPublicationMigrations,
    ...marketplaceSellerMetricsSourceSchemaMigrations,
    ...marketplaceSellerMetricsSummarySchemaMigrations,
    ...marketplaceChannelInboundClampSchemaMigrations,
    ...platformPolicySchemaMigrations,
  ],
  retentionSweeps: marketplaceRetentionSweeps,
  retentionExemptions: marketplaceRetentionExemptions,
  createServices: (pool, options) => createMarketplaceServices(pool, options),
  buildApis: (services) => [
    { mountPath: "/api/marketplace", contextMountOrdinal: 1, router: buildMarketplaceApi(services) },
    { mountPath: "/api/marketplace", contextMountOrdinal: 2, router: buildReviewApi(services.reviews) },
    {
      mountPath: "/api/marketplace",
      contextMountOrdinal: 3,
      router: buildSellerMetricsApi(services.sellerMetrics),
    },
  ],
  buildMcpHandlers: (services) => {
    const listings = createMarketplaceListingMcpHandlers(services.listings);
    const offers = createMarketplaceOfferMcpHandlers(services.offers);
    const reviews = createMarketplaceReviewMcpHandlers(services.reviews);
    const sellerDesk = createSellerDeskMcpHandlers(services.sellerAttentionQueue);
    const unlistedStock = createUnlistedStockMcpHandlers(services.unlistedStock);
    const listingEvidencePolicy = createListingEvidencePolicyMcpHandlers(services.listingEvidencePolicies);

    return {
      toolHandlers: {
        ...listings.toolHandlers,
        ...offers.toolHandlers,
        ...reviews.toolHandlers,
        ...sellerDesk.toolHandlers,
        ...unlistedStock.toolHandlers,
        ...listingEvidencePolicy.toolHandlers,
      },
      resourceHandlers: {
        ...listings.resourceHandlers,
        ...offers.resourceHandlers,
        ...reviews.resourceHandlers,
      },
    };
  },
  projectionHandlerSets: (services) => services.projectors,
  buildSubscriptions: (services) => {
    const accountProjectionHandlers = buildMarketplaceAccountProjectionHandlers(services.db, {
      onAccountStatusChanged: (db, event, accountId) => emitBuyerAccountOfferMatchPatches(db, event, accountId),
    });
    const listingStockReactionHandlers = buildListingStockReactionHandlers(services.db, services.listings);
    const listingQuantityReactionHandlers = buildListingQuantityReactionHandlers(services.db, services.listings);

    return [
      ...buildEventSubscriptionsFromManifest({
        contextName: "marketplace",
        manifest: marketplaceContextManifest,
        handlers: {
          "catalog.marketplace-catalog-item-projection": () => buildMarketplaceCatalogProjectionHandlers(services.db),
          "catalog.marketplace-catalog-picture-projection": () =>
            buildMarketplaceCatalogPictureProjectionHandlers(services.db),
          "catalog.marketplace-listing-projection": () => buildMarketplaceListingProjectionHandlers(services.db),
          "identity.marketplace-identity-account-projection": () => accountProjectionHandlers,
          "inventory.marketplace-inventory-supply-projection": () =>
            buildMarketplaceInventoryProjectionHandlers(services.db, {
              onInventoryItemChanged: services.listings.reconcileInventoryCapacity,
            }),
          "marketplace.marketplace-identity-account-projection": () => accountProjectionHandlers,
          "marketplace.marketplace-listing-projection": () => buildMarketplaceListingProjectionHandlers(services.db),
          "identity.marketplace-review-account-source-projection": () =>
            buildReviewAccountProjectionHandlers(services.db),
          "ordering.marketplace-review-order-source-projection": () =>
            buildReviewOrderSourceProjectionHandlers(services.db, { outbox: services.notificationOutbox }),
          "fulfillment.marketplace-review-shipment-source-projection": () =>
            buildReviewShipmentSourceProjectionHandlers(services.db, {
              onDeliveredShipment: services.reviews.recordDeliveredShipmentReviewEligibility,
            }),
          "platform-operations.marketplace-review-support-source-projection": () =>
            buildReviewSupportSourceProjectionHandlers(services.db, { outbox: services.notificationOutbox }),
          "ordering.marketplace-seller-metrics-order-source-projection": () =>
            buildSellerMetricsOrderSourceProjectionHandlers(services.db, {
              resolvePolicy: services.policies.resolvePolicy,
            }),
          "fulfillment.marketplace-seller-metrics-shipment-source-projection": () =>
            buildSellerMetricsShipmentSourceProjectionHandlers(services.db, {
              resolvePolicy: services.policies.resolvePolicy,
            }),
          "platform-operations.marketplace-seller-metrics-support-source-projection": () =>
            buildSellerMetricsSupportSourceProjectionHandlers(services.db, {
              resolvePolicy: services.policies.resolvePolicy,
            }),
          "payments.marketplace-seller-metrics-payment-dispute-source-projection": () =>
            buildSellerMetricsPaymentDisputeProjectionHandlers(services.db, {
              resolvePolicy: services.policies.resolvePolicy,
            }),
          "settlement.marketplace-settlement-negative-balance-projection": () =>
            buildMarketplaceSettlementNegativeBalanceProjectionHandlers(services.listings),
          [`payments.${buyerPaymentInstrumentProjectionName}`]: () =>
            buildInstrumentProjection(services.recordBuyerInstrumentHandoff),
          [`marketplace.${authorizationProjectionName}`]: () => buildAuthorizationProjection(services.db),
        },
      }),
      ...buildEventReactionsFromManifest({
        contextName: "marketplace",
        manifest: marketplaceContextManifest,
        handlers: {
          "marketplace.marketplace.offer-payment-authorization-reconcile": () =>
            buildBuyerInstrumentReconciliation(services.offerPaymentAuthorization.reconcile),
          "ordering.marketplace-listing-quantity-reaction": () => listingQuantityReactionHandlers,
          "inventory.marketplace-listing-quantity-reaction": () => listingQuantityReactionHandlers,
          "inventory.marketplace-channel-sale-quantity-reaction": () =>
            buildChannelSaleQuantityReactionHandlers(services.db, services.listings),
          "inventory.marketplace-listing-stock-reaction": () => listingStockReactionHandlers,
          "marketplace.marketplace-listing-stock-reaction": () => listingStockReactionHandlers,
          "pricing.marketplace-managed-offer-reaction": () =>
            buildManagedOfferMarketPriceReactions(services.managedOfferWork),
          "platform-operations.marketplace-listing-moderation-reaction": () =>
            buildListingModerationReactionHandlers({ operatorUnlistListing: services.listings.operatorUnlistListing }),
          "platform-operations.marketplace-review-hold-reaction": () =>
            buildReviewHoldReactionHandlers({
              recordSupportRequestOpened: services.reviews.recordSupportRequestOpened,
              recordSupportRequestTerminal: services.reviews.recordSupportRequestTerminal,
            }),
          "platform-operations.marketplace-review-scoring-reaction": () =>
            buildReviewScoringReactionHandlers({
              recordSupportFact: services.reviews.recordReviewScoringSupportFact,
            }),
          "platform-operations.marketplace-review-moderation-reaction": () =>
            buildReviewModerationReactionHandlers({
              operatorWithdrawReview: services.reviews.operatorWithdrawReview,
              operatorRedactReviewFeedback: services.reviews.operatorRedactReviewFeedback,
              operatorWithdrawReviewReply: services.reviews.operatorWithdrawReviewReply,
            }),
        },
      }),
    ];
  },
  seed: seedMarketplaceContextDatabase,
  inspectSeedState: (pool) => inspectMarketplaceSeedState(pool),
});

const contextModule = {
  ...baseModule,
  buildProjectionGroups: (): readonly BcProjectionGroup[] =>
    (baseModule.projectionGroups ?? []).map((group) =>
      group.projectionName === "marketplace-catalog-item-projection" ||
      group.projectionName === "marketplace-listing-projection"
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
              if (group.resetStrategy === "truncate-owned-tables" && group.ownedTables.length > 0) {
                await db.query(`TRUNCATE TABLE ${group.ownedTables.map(assertSqlIdentifier).join(", ")}`);
              }
            }),
          }
        : group,
    ),
};

export const module = {
  ...contextModule,
  realtime: {
    store: marketplaceRealtimeManifest,
    wakeAndMaintenance: true,
    topicPolicy: marketplaceRealtimeTopicPolicyManifest,
  } satisfies RealtimeContextOwner,
  workerJobFactories: {
    createMarketplaceReviewOpportunityPublicationRunners,
    createMarketplaceManagedOfferWorkRunners,
    createMarketplaceUnlistedStockWorkRunners,
    createMarketplaceReviewWindowSweepRunners,
    createMarketplaceReviewOpportunityReminderSweepRunners,
    createMarketplaceSellerAvailabilityRestoreSweepRunners,
    createMarketplaceSellerAwayWindowStartSweepRunners,
  },
};
