import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { seedAuthoring } from "./pricing-authoring";
import { seedDryRuns } from "./pricing-dry-runs";
import { seedConnections } from "./pricing-economics";
import { seedHealth } from "./pricing-health-fixtures";
import { seedMarkets } from "./pricing-markets";
import { seedPolicies, seedShipping } from "./pricing-policies";
import { seedRecommendations } from "./pricing-recommendations";
import { ownWords, words } from "./pricing-words";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** The event of each source that a read asks for. Each has one more. */
export const noted = 3;
export const sources = [
  "pricing",
  "catalog",
  "inventory",
  "marketplace",
  "ordering",
  "fulfillment",
  "payments",
  "authenticity",
  "settlement",
  "channels",
  "identity",
] as const;

export const bulkKey = "pricing.bulk-reprice-ingestion";
export const managementKey = "pricing.repricing-management";
export const engineKey = "pricing.repricing-engine";
export const bulkPrices = {
  enabled: true,
  chunkSize: 200,
  yieldIntervalMs: 25,
  maxActiveJobsPerAccount: 1,
  maxRowsPerUpload: 250_000,
} as const;

/** A policy in force since yesterday, unless a change says otherwise. */
export const addPolicy = (db: PgQueryable, name: string, key: string, value: unknown, change: Row = {}) =>
  insert(db, "platform_policy_documents", {
    document_id: name,
    policy_key: key,
    context_name: "pricing",
    schema_summary: "",
    status: "active",
    value: JSON.stringify(value),
    effective_from: ago(day),
    created_at: ago(day),
    updated_at: ago(day),
    ...change,
  });

const unconfirmed = "We couldn't confirm every price. Download the results to see which listings to check.";
const stopped =
  "We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again.";

type Outcome = "applied" | "unchanged" | "failed" | "unconfirmed";
type Upload = Readonly<{
  status: "queued" | "running" | "completed" | "failed";
  /** How many rows were sent. */
  rows: number;
  message?: string | null;
  of?: string | null;
  outcomes?: Readonly<Partial<Record<Outcome, number>>>;
  change?: Row;
}>;

/** Uploads, by what is special about each. */
export const uploads: Readonly<Record<string, Upload>> = {
  running: { status: "running", rows: 9, message: words, outcomes: { applied: 2, unconfirmed: 1 } },
  done: { status: "completed", rows: 6, outcomes: { applied: 3, unchanged: 2, failed: 1 } },
  unsure: { status: "failed", rows: 5, message: unconfirmed, outcomes: { applied: 3, unconfirmed: 2 } },
  "sure at last": { status: "failed", rows: 5, message: unconfirmed, outcomes: { applied: 3, failed: 2 } },
  stopped: { status: "failed", rows: 4, message: stopped, outcomes: { applied: 1, failed: 3 } },
  "stopped and then settled": { status: "failed", rows: 4, message: stopped, outcomes: { applied: 1, unchanged: 3 } },
  "without a single row": { status: "failed", rows: 4, message: stopped },
  "with a message of its own": { status: "failed", rows: 1, message: words, outcomes: { applied: 1 } },
  "with more results than rows": { status: "completed", rows: 1, outcomes: { applied: 2 } },
  "without a message": {
    status: "completed",
    rows: 1,
    outcomes: { applied: 1 },
    change: { progress: { phase: "completed", nested: [{ note: words }, null, -0.25] } },
  },
  "of a stranger": { status: "queued", rows: 2, of: accounts.stranger },
  "of nobody": { status: "completed", rows: 2, of: null },
};
export const upload = (name: keyof typeof uploads) => id("job", Object.keys(uploads).indexOf(name) + 1);

async function seedUploads(db: PgTransactionalPool) {
  for (const [name, { status, rows, message = null, of = accounts.owner, outcomes = {}, change }] of Object.entries(
    uploads,
  )) {
    const ended = status === "completed" || status === "failed";
    await insert(db, "pricing_bulk_reprice_jobs", {
      job_id: upload(name),
      job_kind: "bulk-reprice",
      status,
      payload: { ...(of === null ? {} : { accountId: of }), rowCount: rows, sourceFilename: words },
      progress: { phase: status, completed: 0, total: 99, message, returnedAttempts: 1 },
      // What was true when it ended; the rows are what is told.
      result: ended ? { applied: 0, unchanged: 0, failed: 0, unconfirmed: rows, total: rows } : null,
      error_message: status === "failed" ? message : null,
      event_context: { audit: ownWords },
      // Nothing takes it.
      next_eligible_at: ago(-365 * day),
      created_at: ago(3 * hour),
      started_at: status === "queued" ? null : ago(2 * hour),
      completed_at: ended ? ago(hour) : null,
      updated_at: ago(minute),
      ...change,
    });
    let row = 0;
    for (const [outcome, count] of Object.entries(outcomes))
      for (let n = 0; n < count; n += 1)
        await insert(db, "pricing_bulk_reprice_rows", {
          job_id: upload(name),
          row_number: (row += 1),
          seller_sku: words,
          outcome,
          error_message: outcome === "failed" ? words : null,
          updated_at: ago(minute),
        });
  }
}

/** The policy of which an activity has several pages. */
export const busy = 4;
/** How many listings it has. */
export const listings = 60;
export const policyOf = (n: number) => id("rpp", n);
/** The start of today in UTC, and so long after it. */
const today = (after = 0) => new Date(Math.floor(Date.now() / day) * day + after).toISOString();

async function seedRepricing(db: PgTransactionalPool) {
  for (const [n, seller] of [
    [1, accounts.owner],
    [2, accounts.owner],
    [3, accounts.stranger],
    [busy, accounts.owner],
  ] as const) {
    await insert(db, "pricing_repricing_policies", {
      policy_id: policyOf(n),
      seller_account_id: seller,
      name: words,
      status: n === 2 ? "archived" : "active",
      scope_kind: "all-listings",
      rules: JSON.stringify([]),
      max_changes_per_day: 5,
      created_at: ago(90 * day),
      updated_at: ago(day),
    });
    for (const [place, resumed] of [null, null, ago(hour)].slice(n - 1).entries())
      await insert(db, "pricing_repricing_policy_listing_pauses", {
        listing_id: id("lst", 100 * n + place),
        policy_id: policyOf(n),
        paused_at: ago(day),
        resumed_at: resumed,
        updated_at: ago(hour),
      });
  }

  let listing = 0;
  const outcome = (change: Row, trace: unknown = {}, card = 1, product = "near-mint") => {
    listing += 1;
    return insert(db, "pricing_repricing_listing_outcomes", {
      listing_id: id("lst", listing),
      evaluation_id: id("rpe", listing),
      seller_account_id: accounts.owner,
      policy_id: policyOf(1),
      catalog_catalog_item_id: id("cat", card),
      product_id: product,
      evaluated_at: ago(minute),
      global_position: listing,
      trace: JSON.stringify(trace),
      floor_binding: false,
      ...change,
    });
  };
  // Held at the floor for as long as the usual policy asks, for less, and for as long as another one does.
  for (const days of [8, 7.01, 6.9, 3.5, 2])
    await outcome({ floor_binding: true, floor_binding_since: ago(days * day) });
  await outcome({ floor_binding: true, floor_binding_since: ago(30 * day), seller_account_id: accounts.stranger });
  const notify = { skipReason: "terminal-notify-only" };
  for (const since of [minute, 23 * hour, 25 * hour, -hour]) await outcome({ evaluated_at: ago(since) }, notify);
  const spent = { skipReason: "budget-exhausted" };
  for (const [policy, at] of [
    [2, today()],
    [1, today()],
    [1, today(1)],
    [1, today(day - 1)],
    [1, today(-1)],
    [1, today(day)],
  ] as const)
    await outcome({ policy_id: policyOf(policy), evaluated_at: at }, spent);
  await outcome({ seller_account_id: accounts.stranger }, spent);
  for (const [card, product, ahead] of [
    [2, "near-mint", hour],
    [2, "near-mint", 2 * hour],
    [2, "Lightly-played", hour],
    [1, "near-mint", hour],
    [3, "near-mint", -hour],
  ] as const)
    await outcome({ frozen_until: ago(-ahead) }, {}, card, product);
  for (const [seller, engaged] of [
    [accounts.owner, true],
    [accounts.stranger, false],
  ] as const)
    await insert(db, "pricing_repricing_halts", {
      seller_account_id: seller,
      engaged,
      engaged_at: ago(day),
      updated_at: ago(day),
      last_stream_version: 1,
    });
  for (const [seller, on, used] of [
    [accounts.owner, today(), 12],
    [accounts.owner, "2026-02-28", 7],
    [accounts.owner, "2024-02-29", 0],
    [accounts.stranger, "2026-02-28", 99],
  ] as const)
    await insert(db, "pricing_repricing_daily_change_budgets", {
      seller_account_id: seller,
      budget_day: on.slice(0, 10),
      changes_reserved: used,
      updated_at: ago(minute),
    });
}

const snap = (change: Row = {}) => ({
  outcome: "snapped",
  candidatePriceAmount: "4.99",
  policy: { discountedNet: 3, medianSellDays: 9, expectedCost: 1.2 },
  candidate: { discountedNet: 3.125, medianSellDays: 5, expectedCost: 0.8 },
  ...change,
});
const won = { outcome: "changed", skipReason: null, targetPriceAmount: "4.99", currentPriceAmount: "5.20" } as const;
const better = { discountedNet: 14.256, medianSellDays: 9, expectedCost: 0.8 } as const;
/** What a round made of a listing, one for each case. */
const traces: readonly unknown[] = [
  { ...won, shippingThresholdSnap: snap() },
  { ...won, outcome: "skipped", skipReason: "within-tolerance", shippingThresholdSnap: snap() },
  {
    ...won,
    outcome: "skipped",
    skipReason: "within-tolerance",
    currentPriceAmount: "4.99",
    shippingThresholdSnap: snap({ candidate: better }),
  },
  { ...won, outcome: "skipped", skipReason: "budget-exhausted", shippingThresholdSnap: snap() },
  { ...won, targetPriceAmount: "5.20", shippingThresholdSnap: snap() },
  { ...won, shippingThresholdSnap: snap({ outcome: "kept" }) },
  { ...won, shippingThresholdSnap: snap({ policy: null }) },
  { ...won, shippingThresholdSnap: snap({ candidate: null }) },
  { ...won, shippingThresholdSnap: snap({ candidate: { ...better, discountedNet: 3 } }) },
  { ...won, shippingThresholdSnap: snap({ candidate: { ...better, discountedNet: 3.0099 } }) },
  { ...won, shippingThresholdSnap: snap({ candidate: { ...better, medianSellDays: 2, expectedCost: 1.2 } }) },
  { ...won, shippingThresholdSnap: null, note: words },
  { outcome: "pause-requested", skipReason: "terminal-pause" },
  { outcome: "notify-only", skipReason: "anchor-chain-exhausted", flags: [words, null, { deep: [0.1] }] },
  ...[
    "terminal-hold",
    "currency-input-incomplete-or-mismatched",
    "manual-edit-conflict",
    "domain-no-op",
    "policy-precondition-failed",
    "spiral-breaker-frozen",
    "resume-hysteresis",
    "repause-cooldown",
    "command-error",
    "hopeless-forecast-hold",
    "nobody knows",
  ].map((skipReason) => ({ outcome: "skipped", skipReason })),
];
/** Numbers as a database may hold them. */
const odd = '{ "whole": 1.0, "small": 1e-7, "large": 1e21, "exact": 12345678901234567890, "cents": 4.990 }';

/** What was last applied to a listing under a shipping threshold, by case. */
const applications: readonly Row[] = [
  {},
  { decision: "kept" },
  { decision: "floor" },
  { currencyCode: null },
  { currencyCode: "EUR" },
  { policyId: policyOf(1) },
  { sellerAccountId: accounts.stranger },
  { priceAmount: "7.5" },
];

/** Listings of a policy that has more than a page of them, with their names and what sold. */
async function seedActivity(db: PgQueryable, marketplace: PgQueryable) {
  const applied = ago(10 * day);
  for (let n = 0; n < listings; n += 1) {
    const listing = id("lst", 1_000 + n);
    const application = applications[n];
    const [card, item] = [id("cat", 50 + (n % 7)), id("inv", n)];
    await insert(db, "pricing_repricing_listing_outcomes", {
      listing_id: listing,
      evaluation_id: id("rpe", 1_000 + n),
      seller_account_id: accounts.owner,
      policy_id: policyOf(busy),
      catalog_catalog_item_id: card,
      product_id: "near-mint",
      evaluated_at: ago(3 * day + n * minute),
      global_position: 1_000 + n,
      trace: n === traces.length ? odd : JSON.stringify(traces[n] ?? { outcome: "changed", skipReason: null }),
      floor_binding: false,
      shipping_application: application
        ? {
            sellerAccountId: accounts.owner,
            policyId: policyOf(busy),
            evaluationId: id("rpe", 900 + n),
            appliedAt: applied,
            priceAmount: "4.99",
            decision: "snapped",
            currencyCode: "USD",
            ...application,
          }
        : null,
    });
    if (n % 9 === 4)
      await insert(db, "pricing_repricing_policy_listing_pauses", {
        listing_id: listing,
        policy_id: policyOf(n === 4 ? 1 : busy),
        paused_at: ago(day),
        resumed_at: n === 13 ? ago(hour) : null,
        updated_at: ago(hour),
      });
    // Marketplace has no such listing of this seller, or has nothing to say of it.
    if (n % 5 !== 3)
      await insert(marketplace, "marketplace_listing_pages", {
        listing_id: listing,
        account_id: n % 5 === 2 ? accounts.stranger : accounts.owner,
        inventory_item_id: item,
        catalog_catalog_item_id: card,
        product_id: "near-mint",
        item_title: n % 5 === 1 ? null : words,
        item_subtitle: n % 5 === 0 ? null : `Listing ${n}`,
        product_summary: n % 4 === 0 ? null : "Form: Raw | Condition: Near Mint",
        price_amount: "4.99",
        quantity_cap: 1,
      });
    if (!application) continue;
    await insert(db, "pricing_market_listing_inputs", {
      listing_id: listing,
      seller_account_id: accounts.owner,
      inventory_item_id: item,
      catalog_catalog_item_id: card,
      product_id: "near-mint",
      price_amount: "4.99",
      quantity_cap: 1,
      status: "active",
      updated_at: ago(day),
    });
    const sales: readonly Row[] = [
      { quantity: 2 },
      { quantity: 3, sold_at: ago(9 * day) },
      { unit_price_amount: "7.50" },
      { currency_code: "EUR" },
      { currency_code: null },
      { excluded: true, exclusion_reason: "refunded" },
      { order_created_at: applied },
      { order_created_at: null },
      { sold_at: null },
      { sold_at: ago(-hour) },
      { product_id: "lightly-played" },
      { seller_account_id: accounts.stranger },
    ];
    // Nobody bought the third one.
    if (n !== 2)
      for (const [line, change] of sales.entries())
        await insert(db, "pricing_market_trades", {
          order_id: id("ord", n),
          line_id: id("oln", line),
          inventory_item_id: item,
          seller_account_id: accounts.owner,
          buyer_account_id: accounts.recovery,
          catalog_catalog_item_id: card,
          product_id: "near-mint",
          unit_price_amount: "4.99",
          currency_code: "USD",
          quantity: 1,
          sale_channel: "listing",
          order_created_at: ago(8 * day),
          sold_at: ago(7 * day),
          updated_at: ago(day),
          ...change,
        });
  }
}

export async function seedPricing(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    const db = api.pools.pricing;
    await addPolicy(db, "bulk prices", bulkKey, bulkPrices);
    await seedUploads(db);
    await seedRepricing(db);
    await seedActivity(db, api.pools.marketplace);
    for (const source of sources) await noteEvents(api.pools[source], source, noted + 1);
    const { repricingPolicies, repricingEngine } = api.runtime.services.pricing as Readonly<
      Record<"repricingPolicies" | "repricingEngine", unknown>
    >;
    await seedPolicies(db, repricingPolicies);
    await seedShipping(db);
    await seedAuthoring(db, api.pools.catalog);
    await seedDryRuns(db, repricingEngine, traces, odd);
    await seedRecommendations(db);
    await seedMarkets(db);
    await seedConnections(api.pools.channels);
    await seedHealth(db, api.pools["commercial-terms"], api.runtime.services.pricing);
    return { callers, secrets: [...tokens, ownWords, "Glurak"] };
  } finally {
    await api.close();
  }
}
