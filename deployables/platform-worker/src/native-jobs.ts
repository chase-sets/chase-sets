/**
 * The scheduled jobs the native host can run in place of their TypeScript
 * runners, by runner name: the context each works on, any further ones, and the
 * worker setting that holds its interval or, where the interval is fixed, the
 * interval itself. The host's registry is native/src/projections/jobs.rs. A job
 * due every second also has the query that finds a row while anything waits for
 * it: the worker asks it before it takes the host. A job that addresses people
 * also names the worker setting that lists them. One that asks Stripe is served
 * only beside the account the worker itself moves money on. One that looks for
 * something wrong acts only when it finds it, so its pass is then a warning.
 *
 * Both runtimes take the same lease and claim the same schedule row, so while a
 * job moves between them only one runs it for each interval.
 */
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
  // Settlement: returns the credit an expired spend hold reserved.
  "settlement.spend-hold-sweep": Object.freeze({
    targetContextName: "settlement",
    intervalKey: "spendHoldSweepIntervalMs",
  }),
  // Settlement: makes a seller's pending proceeds available once their clearance window has passed.
  "settlement.seller-funds-release": Object.freeze({
    targetContextName: "settlement",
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
  // Pricing: derives daily rollups, market states and product aggregates from the Trades Tape.
  "pricing.market-rollups-closer": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
  }),
  // Pricing: queues one evaluation a day of every product with an assigned listing.
  "pricing.repricing-drift-sweep": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
  }),
  // Pricing: requests each seller's digest of a closed day's repricing and compacts the facts behind it.
  "pricing.repricing-activity-digest": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
  }),
  // Pricing: grades the forecasts behind each goal version over the cohorts a day closed.
  "pricing.forecast-grading": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
  }),
  // Pricing: publishes a product's market price again when its sales, the policy or the day changed.
  "pricing.market-estimates-closer": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
  }),
  // Pricing: builds a product's demand curve again when its evidence or a policy changed.
  "pricing.demand-curve-closer": Object.freeze({
    targetContextName: "pricing",
    intervalKey: "marketRollupsCloserIntervalMs",
  }),
  // Pricing: ends the Evaluated Decisions a stopped worker left open, from what Catalog, Inventory and
  // Marketplace recorded for them.
  "pricing.evaluated-decision-recovery": Object.freeze({
    targetContextName: "pricing",
    furtherContextNames: Object.freeze(["catalog", "inventory", "marketplace"] as const),
    intervalMs: 60_000,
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
} as const);

export type NativeJobName = keyof typeof NATIVE_JOBS;
type IntervalKey = Extract<(typeof NATIVE_JOBS)[NativeJobName], { intervalKey: string }>["intervalKey"];
type RecipientsKey = Extract<(typeof NATIVE_JOBS)[NativeJobName], { recipientsKey: string }>["recipientsKey"];

/** A job the host is to serve, at the interval it claims its schedule for and, if it addresses people, to whom. */
export type NativeJobSchedule = Readonly<{ name: NativeJobName; intervalMs: number; recipients?: readonly string[] }>;

/** The Stripe account a job that asks Stripe uses: its secret key and, for another address than Stripe's own, that. */
export type NativeStripeAccount = Readonly<{ secretKey: string; apiBaseUrl?: string | undefined }>;

// The schedule row's interval is a Postgres integer.
const MAX_INTERVAL_MS = 2_147_483_647;

export function isNativeJobName(name: string): name is NativeJobName {
  return Object.hasOwn(NATIVE_JOBS, name);
}

export function validNativeJobInterval(intervalMs: number) {
  return Number.isSafeInteger(intervalMs) && intervalMs >= 1 && intervalMs <= MAX_INTERVAL_MS;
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
  if (!/^[!-9;-~]+$/u.test(secretKey)) return false;
  if (apiBaseUrl === undefined) return true;
  const url = URL.parse(apiBaseUrl);
  if (!url || url.href !== `${url.origin}/`) return false;
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  );
}

/** The contexts a job works on beyond its target and the control plane, in the order the host attests them. */
export function nativeJobFurtherContexts(name: NativeJobName): readonly string[] {
  const job = NATIVE_JOBS[name];
  return "furtherContextNames" in job ? job.furtherContextNames : [];
}

/** The host's environment variable for one of a job's settings. */
export function nativeJobVariable(name: NativeJobName, setting: "SOCKET" | "INTERVAL_MS" | "WAKES" | "RECIPIENTS") {
  return `NATIVE_JOB_${name.toUpperCase().replaceAll(/[.-]/gu, "_")}_${setting}`;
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
  settings: Readonly<Record<IntervalKey, number | null> & Record<RecipientsKey, readonly string[]>>,
): readonly NativeJobSchedule[] {
  return Object.freeze(
    names.flatMap((name): readonly NativeJobSchedule[] => {
      const job = NATIVE_JOBS[name];
      if ("intervalMs" in job) return [Object.freeze({ name, intervalMs: job.intervalMs })];
      const configured = settings[job.intervalKey];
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
