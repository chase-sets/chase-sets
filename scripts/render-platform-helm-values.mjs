import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { normalizeRelative, repoRoot } from "./lib/repo.mjs";

export const chartValuesRelativePath = "infrastructure/helm/platform/values.yaml";
export const chartStagingValuesRelativePath = "infrastructure/helm/platform/values.staging.yaml";
export const chartProductionValuesRelativePath = "infrastructure/helm/platform/values.production.yaml";
export const chartPreviewValuesRelativePath = "infrastructure/helm/platform/values.preview.yaml";
export const runtimeValuesRelativePath = "infrastructure/helm/platform/runtime-values.json";
const generatedBy = "node ./scripts/render-platform-helm-values.mjs";
const platformHelmChartName = "chase-sets-platform";
const platformHelmReleaseName = "chase-sets-platform";
// The worker is stopped while this runs, so it starts Node directly: `pnpm run` first checks the whole workspace.
const platformBootstrapCommand = "node --enable-source-maps deployables/platform-api/dist/bootstrap.js";
const bootstrapDatabaseSecretKeyPrefix = "BOOTSTRAP_";
const bootstrapQuiesceTimeoutSeconds = 45;
const bootstrapCommandTimeoutSeconds = 780;
const bootstrapHookActiveDeadlineSeconds = 890;
const stagingEnvironmentZone = "staging.chasesets.com";
const productionEnvironmentZone = "chasesets.com";
const doksIngressClassName = "nginx";
const doksIngressClusterIssuer = "letsencrypt-production";
const doksIngressTlsSecretName = "chase-sets-platform-doks-tls";
const previewEnvironmentZone = "preview.chasesets.com";
const previewPostgresPort = 5432;
const previewPostgresSecretName = "chase-sets-preview-postgres";
// D5-R max(N, H, L), https://github.com/chase-sets/chase-sets/issues/9963 (sizing table).
const previewMeasuredMemoryBytes = {
  "platform-api": 1248432128,
  "platform-worker": 840187904,
  "platform-bootstrap": 793718784,
  previewPostgres: 407904256,
};

function previewResources(name) {
  const memoryMi = Math.max(512, Math.ceil((1.15 * previewMeasuredMemoryBytes[name]) / (1024 * 1024 * 64)) * 64);
  const memory = `${memoryMi}Mi`;
  return { requests: { cpu: name === "platform-bootstrap" ? "250m" : "100m", memory }, limits: { memory } };
}

// Every preview namespace references this SAME shared *.preview.chasesets.com
// wildcard certificate secret (copied in before the Helm deploy runs) instead
// of requesting a per-PR certificate, so the name is a stable constant rather
// than derived from the preview identifier.
export const previewWildcardTlsSecretName = "preview-wildcard-tls";
export const previewWildcardTlsSecretNamespace = "cert-manager";
export const managedPostgresCaVolumeName = "managed-postgres-ca";
export const managedPostgresCaSecretKey = "managed-postgres-ca.crt";
export const managedPostgresCaItemPath = "ca.crt";
export const managedPostgresCaMountPath = "/var/run/secrets/chase-sets/managed-postgres";
export const managedPostgresCaDigestAnnotation = "chase-sets.com/managed-postgres-ca-sha256";
// The staging worker ScaledObject's own connection value. KEDA's pgx client opens it from the
// KEDA operator, so it names the CA path mounted there and omits the Node-only uselibpqcompat
// parameter; the application keeps reading PLATFORM_WORK_SIGNAL_DATABASE_URL.
export const platformWorkSignalScalerDatabaseUrlKey = "PLATFORM_WORK_SIGNAL_SCALER_DATABASE_URL";

// Exported so scripts/platform-compose-ingress.mjs (the CI compose
// boot+smoke job's ingress stand-in) routes requests by the exact same path
// prefixes the real Kubernetes ingress uses, instead of maintaining a
// second, driftable copy of this list.
export const platformApiIngressPrefixes = [
  "/.well-known",
  "/ucp",
  "/mcp",
  "/channel-connector",
  "/api/payments/provider/webhooks",
  "/api/settlement/provider/money-movement/webhooks",
  "/api/notifications/provider/email/webhooks",
  "/api/fulfillment/provider/postage/webhooks",
  "/api",
];

const componentOrder = ["platform-api", "platform-worker", "platform-bootstrap"];

const deploymentKindByTerraformKind = {
  service: "service",
  worker: "worker",
  job: "job",
};

const secretEnvFallbacks = new Set([
  "PLATFORM_CONTROL_DATABASE_URL",
  "PLATFORM_PREVIEW_POSTGRES_ADMIN_URL",
  "PLATFORM_WORK_SIGNAL_DATABASE_URL",
  "PLATFORM_INTERNAL_AUTH_SECRET",
  "PLATFORM_ADMIN_EMAIL",
  "PLATFORM_ADMIN_PASSWORD",
  "STRIPE_SECRET_KEY",
  "STRIPE_PUBLISHABLE_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_CONNECT_WEBHOOK_SECRET",
  "EASYPOST_API_KEY",
  "VOYAGE_API_KEY",
  "EASYPOST_WEBHOOK_SECRET",
  "GOOGLE_SOCIAL_LOGIN_CLIENT_ID",
  "GOOGLE_SOCIAL_LOGIN_CLIENT_SECRET",
  "FACEBOOK_SOCIAL_LOGIN_CLIENT_ID",
  "FACEBOOK_SOCIAL_LOGIN_CLIENT_SECRET",
  "CATALOG_ASSET_S3_ACCESS_KEY_ID",
  "CATALOG_ASSET_S3_SECRET_ACCESS_KEY",
  "SES_AWS_ACCESS_KEY_ID",
  "SES_AWS_SECRET_ACCESS_KEY",
  "SES_SOURCE_ARN",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "SCRYDEX_API_KEY",
  "SCRYDEX_TEAM_ID",
  "CHASE_SETS_DISCORD_INVITE_URL",
]);

const databasePoolMaxByComponent = {
  "platform-api": "6",
  // Must cover every worker runner group summed by the worker's startup
  // capacity assertion: 1 projection + 1 operations + 1 job + 1 inventory-import
  // + 1 outbound + 1 dispatch + 1 scheduled + 2 wake = 9. Production's other
  // job slots need more (doksProductionWorkerEnvOverrides).
  "platform-worker": "10",
  "platform-bootstrap": "4",
};

/**
 * Three job lanes at a time: two that promote cards, and one for an import or another job beside them. With one, a
 * promotion waited for a whole pass of an import, of seconds to minutes, after each card. Each lane keeps its own lease
 * and claims, so no lane runs twice and no card is applied twice.
 */
const workerJobRunnerSlots = {
  WORKER_JOB_MAX_CONCURRENT_RUNNERS: "3",
  SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT: "2",
  SOURCE_OBSERVATION_BULK_JOB_WORKFLOW_MAX_ACTIVE_CLAIMS: "2",
  SOURCE_OBSERVATION_BULK_JOB_MAX_ACTIVE_CLAIMS_PER_JOB: "2",
};

// An append tells the relay, which wakes the groups that handle it, for the source contexts the wake registry has
// enabled. Without it a group is reached only when the worker next looks for new events, once a second and one group
// at a time, and a read that follows a change may be 503.
const stagingWakeNotifications = { PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED: "true" };

export const doksStagingWorkerEnvOverrides = {
  ...stagingWakeNotifications,
  ...workerJobRunnerSlots,
  // DOKS staging keeps operation runners at the compact Helm baseline but
  // widens the projection runner group to 4: a ~1.8M-event backlog
  // across ~28 independent projection groups was draining serially through the
  // single default slot, so the 2 large discovery cascade groups monopolised it
  // pass-after-pass and 26 small groups (auth, identity, checkout, ordering,
  // settlement, ...) made zero progress. Groups are independent (own lease +
  // checkpoint), so concurrent runners are safe by design. Runner budget:
  // 4 projection + 1 operations + 3 job + 1 inventory-import + 1 outbound +
  // 1 dispatch + 1 scheduled + 3 wake = 15.
  // DOKS staging query traffic uses managed transaction pools, so these
  // client-side connections do not add cluster backends; direct relay, waiter, and bootstrap connections remain separately
  // budgeted (see docs/architecture/push-wake-connection-budget.md).
  DATABASE_POOL_MAX: "15",
  WORKER_PROJECTION_MAX_CONCURRENT_RUNNERS: "4",
  WORKER_WAKE_MAX_CONCURRENT_RUNNERS: "3",
  WORKER_WAKE_STANDARD_LANE_RUNNER_COUNT: "2",
  // The staging DOKS worker owns the projection wake relay.
  // Omitting the retired worker component entirely when DOKS owns the
  // estate removes the only relay-enabled process: without this setting the
  // `projection-wake-relay:active` lease sits expired under the
  // dead owner and relay fan-out ceases fleet-wide (empty wake ledger;
  // authenticated login/session read-after-write times out while guest flows
  // pass). The Helm base keeps the relay off for previews (no listener URLs
  // there by design), but the estate's ONLY worker must run the relay. The
  // seven direct LISTEN connections remain on the one active worker, so the
  // cluster connection budget is unchanged, and the
  // relay lease stays single-flight if estates ever coexist again.
  WORKER_PROJECTION_WAKE_RELAY_ENABLED: "true",
};

export const platformWorkerWakeDepthQuery =
  "SELECT COUNT(*)::integer FROM platform_projection_wake_intents WHERE state IN ('queued', 'failed') AND next_eligible_at <= now() AND expires_at > now()";

export const doksStagingWorkerAutoscaling = {
  // The base chart keeps this disabled for previews, where KEDA and the
  // shared work-signal database are intentionally not part of the estate.
  enabled: false,
  minReplicaCount: 1,
  // Two is what fits: see doksStagingWorkerResources.
  maxReplicaCount: 2,
  pollingInterval: 15,
  cooldownPeriod: 300,
  triggers: [
    {
      type: "postgresql",
      metadata: {
        connectionFromEnv: "PLATFORM_WORK_SIGNAL_DATABASE_URL",
        query: platformWorkerWakeDepthQuery,
        targetQueryValue: "1",
        activationTargetQueryValue: "0",
      },
    },
  ],
};

// Staging enables the ScaledObject, so only staging renders the scaler's connection value onto the
// worker, where KEDA resolves connectionFromEnv. Previews and production never carry it.
export const doksStagingWorkerScalerEnv = [
  {
    name: platformWorkSignalScalerDatabaseUrlKey,
    secret: true,
    secretKey: platformWorkSignalScalerDatabaseUrlKey,
  },
];

// Every DOKS environment (staging, production and previews) runs the Discovery
// category projection on the native Rust host. The host reaches its three
// databases on direct app-role sessions, never the pooled query URLs. One
// fleet-wide admission bounds them, and each starting worker's direct Settlement
// bootstrap session, to one holder at a time.
export const doksWorkerCategoryHostEnv = [
  { name: "WORKER_DISCOVERY_CATEGORY_HOST", value: "native" },
  ...[
    "BOOTSTRAP_DATABASE_URL_CATALOG",
    "BOOTSTRAP_DATABASE_URL_DISCOVERY",
    "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL",
  ].map((name) => ({ name, secret: true, secretKey: name })),
];

// Each also hands the Discovery search-item projection to the native
// host. Its passes run in the category host process under the same admission, so they
// open no sessions beyond the category host's three. Operator rebuilds and blocked
// stream retries of search also run on the host.
export const doksWorkerSearchHostEnv = [{ name: "WORKER_DISCOVERY_SEARCH_HOST", value: "native" }];

// Staging and production also hand the Discovery Saved List picker projection to the native
// host. Its passes run in the same host under the same admission, so they open
// no sessions beyond one admitted holder's three, but the host binds a fourth
// database: Collections, on its direct app-role URL.
export const doksWorkerPickerHostEnv = [
  { name: "WORKER_DISCOVERY_PICKER_HOST", value: "native" },
  { name: "BOOTSTRAP_DATABASE_URL_COLLECTIONS", secret: true, secretKey: "BOOTSTRAP_DATABASE_URL_COLLECTIONS" },
];

// Staging and production also hand registered shared groups to the same host under the same admission:
// Inventory's single-source groups and Identity's, each on a direct app-role binding of its own, Catalog's on the
// Catalog binding the host always has, and Discovery's Google Shopping feed rows (from Catalog into Discovery, both
// bindings the host always has). Their read-only censuses came back clean in both environments by 2026-12-21. For a
// census, parents come before the groups whose rows reference them: Inventory's storage locations and items, Catalog's
// categories, blueprints and components before the admin page groups, and catalog items before product measures. No
// Identity read model references another group's table.
//
// Next come the single-source groups of Auth and Commercial Terms (from Identity), Collections and Checkout (from
// their own facts and from Catalog, Inventory, Marketplace and Payments) and Customer Feedback, whose censuses came
// back clean in both environments by 2026-12-22. None of their tables references another group's, but the CSAT
// invitation group reads the policy group's documents, so the policy group comes first.
//
// Then come the remaining groups of Discovery, Marketplace, Authenticity, Catalog, Checkout, Collections, Pricing,
// Identity and Inventory that only keep read models; the ones that also queue notifications are left out. Their
// censuses came back clean in both environments by 2026-12-23. Some read several contexts: a pass of the market or
// the market trades group opens the most, one session for each of its six sources. Every worker already binds
// Settlement for its own startup step.
//
// After them come Catalog's scope registry and the read models left in Ordering, Payments, Settlement, Fulfillment and
// Platform Operations, which need no new binding. Their censuses came back clean in both environments by 2026-12-24.
// None reads more than four sources.
//
// Then come the read models of Channels and Public Presence, on a binding each, then ten more that need no further
// binding, and last the groups that queue notifications or work, or append events. Their censuses came back clean in
// both environments by 2026-12-30.
export const doksProductionNativeProjectionGroups = [
  "allocation",
  "storage-location",
  "item",
  "item-ledger",
  "hold",
  "hold-collision",
  "restock-decision",
  "recovered-item",
  "reservation",
  "turnaround",
  "identity-user",
  "identity-account",
  "membership",
  "invitation",
  "api-key",
  "user-preferences",
  "shipping-address",
  "consent",
  "consent-state",
  "catalog-category",
  "catalog-field",
  "scope-mapping",
  "dismissal",
  "reference-data",
  "dimension",
  "blueprint",
  "component",
  "catalog-template",
  "alias",
  "admin-category",
  "admin-component",
  "admin-blueprint",
  "catalog-item",
  "measures",
  "feed-row",
  "auth-user",
  "auth-account",
  "auth-membership",
  "auth-invitation",
  "auth-capability",
  "auth-session",
  "terms-account",
  "saved-list",
  "list-picker",
  "shared-page",
  "list-catalog",
  "cart",
  "checkout-session",
  "checkout-supply",
  "checkout-offer",
  "pay-affordance",
  "payment-summary",
  "cart-catalog",
  "policy-feedback",
  "csat-invitation",
  "feedback-case",
  "case-attention",
  "csat-analytics",
  "policy-discovery",
  "market",
  "item-detail",
  "discovery-offer",
  "listing-photo",
  "alert-page",
  "policy-market",
  "listing-catalog",
  "account-page",
  "review-account",
  "metrics-orders",
  "metrics-ships",
  "metrics-support",
  "offer-policy",
  "offer-payment",
  "managed-offer",
  "offer",
  "review-hold",
  "review",
  "listing-page",
  "authenticity",
  "product-contents",
  "admin-item",
  "seller-accounts",
  "sell-list",
  "listing-options",
  "list-valuation",
  "economics",
  "forecast-ledger",
  "market-estimate",
  "repricing-halt",
  "repricing-eval",
  "repricing-policy",
  "recommendation",
  "price-fulfill",
  "price-market",
  "price-orders",
  "price-inventory",
  "price-catalog",
  "ship-evidence",
  "market-trades",
  "policy-identity",
  "founder-claim",
  "inv-catalog",
  "turnaround-pub",
  "scope-registry",
  "postage-policy",
  "policy-ordering",
  "ordering-supply",
  "ordering-account",
  "review-opp",
  "money-timeline",
  "payment-page",
  "policy-payments",
  "dispute-evidence",
  "payment-orders",
  "refunds",
  "wallet-funding",
  "payments-risk",
  "payout-readiness",
  "coverage",
  "payouts",
  "support-hold",
  "policy-settle",
  "settle-risk",
  "fulfill-account",
  "channel-record",
  "shipment-page",
  "return-shipment",
  "policy-ops",
  "account-appeal",
  "terms-attention",
  "support-orders",
  "return-label",
  "ops-feedback",
  "evidence-locator",
  "support-page",
  "affected-line",
  "doc-review",
  "risk-alert",
  "reported-content",
  "appeal-interest",
  "compliance-sales",
  "item-facts",
  "channel-connect",
  "sync-run",
  "policy-channels",
  "waitlist",
  "policy-presence",
  // Read models that write what they keep, except that wallets queues notices of adjustments and support-return queues
  // return label requests for the TypeScript job.
  "wallets",
  "cart-picture",
  "listing-picture",
  "policy-terms",
  "seller-evidence",
  "channel-catalog",
  "channel-stock",
  "channel-listing",
  "channel-state",
  "support-return",
  // Groups that queue notifications to people. Staging and production send real email.
  "order-email",
  "payout-email",
  "payment-email",
  "refund-email",
  "shipment-email",
  "support-email",
  "waitlist-email",
  "alert-notify",
  // Reactions that append events, and append nothing for a fact they have already followed.
  "hold-reaction",
  "scoring-reaction",
  "moderate-review",
  "moderate-listing",
  "moderate-profile",
  "founder-number",
  "founders-window",
  "payout-hold",
  // Order pages, the stock Ordering counts, and the reactions that move an order along.
  "order-page",
  "ship-cancel",
  "listing-supply",
  "support-cancel",
  "reserve-outcome",
  "payment-capture",
  // Who may review an order, and the notices of it. The first three rewrite the same rows and are listed together.
  "review-orders",
  "review-ships",
  "review-support",
  "review-notice",
  // Support and feedback cases, what a closed account leaves in Channels, and when an eBay setup is checked again.
  "case-opening",
  "hold-facts",
  "evidence-erasure",
  "ebay-setup",
  // Shipments of orders, and what a shipment changes in a support case or in stock.
  "order-source",
  "fraud-hold",
  "group-admission",
  "shipment-source",
  "collision-case",
  "returned-stock",
  "recovered-intake",
  // Orders of other channels, and what those channels are told about them.
  "channel-order",
  "channel-shipped",
  "shipped-outcome",
  // Sellers who owe money, buyers' saved payment methods and the offers that need one, and managed offers.
  "balance-pause",
  "buyer-instrument",
  "instrument-check",
  "offer-work",
  // Shipping measures of an item's products, published once `catalog-item` has applied the item's fact.
  "measure-publish",
  // Listings a seller's stock pauses and returns, and repricing signals.
  "inventory-supply",
  "repricing-signal",
  // Printings of a card, listings that follow their stock, order reads tried again, agents' order updates and closed
  // accounts. `listing-stock` waits for `inventory-supply`.
  "card-variant",
  "listing-stock",
  "observe-retry",
  "order-webhook",
  "account-closure",
  // What a buyer paid for an order, and what a sale takes from the quantity a seller typed. `sold-quantity` waits for
  // `inventory-supply`.
  "refund-basis",
  "sold-quantity",
  "quantity-claims",
  // Pricing's own copy of the platform policies.
  "policy-pricing",
  // The holds a support case ends, what added funds do to a wallet, and what takes an order's units out of the seller's
  // stock once its shipment has left.
  "hold-release",
  "funding-source",
  "order-dispatch",
  // The refunds of cancelled orders and support cases. Both only reserve one; `payments.reconciliation` asks Stripe.
  "cancel-refund",
  "support-refund",
  // What buyers, sellers and operators are told of eight other contexts' facts. It opens ten sessions, the most of all.
  "notice-facts",
];
// The groups without TypeScript handlers (`standalone` in native-shared-groups.ts). Nothing but the host runs them,
// so a list that leaves one out is refused here, and a release waits until its new worker runs each of them
// (native-only-groups-check.mjs).
export const doksStandaloneNativeProjectionGroups = [];
export function listedNativeGroups(groups, standalone = doksStandaloneNativeProjectionGroups) {
  const missing = standalone.filter((name) => !groups.includes(name));
  if (missing.length > 0) throw new Error(`Only the native host runs ${missing.join(", ")}: list them for it.`);
  return groups.join(",");
}
export const doksProductionWorkerNativeGroupsEnv = [
  { name: "WORKER_NATIVE_PROJECTION_GROUPS", value: listedNativeGroups(doksProductionNativeProjectionGroups) },
  // The databases the listed groups read or write that no earlier host entry binds, and Notifications', which the
  // notification dispatchers, `case-delivery`, `notice-facts` and `notice-disputes` work on. The host opens only what is listed.
  ...[
    "BOOTSTRAP_DATABASE_URL_INVENTORY",
    "BOOTSTRAP_DATABASE_URL_IDENTITY",
    "BOOTSTRAP_DATABASE_URL_AUTH",
    "BOOTSTRAP_DATABASE_URL_COMMERCIAL_TERMS",
    "BOOTSTRAP_DATABASE_URL_CHECKOUT",
    "BOOTSTRAP_DATABASE_URL_MARKETPLACE",
    "BOOTSTRAP_DATABASE_URL_PAYMENTS",
    "BOOTSTRAP_DATABASE_URL_CUSTOMER_FEEDBACK",
    "BOOTSTRAP_DATABASE_URL_ORDERING",
    "BOOTSTRAP_DATABASE_URL_FULFILLMENT",
    "BOOTSTRAP_DATABASE_URL_PLATFORM_OPERATIONS",
    "BOOTSTRAP_DATABASE_URL_AUTHENTICITY",
    "BOOTSTRAP_DATABASE_URL_PRICING",
    "BOOTSTRAP_DATABASE_URL_CHANNELS",
    "BOOTSTRAP_DATABASE_URL_PUBLIC_PRESENCE",
    "BOOTSTRAP_DATABASE_URL_NOTIFICATIONS",
  ].map((name) => ({ name, secret: true, secretKey: name })),
];

// Staging hands the host the same groups and those only it names. It listed 147 groups at once, with ten scheduled jobs, for part
// of 2026-12-24, while a large Catalog import ran, but its worker then ran out of CPU and a release waited too long for
// search. The cutover runbook says what must hold before each step.
export const doksStagingNativeProjectionGroups = [
  ...doksProductionNativeProjectionGroups,
  // Sign-in emails.
  "magic-link-email",
  // What payments do to a wallet, and protection coverage. The coverage groups decide on what `payment-source` keeps.
  "payment-source",
  "coverage-reserve",
  "coverage-recover",
  // What each channel should show of a listing. It waits for the four groups that write down what it decides on.
  "desired-state",
  // The stock an order asks for.
  "order-reserve",
  // The typed quantity a channel sale takes, the postage of labels, and what became of the reports on feedback cases.
  "channel-sold",
  "label-postage",
  "case-delivery",
  // What each context keeps of a payment dispute, and the notices that tell a seller of one.
  "dispute-holds",
  "dispute-orders",
  "dispute-support",
  "metrics-disputes",
  "notice-disputes",
  // The orders of accepted offers, and of the part of a batch whose sale ended early. They know no tax but zero, so a
  // worker that has to ask a tax provider may not list them.
  "offer-accept",
  "offer-batch-end",
];
// The scheduled jobs that work on the databases alone and need no binding beyond those of the groups above.
export const doksProductionNativeJobs = [
  "marketplace.seller-availability-restore-sweep",
  "marketplace.seller-away-window-start-sweep",
  "marketplace.review-window-sweep",
  "marketplace.review-opportunity-reminder-sweep",
  "marketplace.review-opportunity-publication",
  "marketplace.review-opportunity-backfill",
  "settlement.spend-hold-sweep",
  "settlement.seller-funds-release",
  "settlement.account-linkage-closer",
  "pricing.market-rollups-closer",
  // Previews a repricing policy before a seller saves it.
  "job:pricing.repricing-dry-run-jobs.lane-1",
  "marketplace.managed-offer-work",
  "marketplace.managed-offer-recovery",
  "payments.refund-decisions",
  "platform-operations.support-request-deadline-sweep",
  "platform-operations.gmv-reconciliation",
  "platform-operations.seller-compliance-cohort-sweep",
  "customer-feedback.attention-digest",
  "channels.connector-liveness-sweep",
  "channels.ebay-account-deletion-receipt-expiry",
  "channels-order-fulfillment-observations",
  "inventory.channel-sku-rematch",
  "auth.agent-grant-revocation-recovery",
  "pricing.market-estimates-closer",
  "pricing.demand-curve-closer",
  "pricing.repricing-drift-sweep",
  "pricing.repricing-activity-digest",
  "pricing.forecast-grading",
  "pricing.evaluated-decision-recovery",
  "durable-jobs.retention",
  "work-signals.cleanup",
  // Publishes, retires, edits or removes the Catalog records an operator chose. No such job may be open while a
  // release lists it or hands it back: the other runtime starts a retiring or editing job over.
  "job:catalog.authoring-bulk-jobs.lane-1",
  // The repricing rounds, the check of what sellers' channels show, sellers' import files, and the hourly sweep of
  // rows that no context keeps.
  "job:pricing.repricing-evaluation-jobs.lane-1",
  "channels-drift-reconciliation",
  "job:inventory.import-batch-jobs.lane-1",
  "retention-sweeps",
  // What a seller is recommended, the listings made of stock that is not on sale yet, and sellers' Live exports.
  // No recommendation job may be open when its lane moves: the other runtime starts it over.
  "job:pricing.recommendation-jobs.lane-1",
  "marketplace.unlisted-stock-work",
  "channels-live-export-snapshots",
];
// Staging also hands the host the dispatchers that send each context's email, the lane of sellers' price uploads, and
// seven that finish what a request, a reader or a provider's message left open.
export const doksStagingNativeJobs = [
  ...doksProductionNativeJobs,
  "auth.notification-dispatcher",
  "discovery.notification-dispatcher",
  "fulfillment.notification-dispatcher",
  "marketplace.notification-dispatcher",
  "notifications.notification-dispatcher",
  "ordering.notification-dispatcher",
  "payments.notification-dispatcher",
  "platform-operations.notification-dispatcher",
  "public-presence.notification-dispatcher",
  "settlement.notification-dispatcher",
  "job:pricing.bulk-reprice-jobs.lane-1",
  "channels-tcgplayer-orders",
  "inventory.checkout-hold-expiry",
  "catalog.product-measure-sweep",
  "auth.session-closure-recovery",
  "fulfillment.carrier-event-retry",
  "ordering.refunded-order-cancellation",
  "ordering.interrupted-order-release",
  // These ask Stripe, with the worker's own key: whether its balance covers what accounts are owed, what became of
  // payments and refunds nobody has finished, and whether an order that is due was paid after all.
  "settlement.liability-reconciliation",
  "payments.reconciliation",
  "ordering.payment-deadline-sweep",
  // Google Shopping's lanes ask Google nothing while the sync is off, as it is there: what is due becomes a dry run.
  "job:discovery.google-shopping-full-sync-jobs.lane-1",
  "job:discovery.google-shopping-incremental-sync-jobs.lane-1",
  "job:discovery.google-shopping-diagnostics-jobs.lane-1",
];
// Caught-up groups rest on the host's one read of each context a second, through the pooled URLs every worker has.
export const doksWorkerNativeIdleCheckEnv = [{ name: "WORKER_NATIVE_IDLE_CHECK", value: "native" }];
// The host polls, admits and recovers those groups itself over the same reads. It needs the idle check above.
export const doksWorkerNativeSchedulerEnv = [{ name: "WORKER_NATIVE_SCHEDULER", value: "native" }];
// That schedule may pass a group with little to do beside a long pass over other databases. The two open no more
// sessions than the widest group does alone, so the connection envelope stays.
export const doksWorkerNativeTurnsEnv = [{ name: "WORKER_NATIVE_TURNS", value: "small" }];
// The host also runs the jobs listed for it: it reads which are due and takes their leases and admissions.
export const doksWorkerNativeJobScheduleEnv = [{ name: "WORKER_NATIVE_JOB_SCHEDULE", value: "native" }];
// The host sends its own log lines and metrics to the worker's collector. Staging only.
export const doksStagingWorkerNativeTelemetryEnv = [{ name: "WORKER_NATIVE_TELEMETRY", value: "native" }];
export const doksStagingWorkerNativeGroupsEnv = [
  ...doksProductionWorkerNativeGroupsEnv.map((entry) =>
    entry.name === "WORKER_NATIVE_PROJECTION_GROUPS"
      ? { ...entry, value: listedNativeGroups(doksStagingNativeProjectionGroups) }
      : entry,
  ),
  { name: "WORKER_NATIVE_JOBS", value: doksStagingNativeJobs.join(",") },
  ...doksWorkerNativeIdleCheckEnv,
  ...doksWorkerNativeSchedulerEnv,
  ...doksWorkerNativeTurnsEnv,
  ...doksWorkerNativeJobScheduleEnv,
  ...doksStagingWorkerNativeTelemetryEnv,
];

// The worker drains its relay, push dispatcher, runner loops and dispatch pump
// before the native host gets its own 85 s drain. The grace covers that sequence
// in practice rather than Kubernetes' 30 s default; a worst case of every step
// timing out runs longer and ends in SIGKILL, which the host's lease and receipt
// fences make safe. Quiesces that stop waiting sooner start their Jobs beside the
// draining pod, and the connection envelope counts that overlap.
export const doksWorkerTerminationGracePeriodSeconds = 180;

export const doksStagingWorkerScalerAutoscaling = {
  ...doksStagingWorkerAutoscaling,
  enabled: true,
  triggers: doksStagingWorkerAutoscaling.triggers.map((trigger) => ({
    ...trigger,
    metadata: { ...trigger.metadata, connectionFromEnv: platformWorkSignalScalerDatabaseUrlKey },
  })),
};

// Promotions free large picture buffers from several threads, for which the API has the same setting. Staging's worker
// shows whether it holds on to less memory with it.
export const doksStagingWorkerAllocatorEnv = [{ name: "MALLOC_ARENA_MAX", value: "2" }];

const rolloutEligibleComponents = new Set(["platform-api"]);

function rolloutValues(enabled, nginxEnabled, analysisPath) {
  return {
    enabled,
    revisionHistoryLimit: 5,
    progressDeadlineSeconds: 900,
    rollbackWindowRevisions: 3,
    analysis: {
      enabled: false,
      path: analysisPath,
      initialDelay: "30s",
      interval: "10s",
      count: 5,
      failureLimit: 2,
      timeoutSeconds: 5,
    },
    canary: {
      canaryServiceSuffix: "canary",
      trafficRouting: {
        nginx: {
          enabled: nginxEnabled,
        },
      },
      weights: [10, 25, 50, 100],
      pauseAfterWeight: 10,
    },
  };
}

// The contexts the API's native host answers in staging, each with the other contexts whose
// databases it reads (`reads` in the context's crate), `control` being the platform's own. Taking one out hands
// it back to the TypeScript API; its `<context>:writes`, where the exceptions name it, has to go with it, or the
// host does not start.
export const nativeApiContexts = {
  // What tells an agent where it can shop here and how it signs in.
  "agent-documents": [],
  // What agents ask at `/mcp`. Each tool also needs the routes that it does the same as, so an exception for one of
  // those leaves the tool to the TypeScript API too.
  "agent-tools": [],
  auth: ["identity", "marketplace", "public-presence"],
  // Its cases, which nobody has the permission for. The host refuses whoever asks and reads no database for it.
  authenticity: [],
  catalog: ["marketplace"],
  // What a promotion from a provider's record decides, and putting a profile version in force.
  "catalog-promotions": ["catalog"],
  // The pairing and the work of a seller's browser extension.
  "channel-connector": ["channels", "auth", "inventory"],
  channels: ["auth", "fulfillment", "inventory", "marketplace", "ordering", "settlement"],
  checkout: [
    "ordering",
    "commercial-terms",
    "inventory",
    "marketplace",
    "identity",
    "fulfillment",
    "pricing",
    "channels",
    "settlement",
    "payments",
    "control",
    "auth",
    "catalog",
  ],
  collections: ["catalog", "pricing"],
  "commercial-terms": [],
  "customer-feedback": [],
  discovery: [],
  // What eBay tells of a user who closed their account there, and what a seller sees of their connection to eBay.
  "ebay-account-deletion": ["channels"],
  "ebay-sellers": ["channels", "inventory", "marketplace"],
  fulfillment: ["catalog", "channels", "identity", "inventory", "ordering", "payments", "settlement"],
  identity: ["marketplace", "settlement"],
  inventory: ["marketplace", "pricing", "checkout"],
  marketplace: ["commercial-terms", "identity", "pricing", "inventory", "ordering", "channels", "control"],
  notifications: [
    ...["pricing", "ordering", "fulfillment", "inventory"],
    ...["settlement", "marketplace", "customer-feedback", "payments"],
  ],
  // The grant an operator pairs the browser extension with.
  "operator-session": ["catalog"],
  ordering: [
    ...["marketplace", "checkout", "commercial-terms", "inventory"],
    ...["fulfillment", "catalog", "payments", "settlement"],
  ],
  payments: ["commercial-terms", "settlement", "identity", "ordering", "fulfillment"],
  // How every context's projections stand, and what operators read over several contexts.
  "platform-control": [
    ...["auth", "authenticity", "catalog", "channels", "checkout", "collections", "commercial-terms"],
    ...["customer-feedback", "discovery", "fulfillment", "identity", "inventory", "marketplace", "notifications"],
    ...["ordering", "payments", "platform-operations", "pricing", "public-presence", "settlement"],
  ],
  "platform-operations": ["identity", "settlement"],
  // The policies of every context that has some, as operators read and set them.
  "policy-console": [
    ...["platform-operations", "payments", "identity", "settlement", "commercial-terms"],
    ...["marketplace", "pricing", "public-presence", "discovery", "ordering", "channels"],
  ],
  pricing: ["catalog", "marketplace", "commercial-terms", "authenticity"],
  "public-presence": ["commercial-terms", "settlement", "platform-operations"],
  settlement: ["identity", "payments", "marketplace", "inventory"],
};
// Of these, the mounts of the host that are no contexts, with the database they have besides those above.
export const nativeApiMounts = {
  "agent-documents": [],
  // How many calls run at once, what became of each, and the answers that are told again.
  "agent-tools": ["control"],
  authenticity: [],
  "catalog-promotions": [],
  "channel-connector": [],
  "ebay-account-deletion": [],
  "ebay-sellers": [],
  "operator-session": [],
  "platform-control": ["control"],
  "policy-console": [],
  // Where open streams are counted. It reads what five contexts keep for pages, where the host has their databases.
  realtime: ["control"],
};

// Of these, the databases that only the changes of a context read (`READ_BY_CHANGES` in its crate).
export const nativeApiReadByChanges = {
  checkout: ["channels", "pricing", "control"],
  marketplace: ["channels"],
};

/** What a host reads that answers these contexts. A single excepted route leaves the others their databases. */
export function nativeApiReads(contexts, except = []) {
  const reads = Object.entries(contexts).flatMap(([context, all]) => {
    const unread = except.includes(`${context}:writes`) ? (nativeApiReadByChanges[context] ?? []) : [];
    return [...(nativeApiMounts[context] ?? [context]), ...all.filter((name) => !unread.includes(name))];
  });
  // Sessions, permissions and rate limits, whichever context answers.
  return new Set(["auth", "identity", "platform-operations", ...reads]);
}

// Nobody signs in at eBay in a preview, and eBay sends it no notices.
const { "ebay-account-deletion": _deletions, "ebay-sellers": _sellers, ...nativeApiTriedContexts } = nativeApiContexts;

// Those a preview's host answers: staging's, and what is to be tried there first.
export const nativeApiPreviewContexts = {
  // What tells an open page that something it shows has changed.
  realtime: [],
  ...nativeApiTriedContexts,
};

// The routes of these contexts that answer with a stream of events (`ROUTES` in
// deployables/platform-api/native/src/streams.rs). A host that counts the calls of agents' tools with the
// TypeScript API would answer these too, so an environment that is not to have them yet names them as exceptions.
export const nativeApiStreamRoutes = [
  "GET /api/catalog/bulk-authoring-jobs/{jobId}/events",
  "GET /api/catalog/source-observations/bulk-jobs/{jobId}/events",
  "GET /api/catalog/source-observations/integration-jobs/{jobId}/events",
  "GET /api/inventory/import-batches/jobs/{jobId}/events",
  "GET /api/marketplace/account/bulk-reprice/jobs/{jobId}/events",
  "GET /api/marketplace/account/recommendation-jobs/{jobId}/events",
  "GET /api/marketplace/account/repricing-policies/dry-runs/{dryRunId}/events",
  "GET /api/marketplace/google-shopping/sync-jobs/{jobId}/events",
  "GET /api/platform/projections/operations/{operationId}/events",
  "GET /api/settlement/payouts/reconciliation/jobs/{jobId}/events",
];

// What a preview leaves to the TypeScript API by name: nothing.
export const nativeApiPreviewExcept = [];

// Signing in with a company begins and ends with a GET that stores something, so `auth:writes` leaves these out.
export const socialSignInRoutes = [
  "GET /api/auth/admin/pilot/social/google/start",
  "GET /api/auth/admin/social/google/start",
  "GET /api/auth/social/{provider}/callback",
  "GET /api/auth/social/{provider}/start",
];

/**
 * The changes that somebody asks for and that ask Stripe, which an environment leaves with the TypeScript API until they
 * were tried there. Once the host has the key it answers the reads that ask Stripe and takes in what Stripe reports. Some
 * of those reports make it ask Stripe too: to bring a transfer back, to refund a payment and to detach a card.
 */
export const nativeApiStripeChanges = [
  // Cards and bank accounts that accounts keep.
  "POST /api/marketplace/account/payment-methods/reconcile",
  "POST /api/marketplace/account/payment-methods/setup-sessions",
  "POST /api/marketplace/account/payment-methods/setup-sessions/{processorSetupReference}/reconcile",
  "POST /api/marketplace/account/payment-methods/{instrumentId}/remove",
  // Where payouts go.
  "POST /api/settlement/payout-setup/account-management-embedded-session",
  "POST /api/settlement/payout-setup/embedded-session",
  "POST /api/settlement/payout-setup/notification-banner-session",
  "POST /api/settlement/payout-setup/refresh",
  // Refunds that a person looks at, and what became of added money.
  "POST /api/marketplace/account/wallet-fundings/{fundingId}/check",
  "POST /api/marketplace/account/wallet-fundings/{fundingId}/refunds",
  "POST /api/marketplace/admin/refunds/{refundId}/resume",
  "POST /api/settlement/wallet/prepaid/funding-refunds/{fundingId}/{refundId}/recheck",
  "POST /api/settlement/wallet/prepaid/funding-refunds/{fundingId}/{refundId}/settle-outside-refund",
  // Payments.
  "POST /api/marketplace/account/checkout/recover",
  "POST /api/marketplace/account/payments",
  "POST /api/marketplace/account/wallet-fundings",
];

// Signing in at eBay, and what a seller's shipping is set up with there. All but the first and the third ask eBay, and a
// sign-in is one piece.
export const ebaySignInRoutes = [
  "POST /api/channels/ebay/start",
  "POST /api/channels/ebay/callback",
  "POST /api/channels/ebay/declined",
  "GET /api/channels/ebay/connections/{id}/setup",
  "POST /api/channels/ebay/connections/{id}/setup",
];

// What staging leaves to the TypeScript API: `<context>:writes` for every write a context has or gains, or a
// single route as the context's crate has it (`POST /api/...`). The host's own tests refuse a name it does
// not have, and a native write that nobody decided on. Previews leave no write, so a context's writes are tried
// there before its entry here goes.
export const nativeApiStagingExcept = [
  // The photos of a listing. Making one takes more memory than this host has, so they wait for a larger limit.
  "POST /api/marketplace/account/listings/{id}/photos",
  "POST /api/marketplace/account/listings/{id}/photos/{photoId}/replace",
  "GET /api/marketplace/account/listings/{id}/photos/{photoId}/jpeg",
  // What several photos of a listing show, said at once. Tried in previews first.
  "POST /api/marketplace/account/listings/{id}/photos/views",
  ...ebaySignInRoutes,
  // Importing a set, by a sync or by itself. Tried in previews first.
  "POST /api/catalog/source-observations/catalog-sync-scope/runs",
  "POST /api/catalog/source-observations/integration-jobs",
  // Orders and pays for a checkout. Tried in previews first.
  "POST /api/marketplace/account/checkout-sessions/{sessionId}/confirm",
  // Keeps stock for a checkout. It stays with the TypeScript API for now; extending and releasing it are native.
  "POST /api/inventory/checkout-reservations",
  "POST /api/inventory/checkout-reservations/batch",
  ...nativeApiStripeChanges,
  // Asking for a payout, and what it would pay.
  "POST /api/settlement/payouts",
  "POST /api/settlement/payouts/preview",
  ...socialSignInRoutes,
  // Only who registers asks this, and registering stays with the TypeScript API.
  "GET /api/auth/registration-consent",
  // The calls of agents' tools are counted here, and with them streams would be answered here too.
  ...nativeApiStreamRoutes,
  "auth:writes",
];

// Those production's host answers. Every change a context has or gains stays with the TypeScript API. Five
// GETs are native although they store something: both exports, an export's download and the private text of an
// answer in Customer Feedback, and the cards that wait for a form in Inventory, which keep what the reader saw.
// Taking a context out of both lists hands it back.
export const nativeApiProductionContexts = {
  checkout: nativeApiContexts.checkout,
  collections: nativeApiContexts.collections,
  "commercial-terms": nativeApiContexts["commercial-terms"],
  "customer-feedback": nativeApiContexts["customer-feedback"],
  identity: nativeApiContexts.identity,
  inventory: nativeApiContexts.inventory,
  notifications: nativeApiContexts.notifications,
  ordering: nativeApiContexts.ordering,
  payments: nativeApiContexts.payments,
  "platform-operations": nativeApiContexts["platform-operations"],
  settlement: nativeApiContexts.settlement,
};
export const nativeApiProductionExcept = [
  "checkout:writes",
  "collections:writes",
  "commercial-terms:writes",
  "customer-feedback:writes",
  "identity:writes",
  "inventory:writes",
  "notifications:writes",
  "ordering:writes",
  "payments:writes",
  "platform-operations:writes",
  "settlement:writes",
];

// The TypeScript API's settings that only one of these contexts reads (`settings` in its crate).
const listingPhotoSettings = ["CATALOG_ASSET_PUBLIC_BASE_URL", "CHASE_SETS_RUNTIME_PROFILE"];
// The deployment's application at eBay, in the sandbox everywhere but in production, and the keys that seal what eBay
// gives us.
const ebaySettings = [
  "EBAY_APPLICATION_CLIENT_ID",
  "EBAY_APPLICATION_CLIENT_SECRET",
  "CHANNELS_CREDENTIAL_KEYRING_JSON",
];
const nativeApiContextSettings = {
  // A document names the host it was asked at. The keys in one are told to each environment by itself.
  "agent-documents": ["CHASE_SETS_TRUST_FORWARDED_HEADERS"],
  // How many calls run at once is counted with the TypeScript API, so both are told where.
  "agent-tools": ["CATALOG_ASSET_PUBLIC_BASE_URL", "CHASE_SETS_TRUST_FORWARDED_HEADERS", "REALTIME_STREAM_LIMITER"],
  // The internal secret says that a guest's request comes from our own servers, and makes the key that signs what
  // somebody agrees to who registers.
  auth: [
    "ADMIN_GOOGLE_WORKSPACE_HOSTED_DOMAINS",
    "ADMIN_REGISTRATION_ENABLED",
    "CHASE_SETS_MARKETPLACE_ORIGIN",
    "CHASE_SETS_RATE_LIMIT_AUTH_REGISTER_IP_MAX",
    "CHASE_SETS_RUNTIME_PROFILE",
    "CHASE_SETS_TRUST_FORWARDED_HEADERS",
    "FACEBOOK_SOCIAL_LOGIN_CLIENT_ID",
    "FACEBOOK_SOCIAL_LOGIN_CLIENT_SECRET",
    "GOOGLE_SOCIAL_LOGIN_CLIENT_ID",
    "GOOGLE_SOCIAL_LOGIN_CLIENT_SECRET",
    "PLATFORM_INTERNAL_AUTH_SECRET",
  ],
  // What may run. The host tells one that it is not given as one that nobody set.
  "catalog-promotions": [
    "CATALOG_INTEGRATION_ACTIVATION_MODE",
    "CATALOG_INTEGRATION_CONTROL_PLANE_MODE",
    "CATALOG_INTEGRATION_IMPORTS_DISABLED",
    "CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED",
    "CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_PROMOTION_DISABLED",
    "CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED",
    "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP",
    "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES",
    "CATALOG_INTEGRATION_REAPPLY_DISABLED",
    "CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE",
  ],
  // What an order would cost is worked out by Ordering's code, and a confirmation asks Inventory, Ordering,
  // Marketplace and Payments. Marketplace counts by address the offers a confirmed Sell List accepts.
  checkout: [
    "CHASE_SETS_CHECKOUT_CLOSED",
    "CHASE_SETS_MARKETPLACE_ORIGIN",
    "CHASE_SETS_OFFER_LIFECYCLE_OPEN",
    "CHASE_SETS_TRUST_FORWARDED_HEADERS",
    "STRIPE_PUBLISHABLE_KEY",
    "TAX_PROVIDER_BACKED_QUOTES_REQUIRED",
    ...listingPhotoSettings,
  ],
  // A search asks Voyage what its words mean, with the same key and limits.
  discovery: [
    "DISCOVERY_QUERY_EMBEDDING_CACHE_MAX_ENTRIES",
    "DISCOVERY_QUERY_EMBEDDING_CACHE_TTL_MS",
    "DISCOVERY_SEARCH_EMBEDDINGS",
    "DISCOVERY_SEARCH_RESCUE",
    "VOYAGE_API_KEY",
  ],
  "ebay-account-deletion": [
    "EBAY_ACCOUNT_DELETION_ENDPOINT",
    "EBAY_ACCOUNT_DELETION_VERIFICATION_TOKEN",
    ...ebaySettings,
  ],
  "ebay-sellers": ["EBAY_LISTING_PHOTOS_ENABLED", "EBAY_OAUTH_RUNAME", ...ebaySettings, ...listingPhotoSettings],
  // Whether labels for channel orders cost money here.
  fulfillment: ["CHASE_SETS_LIVE_CHANNEL_LABELS_ENABLED"],
  identity: [
    "CHASE_SETS_DEPLOYMENT_INSTANCE",
    "CHASE_SETS_IMPLEMENTATION_SHA",
    "CHASE_SETS_TRUST_FORWARDED_HEADERS",
    "SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON",
  ],
  // Only its mount `notification-webhooks`, which nothing names yet, reads it.
  notifications: ["SES_EVENT_TOPIC_ARN"],
  marketplace: ["CHASE_SETS_OFFER_LIFECYCLE_OPEN", ...listingPhotoSettings],
  // What stops imports, so that the extension isn't asked for what they no longer want, and which site a grant is
  // asked from.
  "operator-session": [
    "CATALOG_INTEGRATION_CONTROL_PLANE_MODE",
    "CATALOG_INTEGRATION_IMPORTS_DISABLED",
    "CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED",
    "CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP",
    "CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE",
    "CHASE_SETS_TRUST_FORWARDED_HEADERS",
  ],
  ordering: ["CHASE_SETS_CHECKOUT_CLOSED", "TAX_PROVIDER_BACKED_QUOTES_REQUIRED", ...listingPhotoSettings],
  payments: [
    "CHASE_SETS_CHECKOUT_CLOSED",
    "CHASE_SETS_MARKETPLACE_ORIGIN",
    "STRIPE_PUBLISHABLE_KEY",
    ...listingPhotoSettings,
  ],
  // Who isn't signed in is counted by their address.
  realtime: ["CHASE_SETS_TRUST_FORWARDED_HEADERS", "REALTIME_STREAM_LIMITER"],
};

/** The setting that says where a context's database is, or the platform's own. */
const nativeApiDatabase = (context) =>
  context === "control"
    ? "PLATFORM_CONTROL_DATABASE_URL"
    : `DATABASE_URL_${context.replaceAll("-", "_").toUpperCase()}`;

// Whether accounts can add money, which Payments and Settlement read, and where staging keeps photos and evidence files.
// The TypeScript API gets these from the same lists of runtime-values.json, so the host can't be told less. Previews
// have none of them, and the chart refuses a host that names a setting its component lacks.
const nativeApiListedSettings = (...lists) => {
  const runtimeValues = readPlatformRuntimeValues(repoRoot);
  return lists.flatMap((list) => runtimeValues[list].map(({ name }) => name));
};

// The digest of the connector drill's secret, for the host that makes Auth's changes in staging. No other environment
// has it, and no host starts with it elsewhere. Until then the sign-in stays with the TypeScript API.
export const nativeApiDrillSettings = (contexts, except) =>
  "auth" in contexts && !except.includes("auth:writes") ? ["CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256"] : [];

// The connections the host keeps to each database in staging and production, instead of as many as the TypeScript
// API. The limit of PgBouncer's clients is not known, so what production's host can open in all does not grow
// without a decision (scripts/platform-helm-native-api-host.test.mjs). Staging goes first with fewer, to show
// whether they are enough before production opens more databases with as many.
const nativeApiStagingConnections = 2;
const nativeApiProductionConnections = 3;

/** The TypeScript API's settings the native host needs too, by name. */
function nativeApiSettings(contexts, databases, more, connections) {
  const own = new Set([
    ...Object.keys(contexts).flatMap((context) => nativeApiContextSettings[context] ?? []),
    ...more,
  ]);
  return [
    "DEPLOYMENT_ENVIRONMENT",
    "NODE_ENV",
    "OBSERVABILITY_ENABLED",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_HEADERS",
    "OTEL_RESOURCE_ATTRIBUTES",
    "DATABASE_POOL_CONNECTION_TIMEOUT_MS",
    "DATABASE_POOL_IDLE_TIMEOUT_MS",
    ...(connections ? [] : ["DATABASE_POOL_MAX"]),
    "PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED",
    "PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS",
    "READ_CONSISTENCY_HANDLED_EVENTS_ENABLED",
    ...[...own].sort(),
    ...new Set([...databases].sort().map(nativeApiDatabase)),
  ];
}

// The API's native host (deployables/platform-api/native) in front of the TypeScript API, in the same
// pod. Named no context, as here, it relays every request and opens no database session. Taking this
// away hands the port back to the TypeScript API.
//
// On a rollout the host stops taking requests after 5 s, once the Service has let go of the pod, and
// the TypeScript API begins its own drain of up to 30 s 5 s later. Its command is `start:production`
// with node in place of the container shell, as the worker's is: a shell or pnpm as the first process
// never forwards SIGTERM, so the API would go on until it is killed.
export const nativeApiRelay = {
  command: "cd deployables/platform-api && exec node --enable-source-maps dist/main.js",
  nativeHost: {
    enabled: true,
    command: "/usr/local/bin/chase-sets-platform-api",
    upstreamPort: 8081,
    drainDelaySeconds: 5,
    upstreamDrainDelaySeconds: 10,
    resources: { requests: { cpu: "25m", memory: "32Mi" }, limits: { cpu: "1", memory: "128Mi" } },
  },
  terminationGracePeriodSeconds: 60,
};

/** Auth compares one password at a time, which takes 32 MiB beside what every answer has room for. */
function nativeApiResources(contexts) {
  const { requests, limits } = nativeApiRelay.nativeHost.resources;
  return { requests, limits: { ...limits, memory: "auth" in contexts ? "160Mi" : limits.memory } };
}

/** Whether the host counts open streams or the calls of agents' tools, for which it has to count as the other API does. */
const isCountedTogether = (contexts) => "agent-tools" in contexts || "realtime" in contexts;

/**
 * What the host asks Stripe with, under the names it knows: the TypeScript API's own key, by reference to the same
 * Secret. Without the key every route that asks Stripe stays with the TypeScript API.
 */
const nativeApiStripeKey = {
  NATIVE_STRIPE_API_BASE_URL: "STRIPE_API_BASE_URL",
  NATIVE_STRIPE_SECRET_KEY: "STRIPE_SECRET_KEY",
};
/** How payout accounts are kept there, and what its reports are signed with. */
const nativeApiStripeSettings = [
  "STRIPE_CONNECT_ACCOUNTS_API",
  "STRIPE_CONNECT_WEBHOOK_SECRET",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_WEBHOOK_SECRET_PREVIOUS",
];

/** The same host where it answers contexts itself. */
export function nativeApiHostOf(contexts, { except = [], more = [], connections, env = {}, asksStripe = false } = {}) {
  const databases = nativeApiReads(contexts, except);
  return {
    ...nativeApiRelay,
    nativeHost: {
      ...nativeApiRelay.nativeHost,
      resources: nativeApiResources(contexts),
      env: {
        PLATFORM_API_NATIVE_CONTEXTS: Object.keys(contexts).sort().join(","),
        ...(except.length > 0 ? { PLATFORM_API_NATIVE_EXCEPT: except.join(",") } : {}),
        ...(connections ? { DATABASE_POOL_MAX: String(connections) } : {}),
        // Streams stay with the TypeScript API where neither they nor the tools of agents are turned on. Where only the
        // tools are, the exceptions say so instead (`nativeApiStreamRoutes`).
        ...(databases.has("control") && !isCountedTogether(contexts) ? { REALTIME_STREAM_LIMITER: "memory" } : {}),
        ...env,
      },
      componentEnv: nativeApiSettings(
        contexts,
        databases,
        [...more, ...(asksStripe ? nativeApiStripeSettings : [])],
        connections,
      ),
      ...(asksStripe ? { componentEnvAs: nativeApiStripeKey } : {}),
    },
  };
}

// The public keys the business signs with. A release works staging's out where it writes the Secret
// (scripts/lib/ucp-public-signing-keys.mjs). A preview is given no private key, so it has none to tell of.
const publicSigningKeys = "UCP_BUSINESS_SIGNING_PUBLIC_JWKS";

export const nativeApiPreviewHost = nativeApiHostOf(nativeApiPreviewContexts, {
  except: nativeApiPreviewExcept,
  env: { [publicSigningKeys]: "[]" },
});
export const nativeApiStagingHost = nativeApiHostOf(nativeApiContexts, {
  except: nativeApiStagingExcept,
  more: [
    ...nativeApiListedSettings("stagingPrepaidBalanceEnv", "stagingListingPhotoEnv"),
    ...nativeApiDrillSettings(nativeApiContexts, nativeApiStagingExcept),
    publicSigningKeys,
  ],
  connections: nativeApiStagingConnections,
  asksStripe: true,
});
export const nativeApiProductionHost = nativeApiHostOf(nativeApiProductionContexts, {
  except: nativeApiProductionExcept,
  more: nativeApiListedSettings("productionPrepaidBalanceEnv", "productionWalletFundingEnv"),
  connections: nativeApiProductionConnections,
});

// Who may let an account's platform admins open the photos on every support case, by exact Identity User id (the
// Capability Administration Authority in Identity's glossary). Being listed opens nothing by itself. A change of the
// list needs a higher revision: the API refuses to start when a revision it has recorded comes back with another list.
const supportPhotoAccessAdmins = {
  staging: { revision: 1, adminUserIds: ["usr_platform_admin"] },
  production: { revision: 1, adminUserIds: ["usr_platform_admin"] },
};

function supportPhotoAccessAuthority(environment) {
  return JSON.stringify({
    version: 1,
    environment,
    // What the chart gives the API as CHASE_SETS_DEPLOYMENT_INSTANCE: the release's namespace and name.
    deploymentInstance: JSON.stringify([
      "support-deployment-instance/v1",
      platformHelmReleaseName,
      platformHelmReleaseName,
    ]),
    authorityId: "support-photo-access",
    ...supportPhotoAccessAdmins[environment],
  });
}

export const doksStagingApiOverrides = {
  // The cutover-evidence battery fans authenticated setup across many
  // clients. Keep one API available while another is briefly busy or rolling,
  // and give the scheduler enough information to avoid memory-pressure churn.
  // The 1536Mi limit (production stays at 1 GiB) leaves room for the
  // representative-commerce-state seed, which an operator starts by hand and
  // which runs through tsx inside this container beside the live API: at 1 GiB
  // it was OOM-killed (exit 137) while loading modules in Platform Deploy
  // 48823804794 and 48833647408.
  // The memory request equals that limit so the node cannot run short under
  // the pod. At the earlier 512Mi request the pod was evicted mid-seed while
  // using 1152Mi (Platform Deploy 51249764459). Both replicas and a rollout's
  // third pod fit on the two staging nodes.
  //
  // Tolerant process liveness (startupPath/livenessPath/livenessProbe) is now
  // a base-chart default for platform-api (see componentsWithStartupProbe /
  // componentsWithTolerantLiveness below), inherited here through the
  // values.yaml + values.staging.yaml Helm merge, so it is intentionally NOT
  // duplicated in this staging-only overlay.
  replicas: 2,
  envOverrides: {
    ...stagingWakeNotifications,
    // Every worker reads the offer lifecycle events; admission still refuses while an older one could run.
    CHASE_SETS_OFFER_LIFECYCLE_OPEN: "true",
    SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON: supportPhotoAccessAuthority("staging"),
  },
  resources: {
    requests: {
      cpu: "250m",
      memory: "1536Mi",
    },
    limits: {
      cpu: "1",
      memory: "1536Mi",
    },
  },
  rollout: rolloutValues(true, true, "/health/ready"),
  ...nativeApiStagingHost,
};

// Staging workers had no request, so KEDA's extra pods landed on the small node
// and were evicted there mid-run, one of them while using 558Mi. A worker with
// no limit was measured at 1168Mi, so the limit is 2Gi rather than production's
// 1536Mi, whose nodes are smaller.
//
// The request stays under that peak on purpose. A larger one could leave a
// rollout's third API pod with nowhere to schedule, and the API pods used about
// 500Mi of the 1536Mi each requests, which left the node about 1.5Gi spare with
// two workers at that peak. Both workers growing towards 2Gi would use that up.
//
// Both workers belong on the larger node (6414Mi allocatable, about 1714Mi
// requested by the rest of the estate). Two of them (1536Mi) and both API pods
// (3072Mi) fit there, and a rollout's third API pod (1536Mi) then always has room
// on one node or the other. A third worker could leave a release waiting on it.
const doksStagingWorkerResources = {
  requests: { cpu: "200m", memory: "768Mi" },
  limits: { cpu: "1", memory: "2Gi" },
};
const doksStagingWorkerNodeSelector = { "chase-sets.com/pool": "runtime-xl" };
// KEDA can ask for the second worker while a release replaces the first. The node has no room for a third, so the old
// worker must leave once one new worker is ready; by default it waited for both, and the release waited for KEDA to
// scale down again. Half of one worker rounds down to none, so a single worker is still replaced without a gap.
const doksStagingWorkerStrategy = {
  type: "RollingUpdate",
  rollingUpdate: { maxSurge: 1, maxUnavailable: "50%" },
};

export function platformHelmFullname(options = {}) {
  const fullnameOverride = options.fullnameOverride ?? "";
  if (fullnameOverride) {
    return helmDnsName(fullnameOverride);
  }

  const chartName = helmDnsName(options.nameOverride || options.chartName || platformHelmChartName);
  return helmDnsName(`${options.releaseName || platformHelmReleaseName}-${chartName}`);
}

export function platformHelmComponentName(componentName, options = {}) {
  return helmDnsName(`${platformHelmFullname(options)}-${componentName}`);
}

export function platformHelmPreviewPostgresName(options = {}) {
  return helmDnsName(`${platformHelmFullname(options)}-preview-postgres`);
}

function platformApiInternalOrigin() {
  return `http://${platformHelmComponentName("platform-api")}:8080`;
}

function helmDnsName(value) {
  return String(value).slice(0, 63).replace(/-+$/u, "");
}

// DOKS-only health wiring. Workers expose no public HTTP port, but the
// worker runs an in-process health server (/health/live + /health/ready) that
// only binds after full boot (heartbeat + runner loops), so probing it makes a
// boot-crashing worker fail the Helm rollout instead of silently passing.
// Readiness gates the rollout on /health/ready; the startup probe holds
// liveness off /health/live for up to 5 minutes of boot before liveness takes
// over, so a slow (but healthy) boot is never killed mid-start.
const doksHealthProbeByComponent = {
  "platform-worker": {
    port: 8080,
    readinessPath: "/health/ready",
  },
};

// The base chart's liveness probe defaults to whatever
// path readiness uses (see the `livenessPath` fallback in _helpers.tpl),
// which puts platform-api's liveness on the DB-aware /health/ready check with
// Kubernetes' default 1s timeout / 10s period / 3-failure threshold. A live
// preview namespace (chase-sets-pr-4766) proved this kills healthy pods
// (Exit Code 137, kubelet "failed liveness probe ... /health/ready") under
// nothing worse than brief DB or event-loop pressure, breaking that PR's own
// Stripe money smoke step with 502/503s. Readiness must stay strict on
// /health/ready so traffic gating is unchanged; liveness must instead test
// process life via the DB-free /health/live endpoint with a tolerant ~60s
// failure window, so only a genuinely hung process gets restarted.
//
// Only components verified (by reading their server source) to actually
// serve /health/live get tolerant liveness: platform-api (createHealthRoutes
// in infrastructure/platform-runtime/health.ts, mounted at /health) and
// platform-worker (deployables/platform-worker/src/main.ts).
//
// startupPath stays scoped to platform-api/platform-worker: it exists to hold
// liveness off during their heavier event-store-catch-up boot and (per the
// decoupling in _helpers.tpl) is intentionally independent of which
// components opt into tolerant liveness.
const tolerantLivenessPath = "/health/live";
const tolerantLivenessProbe = {
  periodSeconds: 10,
  timeoutSeconds: 5,
  failureThreshold: 6,
};
const componentsWithStartupProbe = new Set(["platform-api", "platform-worker"]);
const componentsWithTolerantLiveness = new Set(["platform-api", "platform-worker"]);

// platform-api readiness probes the DB-aware /health/ready (SELECT 1 on
// the control pool). Kubernetes' default 1s probe timeout is too tight for a
// DB-touching check: under battery load the readiness query cannot acquire a
// pooled connection within 1s, both replicas flap to 503, and the whole API is
// ejected from its Service endpoints. Relax the timeout to 3s while keeping the
// period (10s) and failure threshold (3) unchanged, so a genuinely unreachable
// DB still goes NotReady within ~30s (3 failures x 10s period) — readiness
// stays strict and traffic-gating is preserved. Liveness is deliberately
// untouched (it correctly probes the DB-free /health/live).
const readinessProbeTuning = {
  timeoutSeconds: 3,
  periodSeconds: 10,
  failureThreshold: 3,
};
const componentsWithReadinessTuning = new Set(["platform-api"]);

function readPlatformRuntimeValues(rootDir) {
  const runtimeValuesPath = path.join(rootDir, runtimeValuesRelativePath);
  const runtimeValues = JSON.parse(readFileSync(runtimeValuesPath, "utf8"));
  if (runtimeValues.schemaVersion !== "platform-runtime-values/v1") {
    throw new Error(`${runtimeValuesRelativePath} must use schemaVersion platform-runtime-values/v1.`);
  }
  return runtimeValues;
}

export function buildPlatformHelmValues(options = {}) {
  const rootDir = path.resolve(options.repoRoot ?? repoRoot);
  const runtimeValues = readPlatformRuntimeValues(rootDir);

  const {
    schemaVersion: _schemaVersion,
    productionEnvOverrides: _productionEnvOverrides,
    productionEbayEnv,
    productionPrepaidBalanceEnv,
    productionWalletFundingEnv,
    stagingEbayEnv,
    stagingListingPhotoEnv,
    stagingPrepaidBalanceEnv,
    stagingApiEnv,
    stagingComponents: _stagingComponents,
    productionComponents: _productionComponents,
    ...values
  } = runtimeValues;
  const components = Object.fromEntries(
    Object.entries(values.components ?? {}).map(([name, component]) => [
      name,
      {
        ...component,
        managedPostgresCa: componentUsesDatabaseSecret(component, name),
        topologySpreadConstraints: [],
      },
    ]),
  );
  if (options.deploymentEnvironment === "production" || options.deploymentEnvironment === "preview") {
    // Preview releases run category and search only; production also hands the host the picker, its
    // jobs and its shared groups, which the host schedules itself and lets rest, as in staging.
    const hostEnv = [
      ...doksWorkerCategoryHostEnv,
      ...doksWorkerSearchHostEnv,
      ...(options.deploymentEnvironment === "production"
        ? [
            ...doksWorkerPickerHostEnv,
            ...doksProductionWorkerNativeGroupsEnv,
            { name: "WORKER_NATIVE_JOBS", value: doksProductionNativeJobs.join(",") },
            ...doksWorkerNativeIdleCheckEnv,
            ...doksWorkerNativeSchedulerEnv,
            ...doksWorkerNativeTurnsEnv,
            ...doksWorkerNativeJobScheduleEnv,
          ]
        : []),
    ];
    components["platform-worker"] = {
      ...components["platform-worker"],
      env: [
        ...(components["platform-worker"].env ?? []).filter(
          (entry) => !hostEnv.some((hostEntry) => hostEntry.name === entry.name),
        ),
        ...hostEnv,
      ],
    };
  }
  if (options.deploymentEnvironment === "production") {
    // The API connects real eBay accounts and the worker keeps their access current, so both carry
    // the consent address and the switch beside the application keys every environment names.
    // Both also say from one list whether added money is held as Prepaid Balance. Only the API takes such money, so only
    // it is told who may add some. A release fills those values in from repository variables.
    const shared = [...productionEbayEnv, ...productionPrepaidBalanceEnv];
    const own = { "platform-api": [...shared, ...productionWalletFundingEnv], "platform-worker": shared };
    for (const [name, env] of Object.entries(own)) {
      components[name] = { ...components[name], env: [...(components[name].env ?? []), ...env] };
    }
  }
  if (options.deploymentEnvironment === "staging") {
    // The API connects eBay test accounts and the worker keeps their access current, so both
    // carry the same Sandbox application.
    // Both also hold money added by card as Prepaid Balance, from one list so they never differ.
    // Both keep the photos of listings, and the evidence files of returns and support cases, in staging's Catalog
    // bucket, as production's do by themselves.
    const apiEnv = [...stagingEbayEnv, ...stagingListingPhotoEnv, ...stagingPrepaidBalanceEnv, ...stagingApiEnv];
    components["platform-api"] = {
      ...components["platform-api"],
      env: [
        ...(components["platform-api"].env ?? []).filter(
          (entry) => !apiEnv.some((override) => override.name === entry.name),
        ),
        ...apiEnv,
      ],
    };
    components["platform-worker"] = {
      ...components["platform-worker"],
      env: [
        ...(components["platform-worker"].env ?? []).filter(
          (entry) =>
            ![
              ...stagingEbayEnv,
              ...stagingListingPhotoEnv,
              ...stagingPrepaidBalanceEnv,
              ...doksStagingWorkerAllocatorEnv,
              ...doksStagingWorkerScalerEnv,
              ...doksWorkerCategoryHostEnv,
              ...doksWorkerSearchHostEnv,
              ...doksWorkerPickerHostEnv,
              ...doksStagingWorkerNativeGroupsEnv,
            ].some((stagingEntry) => stagingEntry.name === entry.name),
        ),
        ...stagingEbayEnv,
        ...stagingListingPhotoEnv,
        ...stagingPrepaidBalanceEnv,
        ...doksStagingWorkerAllocatorEnv,
        ...doksStagingWorkerScalerEnv,
        ...doksWorkerCategoryHostEnv,
        ...doksWorkerSearchHostEnv,
        ...doksWorkerPickerHostEnv,
        ...doksStagingWorkerNativeGroupsEnv,
      ],
    };
  }
  const digest = options.managedPostgresCaSha256 ?? "";
  if (digest && !/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error("managedPostgresCaSha256 must be a lowercase SHA-256 digest.");
  }
  return {
    ...values,
    global: {
      ...values.global,
      managedPostgresCaSha256: digest,
    },
    components,
  };
}

// The components only one environment deploys (the Corten admin, marketplace and public apps), as
// runtime-values.json declares them. Their secret keys belong in that environment's runtime Secret.
export function platformEnvironmentComponents(environment, options = {}) {
  const runtimeValues = readPlatformRuntimeValues(path.resolve(options.repoRoot ?? repoRoot));
  if (environment === "staging") return runtimeValues.stagingComponents ?? {};
  if (environment === "production") return runtimeValues.productionComponents ?? {};
  return {};
}

export function isDatabaseSecretKey(value) {
  return (
    value === "DATABASE_URL" ||
    value === "PLATFORM_CONTROL_DATABASE_URL" ||
    value === "BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL" ||
    value === "PLATFORM_WORK_SIGNAL_DATABASE_URL" ||
    value === platformWorkSignalScalerDatabaseUrlKey ||
    /^(?:BOOTSTRAP_)?DATABASE_URL_[A-Z0-9_]+(?:_WAITER)?$/.test(value) ||
    /^WORKER_LISTENER_DATABASE_URL_[A-Z0-9_]+$/.test(value)
  );
}

export function componentUsesDatabaseSecret(component, name = "component") {
  if (!component || !["service", "worker", "job"].includes(component.kind) || !Array.isArray(component.env)) {
    throw new Error(`Component '${name}' has an unsupported Kubernetes composer shape.`);
  }
  return component.env.some((entry) => entry?.secret === true && isDatabaseSecretKey(entry.secretKey ?? entry.name));
}

/*
 * The checked-in runtime values above are the canonical DOKS topology. They
 * deliberately sever Helm generation from the retired application Terraform
 * resource while retaining reviewable runtime defaults in source control.
 */

export function renderPlatformHelmValues(options = {}) {
  return `${renderYaml(buildPlatformHelmValues(options))}\n`
    .replace(
      `      activeDeadlineSeconds: ${bootstrapHookActiveDeadlineSeconds}\n`,
      [
        "      # Fail the hook inside Helm's 15m rollout timeout so atomic rollback sees a Kubernetes Job failure instead of a generic Helm condition timeout.",
        `      activeDeadlineSeconds: ${bootstrapHookActiveDeadlineSeconds}`,
      ].join("\n") + "\n",
    )
    .replace(
      `        timeoutSeconds: ${bootstrapQuiesceTimeoutSeconds}\n        commandTimeoutSeconds: ${bootstrapCommandTimeoutSeconds}\n`,
      [
        "        # Keep 45s drain + 780s bootstrap command + 5s kill grace + 45s restore below the hook deadline.",
        `        timeoutSeconds: ${bootstrapQuiesceTimeoutSeconds}`,
        `        commandTimeoutSeconds: ${bootstrapCommandTimeoutSeconds}`,
      ].join("\n") + "\n",
    )
    .replaceAll(
      "    topologySpreadConstraints: []\n",
      [
        "    # Optional pod spread; each entry renders with this component's selectorLabels as its labelSelector.",
        "    topologySpreadConstraints: []",
      ].join("\n") + "\n",
    );
}

// The Job outlives its success, so that the deployment can read what the native schema bootstrap found
// (tellNativeSchemaLook). The next release deletes it.
const nativeSchemaLookBootstrap = {
  envOverrides: { CHASE_SETS_NATIVE_SCHEMA_LOOK: "true" },
  job: { ttlSecondsAfterFinished: 3_600, hook: { deletePolicy: ["before-hook-creation"] } },
};

// In previews and staging the Job does without TypeScript all that it did with it
// (deployables/platform-api/native/README.md, "All that a release does in the databases"). The time to end covers the
// tries to let the worker come back.
const nativeBootstrap = {
  terminationGracePeriodSeconds: 90,
  job: {
    nativeCommand: "/usr/local/bin/chase-sets-platform-api bootstrap /usr/local/share/chase-sets/schema.json",
  },
};

// Taking `...nativeBootstrap.job` out gives staging's Job back to TypeScript. The settings are for that day alone: the
// native schema bootstrap goes first then
// (infrastructure/bounded-context-runtime/native-schema-bootstrap/README.md#going-first), and the native seed goes after
// the TypeScript seeds and tells what they missed.
const nativeStagingBootstrap = {
  ...nativeBootstrap,
  job: { ...nativeSchemaLookBootstrap.job, ...nativeBootstrap.job },
  envOverrides: {
    CHASE_SETS_NATIVE_SCHEMA_APPLY: "true",
    ...nativeSchemaLookBootstrap.envOverrides,
    CHASE_SETS_NATIVE_SEED: "true",
  },
};

export function buildPlatformHelmStagingValues(options = {}) {
  const stagingApiValues = buildPlatformHelmValues({
    repoRoot: options.repoRoot,
    deploymentEnvironment: "staging",
  });
  return {
    generatedBy,
    doksIngress: buildDoksIngressValues({ env: options.env }),
    components: {
      ...readPlatformRuntimeValues(path.resolve(options.repoRoot ?? repoRoot)).stagingComponents,
      "platform-api": {
        ...doksStagingApiOverrides,
        env: stagingApiValues.components["platform-api"].env,
      },
      "platform-worker": {
        autoscaling: doksStagingWorkerScalerAutoscaling,
        resources: doksStagingWorkerResources,
        nodeSelector: doksStagingWorkerNodeSelector,
        strategy: doksStagingWorkerStrategy,
        terminationGracePeriodSeconds: doksWorkerTerminationGracePeriodSeconds,
        // Helm replaces lists, so the overlay carries the whole worker env with the scaler value.
        env: stagingApiValues.components["platform-worker"].env,
        envOverrides: doksStagingWorkerEnvOverrides,
      },
      "platform-bootstrap": nativeStagingBootstrap,
    },
  };
}

// Production runs two 2 vCPU / 4 GiB runtime nodes (1900m CPU / 3074892Ki
// memory allocatable each). Every app pod was previously BestEffort, so the
// scheduler had nothing to balance and the 58056846 cutover stacked all five
// on runtime-37p95u: public-web and platform-worker never reached Ready and
// cert-manager-webhook and ingress-nginx were restarted under the pressure
// (Platform Deploy 35559759563). These requests reserve a real share of a
// node, and the limits stay above them (Burstable) so a traffic burst can
// still take a whole vCPU. The memory requests are what each of the two uses
// when it is busy: a pod above its request is the first to go when its node
// runs out. The API and the three Corten apps still fit on one node beside
// ingress-nginx, cert-manager and the observability collectors; the worker
// then waits for the second node. Requests are the only number the scheduler
// reads; the API's limits keep the same 1 vCPU / 1 GiB envelope the staging
// API started on.
// platform-bootstrap is a short pre-rollout hook and deliberately has none.
const productionAppComponentRequests = {
  "platform-api": { cpu: "250m", memory: "768Mi" },
  "platform-worker": { cpu: "200m", memory: "1Gi" },
};

// The worker used 853 MiB, with a peak of 898 MiB, while a bulk promotion ran on 2026-12-30, so 1 GiB left it too
// little room. Node sizes its heap by the limit: 560 MiB at 1 GiB and 864 MiB here.
// A node has about 1900 MiB available beside everything but the API and the worker, so one that grows to this limit
// still leaves it some; at 2 GiB it would not.
// At a limit of 1 CPU the worker was throttled in 108 of 200 periods during a promotion on 2026-12-31, while 0.85 of its
// node's 2 CPUs were idle. The API requests more than the worker, so it still gets its share when both are busy.
const productionAppComponentLimits = {
  "platform-api": { cpu: "1", memory: "1Gi" },
  "platform-worker": { cpu: "1500m", memory: "1536Mi" },
};

/** 1 projection + 1 operations + 3 job + 1 inventory-import + 1 outbound + 1 dispatch + 1 scheduled + 2 wake = 11. */
export const doksProductionWorkerEnvOverrides = { ...workerJobRunnerSlots, DATABASE_POOL_MAX: "11" };

// Every worker reads the offer lifecycle events; admission still refuses while an older one could run.
const productionApiEnvOverrides = {
  CHASE_SETS_OFFER_LIFECYCLE_OPEN: "true",
  // Sellers can buy real labels for their TCGplayer and eBay orders. Only the API sells them (postage-operations.md).
  CHASE_SETS_LIVE_CHANNEL_LABELS_ENABLED: "true",
  SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON: supportPhotoAccessAuthority("production"),
};

// The API and the worker take most of a node's memory when both are busy, so they never share one. The worker gives way:
// with the lower priority it leaves, or waits, whenever the API has no other place, and its work goes on later. It
// never pushes out anything itself. A new API pod prefers the node of the one it replaces, so that the other node
// stays free for the worker during a release.
const productionNodePlacement = {
  "platform-api": { nodePlacement: { near: ["platform-api"] } },
  "platform-worker": {
    nodePlacement: { neverBeside: ["platform-api"] },
    priorityClass: {
      value: -10,
      preemptionPolicy: "Never",
      description: "Gives way to the platform's pods that answer requests.",
    },
    // A second worker beside the first would need the API's node, so the old one ends first.
    strategy: { type: "Recreate" },
  },
};

export function buildPlatformHelmProductionValues(options = {}) {
  const rootDir = path.resolve(options.repoRoot ?? repoRoot);
  const { productionEnvOverrides, productionComponents } = readPlatformRuntimeValues(rootDir);
  // Helm replaces lists, so the overlay carries each whole env: the API's with production's eBay entries,
  // and the worker's with those and the native host's.
  const { components } = buildPlatformHelmValues({ repoRoot: rootDir, deploymentEnvironment: "production" });
  const productionApi = {
    env: components["platform-api"].env,
    envOverrides: productionApiEnvOverrides,
    ...nativeApiProductionHost,
  };
  const productionWorker = {
    terminationGracePeriodSeconds: doksWorkerTerminationGracePeriodSeconds,
    env: components["platform-worker"].env,
    envOverrides: doksProductionWorkerEnvOverrides,
  };

  return {
    generatedBy,
    global: {
      envOverrides: productionEnvOverrides,
    },
    observability: {
      environment: "production",
      clusterName: "chase-sets-production-doks",
      exporter: {
        endpoint: `https://otel.${productionEnvironmentZone}`,
      },
    },
    components: {
      // The Corten admin, marketplace and public apps, which serve admin.chasesets.com, marketplace.chasesets.com,
      // and chasesets.com with www.chasesets.com.
      ...productionComponents,
      "platform-bootstrap": nativeSchemaLookBootstrap,
      ...Object.fromEntries(
        Object.entries(productionAppComponentRequests).map(([name, requests]) => [
          name,
          {
            resources: { requests, limits: productionAppComponentLimits[name] },
            ...productionNodePlacement[name],
            ...(name === "platform-api" ? productionApi : {}),
            ...(name === "platform-worker" ? productionWorker : {}),
          },
        ]),
      ),
    },
  };
}

export function renderPlatformHelmProductionValues(options = {}) {
  return `${renderYaml(buildPlatformHelmProductionValues(options))}\n`;
}

const previewApiEnvOverrides = {
  // As on staging and production, so that a preview's smoke can pause an Offer. Admission refuses until the workers of
  // the preview read those events.
  CHASE_SETS_OFFER_LIFECYCLE_OPEN: "true",
};

export function buildPlatformHelmPreviewValues(options = {}) {
  const previewWorker = {
    terminationGracePeriodSeconds: doksWorkerTerminationGracePeriodSeconds,
    // Helm replaces lists, so the overlay carries the whole worker env with the native host's entries.
    env: buildPlatformHelmValues({ repoRoot: options.repoRoot, deploymentEnvironment: "preview" }).components[
      "platform-worker"
    ].env,
  };
  // A preview's worker would refuse to start without them too.
  const previewGroups = previewWorker.env.find(({ name }) => name === "WORKER_NATIVE_PROJECTION_GROUPS")?.value ?? "";
  listedNativeGroups(previewGroups.split(",").filter(Boolean));
  return {
    global: {
      previewStackColocation: true,
      // Previews share nodes. The autoscaler may not empty one by moving a running stack, whose database is disposable.
      podAnnotations: { "cluster-autoscaler.kubernetes.io/safe-to-evict": "false" },
    },
    components: Object.fromEntries(
      Object.keys(previewMeasuredMemoryBytes)
        .filter((name) => name !== "previewPostgres")
        .map((name) => [
          name,
          {
            resources: previewResources(name),
            ...(name === "platform-api" ? { envOverrides: previewApiEnvOverrides, ...nativeApiPreviewHost } : {}),
            ...(name === "platform-worker" ? previewWorker : {}),
            ...(name === "platform-bootstrap" ? nativeBootstrap : {}),
          },
        ]),
    ),
    previewPostgres: {
      // Keep the disposable preview database on the verified pgvector mirror without changing the shared values.
      image: {
        repository: "ghcr.io/chase-sets/ci-mirror-pgvector-18",
        tag: "pg18@sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782",
      },
      resources: previewResources("previewPostgres"),
    },
  };
}

export function renderPlatformHelmPreviewValues(options = {}) {
  return `# Generated by ${generatedBy}; D5-R census run 43338035023/1 (N), 39197807235/1 (H), retained report floors (L).\n${renderYaml(buildPlatformHelmPreviewValues(options))}\n`;
}

export function renderPlatformHelmStagingValues() {
  return `${renderYaml(buildPlatformHelmStagingValues())}\n`.replace(
    "  platform-worker:\n",
    [
      "  platform-worker:",
      "    # Keep one warm worker for health and deploy continuity; KEDA adds a second when eligible wake intents accumulate.",
      "    # Two is what the larger node holds beside both API pods; a worker without room there is evicted mid-run.",
    ].join("\n") + "\n",
  );
}

// The Corten admin serves admin.staging and admin.chasesets.com. Rolling back is reverting to an earlier release
// (docs/runbooks/staging-admin-app.md, docs/runbooks/production-admin-app.md).
export const adminApp = "admin-corten";

// The Corten marketplace serves marketplace.staging, the staging root and marketplace.chasesets.com. There is no
// variable to choose marketplace-web: rolling back is reverting to an earlier release
// (docs/runbooks/staging-marketplace-app.md, docs/runbooks/production-marketplace-app.md).
export const marketplaceApp = "marketplace-corten";

// The Corten public app serves www.staging, chasesets.com and www.chasesets.com. There is no variable to choose
// public-web: rolling back is reverting to an earlier release (docs/runbooks/staging-public-app.md,
// docs/runbooks/production-public-app.md).
export const publicApp = "public-corten";

export function buildDoksIngressValues(options = {}) {
  const env = options.env ?? {};
  const environment = options.environment ?? "staging";
  if (!["staging", "production"].includes(environment)) {
    throw new Error('DOKS ingress environment must be either "staging" or "production".');
  }

  const production = environment === "production";
  const targetVariable = production ? "PRODUCTION_DOKS_INGRESS_TARGET" : "DOKS_INGRESS_TARGET";
  const target = String(env[targetVariable] ?? "").trim();

  const enabled = target !== "";
  const marketplacePublicEnabled = env.PRODUCTION_MARKETPLACE_PUBLIC_ENABLED === "true";
  const marketplaceServed = marketplacePublicEnabled || env.PRODUCTION_MARKETPLACE_SERVED === "true";
  const hosts = enabled
    ? production
      ? buildProductionDoksIngressHosts({
          marketplaceServed,
          adminService: adminApp,
          marketplaceService: marketplaceApp,
          publicService: publicApp,
        })
      : buildDoksIngressHosts(stagingEnvironmentZone, "live", {
          apexService: marketplaceApp,
          wwwService: publicApp,
          marketplaceService: marketplaceApp,
          adminService: adminApp,
        })
    : [];
  if (enabled && !production) {
    hosts.push({
      host: `admin-corten.${stagingEnvironmentZone}`,
      paths: doksIngressPaths("admin-corten"),
    });
    // The Corten marketplace's own host, beside marketplace.staging.
    hosts.push({
      host: `marketplace-corten.${stagingEnvironmentZone}`,
      paths: doksIngressPaths("marketplace-corten"),
    });
    // The Corten public app's own host, beside www.staging.
    hosts.push({
      host: `public-corten.${stagingEnvironmentZone}`,
      paths: doksIngressPaths("public-corten"),
    });
  }
  const certificateDnsNames = production ? hosts.map((host) => host.host) : [];

  return {
    enabled,
    className: doksIngressClassName,
    // Production uses one explicit DNS-01 Certificate containing both the
    // shadow and live names. Its Ingress must not also ask ingress-shim to
    // create a competing Certificate for the same Secret.
    clusterIssuer: production ? "" : doksIngressClusterIssuer,
    annotations: {},
    tls: {
      enabled: true,
      secretName: doksIngressTlsSecretName,
      certificate: {
        enabled: production && enabled,
        clusterIssuer: production ? doksIngressClusterIssuer : "",
        dnsNames: certificateDnsNames,
      },
    },
    hosts,
  };
}

export function buildPreviewDoksIngressValues(options = {}) {
  const previewIdentifier = String(options.previewIdentifier ?? options.env?.PREVIEW_IDENTIFIER ?? "").trim();
  // Two disposable identifier shapes share the preview ingress path and the
  // one *.preview.chasesets.com wildcard: PR previews (pr-<number>) and
  // ephemeral verification runs (gate-<run-id>-<run-attempt>), which keep their
  // chase-sets-verify-* namespace while using the gate-* host label. Both stay
  // single-label hostnames (see buildPreviewDoksIngressHosts), so the shared
  // wildcard certificate covers every host of both kinds.
  if (!/^(?:pr-[0-9]+|gate-[0-9]+-[0-9]+)$/.test(previewIdentifier)) {
    throw new Error("Preview DOKS ingress requires a preview identifier like pr-123 or gate-<run>-<attempt>.");
  }

  return {
    enabled: true,
    className: doksIngressClassName,
    // Previews reference the shared *.preview.chasesets.com wildcard secret
    // (copied into this namespace before the Helm deploy runs; see
    // copyPreviewWildcardTlsSecret in platform-kubernetes-deployment.mjs)
    // instead of requesting a per-PR certificate, so no cert-manager
    // cluster-issuer annotation belongs on this Ingress: a high-throughput PR
    // day issuing one certificate per namespace exhausted Let's Encrypt's
    // 50-certificates-per-168h quota and blocked every PR.
    clusterIssuer: "",
    annotations: {},
    tls: {
      enabled: true,
      secretName: previewWildcardTlsSecretName,
      certificate: {
        enabled: false,
        clusterIssuer: "",
        dnsNames: [],
      },
    },
    hosts: buildPreviewDoksIngressHosts(previewIdentifier),
  };
}

function buildDoksIngressHosts(environmentZone, hostMode, options = {}) {
  const apexService = options.apexService ?? publicApp;
  const wwwService = options.wwwService ?? publicApp;
  const marketplaceService = options.marketplaceService ?? marketplaceApp;
  const adminService = options.adminService ?? adminApp;
  const hosts =
    hostMode === "live"
      ? {
          apex: environmentZone,
          www: `www.${environmentZone}`,
          marketplace: `marketplace.${environmentZone}`,
          admin: `admin.${environmentZone}`,
        }
      : {
          apex: `doks.${environmentZone}`,
          www: `www.doks.${environmentZone}`,
          marketplace: `marketplace.doks.${environmentZone}`,
          admin: `admin.doks.${environmentZone}`,
        };

  return [
    {
      host: hosts.apex,
      paths: doksIngressPaths(apexService),
    },
    {
      host: hosts.www,
      paths: doksIngressPaths(wwwService),
    },
    {
      host: hosts.marketplace,
      paths: doksIngressPaths(marketplaceService),
    },
    {
      host: hosts.admin,
      paths: doksIngressPaths(adminService),
    },
  ];
}

function buildProductionDoksIngressHosts(options = {}) {
  const includeMarketplace = options.marketplaceServed === true;
  const buildHostSet = (hostMode) =>
    // The production apex and www are both public hosts, so one app serves them both.
    buildDoksIngressHosts(productionEnvironmentZone, hostMode, {
      apexService: options.publicService,
      wwwService: options.publicService,
      adminService: options.adminService,
      marketplaceService: options.marketplaceService,
    }).filter((host) => includeMarketplace || !host.host.startsWith("marketplace."));

  return buildHostSet("live");
}

// Single-level preview hostnames: `pr-<n>`, `pr-<n>-marketplace`, and
// `pr-<n>-admin` are each exactly one label under preview.chasesets.com, so
// the single shared `*.preview.chasesets.com` wildcard certificate covers
// every preview's every app host. The retired two-label shape
// (`marketplace.pr-<n>.preview...`, `admin.pr-<n>.preview...`) required a
// fresh per-PR certificate because a wildcard only matches one label.
// No marketplace app runs in a preview: the Corten marketplace is covered by its PR browser tests and staging's
// smoke. `pr-<n>-marketplace` stays as the preview's API origin, routed wholly to platform-api, because the
// provider webhooks, the Stripe and Auth base URLs and cleanup all name it.
// No public app runs in a preview either: the Corten public app is covered by its PR browser tests and staging's
// smoke. `pr-<n>` stays as the preview's public origin (CHASE_SETS_PUBLIC_ORIGIN, its certificate and cleanup name
// it), routed wholly to platform-api.
// No admin app runs in a preview either: the Corten admin is covered by its PR browser tests and staging's smoke.
// `pr-<n>-admin` stays as the preview's admin origin, routed wholly to platform-api.
function buildPreviewDoksIngressHosts(previewIdentifier) {
  return [
    {
      host: `${previewIdentifier}.${previewEnvironmentZone}`,
      paths: doksIngressPaths("platform-api"),
    },
    {
      host: `${previewIdentifier}-marketplace.${previewEnvironmentZone}`,
      paths: doksIngressPaths("platform-api"),
    },
    {
      host: `${previewIdentifier}-admin.${previewEnvironmentZone}`,
      paths: doksIngressPaths("platform-api"),
    },
  ];
}

function doksIngressPaths(rootService) {
  return [
    ...platformApiIngressPrefixes.map((pathPrefix) => ({ path: pathPrefix, service: "platform-api" })),
    { path: "/", service: rootService },
  ];
}

export function syncPlatformHelmValues(options = {}) {
  const rootDir = path.resolve(options.repoRoot ?? repoRoot);
  const generatedFiles = [
    {
      relativePath: chartValuesRelativePath,
      content: renderPlatformHelmValues({ repoRoot: rootDir }),
    },
    {
      relativePath: chartStagingValuesRelativePath,
      content: renderPlatformHelmStagingValues(),
    },
    {
      relativePath: chartProductionValuesRelativePath,
      content: renderPlatformHelmProductionValues({ repoRoot: rootDir }),
    },
    {
      relativePath: chartPreviewValuesRelativePath,
      content: renderPlatformHelmPreviewValues({ repoRoot: rootDir }),
    },
  ];

  if (options.check) {
    for (const generatedFile of generatedFiles) {
      const outputPath = path.join(rootDir, generatedFile.relativePath);
      if (!existsSync(outputPath)) {
        throw new Error(`${normalizeRelative(outputPath, rootDir)} is missing`);
      }
      const currentContent = readFileSync(outputPath, "utf8");
      if (currentContent !== generatedFile.content) {
        throw new Error(`${normalizeRelative(outputPath, rootDir)} is stale; run ${generatedBy}`);
      }
    }
    return { checked: true };
  }

  for (const generatedFile of generatedFiles) {
    writeFileSync(path.join(rootDir, generatedFile.relativePath), generatedFile.content, "utf8");
  }
  return { checked: false };
}

export function renderYaml(value, indent = 0) {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "[]";
    }
    return value
      .map((entry) => {
        if (isPlainObject(entry)) {
          const rendered = renderYaml(entry, indent + 2);
          const [firstLine, ...rest] = rendered.split("\n");
          return `${" ".repeat(indent)}- ${firstLine.trimStart()}${rest.length > 0 ? `\n${rest.join("\n")}` : ""}`;
        }
        return `${" ".repeat(indent)}- ${yamlScalar(entry)}`;
      })
      .join("\n");
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return "{}";
    }
    return entries
      .map(([key, entry]) => {
        if (Array.isArray(entry)) {
          if (entry.length === 0) {
            return `${" ".repeat(indent)}${key}: []`;
          }
          return `${" ".repeat(indent)}${key}:\n${renderYaml(entry, indent + 2)}`;
        }
        if (isPlainObject(entry)) {
          if (Object.keys(entry).length === 0) {
            return `${" ".repeat(indent)}${key}: {}`;
          }
          return `${" ".repeat(indent)}${key}:\n${renderYaml(entry, indent + 2)}`;
        }
        return `${" ".repeat(indent)}${key}: ${yamlScalar(entry)}`;
      })
      .join("\n");
  }

  return yamlScalar(value);
}

function yamlScalar(value) {
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }

  return JSON.stringify(String(value));
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseArgs(args) {
  if (args.length === 0) {
    return { check: false };
  }

  if (args.length === 1 && args[0] === "--check") {
    return { check: true };
  }

  throw new Error(`Usage: ${generatedBy} [--check]`);
}

function main() {
  const args = process.argv.slice(2);
  const result = syncPlatformHelmValues(parseArgs(args));
  console.log(result.checked ? "Platform Helm values are current." : "Platform Helm values generated.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
