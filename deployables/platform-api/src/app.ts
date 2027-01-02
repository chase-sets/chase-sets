import { Hono } from "hono";
import { matchedRoutes } from "hono/route";
import { createChaseSetsSalesReader } from "./chase-sets-sales";
import { createPlatformListingTargetAuthority } from "./listing-target-authority";
import {
  createUcpOAuthMetadataRoutes,
  createUcpOAuthRoutes,
  createPostgresAgentWebhookOutbox,
  fenceAgentGrantActor,
  createMountedConnectorOAuthService,
  createRegistrationAdmissionHostPort,
  readAuthBootstrapServices,
  readAuthOperatorAuthority,
  readAuthSessionAuthority,
  readAuthUcpOAuthServices,
  UCP_OAUTH_SUPPORTED_SCOPES,
  type ReceiptLookupActorOptions,
  type RegistrationAdmissionHostConfig,
  type RevokeAgentGrantPaymentInstruments,
} from "@chase-sets/auth/server";
import {
  applyCheckoutClosedMcpPolicy,
  createCheckoutClosedMiddleware,
  createCheckoutUcpOrderFactsReader,
  createCheckoutBuyerReader,
  createCheckoutHoldReader,
  createCheckoutInventoryReservationAuthority,
  createMountedCheckoutUcpHandlers,
  createSellerCheckoutOwners,
  lookupCheckoutSupportReference,
  type CheckoutOfferAcceptanceTermsSource,
} from "@chase-sets/checkout/server";
import {
  createSavedListAnalyticsRecorder,
  type CollectionsHostPorts,
  type SavedListInventoryImportBatchCreator,
} from "@chase-sets/collections/server";
import type { TcgplayerMarketObservationRequestSource } from "@chase-sets/tcgplayer-market-observations";
import {
  createCommercialTermsPolicyConsoleSource,
  createAuthenticityFeePolicyResolver,
  createCheckoutProcessingFeePolicyResolver,
  createCommercialTermsPublicPolicySources,
  createCommercialTermsHostResolver,
  createStandardScheduleResolver,
} from "@chase-sets/commercial-terms/server";
import {
  createDiscoveryPublicListingLookup,
  createDiscoveryUcpHandlers,
  createDiscoveryPolicyConsoleSource,
  type DiscoveryServices,
} from "@chase-sets/discovery/server";
import {
  catalogApiPermissionMiddleware,
  createCatalogProviderConnectionsReadSource,
  createCatalogSavedListProductLookup,
  listCategoriesWithAncestors,
  listResolvedProductMeasuresByProductIds,
  readChannelItemSets,
  readChannelPickProducts,
  readCatalogProviderReadiness,
  type CatalogOperatorAuthority,
} from "@chase-sets/catalog/server";
import { createBuyerOfferPricing, createPricingHostPorts, type PricingHostPorts } from "@chase-sets/pricing/server";
import {
  createEbayCardOriginAuthority,
  createListingsKeptForEbayReader,
  createLiveExportPriceReader,
  isChannelsServices,
  connectorAuditMiddleware,
  createSlabCorrectionChannelPort,
  listHeldChannelPickOrders,
  listReadyChannelPickOrders,
  listUnshippedChannelOrders,
  readReadyChannelPickSales,
  acceptedChannelSkus,
} from "@chase-sets/channels/server";
import { TCGPLAYER_CONNECTOR_REDIRECT_URI } from "@chase-sets/channels";
const TCGPLAYER_OPERATOR_CONNECTOR_REDIRECT_URI =
  "https://ghemdloifdkoadnapmigabiekchlholm.chromiumapp.org/ucp/oauth/callback";
import {
  createIdentityOperatorAuthority,
  createIdentityTermsAcceptanceResolver,
  createIdentityAccountCreatedAtReader,
  createIdentityWalletFundingEligibilityResolver,
  createIdentityClosedAccountsReader,
  createIdentityUserAccountsReader,
  createIdentityPolicyConsoleSource,
  readIdentityAccounts,
  readIdentityListingActivationAuthority,
  readIdentityMountedAgentAuthorizations,
  readIdentityOperatorMemberships,
  readIdentityUsers,
  type AccountWalletReader,
  type IdentityServices,
} from "@chase-sets/identity/server";
import {
  createInventoryChannelSkuLabelReader,
  createInventoryChannelSkuNameReader,
  createInventoryProductSkuReader,
  createInventoryChannelSkuReadPort,
  createInventoryListedSlabPort,
  createInventoryExternalChannelSaleRecorderForPool,
  createInventorySavedListImportBatchCreator,
  createInventoryStockAuthorityForPool,
  createStorageLocationAuthorityBinding,
  getStorageLocation,
  createImportResolutionAttentionSourceFromReadModel,
  createInventoryHoldCleanupAuthorityForPool,
  createInventoryItemGradedCardAuthority,
  createInventoryCurrentItemAuthority,
  createInventoryCutoverAuthorityForPool,
  readSoldStockCosts,
  type SlabCorrectionPorts,
} from "@chase-sets/inventory/server";
import {
  createOrderingInventoryCleanupAuthorityCapability,
  getActivePolicy,
  createMountedOrderingApiBindings,
  lookupOrderBySupportId,
  lookupOrderBySupportReference,
  createOrderingPolicyConsoleSource,
  createOfferOrderAdmission,
  listOrdersHeldAfterLostDispute,
  listOrdersPastPaymentDeadline,
} from "@chase-sets/ordering/server";
import {
  createChannelOrderAttentionSource,
  createShipByAttentionSourceFromReadModel,
  createSellerShippingSetupServices,
  createSellerCheckoutReadinessReader,
  createFulfillmentShipmentGroupAdmissionAuthority,
  type ChannelAddressPort,
  type ChannelLabelFunding,
  type ChannelPackagePlanPorts,
  type ChannelPickPorts,
  lookupShipmentBySupportId,
  lookupShipmentBySupportReference,
  readOrderPostage,
} from "@chase-sets/fulfillment/server";
import {
  createPaymentsPolicyConsoleSource,
  listPaymentFraudSignals,
  preflightPaymentStart,
  type PaymentsServices,
  createPaymentsPrepaidSpendWait,
  type PrepaidBalanceSwitch,
  type PrepaidHoldingsReader,
  type PrepaidRefundAuthority,
  type WalletFundingEligibilityResolver,
} from "@chase-sets/payments/server";
import { getLockedFeeListingCohortSummary, createMarketplacePolicyConsoleSource } from "@chase-sets/marketplace/server";
import {
  createOfferEconomicsCrossContext,
  createOperationsAttentionRuntimeReads,
  createPlatformOperationsPublicPolicySources,
  createProviderConnectionsCrossContext,
  createRateLimitPolicyResolver,
  createSupportReferenceLookupCrossContext,
  deriveProjectionTriage,
  deriveWakeAttentionItems,
  type OpsMarketAnalyticsCrossContextPort,
  type PolicyConsoleCrossContextPort,
  readPolicyConsoleWritePort,
} from "@chase-sets/platform-operations/server";
import {
  createPublicPresencePolicyConsoleSource,
  createAdmittedWaitlistSignupLookup,
  type PublicPolicySource,
} from "@chase-sets/public-presence/server";
import {
  createPlatformMarketAnalyticsReads,
  getPlatformKpiSummary,
  getSellerCohortGmvSummary,
  getSellerCohortWeeklyGmv,
  createPricingPolicyConsoleSource,
  createRepricingAttentionSourceFromReadModel,
  loadCurrentMarketAmounts,
  readListingPricingAuthority,
} from "@chase-sets/pricing/server";
import {
  createSettlementPolicyConsoleSource,
  createBlockedPayoutAttentionSourceFromReadModel,
  createSellerCheckoutRiskReader,
  createSettlementAccountWalletReader,
  createSettlementChannelLabelFunding,
  createSettlementCheckoutBalanceCreditResolver,
  createSettlementPrepaidBalanceSwitch,
  createSettlementPrepaidHoldingsReader,
  type PrepaidSpendWaitPort,
  createSettlementPrepaidRefundAuthority,
  createMountedSettlementPayoutReviewHoldPort,
  createMountedWalletFundingRefundAttentionPort,
  createSettlementPublicPolicySources,
  getProtectionReserveSummary,
  lookupPayoutBySupportId,
  lookupPayoutBySupportReference,
  lookupWalletAdjustmentBySupportId,
  lookupWalletAdjustmentBySupportReference,
  type ClosedAccountsPort,
  type OperatorAccountsPort,
} from "@chase-sets/settlement/server";
import type { PayoutReviewHoldCrossContextPort } from "@chase-sets/platform-operations/server";
import {
  attachApiMountMiddleware,
  assertApiRouteTableHasNoCollisions,
  attachReadConsistencyMiddleware,
  attachWriteConsistencyMiddleware,
  mountApiRouters,
  type ReadConsistencyAuditRecord,
  type ReadConsistencyMiddlewareOptions,
} from "@chase-sets/bounded-context-runtime";
import {
  createHonoObservabilityMiddleware,
  createLogger,
  getObservabilityRuntime,
  lazyCounter,
  recordProjectionFreshnessAudit,
} from "@chase-sets/observability";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createHealthRoutes,
  type HealthProjectionReplaySummary,
  type ReadinessCheck,
} from "@chase-sets/platform-runtime/health";
import { createApiHost, resolveApiHostMounts, type ApiHostRuntime } from "@chase-sets/platform-runtime/api";
import type { PlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import {
  buildMcpHandlersFromModules,
  createMcpOAuthProtectedResourceMetadataRoutes,
  createMcpRoutes,
  type CreateMcpRoutesOptions,
} from "@chase-sets/platform-runtime/mcp";
import {
  createProjectionOperationsRoutes,
  loadBlockedProjectionState,
  loadWakeStatus,
  type ProjectionWakeStatusWorkSignalStore,
} from "@chase-sets/platform-runtime/projection-operations-routes";
import {
  createUcpMcpRoutes,
  createUcpProfileRoutes,
  createUcpRestRoutes,
  type CreateUcpRoutesOptions,
} from "@chase-sets/platform-runtime/ucp";
import { createAgentAnswerMiddleware } from "@chase-sets/platform-runtime/agent-answers";
import type { AgentGrantConsentDirectory, AgentGrantSpendPolicy } from "@chase-sets/platform-runtime/agent-guardrails";
import type { AgentGrantActivityDirectory } from "@chase-sets/platform-runtime/mcp-audit-log";
import {
  createRealtimeStatusSnapshot,
  createRealtimeRoutes,
  type RealtimeCursorSigningKeySet,
  type RealtimeObserver,
  type RealtimeResourceLimits,
  type RealtimeRouteTuning,
} from "@chase-sets/platform-runtime/realtime";
import {
  createIdentityAuthMiddleware,
  createPlatformActorMiddleware,
  createReceiptLookupActorMiddleware,
  type AnonymousRouteDeclaration,
  type PlatformActorResolver,
  type TenantContextEnv,
} from "./middleware/auth-context";
import type { PlatformApiRuntimeProfile } from "@chase-sets/platform-runtime/runtime-profiles";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { apiContextRegistry } from "./context-registry";
import { bindRealtimeRouteStores, composePlatformApiRealtimeTopicPolicies } from "./realtime-composition";
import {
  createChannelActionAttentionSourceFromReadModel,
  createChannelConnectionsOperatorReadSourceFromReadModel,
  createChannelsPolicyConsoleSource,
  createChannelsApiExternalChannelSaleRecorder,
  readChannelConnectionAuthority,
} from "@chase-sets/channels/server";
import {
  bindInventoryDraftListingConsumer,
  createMarketplaceChannelInboundClampCapability,
  createMarketplaceOfferAcceptanceTermsSource,
  createMarketplaceDraftPhotoPort,
  createMarketplaceReplacementDraftPort,
  readMarketplaceChannelInboundClampSource,
  readMarketplaceInventoryDraftListingConsumer,
  readMarketplaceOfferAcceptanceTerms,
  readSellerListingNames,
  readSellerListingPhotos,
  type ListingPhotoDelivery,
  type OfferOrderAdmissionCapability,
} from "@chase-sets/marketplace/server";

export type BuildPlatformApiOptions = Readonly<{
  widgetResources?: CreateMcpRoutesOptions["widgetResources"];
  runtimeProfile?: PlatformApiRuntimeProfile;
  getProjectionReplay?: () => HealthProjectionReplaySummary | Promise<HealthProjectionReplaySummary>;
  readinessChecks?: readonly ReadinessCheck[];
  resolveActor?: PlatformActorResolver;
  receiptLookupActor?: Omit<ReceiptLookupActorOptions, "canonicalAdminOrigin">;
  realtimeObserver?: RealtimeObserver;
  realtimeResourceLimits?: RealtimeResourceLimits;
  realtimeRouteTuning?: RealtimeRouteTuning;
  realtimeCursorSigningSecret?: string;
  realtimeCursorSigningKeys?: RealtimeCursorSigningKeySet;
  realtimeStreamLimiter?: Parameters<typeof createRealtimeRoutes>[0]["streamLimiter"];
  realtimeWakeSignal?: Parameters<typeof createRealtimeRoutes>[0]["wakeSignal"];
  realtimeActiveConnectionCount?: () => number;
  isDraining?: () => boolean;
  mcp?: Omit<CreateMcpRoutesOptions, "widgetResources">;
  ucp?: Omit<CreateUcpRoutesOptions, "widgetResources">;
  agentGrantSpendPolicy?: AgentGrantSpendPolicy;
  agentGrantConsent?: AgentGrantConsentDirectory;
  agentGrantActivity?: AgentGrantActivityDirectory;
  internalAuthSecret?: string;
  adminRegistrationEnabled?: boolean;
  checkoutClosed?: boolean;
  controlPlane?: PlatformControlPlane;
  workSignalStore?: ProjectionWakeStatusWorkSignalStore;
  readConsistencyAuditLogger?: Readonly<{
    info: (message: string, fields?: Readonly<Record<string, unknown>>) => void;
  }>;
  readConsistency?: Pick<
    ReadConsistencyMiddlewareOptions,
    "timeoutMs" | "pollIntervalMs" | "exactDependencyMode" | "routeTuning" | "handledEventsOnly"
  >;
}>;

export function createPlatformApiHost(
  options: Parameters<typeof createApiHost>[2] &
    Readonly<{
      hostPorts?: Readonly<{
        registrationAdmission?: Partial<RegistrationAdmissionHostConfig>;
        listingPhotoDelivery?: ListingPhotoDelivery;
      }>;
      runtimeProfile?: PlatformApiRuntimeProfile;
      controlPlane?: PlatformControlPlane;
      workSignalStore?: ProjectionWakeStatusWorkSignalStore;
      catalogMarketObservationRequests?: TcgplayerMarketObservationRequestSource;
    }>,
): ApiHostRuntime & Readonly<{ initializeListingAuthority: () => Promise<void> }> {
  let runtime: ApiHostRuntime | null = null;
  const inventoryDraftListingConsumer = bindInventoryDraftListingConsumer(() =>
    readMarketplaceInventoryDraftListingConsumer(runtime?.services.marketplace),
  );
  const runtimeProfile = options.runtimeProfile ?? "public";
  const commercialTermsPool = getPlatformApiPool(options.pools["commercial-terms"]);
  const identityPool = getPlatformApiPool(options.pools.identity);
  const paymentsPool = getPlatformApiPool(options.pools.payments);
  const settlementPool = getPlatformApiPool(options.pools.settlement);
  const platformOperationsPool = getPlatformApiPool(options.pools["platform-operations"]);
  const marketplacePool = getPlatformApiPool(options.pools.marketplace);
  const inventoryPool = getPlatformApiPool(options.pools.inventory);
  const checkoutPool = getPlatformApiPool(options.pools.checkout);
  const catalogPool = getPlatformApiPool(options.pools.catalog);
  const orderingPool = getPlatformApiPool(options.pools.ordering);
  const fulfillmentPool = getPlatformApiPool(options.pools.fulfillment);
  const pricingPool = getPlatformApiPool(options.pools.pricing);
  const publicPresencePool = getPlatformApiPool(options.pools["public-presence"]);
  const channelsPool = getPlatformApiPool(options.pools.channels);
  const discoveryPool = getPlatformApiPool(options.pools.discovery);
  const listingTargets =
    runtimeProfile !== "landing" &&
    marketplacePool &&
    inventoryPool &&
    identityPool &&
    channelsPool &&
    options.pools.auth
      ? createPlatformListingTargetAuthority({
          marketplace: marketplacePool,
          inventory: inventoryPool,
          pricing: () => readListingPricingAuthority(runtime?.services.pricing),
          auth: () => readAuthSessionAuthority(runtime?.services.auth),
          identity: () => readIdentityListingActivationAuthority(runtime?.services.identity),
          channels: () => readChannelConnectionAuthority(runtime?.services.channels),
        })
      : undefined;
  const sellerAttentionSources = [
    ...(fulfillmentPool
      ? [
          createShipByAttentionSourceFromReadModel(fulfillmentPool),
          createChannelOrderAttentionSource(() => runtime?.services.fulfillment),
        ]
      : []),
    ...(inventoryPool ? [createImportResolutionAttentionSourceFromReadModel(inventoryPool)] : []),
    ...(settlementPool ? [createBlockedPayoutAttentionSourceFromReadModel(settlementPool)] : []),
    ...(channelsPool ? [createChannelActionAttentionSourceFromReadModel(channelsPool)] : []),
    ...(pricingPool ? [createRepricingAttentionSourceFromReadModel(pricingPool, () => runtime?.services.pricing)] : []),
  ];
  const payoutReviewHoldCrossContext: PayoutReviewHoldCrossContextPort | undefined = settlementPool
    ? createMountedSettlementPayoutReviewHoldPort(() => runtime?.services.settlement)
    : undefined;
  const opsMarketAnalyticsCrossContext: OpsMarketAnalyticsCrossContextPort | undefined = pricingPool
    ? createPlatformMarketAnalyticsReads(pricingPool)
    : undefined;
  const commercialTermsResolver = createCommercialTermsHostResolver(commercialTermsPool, Boolean(checkoutPool), () =>
    readIdentityAccounts(runtime?.services.identity),
  );
  const offerEconomicsCrossContext = createOfferEconomicsCrossContext({
    marketplace: marketplacePool
      ? { getLockedFeeListingCohortSummary: (params) => getLockedFeeListingCohortSummary(marketplacePool, params) }
      : undefined,
    pricing: pricingPool
      ? {
          getSellerCohortGmvSummary: (params) => getSellerCohortGmvSummary(pricingPool, params),
          getSellerCohortWeeklyGmv: (params) => getSellerCohortWeeklyGmv(pricingPool, params),
          getPlatformKpiSummary: (params) => getPlatformKpiSummary(pricingPool, params),
        }
      : undefined,
    commercialTerms: commercialTermsPool ? createStandardScheduleResolver(commercialTermsPool) : undefined,
    settlement: settlementPool
      ? { getProtectionReserveSummary: (params) => getProtectionReserveSummary(settlementPool, params) }
      : undefined,
  });
  // Reads the Membership aggregate through the Identity services this host composes; Auth carries it on its
  // identity port and native MCP consumes it from there.
  const operatorAuthority = createIdentityOperatorAuthority({
    getMembershipState: (membershipId) =>
      readIdentityOperatorMemberships(runtime?.services.identity).getMembershipState(membershipId),
    getAccountState: (accountId) => {
      const identityAccounts = readIdentityAccounts(runtime?.services.identity);
      if (!identityAccounts) throw new Error("Identity account services are not composed on this host.");
      return identityAccounts.getAccountState(accountId);
    },
    getUserState: (userId) => {
      const identityUsers = readIdentityUsers(runtime?.services.identity);
      if (!identityUsers) throw new Error("Identity user services are not composed on this host.");
      return identityUsers.getUserState(userId);
    },
  });
  const catalogOperatorAuthority: CatalogOperatorAuthority = {
    forActor: operatorAuthority,
    forGrantCreator: operatorAuthority.forGrantCreator,
  };
  const termsAcceptanceResolver = identityPool ? createIdentityTermsAcceptanceResolver(identityPool) : undefined;
  const walletFundingEligibilityResolver: WalletFundingEligibilityResolver | undefined = identityPool
    ? createIdentityWalletFundingEligibilityResolver(identityPool)
    : undefined;
  // Without both databases nobody can say when added money may be spent, and Settlement spends none of it.
  const prepaidSpendWait: PrepaidSpendWaitPort | undefined =
    paymentsPool && identityPool
      ? createPaymentsPrepaidSpendWait(paymentsPool, createIdentityAccountCreatedAtReader(identityPool))
      : undefined;
  const balanceCreditResolver = settlementPool
    ? createSettlementCheckoutBalanceCreditResolver(settlementPool, termsAcceptanceResolver, prepaidSpendWait)
    : undefined;
  const checkoutProcessingFeePolicyResolver = commercialTermsPool
    ? createCheckoutProcessingFeePolicyResolver(commercialTermsPool)
    : undefined;
  const authenticityFeePolicyResolver = commercialTermsPool
    ? createAuthenticityFeePolicyResolver(commercialTermsPool)
    : undefined;
  const rateLimitPolicyResolver = platformOperationsPool
    ? createRateLimitPolicyResolver(platformOperationsPool)
    : undefined;
  const savedListProductCatalog: CollectionsHostPorts["savedListProductCatalog"] = catalogPool
    ? createCatalogSavedListProductLookup(catalogPool)
    : undefined;
  const registrationAdmission = createRegistrationAdmissionHostPort({
    configured: options.hostPorts?.registrationAdmission,
    admittedWaitlistLookup: publicPresencePool ? createAdmittedWaitlistSignupLookup(publicPresencePool) : undefined,
  });
  const policyConsoleCrossContextSources = [
    createPaymentsPolicyConsoleSource(paymentsPool, () => readPolicyConsoleWritePort(runtime?.services.payments)),
    createIdentityPolicyConsoleSource(identityPool, () => readPolicyConsoleWritePort(runtime?.services.identity)),
    createSettlementPolicyConsoleSource(settlementPool, () => readPolicyConsoleWritePort(runtime?.services.settlement)),
    createCommercialTermsPolicyConsoleSource(commercialTermsPool, () =>
      readPolicyConsoleWritePort(runtime?.services["commercial-terms"]),
    ),
    createMarketplacePolicyConsoleSource(marketplacePool, () =>
      readPolicyConsoleWritePort(runtime?.services.marketplace),
    ),
    createPricingPolicyConsoleSource(pricingPool, () => readPolicyConsoleWritePort(runtime?.services.pricing)),
    createPublicPresencePolicyConsoleSource(publicPresencePool, () =>
      readPolicyConsoleWritePort(runtime?.services["public-presence"]),
    ),
    createDiscoveryPolicyConsoleSource(discoveryPool, () => readPolicyConsoleWritePort(runtime?.services.discovery)),
    createOrderingPolicyConsoleSource(orderingPool, () => readPolicyConsoleWritePort(runtime?.services.ordering)),
    createChannelsPolicyConsoleSource(channelsPool, () => readPolicyConsoleWritePort(runtime?.services.channels)),
  ].filter((source) => source !== undefined);
  const policyConsoleCrossContext: PolicyConsoleCrossContextPort | undefined =
    policyConsoleCrossContextSources.length > 0 ? { sources: policyConsoleCrossContextSources } : undefined;
  const publicPolicySources: readonly PublicPolicySource[] = [
    ...createCommercialTermsPublicPolicySources(commercialTermsPool),
    ...createSettlementPublicPolicySources(settlementPool),
    ...createPlatformOperationsPublicPolicySources(platformOperationsPool),
  ];
  const supportReferenceLookupCrossContext = createSupportReferenceLookupCrossContext({
    ordering: {
      db: orderingPool,
      lookupByReference: lookupOrderBySupportReference,
      lookupById: lookupOrderBySupportId,
    },
    fulfillment: {
      db: fulfillmentPool,
      lookupByReference: lookupShipmentBySupportReference,
      lookupById: lookupShipmentBySupportId,
    },
    settlement: {
      db: settlementPool,
      payouts: { lookupByReference: lookupPayoutBySupportReference, lookupById: lookupPayoutBySupportId },
      walletAdjustments: {
        lookupByReference: lookupWalletAdjustmentBySupportReference,
        lookupById: lookupWalletAdjustmentBySupportId,
      },
    },
    checkout: { db: checkoutPool, lookupByReference: lookupCheckoutSupportReference },
  });
  const inventoryCleanupAuthority = createOrderingInventoryCleanupAuthorityCapability(
    inventoryPool ? createInventoryHoldCleanupAuthorityForPool(inventoryPool) : undefined,
  );
  const channelSaleRecorder = inventoryPool
    ? createChannelsApiExternalChannelSaleRecorder((context) =>
        createInventoryExternalChannelSaleRecorderForPool(inventoryPool, context, marketplacePool),
      )
    : undefined;
  const shipmentGroupAdmissionAuthority = createFulfillmentShipmentGroupAdmissionAuthority(
    () => runtime?.services.fulfillment,
  );
  const inventorySavedListImportBatchCreator: SavedListInventoryImportBatchCreator =
    createInventorySavedListImportBatchCreator(() => runtime?.services.inventory);
  const pricingHostPorts = createPricingHostPorts({
    hasPricingPool: Boolean(pricingPool),
    commercialTermsResolver,
    getChannelConnections: () => {
      const services = runtime?.services.channels;
      return isChannelsServices(services) ? services.connections : undefined;
    },
    getSellerMarketEvidenceSubjects: () => {
      const services = runtime?.services.channels;
      return isChannelsServices(services) ? services.connectorFeed.resolveSellerMarketEvidenceSubject : undefined;
    },
    ...(inventoryPool
      ? { sellerMarketNames: createInventoryChannelSkuNameReader(() => runtime?.services.inventory) }
      : {}),
    ...(inventoryPool && channelsPool
      ? {
          sellerExportPrices: {
            productSkus: createInventoryProductSkuReader(() => runtime?.services.inventory),
            skuPrices: createLiveExportPriceReader(channelsPool),
            keptForEbay: createListingsKeptForEbayReader(channelsPool),
          },
        }
      : {}),
  });

  // Only the seller's own TCGplayer link proves which Product a SKU of theirs is.
  const readSellerSkus = inventoryPool
    ? createInventoryChannelSkuLabelReader(() => runtime?.services.inventory)
    : async () => [];

  runtime = createApiHost(apiContextRegistry, "platform-api", {
    ...options,
    runtimeProfile,
    hostPorts: {
      inventoryDraftListingConsumer,
      draftListingDelivery: inventoryDraftListingConsumer,
      ...options.hostPorts,
      ...(catalogPool && channelsPool
        ? ({
            channelPickSaleResolver: (seller, lines) => readReadyChannelPickSales(channelsPool, seller, lines),
            channelSoldSkuResolver: (seller, lines) => acceptedChannelSkus(seller, lines),
            channelPickReadyResolver: (seller) => listReadyChannelPickOrders(channelsPool, seller),
            channelPickProductResolver: async (accountId, products) => {
              const sold = products.filter((product) => product.providerKey === "tcgplayer");
              const skus = await readSellerSkus({ accountId, skuIds: sold.map((product) => product.sku) });
              return readChannelPickProducts(catalogPool, products, skus);
            },
            channelItemSetResolver: (catalogItemIds) => readChannelItemSets(catalogPool, catalogItemIds),
            channelPickHeldResolver: (seller) => listHeldChannelPickOrders(channelsPool, seller),
            channelUnshippedOrderResolver: (seller) => listUnshippedChannelOrders(channelsPool, seller),
            channelShipToResolver: async (seller, orders) => {
              const services = runtime?.services.channels;
              if (!isChannelsServices(services)) throw new Error("Channel addresses are unavailable.");
              return services.fulfillmentObservations.shippingAddresses(seller, orders);
            },
            channelKeptShipToResolver: async (seller, order) => {
              const services = runtime?.services.channels;
              if (!isChannelsServices(services)) throw new Error("Channel addresses are unavailable.");
              return services.fulfillmentObservations.keptShippingAddress(seller, order);
            },
          } satisfies ChannelPickPorts & ChannelAddressPort)
        : {}),
      ...(catalogPool && orderingPool && inventoryPool
        ? ({
            postagePolicyResolver: () => getActivePolicy(orderingPool),
            productMeasureResolver: (ids) => listResolvedProductMeasuresByProductIds(catalogPool, ids),
            storageLocationShipFromResolver: (id, seller) => getStorageLocation(inventoryPool, id, seller),
          } satisfies ChannelPackagePlanPorts)
        : {}),
      ...(catalogPool
        ? ({
            catalogCategoryAncestry: (categoryIds) => listCategoriesWithAncestors(catalogPool, categoryIds),
          } satisfies Pick<PricingHostPorts, "catalogCategoryAncestry">)
        : {}),
      ...(marketplacePool ? { pricingPredicateConsumerPool: marketplacePool } : {}),
      ...(listingTargets
        ? {
            listingTargetAuthority: listingTargets.authority,
            identitySourceTopology: listingTargets.consumer.topology,
            sessionConsumers: listingTargets.consumer.topology,
            connectionConsumers: listingTargets.consumer.topology,
            stockReservationConsumerPool: marketplacePool,
            pricingEvaluationConsumers: listingTargets.consumer.topology,
            ...(marketplacePool && inventoryPool && catalogPool
              ? {
                  pricingEvaluationOwners: {
                    marketplace: marketplacePool,
                    inventory: inventoryPool,
                    catalog: catalogPool,
                    captureInventoryStock: createInventoryStockAuthorityForPool(inventoryPool, marketplacePool).capture,
                  },
                }
              : {}),
          }
        : {}),
      operationsAttentionRuntimeReads: createOperationsAttentionRuntimeReads({
        loadBlockedProjectionState: async () => {
          if (!runtime) {
            throw new Error("Platform API runtime is not initialized.");
          }
          return loadBlockedProjectionState(runtime, options.controlPlane);
        },
        loadWakeStatus: async () => {
          if (!runtime) {
            throw new Error("Platform API runtime is not initialized.");
          }
          return loadWakeStatus(options.workSignalStore);
        },
      }),
      ...(orderingPool
        ? {
            listOrdersPastPaymentDeadline: (params: Parameters<typeof listOrdersPastPaymentDeadline>[1]) =>
              listOrdersPastPaymentDeadline(orderingPool, params),
            listOrdersHeldAfterLostDispute: (params: Parameters<typeof listOrdersHeldAfterLostDispute>[1]) =>
              listOrdersHeldAfterLostDispute(orderingPool, params),
          }
        : {}),
      ...(paymentsPool
        ? {
            listPaymentFraudSignals: (params: Parameters<typeof listPaymentFraudSignals>[1]) =>
              listPaymentFraudSignals(paymentsPool, params),
          }
        : {}),
      ...(pricingPool ? { managedOfferPricing: createBuyerOfferPricing(pricingPool) } : {}),
      ...(pricingPool
        ? {
            readStockMarketPrices: (products: Parameters<typeof loadCurrentMarketAmounts>[1]) =>
              loadCurrentMarketAmounts(pricingPool, products),
          }
        : {}),
      ...(commercialTermsResolver ? { commercialTermsResolver } : {}),
      ...(fulfillmentPool && settlementPool
        ? {
            sellerCheckoutOwners: createSellerCheckoutOwners({
              readRisk: createSellerCheckoutRiskReader(settlementPool),
              readFulfillment: createSellerCheckoutReadinessReader(fulfillmentPool),
              shipping: createSellerShippingSetupServices({ pool: fulfillmentPool }),
            }),
          }
        : {}),
      offerAcceptanceTermsSource: createMarketplaceOfferAcceptanceTermsSource(() =>
        readMarketplaceOfferAcceptanceTerms(runtime?.services.marketplace),
      ) satisfies CheckoutOfferAcceptanceTermsSource,
      ...(balanceCreditResolver ? { balanceCreditResolver } : {}),
      ...(settlementPool
        ? ({
            channelLabelFunding: createSettlementChannelLabelFunding(settlementPool, prepaidSpendWait),
            accountWallet: createSettlementAccountWalletReader(settlementPool),
          } satisfies Readonly<{ channelLabelFunding: ChannelLabelFunding; accountWallet: AccountWalletReader }>)
        : {}),
      // Money Health lists what the wallets of closed accounts still hold or owe.
      ...(settlementPool && identityPool
        ? ({ closedAccounts: createIdentityClosedAccountsReader(identityPool) } satisfies Readonly<{
            closedAccounts: ClosedAccountsPort;
          }>)
        : {}),
      // An operator who belongs to the buyer's or seller's account does not end the hold on that sale.
      ...(settlementPool && identityPool
        ? ({ operatorAccounts: createIdentityUserAccountsReader(identityPool) } satisfies Readonly<{
            operatorAccounts: OperatorAccountsPort;
          }>)
        : {}),
      // Settlement's wallet stream is the only authority for refunding added funds to a card. Without
      // a Settlement database Payments keeps its own defaults, which refuse every refund and funding.
      ...(settlementPool
        ? ({
            prepaidRefundAuthority: createSettlementPrepaidRefundAuthority(settlementPool),
            prepaidBalanceSwitch: createSettlementPrepaidBalanceSwitch(),
            prepaidHoldings: createSettlementPrepaidHoldingsReader(settlementPool),
          } satisfies Readonly<{
            prepaidRefundAuthority: PrepaidRefundAuthority;
            prepaidBalanceSwitch: PrepaidBalanceSwitch;
            prepaidHoldings: PrepaidHoldingsReader;
          }>)
        : {}),
      ...(prepaidSpendWait ? { prepaidSpendWait } : {}),
      // Settlement's operator view of Prepaid Balance also shows the refunds that wait in Payments.
      ...(settlementPool && paymentsPool
        ? {
            walletFundingRefundAttention: createMountedWalletFundingRefundAttentionPort(
              () => runtime?.services.payments,
            ),
          }
        : {}),
      ...(walletFundingEligibilityResolver ? { walletFundingEligibilityResolver } : {}),
      ...(checkoutProcessingFeePolicyResolver ? { checkoutProcessingFeePolicyResolver } : {}),
      ...(authenticityFeePolicyResolver ? { authenticityFeePolicyResolver } : {}),
      ...(rateLimitPolicyResolver ? { rateLimitPolicyResolver } : {}),
      ...(savedListProductCatalog ? { savedListProductCatalog } : {}),
      ...({
        savedListAnalyticsRecorder: createSavedListAnalyticsRecorder({
          createCounter: lazyCounter,
          logger: createLogger(),
        }),
      } satisfies Pick<CollectionsHostPorts, "savedListAnalyticsRecorder">),
      registrationAdmission,
      operatorAuthority,
      catalogOperatorAuthority,
      catalogMarketObservationRequests: options.catalogMarketObservationRequests,
      ...(policyConsoleCrossContext ? { policyConsoleCrossContext } : {}),
      ...(supportReferenceLookupCrossContext ? { supportReferenceLookupCrossContext } : {}),
      ...(opsMarketAnalyticsCrossContext ? { opsMarketAnalyticsCrossContext } : {}),
      providerConnectionsCrossContext: createProviderConnectionsCrossContext({
        catalog: createCatalogProviderConnectionsReadSource(() =>
          readCatalogProviderReadiness(runtime?.services.catalog),
        ),
        channelsPool,
        createChannelsReadSource: createChannelConnectionsOperatorReadSourceFromReadModel,
      }),
      ...(offerEconomicsCrossContext ? { offerEconomicsCrossContext } : {}),
      ...(payoutReviewHoldCrossContext ? { payoutReviewHoldCrossContext } : {}),
      sellerAttentionSources,
      publicPolicySources,
      ...(checkoutPool
        ? {
            checkoutReservationAuthority: createCheckoutInventoryReservationAuthority(checkoutPool),
            checkoutHoldReader: createCheckoutHoldReader(checkoutPool),
            checkoutBuyerReader: createCheckoutBuyerReader(checkoutPool),
          }
        : {}),
      inventoryCleanupAuthority,
      shipmentGroupAdmissionAuthority,
      ...(channelSaleRecorder ? { channelSaleRecorder } : {}),
      ...(inventoryPool
        ? {
            channelSkuReads: createInventoryChannelSkuReadPort(() => runtime?.services.inventory),
            listedSlabs: createInventoryListedSlabPort(() => runtime?.services.inventory),
            readSoldStockCosts: (accountId: string, sales: Parameters<typeof readSoldStockCosts>[2]) =>
              readSoldStockCosts(inventoryPool, accountId, sales),
          }
        : {}),
      ...(fulfillmentPool
        ? {
            readOrderPostage: (input: Parameters<typeof readOrderPostage>[1]) =>
              readOrderPostage(fulfillmentPool, input),
          }
        : {}),
      ...(orderingPool && settlementPool && inventoryPool
        ? {
            readChaseSetsSales: createChaseSetsSalesReader({
              ordering: orderingPool,
              settlement: settlementPool,
              inventory: inventoryPool,
            }),
          }
        : {}),
      ...(marketplacePool
        ? {
            sellerListingPhotos: (accountId: string) =>
              readSellerListingPhotos(marketplacePool, options.hostPorts?.listingPhotoDelivery, accountId),
            sellerListingNames: (accountId: string, listingIds: readonly string[]) =>
              readSellerListingNames(marketplacePool, accountId, listingIds),
            draftListingPhotos: createMarketplaceDraftPhotoPort(
              () => runtime?.services.marketplace,
              options.hostPorts?.listingPhotoDelivery,
            ),
          }
        : {}),
      ...(marketplacePool && channelsPool
        ? {
            slabCorrection: {
              listings: createMarketplaceReplacementDraftPort(() => runtime?.services.marketplace),
              channels: createSlabCorrectionChannelPort(channelsPool),
            } satisfies SlabCorrectionPorts,
          }
        : {}),
      storageLocationAuthority: createStorageLocationAuthorityBinding(inventoryPool),
      ...(inventoryPool
        ? {
            inventoryItemGradedCardAuthority: {
              resolve: createInventoryItemGradedCardAuthority(inventoryPool).resolveInventoryItemGradedCard,
            },
            inventoryCurrentItemAuthority: {
              resolve: createInventoryCurrentItemAuthority(inventoryPool).resolveInventoryCurrentItem,
            },
            readInventoryCutoverHold: createInventoryCutoverAuthorityForPool(inventoryPool, channelsPool)
              .readOutboundHold,
          }
        : {}),
      inventorySavedListImportBatchCreator,
      ...(channelsPool ? { outsideListingAuthority: createEbayCardOriginAuthority(channelsPool) } : {}),
      marketplaceChannelInboundClamp: createMarketplaceChannelInboundClampCapability(Boolean(marketplacePool), () =>
        readMarketplaceChannelInboundClampSource(runtime?.services.marketplace),
      ),
      offerOrderAdmission: (orderingPool
        ? { kind: "available", port: createOfferOrderAdmission(orderingPool) }
        : { kind: "not-mounted" }) satisfies OfferOrderAdmissionCapability,
      connectorOAuth: createMountedConnectorOAuthService(() => runtime?.services.auth, {
        connectorRedirectUris: [TCGPLAYER_CONNECTOR_REDIRECT_URI, TCGPLAYER_OPERATOR_CONNECTOR_REDIRECT_URI],
      }),
      ...(pricingHostPorts
        ? {
            commercialTermsResolver: pricingHostPorts.commercialTermsResolver,
            channelConnectionIdentityReader: pricingHostPorts.channelConnectionIdentityReader,
            ...(pricingHostPorts.sellerMarketEvidenceSubjects
              ? { sellerMarketEvidenceSubjects: pricingHostPorts.sellerMarketEvidenceSubjects }
              : {}),
            ...(pricingHostPorts.sellerMarketNames ? { sellerMarketNames: pricingHostPorts.sellerMarketNames } : {}),
            ...(pricingHostPorts.sellerExportPrices
              ? { sellerExportPrices: pricingHostPorts.sellerExportPrices }
              : {}),
          }
        : {}),
    },
  });
  return Object.assign(runtime, {
    initializeListingAuthority: async () => {
      await listingTargets?.consumer.initialize();
    },
  });
}

function getPlatformApiPool(value: unknown): PgTransactionalPool | undefined {
  return value && typeof value === "object" && "query" in value ? (value as PgTransactionalPool) : undefined;
}

export function buildPlatformApiApp(runtime: ApiHostRuntime, options: BuildPlatformApiOptions = {}) {
  const app = new Hono<TenantContextEnv>();
  const runtimeProfile = options.runtimeProfile ?? "public";
  const marketplacePlatformRoutesEnabled = runtimeProfile !== "landing";
  const apiMounts = resolveApiHostMounts(runtime);
  const realtimeStores = bindRealtimeRouteStores(runtime.mountedContexts);
  const realtimeTopicPolicyManifest = composePlatformApiRealtimeTopicPolicies();
  const authServices = runtime.services.auth;
  const identityAgentAuthorizations = readIdentityMountedAgentAuthorizations(runtime.services.identity);
  const {
    discovery: discoveryServices,
    payments: paymentsServices,
  }: Readonly<{
    discovery?: Pick<DiscoveryServices, "items">;
    payments?: Pick<PaymentsServices, "payments">;
  }> = runtime.services;
  const orderingBindings = createMountedOrderingApiBindings(runtime.services.ordering);
  const discoveryUcpHandlers = discoveryServices?.items
    ? createDiscoveryUcpHandlers(discoveryServices.items)
    : undefined;
  const checkoutUcpHandlers = createMountedCheckoutUcpHandlers(runtime.services.checkout, () => ({
    checkoutClosed: options.checkoutClosed,
    getPublicListingById: createDiscoveryPublicListingLookup(() => discoveryServices?.items?.market),
    getOrderFacts: createCheckoutUcpOrderFactsReader(orderingBindings.getPurchase),
  }));
  const orderingUcpHandlers = orderingBindings.ucpHandlers;
  const moduleMcpHandlers = buildMcpHandlersFromModules(runtime.mountedModules);
  const toolHandlers = applyCheckoutClosedMcpPolicy(
    { ...moduleMcpHandlers.toolHandlers, ...options.mcp?.toolHandlers },
    options.checkoutClosed,
  );
  const mcpOptions = {
    ...options.mcp,
    widgetResources: options.widgetResources,
    operatorAuthority: options.mcp?.operatorAuthority ?? readAuthOperatorAuthority(authServices),
    agentGrantRateLimiter: options.mcp?.agentGrantRateLimiter ?? options.ucp?.agentGrantRateLimiter,
    toolHandlers,
    resourceHandlers: {
      ...moduleMcpHandlers.resourceHandlers,
      ...options.mcp?.resourceHandlers,
    },
  };
  const ucpOptions =
    discoveryUcpHandlers || checkoutUcpHandlers || orderingUcpHandlers
      ? {
          ...options.ucp,
          restHandlers: {
            ...discoveryUcpHandlers?.restHandlers,
            ...checkoutUcpHandlers?.restHandlers,
            ...orderingUcpHandlers?.restHandlers,
            ...options.ucp?.restHandlers,
          },
          mcpToolHandlers: {
            ...discoveryUcpHandlers?.mcpToolHandlers,
            ...checkoutUcpHandlers?.mcpToolHandlers,
            ...orderingUcpHandlers?.mcpToolHandlers,
            ...options.ucp?.mcpToolHandlers,
          },
          preflight: {
            ...checkoutUcpHandlers?.preflight,
            ...options.ucp?.preflight,
          },
        }
      : options.ucp;
  const resolveActor = fenceAgentGrantActor(
    options.resolveActor ?? (async () => null),
    identityAgentAuthorizations.grantActivity,
  );
  const anonymousRoutes = resolveAuthIdentityAnonymousRoutes(runtime);
  const platformActorAnonymousRoutes = resolvePlatformActorAnonymousRoutes(runtime);

  app.onError(errorHandler);
  app.use("*", createHonoObservabilityMiddleware(matchedRoutes));
  app.use("*", createAgentAnswerMiddleware());
  app.use("/api/channels/staff/*", createReceiptLookupActorMiddleware(options.receiptLookupActor));
  const connectorChannels = runtime.services.channels;
  if (isChannelsServices(connectorChannels)) app.use("/api/channels/*", connectorAuditMiddleware(connectorChannels.db));
  // One instance, so both aliases share their readings.
  const healthRoutes = createHealthRoutes({
    getProjectionReplay: options.getProjectionReplay,
    readinessChecks: options.readinessChecks,
    isDraining: options.isDraining,
    onCheckFailure: (check, error) =>
      getObservabilityRuntime().logger.warn("Platform API health check failed.", {
        type: "health.check.failed",
        check,
        // A refused connection can be an AggregateError with an empty message and only a code.
        error: error instanceof Error ? error.message || error.name : String(error),
        errorCode: (error as Readonly<{ code?: unknown }> | null)?.code,
      }),
  });
  app.route("/health", healthRoutes);
  app.route("/api/health", healthRoutes);
  if (marketplacePlatformRoutesEnabled) {
    app.get("/internal/realtime/status", async (c) =>
      c.json(
        await createRealtimeStatusSnapshot({
          stores: realtimeStores,
          activeConnectionCount: options.realtimeActiveConnectionCount?.() ?? 0,
          wakeSignalConfigured: Boolean(options.realtimeWakeSignal),
          routeTuning: options.realtimeRouteTuning,
          resourceLimits: options.realtimeResourceLimits,
        }),
      ),
    );
  }

  const platformActorMiddleware = createPlatformActorMiddleware(resolveActor, {
    anonymousRoutes: platformActorAnonymousRoutes,
  });
  app.use("/api/platform/projections", platformActorMiddleware);
  app.use("/api/platform/projections/*", platformActorMiddleware);
  app.route(
    "/api/platform/projections",
    createProjectionOperationsRoutes(runtime, {
      controlPlane: options.controlPlane,
      workSignalStore: options.workSignalStore,
      deriveProjectionTriage,
      deriveWakeAttentionItems,
    }),
  );
  if (marketplacePlatformRoutesEnabled) {
    app.use("/mcp", platformActorMiddleware);
    app.use("/mcp/*", platformActorMiddleware);
    app.route("/mcp", createMcpRoutes(mcpOptions));
    app.route("/.well-known", createUcpProfileRoutes(options.ucp));
    app.route("/.well-known", createUcpOAuthMetadataRoutes());
    app.route(
      "/.well-known",
      createMcpOAuthProtectedResourceMetadataRoutes({ scopesSupported: UCP_OAUTH_SUPPORTED_SCOPES }),
    );
    app.use("/ucp/oauth/*", platformActorMiddleware);
    const oauthAuth = readAuthUcpOAuthServices(authServices);
    app.route(
      "/ucp/oauth",
      createUcpOAuthRoutes({
        auth: oauthAuth,
        linkedPlatformAuthorizations: identityAgentAuthorizations.linkedPlatformAuthorizations,
        agentGrantRevocations: identityAgentAuthorizations.agentGrantRevocations,
        resolveActor,
        agentGrantConsent: options.agentGrantConsent,
        agentGrantActivity: options.agentGrantActivity,
        agentWebhookOutbox: createPostgresAgentWebhookOutbox({
          db: oauthAuth.db,
          get withActiveGrants() {
            return identityAgentAuthorizations.withActiveGrants;
          },
        }),
        revokeStoredPaymentMethodsForAgentGrant: paymentsServices?.payments
          ?.revokeSavedCheckoutInstrumentsForAgentGrant satisfies RevokeAgentGrantPaymentInstruments | undefined,
      }),
    );
    app.use("/ucp/v1/*", platformActorMiddleware);
    app.use("/ucp/mcp", platformActorMiddleware);
    app.use("/ucp/mcp/*", platformActorMiddleware);
    app.route("/ucp/v1", createUcpRestRoutes(ucpOptions));
    app.route("/ucp/mcp", createUcpMcpRoutes({ ...ucpOptions, widgetResources: options.widgetResources }));
    app.route(
      "/api/realtime",
      createRealtimeRoutes({
        stores: realtimeStores,
        resolveActor,
        observer: options.realtimeObserver,
        wakeSignal: options.realtimeWakeSignal,
        streamLimiter: options.realtimeStreamLimiter,
        cursorSigningKeys: options.realtimeCursorSigningKeys ?? options.realtimeCursorSigningSecret,
        topicPolicyManifest: realtimeTopicPolicyManifest,
        isDraining: options.isDraining,
        ...options.realtimeRouteTuning,
        resourceLimits: options.realtimeResourceLimits ?? {
          maxTopicsPerStream: 16,
          maxActiveStreams: 1_000,
          maxActiveStreamsPerConnectionKey: 6,
        },
      }),
    );
  }

  if (runtimeProfile === "landing" && !options.adminRegistrationEnabled) {
    app.post("/api/auth/register", (c) =>
      c.json(
        {
          error: {
            code: "registration_disabled",
            message: "Admin registration is disabled.",
          },
        },
        403,
      ),
    );
  }

  for (const path of ["/api/catalog/operator-session", "/api/catalog/operator-session/*"]) {
    app.use(path, async (c, next) => {
      c.header("Cache-Control", "no-store");
      await next();
    });
  }
  attachApiMountMiddleware(
    app,
    apiMounts
      .filter((mount) => mount.contextName === "auth" || mount.contextName === "identity")
      .map((mount) => mount.mountPath),
    createIdentityAuthMiddleware(() => readAuthBootstrapServices(authServices), {
      internalAuthSecret: options.internalAuthSecret,
      anonymousRoutes,
      resolveActor,
    }),
  );

  attachApiMountMiddleware(
    app,
    apiMounts
      .filter((mount) => mount.requiresAuth && mount.contextName !== "auth" && mount.contextName !== "identity")
      .map((mount) => mount.mountPath),
    platformActorMiddleware,
  );
  attachApiMountMiddleware(
    app,
    ["/api/marketplace"],
    createCheckoutClosedMiddleware(options.checkoutClosed ?? false, {
      preflightPaymentStart,
      logInfo: (message, fields) => getObservabilityRuntime().logger.info(message, fields),
    }),
  );
  attachApiMountMiddleware(
    app,
    apiMounts.filter((mount) => mount.contextName === "catalog" && mount.requiresAuth).map((mount) => mount.mountPath),
    catalogApiPermissionMiddleware,
  );

  attachWriteConsistencyMiddleware(app, apiMounts);
  attachReadConsistencyMiddleware(app, apiMounts, runtime.projectionGroups, {
    timeoutMs: options.readConsistency?.timeoutMs,
    pollIntervalMs: options.readConsistency?.pollIntervalMs,
    exactDependencyMode: options.readConsistency?.exactDependencyMode,
    routeTuning: options.readConsistency?.routeTuning,
    handledEventsOnly: options.readConsistency?.handledEventsOnly,
    recordReadConsistencyAudit: (record: ReadConsistencyAuditRecord) => {
      recordProjectionFreshnessAudit(record);
      options.readConsistencyAuditLogger?.info("Read-after-write freshness evaluated.", record);
    },
  });
  mountApiRouters(app, apiMounts);
  assertApiRouteTableHasNoCollisions(apiMounts);

  return app;
}

const PLATFORM_ACTOR_ANONYMOUS_METHODS = ["GET", "HEAD"];

/**
 * A module outside the auth composition may only exempt a safe method on one exact absolute API path.
 * A widened declaration is refused when the host is composed rather than at request time, so a module
 * cannot quietly open a prefix, a parameterised path or a mutating method on the platform actor path.
 * Auth and identity declarations are governed by the identity composition and are untouched here.
 */
function assertPlatformActorAnonymousRoute(contextName: string, route: AnonymousRouteDeclaration): void {
  const declaration = `${contextName} anonymous route ${route.routePath}`;

  if (route.match === "prefix") {
    throw new Error(`${declaration} must match exactly; prefix matching is not permitted on the platform actor path.`);
  }

  if (
    !route.routePath.startsWith("/api/") ||
    route.routePath.endsWith("/") ||
    route.routePath.includes(":") ||
    route.routePath.includes("*")
  ) {
    throw new Error(`${declaration} must be an exact absolute path beginning /api/ with no parameter or wildcard.`);
  }

  for (const method of route.methods) {
    if (!PLATFORM_ACTOR_ANONYMOUS_METHODS.includes(method.toUpperCase())) {
      throw new Error(`${declaration} must declare only safe methods on the platform actor path.`);
    }
  }
}

function resolvePlatformActorAnonymousRoutes(runtime: ApiHostRuntime): readonly AnonymousRouteDeclaration[] {
  return runtime.mountedContexts
    .filter((entry) => entry.contextName !== "auth" && entry.contextName !== "identity")
    .flatMap((entry) => {
      const module = entry.module as Readonly<{ anonymousRoutes?: readonly AnonymousRouteDeclaration[] }>;
      const declarations = module.anonymousRoutes ?? [];
      for (const declaration of declarations) {
        assertPlatformActorAnonymousRoute(entry.contextName, declaration);
      }
      return declarations;
    });
}

function resolveAuthIdentityAnonymousRoutes(runtime: ApiHostRuntime): readonly AnonymousRouteDeclaration[] {
  return runtime.mountedContexts
    .filter((entry) => entry.contextName === "auth" || entry.contextName === "identity")
    .flatMap((entry) => {
      const module = entry.module as Readonly<{ anonymousRoutes?: readonly AnonymousRouteDeclaration[] }>;
      return module.anonymousRoutes ?? [];
    });
}

export { createOfferLifecycleAdmission } from "./offer-lifecycle-admission";
