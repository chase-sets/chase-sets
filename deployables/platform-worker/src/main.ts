import type { SettlementServices } from "@chase-sets/settlement/server";

import "./uncaught-exception";
import "./observability-prelude";
import {
  createCatalogAssetStorage,
  createSourceObservationTelemetry,
  listResolvedProductMeasuresByProductIds,
} from "@chase-sets/catalog/server";
import type { ChannelLabelFunding, ChannelPackagePlanPorts } from "@chase-sets/fulfillment/server";
import {
  bindInventoryDraftListingConsumer,
  createMarketplaceChannelInboundClampCapability,
  createMarketplaceListingConsumer,
  createMarketplaceDraftPhotoPort,
  readMarketplaceChannelInboundClampSource,
  readMarketplaceInventoryDraftListingConsumer,
} from "@chase-sets/marketplace/server";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
  createChannelsWorkerExternalChannelSaleCanceller,
  createChannelsWorkerExternalChannelSaleRecorder,
  isChannelsServices,
} from "@chase-sets/channels/server";
import { createBuyerOfferPricing, createOpeningPriceReader, createPricingHostPorts } from "@chase-sets/pricing/server";
import {
  collectNotificationOutboxContextNames,
  createMobileMessageAdapters,
  createPlatformEmailNotificationAdapter,
} from "@chase-sets/notifications/server";
import {
  createPaymentProcessorGateway,
  createPaymentsPrepaidSpendWait,
  readWaitingRefundAges,
  type PrepaidBalanceSwitch,
  type PrepaidHoldingsReader,
  type PrepaidRefundAuthority,
} from "@chase-sets/payments/server";
import { createPostageLabelProvider } from "./postage-provider-binding";
import {
  aliasSearchContributionEnabled,
  createDiscoverySearchHostPorts,
  isGoogleShoppingMarketplaceIndexingEnabled,
} from "@chase-sets/discovery/server";
import { createSupportEvidenceCleanupHostPort } from "@chase-sets/platform-operations/server";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { module as settlementModule } from "@chase-sets/settlement";

import {
  createInventoryChannelSkuNameReader,
  createInventoryChannelSkuReadPort,
  createInventoryConnectorShadowImportPort,
  createInventoryCutoverAuthorityForPool,
  createInventoryItemGradedCardAuthority,
  createInventoryStockAuthorityForPool,
  createStorageLocationAuthorityBinding,
  getStorageLocation,
} from "@chase-sets/inventory/server";
import {
  createCommittedManualPayoutReviewBadgeReader,
  createIdentityAccountCreatedAtReader,
  createIdentityTermsAcceptanceResolver,
  DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
  readIdentityAccounts,
} from "@chase-sets/identity/server";
import {
  activateMarketplaceLabelPostage,
  applyKeptSettlementWalletFundingFacts,
  createMoneyMovementGateway,
  createMountedWalletFundingRefundAttentionPort,
  createSettlementOperationsRecorder,
  createSettlementChannelLabelFunding,
  createSettlementCheckoutBalanceCreditResolver,
  createSettlementPrepaidBalanceSwitch,
  createSettlementPrepaidHoldingsReader,
  type PrepaidSpendWaitPort,
  createSettlementPrepaidRefundAuthority,
  type MarketplaceLabelPostageActivation,
} from "@chase-sets/settlement/server";
import {
  createCheckoutProcessingFeePolicyResolver,
  createCommercialTermsHostResolver,
} from "@chase-sets/commercial-terms/server";
import {
  collectProjectionOperationRunners,
  collectWorkerRunners,
  createProjectionGroupRunnerLeaseName,
  createProjectionGroupRunnerName,
  createProjectionReceiptPublisher,
  createWorkerHost,
  createWorkerRunnerLeaseName,
  createWorkerRunnerLoop,
  createNativeProjectionDispatchRecovery,
  createNativeProjectionDispatchRetry,
  startProjectionDispatchPump,
  tryRunWithRenewedLease,
  type HostProjection,
  type ProjectionDispatch,
  type WorkerHostRuntime,
  type WorkerRunner,
  type WorkerRunnerLoop,
} from "@chase-sets/platform-runtime/worker";
import { createWorkerObserver, observeProjectionPasses } from "@chase-sets/platform-runtime/worker-observer";
import {
  createNativeProjectionRecoveryHealth,
  type NativeRecoveryOutcome,
} from "@chase-sets/platform-runtime/native-recovery-health";
import {
  createProjectionWakeSchedulerRunners,
  startPostgresProjectionWakePushDispatcher,
  type ProjectionWakeIntentLifecycleEvent,
  type ProjectionWakeSchedulerObserver,
} from "@chase-sets/platform-runtime/projection-wake-scheduler";
import {
  runProjectionWakeRelayActiveSession,
  startProjectionWakeRelaySupervisor,
  type ProjectionWakeRelayRuntimeObserver,
  type ProjectionWakeRelaySourceRuntime,
} from "@chase-sets/platform-runtime/projection-wake-relay";
import {
  buildProjectionInterestIndex,
  summarizeProjectionInterestIndex,
} from "@chase-sets/platform-runtime/projection-interest-index";
import { listProjectionInterestOverridesForPushMigration } from "@chase-sets/platform-runtime/projection-push-migration";
import {
  createEventStoreWakeNotificationConfigForSourceContext,
  listSourceContextWakeRelayConfigs,
} from "@chase-sets/platform-runtime/source-context-wake-registry";
import {
  createPostgresWorkSignalStore,
  type ProjectionWakeIntentWorkSignalPayload,
} from "@chase-sets/platform-runtime/work-signal-store";
import {
  collectRetentionSweepTargets,
  createRetentionSweepLogObserver,
} from "@chase-sets/platform-runtime/retention-sweep";
import { createPgPool, createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { closeContextPools } from "@chase-sets/platform-runtime/context-pools";
import {
  assertRunnerCapacity,
  assertRunnerLaneIsolation,
  summarizeDatabasePoolPressure,
  summarizeRunnerCapacity,
} from "@chase-sets/platform-runtime/worker-capacity";
import { attributeProjectionHotLag } from "@chase-sets/platform-runtime/projection-hot-lag-evidence";

import {
  bootstrapPlatformControlPlane,
  createDueScheduledRunnersRead,
  createNullEvidenceWindowCorrelation,
  createPostgresEvidenceWindowProviderWrite,
  createPostgresPlatformControlPlane,
} from "@chase-sets/platform-runtime/control-plane";
import { createProcessDrainState, startGracefulHttpServer } from "@chase-sets/platform-runtime/process-lifecycle";
import {
  listConsumedEventTypes,
  PLATFORM_WORKER_KIND,
  WORKER_CONSUMED_EVENT_TYPES_METADATA_KEY,
} from "@chase-sets/platform-runtime/worker-event-capability";
import {
  createRuntimeLifecycleRegistry,
  runWithRuntimeLifecycleTimeout,
} from "@chase-sets/platform-runtime/runtime-lifecycle";
import {
  getObservabilityRuntime,
  recordProjectionEventToTurn,
  recordProjectionInterestIndexLookup,
  recordProjectionStatus,
  recordProjectionWakeIntentEnqueueOutcome,
  recordProjectionWakeIntentOutcome,
  recordProjectionWakeRelayCatchUp,
  recordProjectionWakeRelayFanOut,
  trackProjectionPasses,
  trackScheduleWait,
  trackWaitingRefunds,
  type ProjectionWakeIntentOutcomeSignal,
} from "@chase-sets/observability";
import { loadConfig } from "./config";
import { createAgentWebhookOrderResolvers, createMountedConnectorPairingRevocation } from "@chase-sets/auth/server";
import { createTaxQuoteHostPort, getActivePolicy } from "@chase-sets/ordering/server";
import { createAgentWebhookOrderLookups } from "./agent-webhook-orders";
import {
  closePlatformWorkerPools,
  createPlatformWorkerPools,
  createSettlementBootstrapPool,
  createWorkSignalListenerPool,
} from "./database-pools";
import {
  DISCOVERY_CATEGORY_HOST_STOP_TIMEOUT_MS,
  admitDiscoveryCategoryStartup,
  startDiscoveryCategoryNative,
} from "./discovery-category-host";
import { workerContextRegistry } from "./context-registry";
import { createGoogleShoppingMerchantClient } from "@chase-sets/google-merchant";
import { createPlatformWorkerJobComposition } from "./worker-job-composition";
import { collectDurableWorkflowStatuses } from "./scheduled-runners";
import { nativeCatalogPictures, nativePictures } from "./native-catalog-jobs";
import { nativeGoogleMerchant, nativeGoogleShopping, nativeVoyageAccount } from "./native-discovery-jobs";
import { readsFirst } from "./native-group-order";
import { nativeHostTelemetry } from "./native-host-telemetry";
import {
  composedNativeJobs,
  nativeEmail,
  nativeEvidence,
  nativeJobRunsApart,
  nativeJobStandsAlone,
  nativeJobSchedules,
  placeNativeJobs,
  type NativeJobName,
} from "./native-jobs";
import { createDueListingSendersRead } from "./listing-senders";

import { runStartupRetry } from "./startup-retry";
import { watchWaitingRefunds } from "./waiting-refunds";

const observability = getObservabilityRuntime();
const logger = observability.logger;
const config = loadConfig();
const workerKind = PLATFORM_WORKER_KIND;
const platformWorkerGroupsEnabled = config.runtimeProfile !== "landing";
const NATIVE_JOBS_RUNNER_GROUP = "native-jobs";
const APART_NATIVE_JOBS_RUNNER_GROUP = "native-jobs-apart";
const pools = createPlatformWorkerPools(config);
// The only direct work-signal connection: the wake push dispatcher's LISTEN.
const workSignalListenerPool = createWorkSignalListenerPool(config);
await runWorkerStartupDatabaseStep("bootstrap platform control plane", () =>
  bootstrapPlatformControlPlane(pools.control),
);
const runtimeLifecycle = createRuntimeLifecycleRegistry();
// The worker never waits on projection-operation events, so it gives the control plane no
// direct listener pool; a wait would poll on the pooled control pool.
const controlPlane = createPostgresPlatformControlPlane(pools.control, {
  lifecycle: runtimeLifecycle,
});
const evidenceWindowCorrelation = createNullEvidenceWindowCorrelation();
let projectionWakeRunnerLoop: WorkerRunnerLoop | null = null;
let projectionRunnerLoop: WorkerRunnerLoop | null = null;
const projectionWakeKey = createProjectionGroupRunnerName;
const requestProjectionWakeLeaseHandoff = (event: Partial<ProjectionWakeIntentWorkSignalPayload>): void => {
  const maxAttempts = Math.max(1, Math.floor(config.projectionWakeScheduler.maxAttempts));
  const remainingAttempts =
    typeof event.attemptCount === "number" &&
    Number.isInteger(event.attemptCount) &&
    event.attemptCount >= 0 &&
    event.attemptCount < maxAttempts;
  const liveClaimUntil =
    event.state === "claimed" && typeof event.claimedUntil === "string" ? Date.parse(event.claimedUntil) : NaN;
  if (
    event.priorityLane !== "hot" ||
    event.outcome === "blocked" ||
    typeof event.targetContextName !== "string" ||
    typeof event.projectionName !== "string" ||
    typeof event.wakeIntentId !== "string" ||
    event.wakeIntentId.length === 0 ||
    typeof event.requiredPosition !== "string" ||
    !/^\d+$/.test(event.requiredPosition) ||
    typeof event.expiresAt !== "string" ||
    !(
      event.state === "queued" ||
      (event.state === "claimed" && liveClaimUntil > Date.now()) ||
      ((event.state === "claimed" || event.state === "failed") && remainingAttempts)
    )
  ) {
    return;
  }
  const runnerName = projectionWakeKey({
    targetContextName: event.targetContextName,
    projectionName: event.projectionName,
  });
  if (enabledProjectionWakeRunnerNames.has(runnerName)) {
    const expiresAt = Date.parse(event.expiresAt);
    projectionRunnerLoop?.requestProjectionWakeLeaseHandoff(
      runnerName,
      { wakeIntentId: event.wakeIntentId, requiredPosition: BigInt(event.requiredPosition) },
      event.state === "claimed" && !remainingAttempts ? Math.min(expiresAt, liveClaimUntil) : expiresAt,
    );
  }
};
const completeProjectionWakeLeaseHandoff = (event: ProjectionWakeIntentLifecycleEvent): void => {
  if (event.priorityLane === "hot") {
    projectionRunnerLoop?.completeProjectionWakeLeaseHandoff(projectionWakeKey(event), {
      wakeIntentId: event.wakeIntentId,
      requiredPosition: BigInt(event.requiredPosition),
    });
  }
};
// Claims, enqueues, renewals and cleanup are transaction-pooling safe, so they share the
// pooled control pool instead of holding direct work-signal backends.
const workSignalStore = createPostgresWorkSignalStore(pools.control, {
  observer: {
    projectionWakeIntentEnqueued: (event) => {
      requestProjectionWakeLeaseHandoff(event);
      recordProjectionWakeIntentEnqueueOutcome({
        outcome: event.outcome,
        sourceContextName: event.sourceContextName,
        targetContextName: event.targetContextName,
        projectionName: event.projectionName,
        priorityLane: event.priorityLane,
        origin: event.origin,
        routingMode: event.routingMode,
      });
      if (config.projectionWakeScheduler.pushDispatchEnabled) {
        projectionWakeRunnerLoop?.nudge();
      }
    },
  },
});

const evidenceWindowProviderWrite = createPostgresEvidenceWindowProviderWrite(pools.control);
const paymentProcessorGateway = createPaymentProcessorGateway(config.paymentProcessor, {
  evidenceWindowCorrelation,
  evidenceWindowProviderWrite,
});
const moneyMovementGateway = createMoneyMovementGateway(config.moneyMovement, {
  evidenceWindowCorrelation,
  evidenceWindowProviderWrite,
});
const settlementOperationsRecorder = createSettlementOperationsRecorder(logger);
const postageLabelProvider = createPostageLabelProvider(config.postage);
const catalogAssetStorage = createCatalogAssetStorage(config.catalogAssetStorage);
const sourceObservationTelemetry = createSourceObservationTelemetry();
let runtime: WorkerHostRuntime | null = null;
const marketplaceChannelInboundClamp = createMarketplaceChannelInboundClampCapability(Boolean(pools.marketplace), () =>
  readMarketplaceChannelInboundClampSource(runtime?.services.marketplace),
);
const commercialTermsResolver = createCommercialTermsHostResolver(
  pools["commercial-terms"],
  Boolean(pools.checkout),
  () => readIdentityAccounts(runtime?.services.identity),
);
const pricingHostPorts = createPricingHostPorts({
  hasPricingPool: Boolean(pools.pricing),
  commercialTermsResolver,
  getChannelConnections: () => {
    const services = runtime?.services.channels;
    return isChannelsServices(services) ? services.connections : undefined;
  },
  getSellerMarketEvidenceSubjects: () => {
    const services = runtime?.services.channels;
    return isChannelsServices(services) ? services.connectorFeed.resolveSellerMarketEvidenceSubject : undefined;
  },
  ...(pools.inventory
    ? { sellerMarketNames: createInventoryChannelSkuNameReader(() => runtime?.services.inventory) }
    : {}),
});
const termsAcceptanceResolver = pools.identity ? createIdentityTermsAcceptanceResolver(pools.identity) : undefined;
// Without both databases nobody can say when added money may be spent, and Settlement spends none of it.
const prepaidSpendWait: PrepaidSpendWaitPort | undefined =
  pools.payments && pools.identity
    ? createPaymentsPrepaidSpendWait(pools.payments, createIdentityAccountCreatedAtReader(pools.identity))
    : undefined;
const balanceCreditResolver = pools.settlement
  ? createSettlementCheckoutBalanceCreditResolver(pools.settlement, termsAcceptanceResolver, prepaidSpendWait)
  : undefined;
const checkoutProcessingFeePolicyResolver = pools["commercial-terms"]
  ? createCheckoutProcessingFeePolicyResolver(pools["commercial-terms"])
  : undefined;
const emailNotificationAdapter = createPlatformEmailNotificationAdapter(config.notificationEmail, logger);
const inventoryDraftListingConsumer = bindInventoryDraftListingConsumer(() =>
  readMarketplaceInventoryDraftListingConsumer(runtime?.services.marketplace),
);

const listingConsumer =
  config.runtimeProfile !== "landing" && pools.marketplace
    ? createMarketplaceListingConsumer(pools.marketplace)
    : undefined;
await listingConsumer?.initialize();
const identityHostPorts = {
  capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
} satisfies Pick<import("@chase-sets/identity/server").IdentityHostPorts, "capabilityAdministrationAuthority">;
const readCommittedManualPayoutReviewBadge: SettlementServices["readCommittedManualPayoutReviewBadge"] = pools.identity
  ? createCommittedManualPayoutReviewBadgeReader(pools.identity)
  : undefined;
const supportEvidenceCleanupHostPort = createSupportEvidenceCleanupHostPort(config, logger);
const walletFundingRefundAttention = createMountedWalletFundingRefundAttentionPort(() => runtime?.services.payments);
// Accepted offers become orders here, so the worker refuses an untaxed order the way the API does.
const taxQuoteHostPort = createTaxQuoteHostPort(config);
const constructWorkerRuntime = (marketplaceLabelPostageActivation?: MarketplaceLabelPostageActivation) =>
  createWorkerHost(workerContextRegistry, "platform-worker", {
    pools,
    runtimeProfile: config.runtimeProfile,
    runtimeLifecycle,
    hostPorts: {
      inventoryDraftListingConsumer,
      draftListingDelivery: inventoryDraftListingConsumer,
      ...(pools.marketplace ? { pricingPredicateConsumerPool: pools.marketplace } : {}),
      ...identityHostPorts,
      ...(listingConsumer
        ? {
            identitySourceTopology: listingConsumer.topology,
            sessionConsumers: listingConsumer.topology,
            connectionConsumers: listingConsumer.topology,
            stockReservationConsumerPool: pools.marketplace,
            pricingEvaluationConsumers: listingConsumer.topology,
            ...(pools.marketplace && pools.inventory && pools.catalog
              ? {
                  pricingEvaluationOwners: {
                    marketplace: pools.marketplace,
                    inventory: pools.inventory,
                    catalog: pools.catalog,
                    captureInventoryStock: createInventoryStockAuthorityForPool(pools.inventory, pools.marketplace)
                      .capture,
                  },
                }
              : {}),
          }
        : {}),
      ...supportEvidenceCleanupHostPort,
      ...(pools.pricing
        ? {
            managedOfferPricing: createBuyerOfferPricing(pools.pricing),
            openingPrices: createOpeningPriceReader(() => runtime?.services.pricing),
          }
        : {}),
      processorGateway: paymentProcessorGateway,
      moneyMovementGateway,
      operationsRecorder: settlementOperationsRecorder,
      postageLabelProvider,
      ...(pools.settlement
        ? ({
            channelLabelFunding: createSettlementChannelLabelFunding(pools.settlement, prepaidSpendWait),
          } satisfies Readonly<{ channelLabelFunding: ChannelLabelFunding }>)
        : {}),
      // The worker settles refunds of added funds that an API request left unfinished, so it needs
      // the same Settlement authority the API binds.
      ...(pools.settlement
        ? ({
            prepaidRefundAuthority: createSettlementPrepaidRefundAuthority(pools.settlement),
            prepaidBalanceSwitch: createSettlementPrepaidBalanceSwitch(),
            prepaidHoldings: createSettlementPrepaidHoldingsReader(pools.settlement),
          } satisfies Readonly<{
            prepaidRefundAuthority: PrepaidRefundAuthority;
            prepaidBalanceSwitch: PrepaidBalanceSwitch;
            prepaidHoldings: PrepaidHoldingsReader;
          }>)
        : {}),
      ...(prepaidSpendWait ? { prepaidSpendWait } : {}),
      // Before Settlement returns a failed refund to the balance from its fact, it asks Payments
      // whether a report that the refund was paid stands against the failure.
      ...(pools.settlement && pools.payments ? { walletFundingRefundAttention } : {}),
      ...({
        postagePolicyResolver: () => getActivePolicy(pools.ordering),
        productMeasureResolver: (ids) => listResolvedProductMeasuresByProductIds(pools.catalog, ids),
        storageLocationShipFromResolver: (id, seller) => getStorageLocation(pools.inventory, id, seller),
      } satisfies ChannelPackagePlanPorts),
      addressVerificationProvider: postageLabelProvider,
      ...taxQuoteHostPort,
      catalogAssetStorage,
      ...(pricingHostPorts ?? {}),
      sourceObservationTelemetry,
      evidenceWindowCorrelation,
      evidenceWindowProviderWrite,
      ...(commercialTermsResolver ? { commercialTermsResolver } : {}),
      readCommittedManualPayoutReviewBadge,
      ...(balanceCreditResolver ? { balanceCreditResolver } : {}),
      ...(checkoutProcessingFeePolicyResolver ? { checkoutProcessingFeePolicyResolver } : {}),
      agentWebhookOrderResolvers: createAgentWebhookOrderResolvers({
        ordering: createAgentWebhookOrderLookups(pools),
        linkedAuthorizations: pools.identity,
        oauthClients: pools.auth,
      }),
      // Ordering's cleanup authority is an API-only read surface: the
      // worker runs projectors, subscriptions, and scheduled runners and never
      // serves N8. The variant is stated explicitly rather than omitted, so an
      // unsupplied nonoptional port can never masquerade as "mounted".
      inventoryCleanupAuthority: { kind: "not-mounted" },
      marketplaceChannelInboundClamp,
      channelCredentialKeyring: config.channelCredentialKeyring,
      ebayOAuthConfiguration: config.ebayOAuthConfiguration,
      ebayListingLabelsEnabled: config.ebayListingLabelsEnabled,
      ebayListingStockEnabled: config.ebayListingStockEnabled,
      ebayListingPhotosEnabled: config.ebayListingPhotosEnabled,
      ebayListingComparisonEnabled: config.ebayListingComparisonEnabled,
      channelListingRecheckEnabled: config.channelListingRecheckEnabled,
      // Photos from a seller's eBay listings go into their drafts here, stored where the API stores uploads. Support
      // evidence shares that store, so its settings are the listing photo settings.
      listingPhotoStorage: createCatalogAssetStorage(config.supportEvidenceStorage),
      ...(pools.marketplace
        ? { draftListingPhotos: createMarketplaceDraftPhotoPort(() => runtime?.services.marketplace) }
        : {}),
      // Closing an account here ends its TCGplayer extension's grant in Auth.
      connectorPairingRevocation: createMountedConnectorPairingRevocation(() => runtime?.services.auth),
      ...(pools.inventory
        ? {
            channelSaleRecorder: createChannelsWorkerExternalChannelSaleRecorder(pools.inventory, pools.marketplace),
            channelSaleCanceller: createChannelsWorkerExternalChannelSaleCanceller(pools.inventory, pools.marketplace),
          }
        : {}),
      // Each automatic TCGplayer Live export is checked as an Inventory import that is never applied,
      // and the SKUs it lists are linked once the seller's connector can read them.
      ...(pools.inventory
        ? {
            liveExportShadowImports: createInventoryConnectorShadowImportPort(
              () => runtime?.services.inventory,
              (refused) =>
                logger.warn("Inventory refused to check a TCGplayer Live export.", {
                  type: "inventory.live_export_check_refused",
                  ...refused,
                }),
            ),
            channelSkuReads: createInventoryChannelSkuReadPort(() => runtime?.services.inventory),
          }
        : {}),
      ...(pools.inventory
        ? {
            readInventoryCutoverHold: createInventoryCutoverAuthorityForPool(pools.inventory, pools.channels)
              .readOutboundHold,
          }
        : {}),
      storageLocationAuthority: createStorageLocationAuthorityBinding(pools.inventory),
      // The Inventory draft consumer reads an imported item's grading here before it creates the draft Listing.
      ...(pools.inventory
        ? {
            inventoryItemGradedCardAuthority: {
              resolve: createInventoryItemGradedCardAuthority(pools.inventory).resolveInventoryItemGradedCard,
            },
          }
        : {}),
      ...createDiscoverySearchHostPorts(config.discoverySearchEmbeddings),
      ...(marketplaceLabelPostageActivation ? { marketplaceLabelPostageActivation } : {}),
    },
  });
const notificationOutboxContextNames = collectNotificationOutboxContextNames(workerContextRegistry);
// Every job this worker runs, each on its TypeScript runner.
const composeJobs = (runtime: WorkerHostRuntime) =>
  createPlatformWorkerJobComposition(
    {
      services: runtime.services,
      runtime,
      ports: {
        googleShoppingMerchantClientForMode: (mode) =>
          createGoogleShoppingMerchantClient(
            config.googleMerchant,
            mode,
            logger,
            (secretName) => process.env[secretName],
          ),
      },
      config,
      controlPlane,
      logger,
      notification: platformWorkerGroupsEnabled
        ? {
            emailAdapter: emailNotificationAdapter,
            mobileMessageAdapters: () => createMobileMessageAdapters(config.mobileMessaging),
            outboxContextNames: notificationOutboxContextNames,
          }
        : undefined,
    },
    {
      workSignalCleanup: () => ({
        workSignalStore,
        intervalMs: config.workSignalCleanupIntervalMs,
        observer: createProjectionWakeSchedulerLogObserver(),
      }),
      retentionSweep: () => ({
        targets: collectRetentionSweepTargets(runtime, pools.control),
        observer: createRetentionSweepLogObserver(logger),
      }),
    },
  );

// The listed jobs this worker schedules at all, checked before anything waits on the host.
const listedNativeJobs = nativeJobSchedules(config.nativeJobs, config);
const nativeJobEmail = nativeEmail(config.notificationEmail, config.mobileMessaging);
const nativeJobVoyage = nativeVoyageAccount(config.discoverySearchEmbeddings);
const nativeJobGoogleShopping = nativeGoogleShopping(config);
const nativeJobGoogleMerchant = nativeGoogleMerchant(config.googleMerchant, (secretName) => process.env[secretName]);
const nativeJobCatalogPictures = nativeCatalogPictures(config.catalogAssetStorage, process.env);
const nativeJobListingPictures = nativePictures(config.supportEvidenceStorage);
const nativeJobEvidence = nativeEvidence(
  supportEvidenceCleanupHostPort.supportEvidenceCleanup,
  config.supportEvidenceStorage,
);

// This worker's direct startup sessions (its Settlement bootstrap pool, then a
// native category host's first verification) wait for the fleet-wide host
// admission, whichever host mode is selected.
const discoveryCategoryStartup = await admitDiscoveryCategoryStartup({
  mode: config.discoveryCategoryHost,
  control: pools.control,
  ownerId: config.workerId,
  logger,
});
let jobComposition: ReturnType<typeof createPlatformWorkerJobComposition>;
try {
  if (config.runtimeProfile === "landing") {
    runtime = constructWorkerRuntime();
  } else {
    const settlementBootstrapPool = createSettlementBootstrapPool(config);
    try {
      await runWorkerStartupDatabaseStep("bootstrap Settlement database", () =>
        bootstrapContextDatabase(settlementModule, settlementBootstrapPool),
      );
    } finally {
      await closeContextPools({ settlementBootstrapPool });
    }
    const marketplaceLabelPostageActivation = await runWorkerStartupDatabaseStep(
      "activate marketplace label postage",
      () => activateMarketplaceLabelPostage(pools.settlement),
    ).catch((error) => {
      logger.error("Marketplace label postage runner activation refused.", {
        type: "settlement.marketplace_label_postage.activation_refused",
        error,
      });
      throw error;
    });
    runtime = constructWorkerRuntime(marketplaceLabelPostageActivation);
  }
  jobComposition = composeJobs(runtime);
} catch (error) {
  // A failed startup frees the admission now rather than at its expiry.
  await discoveryCategoryStartup.end();
  throw error;
}
// The host takes the place of a runner this worker composed and is told of no other job.
const nativeJobs = composedNativeJobs(listedNativeJobs, jobComposition);
for (const job of config.nativeJobs.filter((name) => !nativeJobs.some((native) => native.name === name)))
  logger.warn("Native job not started; this worker does not run the job.", {
    type: "native-job-host.not_composed",
    job,
  });

// Each group's pump asks for its first pass in this order, and the host's schedule is told of them in it.
const nativeProjectionGroups = readsFirst(
  config.nativeProjectionGroups,
  runtime.projectionGroups,
  workerContextRegistry,
);

const discoveryCategory = await startDiscoveryCategoryNative({
  // Native in every worker but a landing one, which runs no Discovery
  // projections. The Rust host (the image's, or a development stack's build)
  // serves the Discovery category projection on a private socket, and every
  // TypeScript path to that group (polling, operations and wakes) goes through
  // one fenced dispatcher. A host that cannot start fails
  // the worker's startup.
  startup: discoveryCategoryStartup,
  projectionGroups: runtime.projectionGroups,
  urls: config.discoveryCategoryHostUrls,
  control: pools.control,
  pools,
  logger,
  // A development stack runs the host it built, against its own TLS Postgres.
  ...(config.discoveryLocalHost ? { local: config.discoveryLocalHost } : {}),
  // When native, the same host also serves the search-item group on its own
  // socket, with the alias setting this worker's TypeScript projection would
  // apply. A search dispatcher that refuses at boot fails startup too.
  ...(config.discoverySearchHost === "native" ? { search: { aliases: aliasSearchContributionEnabled() } } : {}),
  // Default off. When native, the same host also serves the Saved List picker
  // group on a third socket, binding Collections. A dispatcher that refuses at
  // boot leaves the picker on TypeScript.
  ...(config.discoveryPickerHost === "native" ? { picker: true } : {}),
  // Default none. Each registered shared group listed (see
  // native-shared-groups.ts) is served by the same host on its own socket,
  // binding the contexts it reads and writes. A dispatcher that refuses at boot
  // leaves that group on TypeScript.
  ...(nativeProjectionGroups.length > 0 ? { shared: nativeProjectionGroups } : {}),
  // Default none. Each registered scheduled job listed (see native-jobs.ts) is
  // served by the same host on its own socket, binding the context it works on.
  // A job that refuses at boot stays on TypeScript.
  ...(nativeJobs.length > 0 ? { jobs: nativeJobs } : {}),
  // Default off. When native, the same host also reads every context its projections use
  // once a second, through this worker's own query pools, and caught-up groups rest on it.
  // A development stack has no pooler; there the host reads over its verified URLs. A check
  // that refuses at boot leaves every group polled as without it.
  ...(config.nativeIdleCheck === "native"
    ? { idle: config.discoveryLocalHost ? config.discoveryCategoryHostUrls : config.contextDatabaseUrls }
    : {}),
  // Default off. When native, the same host also schedules its groups itself on what that check
  // reads: this worker polls none of them, and asks the host only for wakes, operator requests
  // and jobs. A schedule that refuses at boot leaves the polling here.
  ...(config.nativeScheduler === "native"
    ? {
        schedule: {
          ownerId: config.workerId,
          controlUrl: config.discoveryLocalHost ? config.discoveryCategoryHostUrls.control : config.controlDatabaseUrl,
          pollIntervalMs: config.pollIntervalMs,
          turns: config.nativeTurns,
          // Default off. When native, the wake relay below tells the schedule of events and stores no
          // wakes for its groups.
          wakes: config.nativeWake === "native" ? "told" : "stored",
        },
      }
    : {}),
  // How long the host's schedule leaves a group without a turn, for its alert.
  trackWait: trackScheduleWait,
  // And how long an event takes to its group's turn, with stored wakes or without.
  onEventToTurn: recordProjectionEventToTurn,
  // Default off. When native, the host sends its own log lines to the collector this worker uses:
  // why it ended, and what a pass that did not finish ran into.
  ...(config.nativeTelemetry === "native" ? { telemetry: nativeHostTelemetry(process.env) } : {}),
  // The marketplace indexing decision this worker's TypeScript market and feed
  // row projections would apply; the host of each group that reads it is given
  // it and attests it.
  indexing: isGoogleShoppingMarketplaceIndexingEnabled(),
  // Whether this worker's own event store for a context notifies the wake relay;
  // the host of a reaction or a job appends to that context by the same rule.
  commitWakes: (sourceContextName) =>
    createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName }).enabled === true,
  // The account this worker moves money and takes payments on; the host is given it only with
  // a group or a job that asks Stripe. While either is a stand-in, such a one stays here.
  ...(config.moneyMovement.kind === "stripe" && config.paymentProcessor.kind === "stripe"
    ? { stripe: { secretKey: config.moneyMovement.secretKey, apiBaseUrl: config.moneyMovement.apiBaseUrl } }
    : {}),
  // The account this worker buys labels on, likewise only with a job that asks
  // EasyPost. Without one such a job stays here, on the sandbox provider.
  ...(config.postage.kind === "easypost"
    ? {
        easyPost: {
          apiKey: config.postage.apiKey,
          apiBaseUrl: config.postage.apiBaseUrl,
          mode: config.postage.mode,
        },
      }
    : {}),
  // The account this worker embeds search texts with, likewise only with the job that
  // asks Voyage. While this worker embeds none itself, no host does.
  ...(nativeJobVoyage ? { voyage: nativeJobVoyage } : {}),
  // What this worker's Google Shopping schedules queue, only with a job that queues it.
  // While this worker schedules neither, no host does.
  ...(nativeJobGoogleShopping ? { googleShopping: nativeJobGoogleShopping } : {}),
  // The merchant account this worker syncs with and how far it may go, only with a lane that
  // asks Google. A dry run is given nothing to send with.
  ...(nativeJobGoogleMerchant ? { googleMerchant: nativeJobGoogleMerchant } : {}),
  // How this worker sends email; the host is told only with a job that sends
  // notifications. Without it such a job stays here.
  ...(nativeJobEmail ? { email: nativeJobEmail } : {}),
  // The bucket this worker keeps Catalog's pictures in; the host is told only with the lane that
  // promotes the providers' records. Without it that lane stays here.
  ...(nativeJobCatalogPictures ? { catalogPictures: nativeJobCatalogPictures } : {}),
  // The binding this worker's own evidence cleanup runs under and the bucket it deletes from; the
  // host is told only with the job that takes its place. Without them that job stays here.
  ...(nativeJobEvidence ? { evidence: nativeJobEvidence } : {}),
  // This worker's application at eBay and the keys of sellers' credentials, or that it has none;
  // the host is told only with a job that works with sellers' eBay accounts.
  ebay: { application: config.ebayOAuthConfiguration, keyring: config.channelCredentialKeyring },
  // Whether this worker's own Settlement holds added funds as Prepaid Balance; the host is told
  // only with the job that settles wallet fundings.
  prepaidBalance: createSettlementPrepaidBalanceSwitch().acceptsFunding(),
  // What sellers may do with the eBay listings they have, as this worker's own Channels is told;
  // the host is told each only with the job that works by it.
  ebayListings: {
    labels: config.ebayListingLabelsEnabled,
    stock: config.ebayListingStockEnabled,
    photos: config.ebayListingPhotosEnabled,
  },
  // The bucket this worker keeps the photos of listings in; the host is told only with the job that
  // brings those of eBay listings, while sellers may ask for them. Without it that job stays here.
  ...(nativeJobListingPictures ? { listingPictures: nativeJobListingPictures } : {}),
  // While this worker refuses the zero-tax quote, so must whoever turns accepted
  // offers into orders: a group whose runner knows only that quote stays here.
  zeroTaxOrders: taxQuoteHostPort.taxQuoteResolver === undefined,
});
// Wallet Funding facts kept while Prepaid Balance was off are applied when a worker starts with it
// on; with it off this reads nothing. The worker does not wait for it: every step is safe to run
// beside the schedule and arriving facts, which apply the same facts again. A failure leaves them
// kept and does not stop the worker.
if (config.runtimeProfile !== "landing") {
  void applyKeptSettlementWalletFundingFacts(pools.settlement, walletFundingRefundAttention, (accountId, error) =>
    logger.warn("Could not apply an account's kept wallet funding facts; they stay kept.", {
      type: "settlement.prepaid_balance.kept_facts_account_failed",
      accountId,
      error: error instanceof Error ? error.message : String(error),
    }),
  )
    .then((result) => {
      if (result.applied > 0 || result.held > 0 || result.failed > 0) {
        logger.info("Applied wallet funding facts kept while Prepaid Balance was off.", {
          type: "settlement.prepaid_balance.kept_facts_applied",
          ...result,
        });
      }
    })
    .catch((error: unknown) => {
      logger.error("Wallet funding facts kept while Prepaid Balance was off could not be applied.", {
        type: "settlement.prepaid_balance.kept_facts_failed",
        error,
      });
    });
}
const discoveryCategoryDispatch = discoveryCategory.state === "native" ? discoveryCategory.dispatch : undefined;
const discoverySearchDispatch = discoveryCategory.state === "native" ? discoveryCategory.searchDispatch : undefined;
const discoveryPickerDispatch = discoveryCategory.state === "native" ? discoveryCategory.pickerDispatch : undefined;
// Each shared group the host took over, by group, in the order of their first turns.
const sharedGroupDispatches = (discoveryCategory.state === "native" ? nativeProjectionGroups : []).flatMap((name) => {
  const dispatch = discoveryCategory.state === "native" ? discoveryCategory.sharedDispatches[name] : undefined;
  return dispatch ? [{ name, dispatch, host: `discovery-${name}-host` }] : [];
});
const discoveryCategoryHost = discoveryCategory.state === "native" ? discoveryCategory.host : undefined;
const nativeIdleCheck = discoveryCategory.state === "native" ? discoveryCategory.idleCheck : undefined;
const nativeSchedule = discoveryCategory.state === "native" ? discoveryCategory.schedule : undefined;
// Each native dispatcher takes every TypeScript path to its own group.
const nativeDispatches = [
  discoveryCategoryDispatch,
  discoverySearchDispatch,
  discoveryPickerDispatch,
  ...sharedGroupDispatches.map((shared) => shared.dispatch),
].filter((dispatch): dispatch is NonNullable<typeof dispatch> => dispatch !== undefined);
const projectionRunners = collectWorkerRunners(runtime, {
  dispatches: nativeDispatches,
  workSignalStore,
});
// Projection operations get their own runner group (and loop) so queued
// recovery operations are never starved by projection-group backlog priority,
// and a hung operation cannot pin projection replay capacity.
const projectionOperationRunners = collectProjectionOperationRunners(runtime, {
  dispatches: nativeDispatches,
  // An operator's rebuild of a group its host recovers runs on that host.
  rebuildDispatch: (dispatch, signal, request, progress) => nativeDispatchRecovery(dispatch)(signal, request, progress),
  // So does an operator's retry of one of its blocked streams.
  retryDispatch: (dispatch, signal, streamId, progress, checkpointKey) =>
    nativeDispatchRetry(dispatch)(signal, streamId, progress, checkpointKey),
  controlPlane,
  runnerCount: config.projectionOperations.runnerCount,
  claimTtlMs: config.leaseTtlMs * 4,
  leaseTtlMs: config.leaseTtlMs,
  leaseRenewIntervalMs: config.leaseRenewIntervalMs,
  operationTimeoutMs: config.projectionOperations.operationTimeoutMs,
  rebuildOperationTimeoutMs: config.projectionOperations.rebuildOperationTimeoutMs,
  maxAttempts: config.projectionOperations.maxAttempts,
  retryBackoffBaseMs: config.projectionOperations.retryBackoffBaseMs,
  retryBackoffMaxMs: config.projectionOperations.retryBackoffMaxMs,
  leaseAcquireTimeoutMs: config.projectionOperations.leaseAcquireTimeoutMs,
  workSignalStore,
  observer: createWorkerObserver(logger, workerKind, undefined, recordProjectionStatus),
});
const hostedJobRunners = discoveryCategory.state === "native" ? Object.values(discoveryCategory.jobRunners) : [];
const { groups: jobRunners, native: nativeJobRunners } = placeNativeJobs(jobComposition, hostedJobRunners);
// Projection-group-level wake kill switch (WORKER_WAKE_DISABLED_PROJECTIONS):
// disabled `<target-context>:<projection-name>` keys are removed from the wake
// scheduler's hosted groups and marked disabled in the relay interest index,
// so the relay fans out no new wake intents for them and this worker never
// wake-runs them. Fallback polling (`projections` runner group) is untouched.
const projectionWakeDisabledProjectionKeys = new Set(config.projectionWakeDisabledProjections);
const projectionWakeSchedulerProjectionGroups = runtime.projectionGroups.filter(
  (group) => !projectionWakeDisabledProjectionKeys.has(`${group.targetContextName}:${group.projectionName}`),
);
const enabledProjectionWakeRunnerNames = new Set(
  config.projectionWakeScheduler.enabled && config.projectionWakeScheduler.hotLaneRunnerCount > 0
    ? projectionWakeSchedulerProjectionGroups.map(projectionWakeKey)
    : [],
);
if (projectionWakeDisabledProjectionKeys.size > 0) {
  const hostedProjectionKeys = new Set(
    runtime.projectionGroups.map((group) => `${group.targetContextName}:${group.projectionName}`),
  );
  logger.warn("Projection wake handling disabled for configured projection groups.", {
    type: "projection-wake.controls.projections_disabled",
    disabledProjectionKeys: config.projectionWakeDisabledProjections,
    unknownDisabledProjectionKeys: config.projectionWakeDisabledProjections.filter(
      (projectionKey) => !hostedProjectionKeys.has(projectionKey),
    ),
  });
}
// A wake-disabled group has no wake runner to hand over. Select by name, so a
// same-named group of another identity still reaches assertBound and refuses.
const nativeWakeDispatches = nativeDispatches.filter((dispatch) =>
  projectionWakeSchedulerProjectionGroups.some(
    (group) =>
      group.targetContextName === dispatch.binding.targetContextName &&
      group.projectionName === dispatch.binding.projectionName,
  ),
);
const projectionWakeRunners = config.projectionWakeScheduler.enabled
  ? createProjectionWakeSchedulerRunners({
      dispatches: nativeWakeDispatches,
      workerId: config.workerId,
      controlPlane,
      workSignalStore,
      projectionGroups: projectionWakeSchedulerProjectionGroups,
      lanes: [
        { lane: "hot", runnerCount: config.projectionWakeScheduler.hotLaneRunnerCount },
        { lane: "standard", runnerCount: config.projectionWakeScheduler.standardLaneRunnerCount },
        { lane: "bulk", runnerCount: config.projectionWakeScheduler.bulkLaneRunnerCount },
      ],
      maxClaimsPerRun: config.projectionWakeScheduler.maxClaimsPerRun,
      claimTtlMs: config.projectionWakeScheduler.claimTtlMs,
      leaseTtlMs: config.leaseTtlMs,
      leaseRenewIntervalMs: config.leaseRenewIntervalMs,
      statementTimeoutMs: config.projectionWakeScheduler.statementTimeoutMs,
      retryBackoffBaseMs: config.projectionWakeScheduler.retryBackoffBaseMs,
      retryBackoffMaxMs: config.projectionWakeScheduler.retryBackoffMaxMs,
      maxAttempts: config.projectionWakeScheduler.maxAttempts,
      observer: createProjectionWakeSchedulerLogObserver({
        onTerminal: completeProjectionWakeLeaseHandoff,
      }),
    })
  : [];
// A group that needs crash recovery, a revision change or an unfinished rebuild
// is reset and replayed under its group lease by its host. A failed native
// recovery is retried with backoff (no TypeScript fallback); native passes
// resume once it is caught up.
function recoveryFailureReason(cause: unknown) {
  return cause instanceof Error ? cause.message.slice(0, 300) : String(cause).slice(0, 300);
}
// The event-type prefix of a hosted group's log events.
function nativeHostName(dispatch: ProjectionDispatch) {
  if (dispatch === discoverySearchDispatch) return "discovery-search-host";
  if (dispatch === discoveryPickerDispatch) return "discovery-picker-host";
  const shared = sharedGroupDispatches.find((candidate) => candidate.dispatch === dispatch);
  if (shared) return shared.host;
  return "discovery-category-host";
}
// The host's own recovery of its group. While a blocked stream holds its rebuild open no
// pass publishes the group's status, so the recovery does, under the group's lease.
const publishProjectionReceipt = createProjectionReceiptPublisher(pools.control);
function nativeDispatchRecovery(dispatch: ProjectionDispatch) {
  return createNativeProjectionDispatchRecovery(dispatch, {
    workSignalStore,
    publishBlocked: async (status, signal) => {
      await tryRunWithRenewedLease(
        controlPlane,
        {
          leaseName: createProjectionGroupRunnerLeaseName(dispatch.group),
          ownerId: config.workerId,
          ttlMs: config.leaseTtlMs,
          renewIntervalMs: config.leaseRenewIntervalMs,
          signal,
          metadata: { origin: "native-blocked-rebuild" },
        },
        ({ fencingToken }) =>
          publishProjectionReceipt({
            runnerName: createProjectionGroupRunnerName(dispatch.group),
            ownerId: config.workerId,
            fencingToken: BigInt(fencingToken!),
            processed: 0,
            status,
          }),
      );
    },
  });
}
// An operator's retry of a blocked stream of a group its host recovers.
function nativeDispatchRetry(dispatch: ProjectionDispatch) {
  const host = nativeHostName(dispatch);
  return createNativeProjectionDispatchRetry(dispatch, {
    onRetried: (reply) =>
      logger.info("Native projection stream retry finished.", {
        type: `${host}.retry_finished`,
        state: reply.state,
        reason: reply.reason ?? null,
        inspected: reply.inspected,
        applied: reply.applied,
      }),
  });
}
const nativeRecoveryHealth = createNativeProjectionRecoveryHealth();
const recordProjectionPass = trackProjectionPasses(runtime.projectionGroups);
const dispatchRecovery = (dispatch: NonNullable<typeof discoveryCategoryDispatch>, host: string) => {
  const reason = recoveryFailureReason;
  const runnerName = createProjectionGroupRunnerName(dispatch.group);
  return {
    onPass: (step: "completed" | "failed", positions?: Parameters<typeof recordProjectionPass>[2]) =>
      recordProjectionPass(runnerName, step, positions),
    onStatus: recordProjectionStatus,
    idle: nativeIdleCheck,
    recover: nativeDispatchRecovery(dispatch),
    onRecovery: (outcome: NativeRecoveryOutcome, cause?: unknown) => {
      nativeRecoveryHealth.recordRecovery(host, outcome);
      const fields = { type: `${host}.recovery_${outcome}` };
      if (outcome === "failed")
        logger.error("Native projection group recovery did not finish; it retries with backoff.", {
          ...fields,
          reason: reason(cause),
        });
      else if (outcome === "blocked")
        logger.warn("Native projection group rebuild waits for a blocked stream; its other streams stay current.", {
          ...fields,
          reason: reason(cause),
        });
      else if (outcome === "recovered") logger.warn("Native projection group recovered.", fields);
      else logger.info("Native projection group recovery is waiting for the group lease.", fields);
    },
  };
};
// Replaces the polling runner for the dispatched group; the host owns its lease. With the host's
// own schedule nothing polls here, and what the schedule tells of the group is reported alike.
const startNativePump = (name: HostProjection, options: Parameters<typeof startProjectionDispatchPump>[0]) =>
  nativeSchedule ? nativeSchedule.pump(name, options) : startProjectionDispatchPump(options);
const discoveryCategoryPump = discoveryCategoryDispatch
  ? startNativePump("category", {
      dispatch: discoveryCategoryDispatch,
      pollIntervalMs: config.pollIntervalMs,
      workSignalStore,
      onFailure: (failure) => {
        nativeRecoveryHealth.recordPassFailure("discovery-category-host");
        logger.warn("Discovery category host pass was not confirmed.", {
          type: "discovery-category-host.pass_unconfirmed",
          ...failure,
        });
      },
      ...dispatchRecovery(discoveryCategoryDispatch, "discovery-category-host"),
    })
  : null;
const discoverySearchPump = discoverySearchDispatch
  ? startNativePump("search", {
      dispatch: discoverySearchDispatch,
      pollIntervalMs: config.pollIntervalMs,
      workSignalStore,
      onFailure: (failure) => {
        nativeRecoveryHealth.recordPassFailure("discovery-search-host");
        logger.warn("Discovery search host pass was not confirmed.", {
          type: "discovery-search-host.pass_unconfirmed",
          ...failure,
        });
      },
      ...dispatchRecovery(discoverySearchDispatch, "discovery-search-host"),
    })
  : null;
const discoveryPickerPump = discoveryPickerDispatch
  ? startNativePump("picker", {
      dispatch: discoveryPickerDispatch,
      pollIntervalMs: config.pollIntervalMs,
      workSignalStore,
      onFailure: (failure) => {
        nativeRecoveryHealth.recordPassFailure("discovery-picker-host");
        logger.warn("Discovery picker host pass was not confirmed.", {
          type: "discovery-picker-host.pass_unconfirmed",
          ...failure,
        });
      },
      ...dispatchRecovery(discoveryPickerDispatch, "discovery-picker-host"),
    })
  : null;
const sharedGroupPumps = sharedGroupDispatches.map(({ name, dispatch, host }) => ({
  name,
  host,
  pump: startNativePump(name, {
    dispatch,
    pollIntervalMs: config.pollIntervalMs,
    workSignalStore,
    onFailure: (failure) => {
      nativeRecoveryHealth.recordPassFailure(host);
      logger.warn("Native group host pass was not confirmed.", { type: `${host}.pass_unconfirmed`, ...failure });
    },
    ...dispatchRecovery(dispatch, host),
  }),
}));
nativeSchedule?.start();
// Those that take turns with the projections. A host with a schedule gives them their turns, so
// all that are due wait there together, the one that has been due longest first. Were they to
// ask one after another, each would wait only once the last had run, and the longer a turn
// takes to come the later all of them would be.
const turnTakingJobRunners = nativeJobRunners.filter((runner) => !nativeJobRunsApart(runner.name as NativeJobName));
const apartJobRunners = nativeJobRunners.filter((runner) => nativeJobRunsApart(runner.name as NativeJobName));
const readDueJobs = createDueScheduledRunnersRead(
  pools.control,
  config.workerId,
  turnTakingJobRunners.map((runner) => ({ name: runner.name, leaseName: createWorkerRunnerLeaseName(runner) })),
);
let dueJobsUnread = false;
const dueJobs = async () => {
  try {
    const due = await readDueJobs();
    dueJobsUnread = false;
    return due;
  } catch (error) {
    // Once for each time it begins to fail.
    if (!dueJobsUnread)
      logger.warn("Which native jobs are due could not be read; each asks by itself until it can.", {
        type: "native-jobs.due_unread",
        error,
      });
    dueJobsUnread = true;
    throw error;
  }
};
// Default off. When native, the host's schedule also runs every job it hosts: it reads which are due,
// takes their leases and the admissions of those that run apart, and tells what they did. Decided here
// for as long as this worker lives, so that never both ask for them.
const nativeJobSchedule =
  config.nativeJobSchedule === "native" && discoveryCategory.state === "native"
    ? discoveryCategory.jobSchedule
    : undefined;
const isHosted = (runner: WorkerRunner) => hostedJobRunners.includes(runner);
const runnerGroups = [
  createRunnerGroup("projections", projectionRunners, config.projectionMaxConcurrentRunners),
  createRunnerGroup("operations", projectionOperationRunners, config.projectionOperations.runnerCount),
  createRunnerGroup("jobs", jobRunners.jobs, config.jobMaxConcurrentRunners),
  createRunnerGroup("inventory-jobs", jobRunners["inventory-jobs"], config.inventoryImportBatchJobMaxConcurrentRunners),
  // A slot no other job can hold: an import can keep the one above for minutes, and a listing
  // that sold elsewhere has to come down from a seller's other channels meanwhile.
  createRunnerGroup(
    "outbound-jobs",
    jobRunners["outbound-jobs"],
    1,
    undefined,
    undefined,
    createDueListingSendersRead(
      pools.channels,
      jobRunners["outbound-jobs"].map((runner) => runner.name),
      (error) =>
        logger.warn("Whether a listing change waits could not be read; its lanes run each poll until it can.", {
          type: "outbound-jobs.waiting_unread",
          error,
        }),
    ),
  ),
  createRunnerGroup(
    "dispatch",
    nativeJobSchedule ? jobRunners.dispatch.filter((runner) => !isHosted(runner)) : jobRunners.dispatch,
    config.dispatchMaxConcurrentRunners,
  ),
  createRunnerGroup("scheduled", jobRunners.scheduled, config.scheduledMaxConcurrentRunners),
  // Apart from the TypeScript lanes: a native job can wait more than a minute for one of
  // the host's admissions, which must not hold back the TypeScript jobs. Each
  // admission lets one pass in at a time, so where this worker asks for it one slot serves the
  // jobs under it. Those that deliver have the third admission and stay in the dispatch group,
  // so no long job is ahead of them there. A host that runs its jobs by itself has them all here.
  createRunnerGroup(
    NATIVE_JOBS_RUNNER_GROUP,
    nativeJobSchedule
      ? [...turnTakingJobRunners, ...apartJobRunners, ...jobRunners.dispatch.filter(isHosted)]
      : turnTakingJobRunners,
    nativeSchedule ? turnTakingJobRunners.length : 1,
    undefined,
    undefined,
    nativeSchedule ? dueJobs : undefined,
  ),
  createRunnerGroup(APART_NATIVE_JOBS_RUNNER_GROUP, nativeJobSchedule ? [] : apartJobRunners, 1),
  createRunnerGroup(
    "wakes",
    projectionWakeRunners,
    config.projectionWakeScheduler.maxConcurrentRunners,
    config.projectionWakeScheduler.pollIntervalMs,
    // Reserve wake-loop capacity for the hot lane so critical read-after-write
    // wakes are never starved by in-flight standard/bulk passes. The loop
    // clamps the reservation so standard/bulk always keep at least one slot.
    config.projectionWakeScheduler.hotLaneRunnerCount,
  ),
].filter((group) => group.runners.length > 0);

const runnerLoops = runnerGroups.map((group) => {
  const observer = observeProjectionPasses(
    createWorkerObserver(logger, workerKind, group.name, recordProjectionStatus),
    recordProjectionPass,
  );
  const onError = (error: unknown, runner: Pick<WorkerRunner, "name" | "kind">) => {
    logger.error("Platform worker runner failed.", {
      type: "platform-worker.runner.failed",
      runnerGroup: group.name,
      runner: runner.name,
      runnerKind: runner.kind,
      error,
    });
  };
  if (nativeJobSchedule && group.name === NATIVE_JOBS_RUNNER_GROUP) {
    const loop = nativeJobSchedule({
      workerId: config.workerId,
      jobs: group.runners.map((runner) => runner.name),
      pollIntervalMs: config.pollIntervalMs,
      leaseTtlMs: config.leaseTtlMs,
      leaseRenewIntervalMs: config.leaseRenewIntervalMs,
      observer,
      onError,
      onDue: (readable) => {
        if (readable) logger.info("Which native jobs are due is read again.", { type: "native-jobs.due_unread_ended" });
        else
          logger.warn("Which native jobs are due could not be read; none begins until it can.", {
            type: "native-jobs.due_unread",
          });
      },
    });
    return { ...group, loop };
  }
  const loop = createWorkerRunnerLoop({
    workerId: config.workerId,
    controlPlane,
    runners: group.runners,
    maxConcurrentRunners: group.maxConcurrentRunners,
    reservedRunnerSlots: group.reservedRunnerSlots,
    priorityRefreshIntervalMs: config.projectionPriorityRefreshIntervalMs,
    leaseTtlMs: config.leaseTtlMs,
    leaseRenewIntervalMs: config.leaseRenewIntervalMs,
    pollIntervalMs: group.pollIntervalMs ?? config.pollIntervalMs,
    dueRunners: group.dueRunners,
    // These lanes finish one unit of a long job per pass, or one slice of it natively.
    skipIdleWaitAfterWork: ["jobs", "inventory-jobs", "outbound-jobs", APART_NATIVE_JOBS_RUNNER_GROUP].includes(
      group.name,
    ),
    observer,
    onError,
  });
  return { ...group, loop };
});
projectionRunnerLoop = runnerLoops.find((runnerLoop) => runnerLoop.name === "projections")?.loop ?? null;
projectionWakeRunnerLoop = runnerLoops.find((runnerLoop) => runnerLoop.name === "wakes")?.loop ?? null;
const projectionWakePushDispatcher =
  config.projectionWakeScheduler.pushDispatchEnabled && projectionWakeRunnerLoop
    ? startPostgresProjectionWakePushDispatcher({
        listenerPool: workSignalListenerPool,
        listenRetryCooldownMs: config.projectionWakeScheduler.pollIntervalMs,
        listenerObserver: {
          notificationReceived: (event) => {
            const envelope = event.notification.envelope;
            if (envelope?.kind === "projection.wake-intent") {
              requestProjectionWakeLeaseHandoff(envelope.payload as Partial<ProjectionWakeIntentWorkSignalPayload>);
            }
          },
          listenerUnavailable: ({ error }) => {
            logger.warn("Projection wake push dispatcher listener unavailable; relying on wake polling.", {
              type: "projection-wake-push.listener_unavailable",
              error,
            });
          },
        },
        nudge: () => projectionWakeRunnerLoop?.nudge(),
        waitTimeoutMs: config.projectionWakeScheduler.pollIntervalMs,
        targetContextNames: [
          ...new Set(projectionWakeSchedulerProjectionGroups.map((group) => group.targetContextName)),
        ],
      })
    : null;
void projectionWakePushDispatcher?.done.catch((error: unknown) => {
  logger.error("Projection wake push dispatcher exited unexpectedly.", {
    type: "projection-wake-push.dispatcher.failed",
    error,
  });
});
const projectionWakeRelayConfigs = listSourceContextWakeRelayConfigs();
const projectionWakeRelayListenerPools = new Map<string, PgTransactionalPool>();
const projectionWakeRelaySources: ProjectionWakeRelaySourceRuntime[] = config.projectionWakeRelay.enabled
  ? projectionWakeRelayConfigs.flatMap((relayConfig) => {
      const sourcePool = (pools as Readonly<Record<string, PgTransactionalPool | undefined>>)[
        relayConfig.sourceContextName
      ];
      if (!sourcePool) {
        logger.warn("Projection wake relay source context has no worker database pool.", {
          type: "projection-wake-relay.source.missing_pool",
          sourceContextName: relayConfig.sourceContextName,
        });
        return [];
      }

      const listenerDatabaseUrl =
        config.projectionWakeRelay.listenerDatabaseUrls[
          relayConfig.sourceContextName as keyof typeof config.projectionWakeRelay.listenerDatabaseUrls
        ];
      if (listenerDatabaseUrl) {
        projectionWakeRelayListenerPools.set(
          relayConfig.sourceContextName,
          createPgPool(listenerDatabaseUrl, {
            ...config.pool,
            max: 1,
            onIdleClientError: ({ error }) => {
              logger.warn("Projection wake relay listener pool idle client error.", {
                type: "projection-wake-relay.listener_pool.idle_client_error",
                sourceContextName: relayConfig.sourceContextName,
                error,
              });
            },
          }),
        );
      } else {
        logger.warn("Projection wake relay source has no listener database URL; relying on catch-up passes only.", {
          type: "projection-wake-relay.source.missing_listener_url",
          sourceContextName: relayConfig.sourceContextName,
        });
      }

      return [
        {
          sourceContextName: relayConfig.sourceContextName,
          eventStore: createPostgresEventStore({ pool: sourcePool }),
          listenerPool: projectionWakeRelayListenerPools.get(relayConfig.sourceContextName),
        },
      ];
    })
  : [];
const projectionWakeRelayInterestIndex = buildProjectionInterestIndex({
  projectionGroups: runtime.projectionGroups,
  projectionOverrides: [
    // Deployment-level disables win over registry-derived data, so they come
    // first (override resolution takes the first match per scope).
    ...config.projectionWakeDisabledProjections.map((projectionKey) => {
      const separatorIndex = projectionKey.indexOf(":");
      return {
        targetContextName: projectionKey.slice(0, separatorIndex),
        projectionName: projectionKey.slice(separatorIndex + 1),
        disabled: true,
        optOutReason: "Disabled by WORKER_WAKE_DISABLED_PROJECTIONS.",
      };
    }),
    // Rollout/owner/opt-out data from the source-context wake registry and
    // the push-first migration inventory: owners on every
    // entry, plus disables for registry-disabled/opted-out sources and
    // owner-approved projection opt-outs.
    ...listProjectionInterestOverridesForPushMigration(),
  ],
});
const projectionWakeRelayAbortController = new AbortController();
let projectionWakeRelayIdleLogged = false;
const projectionWakeRelayRuntimeObserver = createProjectionWakeRelayLogObserver();
const projectionWakeRelaySupervisor = config.projectionWakeRelay.enabled
  ? startProjectionWakeRelaySupervisor({
      runSession: (signal) =>
        runProjectionWakeRelayActiveSession({
          workerId: config.workerId,
          controlPlane,
          projectionInterestIndex: projectionWakeRelayInterestIndex,
          workSignalStore,
          sources: projectionWakeRelaySources,
          relayConfigs: projectionWakeRelayConfigs,
          leaseTtlMs: config.leaseTtlMs,
          leaseRenewIntervalMs: config.leaseRenewIntervalMs,
          catchUpBatchSize: config.projectionWakeRelay.catchUpBatchSize,
          scheduledWakes: nativeSchedule?.wakes,
          signal,
          observer: projectionWakeRelayRuntimeObserver,
        }),
      signal: projectionWakeRelayAbortController.signal,
      standbyRetryMs: config.projectionWakeRelay.standbyRetryMs,
      noSourcesRetryMs: config.projectionWakeRelay.noSourcesRetryMs,
      failureBackoffMs: config.projectionWakeRelay.failureBackoffMs,
      failureBackoffMaxMs: config.projectionWakeRelay.failureBackoffMaxMs,
      observer: {
        sessionEnded: (event) => {
          // Idle no-source sessions recur on a fixed interval; log the state
          // change once instead of repeating it forever.
          if (event.status === "no-enabled-sources") {
            if (projectionWakeRelayIdleLogged) {
              return;
            }
            projectionWakeRelayIdleLogged = true;
          } else {
            projectionWakeRelayIdleLogged = false;
          }
          logger.info("Projection wake relay session ended.", {
            type: "projection-wake-relay.session.ended",
            status: event.status,
            sessionCount: event.sessionCount,
            retryDelayMs: event.retryDelayMs,
            ...(event.error === undefined ? {} : { error: event.error }),
          });
        },
      },
    })
  : null;
void projectionWakeRelaySupervisor?.done.catch((error: unknown) => {
  logger.error("Projection wake relay supervisor exited unexpectedly.", {
    type: "projection-wake-relay.supervisor.failed",
    error,
  });
});
const runnerCount = runnerGroups.reduce((total, group) => total + group.runners.length, 0);
// Producers of event types newly added to existing subscriptions admit writes only once every live worker reads them.
const consumedEventTypes = listConsumedEventTypes(runtime.subscriptionRunners);
// A native job runs on the host's own sessions. Of each of the two groups at most one job at a
// time asks this worker's pools before it is sent to the host, briefly: for a control query or,
// for a job that defines one, its pending query on its own database. The jobs that wait for
// their turn only have their leases renewed, as every idle one has. So neither is counted.
const runnerCapacity = summarizeRunnerCapacity(
  config.pool.max,
  runnerGroupCapacityInputs(
    runnerGroups.filter(
      (group) => group.name !== NATIVE_JOBS_RUNNER_GROUP && group.name !== APART_NATIVE_JOBS_RUNNER_GROUP,
    ),
  ),
);
const getDatabasePoolPressure = () => summarizeDatabasePoolPressure(config.pool.max, pools);
assertRunnerCapacity(runnerCapacity, {
  workerName: "Platform worker",
  allowOverPoolCapacity: process.env.ALLOW_WORKER_OVER_POOL_CAPACITY === "true",
});
assertRunnerLaneIsolation(runnerCapacity, { workerName: "Platform worker" });

await runWorkerStartupDatabaseStep("record initial worker heartbeat", () =>
  controlPlane.heartbeatWorker({
    workerId: config.workerId,
    workerKind,
    metadata: {
      runtimeProfile: config.runtimeProfile,
      runnerCount,
      [WORKER_CONSUMED_EVENT_TYPES_METADATA_KEY]: consumedEventTypes,
      runnerGroups: runnerGroupMetadata(runnerGroups),
      runnerCapacity,
      databasePoolPressure: getDatabasePoolPressure(),
    },
  }),
);
const heartbeatTimer = setInterval(
  () => {
    void controlPlane
      .heartbeatWorker({
        workerId: config.workerId,
        workerKind,
        metadata: {
          runtimeProfile: config.runtimeProfile,
          runnerCount,
          [WORKER_CONSUMED_EVENT_TYPES_METADATA_KEY]: consumedEventTypes,
          runnerGroups: runnerGroupMetadata(runnerGroups),
          runnerCapacity,
          databasePoolPressure: getDatabasePoolPressure(),
        },
      })
      .catch((error) => {
        logger.error("Platform worker heartbeat failed.", {
          type: "platform-worker.heartbeat.failed",
          error,
        });
      });
  },
  Math.max(5_000, Math.floor(config.leaseTtlMs / 3)),
);
heartbeatTimer.unref?.();
const paymentsPool = pools.payments;
const stopWaitingRefundWatch = paymentsPool
  ? watchWaitingRefunds({
      read: () => readWaitingRefundAges(paymentsPool),
      report: trackWaitingRefunds(),
      onError: (error) =>
        logger.warn("Waiting refunds could not be read.", { type: "platform-worker.waiting-refunds.unread", error }),
    })
  : undefined;
for (const runnerLoop of runnerLoops) {
  runnerLoop.loop.start();
}

const drainState = createProcessDrainState();
const app = new Hono();
app.get("/health/live", (c) => c.json({ status: "ok" }));
app.get("/health/ready", async (c) => {
  if (drainState.isDraining()) {
    return c.json(
      {
        status: "degraded",
        checks: [
          {
            name: "process.draining",
            status: "degraded",
            message: "Process is draining for shutdown.",
          },
        ],
      },
      503,
    );
  }

  // A host with a schedule starts beside a database that refuses it. As without one, a worker
  // whose host has never reached every database it uses is not ready, which stalls a rollout: an
  // outage ends, and a wrong database, role or credential does not.
  const unverified = nativeSchedule ? nativeSchedule.unverified() : { contexts: [], misconfigured: [] };
  if (!unverified || unverified.contexts.length > 0) {
    return c.json(
      {
        status: "degraded",
        checks: [
          {
            name: "native-host.databases",
            status: "degraded",
            message: !unverified
              ? "The native host's schedule has not started."
              : unverified.misconfigured.length > 0
                ? `The native host refuses the database, role or credential of: ${unverified.misconfigured.join(", ")}.`
                : `The native host has not reached: ${unverified.contexts.join(", ")}.`,
          },
        ],
      },
      503,
    );
  }

  await pools.control.query("SELECT 1");
  return c.json({ status: "ok" });
});
const buildWorkerStatusPayload = async (): Promise<Record<string, unknown>> => {
  const loopStatuses = runnerLoops.map((runnerLoop) => ({
    name: runnerLoop.name,
    maxConcurrentRunners: runnerLoop.maxConcurrentRunners,
    runnerCount: runnerLoop.runners.length,
    ...runnerLoop.loop.status(),
  }));
  const [durableWorkflows, projectionWakeIntents, projectionWakeIntentBreakdown] = await Promise.all([
    collectDurableWorkflowStatuses(runtime.services),
    workSignalStore.summarizeProjectionWakeIntents(),
    workSignalStore.summarizeProjectionWakeIntentBreakdown(),
  ]);
  return {
    status: "ok",
    runtimeProfile: config.runtimeProfile,
    workerKind,
    loop: summarizeLoopStatuses(config.workerId, loopStatuses),
    capacity: runnerCapacity,
    databasePoolPressure: getDatabasePoolPressure(),
    loops: loopStatuses,
    durableWorkflows,
    discoveryCategoryHost: discoveryCategoryHost
      ? { mode: "native", ...discoveryCategoryHost.status() }
      : { mode: config.discoveryCategoryHost },
    discoverySearchHost: { mode: discoverySearchDispatch ? "native" : config.discoverySearchHost },
    // Selected but not dispatched (its binding or dispatcher refused): TypeScript keeps the group.
    discoveryPickerHost: discoveryPickerDispatch
      ? { mode: "native" }
      : { mode: config.discoveryPickerHost, ...(config.discoveryPickerHost === "native" ? { fallback: true } : {}) },
    // Each configured group: native, or on TypeScript as a fallback when its binding or dispatcher refused.
    nativeProjectionGroups: Object.fromEntries(
      config.nativeProjectionGroups.map((name) => [
        name,
        sharedGroupDispatches.some((shared) => shared.name === name)
          ? { mode: "native" }
          : { mode: "off", fallback: true },
      ]),
    ),
    // Each configured job: native, on TypeScript as a fallback when it refused and has a runner there, or off when this
    // worker does not run it.
    nativeJobs: Object.fromEntries(
      config.nativeJobs.map((name) => [
        name,
        hostedJobRunners.some((runner) => runner.name === name)
          ? { mode: "native" }
          : {
              mode: "off",
              ...(nativeJobs.some((job) => job.name === name) && !nativeJobStandsAlone(name) ? { fallback: true } : {}),
            },
      ]),
    ),
    // Selected but refused at boot: caught-up groups are polled as with the check off.
    nativeIdleCheck: nativeIdleCheck
      ? { mode: "native" }
      : { mode: "off", ...(config.nativeIdleCheck === "native" ? { fallback: true } : {}) },
    // Likewise: this worker polls the host's groups itself.
    nativeScheduler: nativeSchedule
      ? {
          mode: "native",
          turns: config.nativeTurns,
          jobs: nativeJobSchedule !== undefined,
          wakes: config.nativeWake === "native" ? "told" : "stored",
        }
      : { mode: "off", ...(config.nativeScheduler === "native" ? { fallback: true } : {}) },
    nativeProjectionRecovery: nativeRecoveryHealth.snapshot(),
    projectionWakeControls: {
      schedulerEnabled: config.projectionWakeScheduler.enabled,
      pushDispatchEnabled: config.projectionWakeScheduler.pushDispatchEnabled,
      relayEnabled: config.projectionWakeRelay.enabled,
      laneRunnerCounts: {
        hot: config.projectionWakeScheduler.hotLaneRunnerCount,
        standard: config.projectionWakeScheduler.standardLaneRunnerCount,
        bulk: config.projectionWakeScheduler.bulkLaneRunnerCount,
      },
      // Effective (clamped) reservation reported by the wakes runner loop, so
      // operators see the slots actually protected for the hot lane.
      hotLaneReservedRunnerSlots: loopStatuses.find((status) => status.name === "wakes")?.reservedRunnerSlots ?? 0,
      disabledProjectionKeys: config.projectionWakeDisabledProjections,
    },
    projectionWakeIntents,
    projectionWakeIntentBreakdown,
    projectionWakeRelay: projectionWakeRelaySupervisor
      ? {
          enabled: true,
          ...projectionWakeRelaySupervisor.state(),
          configuredSourceContextNames: projectionWakeRelaySources.map((source) => source.sourceContextName),
          listenerSourceContextNames: [...projectionWakeRelayListenerPools.keys()],
          interestIndexVersion: projectionWakeRelayInterestIndex.indexVersion,
          // Operator surface: loaded index version, staleness and
          // generation time, enabled source contexts, disabled/opt-out entry
          // counts, and route-dependency coverage.
          interestIndex: summarizeProjectionInterestIndex(projectionWakeRelayInterestIndex),
        }
      : { enabled: false },
    workers: await controlPlane.listWorkerHeartbeats(),
    runners: await controlPlane.listRunnerStatuses(),
    leases: await controlPlane.listLeases(),
  };
};

app.get("/internal/workers/status", async (c) => {
  return c.json(await buildWorkerStatusPayload());
});
// Live hot/background lane attribution for Platform Operations, computed
// in-process from the same data as /internal/workers/status plus current
// projection-group status snapshots. Mirrors the offline
// scripts/projection-hot-lag-evidence.mjs classification so support can get
// a same-cause answer without the manual capture-artifacts-then-run-CLI
// workflow. Not part of /internal/workers/status itself so its (small)
// extra projection-status read never adds cost to the frequently polled
// heartbeat/status endpoint.
app.get("/internal/workers/hot-lag-evidence", async (c) => {
  const [workerStatus, projectionStatus] = await Promise.all([
    buildWorkerStatusPayload(),
    controlPlane.listProjectionStatusSnapshots(),
  ]);

  return c.json(attributeProjectionHotLag({ workerStatus, projectionStatus }));
});

startGracefulHttpServer({
  name: "platform-worker",
  port: config.port,
  serve,
  fetch: app.fetch,
  drainState,
  logger,
  onListening: (info) => {
    logger.info("Platform worker listening.", {
      type: "platform-worker.started",
      port: info.port,
      workerId: config.workerId,
      runtimeProfile: config.runtimeProfile,
      workerKind,
      runnerCount,
      runnerGroups: runnerGroupMetadata(runnerGroups),
      runnerCapacity,
    });
  },
  onDrainStart: [
    async () => {
      projectionWakeRelayAbortController.abort();
      if (projectionWakeRelaySupervisor) {
        // Bound the drain wait so a wedged relay session (for example a hung
        // lease release against an unhealthy control database) cannot stall
        // the whole worker drain.
        await Promise.race([
          projectionWakeRelaySupervisor.done,
          new Promise((resolve) => {
            const timer = setTimeout(resolve, 30_000);
            timer.unref?.();
          }),
        ]);
      }
    },
    async () => {
      if (projectionWakePushDispatcher) {
        await runWithRuntimeLifecycleTimeout(
          "platform-worker.projection-wake-push-dispatcher-stop",
          () => projectionWakePushDispatcher.stop(),
          { logger },
        );
      }
    },
    async () => {
      clearInterval(heartbeatTimer);
      stopWaitingRefundWatch?.();
      await stopRunnerLoops(runnerLoops.map((runnerLoop) => runnerLoop.loop));
    },
    // After the wake loops stop admitting: drain the dispatchers, then the host.
    // They drain together: the shared admission lets at most one pass run.
    async () => {
      await Promise.all([
        (async () => {
          if (!discoveryCategoryPump) return;
          const stopped = await runWithRuntimeLifecycleTimeout(
            "platform-worker.discovery-category-dispatch-stop",
            () => discoveryCategoryPump.stop(),
            { logger },
          );
          if (stopped.value !== true) {
            logger.warn("Discovery category dispatcher did not confirm a quiescent drain.", {
              type: "discovery-category-host.drain_unconfirmed",
            });
          }
        })(),
        (async () => {
          if (!discoverySearchPump) return;
          const stopped = await runWithRuntimeLifecycleTimeout(
            "platform-worker.discovery-search-dispatch-stop",
            () => discoverySearchPump.stop(),
            { logger },
          );
          if (stopped.value !== true) {
            logger.warn("Discovery search dispatcher did not confirm a quiescent drain.", {
              type: "discovery-search-host.drain_unconfirmed",
            });
          }
        })(),
        (async () => {
          if (!discoveryPickerPump) return;
          const stopped = await runWithRuntimeLifecycleTimeout(
            "platform-worker.discovery-picker-dispatch-stop",
            () => discoveryPickerPump.stop(),
            { logger },
          );
          if (stopped.value !== true) {
            logger.warn("Discovery picker dispatcher did not confirm a quiescent drain.", {
              type: "discovery-picker-host.drain_unconfirmed",
            });
          }
        })(),
        ...sharedGroupPumps.map(async ({ name, host, pump }) => {
          const stopped = await runWithRuntimeLifecycleTimeout(
            `platform-worker.native-${name}-dispatch-stop`,
            () => pump.stop(),
            { logger },
          );
          if (stopped.value !== true) {
            logger.warn("Native group dispatcher did not confirm a quiescent drain.", {
              type: `${host}.drain_unconfirmed`,
            });
          }
        }),
      ]);
      await nativeIdleCheck?.stop();
      if (discoveryCategoryHost) {
        // Covers the host's own drain; the pod's termination grace must cover the whole drain sequence.
        const stopped = await runWithRuntimeLifecycleTimeout(
          "platform-worker.discovery-category-host-stop",
          () => discoveryCategoryHost.stop(),
          { logger, timeoutMs: DISCOVERY_CATEGORY_HOST_STOP_TIMEOUT_MS },
        );
        if (stopped.value !== true) {
          logger.warn("Discovery category host did not confirm a clean exit.", {
            type: "discovery-category-host.stop_unconfirmed",
          });
        }
      }
    },
  ],
  onShutdown: [
    async () => {
      await runtimeLifecycle.stopAll({ logger });
    },
    async () => {
      await runWithRuntimeLifecycleTimeout(
        "platform-worker.close-projection-wake-relay-listener-pools",
        () => closeProjectionWakeRelayListenerPools(projectionWakeRelayListenerPools),
        { logger },
      );
    },
    async () => {
      await runWithRuntimeLifecycleTimeout(
        "platform-worker.close-pools",
        () => closePlatformWorkerPools({ ...pools, workSignalListenerPool }),
        { logger },
      );
    },
    async () => observability.shutdown(),
  ],
});

type RunnerGroup = Readonly<{
  name: string;
  runners: readonly WorkerRunner[];
  maxConcurrentRunners: number;
  pollIntervalMs?: number;
  reservedRunnerSlots?: number;
  dueRunners?: () => Promise<readonly string[]>;
}>;

function createRunnerGroup(
  name: string,
  runners: readonly WorkerRunner[],
  maxConcurrentRunners: number,
  pollIntervalMs?: number,
  reservedRunnerSlots?: number,
  dueRunners?: () => Promise<readonly string[]>,
): RunnerGroup {
  return {
    name,
    runners,
    maxConcurrentRunners,
    pollIntervalMs,
    reservedRunnerSlots,
    dueRunners,
  };
}

function runWorkerStartupDatabaseStep<T>(operationName: string, run: () => Promise<T>): Promise<T> {
  return runStartupRetry({
    operationName,
    run,
    logger,
    retryBudgetMs: startupRetryBudgetMs("WORKER_STARTUP_DATABASE_RETRY_BUDGET_MS", 60_000),
    retryDelayMs: startupRetryBudgetMs("WORKER_STARTUP_DATABASE_RETRY_DELAY_MS", 1_000),
  });
}

function startupRetryBudgetMs(envName: string, fallback: number): number {
  const value = Number(process.env[envName] ?? fallback);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function runnerGroupMetadata(groups: readonly RunnerGroup[]) {
  return Object.fromEntries(
    groups.map((group) => [
      group.name,
      {
        runnerCount: group.runners.length,
        maxConcurrentRunners: group.maxConcurrentRunners,
      },
    ]),
  );
}

function runnerGroupCapacityInputs(groups: readonly RunnerGroup[]) {
  return groups.map((group) => ({
    name: group.name,
    runnerCount: group.runners.length,
    maxConcurrentRunners: group.maxConcurrentRunners,
    reservedRunnerSlots: group.reservedRunnerSlots ?? 0,
    reservedRunnerCount: group.runners.filter((runner) => runner.reservedCapacity === true).length,
    sharedRunnerCount: group.runners.filter((runner) => runner.reservedCapacity !== true).length,
  }));
}

function summarizeLoopStatuses(workerId: string, loopStatuses: readonly ReturnType<WorkerRunnerLoop["status"]>[]) {
  return {
    workerId,
    activeRunnerCount: loopStatuses.reduce((total, status) => total + status.activeRunnerCount, 0),
    stopped: loopStatuses.every((status) => status.stopped),
  };
}

async function stopRunnerLoops(loops: readonly WorkerRunnerLoop[]) {
  await runWithRuntimeLifecycleTimeout(
    "platform-worker.runner-loop-stop",
    () => Promise.allSettled(loops.map((loop) => loop.stop())).then(() => undefined),
    { logger },
  );
}

async function closeProjectionWakeRelayListenerPools(listenerPools: ReadonlyMap<string, PgTransactionalPool>) {
  await Promise.allSettled(
    [...listenerPools.values()].map((pool) => (pool as unknown as { end: () => Promise<void> }).end()),
  );
}

function createProjectionWakeRelayLogObserver(): ProjectionWakeRelayRuntimeObserver {
  let idleSessionSkipLogged = false;

  return {
    sessionSkipped: (event) => {
      // Recurs on every idle no-source session; log the state once.
      if (idleSessionSkipLogged) {
        return;
      }
      idleSessionSkipLogged = true;
      logger.info("Projection wake relay session skipped.", {
        type: "projection-wake-relay.session.skipped",
        ...event,
      });
    },
    leaseAcquired: (event) => {
      idleSessionSkipLogged = false;
      logger.info("Projection wake relay lease acquired.", {
        type: "projection-wake-relay.lease.acquired",
        ...event,
      });
    },
    leaseMissed: (event) =>
      logger.info("Projection wake relay lease missed; standing by.", {
        type: "projection-wake-relay.lease.missed",
        ...event,
      }),
    leaseLost: (event) =>
      logger.warn("Projection wake relay lease lost.", {
        type: "projection-wake-relay.lease.lost",
        ...event,
      }),
    sourceCatchUpStarted: (event) =>
      logger.info("Projection wake relay source catch-up started.", {
        type: "projection-wake-relay.catch_up.started",
        ...event,
      }),
    sourceCatchUpCompleted: (event) => {
      recordProjectionWakeRelayCatchUp({
        sourceContextName: event.sourceContextName,
        reason: event.reason,
        eventCount: event.eventCount,
        cursorAdvanceCount: event.cursorAdvanceCount,
        durationMs: event.durationMs,
      });
      logger.info("Projection wake relay source catch-up completed.", {
        type: "projection-wake-relay.catch_up.completed",
        ...event,
      });
    },
    sourceCatchUpFailed: (event) =>
      logger.error("Projection wake relay source catch-up failed.", {
        type: "projection-wake-relay.catch_up.failed",
        ...event,
      }),
    cursorAdvanced: (event) =>
      logger.info("Projection wake relay cursor advanced.", {
        type: "projection-wake-relay.cursor.advanced",
        ...event,
      }),
    listenerConnected: (event) =>
      logger.info("Projection wake relay listener connected.", {
        type: "projection-wake-relay.listener.connected",
        ...event,
      }),
    listenerUnavailable: (event) =>
      logger.warn("Projection wake relay listener unavailable.", {
        type: "projection-wake-relay.listener.unavailable",
        ...event,
      }),
    listenerDisconnected: (event) =>
      logger.warn("Projection wake relay listener disconnected.", {
        type: "projection-wake-relay.listener.disconnected",
        ...event,
      }),
    notificationReceived: (event) =>
      logger.info("Projection wake relay notification received.", {
        type: "projection-wake-relay.notification.received",
        ...event,
      }),
    notificationRejected: (event) =>
      logger.warn("Projection wake relay notification rejected.", {
        type: "projection-wake-relay.notification.rejected",
        ...event,
      }),
    sourceSkipped: (event) => {
      recordProjectionWakeRelayFanOut({
        sourceContextName: event.sourceContextName,
        status: "skipped",
        reason: event.reason,
        routingMode: event.routingMode,
        intentCount: 0,
        enqueuedCount: 0,
      });
      logger.info("Projection wake relay source skipped.", {
        type: "projection-wake-relay.fan_out.source_skipped",
        ...event,
      });
    },
    interestIndexLookupCompleted: (event) => {
      recordProjectionInterestIndexLookup({
        sourceContextName: event.sourceContextName,
        targetContextName: event.targetContextName,
        projectionName: event.projectionName,
        priorityLane: event.priorityLane,
        outcome: event.outcome,
        intentCount: event.intentCount,
        durationMs: event.durationMs,
      });
      logger.info("Projection interest index lookup completed.", {
        type: "projection-wake-relay.interest_index.lookup_completed",
        ...event,
      });
    },
    fanOutSkipped: (event) => {
      recordProjectionWakeRelayFanOut({
        sourceContextName: event.sourceContextName,
        status: "skipped",
        reason: event.reason,
        routingMode: event.routingMode,
        intentCount: 0,
        enqueuedCount: 0,
      });
      if (event.reason === "scheduled")
        logger.info("Projection wake relay left an event to the native schedule.", {
          type: "projection-wake-relay.fan_out.scheduled",
          ...event,
        });
      else
        logger.info("Projection wake relay fan-out found no interests.", {
          type: "projection-wake-relay.fan_out.no_interests",
          ...event,
        });
    },
    fanOutSucceeded: (event) => {
      recordProjectionWakeRelayFanOut({
        sourceContextName: event.sourceContextName,
        status: "enqueued",
        priorityLane: event.priorityLane,
        routingMode: event.routingMode,
        intentCount: event.intentCount,
        enqueuedCount: event.enqueuedCount,
        notificationAgeMs: event.notificationAgeMs,
      });
      logger.info("Projection wake relay fan-out enqueued wake intents.", {
        type: "projection-wake-relay.fan_out.succeeded",
        ...event,
      });
    },
    fanOutFailed: (event) => {
      recordProjectionWakeRelayFanOut({
        sourceContextName: event.sourceContextName,
        status: "failed",
        reason: event.reason,
        routingMode: event.routingMode,
        intentCount: event.intentCount,
        enqueuedCount: event.enqueuedCount,
      });
      logger.error("Projection wake relay fan-out failed.", {
        type: "projection-wake-relay.fan_out.failed",
        ...event,
      });
    },
  };
}

function createProjectionWakeSchedulerLogObserver(
  options: Readonly<{
    onTerminal?: (event: ProjectionWakeIntentLifecycleEvent) => void;
  }> = {},
): ProjectionWakeSchedulerObserver {
  const recordIntentOutcome = (
    event: ProjectionWakeIntentLifecycleEvent,
    outcome: ProjectionWakeIntentOutcomeSignal["outcome"],
    extras: Readonly<{ processingDurationMs?: number | null; requeued?: boolean }> = {},
  ) =>
    recordProjectionWakeIntentOutcome({
      outcome,
      priorityLane: event.priorityLane,
      origin: event.origin,
      sourceContextName: event.sourceContextName,
      targetContextName: event.targetContextName,
      projectionName: event.projectionName,
      queueAgeMs: event.queueAgeMs,
      attemptCount: event.attemptCount,
      ...extras,
    });

  return {
    wakeIntentClaimed: (event) =>
      logger.info("Projection wake intent claimed.", {
        type: "projection-wake.intent.claimed",
        ...event,
      }),
    wakeIntentCompleted: (event) => {
      if (!event.requeued) {
        options.onTerminal?.(event);
      }
      recordIntentOutcome(event, event.outcome === "ran" ? "completed" : "already-satisfied", {
        processingDurationMs: event.processingDurationMs,
        requeued: event.requeued,
      });
      logger.info("Projection wake intent completed.", {
        type: "projection-wake.intent.completed",
        ...event,
      });
    },
    wakeIntentNotReady: (event) => {
      recordIntentOutcome(event, "not-ready");
      logger.warn("Projection wake intent retried before checkpoint readiness.", {
        type: "projection-wake.intent.not_ready",
        ...event,
      });
    },
    wakeIntentDeferred: (event) => {
      recordIntentOutcome(event, "deferred");
      logger.info("Projection wake intent deferred while the projection group lease was busy.", {
        type: "projection-wake.intent.deferred",
        ...event,
      });
    },
    wakeIntentUnknownTarget: (event) => {
      options.onTerminal?.(event);
      recordIntentOutcome(event, "unknown-target");
      logger.warn("Projection wake intent targeted an unknown projection group or checkpoint.", {
        type: "projection-wake.intent.unknown_target",
        ...event,
      });
    },
    wakeIntentRunFailed: (event) => {
      recordIntentOutcome(event, "run-failed");
      logger.error("Projection wake intent run failed.", {
        type: "projection-wake.intent.run_failed",
        ...event,
      });
    },
    wakeIntentAttemptsExhausted: (event) => {
      options.onTerminal?.(event);
      recordIntentOutcome(event, "attempts-exhausted");
      logger.error("Projection wake intent exhausted its scheduler attempts.", {
        type: "projection-wake.intent.attempts_exhausted",
        ...event,
      });
    },
    wakeIntentClaimLost: (event) => {
      recordIntentOutcome(event, "claim-lost");
      logger.warn("Projection wake intent claim was lost before completion.", {
        type: "projection-wake.intent.claim_lost",
        ...event,
      });
    },
    checkpointReadinessRecordFailed: (event) =>
      logger.warn("Projection checkpoint readiness record failed after a wake completion.", {
        type: "projection-wake.readiness.record_failed",
        ...event,
      }),
    workSignalCleanupCompleted: (event) =>
      logger.info("Work signal cleanup completed.", {
        type: "work-signals.cleanup.completed",
        ...event.result,
      }),
  };
}
