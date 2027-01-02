import type { ScheduledJobDeclaration } from "@chase-sets/bounded-context-module";
import {
  ebayCardOriginsWaitingSql,
  ebayListingChecksWaitingSql,
  ebayListingLabelsWaitingSql,
  ebayListingPhotosWaitingSql,
  ebayListingStockWaitingSql,
  outboundWorkWaitingSql,
  parseChannelCredentialKeyring,
  parseEbayOAuthConfiguration,
  type ChannelCredentialKeyring,
  type EbayOAuthConfiguration,
} from "@chase-sets/channels/server";
import { searchEmbeddingWaitingSql } from "@chase-sets/discovery/server";
import { normalizePrivateKey, readServiceAccountCredentials } from "@chase-sets/google-merchant/auth";
import { loadGoogleMerchantConfig } from "@chase-sets/google-merchant/config";
import type { MobileMessagingConfig, NotificationEmailConfig } from "@chase-sets/notifications/server";
import type { SupportEvidenceCleanupCapability } from "@chase-sets/platform-operations/server";
import type { PlatformCatalogAssetStorageConfig } from "@chase-sets/platform-runtime/config-schema";
import { createPrivateKey } from "node:crypto";

/**
 * The scheduled jobs the native host can run in place of their TypeScript
 * runners, by runner name: the context each works on, any further ones, and the
 * worker setting that holds its interval or, where the interval is fixed, the
 * interval itself. The host's registry is native/src/projections/jobs.rs. A job
 * due every second also has the query that finds a row while anything waits for
 * it: the worker asks it before it takes the host. A job that addresses people
 * also names the worker setting that lists them, and one that acts on nothing from before
 * a time the setting with that time, without which it does not run. One that asks Stripe is served
 * only beside the account the worker itself moves money on, one that asks EasyPost
 * only beside the account the worker buys labels on, one that asks Voyage only beside
 * the account the worker embeds with, one that queues work for Google only with what
 * the worker would queue, one that asks Google only beside the merchant account the
 * worker syncs with, and one that sends notifications only once the host knows how the
 * worker sends email. The one that asks Catalog's providers comes with every stop an
 * operator can set on asking them. The one that promotes their records comes with every stop on
 * that, and is served only beside the bucket the worker keeps the cards' pictures in. The one that settles wallet fundings comes with whether
 * this worker holds added funds as Prepaid Balance. One that deletes evidence files is served only beside
 * what allows the worker to delete them and the bucket they are in. One that works with
 * sellers' eBay accounts comes with the worker's application at eBay and its keyring, or
 * with word that it has none; the one that gives eBay listings custom labels comes with
 * whether sellers may ask for them too. Any other that waits
 * on a server outside our databases says that it asks outside. One that looks for
 * something wrong acts only when it finds it, so its pass is then a warning. One that counts
 * what waits for a person warns of it on its own, whatever else its pass did. A long one
 * works through many products, cards or connections one at a time, for seconds where the
 * others take milliseconds. One that keeps its contexts open holds a session on each
 * until its pass ends, where the others that share the projections' admission open one
 * further context at a time. A lane of durable work has its TypeScript runner's name,
 * `job:<workflow>.lane-<n>`, is long and due every second, and asks `durableLaneWork`, or its
 * own context's question if its work is in no table of durable jobs; one that says `lane`
 * instead has a name of its own and stands in for its workflow's only lane.
 *
 * Both runtimes take the lease `job:<name>`, so while a job moves between them only one
 * of them works at a time. A scheduled one also claims the same schedule row, so only one
 * runs it for each interval; the TypeScript runner of a lane, of a dispatcher or of the
 * revocation recovery claims none. A job that says `lane` is the exception: its lease is
 * another than its TypeScript runner's, and each row is claimed on its own.
 *
 * A job that is `standalone` has no TypeScript runner in any worker: it runs wherever it is
 * listed, and handing it back stops it.
 */
/** One context's `<context>.notification-dispatcher`: sends what its outbox holds. */
function notificationDispatcher<
  const Target extends string,
  const Further extends readonly string[] = readonly ["notifications", "customer-feedback"],
>(targetContextName: Target, furtherContextNames?: Further) {
  return Object.freeze({
    targetContextName,
    // The feed with its preferences, and the cases follow-ups are about.
    furtherContextNames: Object.freeze(furtherContextNames ?? ["notifications", "customer-feedback"]) as Further,
    intervalMs: 1_000,
    // A pending row out of attempts is one the claim never takes, so it must not ask for a pass.
    pendingSql:
      "SELECT 1 FROM notification_outbox WHERE (status = 'pending' AND next_attempt_at <= clock_timestamp()" +
      " AND attempt_count < max_attempts)" +
      " OR (status = 'sending' AND claimed_until <= clock_timestamp()) LIMIT 1",
    sends: true,
  });
}

/** Deletes what one context's realtime outbox no longer keeps, in the place of the platform API's own timer. */
function realtimeOutboxCleanup<const Target extends string>(targetContextName: Target) {
  return Object.freeze({ targetContextName, intervalMs: 60_000, long: true, standalone: true });
}

/**
 * What a lane of durable work asks before it takes the host: whether its claim would find a
 * job of `kinds`, or a unit of a job of `units.kinds`. That is one that waits, one whose
 * worker stopped renewing it, or one the lane itself parked at the end of its last pass, which
 * only a lane of this name goes on with. A job out of attempts counts, since a pass fails it.
 * With `units.backoff`, a job under way does not count while one of its units waits to be tried
 * again, as the claim takes none of its units until then.
 * `also` are the lane's further questions, each a SELECT, for work it finds outside its tables.
 */
export function durableLaneWork(
  lane: string,
  tables: Readonly<{
    jobs: string;
    kinds?: readonly string[];
    units?: Readonly<{ table: string; kinds: readonly string[]; backoff?: true }>;
    also?: readonly string[];
  }>,
) {
  const { jobs, kinds = [], units, also = [] } = tables;
  const listed = (names: readonly string[]) => names.map((name) => `'${name}'`).join(", ");
  const parked = `parked:${lane}`;
  const open = "(unit.state = 'queued' OR (unit.state = 'running' AND unit.claimed_until <= now()))";
  const questions = [
    ...(kinds.length > 0
      ? [
          // Its owner's name also says when a job was parked on its last attempt.
          `SELECT 1 FROM ${jobs} WHERE job_kind IN (${listed(kinds)})` +
            ` AND ((status = 'running' AND claim_owner_id IN (${listed([parked, `${parked}~last`])}))` +
            ` OR ((status = 'queued' OR (status = 'running' AND claimed_until <= now())) AND next_eligible_at <= now()))`,
        ]
      : []),
    ...(units
      ? [
          `SELECT 1 FROM ${units.table} AS unit JOIN ${jobs} AS job ON job.job_id = unit.job_id` +
            ` WHERE job.status IN ('queued', 'running') AND job.job_kind IN (${listed(units.kinds)})` +
            ` AND ((unit.state = 'running' AND unit.claim_owner_id = '${parked}')` +
            (units.backoff
              ? ` OR (${open} AND (job.status = 'queued' OR unit.job_id NOT IN (SELECT job_id FROM ${units.table}` +
                " WHERE state = 'queued' AND attempt_count > 0 AND updated_at > now()" +
                " - LEAST(60000, 1000 * power(2, LEAST(attempt_count - 1, 10))) * interval '1 millisecond'))))"
              : ` OR ${open})`),
        ]
      : []),
    ...also,
  ];
  return `SELECT 1 WHERE ${questions.map((question) => `EXISTS (${question})`).join(" OR ")}`;
}

/** Every kind of job that makes an import's batch, and the one that puts its rows into stock. */
const IMPORT_JOB_KINDS = ["create", "create-snapshot-v1", "create-connector-shadow-v1", "commit"] as const;

/** Every kind of job over the providers' records: what is reviewed, promoted or brought up to date. */
const REVIEW_JOB_KINDS = [
  "reject",
  "defer",
  "promote",
  "reapply",
  "merge-candidate-promote",
  "merge-candidate-defer",
  "merge-candidate-promote-application-v1",
] as const;

/** The lane that works through one kind of Discovery's Google Shopping jobs. */
function googleShoppingLane(kind: string, workflow: string, also: readonly string[] = []) {
  return Object.freeze({
    targetContextName: "discovery",
    intervalMs: 1_000,
    pendingSql: durableLaneWork(`job:${workflow}.lane-1`, {
      jobs: "discovery_google_shopping_sync_jobs",
      kinds: [kind],
      also,
    }),
    long: true,
    asksGoogle: true,
  });
}

/** One lane of the jobs operators queue to reject, defer or promote many of the providers' records. */
const catalogReviews = (name: string) =>
  Object.freeze({
    targetContextName: "catalog",
    // An item that joins or leaves a category closes the repricing requests that counted on where it was.
    furtherContextNames: Object.freeze(["marketplace"] as const),
    intervalMs: 1_000,
    pendingSql: durableLaneWork(name, {
      jobs: "catalog_source_observation_bulk_review_jobs",
      units: { table: "catalog_source_observation_bulk_review_work_units", kinds: REVIEW_JOB_KINDS, backoff: true },
      also: [
        // A job no unit is left to end, once it is old enough for a pass to end it.
        "SELECT 1 FROM catalog_source_observation_bulk_review_jobs AS job WHERE job.status IN ('queued', 'running')" +
          ` AND job.job_kind IN (${REVIEW_JOB_KINDS.map((kind) => `'${kind}'`).join(", ")})` +
          " AND (job.claimed_until IS NULL OR job.claimed_until <= now()) AND job.created_at <= now() - interval '5 minutes'" +
          " AND NOT EXISTS (SELECT 1 FROM catalog_source_observation_bulk_review_work_units AS unit WHERE unit.job_id = job.job_id" +
          " AND unit.state NOT IN ('completed', 'failed', 'skipped'))",
      ],
    }),
    long: true,
    promotesCatalog: true,
    waitsForReaders: true,
  } as const);

export const NATIVE_JOBS = Object.freeze({
  // Marketplace: ends an away window or a pause whose resume time has passed.
  "marketplace.seller-availability-restore-sweep": Object.freeze({
    targetContextName: "marketplace",
    intervalKey: "sellerAvailabilityRestoreSweepIntervalMs",
  }),
  // Marketplace: starts an away window whose start time has passed.
  "marketplace.seller-away-window-start-sweep": Object.freeze({
    targetContextName: "marketplace",
    intervalKey: "sellerAwayWindowStartSweepIntervalMs",
  }),
  // Marketplace: reveals reviews both parties have written or whose window has passed.
  "marketplace.review-window-sweep": Object.freeze({
    targetContextName: "marketplace",
    intervalKey: "reviewWindowSweepIntervalMs",
  }),
  // Marketplace: reminds a party who has not reviewed an order.
  "marketplace.review-opportunity-reminder-sweep": Object.freeze({
    targetContextName: "marketplace",
    intervalKey: "reviewOpportunityReminderSweepIntervalMs",
  }),
  // Marketplace: publishes what each party to an order may still review.
  "marketplace.review-opportunity-publication": Object.freeze({
    targetContextName: "marketplace",
    intervalMs: 1_000,
    pendingSql:
      "SELECT 1 FROM marketplace_review_opportunity_work AS work WHERE generation > published_generation" +
      " AND (last_fact IS NOT NULL OR EXISTS (SELECT 1 FROM marketplace_review_order_sources AS source" +
      " WHERE source.order_id = work.order_id)) LIMIT 1",
  }),
  // Marketplace: marks every order for publication again after a source rebuild.
  "marketplace.review-opportunity-backfill": Object.freeze({
    targetContextName: "marketplace",
    intervalMs: 60_000,
  }),
  // Marketplace: brings a hundred managed offers on one product to what their policies ask at its market price.
  "marketplace.managed-offer-work": Object.freeze({
    targetContextName: "marketplace",
    furtherContextNames: Object.freeze(["pricing"] as const),
    intervalMs: 1_000,
    pendingSql:
      "SELECT 1 FROM marketplace_managed_offer_work" + " WHERE status <> 'completed' AND available_at <= now() LIMIT 1",
  }),
  // Marketplace: asks for that work on every managed offer in turn.
  "marketplace.managed-offer-recovery": Object.freeze({
    targetContextName: "marketplace",
    intervalMs: 60_000,
  }),
  // Marketplace: works out what a seller's stock that nobody has listed would be listed at and, once the seller has
  // confirmed it, puts it on sale.
  "marketplace.unlisted-stock-work": Object.freeze({
    targetContextName: "marketplace",
    // The prices, the fees, the names of a seller's own market, a seller Commercial Terms does not have yet, and the
    // items that may still sell in an eBay listing.
    furtherContextNames: Object.freeze(["pricing", "commercial-terms", "inventory", "identity", "channels"] as const),
    intervalMs: 1_000,
    pendingSql:
      "SELECT 1 FROM marketplace_unlisted_stock_reviews" +
      " WHERE status IN ('pricing', 'listing') AND available_at <= now() LIMIT 1",
    long: true,
  }),
  // Settlement: returns the credit an expired spend hold reserved.
  "settlement.spend-hold-sweep": Object.freeze({
    targetContextName: "settlement",
    intervalKey: "spendHoldSweepIntervalMs",
  }),
  // Settlement: makes a seller's pending proceeds available once their clearance window has passed. It waits
  // while the support hold projection has an event to apply, so it also reads that projection's other sources.
  "settlement.seller-funds-release": Object.freeze({
    targetContextName: "settlement",
    furtherContextNames: Object.freeze(["payments", "platform-operations"] as const),
    intervalKey: "sellerFundsReleaseIntervalMs",
  }),
  // Settlement: publishes which accounts share a payment instrument or an address.
  "settlement.account-linkage-closer": Object.freeze({
    targetContextName: "settlement",
    intervalKey: "settlementAccountLinkageCloserIntervalMs",
  }),
  // Settlement: records whether what Stripe holds available covers what the platform owes its sellers.
  "settlement.liability-reconciliation": Object.freeze({
    targetContextName: "settlement",
    intervalKey: "liabilityReconciliationIntervalMs",
    asksStripe: true,
    alarms: true,
  }),
  // Settlement: applies the facts of added funds that were kept, which Payments' own record can hold back, then asks
  // Stripe how each unsettled payout stands, completes or fails it, and sends what was never sent.
  "settlement.payout-reconciliation": Object.freeze({
    targetContextName: "settlement",
    furtherContextNames: Object.freeze(["payments"] as const),
    intervalKey: "payoutReconciliationIntervalMs",
    asksStripe: true,
    readsPrepaidSetting: true,
    long: true,
    warnsOf: Object.freeze({
      type: "settlement.payout-review-attention",
      message: "Payouts need a person to look.",
    }),
  }),
  // Settlement: asks Stripe about the payouts a seller or an operator wants checked, and completes or fails them.
  "job:settlement.payout-reconciliation-jobs.lane-1": Object.freeze({
    targetContextName: "settlement",
    intervalMs: 1_000,
    asksStripe: true,
    pendingSql: durableLaneWork("job:settlement.payout-reconciliation-jobs.lane-1", {
      jobs: "settlement_payout_reconciliation_jobs",
      kinds: ["payout-reconciliation"],
      units: { table: "settlement_payout_reconciliation_work_units", kinds: ["payout-reconciliation"] },
    }),
    long: true,
  }),
  // Ordering: cancels the orders nobody paid in time, once neither Payments nor Stripe knows of a capture.
  "ordering.payment-deadline-sweep": Object.freeze({
    targetContextName: "ordering",
    furtherContextNames: Object.freeze(["payments"] as const),
    intervalKey: "paymentDeadlineSweepIntervalMs",
    asksStripe: true,
    long: true,
  }),
  // Ordering: cancels the unshipped orders whose whole payment the bank gave back in a dispute, as Payments says.
  "ordering.payment-dispute-lost": Object.freeze({
    targetContextName: "ordering",
    furtherContextNames: Object.freeze(["payments"] as const),
    intervalMs: 300_000,
    fromKey: "lostDisputeCancellationFrom",
    long: true,
  }),
  // Ordering: cancels the orders that were refunded in full, as Payments says, before anybody packed them.
  "ordering.refunded-order-cancellation": Object.freeze({
    targetContextName: "ordering",
    furtherContextNames: Object.freeze(["payments"] as const),
    intervalMs: 60_000,
    long: true,
  }),
  // Ordering: gives back what a confirm had claimed that stopped before it made orders, where its buyer never
  // asked again.
  "ordering.interrupted-order-release": Object.freeze({
    targetContextName: "ordering",
    intervalMs: 60_000,
    long: true,
  }),
  // Payments: decides the refunds that had to wait until Payments had read their order or payment.
  "payments.refund-decisions": Object.freeze({
    targetContextName: "payments",
    intervalKey: "paymentReconciliationIntervalMs",
    long: true,
  }),
  // Payments: settles with Stripe whatever nobody has finished: payments that were announced, asked for or wait
  // for their buyer, refunds that were reserved, and cards an agent may not use any more.
  "payments.reconciliation": Object.freeze({
    targetContextName: "payments",
    furtherContextNames: Object.freeze(["settlement"] as const),
    intervalKey: "paymentReconciliationIntervalMs",
    asksStripe: true,
    long: true,
  }),
  // Payments: finds out from Stripe what became of the wallet fundings and refunds that are not settled, and
  // has Settlement hold, credit or give back their money.
  "payments.wallet-funding-reconciliation": Object.freeze({
    targetContextName: "payments",
    furtherContextNames: Object.freeze(["settlement"] as const),
    intervalKey: "paymentReconciliationIntervalMs",
    asksStripe: true,
    readsPrepaidSetting: true,
    warnsOf: Object.freeze({
      type: "payments.wallet-funding-refund-attention",
      message: "Wallet funding refunds need a person to look.",
    }),
    long: true,
  }),
  // Pricing: derives daily rollups, market states and product aggregates from the Trades Tape.
  "pricing.market-rollups-closer": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
    long: true,
  }),
  // Pricing: queues one evaluation a day of every product with an assigned listing.
  "pricing.repricing-drift-sweep": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
    long: true,
  }),
  // Pricing: requests each seller's digest of a closed day's repricing and compacts the facts behind it.
  "pricing.repricing-activity-digest": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
    long: true,
  }),
  // Pricing: grades the forecasts behind each goal version over the cohorts a day closed.
  "pricing.forecast-grading": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
    long: true,
  }),
  // Pricing: publishes a product's market price again when its sales, the policy or the day changed.
  "pricing.market-estimates-closer": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
    long: true,
  }),
  // Pricing: builds a product's demand curve again when its evidence or a policy changed.
  "pricing.demand-curve-closer": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
    long: true,
  }),
  // Pricing: ends the Evaluated Decisions a stopped worker left open, from what Catalog, Inventory and
  // Marketplace recorded for them.
  "pricing.evaluated-decision-recovery": Object.freeze({
    targetContextName: "pricing",
    furtherContextNames: Object.freeze(["catalog", "inventory", "marketplace"] as const),
    intervalMs: 60_000,
  }),
  // Pricing: recommends prices and new listings to a seller, and has Marketplace make those the seller
  // chose, on the fees Commercial Terms has for them.
  "job:pricing.recommendation-jobs.lane-1": Object.freeze({
    targetContextName: "pricing",
    furtherContextNames: Object.freeze(["marketplace", "commercial-terms"] as const),
    intervalMs: 1_000,
    pendingSql: durableLaneWork("job:pricing.recommendation-jobs.lane-1", {
      jobs: "pricing_recommendation_jobs",
      kinds: ["refresh", "apply", "apply-approved"],
      units: { table: "pricing_recommendation_work_units", kinds: ["dismiss"] },
    }),
    long: true,
  }),
  // Pricing: sets a product's prices again for every repricing policy on it, and has Marketplace change,
  // pause or publish the listings.
  "job:pricing.repricing-evaluation-jobs.lane-1": Object.freeze({
    targetContextName: "pricing",
    furtherContextNames: Object.freeze(["marketplace", "commercial-terms", "inventory"] as const),
    intervalMs: 1_000,
    pendingSql: durableLaneWork("job:pricing.repricing-evaluation-jobs.lane-1", {
      jobs: "pricing_repricing_evaluation_jobs",
      kinds: ["repricing-evaluation"],
    }),
    long: true,
  }),
  // Pricing: has Marketplace give a seller's listings the prices of an upload, and stores what became of each row.
  "job:pricing.bulk-reprice-jobs.lane-1": Object.freeze({
    targetContextName: "pricing",
    furtherContextNames: Object.freeze(["marketplace", "commercial-terms", "inventory"] as const),
    intervalMs: 1_000,
    pendingSql: durableLaneWork("job:pricing.bulk-reprice-jobs.lane-1", {
      jobs: "pricing_bulk_reprice_jobs",
      kinds: ["bulk-reprice"],
    }),
    long: true,
  }),
  // Pricing: stores what a repricing policy that is not saved would do to each listing of its seller. It changes none.
  "job:pricing.repricing-dry-run-jobs.lane-1": Object.freeze({
    targetContextName: "pricing",
    furtherContextNames: Object.freeze(["commercial-terms", "inventory"] as const),
    intervalMs: 1_000,
    pendingSql: durableLaneWork("job:pricing.repricing-dry-run-jobs.lane-1", {
      jobs: "pricing_repricing_dry_run_jobs",
      kinds: ["repricing-dry-run"],
    }),
    long: true,
  }),
  // Customer Feedback: tells each owner, and the team, which feedback cases need attention.
  "customer-feedback.attention-digest": Object.freeze({
    targetContextName: "customer-feedback",
    intervalKey: "customerFeedbackAttentionDigestIntervalMs",
    recipientsKey: "customerFeedbackAttentionTeamRecipientUserIds",
  }),
  // Platform Operations: resolves, reminds, escalates, closes and releases the support requests whose time has come.
  "platform-operations.support-request-deadline-sweep": Object.freeze({
    targetContextName: "platform-operations",
    intervalKey: "supportRequestDeadlineSweepIntervalMs",
  }),
  // Platform Operations: records whether last month's sales in Settlement's ledger fit its trades in Pricing.
  "platform-operations.gmv-reconciliation": Object.freeze({
    targetContextName: "platform-operations",
    furtherContextNames: Object.freeze(["pricing", "settlement"] as const),
    intervalKey: "gmvReconciliationIntervalMs",
  }),
  // Platform Operations: evaluates each seller whose sales, policy or due time moved for the seller compliance cohort.
  "platform-operations.seller-compliance-cohort-sweep": Object.freeze({
    targetContextName: "platform-operations",
    intervalMs: 60_000,
  }),
  // Platform Operations: deletes the evidence files that no support case names.
  "support-evidence-operation-cleanup": Object.freeze({
    targetContextName: "platform-operations",
    intervalKey: "supportEvidenceCleanupIntervalMs",
    asksOutside: true,
    deletesEvidence: true,
  }),
  // Fulfillment: expires returns nobody shipped in time, once EasyPost took back the label.
  "fulfillment.return-shipment-deadline-sweep": Object.freeze({
    targetContextName: "fulfillment",
    intervalMs: 300_000,
    asksEasyPost: true,
  }),
  // Fulfillment: finds out what became of a return label's purchase that nobody settled.
  "fulfillment.return-label-purchase-reconciliation": Object.freeze({
    targetContextName: "fulfillment",
    intervalMs: 300_000,
    asksEasyPost: true,
  }),
  // Fulfillment: buys the return label a support case asks for, and voids a cancelled one's.
  "fulfillment.support-return-labels": Object.freeze({
    targetContextName: "fulfillment",
    intervalMs: 5_000,
    // What the runner would claim: a void waits until its case's label is settled.
    pendingSql:
      "SELECT 1 FROM fulfillment_support_return_label_work work WHERE work.due_at <= now()" +
      " AND (work.operation = 'issue' OR NOT EXISTS (SELECT 1 FROM fulfillment_support_return_label_work issue" +
      " WHERE issue.support_request_id = work.support_request_id AND issue.operation = 'issue'" +
      " AND issue.due_at IS NOT NULL)) LIMIT 1",
    asksEasyPost: true,
  }),
  // Fulfillment: follows channel label voids the carrier has not settled, and gives a refunded label's
  // postage back to the seller's wallet. Then it asks about the refunds of shipments' labels the carrier never decided.
  "fulfillment.postage-label-void-reconciliation": Object.freeze({
    targetContextName: "fulfillment",
    furtherContextNames: Object.freeze(["settlement"] as const),
    intervalMs: 300_000,
    asksEasyPost: true,
  }),
  // Fulfillment: finishes the purchases of channel order labels and return labels that no request finished, and
  // charges the seller's wallet for a label the carrier sold. It buys none.
  "fulfillment.channel-label-purchase-reconciliation": Object.freeze({
    targetContextName: "fulfillment",
    furtherContextNames: Object.freeze(["settlement", "payments", "identity"] as const),
    intervalMs: 300_000,
    asksEasyPost: true,
  }),
  // Fulfillment: finishes the label purchases and voids of shipments that their request left unfinished.
  // It buys labels.
  "fulfillment.postage-operation-reconciliation": Object.freeze({
    targetContextName: "fulfillment",
    intervalMs: 300_000,
    asksEasyPost: true,
  }),
  // Fulfillment: tries the carrier's events again that found no shipment or return when they came.
  "fulfillment.carrier-event-retry": Object.freeze({
    targetContextName: "fulfillment",
    intervalMs: 300_000,
    long: true,
  }),
  // Channels: pauses a connection whose connector has stopped polling and lets it go on once it polls again.
  "channels.connector-liveness-sweep": Object.freeze({
    targetContextName: "channels",
    intervalKey: "channelsConnectorLivenessSweepIntervalMs",
  }),
  // Channels: deletes eBay account deletion receipts past their 30 days, until none are left.
  "channels.ebay-account-deletion-receipt-expiry": Object.freeze({
    targetContextName: "channels",
    intervalMs: 1_800_000,
  }),
  // Discovery: gives the search texts that changed a vector from Voyage, one batch at a time.
  "discovery.search-embedding-enrichment": Object.freeze({
    targetContextName: "discovery",
    intervalKey: "discoverySearchEmbeddings.intervalMs",
    // Its parameter is the model the worker embeds with.
    pendingSql: searchEmbeddingWaitingSql,
    asksVoyage: true,
  }),
  // Discovery: queues a sync of the listings Google still has and should not, and of those it will soon forget.
  "discovery.google-shopping-maintenance": Object.freeze({
    targetContextName: "discovery",
    intervalKey: "googleShoppingMaintenanceIntervalMs",
    queuesForGoogle: true,
  }),
  // Discovery: queues a question to Google about every listing it was sent.
  "discovery.google-shopping-diagnostics": Object.freeze({
    targetContextName: "discovery",
    intervalKey: "googleShoppingDiagnosticsIntervalMs",
    queuesForGoogle: true,
  }),
  // Discovery: tells Google of every row of its feed that changed since Google last heard of it.
  "job:discovery.google-shopping-full-sync-jobs.lane-1": googleShoppingLane(
    "full-sync",
    "discovery.google-shopping-full-sync-jobs",
  ),
  // Discovery: likewise of the listings a job names, and queues one for the changes that are due.
  "job:discovery.google-shopping-incremental-sync-jobs.lane-1": googleShoppingLane(
    "incremental-sync",
    "discovery.google-shopping-incremental-sync-jobs",
    ["SELECT 1 FROM discovery_google_shopping_incremental_sync_requests WHERE not_before <= now()"],
  ),
  // Discovery: asks what Google made of each row it was sent.
  "job:discovery.google-shopping-diagnostics-jobs.lane-1": googleShoppingLane(
    "diagnostics-refresh",
    "discovery.google-shopping-diagnostics-jobs",
  ),
  // Channels: takes in what sellers' TCGplayer orders say and accepts those whose cards were never matched to stock.
  "channels-order-fulfillment-observations": Object.freeze({
    targetContextName: "channels",
    intervalMs: 60_000,
  }),
  // Channels: takes the orders sellers' connectors read from TCGplayer out of the sellers' stock.
  "channels-tcgplayer-orders": Object.freeze({
    targetContextName: "channels",
    furtherContextNames: Object.freeze(["inventory", "marketplace"] as const),
    intervalMs: 60_000,
    long: true,
  }),
  // Channels: works on the TCGplayer Live exports sellers' connectors sent, and on what waits for one.
  "channels-live-export-snapshots": Object.freeze({
    targetContextName: "channels",
    furtherContextNames: Object.freeze(["inventory", "marketplace"] as const),
    intervalMs: 60_000,
    long: true,
  }),
  // Channels: compares what each seller's channel shows with what Chase Sets wants of the listings it put there.
  "channels-drift-reconciliation": Object.freeze({
    targetContextName: "channels",
    intervalMs: 60_000,
    long: true,
  }),
  // Channels: renews sellers' eBay credentials before they end.
  "channels.ebay-credential-refresh": Object.freeze({
    targetContextName: "channels",
    intervalMs: 450_000,
    asksOutside: true,
    usesEbay: true,
  }),
  // Channels: asks eBay once a day for the policies and locations each seller chose there, and holds new listings while
  // one of them is broken.
  "channels.ebay-seller-setup-reconciliation": Object.freeze({
    targetContextName: "channels",
    intervalMs: 5_000,
    // The check a pass takes up, in either eBay environment.
    pendingSql:
      "SELECT 1 FROM channels_ebay_setup_cycles cycle JOIN channels_ebay_seller_bindings binding" +
      " ON binding.current_connection_id=cycle.connection_id AND binding.account_id=cycle.account_id" +
      " WHERE NOT cycle.retired AND cycle.due_at IS NOT NULL AND COALESCE(cycle.lease_until,cycle.due_at)<=now() LIMIT 1",
    asksOutside: true,
    usesEbay: true,
  }),
  // Channels: ends the connection of an eBay account whose deletion eBay announced, and erases its credential.
  "channels.ebay-account-deletion-consumer": Object.freeze({
    targetContextName: "channels",
    furtherContextNames: Object.freeze(["marketplace", "auth"] as const),
    intervalMs: 3_600_000,
    asksOutside: true,
    usesEbay: true,
  }),
  // Channels: takes the orders sellers have on eBay out of the sellers' stock.
  "channels-ebay-orders": Object.freeze({
    targetContextName: "channels",
    furtherContextNames: Object.freeze(["inventory", "marketplace"] as const),
    intervalMs: 60_000,
    asksOutside: true,
    usesEbay: true,
  }),
  // Channels: sends the listing changes a seller's channel is owed, and settles what a stopped worker or a
  // seller's extension left open. It changes listings on eBay.
  "job:channels.outbound-operations.lane-1": Object.freeze({
    targetContextName: "channels",
    furtherContextNames: Object.freeze(["inventory"] as const),
    intervalMs: 1_000,
    pendingSql: outboundWorkWaitingSql,
    long: true,
    asksOutside: true,
    usesEbay: true,
  }),
  // Channels: compares what a seller has on eBay with their stock here, moves the listings they chose to where eBay
  // lets us change them, and lists what they asked for. It makes and moves listings on eBay.
  "job:channels.ebay-listing-checks.lane-1": Object.freeze({
    targetContextName: "channels",
    // Whether the seller is switching over.
    furtherContextNames: Object.freeze(["inventory"] as const),
    intervalMs: 1_000,
    pendingSql: ebayListingChecksWaitingSql,
    long: true,
    asksOutside: true,
    usesEbay: true,
  }),
  // Channels: gives a seller's eBay listings the custom labels that tie them to their stock here, once the seller
  // confirmed each. It changes listings on eBay.
  "job:channels.ebay-listing-labels.lane-1": Object.freeze({
    targetContextName: "channels",
    // Whether the seller is switching over.
    furtherContextNames: Object.freeze(["inventory"] as const),
    intervalMs: 1_000,
    // Its parameter is whether labels are turned on.
    pendingSql: ebayListingLabelsWaitingSql,
    long: true,
    asksOutside: true,
    usesEbay: true,
    ebayListingSetting: "labels",
  }),
  // Channels: lists which of a seller's eBay listings are graded cards that can become inventory. It only reads eBay,
  // and the seller adds each in the API.
  "job:channels.ebay-listing-stock.lane-1": Object.freeze({
    targetContextName: "channels",
    intervalMs: 1_000,
    // Its parameter is whether sellers may add their listings.
    pendingSql: ebayListingStockWaitingSql,
    long: true,
    asksOutside: true,
    usesEbay: true,
    ebayListingSetting: "stock",
  }),
  // Channels: brings the photos of a seller's eBay listings into the draft listings of the same cards. It reads eBay and
  // its picture servers, and stores what it makes of each photo with Marketplace's.
  "job:channels.ebay-listing-photos.lane-1": Object.freeze({
    targetContextName: "channels",
    furtherContextNames: Object.freeze(["marketplace"] as const),
    intervalMs: 1_000,
    // Its parameter is whether sellers may bring photos.
    pendingSql: ebayListingPhotosWaitingSql,
    long: true,
    asksOutside: true,
    usesEbay: true,
    ebayListingSetting: "photos",
  }),
  // Channels: compares the eBay listings Chase Sets manages with what sellers have here, and keeps what someone changed
  // on eBay for the seller to answer. It only reads eBay.
  "channels.ebay-listing-comparison": Object.freeze({
    targetContextName: "channels",
    intervalMs: 60_000,
    asksOutside: true,
    usesEbay: true,
  }),
  // Channels: takes a card off sale here whose eBay listing sold or ended, and puts it back once the seller says it is
  // still there. Once a day it reads eBay's search for the sellers whose listings nobody else looks at. It has nothing
  // to do without an application.
  "channels.ebay-card-origins": Object.freeze({
    targetContextName: "channels",
    furtherContextNames: Object.freeze(["marketplace"] as const),
    intervalMs: 30_000,
    pendingSql: ebayCardOriginsWaitingSql,
    asksOutside: true,
    usesEbay: true,
  }),
  // Inventory: matches the TCGplayer SKUs a seller's answer or a Catalog change reopened, from the facts they have.
  "inventory.channel-sku-rematch": Object.freeze({
    targetContextName: "inventory",
    intervalMs: 1_000,
    pendingSql:
      "SELECT 1 FROM inventory_channel_sku_links WHERE state = 'matching' AND facts IS NOT NULL AND NOT ignored" +
      // Unlike clock_timestamp(), this bounds the scan of the index on next_attempt_at.
      " AND next_attempt_at <= statement_timestamp() LIMIT 1",
    lane: true,
    long: true,
  }),
  // Inventory: ends the holds of checkouts nobody came back to, so that their stock is for sale again.
  "inventory.checkout-hold-expiry": Object.freeze({
    targetContextName: "inventory",
    // Marketplace says how a repricing that holds an item's stock ended.
    furtherContextNames: Object.freeze(["marketplace"] as const),
    intervalMs: 60_000,
    long: true,
  }),
  // Inventory: works through the imports sellers ask for, a row at a time, and hands Marketplace the draft
  // listings they make.
  "job:inventory.import-batch-jobs.lane-1": Object.freeze({
    targetContextName: "inventory",
    // Marketplace also says how a repricing that holds an item's stock ended. The others know a draft's seller.
    furtherContextNames: Object.freeze(["marketplace", "commercial-terms", "identity"] as const),
    intervalMs: 1_000,
    pendingSql: durableLaneWork("job:inventory.import-batch-jobs.lane-1", {
      jobs: "inventory_import_batch_jobs",
      kinds: IMPORT_JOB_KINDS,
      units: { table: "inventory_import_batch_work_units", kinds: IMPORT_JOB_KINDS },
      also: [
        "SELECT 1 FROM inventory_import_draft_listing_outbox WHERE next_attempt_at <= now()" +
          " AND (state = 'pending' OR (state = 'sending' AND claimed_until <= now()))",
        // A job no unit is left to end. One that is queued or claimed is found above.
        "SELECT 1 FROM inventory_import_batch_jobs AS job WHERE job.status = 'running' AND job.claimed_until IS NULL" +
          ` AND job.job_kind IN (${IMPORT_JOB_KINDS.map((kind) => `'${kind}'`).join(", ")})` +
          " AND NOT EXISTS (SELECT 1 FROM inventory_import_batch_work_units AS unit WHERE unit.job_id = job.job_id" +
          " AND unit.state NOT IN ('completed', 'failed', 'skipped'))",
      ],
    }),
    long: true,
  }),
  // Catalog: asks each provider whose turn it is which sets it has, and proposes which of Catalog's each one is.
  "catalog.provider-scope-refresh": Object.freeze({
    targetContextName: "catalog",
    intervalKey: "catalogProviderScopeRefreshIntervalMs",
    asksCatalogProviders: true,
    long: true,
  }),
  // Catalog: publishes the measures a changed Blueprint, Option or measure profile gives to published items.
  "catalog.product-measure-sweep": Object.freeze({ targetContextName: "catalog", intervalMs: 60_000, long: true }),
  // Catalog: works out the titles and aliases that a change of a Field, Display Template or alias may have moved. A
  // worker that has the job turned off does not compose it, so the host does not get it there either.
  "catalog.display-identity-recompute": Object.freeze({ targetContextName: "catalog", intervalMs: 60_000, long: true }),
  // Catalog: works through the jobs operators queue to publish, retire, edit or remove many records at once.
  "job:catalog.authoring-bulk-jobs.lane-1": Object.freeze({
    targetContextName: "catalog",
    // An item that joins or leaves a category closes the repricing requests that counted on where it was.
    furtherContextNames: Object.freeze(["marketplace"] as const),
    intervalMs: 1_000,
    pendingSql: durableLaneWork("job:catalog.authoring-bulk-jobs.lane-1", {
      jobs: "catalog_authoring_bulk_jobs",
      kinds: [
        "catalog.authoring.dimensions.lifecycle",
        "catalog.authoring.fields.lifecycle",
        "catalog.authoring.components.lifecycle",
        "catalog.authoring.blueprints.lifecycle",
        "catalog.authoring.categories.lifecycle",
        "catalog.authoring.reference-types.lifecycle",
        "catalog.authoring.reference-records.lifecycle",
        "catalog.authoring.items.lifecycle",
        "catalog.authoring.items.edit",
      ],
      units: {
        table: "catalog_authoring_bulk_work_units",
        kinds: ["catalog.authoring.items.publish", "catalog.authoring.items.remove-drafts"],
      },
      also: [
        // A job no unit is left to end, once it is old enough for a pass to end it.
        "SELECT 1 FROM catalog_authoring_bulk_jobs AS job WHERE job.status IN ('queued', 'running')" +
          " AND job.job_kind IN ('catalog.authoring.items.publish', 'catalog.authoring.items.remove-drafts')" +
          " AND (job.claimed_until IS NULL OR job.claimed_until <= now()) AND job.created_at <= now() - interval '5 minutes'" +
          " AND NOT EXISTS (SELECT 1 FROM catalog_authoring_bulk_work_units AS unit WHERE unit.job_id = job.job_id" +
          " AND unit.state NOT IN ('completed', 'failed', 'skipped'))",
      ],
    }),
    long: true,
  }),
  // Catalog: work through the jobs operators queue to reject, defer or promote many of the providers' records.
  "job:catalog.source-observation-bulk-jobs.lane-1": catalogReviews("job:catalog.source-observation-bulk-jobs.lane-1"),
  "job:catalog.source-observation-bulk-jobs.lane-2": catalogReviews("job:catalog.source-observation-bulk-jobs.lane-2"),
  // Catalog: imports the providers' records and brings promoted ones up to date. Before its jobs it sees to
  // the scopes of the batches that ask for imports, and to the requests for the operator's browser extension.
  "job:catalog.source-observation-integration-jobs.lane-1": Object.freeze({
    targetContextName: "catalog",
    // As the lane above: an item that is brought up to date may join or leave a category.
    furtherContextNames: Object.freeze(["marketplace"] as const),
    intervalMs: 1_000,
    pendingSql: durableLaneWork("job:catalog.source-observation-integration-jobs.lane-1", {
      jobs: "catalog_source_observation_integration_durable_jobs",
      kinds: ["import"],
      units: { table: "catalog_source_observation_integration_work_units", kinds: ["reapply"], backoff: true },
      also: [
        // A job no unit is left to end, once all its units have been written.
        "SELECT 1 FROM catalog_source_observation_integration_durable_jobs AS job WHERE job.status IN ('queued', 'running')" +
          " AND job.job_kind IN ('reapply') AND (job.claimed_until IS NULL OR job.claimed_until <= now())" +
          " AND (job.status <> 'queued' OR coalesce(job.progress->>'total', '') = '0' OR job.created_at <= now() - interval '5 minutes')" +
          " AND NOT EXISTS (SELECT 1 FROM catalog_source_observation_integration_work_units AS unit WHERE unit.job_id = job.job_id" +
          " AND unit.state NOT IN ('completed', 'failed', 'skipped'))",
        // A scope that waits to be started, or that nobody has looked at for a while.
        "SELECT 1 FROM catalog_scope_sync_batch_units AS unit JOIN catalog_scope_sync_batches AS batch ON batch.batch_id = unit.batch_id" +
          " WHERE unit.state IN ('queued', 'running') AND batch.status IN ('queued', 'running')" +
          " AND (unit.claimed_until IS NULL OR unit.claimed_until < now())",
        // A request that waits while none is open, or the open one once nobody answered it in time.
        "SELECT 1 FROM catalog_set_name_requests AS request WHERE request.closed_at IS NULL AND CASE WHEN request.deadline IS NULL" +
          " THEN NOT EXISTS (SELECT 1 FROM catalog_set_name_requests AS opened WHERE opened.closed_at IS NULL AND opened.deadline IS NOT NULL)" +
          " ELSE request.deadline <= clock_timestamp() OR (request.attempt_until <= clock_timestamp() AND (request.attempts = 2" +
          " OR EXISTS (SELECT 1 FROM catalog_sealed_request_parts AS part WHERE part.request_id = request.request_id))) END",
      ],
    }),
    long: true,
    promotesCatalog: true,
    importsCatalog: true,
  }),
  // Every context and the control plane: deletes the rows each no longer keeps.
  // It runs hourly, as DEFAULT_RETENTION_SWEEP_RUNNER_INTERVAL_MS has it.
  "retention-sweeps": Object.freeze({
    targetContextName: "catalog",
    furtherContextNames: Object.freeze([
      "auth",
      "authenticity",
      "channels",
      "checkout",
      "collections",
      "commercial-terms",
      "customer-feedback",
      "discovery",
      "fulfillment",
      "identity",
      "inventory",
      "marketplace",
      "notifications",
      "ordering",
      "payments",
      "platform-operations",
      "pricing",
      "public-presence",
      "settlement",
    ] as const),
    intervalMs: 3_600_000,
  }),
  // Every context that keeps durable jobs: deletes the ones that ended a week ago, and what
  // Inventory's imports leave behind. It runs hourly, as createInfrastructureScheduledRunners has it.
  "durable-jobs.retention": Object.freeze({
    targetContextName: "catalog",
    furtherContextNames: Object.freeze(["discovery", "inventory", "pricing", "settlement"] as const),
    intervalMs: 3_600_000,
  }),
  // The control plane alone: expires overdue wake intents and deletes what the wake scheduler
  // leaves behind. Every host binds its target, which it does not open.
  "work-signals.cleanup": Object.freeze({
    targetContextName: "catalog",
    intervalKey: "workSignalCleanupIntervalMs",
  }),
  // Every context with a realtime outbox: deletes the patches that have expired. The interval is the
  // platform API's own (REALTIME_RETENTION_PRUNE_INTERVAL_MS).
  "catalog.realtime-outbox-cleanup": realtimeOutboxCleanup("catalog"),
  "discovery.realtime-outbox-cleanup": realtimeOutboxCleanup("discovery"),
  "marketplace.realtime-outbox-cleanup": realtimeOutboxCleanup("marketplace"),
  "platform-operations.realtime-outbox-cleanup": realtimeOutboxCleanup("platform-operations"),
  "pricing.realtime-outbox-cleanup": realtimeOutboxCleanup("pricing"),
  // Identity: finishes the revocation of an agent's grant in Auth, Marketplace and Payments. Nothing is
  // asked for before the record that turns the recovery on.
  "auth.agent-grant-revocation-recovery": Object.freeze({
    targetContextName: "identity",
    furtherContextNames: Object.freeze(["auth", "marketplace", "payments"] as const),
    intervalMs: 1_000,
    pendingSql:
      "SELECT 1 FROM identity_agent_grant_revocation_work WHERE completed = false AND next_attempt_at <= now()" +
      " AND EXISTS (SELECT 1 FROM event_store_events" +
      " WHERE stream_id = 'identity.agent-grant-revocation-release-v1') LIMIT 1",
    keepsContextsOpen: true,
  }),
  // Auth: sends agents the order updates that wait for them, each while Identity has its grant active.
  "auth.agent-webhook-dispatcher": Object.freeze({
    targetContextName: "auth",
    furtherContextNames: Object.freeze(["identity"] as const),
    intervalMs: 1_000,
    // Also one whose last attempt was cut short, which a pass ends.
    pendingSql:
      "SELECT 1 FROM identity_agent_webhook_deliveries WHERE (status = 'pending' AND next_attempt_at <= now()" +
      " AND attempt_count < max_attempts)" +
      " OR (status = 'sending' AND claimed_until <= now()) LIMIT 1",
    asksOutside: true,
    delivers: true,
  }),
  // Auth: closes what Marketplace still holds for sign-ins that have ended, where the request could not.
  "auth.session-closure-recovery": Object.freeze({
    targetContextName: "auth",
    furtherContextNames: Object.freeze(["marketplace"] as const),
    intervalMs: 60_000,
    long: true,
  }),
  // Every context with a notification outbox: sends what it holds by email and to the feed.
  "auth.notification-dispatcher": notificationDispatcher("auth"),
  "discovery.notification-dispatcher": notificationDispatcher("discovery"),
  "fulfillment.notification-dispatcher": notificationDispatcher("fulfillment"),
  "marketplace.notification-dispatcher": notificationDispatcher("marketplace"),
  "notifications.notification-dispatcher": notificationDispatcher("notifications", ["customer-feedback"]),
  "ordering.notification-dispatcher": notificationDispatcher("ordering"),
  "payments.notification-dispatcher": notificationDispatcher("payments"),
  "platform-operations.notification-dispatcher": notificationDispatcher("platform-operations"),
  "public-presence.notification-dispatcher": notificationDispatcher("public-presence"),
  "settlement.notification-dispatcher": notificationDispatcher("settlement"),
} as const);

export type NativeJobName = keyof typeof NATIVE_JOBS;
type IntervalKey = Extract<(typeof NATIVE_JOBS)[NativeJobName], { intervalKey: string }>["intervalKey"];
type RecipientsKey = Extract<(typeof NATIVE_JOBS)[NativeJobName], { recipientsKey: string }>["recipientsKey"];
type FromKey = Extract<(typeof NATIVE_JOBS)[NativeJobName], { fromKey: string }>["fromKey"];
/** The worker's own settings that the jobs' intervals, recipients and times come from. */
type NativeJobSettings = Readonly<
  Record<Exclude<IntervalKey, "discoverySearchEmbeddings.intervalMs">, number | null> &
    Record<RecipientsKey, readonly string[]> &
    Record<FromKey, string | null> & { discoverySearchEmbeddings: Readonly<{ intervalMs: number }> }
>;

/**
 * A job the host is to serve, at the interval it claims its schedule for and, if it addresses people, to whom. One
 * that acts on nothing from before a time comes with that.
 */
export type NativeJobSchedule = Readonly<{
  name: NativeJobName;
  intervalMs: number;
  recipients?: readonly string[];
  from?: string;
}>;

/** The Stripe account a job that asks Stripe uses: its secret key and, for another address than Stripe's own, that. */
export type NativeStripeAccount = Readonly<{ secretKey: string; apiBaseUrl?: string | undefined }>;

/** The EasyPost account a job that asks EasyPost uses: its API key, its mode and, for another address than EasyPost's own, that. */
export type NativeEasyPostAccount = Readonly<{
  apiKey: string;
  apiBaseUrl?: string | undefined;
  mode: "test" | "production";
}>;

/** The Voyage account the job that asks Voyage uses: its API key, the model, and how the worker asks for a batch. */
export type NativeVoyageAccount = Readonly<{
  apiKey: string;
  model: string;
  batchSize: number;
  timeoutMs: number;
  maxAttempts: number;
  retryBackoffBaseMs: number;
  retryBackoffMaxMs: number;
}>;

/**
 * What the jobs that queue work for Google queue: whether it is to be sent at all, how
 * many listings at a time, and how long ago Google last heard of those it hears of again.
 */
export type NativeGoogleShopping = Readonly<{
  mode: "dry-run" | "live";
  maintenanceBatchSize: number;
  refreshWindowDays: number;
  diagnosticsBatchSize: number;
}>;

/**
 * The merchant account the lanes that ask Google use, and how far they may go with it: they
 * ask nothing while the sync is off, a dry run only prepares what it would send, and a live
 * sync has the record of its approval and the service account it signs in with.
 */
export type NativeGoogleMerchant =
  | Readonly<{ reach: "off" }>
  | (NativeGoogleMerchantAccount & Readonly<{ reach: "dry-run"; approvalReference: string | null }>)
  | (NativeGoogleMerchantAccount & Readonly<{ reach: "live"; approvalReference: string; credential: string }>);
type NativeGoogleMerchantAccount = Readonly<{
  accountId: string;
  dataSourceId: string;
  country: string;
  language: string;
  feedLabel: string;
  secretName: string;
}>;

/**
 * What the jobs that work with sellers' eBay accounts use, as this worker has it: its
 * application at eBay and the keys that sellers' credentials are sealed with. A job does
 * without either what its TypeScript runner does.
 */
export type NativeEbay = Readonly<{
  application: EbayOAuthConfiguration | null;
  keyring: ChannelCredentialKeyring | null;
}>;

/** How a job that sends notifications sends email: not at all, or from one SES account. */
export type NativeEmail =
  | Readonly<{ provider: "noop" }>
  | Readonly<{
      provider: "amazon-ses";
      region: string;
      accessKeyId: string;
      secretAccessKey: string;
      fromEmail: string;
      configurationSetName: string;
      sourceArn: string;
    }>;

/**
 * What allows the job that deletes evidence files to do so, as the worker's cleanup has it, and
 * the bucket the files are in.
 */
export type NativeEvidence = Readonly<{
  binding: Extract<SupportEvidenceCleanupCapability, { kind: "available" }>["binding"];
  bucket: string;
  region: string;
  /** For another address than the region's own at AWS. */
  endpoint?: string | undefined;
  accessKeyId: string;
  secretAccessKey: string;
  /** Names the bucket in the path rather than in the host. */
  pathStyle: boolean;
}>;

// The schedule row's interval is a Postgres integer.
const MAX_INTERVAL_MS = 2_147_483_647;

export function isNativeJobName(name: string): name is NativeJobName {
  return Object.hasOwn(NATIVE_JOBS, name);
}

export function validNativeJobInterval(intervalMs: number) {
  return Number.isSafeInteger(intervalMs) && intervalMs >= 1 && intervalMs <= MAX_INTERVAL_MS;
}

/** Whether a job has the time it needs, if any: a UTC time as JavaScript writes it. */
export function validNativeJobFrom({ name, from }: NativeJobSchedule) {
  if (!("fromKey" in NATIVE_JOBS[name])) return from === undefined;
  const time = new Date(from ?? "");
  return !Number.isNaN(time.getTime()) && time.toISOString() === from;
}

/** Whether a job has the recipients it needs, if any: ids the host can read back from a comma-separated list. */
export function validNativeJobRecipients({ name, recipients }: NativeJobSchedule) {
  return "recipientsKey" in NATIVE_JOBS[name]
    ? recipients !== undefined && recipients.every((id) => id.length > 0 && !id.includes(","))
    : recipients === undefined;
}

export function nativeJobAsksStripe(name: NativeJobName) {
  return "asksStripe" in NATIVE_JOBS[name];
}

export function nativeJobAsksEasyPost(name: NativeJobName) {
  return "asksEasyPost" in NATIVE_JOBS[name];
}

export function nativeJobAsksVoyage(name: NativeJobName) {
  return "asksVoyage" in NATIVE_JOBS[name];
}

export function nativeJobQueuesForGoogle(name: NativeJobName) {
  return "queuesForGoogle" in NATIVE_JOBS[name];
}

export function nativeJobAsksGoogle(name: NativeJobName) {
  return "asksGoogle" in NATIVE_JOBS[name];
}

export function nativeJobAsksCatalogProviders(name: NativeJobName) {
  return "asksCatalogProviders" in NATIVE_JOBS[name];
}

export function nativeJobPromotesCatalog(name: NativeJobName) {
  return "promotesCatalog" in NATIVE_JOBS[name];
}

/** Whether it holds back a set's promotion while those who show its cards are far behind, which the host reads through the pools. */
export function nativeJobWaitsForReaders(name: NativeJobName) {
  return "waitsForReaders" in NATIVE_JOBS[name];
}

export function nativeJobImportsCatalog(name: NativeJobName) {
  return "importsCatalog" in NATIVE_JOBS[name];
}

export function nativeJobSends(name: NativeJobName) {
  return "sends" in NATIVE_JOBS[name];
}

export function nativeJobUsesEbay(name: NativeJobName) {
  return "usesEbay" in NATIVE_JOBS[name];
}

export function nativeJobAsksOutside(name: NativeJobName) {
  return "asksOutside" in NATIVE_JOBS[name];
}

export function nativeJobDeletesEvidence(name: NativeJobName) {
  return "deletesEvidence" in NATIVE_JOBS[name];
}

/** Whether a pass of this job holds a session on every context it works on until it ends. */
export function nativeJobKeepsContextsOpen(name: NativeJobName) {
  return "keepsContextsOpen" in NATIVE_JOBS[name];
}

/**
 * Whether a pass of this job can take from seconds to a minute, because it is long or
 * waits on a server outside our databases. It then runs beside the host's other passes,
 * under an admission it shares only with others that do, so it holds back no
 * projection.
 */
export function nativeJobRunsApart(name: NativeJobName) {
  return (
    "long" in NATIVE_JOBS[name] ||
    nativeJobSends(name) ||
    nativeJobAsksEasyPost(name) ||
    nativeJobAsksVoyage(name) ||
    nativeJobAsksOutside(name)
  );
}

/**
 * Whether a pass of this job, which runs apart, delivers what somebody waits for: mail, such
 * as a sign-in link, or an agent's order update. These share an admission of their own, so
 * that no import or closer that works for a minute holds a delivery back.
 */
export function nativeJobDelivers(name: NativeJobName) {
  return nativeJobSends(name) || "delivers" in NATIVE_JOBS[name];
}

/**
 * A failure's code in a job's own words, never a server's or a person's: the forms the
 * job socket reads beside an SQLSTATE, all of which start in lower case.
 */
export function isNativeJobReason(code: string) {
  return /^[a-z]/u.test(code);
}

/** The name of the TypeScript runner a native job's runner replaces: its own, or that of the job's only lane. */
export function nativeJobIncumbent(name: string) {
  return isNativeJobName(name) && "lane" in NATIVE_JOBS[name] ? `job:${name}.lane-1` : name;
}

/** The jobs a worker composed, by the group each runs in. */
type JobGroups<Runner> = Readonly<Record<ScheduledJobDeclaration["group"], readonly Runner[]>>;
type Named = Readonly<{ name: string }>;

/** Whether no worker has a TypeScript runner for this job. */
export function nativeJobStandsAlone(name: string) {
  return isNativeJobName(name) && "standalone" in NATIVE_JOBS[name];
}

function takesAPlace(name: string, composed: readonly (readonly Named[])[]) {
  return nativeJobStandsAlone(name) || composed.flat().some((runner) => runner.name === nativeJobIncumbent(name));
}

/**
 * The jobs the host is to serve: those whose TypeScript runner this worker composed, and those
 * that stand alone. One the worker leaves out, for a flag that is off, a key it lacks or its
 * runtime profile, the host never runs for it either.
 */
export function composedNativeJobs<Job extends Named>(jobs: readonly Job[], composed: JobGroups<Named>) {
  return jobs.filter(({ name }) => takesAPlace(name, Object.values(composed)));
}

/**
 * Gives each job the host took over the place of its TypeScript runner, whichever group that
 * was composed in. One that delivers stays where its incumbent did, in the dispatch group, where
 * no other native job goes: a pass can wait a minute on the mail provider or on an agent, which
 * must not hold back those, nor they a delivery. Any other leaves its group for `native`, as it can wait more than a minute for the host's
 * admission, which must not hold back the TypeScript jobs. A job without an incumbent is not
 * run, unless it stands alone.
 */
export function placeNativeJobs<Runner extends Named>(composed: JobGroups<Runner>, hosted: readonly Runner[]) {
  const native = ({ name }: Runner) => hosted.find((runner) => nativeJobIncumbent(runner.name) === name);
  const remaining = (runners: readonly Runner[]) => runners.filter((runner) => !native(runner));
  const stays = ({ name }: Runner) => isNativeJobName(name) && nativeJobDelivers(name);
  const dispatch = composed.dispatch.flatMap((incumbent) => {
    const runner = native(incumbent) ?? incumbent;
    return runner === incumbent || stays(runner) ? [runner] : [];
  });
  return {
    groups: {
      jobs: remaining(composed.jobs),
      "inventory-jobs": remaining(composed["inventory-jobs"]),
      "outbound-jobs": remaining(composed["outbound-jobs"]),
      scheduled: remaining(composed.scheduled),
      dispatch,
    } satisfies JobGroups<Runner>,
    native: hosted.filter((runner) => takesAPlace(runner.name, Object.values(composed)) && !dispatch.includes(runner)),
  };
}

/** Whether this job works by whether the worker holds added funds as Prepaid Balance. */
export function nativeJobReadsPrepaidSetting(name: NativeJobName) {
  return "readsPrepaidSetting" in NATIVE_JOBS[name];
}

/** Which setting for sellers' eBay listings this job works by: whether they may ask for labels, for a stock list, or for photos. */
export function nativeJobEbayListingSetting(name: NativeJobName) {
  const job = NATIVE_JOBS[name];
  return "ebayListingSetting" in job ? job.ebayListingSetting : undefined;
}
/** What sellers may do with the eBay listings they have, as this worker's own Channels is told. */
export type NativeEbayListings = Readonly<Record<NonNullable<ReturnType<typeof nativeJobEbayListingSetting>>, boolean>>;
/** The names the host reads those settings by, `on` or `off`, each only with the job that works by it. */
export const nativeEbayListingVariables = {
  labels: "NATIVE_EBAY_LISTING_LABELS",
  stock: "NATIVE_EBAY_LISTING_STOCK",
  photos: "NATIVE_EBAY_LISTING_PHOTOS",
} as const satisfies Readonly<Record<keyof NativeEbayListings, string>>;

/** What this job warns of when a pass counts anything that waits for a person. */
export function nativeJobWarning(name: NativeJobName) {
  const job = NATIVE_JOBS[name];
  return "warnsOf" in job ? job.warnsOf : undefined;
}

/** Whether a pass of this job that acted found something wrong. */
export function nativeJobAlarms(name: NativeJobName) {
  return "alarms" in NATIVE_JOBS[name];
}

/**
 * Whether the host takes this account (chase_sets_stripe's `Stripe::new`): a key a
 * basic authorization can carry, and an HTTPS origin, or an HTTP one on this machine
 * for a stand-in. It refuses its whole configuration over any other.
 */
export function validNativeStripeAccount({ secretKey, apiBaseUrl }: NativeStripeAccount) {
  return /^[!-9;-~]+$/u.test(secretKey) && (apiBaseUrl === undefined || isServerOrigin(apiBaseUrl));
}

/**
 * Whether the host takes this account (chase_sets_easypost's `EasyPost::new`): a key a
 * basic authorization can carry, and an HTTPS address, or an HTTP one on this machine
 * for a stand-in. It refuses its whole configuration over any other.
 */
export function validNativeEasyPostAccount({ apiKey, apiBaseUrl }: NativeEasyPostAccount) {
  if (!/^[!-9;-~]+$/u.test(apiKey)) return false;
  return apiBaseUrl === undefined || plainAddress(apiBaseUrl);
}

/** An HTTPS address with no more than a path, or an HTTP one on this machine for a stand-in. */
function plainAddress(address: string) {
  const url = URL.parse(address);
  if (!url || url.username || url.password || /[?#]/u.test(url.href)) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && onThisMachine(url));
}

/** An HTTPS origin and nothing after it, or an HTTP one on this machine for a stand-in. */
function isServerOrigin(text: string) {
  const url = URL.parse(text);
  if (!url || url.href !== `${url.origin}/`) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && onThisMachine(url));
}

function onThisMachine({ hostname }: URL) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}

/**
 * Whether the host takes this account (chase_sets_discovery_voyage's `Voyage::new`): a
 * key a bearer authorization can carry, a plainly named model, a batch Voyage takes and a
 * request that ends within a pass, all in whole numbers. It refuses its whole
 * configuration over any other.
 */
export function validNativeVoyageAccount(voyage: NativeVoyageAccount) {
  const { batchSize, timeoutMs, maxAttempts, retryBackoffBaseMs, retryBackoffMaxMs } = voyage;
  return (
    /^[!-~]+$/u.test(voyage.apiKey) &&
    /^[A-Za-z0-9._-]{1,96}$/u.test(voyage.model) &&
    [batchSize, timeoutMs, maxAttempts, retryBackoffBaseMs, retryBackoffMaxMs].every(validNativeJobInterval) &&
    batchSize <= 1_000 &&
    timeoutMs <= 45_000
  );
}

/** The host's settings for how its job asks Voyage. */
export function nativeVoyageEnvironment(voyage: NativeVoyageAccount): Readonly<Record<string, string>> {
  return {
    NATIVE_VOYAGE_API_KEY: voyage.apiKey,
    NATIVE_VOYAGE_MODEL: voyage.model,
    NATIVE_VOYAGE_BATCH_SIZE: String(voyage.batchSize),
    NATIVE_VOYAGE_TIMEOUT_MS: String(voyage.timeoutMs),
    NATIVE_VOYAGE_MAX_ATTEMPTS: String(voyage.maxAttempts),
    NATIVE_VOYAGE_RETRY_BACKOFF_BASE_MS: String(voyage.retryBackoffBaseMs),
    NATIVE_VOYAGE_RETRY_BACKOFF_MAX_MS: String(voyage.retryBackoffMaxMs),
  };
}

/** Whether the host takes these settings: positive numbers, which its jobs round and bound as the worker's do. */
export function validNativeGoogleShopping(settings: NativeGoogleShopping) {
  return [settings.maintenanceBatchSize, settings.refreshWindowDays, settings.diagnosticsBatchSize].every(
    (value) => Number.isFinite(value) && value > 0,
  );
}

/** The host's settings for what its jobs queue for Google. */
export function nativeGoogleShoppingEnvironment(settings: NativeGoogleShopping): Readonly<Record<string, string>> {
  return {
    NATIVE_GOOGLE_SHOPPING_MODE: settings.mode,
    NATIVE_GOOGLE_SHOPPING_MAINTENANCE_BATCH_SIZE: String(settings.maintenanceBatchSize),
    NATIVE_GOOGLE_SHOPPING_REFRESH_WINDOW_DAYS: String(settings.refreshWindowDays),
    NATIVE_GOOGLE_SHOPPING_DIAGNOSTICS_BATCH_SIZE: String(settings.diagnosticsBatchSize),
  };
}

/**
 * Whether the host takes this account (chase_sets_google_merchant's `Merchant`): one the
 * worker's own configuration accepts, a live sync's approval included, with names an address
 * can carry, and for a live sync a service account that can sign in. It refuses its whole
 * configuration over any other.
 */
export function validNativeGoogleMerchant(merchant: NativeGoogleMerchant) {
  if (merchant.reach === "off") return true;
  const { accountId, dataSourceId, feedLabel } = merchant;
  if (![accountId, dataSourceId, feedLabel].every((id) => /^[A-Za-z0-9_-]{1,64}$/u.test(id))) return false;
  try {
    loadGoogleMerchantConfig({
      syncEnabled: true,
      dryRun: merchant.reach !== "live",
      merchantAccountId: accountId,
      apiDataSourceId: dataSourceId,
      targetCountry: merchant.country,
      contentLanguage: merchant.language,
      feedLabel,
      credentialSecretName: merchant.secretName,
      productionSyncApprovalReference: merchant.approvalReference,
    });
    return merchant.reach !== "live" || signsIn(merchant.credential);
  } catch {
    return false;
  }
}

/** Whether the host can sign with this service account's key, and may send that where it says. It throws for no JSON. */
function signsIn(credential: string) {
  const account = readServiceAccountCredentials("", () => credential);
  const pem = /-----BEGIN PRIVATE KEY-----([^-]*)-----END PRIVATE KEY-----/u;
  const encoded = pem.exec(normalizePrivateKey(account.private_key))?.[1]?.replaceAll(/\s/gu, "");
  if (!encoded) return false;
  const der = Buffer.from(encoded, "base64");
  const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const { modulusLength, publicExponent } = key.asymmetricKeyDetails ?? {};
  return (
    der.toString("base64") === encoded &&
    key.asymmetricKeyType === "rsa" &&
    [2_048, 3_072, 4_096].includes(modulusLength ?? 0) &&
    publicExponent === 65_537n &&
    (!account.token_uri || plainAddress(account.token_uri))
  );
}

/** The host's settings for how far its lanes may go with Google, and with which account. */
export function nativeGoogleMerchantEnvironment(merchant: NativeGoogleMerchant): Readonly<Record<string, string>> {
  if (merchant.reach === "off") return { NATIVE_GOOGLE_MERCHANT_REACH: "off" };
  const approvalReference = merchant.approvalReference?.trim();
  return {
    NATIVE_GOOGLE_MERCHANT_REACH: merchant.reach,
    NATIVE_GOOGLE_MERCHANT_ACCOUNT_ID: merchant.accountId,
    NATIVE_GOOGLE_MERCHANT_DATA_SOURCE_ID: merchant.dataSourceId,
    NATIVE_GOOGLE_MERCHANT_COUNTRY: merchant.country,
    NATIVE_GOOGLE_MERCHANT_LANGUAGE: merchant.language,
    NATIVE_GOOGLE_MERCHANT_FEED_LABEL: merchant.feedLabel,
    NATIVE_GOOGLE_MERCHANT_SECRET_NAME: merchant.secretName,
    ...(approvalReference ? { NATIVE_GOOGLE_MERCHANT_APPROVAL_REFERENCE: approvalReference } : {}),
    ...(merchant.reach === "live" ? { NATIVE_GOOGLE_MERCHANT_CREDENTIAL: merchant.credential } : {}),
  };
}

/** A keyring as the worker's own setting writes it; nothing for none. */
function keyringSetting(keyring: ChannelCredentialKeyring | null) {
  if (!keyring) return "";
  const keys = [...keyring.keys].map(([keyId, key]) => ({ keyId, keyBase64: Buffer.from(key).toString("base64") }));
  return JSON.stringify({ activeKeyId: keyring.activeKeyId, keys });
}

/**
 * Whether the host takes this custody (chase_sets_channels_ebay's `Ebay::read` and
 * `Keyring::read`): what the worker's own configuration would accept again. It refuses its
 * whole configuration over any other.
 */
export function validNativeEbay({ application, keyring }: NativeEbay) {
  try {
    const setting = keyringSetting(keyring);
    parseChannelCredentialKeyring(setting);
    if (Buffer.byteLength(setting) > 16_384) return false;
    if (!application) return true;
    const { environment, clientId, clientSecret, ruName } = application;
    return parseEbayOAuthConfiguration(environment, clientId, clientSecret, ruName, true) !== null;
  } catch {
    return false;
  }
}

/** The host's settings for its application at eBay and for the keys of sellers' credentials. */
export function nativeEbayEnvironment({ application, keyring }: NativeEbay): Readonly<Record<string, string>> {
  return {
    NATIVE_EBAY_ENVIRONMENT: application?.environment ?? "off",
    ...(application
      ? {
          NATIVE_EBAY_CLIENT_ID: application.clientId,
          NATIVE_EBAY_CLIENT_SECRET: application.clientSecret,
          NATIVE_EBAY_RUNAME: application.ruName,
        }
      : {}),
    NATIVE_CHANNELS_CREDENTIAL_KEYRING_JSON: keyringSetting(keyring),
  };
}

/**
 * Whether the host takes this account (chase_sets_ses_email's `Ses::new`). It refuses
 * its whole configuration over any other.
 */
export function validNativeEmail(email: NativeEmail) {
  if (email.provider === "noop") return true;
  const from = email.fromEmail.trim();
  return (
    /^[a-z0-9-]+$/u.test(email.region) &&
    [email.accessKeyId, email.secretAccessKey, email.configurationSetName, email.sourceArn].every((text) =>
      /^[!-~]+$/u.test(text),
    ) &&
    from.includes("@") &&
    !/\p{Cc}/u.test(from)
  );
}

/**
 * How the host is to send email in this worker's place, or undefined when it could not
 * do the same: it captures no email to a file and sends no texts.
 */
export function nativeEmail(
  email: NotificationEmailConfig,
  mobileMessaging: Pick<MobileMessagingConfig, "kind">,
): NativeEmail | undefined {
  if (mobileMessaging.kind !== "noop" || email.provider === "local-capture") return undefined;
  if (email.provider === "noop") return { provider: "noop" };
  const { region, accessKeyId, secretAccessKey, fromEmail, configurationSetName, sourceArn } = email.ses;
  if (!region || !accessKeyId || !secretAccessKey || !fromEmail || !configurationSetName || !sourceArn)
    return undefined;
  return { provider: "amazon-ses", region, accessKeyId, secretAccessKey, fromEmail, configurationSetName, sourceArn };
}

/** The host's settings for how its jobs send email. */
export function nativeEmailEnvironment(email: NativeEmail): Readonly<Record<string, string>> {
  if (email.provider === "noop") return { NATIVE_EMAIL_PROVIDER: "noop" };
  return {
    NATIVE_EMAIL_PROVIDER: "amazon-ses",
    NATIVE_SES_REGION: email.region,
    NATIVE_SES_ACCESS_KEY_ID: email.accessKeyId,
    NATIVE_SES_SECRET_ACCESS_KEY: email.secretAccessKey,
    NATIVE_SES_FROM_EMAIL: email.fromEmail,
    NATIVE_SES_CONFIGURATION_SET: email.configurationSetName,
    NATIVE_SES_SOURCE_ARN: email.sourceArn,
  };
}

/** Whether the host takes this bucket. It takes every binding that allows this worker's own cleanup. */
export function validNativeEvidence(evidence: NativeEvidence) {
  return validNativeBucket(evidence);
}

/**
 * Whether the host takes this bucket (chase_sets_object_storage's `Bucket::new`): a bucket and a
 * region that can be part of a host name, credentials a header can carry, and an HTTPS origin, or
 * an HTTP one on this machine for a stand-in. It refuses its whole configuration over any other.
 */
export function validNativeBucket({
  bucket,
  region,
  endpoint,
  accessKeyId,
  secretAccessKey,
}: Pick<NativeEvidence, "bucket" | "region" | "endpoint" | "accessKeyId" | "secretAccessKey">) {
  return (
    bucket.length >= 3 &&
    bucket.length <= 63 &&
    [bucket, region].every((name) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(name)) &&
    [accessKeyId, secretAccessKey].every((text) => /^[!-~]+$/u.test(text)) &&
    (endpoint === undefined || isServerOrigin(endpoint))
  );
}

/**
 * How the host is to delete evidence files in this worker's place, or undefined when it could not
 * do the same: nothing allows this worker's own cleanup, or the files are not in a bucket whose
 * credentials the worker was given.
 */
export function nativeEvidence(
  cleanup: SupportEvidenceCleanupCapability,
  storage: PlatformCatalogAssetStorageConfig,
): NativeEvidence | undefined {
  if (cleanup.kind !== "available" || storage.kind !== "s3") return undefined;
  const { bucket, region, endpoint, accessKeyId, secretAccessKey, forcePathStyle: pathStyle = false } = storage;
  if (!accessKeyId || !secretAccessKey) return undefined;
  return { binding: cleanup.binding, bucket, region, endpoint, accessKeyId, secretAccessKey, pathStyle };
}

/** The host's settings for what allows it to delete evidence files and for the bucket they are in. */
export function nativeEvidenceEnvironment(evidence: NativeEvidence): Readonly<Record<string, string>> {
  const { version, environment, deploymentInstance, bindingId, revision, active, implementationSha } = evidence.binding;
  return {
    // As an operator declares it. The host reads it for the deployment beside it, as the worker did.
    NATIVE_EVIDENCE_BINDING_JSON: JSON.stringify({
      version,
      environment,
      deploymentInstance,
      bindingId,
      revision,
      active,
    }),
    NATIVE_EVIDENCE_ENVIRONMENT: environment,
    NATIVE_EVIDENCE_INSTANCE: deploymentInstance,
    NATIVE_EVIDENCE_IMPLEMENTATION: implementationSha,
    NATIVE_EVIDENCE_BUCKET: evidence.bucket,
    NATIVE_EVIDENCE_REGION: evidence.region,
    NATIVE_EVIDENCE_ACCESS_KEY_ID: evidence.accessKeyId,
    NATIVE_EVIDENCE_SECRET_ACCESS_KEY: evidence.secretAccessKey,
    NATIVE_EVIDENCE_PATH_STYLE: evidence.pathStyle ? "on" : "off",
    ...(evidence.endpoint === undefined ? {} : { NATIVE_EVIDENCE_ENDPOINT: evidence.endpoint }),
  };
}

/** The contexts a job works on beyond its target and the control plane, in the order the host attests them. */
export function nativeJobFurtherContexts(name: NativeJobName): readonly string[] {
  const job = NATIVE_JOBS[name];
  return "furtherContextNames" in job ? job.furtherContextNames : [];
}

/** The host's environment variable for one of a job's settings. */
export function nativeJobVariable(
  name: NativeJobName,
  setting: "SOCKET" | "INTERVAL_MS" | "WAKES" | "RECIPIENTS" | "FROM",
) {
  return `NATIVE_JOB_${name.toUpperCase().replaceAll(/[:.-]/gu, "_")}_${setting}`;
}

/**
 * The jobs a worker hands to the native host: a comma-separated list of
 * registered names, empty by default. They ride the category host's process, so
 * they need that host.
 */
export function loadNativeJobs(value: string | undefined, categoryHost: "off" | "native"): readonly NativeJobName[] {
  const names = (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (!names.every((name, i) => isNativeJobName(name) && names.indexOf(name) === i))
    throw new Error("WORKER_NATIVE_JOBS must list registered native jobs, each once.");
  if (names.length > 0 && categoryHost !== "native")
    throw new Error("WORKER_NATIVE_JOBS requires WORKER_DISCOVERY_CATEGORY_HOST=native.");
  return Object.freeze(names as NativeJobName[]);
}

/**
 * The listed jobs that are scheduled at all, each at the whole number of
 * milliseconds its TypeScript runner would claim. A job without an interval runs
 * in neither runtime.
 */
export function nativeJobSchedules(
  names: readonly NativeJobName[],
  settings: NativeJobSettings,
): readonly NativeJobSchedule[] {
  return Object.freeze(
    names.flatMap((name): readonly NativeJobSchedule[] => {
      const job = NATIVE_JOBS[name];
      if ("fromKey" in job) {
        const from = settings[job.fromKey];
        return from ? [Object.freeze({ name, intervalMs: job.intervalMs, from })] : [];
      }
      if ("intervalMs" in job) return [Object.freeze({ name, intervalMs: job.intervalMs })];
      const configured =
        job.intervalKey === "discoverySearchEmbeddings.intervalMs"
          ? settings.discoverySearchEmbeddings.intervalMs
          : settings[job.intervalKey];
      if (!configured) return [];
      const intervalMs = Math.max(1, Math.floor(configured));
      if (!validNativeJobInterval(intervalMs))
        throw new Error(`${job.intervalKey} must be at most ${MAX_INTERVAL_MS} for a native job.`);
      return [
        Object.freeze({
          name,
          intervalMs,
          ...("recipientsKey" in job ? { recipients: settings[job.recipientsKey] } : {}),
        }),
      ];
    }),
  );
}
