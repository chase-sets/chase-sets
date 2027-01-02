#!/usr/bin/env node
// What the TypeScript worker makes of its environment variables, as cases that the Rust reader of the same variables
// is held to: infrastructure/platform-runtime/native-worker-settings/tests/cases.json.
//
//   node --import tsx ./scripts/__tests__/native-worker-settings.mjs           report; exit 1 when something does not hold
//   node --import tsx ./scripts/__tests__/native-worker-settings.mjs --write   write the file
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isGoogleShoppingMarketplaceIndexingEnabled } from "../../bounded-contexts/discovery/features/google-shopping-operations/api/feed-row-projection.ts";
import { aliasSearchContributionEnabled } from "../../bounded-contexts/discovery/features/search/domain/alias-rollout.ts";
import { discoverySearchEmbeddingEnrichmentEnabled } from "../../bounded-contexts/discovery/features/search/domain/embedding-rollout.ts";
import { createSettlementPrepaidBalanceSwitch } from "../../bounded-contexts/settlement/features/wallets/api/prepaid-balance-switch.ts";
import {
  getPlatformWorkerContextsForRuntimeProfile,
  loadConfig,
} from "../../deployables/platform-worker/src/config.ts";
import { loadCatalogProviderSendWindowEnabled } from "../../infrastructure/platform-runtime/config-schema.ts";
import { createEventStoreWakeNotificationConfigForSourceContext } from "../../infrastructure/platform-runtime/source-context-wake-registry.ts";
import { repoRoot } from "../lib/repo.mjs";
import {
  buildPlatformHelmPreviewValues,
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmValues,
} from "../render-platform-helm-values.mjs";

const casesPath = path.join(repoRoot, "infrastructure/platform-runtime/native-worker-settings/tests/cases.json");

const lanes = "what the TypeScript lanes of a durable job claim at once, and how many of them run together";
const loops = "how many runner loops the Node process has";
const pools = "Node's own pools; the native host has its own limits";
const host = "how the Node process starts the native host, which is the worker itself without Node";
const messages = "sending text messages, which no native part does yet";
const queries = "embedding a search query, which only the API does";
const stored =
  "wakes that Node's relay stores for groups of the host's schedule, which a worker without Node never needs";
const received = "checking what Stripe sends, which only the API does";

/** What only the TypeScript worker reads, and why the native one needs none of it. */
const nodeOnly = {
  "DATABASE_URL_{CONTEXT}_WAITER": pools,
  DATABASE_POOL_CONNECTION_TIMEOUT_MS: pools,
  DATABASE_POOL_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS: pools,
  DATABASE_POOL_IDLE_TIMEOUT_MS: pools,
  DATABASE_POOL_MAX: pools,
  WORKER_MAX_CONCURRENT_RUNNERS: loops,
  WORKER_PROJECTION_MAX_CONCURRENT_RUNNERS: loops,
  WORKER_PROJECTION_PRIORITY_REFRESH_INTERVAL_MS: loops,
  WORKER_JOB_MAX_CONCURRENT_RUNNERS: loops,
  WORKER_DISPATCH_MAX_CONCURRENT_RUNNERS: loops,
  WORKER_SCHEDULED_MAX_CONCURRENT_RUNNERS: loops,
  ...Object.fromEntries(
    [
      "CATALOG_AUTHORING_BULK_JOB",
      "SOURCE_OBSERVATION_INTEGRATION_JOB",
      "INVENTORY_IMPORT_BATCH_JOB",
      "PRICING_RECOMMENDATION_JOB",
      "PRICING_BULK_REPRICE_JOB",
      "SETTLEMENT_PAYOUT_RECONCILIATION_JOB",
    ].flatMap((job) =>
      ["WORKFLOW_MAX_ACTIVE_CLAIMS", "MAX_ACTIVE_CLAIMS_PER_JOB"].map((name) => [`${job}_${name}`, lanes]),
    ),
  ),
  INVENTORY_IMPORT_BATCH_JOB_MAX_CONCURRENT_RUNNERS: lanes,
  WORKER_DISCOVERY_CATEGORY_HOST: host,
  WORKER_DISCOVERY_SEARCH_HOST: host,
  WORKER_DISCOVERY_PICKER_HOST: host,
  WORKER_NATIVE_IDLE_CHECK: host,
  WORKER_NATIVE_SCHEDULER: host,
  WORKER_NATIVE_JOB_SCHEDULE: host,
  WORKER_NATIVE_TELEMETRY: host,
  WORKER_NATIVE_WAKE: stored,
  WORKER_DISCOVERY_HOST_BINARY: host,
  CHASE_SETS_DEV_POSTGRES_CA: host,
  STRIPE_WEBHOOK_SECRET_PREVIOUS: received,
  STRIPE_CONNECT_WEBHOOK_SECRET_PREVIOUS: received,
  TWILIO_API_BASE_URL: messages,
  TWILIO_STATUS_CALLBACK_BASE_URL: messages,
  DISCOVERY_QUERY_EMBEDDING_CACHE_MAX_ENTRIES: queries,
  DISCOVERY_QUERY_EMBEDDING_CACHE_TTL_MS: queries,
  DISCOVERY_QUERY_EMBEDDING_TIMEOUT_MS: queries,
};

/** What a deployed worker is given and neither reader reads. Each part of the worker that needs one reads it itself. */
const elsewhere = [
  /^ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS$/,
  /^CATALOG_INTEGRATION_/,
  /^CHASE_SETS_(CHECKOUT_CLOSED|PUBLIC_INDEXING|PUBLIC_ORIGIN)$/,
  /^EBAY_ACCOUNT_DELETION_/,
  /^(FACEBOOK|GOOGLE)_SOCIAL_LOGIN_/,
  /^MALLOC_ARENA_MAX$/,
  /^OBSERVABILITY_ENABLED$/,
  /^OTEL_/,
  /^PLATFORM_WORK_SIGNAL_SCALER_DATABASE_URL$/,
  /^REALTIME_/,
  /^SCRYDEX_/,
];

const worker = (values) => values.components["platform-worker"];

/** The worker's variables in each deployed environment, as the charts name them. */
function deployedEntries() {
  const shared = worker(buildPlatformHelmValues());
  return Object.fromEntries(
    Object.entries({
      production: buildPlatformHelmProductionValues(),
      staging: buildPlatformHelmStagingValues(),
      preview: buildPlatformHelmPreviewValues(),
    }).map(([environment, values]) => {
      const entries = new Map((worker(values).env ?? shared.env).map((entry) => [entry.name, entry]));
      const overrides = { ...values.global?.envOverrides, ...worker(values).envOverrides };
      for (const [name, value] of Object.entries(overrides)) entries.set(name, { name, value });
      return [environment, [...entries.values()]];
    }),
  );
}

const contextTokens = getPlatformWorkerContextsForRuntimeProfile("public").map((name) =>
  name.replaceAll("-", "_").toUpperCase(),
);

/** A variable's name with {CONTEXT} for a context's. */
function general(name) {
  const [, before, token, after] = /^(.*DATABASE_URL_)(.+?)(_WAITER)?$/.exec(name) ?? [];
  return contextTokens.includes(token) ? `${before}{CONTEXT}${after ?? ""}` : name;
}

const byBytes = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

const store = (config) =>
  config.kind === "filesystem"
    ? { root: config.rootDir, publicBase: config.publicBaseUrl }
    : {
        bucket: config.bucket,
        region: config.region,
        publicBase: config.publicBaseUrl,
        endpoint: config.endpoint,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        hasPathStyle: config.forcePathStyle,
      };

const stripe = (config) =>
  config.kind === "stripe" ? { secretKey: config.secretKey, apiBase: config.apiBaseUrl } : null;

function email({ provider, ses, localCapture }) {
  if (provider === "noop") return null;
  if (provider === "local-capture") return { file: localCapture.filePath };
  const { fromEmail: from, configurationSetName: configurationSet, ...rest } = ses;
  return { ...rest, from, configurationSet };
}

/** What parts of the product read themselves, asked while the process has these variables and no others. */
function decisions(config) {
  const isAnnounced = (sourceContextName) =>
    createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName }).enabled;
  return {
    announced: getPlatformWorkerContextsForRuntimeProfile("public").filter(isAnnounced).sort(byBytes),
    searchesAliases: aliasSearchContributionEnabled(),
    isIndexed: isGoogleShoppingMarketplaceIndexingEnabled(),
    keepsAddedFunds: createSettlementPrepaidBalanceSwitch().acceptsFunding(),
    embeds: discoverySearchEmbeddingEnrichmentEnabled() && config.discoverySearchEmbeddings.apiKey !== null,
  };
}

/** The settings as the native reader names them, by group. */
function named(config, env, { embeds, ...decisions }) {
  const { control: directControl, ...direct } = config.discoveryCategoryHostUrls;
  const { enabled: areTaken, pushDispatchEnabled: arePushed, ...wakes } = config.projectionWakeScheduler;
  const { enabled: isOn, listenerDatabaseUrls, ...relay } = config.projectionWakeRelay;
  const operations = config.projectionOperations;
  const embeddings = config.discoverySearchEmbeddings;
  const merchant = config.googleMerchant;
  return {
    profile: config.runtimeProfile,
    deployment: config.deploymentEnvironment,
    port: config.port,
    // A worker without a name gives itself one.
    workerId: /^platform-worker-\d+-[0-9a-z]+$/.test(config.workerId) ? null : config.workerId,
    wakesIgnoredFor: [...config.projectionWakeDisabledProjections].sort(byBytes),
    groups: config.nativeProjectionGroups,
    jobs: config.nativeJobs,
    turns: config.nativeTurns,
    lostDisputeCancellationFrom: config.lostDisputeCancellationFrom,
    attentionRecipients: [...config.customerFeedbackAttentionTeamRecipientUserIds].sort(byBytes),
    recomputesDisplayIdentities: config.catalogDisplayIdentityRecomputeEnabled,
    quotesTaxesWithAProvider: config.taxProviderBackedQuotesRequired,
    asksCatalogProvidersInWindows: loadCatalogProviderSendWindowEnabled(env),
    rechecksChannelListings: config.channelListingRecheckEnabled,
    hasChannelKeyring: config.channelCredentialKeyring !== null,
    decisions,
    databases: {
      control: config.controlDatabaseUrl,
      shared: config.sharedDatabaseUrl,
      directControl,
      signals: config.workSignalDatabaseUrl,
    },
    "databases.contexts": config.contextDatabaseUrls,
    "databases.direct": direct,
    "databases.listeners": listenerDatabaseUrls,
    pace: { poll: config.pollIntervalMs, lease: config.leaseTtlMs, renewal: config.leaseRenewIntervalMs },
    operations: {
      runners: operations.runnerCount,
      limit: operations.operationTimeoutMs,
      rebuildLimit: operations.rebuildOperationTimeoutMs,
      attempts: operations.maxAttempts,
      backoff: operations.retryBackoffBaseMs,
      backoffAtMost: operations.retryBackoffMaxMs,
      leaseWait: operations.leaseAcquireTimeoutMs,
    },
    wakes: {
      areTaken,
      arePushed,
      atOnce: wakes.maxConcurrentRunners,
      poll: wakes.pollIntervalMs,
      hotRunners: wakes.hotLaneRunnerCount,
      standardRunners: wakes.standardLaneRunnerCount,
      bulkRunners: wakes.bulkLaneRunnerCount,
      claims: wakes.maxClaimsPerRun,
      claim: wakes.claimTtlMs,
      statement: wakes.statementTimeoutMs,
      backoff: wakes.retryBackoffBaseMs,
      backoffAtMost: wakes.retryBackoffMaxMs,
      attempts: wakes.maxAttempts,
      cleanup: config.workSignalCleanupIntervalMs,
    },
    relay: {
      isOn,
      batch: relay.catchUpBatchSize,
      standby: relay.standbyRetryMs,
      withoutSources: relay.noSourcesRetryMs,
      backoff: relay.failureBackoffMs,
      backoffAtMost: relay.failureBackoffMaxMs,
    },
    intervals: intervals(config),
    lanes: laneCounts(config),
    googleShopping: {
      maintenanceBatch: config.googleShoppingMaintenanceBatchSize,
      refreshDays: config.googleShoppingRefreshWindowDays,
      diagnosticsBatch: config.googleShoppingDiagnosticsBatchSize,
      previousIssues: config.googleShoppingDiagnosticsPreviousIssueChunkSize,
    },
    "stripe.payments": stripe(config.paymentProcessor),
    "stripe.payouts": stripe(config.moneyMovement),
    postage:
      config.postage.kind === "easypost"
        ? { apiKey: config.postage.apiKey, apiBase: config.postage.apiBaseUrl, mode: config.postage.mode }
        : null,
    email: email(config.notificationEmail),
    mobileMessaging: config.mobileMessaging.kind === "twilio",
    ebay: config.ebayOAuthConfiguration && {
      isProduction: config.ebayOAuthConfiguration.environment === "production",
      clientId: config.ebayOAuthConfiguration.clientId,
      clientSecret: config.ebayOAuthConfiguration.clientSecret,
      redirectName: config.ebayOAuthConfiguration.ruName,
    },
    catalogAssets: store(config.catalogAssetStorage),
    listingPhotos: store(config.supportEvidenceStorage),
    // The native reader hands these on as they are.
    evidence: {
      binding: env.SUPPORT_EVIDENCE_CLEANUP_BINDING_JSON || null,
      instance: env.CHASE_SETS_DEPLOYMENT_INSTANCE || null,
      implementation: env.CHASE_SETS_IMPLEMENTATION_SHA || null,
    },
    ebayListings: {
      labels: config.ebayListingLabelsEnabled,
      stock: config.ebayListingStockEnabled,
      photos: config.ebayListingPhotosEnabled,
      comparison: config.ebayListingComparisonEnabled,
    },
    voyage: {
      apiKey: embeddings.apiKey,
      model: embeddings.model,
      batch: embeddings.batchSize,
      timeout: embeddings.timeoutMs,
      attempts: embeddings.maxAttempts,
      backoff: embeddings.retryBackoffBaseMs,
      backoffAtMost: embeddings.retryBackoffMaxMs,
      rollout: embeddings.rolloutValue,
      rescue: embeddings.rescueValue,
      embeds,
    },
    googleMerchant: {
      isOn: merchant.syncEnabled,
      isDry: merchant.dryRun,
      ...(merchant.syncEnabled && {
        account: merchant.merchantAccountId,
        source: merchant.apiDataSourceId,
        country: merchant.targetCountry,
        language: merchant.contentLanguage,
        label: merchant.feedLabel,
        credentialName: merchant.credentialSecretName,
        approval: merchant.productionSyncApprovalReference,
      }),
    },
  };
}

const intervals = (config) => ({
  PAYMENT_RECONCILIATION_INTERVAL_MS: config.paymentReconciliationIntervalMs,
  PAYMENT_DEADLINE_SWEEP_INTERVAL_MS: config.paymentDeadlineSweepIntervalMs,
  CHANNELS_CONNECTOR_LIVENESS_SWEEP_INTERVAL_MS: config.channelsConnectorLivenessSweepIntervalMs,
  SUPPORT_REQUEST_DEADLINE_SWEEP_INTERVAL_MS: config.supportRequestDeadlineSweepIntervalMs,
  SUPPORT_EVIDENCE_CLEANUP_INTERVAL_MS: config.supportEvidenceCleanupIntervalMs,
  CUSTOMER_FEEDBACK_ATTENTION_DIGEST_INTERVAL_MS: config.customerFeedbackAttentionDigestIntervalMs,
  REVIEW_WINDOW_SWEEP_INTERVAL_MS: config.reviewWindowSweepIntervalMs,
  REVIEW_OPPORTUNITY_REMINDER_SWEEP_INTERVAL_MS: config.reviewOpportunityReminderSweepIntervalMs,
  SELLER_AVAILABILITY_RESTORE_SWEEP_INTERVAL_MS: config.sellerAvailabilityRestoreSweepIntervalMs,
  SELLER_AWAY_WINDOW_START_SWEEP_INTERVAL_MS: config.sellerAwayWindowStartSweepIntervalMs,
  SELLER_FUNDS_RELEASE_INTERVAL_MS: config.sellerFundsReleaseIntervalMs,
  SPEND_HOLD_SWEEP_INTERVAL_MS: config.spendHoldSweepIntervalMs,
  PAYOUT_RECONCILIATION_INTERVAL_MS: config.payoutReconciliationIntervalMs,
  LIABILITY_RECONCILIATION_INTERVAL_MS: config.liabilityReconciliationIntervalMs,
  MARKET_ROLLUPS_CLOSER_INTERVAL_MS: config.marketRollupsCloserIntervalMs,
  SETTLEMENT_ACCOUNT_LINKAGE_CLOSER_INTERVAL_MS: config.settlementAccountLinkageCloserIntervalMs,
  GMV_RECONCILIATION_INTERVAL_MS: config.gmvReconciliationIntervalMs,
  CATALOG_PROVIDER_SCOPE_REFRESH_INTERVAL_MS: config.catalogProviderScopeRefreshIntervalMs,
  GOOGLE_SHOPPING_MAINTENANCE_INTERVAL_MS: config.googleShoppingMaintenanceIntervalMs,
  GOOGLE_SHOPPING_DIAGNOSTICS_INTERVAL_MS: config.googleShoppingDiagnosticsIntervalMs,
  DISCOVERY_SEARCH_EMBEDDING_INTERVAL_MS: config.discoverySearchEmbeddings.intervalMs,
});

const laneCounts = (config) => ({
  CHANNELS_OUTBOUND_OPERATION_LANE_COUNT: config.channelsOutboundOperationLaneCount,
  SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT: config.sourceObservationBulkJobLaneCount,
  SOURCE_OBSERVATION_BULK_JOB_WORKFLOW_MAX_ACTIVE_CLAIMS: config.sourceObservationBulkJobWorkflowMaxActiveClaims,
  SOURCE_OBSERVATION_BULK_JOB_MAX_ACTIVE_CLAIMS_PER_JOB: config.sourceObservationBulkJobMaxActiveClaimsPerJob,
  CATALOG_AUTHORING_BULK_JOB_LANE_COUNT: config.catalogAuthoringBulkJobLaneCount,
  SOURCE_OBSERVATION_INTEGRATION_JOB_LANE_COUNT: config.sourceObservationIntegrationJobLaneCount,
  INVENTORY_IMPORT_BATCH_JOB_LANE_COUNT: config.inventoryImportBatchJobLaneCount,
  PRICING_RECOMMENDATION_JOB_LANE_COUNT: config.pricingRecommendationJobLaneCount,
  PRICING_REPRICING_EVALUATION_JOB_LANE_COUNT: config.pricingRepricingEvaluationJobLaneCount,
  PRICING_REPRICING_DRY_RUN_JOB_LANE_COUNT: config.pricingRepricingDryRunJobLaneCount,
  PRICING_BULK_REPRICE_JOB_LANE_COUNT: config.pricingBulkRepriceJobLaneCount,
  SETTLEMENT_PAYOUT_RECONCILIATION_JOB_LANE_COUNT: config.settlementPayoutReconciliationJobLaneCount,
});

const dev = { DATABASE_URL: "postgres://localhost/all" };
const bucket = (prefix) => ({
  [`${prefix}_S3_BUCKET`]: "files",
  [`${prefix}_S3_REGION`]: "nyc3",
  [`${prefix}_PUBLIC_BASE_URL`]: "https://files.example",
});
const live = {
  ...dev,
  ...bucket("CATALOG_ASSET"),
  DEPLOYMENT_ENVIRONMENT: "production",
  STRIPE_SECRET_KEY: "sk_live_a",
  STRIPE_PUBLISHABLE_KEY: "pk_live_a",
  STRIPE_WEBHOOK_SECRET: "a",
  STRIPE_CONNECT_WEBHOOK_SECRET: "b",
  EASYPOST_API_KEY: "c",
};
const stripeTest = { ...dev, STRIPE_SECRET_KEY: "sk_test_a", STRIPE_PUBLISHABLE_KEY: "pk_test_a" };
const ses = {
  NOTIFICATION_EMAIL_PROVIDER: "amazon-ses",
  SES_AWS_REGION: "us-east-1",
  SES_AWS_ACCESS_KEY_ID: "a",
  SES_AWS_SECRET_ACCESS_KEY: "b",
  SES_FROM_EMAIL: "hello@example.com",
  SES_CONFIGURATION_SET_NAME: "c",
  SES_SOURCE_ARN: "d",
};
const merchant = {
  GOOGLE_MERCHANT_SYNC_ENABLED: "true",
  GOOGLE_MERCHANT_ACCOUNT_ID: "1",
  GOOGLE_MERCHANT_API_DATA_SOURCE_ID: "2",
  GOOGLE_MERCHANT_CREDENTIAL_SECRET_NAME: "GOOGLE_KEY",
};
const ebay = { EBAY_APPLICATION_CLIENT_ID: "a", EBAY_APPLICATION_CLIENT_SECRET: "SBX-b", EBAY_OAUTH_RUNAME: "c" };
const texts = {
  MOBILE_MESSAGING_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: "a",
  TWILIO_AUTH_TOKEN: "b",
  TWILIO_MESSAGING_SERVICE_SID: "c",
};
const scheduled = { WORKER_NATIVE_IDLE_CHECK: "native", WORKER_NATIVE_SCHEDULER: "native" };
const urls = (prefix, token = contextTokens) =>
  Object.fromEntries(token.map((name) => [`${prefix}_${name}`, `postgres://${prefix.toLowerCase()}/${name}`]));
const without = (env, ...names) => Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));

const listed = {
  WORKER_NATIVE_PROJECTION_GROUPS: "policy-pricing",
  WORKER_NATIVE_JOBS: "catalog.product-measure-sweep",
};

const written = {
  "a worker with one database": dev,
  "a name and a port": { ...dev, WORKER_ID: " worker-1 ", PORT: "8080" },
  "no database": {},
  "only a control database": { PLATFORM_CONTROL_DATABASE_URL: "postgres://control/all" },
  "each context's own database": {
    PLATFORM_CONTROL_DATABASE_URL: "postgres://control/all",
    PLATFORM_WORK_SIGNAL_DATABASE_URL: "postgres://signals/all",
    BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL: "postgres://control/direct",
    ...urls("DATABASE_URL"),
    ...urls("BOOTSTRAP_DATABASE_URL"),
    ...urls("WORKER_LISTENER_DATABASE_URL"),
  },
  "a landing worker": {
    PLATFORM_CONTROL_DATABASE_URL: "postgres://control/all",
    CHASE_SETS_RUNTIME_PROFILE: "landing",
    ...urls("DATABASE_URL"),
    ...urls("WORKER_LISTENER_DATABASE_URL"),
  },
  "a landing worker in production": {
    ...dev,
    ...bucket("CATALOG_ASSET"),
    DEPLOYMENT_ENVIRONMENT: "production",
    CHASE_SETS_RUNTIME_PROFILE: "landing",
  },
  "a proof worker": { ...dev, CHASE_SETS_RUNTIME_PROFILE: "proof" },
  "another profile": { ...dev, CHASE_SETS_RUNTIME_PROFILE: "Public" },
  "another environment": { ...dev, DEPLOYMENT_ENVIRONMENT: "prod" },
  "an environment in capitals": { ...dev, DEPLOYMENT_ENVIRONMENT: " Preview " },
  "remote development": { ...dev, DEPLOYMENT_ENVIRONMENT: "remote-dev" },
  "local development": { ...dev, DEPLOYMENT_ENVIRONMENT: "local" },
  "Node's test environment": { ...dev, NODE_ENV: "test" },
  "Node's production environment": { ...without(live, "DEPLOYMENT_ENVIRONMENT"), NODE_ENV: "production" },
  "send windows on staging": {
    ...dev,
    DEPLOYMENT_ENVIRONMENT: "staging",
    STRIPE_CONNECT_WEBHOOK_SECRET: "b",
    CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "true",
  },
  "send windows elsewhere": { ...dev, CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "true" },
  "send windows in other words": { ...dev, CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "yes" },
  "wakes that are ignored": { ...dev, WORKER_WAKE_DISABLED_PROJECTIONS: " ordering:b, catalog:a:c,,ordering:b" },
  "an ignored wake without its context": { ...dev, WORKER_WAKE_DISABLED_PROJECTIONS: "ordering:b,:a" },
  "an ignored wake without its name": { ...dev, WORKER_WAKE_DISABLED_PROJECTIONS: "ordering:" },
  "people to tell": { ...dev, CUSTOMER_FEEDBACK_ATTENTION_TEAM_RECIPIENT_USER_IDS: "usr_b, usr_a,usr_b" },
  "somebody else to tell": { ...dev, CUSTOMER_FEEDBACK_ATTENTION_TEAM_RECIPIENT_USER_IDS: "usr_b,acc_a" },
  "groups and jobs": { ...dev, ...listed },
  "a group twice": { ...dev, WORKER_NATIVE_PROJECTION_GROUPS: "policy-pricing, policy-pricing" },
  "a job twice": { ...dev, WORKER_NATIVE_JOBS: "catalog.product-measure-sweep,catalog.product-measure-sweep" },
  "two turns": { ...dev, ...scheduled, WORKER_NATIVE_TURNS: "small" },
  "two long turns": { ...dev, ...scheduled, WORKER_NATIVE_TURNS: "any" },
  "other turns": { ...dev, ...scheduled, WORKER_NATIVE_TURNS: "Small" },
  "disputes from a time on": { ...dev, LOST_DISPUTE_CANCELLATION_FROM: " 2028-02-29T23:59:59.999Z " },
  "disputes from a day": { ...dev, LOST_DISPUTE_CANCELLATION_FROM: "2027-01-15" },
  "disputes from a day that is none": { ...dev, LOST_DISPUTE_CANCELLATION_FROM: "2027-02-29T00:00:00.000Z" },
  "disputes from an hour that is none": { ...dev, LOST_DISPUTE_CANCELLATION_FROM: "2027-01-15T24:00:00.000Z" },
  "a keyring": { ...dev, CHANNELS_CREDENTIAL_KEYRING_JSON: "{keyring}" },
  "an empty keyring": { ...dev, CHANNELS_CREDENTIAL_KEYRING_JSON: "" },
  "a binding for evidence": {
    ...dev,
    SUPPORT_EVIDENCE_CLEANUP_BINDING_JSON: "{}",
    CHASE_SETS_DEPLOYMENT_INSTANCE: "a",
    CHASE_SETS_IMPLEMENTATION_SHA: "b",
  },
  "a wake cleanup each half second": { ...dev, WORK_SIGNAL_CLEANUP_INTERVAL_MS: "500" },
  Voyage: {
    ...dev,
    VOYAGE_API_KEY: "a",
    VOYAGE_EMBEDDING_MODEL: "voyage-5",
    DISCOVERY_SEARCH_EMBEDDINGS: "b",
    DISCOVERY_SEARCH_RESCUE: "c",
  },
  "Voyage, switched off": { ...dev, VOYAGE_API_KEY: "a", DISCOVERY_SEARCH_EMBEDDINGS: " Kill " },
  "Voyage without a key": { ...dev, DISCOVERY_SEARCH_EMBEDDINGS: "on" },
  ...Object.fromEntries(
    ["disabled", "OFF", " false ", "0", "kill", "no", "on", " "].map((text) => [
      `searching by other names: "${text}"`,
      { ...dev, DISCOVERY_ALIAS_SEARCH: text },
    ]),
  ),
  ...Object.fromEntries(
    ["0", "FALSE", " no ", "off", "disabled", " "].map((text) => [
      `listed by search engines: "${text}"`,
      { ...dev, CHASE_SETS_MARKETPLACE_INDEXING: text },
    ]),
  ),
  ...Object.fromEntries(
    ["TRUE", " true", "1", "yes"].map((text) => [
      `added funds are kept: "${text}"`,
      { ...dev, SETTLEMENT_PREPAID_BALANCE_ENABLED: text },
    ]),
  ),
  ...Object.fromEntries(
    ["*", " * ", "catalog, ordering,,catalog", "*,catalog", "auth,search", ",", " "].map((text) => [
      `contexts that announce: "${text}"`,
      { ...dev, PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS: text },
    ]),
  ),
  ...Object.fromEntries(
    [" ON ", "0", "enabled", " "].map((text) => [
      `announcing at all: "${text}"`,
      { ...dev, PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED: text },
    ]),
  ),
};

Object.assign(written, {
  "Stripe for tests": { ...stripeTest, STRIPE_WEBHOOK_SECRET: "a", STRIPE_API_BASE_URL: "http://localhost:1" },
  "Stripe with a secret for each": { ...stripeTest, STRIPE_WEBHOOK_SECRET: "a", STRIPE_CONNECT_WEBHOOK_SECRET: "b" },
  "Stripe for payouts only": { ...stripeTest, STRIPE_CONNECT_WEBHOOK_SECRET: "b" },
  "Stripe without a public key": {
    ...without(stripeTest, "STRIPE_PUBLISHABLE_KEY"),
    STRIPE_WEBHOOK_SECRET: "a",
  },
  "Stripe with a restricted key": { ...stripeTest, STRIPE_SECRET_KEY: "rk_test_a", STRIPE_WEBHOOK_SECRET: "a" },
  "Stripe's other accounts API": { ...dev, STRIPE_CONNECT_ACCOUNTS_API: "v2" },
  "an accounts API Stripe has not": { ...dev, STRIPE_CONNECT_ACCOUNTS_API: "v3" },
  "Stripe on staging without its own secret": {
    ...stripeTest,
    DEPLOYMENT_ENVIRONMENT: "staging",
    STRIPE_WEBHOOK_SECRET: "a",
  },
  "a secret key that is none": { ...stripeTest, STRIPE_SECRET_KEY: "pk_test_a" },
  "a public key that is none": { ...stripeTest, STRIPE_PUBLISHABLE_KEY: "rk_test_a" },
  "a live public key beside a test key": { ...stripeTest, STRIPE_PUBLISHABLE_KEY: "pk_live_a" },
  "live keys in development": { ...stripeTest, STRIPE_SECRET_KEY: "sk_live_a", STRIPE_PUBLISHABLE_KEY: "pk_live_a" },
  "a live public key in development": { ...dev, STRIPE_PUBLISHABLE_KEY: "pk_live_a" },
  "test keys in production": { ...live, STRIPE_SECRET_KEY: "sk_test_a", STRIPE_PUBLISHABLE_KEY: "pk_test_a" },
  "a restricted key in production": { ...live, STRIPE_SECRET_KEY: "rk_live_a" },
  "no Stripe in production": without(live, "STRIPE_CONNECT_WEBHOOK_SECRET"),
  production: live,
  "no labels in production": without(live, "EASYPOST_API_KEY"),
  labels: { ...dev, EASYPOST_API_KEY: "a", EASYPOST_MODE: "production", EASYPOST_API_BASE_URL: "http://localhost:2" },
  "labels in another mode": { ...dev, EASYPOST_API_KEY: "a", EASYPOST_MODE: "live" },
  email: { ...dev, ...ses },
  "email without a sender": { ...dev, ...without(ses, "SES_FROM_EMAIL") },
  "email that is kept": { ...dev, NOTIFICATION_EMAIL_PROVIDER: "local-capture" },
  "email that is kept elsewhere": {
    ...dev,
    NOTIFICATION_EMAIL_PROVIDER: "local-capture",
    LOCAL_EMAIL_CAPTURE_FILE: "mail.jsonl",
  },
  "email that is kept in production": { ...live, NOTIFICATION_EMAIL_PROVIDER: "local-capture" },
  "email by somebody else": { ...dev, NOTIFICATION_EMAIL_PROVIDER: "smtp" },
  "text messages": { ...dev, ...texts },
  "text messages without a token": { ...dev, ...without(texts, "TWILIO_AUTH_TOKEN") },
  "text messages by somebody else": { ...dev, MOBILE_MESSAGING_PROVIDER: "smtp" },
  folders: {
    ...dev,
    CATALOG_ASSET_LOCAL_ROOT: "a",
    PLATFORM_API_URL: "http://localhost:3/",
    MARKETPLACE_LISTING_PHOTO_LOCAL_ROOT: "b",
    MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: "http://localhost:4",
  },
  "folders in production": { ...live, CATALOG_ASSET_STORAGE_KIND: "filesystem" },
  "a folder for photos in production": { ...live, MARKETPLACE_LISTING_PHOTO_STORAGE_KIND: "filesystem" },
  "a bucket for photos in production": {
    ...live,
    ...bucket("MARKETPLACE_LISTING_PHOTO"),
    MARKETPLACE_LISTING_PHOTO_STORAGE_KIND: "s3",
    MARKETPLACE_LISTING_PHOTO_S3_BUCKET: "photos",
  },
  ...Object.fromEntries(
    ["CATALOG_ASSET", "MARKETPLACE_LISTING_PHOTO"].flatMap((prefix) => {
      const kind = { ...dev, [`${prefix}_STORAGE_KIND`]: "s3" };
      return [
        [
          `a bucket: ${prefix}`,
          {
            ...kind,
            ...bucket(prefix),
            [`${prefix}_S3_ENDPOINT`]: "https://nyc3.example",
            [`${prefix}_S3_ACCESS_KEY_ID`]: "a",
            [`${prefix}_S3_SECRET_ACCESS_KEY`]: "b",
            [`${prefix}_S3_FORCE_PATH_STYLE`]: "on",
          },
        ],
        [`a bucket without a place: ${prefix}`, kind],
        [`half a key: ${prefix}`, { ...kind, ...bucket(prefix), [`${prefix}_S3_ACCESS_KEY_ID`]: "a" }],
        [
          `a path style that is none: ${prefix}`,
          { ...kind, ...bucket(prefix), [`${prefix}_S3_FORCE_PATH_STYLE`]: "x" },
        ],
        [`another store: ${prefix}`, { ...dev, [`${prefix}_STORAGE_KIND`]: "S3" }],
      ];
    }),
  ),
  "eBay's sandbox": { ...dev, ...ebay },
  "eBay's sandbox with production's secret": { ...dev, ...ebay, EBAY_APPLICATION_CLIENT_SECRET: "PRD-b" },
  "eBay with a line break": { ...dev, ...ebay, EBAY_OAUTH_RUNAME: "a\nb" },
  "eBay with a long name": { ...dev, ...ebay, EBAY_OAUTH_RUNAME: "a".repeat(2049) },
  "eBay with a blank name": { ...dev, ...ebay, EBAY_OAUTH_RUNAME: "  " },
  "eBay in production, switched off": { ...live, ...ebay },
  "eBay in production": {
    ...live,
    ...ebay,
    EBAY_APPLICATION_CLIENT_SECRET: "PRD-b",
    EBAY_PRODUCTION_CONNECTION_ENABLED: "true",
  },
  "eBay in production with the sandbox's secret": { ...live, ...ebay, EBAY_PRODUCTION_CONNECTION_ENABLED: "true" },
  "Google Merchant, dry": { ...dev, ...merchant },
  "Google Merchant": {
    ...dev,
    ...merchant,
    GOOGLE_MERCHANT_DRY_RUN: "false",
    GOOGLE_MERCHANT_TARGET_COUNTRY: "CA",
    GOOGLE_MERCHANT_CONTENT_LANGUAGE: "fr-CA",
    GOOGLE_MERCHANT_FEED_LABEL: "a",
    GOOGLE_MERCHANT_PRODUCTION_SYNC_APPROVAL_REFERENCE: "record-17",
  },
  "Google Merchant in a country alone": { ...dev, ...merchant, GOOGLE_MERCHANT_TARGET_COUNTRY: "CA" },
  "Google Merchant without an account": {
    ...dev,
    ...without(merchant, "GOOGLE_MERCHANT_ACCOUNT_ID", "GOOGLE_MERCHANT_CREDENTIAL_SECRET_NAME"),
  },
  "Google Merchant in no country": { ...dev, ...merchant, GOOGLE_MERCHANT_TARGET_COUNTRY: "usa" },
  "Google Merchant in no language": { ...dev, ...merchant, GOOGLE_MERCHANT_CONTENT_LANGUAGE: "en-us" },
  "Google Merchant without an approval": { ...dev, ...merchant, GOOGLE_MERCHANT_DRY_RUN: "false" },
  "Google Merchant with a placeholder": {
    ...dev,
    ...merchant,
    GOOGLE_MERCHANT_PRODUCTION_SYNC_APPROVAL_REFERENCE: "PlaceHolder",
  },
  "Google Merchant with a short approval": {
    ...dev,
    ...merchant,
    GOOGLE_MERCHANT_PRODUCTION_SYNC_APPROVAL_REFERENCE: "abc12",
  },
});

/** Values for what a chart takes from a secret or leaves to the deployment. They only have to look right. */
function madeUp(environment, name) {
  const mode = environment === "production" ? "live" : "test";
  if (name === "CHANNELS_CREDENTIAL_KEYRING_JSON") return "{keyring}";
  if (name === "STRIPE_SECRET_KEY") return `sk_${mode}_a`;
  if (name === "STRIPE_PUBLISHABLE_KEY") return `pk_${mode}_a`;
  if (/DATABASE_URL/.test(name)) return `postgres://${environment}/${name}`;
  return `${environment} ${name}`;
}

const leftToTheDeployment = /^CATALOG_ASSET_(PUBLIC_BASE_URL|S3_BUCKET)$/;

const deployed = () =>
  Object.fromEntries(
    Object.entries(deployedEntries()).map(([environment, entries]) => [
      `deployed: ${environment}`,
      Object.fromEntries(
        entries
          .filter(({ name }) => !elsewhere.some((pattern) => pattern.test(name)))
          .map(({ name, value }) => {
            if (name === "DEPLOYMENT_ENVIRONMENT") return [name, environment];
            const isGiven = value !== undefined && !(value === "" && leftToTheDeployment.test(name));
            // The lists are long, and what is in them is for the registry to know.
            return [name, listed[name] ?? (isGiven ? String(value) : madeUp(environment, name))];
          }),
      ),
    ]),
  );

/**
 * The same as they were recorded. A value that a deployment changes since then is one the cases need not follow, and
 * the change's author need not write them anew; a variable that it adds still has to be known here.
 */
const recorded = ({ cases }) =>
  Object.fromEntries(cases.filter(({ name }) => name.startsWith("deployed: ")).map(({ name, env }) => [name, env]));

const NUMBER = /_(MS|COUNT|SIZE|ATTEMPTS|DAYS|RUNNERS|PER_RUN)$/;
const FLAG = /_(ENABLED|REQUIRED|DRY_RUN)$/;

/** Each number in each way of writing it, and each switch the other way round. */
function generated(names) {
  const numbers = names.filter((name) => NUMBER.test(name));
  const flags = names.filter((name) => FLAG.test(name) && name !== "CATALOG_PROVIDER_SEND_WINDOW_ENABLED");
  const all = (value) => ({ ...dev, ...Object.fromEntries(numbers.map((name, i) => [name, value(i)])) });
  const defaults = flat(run(dev));
  return {
    "numbers of their own": all((i) => String(2_001 + i)),
    ...Object.fromEntries(
      ["", "  ", "0", "-1", "2.5", " 0x20 ", "3e3", "1_000", "Infinity", "x"].map((text) => [
        `numbers as "${text}"`,
        all(() => text),
      ]),
    ),
    ...Object.fromEntries(
      flags.flatMap((name) => {
        const env = name === "GOOGLE_MERCHANT_SYNC_ENABLED" ? { ...dev, ...merchant } : dev;
        const other = isDeepStrictEqual(flat(run({ ...env, [name]: "yes" })), defaults);
        return [
          [`${name} the other way`, { ...env, [name]: other ? "Off" : "yes" }],
          [`${name} with no answer`, { ...env, [name]: "maybe" }],
        ];
      }),
    ),
  };
}

const keyring = () =>
  JSON.stringify({ activeKeyId: "a", keys: [{ keyId: "a", keyBase64: randomBytes(32).toString("base64") }] });

/** Loads the configuration from these variables alone, and says which ones were asked for. */
function run(env) {
  const given = { ...env };
  if (given.CHANNELS_CREDENTIAL_KEYRING_JSON === "{keyring}") given.CHANNELS_CREDENTIAL_KEYRING_JSON = keyring();
  const asked = new Set();
  const own = process.env;
  process.env = new Proxy(given, {
    get(target, name) {
      if (typeof name === "string") asked.add(general(name));
      return target[name];
    },
  });
  try {
    const config = loadConfig();
    return { config, decisions: decisions(config), env, asked };
  } catch (error) {
    // The native worker repeats no value, which may be a key that stands in the wrong variable.
    return { refusal: error.message.replace(/, got '.*'\.$/, "."), env, asked };
  } finally {
    process.env = own;
  }
}

/** Every setting under one name, without those that say nothing. */
function flat({ config, decisions, env }) {
  if (!config) return {};
  return Object.fromEntries(
    Object.entries(named(config, env, decisions)).flatMap(([group, value]) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.entries(value).flatMap(([name, value]) => (value == null ? [] : [[`${group}.${name}`, value]]))
        : value == null
          ? []
          : [[group, value]],
    ),
  );
}

/** What cases.json has to hold, with these environments as the deployed ones. */
function buildCases(environments) {
  const asked = new Set();
  const defaults = flat(run(dev));
  const tell = ([name, env]) => {
    const answer = run(env);
    for (const variable of answer.asked) asked.add(variable);
    if (answer.refusal !== undefined) return { name, env, refusal: answer.refusal };
    const told = flat(answer);
    const keys = [...new Set([...Object.keys(defaults), ...Object.keys(told)])].sort(byBytes);
    const changed = keys.filter((key) => !isDeepStrictEqual(told[key], defaults[key]));
    return { name, env, changes: Object.fromEntries(changed.map((key) => [key, told[key] ?? null])) };
  };
  const cases = [...Object.entries(written), ...Object.entries(environments)].map(tell);
  const read = () => [...asked].filter((name) => !(name in nodeOnly)).sort(byBytes);
  cases.push(...Object.entries(generated(read())).map(tell));
  return {
    file: {
      contexts: Object.fromEntries(
        ["landing", "proof", "public"].map((name) => [name, getPlatformWorkerContextsForRuntimeProfile(name)]),
      ),
      read: read(),
      defaults,
      cases,
    },
    asked,
  };
}

/** What no longer holds, in a sentence each. */
function problems({ asked }) {
  const names = new Set(Object.values(deployedEntries()).flatMap((entries) => entries.map(({ name }) => name)));
  const isElsewhere = (name) => elsewhere.some((pattern) => pattern.test(name));
  const all = (names, why) => names.map((name) => `${name} ${why}`);
  return [
    ...all(
      Object.keys(nodeOnly).filter((name) => !asked.has(name)),
      "is listed as one that only Node reads, and Node does not read it.",
    ),
    ...all(
      [...names].filter((name) => !asked.has(general(name)) && !isElsewhere(name)),
      "is given to a deployed worker, and nobody here knows it.",
    ),
    ...all(
      [...names].filter((name) => asked.has(general(name)) && isElsewhere(name)),
      "is listed as one that is read elsewhere, and the configuration reads it.",
    ),
    ...all(
      elsewhere.filter((pattern) => ![...names].some((name) => pattern.test(name))),
      "matches no variable of a deployed worker any more.",
    ),
    ...Object.entries(deployed())
      .map(([name, env]) => ({ name, refusal: run(env).refusal }))
      .filter(({ refusal }) => refusal !== undefined)
      .map(({ name, refusal }) => `${name}: ${refusal}`),
  ];
}

const isWriting = process.argv.includes("--write");
const held = isWriting ? undefined : JSON.parse(readFileSync(casesPath, "utf8"));
const built = buildCases(held ? recorded(held) : deployed());
const text = `${JSON.stringify(built.file, null, 2)}\n`;
const found = problems(built);
if (isWriting) {
  writeFileSync(casesPath, text);
  console.log(`${built.file.cases.length} cases, ${built.file.read.length} variables`);
} else if (!isDeepStrictEqual(held, JSON.parse(text))) {
  found.push("cases.json is out of date. Write it with --write, then run the tests of its crate.");
}
for (const problem of found) console.error(problem);
if (found.length > 0) process.exitCode = 1;
