import {
  createChannelsEbayAccountDeletionReceiptExpiryRunners,
  createChannelsEbayAccountDeletionConsumerRunners,
  createChannelsConnectorLivenessSweepRunners,
  createChannelsEbayCredentialRefreshRunners,
  createChannelsEbaySellerSetupReconciliationRunners,
  createChannelsEbayListingCheckRunners,
  createChannelsEbayListingLabelRunners,
  createChannelsEbayListingStockRunners,
  createChannelsEbayListingPhotoRunners,
  createChannelsEbayCardOriginRunners,
  createChannelsEbayListingComparisonRunners,
  createChannelsListingRecheckRunners,
  createChannelsOutboundRunners,
  createChannelsScheduledReconciliationRunners,
} from "./support/runtime-support/worker-jobs";
export { default as contextManifest } from "./context.json" with { type: "json" };
export { type ChannelEnvironment } from "./features/connections/domain/contracts";
export {
  TCGPLAYER_CONNECTOR_EXTENSION_ID,
  TCGPLAYER_CONNECTOR_EXTENSION_KEY,
  TCGPLAYER_CONNECTOR_REDIRECT_URI,
} from "./features/connector-client/domain/identity";
export { buildConnectorManifest } from "./features/connector-client/domain/connector-manifest";
export { channelProviderRegistry, createChannelProviderRegistry } from "./features/publication-port/api/registry";
export { createChannelListingCompositionRuntime } from "./features/listing-composition/api/runtime";
export { type ChannelListingCompositionServices } from "./features/listing-composition/api/runtime";
export { assertChannelListingDelistDirective } from "./features/listing-composition/domain/codecs";
export {
  buildChannelCategorySourceKeys,
  buildChannelConditionSourceKeys,
  buildChannelGradedAttributeSourceEntries,
  channelCompositionProfileRegistry,
  createChannelCompositionProfileRegistry,
  deriveChannelListingId,
  deriveChannelSelectedOptionKey,
} from "./features/listing-composition/domain/canonical";
export { composeChannelListingPublication } from "./features/listing-composition/domain/compose";
export { parseChannelListingCompositionInput } from "./features/listing-composition/domain/parse";
export { type ChannelMappingCandidate } from "./features/listing-composition/domain/configuration";
export {
  channelCompositionProgrammingErrors,
  channelListingPublishStates,
  channelMappingConfidenceTiers,
  channelMappingDimensions,
  channelMappingReviewStatuses,
  channelPublicationBlockingReasons,
  channelPublicationConfigurationBlockingReasons,
  channelPublicationListingBlockingReasons,
} from "./features/listing-composition/domain/contracts";
export {
  type ChannelCommandRefusal,
  type ChannelCommandResult,
  type ChannelCompositionProfile,
  type ChannelCompositionProfileRegistry,
  type ChannelCompositionProgrammingError,
  type ChannelListingCompositionInput,
  type ChannelListingCompositionResult,
  type ChannelListingDelistDirective,
  type ChannelListingDesiredStateChangedData,
  type ChannelListingEvent,
  type ChannelListingLinkState,
  type ChannelMappingConfidenceTier,
  type ChannelMappingDimension,
  type ChannelMappingResolution,
  type ChannelMappingReviewPage,
  type ChannelMappingReviewStatus,
  type ChannelPublicationAdoption,
  type ChannelPublicationBlockingReason,
  type ChannelPublicationConnectionDetail,
  type ChannelPublicationConnectionSummary,
  type ChannelPublicationOutcome,
  type ChannelPublicationSettings,
  type ChannelReferenceRead,
  type ChannelReferenceResolution,
  type ParseChannelListingCompositionInputResult,
} from "./features/listing-composition/domain/contracts";
export { type ChannelListingReconciliationScope } from "./features/listing-composition/domain/reconciliation";
export {
  channelExecutionModes,
  channelPublicationRejectionCodes,
  type ChannelExecutionMode,
  type ChannelFetchBoundedUnknownReason,
  type ChannelProviderDescriptor,
  type ChannelProviderIdentity,
  type ChannelProviderRegistry,
  type ChannelPublicationAttribute,
  type ChannelPublicationCapability,
  type ChannelPublicationDraft,
  type ChannelPublicationPrice,
  type ChannelPublicationRejection,
  type ChannelPublicationRejectionCode,
  type ChannelPublicationResult,
  type ChannelPublicationSuccess,
  type ChannelSaleFetchResult,
  type ChannelSaleLineV1,
  type ChannelStateFetchResult,
  type ChannelStateLineV1,
  type DelistListingInput,
  type PublishListingInput,
  type ResolvedChannelProvider,
  type ResolvedChannelPublication,
  type UpdatePriceQuantityInput,
} from "./features/publication-port/domain/contracts";
import {
  buildEventReactionsFromManifest,
  buildEventSubscriptionsFromManifest,
  defineBoundedContextModule,
  type BcContextManifest,
} from "@chase-sets/bounded-context-module";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import contextManifest from "./context.json" with { type: "json" };
import { buildChannelsApi } from "./api";
import { createEbayAccountDeletionRuntime } from "./features/ebay-account-deletion/api/runtime";
import { createEbayConnectionRuntime } from "./features/ebay-connection/api/runtime";
import { ebayFetch } from "./features/ebay-connection/api/ebay-fetch";
import { createEbayAccountClosure } from "./features/ebay-connection/api/account-closure";
import { createAccountClosure } from "./features/account-closure/api/account-closure";
import { createTcgplayerAccountClosure } from "./features/account-closure/api/tcgplayer";
import { buildAccountClosureReactions } from "./features/account-closure/integrations/account-closure";
import { closedEbayAccountMigrations } from "./features/ebay-connection/read-model/closed-account";
import {
  ebayConnectionRetentionSweeps,
  ebayListingCheckRetention,
} from "./features/ebay-connection/read-model/retention-policy";
import { listingCheckMigrations } from "./features/ebay-connection/read-model/listing-checks-schema";
import { listingCensusBudgetMigrations } from "./features/ebay-connection/read-model/listing-census-budget";
import { createEbayOrderRuntime } from "./features/ebay-orders/api/runtime";
import {
  ebayOrderRetentionExemptions,
  ebayOrderRetentionSweeps,
  ebayOrderSchemaMigrations,
} from "./features/ebay-orders/read-model/schema";
import { buildSellerMarketEvidenceErasureReactions } from "./features/connector-feed/integrations/seller-market-evidence-erasure";
import {
  ebayCredentialRefreshSchemaSql,
  ebayCredentialRefreshSchemaMigrations,
} from "./features/ebay-connection/read-model/refresh-schema";
import {
  ebayConnectionSchemaSql,
  ebayConnectionSchemaMigrations,
  ebaySellerSetupSchemaSql,
  ebaySellerSetupSchemaMigrations,
} from "./features/ebay-connection/read-model/schema";
import { createEbaySellerSetupRuntime } from "./features/ebay-connection/api/setup-runtime";
import { createEbaySellerSetupReconciliation } from "./features/ebay-connection/api/setup-reconciliation";
import { createEbaySellerSetupReconciliationProjector } from "./features/ebay-connection/read-model/setup-reconciliation-projection";
import { ebaySellerSetupReconciliationMigrations } from "./features/ebay-connection/read-model/setup-reconciliation-schema";
import { ebaySetupDeclaration, type EbayOAuthConfiguration } from "./features/ebay-connection/domain/configuration";
import { createEbayReceiptStaffRoutes } from "./features/ebay-account-deletion/api/staff-route";
import { createEbayReceiptExpiryStore } from "./features/ebay-account-deletion/read-model/expiry";
import { createEbayAccountDeletionConsumer } from "./features/ebay-account-deletion/api/consumer";
import {
  ebayDeletionConsumerSchemaSql,
  ebayDeletionConsumerSchemaMigrations,
} from "./features/ebay-account-deletion/read-model/consumer-schema";
import { accountScopedWorkerContext } from "./support/runtime-support/worker-jobs";
import { ebayReceiptCustomRetention } from "./features/ebay-account-deletion/read-model/retention-policy";
import { ebayReceiptSchemaSql, ebayReceiptSchemaMigrations } from "./features/ebay-account-deletion/read-model/schema";
import {
  createEbayNotificationKeyNames,
  ebayNotificationKeyNameMigrations,
} from "./features/ebay-account-deletion/read-model/key-names";
import { createChannelConnectionRuntime } from "./features/connections/api/runtime";
import { createConnectionPolicyAuthority } from "./features/connections/api/policy-authority";
import type {
  ChannelConnectionHostPorts,
  ChannelStorageLocationAuthorityResolver,
} from "./features/connections/domain/contracts";
import { createChannelListingCompositionRuntime } from "./features/listing-composition/api/runtime";
import { assertChannelListingDelistDirective } from "./features/listing-composition/domain/codecs";
import { createChannelCompositionProfileRegistry } from "./features/listing-composition/domain/canonical";
import {
  buildChannelCatalogDesiredStateReactionHandlers,
  buildChannelInventoryDesiredStateReactionHandlers,
  buildChannelMarketplaceDesiredStateReactionHandlers,
  buildChannelOwnedDesiredStateReactionHandlers,
} from "./features/listing-composition/integrations/reactions";
import { afterPublicationFacts } from "./features/listing-composition/integrations/facts-gate";
import {
  channelListingCompositionSchemaMigrations,
  channelListingCompositionSchemaSql,
} from "./features/listing-composition/read-model/schema";
import {
  buildChannelCatalogFactsProjectionHandlers,
  buildChannelConnectionFactsProjectionHandlers,
  buildChannelInventoryFactsProjectionHandlers,
  buildChannelMarketplaceFactsProjectionHandlers,
} from "./features/listing-composition/read-model/facts-projection";
import { buildChannelListingStateProjectionHandlers } from "./features/listing-composition/read-model/state-projection";
import { buildTcgplayerCsvProjectionHandlers } from "./features/tcgplayer-csv/read-model/projection";
import { channelProviderRegistry, channelProviderRegistryWith } from "./features/publication-port/api/registry";
import { createEbayPublicationRuntime } from "./features/ebay-publication/api/runtime";
import type { OutboundSyncRuntimeDependencies } from "./features/outbound-sync/domain/contracts";
import { createEbayNewListings, type SellerListingPhotos } from "./features/ebay-publication/api/new-listings";
import {
  ebayNewListingMigrations,
  ebayNewListingRetentionSweeps,
} from "./features/ebay-publication/read-model/new-listings";
import { createEbayListingLabels } from "./features/ebay-listing-labels/api/runtime";
import { ebayListingLabelRetention } from "./features/ebay-listing-labels/read-model/retention-policy";
import { ebayListingLabelMigrations } from "./features/ebay-listing-labels/read-model/store";
import { createEbayListingStock, type ListedSlabPort } from "./features/ebay-listing-stock/api/runtime";
import { createEbayCardOrigins } from "./features/ebay-card-origins/api/runtime";
import { ebayCardOriginRetention } from "./features/ebay-card-origins/read-model/retention-policy";
import { ebayCardOriginMigrations } from "./features/ebay-card-origins/read-model/schema";
import { ebayListingStockRetention } from "./features/ebay-listing-stock/read-model/retention-policy";
import { ebayListingStockMigrations } from "./features/ebay-listing-stock/read-model/schema";
import { createEbayListingPhotos, type DraftPhotoPort } from "./features/ebay-listing-photos/api/runtime";
import { ebayListingPhotoRetention } from "./features/ebay-listing-photos/read-model/retention-policy";
import { ebayListingPhotoMigrations } from "./features/ebay-listing-photos/read-model/schema";
import { requestPhotosWithCards } from "./features/ebay-listing-photos/read-model/store";
import { createEbayOutsideChanges } from "./features/ebay-publication/api/outside-changes";
import { createChannelListingRecheck } from "./features/listing-composition/api/listing-recheck";
import {
  ebayListingLookMigrations,
  ebayListingLookRetentionExemptions,
} from "./features/ebay-publication/read-model/outside-changes";
import { ebayCompositionProfiles, ebayOutboundBudgets } from "./features/ebay-publication/domain/profile";
import { createPolicyCache } from "@chase-sets/platform-policy/cache";
import type { PolicyDefinition } from "@chase-sets/platform-policy/define-policy";
import { createPolicyResolver } from "@chase-sets/platform-policy/resolver";
import { createPolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { createOutboundSyncRuntime } from "./features/outbound-sync/api/runtime";
import { outboundOperationBudgetPolicy } from "./features/outbound-sync/domain/policy";
import { createChannelListingPublicationOutcomeRecorder } from "./features/outbound-sync/integrations/listing-composition";
import { outboundSyncSchemaMigrations, outboundSyncSchemaSql } from "./features/outbound-sync/read-model/schema";
import { reportTrackingWriteBack } from "./features/outbound-sync/api/report-tracking-writeback";
import { buildTrackingWriteBackProjectionHandlers } from "./features/outbound-sync/read-model/tracking-writeback-projection";
import { outboundWriteBackRetentionExemptions } from "./features/outbound-sync/read-model/retention-policy";
import { createTcgplayerCsvRuntime } from "./features/tcgplayer-csv/api/runtime";
import { tcgplayerCompositionProfiles } from "./features/tcgplayer-csv/domain/profile";
import { createTcgplayerClaimedReservationRunSettlementPort } from "./features/tcgplayer-csv/integrations/outbound-sync-settlement";
import { tcgplayerCsvSchemaMigrations, tcgplayerCsvSchemaSql } from "./features/tcgplayer-csv/read-model/schema";
import {
  channelStockAllocationBufferPolicy,
  resolveChannelStockAllocationBufferPolicy,
} from "./features/listing-composition/domain/allocation";
import { platformPolicySchemaMigrations, platformPolicySchemaSql } from "@chase-sets/platform-policy/schema";
import {
  channelConnectionSchemaMigrations,
  channelConnectionSchemaSql,
} from "./features/connections/read-model/schema";
import type { RecordExternalChannelSale } from "@chase-sets/inventory/server";
import type { ChannelSaleCanceller, ChannelSaleHolds } from "./features/reconciliation/domain/contracts";
import { createChannelReconciliationRuntime } from "./features/reconciliation/api/runtime";
import { readPersistedClaimedState } from "./features/reconciliation/read-model/claimed";
import { readReconciliationConnection } from "./features/reconciliation/read-model/source";
import type { ChannelsServices } from "./support/runtime-support/services";
import {
  createChannelCredentialRuntime,
  type ChannelCredentialCapabilityBinding,
} from "./features/credentials/api/runtime";
import type { ChannelCredentialKeyring } from "./features/credentials/domain/contracts";
import {
  channelCredentialSchemaSql,
  channelCredentialSchemaMigrations,
} from "./features/credentials/read-model/schema";
import { createConnectionHealthRuntime } from "./features/connection-health/api/runtime";
import { resolveChannelHealthPolicy } from "./features/connection-health/api/policy";
import { channelHealthSchemaMigrations, channelHealthSchemaSql } from "./features/connection-health/read-model/schema";
import type { MarketplaceChannelInboundClampCapability } from "./support/request-support/marketplace-channel-inbound-clamp";
import { createManualSyncRuntime } from "./features/manual-sync/api/runtime";
import { inspectManualSyncSeedState, seedManualSyncScenario } from "./features/manual-sync/api/seed";
import { manualSyncSchemaMigrations, manualSyncSchemaSql } from "./features/manual-sync/read-model/schema";
import { manualSyncRetentionExemptions } from "./features/manual-sync/read-model/retention-policy";
import { channelOutboundKillSwitchPolicy, channelReconciliationPolicy } from "./features/reconciliation/domain/policy";
import {
  channelReconciliationSchemaMigrations,
  channelReconciliationSchemaSql,
} from "./features/reconciliation/read-model/schema";
import { createConnectionAttentionRuntime } from "./features/connection-attention/api/runtime";
import {
  channelAttentionSchemaSql,
  channelAttentionSchemaMigrations,
} from "./features/connection-attention/read-model/schema";
import type { ConnectorOAuthService, ConnectorPairingRevocation } from "./support/request-support/connector-oauth";
import { createConnectorFeedRuntime } from "./features/connector-feed/api/runtime";
import {
  createChannelsEventStore,
  createConnectionEpochs,
  createConnectionPersistence,
  type ConnectionConsumerTopology,
} from "./features/connections/api/owner-epochs";
import { createVersionedConnectionAuthority } from "./features/connections/api/versioned-connection-authority";
import { createConnectorCredentialRoutes } from "./features/connector-feed/api/routes";
import { connectorFeedSchemaMigrations, connectorFeedSchemaSql } from "./features/connector-feed/read-model/schema";
import {
  connectorInboundSchemaMigrations,
  connectorInboundSchemaSql,
} from "./features/connector-feed/read-model/inbound-schema";
import { createConnectorTransport } from "./features/connector-feed/api/transport";
import type { ChannelSkuReadPort } from "./features/connector-feed/domain/sku-reads";
import { createStagedImportDispatchPolicyReader } from "./features/connector-feed/api/staged-import-dispatch-policy";
import { createStagedImportDispatchPolicyRoutes } from "./features/connector-feed/api/staged-import-dispatch-policy-routes";
import { createConnectorLivenessReader } from "./features/connector-feed/read-model/liveness";
import {
  connectorLivenessSchemaSql,
  connectorLivenessSchemaMigrations,
} from "./features/connector-feed/read-model/liveness-schema";
import { createConnectorTransportRoutes } from "./features/connector-feed/api/transport-routes";
import { connectorTransportPolicy, decodeConnectorPolicy } from "./features/connector-feed/domain/policy";
import { createTcgplayerOrderRuntime } from "./features/tcgplayer-orders/api/runtime";
import { tcgplayerLineCardRetention } from "./features/tcgplayer-orders/read-model/retention-policy";
import { tcgplayerSellerAccountClosed } from "./features/tcgplayer-orders/read-model/seller-binding";
import { createLiveExportListingLinks } from "./features/live-export-snapshot/api/listing-links";
import { createTcgplayerLiveExportSnapshotRuntime } from "./features/live-export-snapshot/api/runtime";
import type { LiveExportShadowImportPort } from "./features/live-export-snapshot/domain/shadow-import";
import {
  liveExportSnapshotSchemaSql,
  liveExportSnapshotSchemaMigrations,
} from "./features/live-export-snapshot/read-model/schema";
import {
  tcgplayerOrdersSchemaSql,
  tcgplayerOrdersSchemaMigrations,
} from "./features/tcgplayer-orders/read-model/schema";
import { createConnectorInboundReader } from "./features/connector-feed/read-model/inbound";
import {
  connectorInboundRetentionExemptions,
  connectorInboundRetentionSweeps,
  sellerMarketEvidenceRetentionSweeps,
} from "./features/connector-feed/read-model/retention-policy";

import { createFulfillmentObservationRuntime } from "./features/order-fulfillment-observations/api/runtime";
import { buildFulfillmentItemProjection } from "./features/order-fulfillment-observations/read-model/item-projection";
import { buildFulfillmentObservationReactions } from "./features/order-fulfillment-observations/integrations/reactions";
import {
  fulfillmentObservationSchemaSql,
  fulfillmentObservationSchemaMigrations,
  fulfillmentObservationRetentionSweeps,
  fulfillmentObservationRetentionExemptions,
} from "./features/order-fulfillment-observations/read-model/schema";

import { createEbayAccountDeletionRoutes } from "./features/ebay-account-deletion/api/route";
import { createEbayDeletionKeyAuthority } from "./features/ebay-account-deletion/api/signature";
import type { EbayAccountDeletionConfiguration } from "./features/ebay-account-deletion/domain/configuration";
import { createSaleEarningsMcpHandlers } from "./features/sale-earnings/api/mcp";
import { createSaleEarnings, type SaleEarningsPorts } from "./features/sale-earnings/api/runtime";
import { createStampCost } from "./features/sale-earnings/api/stamp-cost";
import type { ProviderWebhookTelemetry } from "@chase-sets/http/provider-errors";

const channelsContextManifest = contextManifest as BcContextManifest;
type ChannelsHostPorts = ChannelConnectionHostPorts &
  SaleEarningsPorts &
  Readonly<{
    channelCredentialKeyring?: ChannelCredentialKeyring | null;
    ebayAccountDeletionConfiguration?: EbayAccountDeletionConfiguration | null;
    ebayOAuthConfiguration?: EbayOAuthConfiguration | null;
    webhookTelemetry?: ProviderWebhookTelemetry;
    channelCredentialCapabilities?: readonly ChannelCredentialCapabilityBinding[];
    marketplaceChannelInboundClamp?: MarketplaceChannelInboundClampCapability;
    channelSaleRecorder: RecordExternalChannelSale;
    /** Hears of recorded sales whose channel cancelled the order; a host that reads channel orders has to supply it. */
    channelSaleCanceller?: ChannelSaleCanceller;
    /** Holds stock while the seller is asked which card sold; a host that reads TCGplayer orders has to supply it. */
    channelSaleHolds?: ChannelSaleHolds;
    readChannelHealthHold?: (connectionId: string) => Promise<boolean>;
    connectorOAuth?: ConnectorOAuthService;
    /** For a host that ends pairings but never serves an extension. */
    connectorPairingRevocation?: ConnectorPairingRevocation;
    connectionConsumers?: ConnectionConsumerTopology;
    /** Governed TCGplayer order-pull authority; absent until bound, which denies scheduling. */
    resolveTcgplayerOrderPullAuthority?: () => Promise<unknown>;
    /** Inventory's channel SKU links and stock counts; absent, connectors are never asked to read SKUs. */
    channelSkuReads?: ChannelSkuReadPort;
    /** Marketplace's public photos of a seller's active listings; absent, nothing new can be listed on eBay. */
    sellerListingPhotos?: SellerListingPhotos;
    /** Lets sellers give their existing eBay listings custom labels; absent or false, none is offered or sent. */
    ebayListingLabelsEnabled?: boolean;
    /** Lets sellers add the graded cards in their eBay listings to inventory; absent or false, nothing is read or added. */
    ebayListingStockEnabled?: boolean;
    /** Inventory's one item and draft listing per confirmed eBay listing; absent, sellers see nothing of it. */
    listedSlabs?: ListedSlabPort;
    /** Lets sellers bring the photos of those listings into the new drafts; absent or false, no photo is read. */
    ebayListingPhotosEnabled?: boolean;
    /** Marketplace's draft listings and their photos; absent, sellers see nothing of it. */
    draftListingPhotos?: DraftPhotoPort;
    /** Compares managed eBay listings with Chase Sets; absent or false, none is looked at. */
    ebayListingComparisonEnabled?: boolean;
    /** Checks every managed listing against what Chase Sets wants once a day; absent or false, none is looked at. */
    channelListingRecheckEnabled?: boolean;
    /** Inventory's check of each automatic TCGplayer Live export; absent, exports persist as snapshots only. */
    liveExportShadowImports?: LiveExportShadowImportPort;
    /** Inventory's account-scoped legacy cutover fence; absent for contexts without migration. */
    /** `transaction` is the open Channels transaction, which a host sharing one pool must read through. */
    readInventoryCutoverHold?: (
      accountId: string,
      transaction: PgQueryable,
    ) => Promise<Readonly<{ held: boolean; reason: "cutover" | null }>>;
  }>;

const contextModule = defineBoundedContextModule<ChannelsServices, PgTransactionalPool, ChannelsHostPorts>({
  manifest: channelsContextManifest,
  schemaSql: `${platformPolicySchemaSql}\n${channelConnectionSchemaSql}\n${channelCredentialSchemaSql}\n${channelListingCompositionSchemaSql}\n${outboundSyncSchemaSql}\n${tcgplayerCsvSchemaSql}\n${channelHealthSchemaSql}\n${manualSyncSchemaSql}\n${channelReconciliationSchemaSql}\n${channelAttentionSchemaSql}\n${connectorFeedSchemaSql}\n${connectorInboundSchemaSql}\n${tcgplayerOrdersSchemaSql}\n${connectorLivenessSchemaSql}\n${fulfillmentObservationSchemaSql}\n${liveExportSnapshotSchemaSql}\n${ebayReceiptSchemaSql}\n${ebayConnectionSchemaSql}\n${ebaySellerSetupSchemaSql}\n${ebayCredentialRefreshSchemaSql}\n${ebayDeletionConsumerSchemaSql}`,
  schemaMigrations: [
    ...ebayReceiptSchemaMigrations,
    ...ebayNotificationKeyNameMigrations,
    ...channelConnectionSchemaMigrations,
    ...channelCredentialSchemaMigrations,
    ...ebayConnectionSchemaMigrations,
    ...ebayCredentialRefreshSchemaMigrations,
    ...ebaySellerSetupSchemaMigrations,
    ...ebaySellerSetupReconciliationMigrations,
    ...listingCheckMigrations,
    ...listingCensusBudgetMigrations,
    ...closedEbayAccountMigrations,
    ...ebayOrderSchemaMigrations,
    ...ebayNewListingMigrations,
    ...ebayListingLabelMigrations,
    ...ebayListingStockMigrations,
    ...ebayListingPhotoMigrations,
    ...ebayCardOriginMigrations,
    ...ebayListingLookMigrations,
    ...ebayDeletionConsumerSchemaMigrations,
    ...channelListingCompositionSchemaMigrations,
    ...outboundSyncSchemaMigrations,
    ...tcgplayerCsvSchemaMigrations,
    ...channelHealthSchemaMigrations,
    ...manualSyncSchemaMigrations,
    ...channelReconciliationSchemaMigrations,
    ...channelAttentionSchemaMigrations,
    ...connectorFeedSchemaMigrations,
    ...connectorInboundSchemaMigrations,
    ...tcgplayerOrdersSchemaMigrations,
    ...liveExportSnapshotSchemaMigrations,
    ...connectorLivenessSchemaMigrations,
    ...fulfillmentObservationSchemaMigrations,
    ...platformPolicySchemaMigrations,
  ],
  retentionSweeps: [
    ...connectorInboundRetentionSweeps,
    ...sellerMarketEvidenceRetentionSweeps,
    ...fulfillmentObservationRetentionSweeps,
    ...ebayConnectionRetentionSweeps,
    ...ebayOrderRetentionSweeps,
    ...ebayNewListingRetentionSweeps,
  ],
  retentionExemptions: [
    ...outboundWriteBackRetentionExemptions,
    ...ebayReceiptCustomRetention,
    ...manualSyncRetentionExemptions,
    ...connectorInboundRetentionExemptions,
    ...fulfillmentObservationRetentionExemptions,
    ...ebayListingCheckRetention,
    ...ebayListingLabelRetention,
    ...ebayListingStockRetention,
    ...ebayListingPhotoRetention,
    ...ebayCardOriginRetention,
    ...tcgplayerLineCardRetention,
    ...ebayOrderRetentionExemptions,
    ...ebayListingLookRetentionExemptions,
  ],
  seedProfiles: ["scenario-seed"],
  seed: (pool, services) => seedManualSyncScenario(pool, services),
  inspectSeedState: inspectManualSyncSeedState,
  createServices: (pool, ports) => {
    if (!ports?.channelSaleRecorder) {
      throw new Error("Channels reconciliation requires the typed Inventory channelSaleRecorder host port.");
    }
    const eventStore = createChannelsEventStore({
      pool,
      wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "channels" }),
    });
    const channelSaleCanceller: ChannelSaleCanceller =
      ports.channelSaleCanceller ??
      (async () => {
        throw new Error("Cancelled channel sales require the typed Inventory channelSaleCanceller host port.");
      });
    const holdsMissing = async () => {
      throw new Error("Asking which card sold requires the typed Inventory channelSaleHolds host port.");
    };
    const connectionEpochs = createConnectionEpochs(pool, ports.connectionConsumers);
    const connectionStore = createConnectionPersistence(eventStore, connectionEpochs);
    const connectionHealth = createConnectionHealthRuntime({
      db: pool,
      eventStore,
      connectorLiveness: createConnectorLivenessReader(pool),
      resolvePolicy: (db, at) => resolveChannelHealthPolicy(eventStore, db, at),
    });
    const ebayConnection = createEbayConnectionRuntime({
      db: pool,
      eventStore,
      connectionEpochs,
      connectionHealth,
      configuration: ports.ebayOAuthConfiguration ?? null,
      keyring: ports.channelCredentialKeyring ?? null,
    });
    const connectorFeed = createConnectorFeedRuntime({
      db: pool,
      eventStore,
      oauth: ports?.connectorOAuth,
      pairingRevocation: ports?.connectorPairingRevocation,
      connectionEpochs,
      beforeConnectionLock: ebayConnection.beforeConnectionLock,
      disconnectEffect: ebayConnection.disconnectEffect,
    });
    const policyCache = createPolicyCache();
    const policies = createPolicyRuntime({
      eventStore,
      db: pool,
      cache: policyCache,
      commitSourceContextName: "channels",
    });
    // A caller holding a Channels transaction resolves through it: a cache miss on the pool would wait on a size-1 pool.
    const resolveChannelPolicy = <Value>(definition: PolicyDefinition<Value>, transaction?: PgQueryable) =>
      (transaction ? createPolicyResolver({ db: transaction, cache: policyCache }) : policies).resolvePolicy(
        definition,
      );
    const storageLocationAuthority: ChannelStorageLocationAuthorityResolver = {
      resolve: async (input) => {
        try {
          return (await ports.storageLocationAuthority?.resolve(input)) ?? null;
        } catch {
          return null;
        }
      },
      shipFrom: async (input) => (await ports.storageLocationAuthority?.shipFrom?.(input)) ?? null,
    };
    const connections = createChannelConnectionRuntime(
      {
        eventStore: connectionStore,
        db: pool,
        disconnectChannelConnection: connectorFeed.disconnectChannelConnection,
        accountClosed: (accountId) => tcgplayerSellerAccountClosed(pool, accountId),
      },
      {
        ...(ports ?? {}),
        setupResolver: {
          resolve: async (input) =>
            input.providerKey === "ebay"
              ? input.environment === ebayConnection.environment
                ? ebaySetupDeclaration(input.environment)
                : null
              : (ports.setupResolver ?? channelProviderRegistry.setupResolver).resolve(input),
        },
        policyAuthority: ports.policyAuthority ?? createConnectionPolicyAuthority(policies, pool),
        credentialAuthority: ports.credentialAuthority ?? ebayConnection.credentialAuthority,
        storageLocationAuthority,
      },
    );
    const compositionProfiles = createChannelCompositionProfileRegistry([
      ...tcgplayerCompositionProfiles,
      ...ebayCompositionProfiles,
    ]);
    // A caller holding a Channels transaction passes it: a second checkout would wait on a size-1 pool.
    const readChannelHealthHold: (connectionId: string, transaction?: PgQueryable) => Promise<boolean> =
      ports.readChannelHealthHold ??
      (async (connectionId, transaction) => {
        const connection = await readReconciliationConnection(transaction ?? pool, connectionId);
        if (!connection) return true;
        return (
          await connectionHealth.readConnectionHealth({ connectionId, accountId: connection.accountId }, transaction)
        ).systemPaused;
      });
    const listingComposition = createChannelListingCompositionRuntime({
      eventStore,
      transactionalEventStore: eventStore,
      db: pool,
      profiles: compositionProfiles,
      resolveChannelStockAllocationBufferPolicy: (db) =>
        resolveChannelStockAllocationBufferPolicy(
          async () => (await resolveChannelPolicy(channelStockAllocationBufferPolicy, db)).value,
        ),
    });
    const readAdditionalOutboundHold: OutboundSyncRuntimeDependencies["readAdditionalOutboundHold"] = async (
      { connectionId, providerIdentity },
      db,
    ) => {
      let killSwitch = null;
      try {
        killSwitch = (await resolveChannelPolicy(channelOutboundKillSwitchPolicy, db)).value;
      } catch {
        // A policy this process never loaded and cannot read fails closed as an operator hold.
      }
      const sources: ("health" | "operator-kill" | "cutover")[] = [];
      if (await readChannelHealthHold(connectionId, db)) sources.push("health");
      if (ports.readInventoryCutoverHold) {
        const cutover = await ports.readInventoryCutoverHold(
          (await readReconciliationConnection(db, connectionId))?.accountId ?? "",
          db,
        );
        if (cutover.held) sources.push("cutover");
      }
      if (
        killSwitch === null ||
        killSwitch.heldConnectionIds.includes(connectionId) ||
        killSwitch.heldProviderKeys.includes(providerIdentity.providerKey)
      ) {
        sources.push("operator-kill");
      }
      return { held: sources.length > 0, sources };
    };
    const resolveBuffer = (db: PgQueryable) =>
      resolveChannelStockAllocationBufferPolicy(
        async () => (await resolveChannelPolicy(channelStockAllocationBufferPolicy, db)).value,
      );
    const outboundSync = createOutboundSyncRuntime(
      {
        db: pool,
        compiledProviderBudgets: ebayOutboundBudgets,
        resolveBudgetPolicy: async () => (await policies.resolvePolicy(outboundOperationBudgetPolicy)).value,
        recordOutcome: createChannelListingPublicationOutcomeRecorder(listingComposition),
        recordTrackingWriteBackOutcome: async (db, operation, report, at) => {
          const outcome = report.outcome;
          const state = outcome.kind === "applied" ? "applied" : outcome.kind === "rejected" ? "rejected" : "unknown";
          const reason =
            outcome.kind === "applied"
              ? outcome.message
              : outcome.kind === "rejected"
                ? outcome.reason
                : outcome.reason;
          await reportTrackingWriteBack(eventStore, db, operation.tenantId, {
            operationId: operation.operationId,
            connectionId: operation.connectionId,
            sellerAccountId: operation.sellerAccountId,
            packageId: operation.packageId,
            recordId: operation.recordId,
            externalOrderReference: operation.externalOrderReference,
            labelReference: operation.payload.labelReference,
            attemptKey: operation.payload.attemptKey,
            kind: operation.operationKind === "tcgplayer-ship-without-tracking" ? "shipped-no-tracking" : "tracking",
            state,
            ...(reason ? { reason } : {}),
            occurredAt: at,
          });
        },
        claimedReservationRunSettlement: createTcgplayerClaimedReservationRunSettlementPort(eventStore),
        orderPull: {
          resolveAuthority: ports.resolveTcgplayerOrderPullAuthority ?? (async () => null),
          resolveConnectorPolicy: async (transaction) =>
            decodeConnectorPolicy((await resolveChannelPolicy(connectorTransportPolicy, transaction)).value),
        },
        liveExport: {
          resolveConnectorPolicy: async () =>
            decodeConnectorPolicy((await policies.resolvePolicy(connectorTransportPolicy)).value),
        },
        readAdditionalOutboundHold,
      },
      {
        assertDelistDirective: assertChannelListingDelistDirective,
      },
    );
    const ebayPublication = createEbayPublicationRuntime({
      db: pool,
      ebayConnection,
      listingComposition,
      outboundSync,
      transport: ebayFetch,
    });
    const reconciliation = createChannelReconciliationRuntime({
      db: pool,
      eventStore,
      outboundSync,
      channelSaleRecorder: ports.channelSaleRecorder,
      readClaimedChannelState: (input) => readPersistedClaimedState(pool, input),
      resolvePolicy: async () => {
        const resolved = await policies.resolvePolicy(channelReconciliationPolicy);
        const document = resolved.documentId === null ? null : await policies.getPolicyDocument(resolved.documentId);
        return { value: resolved.value, revision: document?.history?.length ?? 0 };
      },
      resolveKillSwitch: async () => (await policies.resolvePolicy(channelOutboundKillSwitchPolicy)).value,
      readHealthHold: readChannelHealthHold,
    });
    const tcgplayerCsv = createTcgplayerCsvRuntime({
      db: pool,
      eventStore,
      transactionalEventStore: eventStore,
      outboundSync,
      providerRegistry: channelProviderRegistry,
      compositionProfiles,
    });
    const manualSync = createManualSyncRuntime({
      db: pool,
      connections,
      tcgplayerCsv,
      connectorFeed,
      policies,
      marketplaceClamp: ports?.marketplaceChannelInboundClamp ?? { kind: "not-mounted" },
    });
    const ebayAccountDeletionReceipts = createEbayAccountDeletionRuntime(pool, ports.channelCredentialKeyring);
    const stampCost = createStampCost(eventStore);
    const ebayOrders = createEbayOrderRuntime({
      db: pool,
      eventStore,
      ebayConnection,
      channelSaleRecorder: ports.channelSaleRecorder,
      channelSaleCanceller,
      transport: ebayFetch,
    });
    const ebayOutsideChanges = createEbayOutsideChanges({
      db: pool,
      eventStore,
      ebayConnection,
      listingComposition,
      outboundSync,
      enabled: ports.ebayListingComparisonEnabled ?? false,
      context: accountScopedWorkerContext,
      transport: ebayFetch,
    });
    const channelListingRecheck = createChannelListingRecheck({
      db: pool,
      listingComposition,
      enabled: ports.channelListingRecheckEnabled ?? false,
      context: accountScopedWorkerContext,
    });
    const ebayListingPhotos = createEbayListingPhotos({
      db: pool,
      ebayConnection,
      enabled: ports.ebayListingPhotosEnabled ?? false,
      drafts: ports.draftListingPhotos,
    });
    return {
      connections,
      connectionAuthority: createVersionedConnectionAuthority(pool, eventStore, connectionEpochs),
      ebayConnection,
      ebaySellerSetup: createEbaySellerSetupRuntime({
        db: pool,
        eventStore,
        ebayConnection,
        storageLocationAuthority,
        connectionEpochs,
        health: connectionHealth,
        resolveBuffer,
      }),
      ebayOrders,
      ebayPublication,
      ebayNewListings: createEbayNewListings({
        db: pool,
        eventStore,
        ebayConnection,
        readHold: readAdditionalOutboundHold,
        resolveBuffer,
        readPhotos: ports.sellerListingPhotos,
        transport: ebayFetch,
      }),
      ebayListingLabels: createEbayListingLabels({
        db: pool,
        ebayConnection,
        enabled: ports.ebayListingLabelsEnabled ?? false,
        readHold: readAdditionalOutboundHold,
        resolveBuffer,
        transport: ebayFetch,
      }),
      ebayListingStock: createEbayListingStock({
        db: pool,
        ebayConnection,
        enabled: ports.ebayListingStockEnabled ?? false,
        slabs: ports.listedSlabs,
        requestPhotos: ebayListingPhotos.enabled ? requestPhotosWithCards : null,
      }),
      ebayListingPhotos,
      ebayCardOrigins: createEbayCardOrigins({
        db: pool,
        ebayConnection,
        marketplaceClamp: ports.marketplaceChannelInboundClamp ?? { kind: "not-mounted" },
        context: accountScopedWorkerContext,
      }),
      ebayOutsideChanges,
      channelListingRecheck,
      providerRegistry: channelProviderRegistryWith(ebayPublication.descriptors),
      ebaySellerSetupReconciliation: createEbaySellerSetupReconciliation({
        db: pool,
        eventStore,
        ebayConnection,
        health: connectionHealth,
      }),
      ebayAccountDeletion: {
        config: ports.ebayAccountDeletionConfiguration ?? null,
        telemetry: ports.webhookTelemetry,
        keyAuthority: createEbayDeletionKeyAuthority(
          ports.ebayAccountDeletionConfiguration?.applicationAuthority ?? null,
          ebayFetch,
          Date.now,
          ports.ebayAccountDeletionConfiguration?.applicationAuthority
            ? createEbayNotificationKeyNames(
                pool,
                ports.ebayAccountDeletionConfiguration.applicationAuthority.environment,
              )
            : null,
        ),
        recordReceipt: (notice) =>
          withPgTransaction(pool, (tx) => ebayAccountDeletionReceipts.recordEbayAccountDeletionReceipt(tx, notice)),
      },
      storageLocationAuthority,
      credentials: createChannelCredentialRuntime(ports.channelCredentialKeyring, ports.channelCredentialCapabilities),
      ebayAccountDeletionReceipts,
      ebayReceiptExpiry: createEbayReceiptExpiryStore(pool),
      closeAccountConnections: createAccountClosure({
        db: pool,
        parts: [createEbayAccountClosure, createTcgplayerAccountClosure].map((createPart) =>
          createPart({ db: pool, connectionEpochs, connectorFeed, context: accountScopedWorkerContext }),
        ),
      }),
      ebayAccountDeletionConsumer: createEbayAccountDeletionConsumer({
        db: pool,
        connectionEpochs,
        ebayConnection,
        connectorFeed,
        context: accountScopedWorkerContext,
      }),
      connectionHealth,
      connectionAttention: createConnectionAttentionRuntime({ db: pool, eventStore, connectionHealth }),
      listingComposition,
      outboundSync,
      reconciliation: ebayOutsideChanges.withEbayDifferences(reconciliation),
      fulfillmentObservations: createFulfillmentObservationRuntime({
        db: pool,
        eventStore,
        readAdmittedConnectorInboundEvents: createConnectorInboundReader(pool),
        askShipTo: ebayOrders.shippingAddresses,
      }),
      saleEarnings: { ...createSaleEarnings(pool, ports, stampCost), saveStampCost: stampCost.save },
      tcgplayerOrders: createTcgplayerOrderRuntime({
        db: pool,
        readAdmittedConnectorInboundEvents: createConnectorInboundReader(pool),
        channelSaleRecorder: ports.channelSaleRecorder,
        channelSaleCanceller,
        channelSaleHolds: ports.channelSaleHolds ?? { hold: holdsMissing, release: holdsMissing },
        ...(ports.channelSkuReads ? { readStockCount: ports.channelSkuReads.stockCount } : {}),
        backdatingAttentionAfterMs: async () =>
          (await policies.resolvePolicy(channelReconciliationPolicy)).value.backdatingAttentionAfterMs,
      }),
      liveExportSnapshots: {
        ...createTcgplayerLiveExportSnapshotRuntime({
          db: pool,
          readAdmittedConnectorInboundEvents: createConnectorInboundReader(pool),
          resolveConnectorPolicy: async () =>
            decodeConnectorPolicy((await policies.resolvePolicy(connectorTransportPolicy)).value),
          ...(ports.liveExportShadowImports ? { shadowImport: ports.liveExportShadowImports } : {}),
          ...(ports.channelSkuReads ? { noteListed: ports.channelSkuReads.noteListed } : {}),
        }),
        ...createLiveExportListingLinks({
          db: pool,
          ...(ports.channelSkuReads ? { readSkuProducts: ports.channelSkuReads.products } : {}),
          linkListing: listingComposition.linkExistingChannelListing,
          context: accountScopedWorkerContext,
        }),
      },
      tcgplayerCsv,
      manualSync,
      connectorFeed: {
        ...connectorFeed,
        readStagedImportDispatchPolicy: createStagedImportDispatchPolicyReader(eventStore, connectorFeed),
        ...createConnectorLivenessReader(pool),
        ...createConnectorTransport({
          db: pool,
          authority: connectorFeed,
          outboundSync,
          registry: channelProviderRegistry,
          stagedRuns: tcgplayerCsv,
          resolvePolicy: () => policies.resolvePolicy(connectorTransportPolicy),
          ...(ports.channelSkuReads ? { skuReads: ports.channelSkuReads } : {}),
          eventStore,
        }),
      },
      db: pool,
      policies,
      projectors: [
        ...connections.projectors,
        createEbaySellerSetupReconciliationProjector(pool),
        ...listingComposition.projectors,
        ...policies.projectors,
        ...tcgplayerCsv.projectors,
      ],
    };
  },
  buildApis: (services) => [
    {
      mountPath: "/api/channels",
      contextMountOrdinal: 1,
      router: createEbayReceiptStaffRoutes(services.ebayAccountDeletionReceipts).route("/", buildChannelsApi(services)),
    },
    {
      mountPath: "/channel-connector/oauth",
      contextMountOrdinal: 2,
      router: createConnectorCredentialRoutes(services.connectorFeed, services.db)
        .route(
          "/",
          createStagedImportDispatchPolicyRoutes(services.connectorFeed.readStagedImportDispatchPolicy, services.db),
        )
        .route("/", createConnectorTransportRoutes(services.connectorFeed, services.db)),
    },
    {
      mountPath: "/api/channels-webhooks",
      contextMountOrdinal: 3,
      router: createEbayAccountDeletionRoutes(services.ebayAccountDeletion),
    },
  ],
  buildMcpHandlers: (services) => ({
    toolHandlers: createSaleEarningsMcpHandlers(services.saleEarnings),
    resourceHandlers: {},
  }),
  projectionHandlerSets: (services) => services.projectors,
  buildSubscriptions: (services) => [
    ...buildEventSubscriptionsFromManifest({
      contextName: "channels",
      manifest: channelsContextManifest,
      handlers: {
        "inventory.channel-fulfillment-item-facts": () => buildFulfillmentItemProjection(services.db),
        "marketplace.channel-marketplace-publication-facts": () =>
          buildChannelMarketplaceFactsProjectionHandlers(services.db),
        "catalog.channel-catalog-publication-facts": () => buildChannelCatalogFactsProjectionHandlers(services.db),
        "inventory.channel-inventory-publication-facts": () =>
          buildChannelInventoryFactsProjectionHandlers(services.db),
        "channels.channel-owned-publication-state": () => ({
          ...buildChannelConnectionFactsProjectionHandlers(services.db),
          ...buildChannelListingStateProjectionHandlers(services.db),
        }),
        "channels.tcgplayer-csv-projection": () => buildTcgplayerCsvProjectionHandlers(services.db),
        "fulfillment.channel-tracking-writeback": () => buildTrackingWriteBackProjectionHandlers(services.db),
      },
    }),
    ...buildEventReactionsFromManifest({
      contextName: "channels",
      manifest: channelsContextManifest,
      handlers: {
        "inventory.channel-fulfillment-observation-retry": () =>
          buildFulfillmentObservationReactions(services.fulfillmentObservations),
        "identity.channel-seller-market-evidence-erasure": () => buildSellerMarketEvidenceErasureReactions(services.db),
        "identity.channel-account-closure": () => buildAccountClosureReactions(services.closeAccountConnections),
        "channels.channel-fulfillment-observation-retry": () =>
          buildFulfillmentObservationReactions(services.fulfillmentObservations),
        "marketplace.channel-listing-desired-state-reaction": () =>
          afterPublicationFacts(
            "marketplace",
            buildChannelMarketplaceDesiredStateReactionHandlers(services.db, services.listingComposition),
            services.db,
          ),
        "catalog.channel-listing-desired-state-reaction": () =>
          afterPublicationFacts(
            "catalog",
            buildChannelCatalogDesiredStateReactionHandlers(services.db, services.listingComposition),
            services.db,
          ),
        "inventory.channel-listing-desired-state-reaction": () =>
          afterPublicationFacts(
            "inventory",
            buildChannelInventoryDesiredStateReactionHandlers(services.db, services.listingComposition),
            services.db,
          ),
        "channels.channel-listing-desired-state-reaction": () =>
          afterPublicationFacts(
            "channels",
            buildChannelOwnedDesiredStateReactionHandlers(services.listingComposition, services.outboundSync),
            services.db,
          ),
      },
    }),
  ],
});

export const module = {
  ...contextModule,
  workerJobFactories: {
    createChannelsEbayAccountDeletionReceiptExpiryRunners,
    createChannelsEbayAccountDeletionConsumerRunners,
    createChannelsConnectorLivenessSweepRunners,
    createChannelsEbayCredentialRefreshRunners,
    createChannelsEbaySellerSetupReconciliationRunners,
    createChannelsEbayListingCheckRunners,
    createChannelsEbayListingLabelRunners,
    createChannelsEbayListingStockRunners,
    createChannelsEbayListingPhotoRunners,
    createChannelsEbayCardOriginRunners,
    createChannelsEbayListingComparisonRunners,
    createChannelsListingRecheckRunners,
    createChannelsOutboundRunners,
    createChannelsScheduledReconciliationRunners,
  },
};
