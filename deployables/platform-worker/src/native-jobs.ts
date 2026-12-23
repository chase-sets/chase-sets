/**
 * The scheduled jobs the native host can run in place of their TypeScript
 * runners, by runner name: the context each works on, and the worker setting that
 * holds its interval or, where its context fixes one, the interval itself. The
 * host's registry is native/src/projections/jobs.rs. A job due every second also
 * has the query that finds a row while anything waits for it: the worker asks it
 * before it takes the host.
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
} as const);

export type NativeJobName = keyof typeof NATIVE_JOBS;
type IntervalKey = Extract<(typeof NATIVE_JOBS)[NativeJobName], { intervalKey: string }>["intervalKey"];

/** A job the host is to serve, at the interval it claims its schedule for. */
export type NativeJobSchedule = Readonly<{ name: NativeJobName; intervalMs: number }>;

// The schedule row's interval is a Postgres integer.
const MAX_INTERVAL_MS = 2_147_483_647;

export function isNativeJobName(name: string): name is NativeJobName {
  return Object.hasOwn(NATIVE_JOBS, name);
}

export function validNativeJobInterval(intervalMs: number) {
  return Number.isSafeInteger(intervalMs) && intervalMs >= 1 && intervalMs <= MAX_INTERVAL_MS;
}

/** The host's environment variable for one of a job's settings. */
export function nativeJobVariable(name: NativeJobName, setting: "SOCKET" | "INTERVAL_MS" | "WAKES") {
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
  intervals: Readonly<Record<IntervalKey, number | null>>,
): readonly NativeJobSchedule[] {
  return Object.freeze(
    names.flatMap((name) => {
      const job = NATIVE_JOBS[name];
      if ("intervalMs" in job) return [Object.freeze({ name, intervalMs: job.intervalMs })];
      const configured = intervals[job.intervalKey];
      if (!configured) return [];
      const intervalMs = Math.max(1, Math.floor(configured));
      if (!validNativeJobInterval(intervalMs))
        throw new Error(`${job.intervalKey} must be at most ${MAX_INTERVAL_MS} for a native job.`);
      return [Object.freeze({ name, intervalMs })];
    }),
  );
}
