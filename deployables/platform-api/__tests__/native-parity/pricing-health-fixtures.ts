import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject as Json, JsonValue } from "@chase-sets/primitives/json";
import { accounts, id, insert } from "./callers";
import { body, context, everyRule } from "./pricing-policies";
import { words } from "./pricing-words";
import { ago, day, hour, minute } from "./times";

/** What a policy is of, but for its name. */
type Body = Readonly<{
  scope: Json;
  excludedListingIds: readonly string[];
  rules: readonly Json[];
  maxChangesPerDay: number;
}>;
const usual: Body = {
  scope: body.scope,
  excludedListingIds: [],
  rules: body.rules,
  maxChangesPerDay: body.maxChangesPerDay,
};
/** The only rule of a policy, with other sources of its price. */
const priced = (...anchorChain: readonly Json[]): readonly Json[] => [
  { ...body.rules[0]!, directive: { ...(body.rules[0]!.directive as Json), anchorChain } },
];
const goal = (goalId: string, parameters: Json = {}): Json => ({
  source: "curve-objective",
  goalId,
  goalVersion: 1,
  parameters,
});
/** Each goal as it is when nobody says otherwise. */
const goals = {
  "cash-target": goal("cash-target", { amount: 100, days: 30 }),
  "fixed-percentile": goal("fixed-percentile", { percentile: 65 }),
  "hold-value": goal("hold-value"),
  "profit-per-day": goal("profit-per-day"),
  "target-horizon": goal("target-horizon", { horizonDays: 30 }),
} as const;
type Goal = keyof typeof goals;

/** The cards of one seller's stock. */
const card = (n: number) => id("cat", 7_000 + n);
const near = "near-mint";
type Listing = Readonly<{ card: number; price: string; currency?: string | null; count?: number; more?: Json }>;
/** That stock. */
const shelf: readonly Listing[] = [
  { card: 1, price: "10.00" },
  { card: 2, price: "25.50", count: 2 },
  { card: 3, price: "5.00" },
  { card: 4, price: "7.25", more: { inventory_item_id: null } },
  { card: 1, price: "12.00" },
  { card: 5, price: "8.00", currency: "EUR" },
  { card: 2, price: "9.00", currency: null },
  { card: 6, price: "0.05", currency: "usd" },
  { card: 1, price: "99.00", more: { status: "paused" } },
  { card: 7, price: "3.10" },
  { card: 8, price: "4.00" },
  { card: 9, price: "150.00" },
];
const listing = (n: number) => id("lst", 7_000 + n);
const stock = (n: number) => id("inv", 7_000 + n);

/**
 * Lists more of that stock, before all of it. The first 500 have no currency, so what a stock is told in is
 * decided by the listing after them. The Economics of a few are known.
 */
export const listMore = (db: PgQueryable, from: number, to: number) =>
  db.query(
    `INSERT INTO pricing_market_listing_inputs
       (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
        price_currency_code, quantity_cap, status, updated_at)
     SELECT 'lst_01H0000000' || lpad((6000 + n)::text, 16, '0'), $1, CASE WHEN n % 50 = 1 THEN $2 END,
            ($3::text[])[n % 9 + 1], $4, (n % 37 + 1)::numeric + 0.25,
            CASE WHEN n > 500 THEN (ARRAY['USD', 'EUR'])[n % 2 + 1] END, 1, 'active', $5
       FROM generate_series($6::int, $7::int) AS n`,
    [accounts.recovery, stock(0), [1, 2, 3, 4, 5, 6, 7, 8, 9].map(card), near, ago(day), from, to],
  );
/** Takes all of those away again. */
export const listNoMore = (db: PgQueryable) =>
  db.query("DELETE FROM pricing_market_listing_inputs WHERE seller_account_id = $1 AND listing_id < $2", [
    accounts.recovery,
    listing(0),
  ]);

/** What a run made of one of them. */
type Trace = Readonly<{
  n: number;
  /** Whether its Economics are known. */
  known?: boolean;
  curve?: number | null;
  health?: Json;
  flags?: string;
  delta?: number | null;
}>;
const traces: readonly Trace[] = [
  { n: 0, delta: 15 },
  { n: 1, delta: -20, curve: 1 },
  { n: 3, known: false, curve: null, delta: null },
];
type Run = Readonly<{
  /** By currency, what it earns in a day. */
  profit?: Readonly<Record<string, number | null>>;
  turn?: number | null;
  wait?: number | null;
  asked?: number;
  captured?: number;
  traces?: readonly Trace[];
  /** What is special about its row and the row of its job. */
  row?: Json;
  job?: Json;
}>;
const waiting = (status: string, job = status): Run => ({
  row: { status, completed_at: null, health: null, summary: null },
  job: { status: job },
});

type Policy = Readonly<{
  of?: Partial<Body>;
  /** The runs of the policy itself: one when it is compared with goals, unless it says otherwise. */
  runs?: readonly Run[];
  compared?: Partial<Readonly<Record<Goal, Run>>>;
  /** What its stream says after it was made. */
  then?: readonly Readonly<{ eventType: string; payload: Json }>[];
  /** What its seller is told to do, or else how it is told, or that it is not. */
  told: string;
}>;
const alike: Run = { profit: { USD: 1.004 } };
const same: Readonly<Record<Goal, Run>> = {
  "cash-target": alike,
  "fixed-percentile": alike,
  "hold-value": alike,
  "profit-per-day": alike,
  "target-horizon": alike,
};
const seen = (...of: readonly Trace[]): readonly Run[] => [{ traces: of }];
const only = (...listingIds: readonly string[]): Partial<Body> => ({ scope: { kind: "listing-set", listingIds } });
/** Policies of one seller, by what is special about each. */
export const cases = {
  untouched: { told: "compute-verdict" },
  "with a goal that earns more": {
    compared: {
      ...same,
      "fixed-percentile": { profit: { USD: 2.5 }, turn: 0.3, wait: 6 },
      "hold-value": { profit: { USD: 2.501 }, turn: 0.2, wait: 1 },
      "profit-per-day": { profit: { USD: null } },
      "target-horizon": { profit: { USD: 2.5 }, turn: 0.3, wait: 3.5 },
    },
    told: "switch",
  },
  "with goals that earn as much": { compared: same, told: "no-change" },
  "with a few goals": { compared: { "hold-value": alike }, told: "compare-goals" },
  "with value at risk": {
    runs: seen(
      { n: 0, health: { risk: "hopeless" }, flags: "{floor-binding}" },
      { n: 1, curve: 1, health: { risk: "slow" }, delta: -3 },
      { n: 3, curve: null, known: false, health: { modeledReason: "stale-curve", risk: "unknown" } },
      { n: 11, known: false, curve: 1 },
    ),
    compared: { "cash-target": { profit: { USD: 0.5 }, traces: [{ n: 0 }, { n: 1, curve: 1 }] } },
    told: "attention",
  },
  "with goals of other Economics": {
    compared: { "cash-target": { profit: { USD: 9 }, traces: traces.slice(1) } },
    told: "refresh",
  },
  "in two currencies": { runs: [{ profit: { USD: 1, EUR: 2 } }], compared: same, told: "no-change" },
  "in yen": {
    runs: [{ profit: { JPY: 1.4 }, wait: null }],
    compared: { "cash-target": { profit: { JPY: 1.49 } }, "hold-value": { profit: { JPY: 1.5 }, wait: 2 } },
    told: "switch",
  },
  "without a profit": { runs: [{ profit: { USD: null }, turn: null, wait: null }], compared: same, told: "no-change" },
  "of a price that changed": {
    runs: seen({ n: 0, health: { currentPriceAmount: "9.99" } }),
    compared: same,
    told: "compute-verdict",
  },
  "of a quantity that changed": { runs: seen({ n: 1, curve: 1, health: { quantity: 1 } }), told: "compute-verdict" },
  "of a listing that is gone": { runs: seen({ n: 0 }, { n: 99 }), told: "compute-verdict" },
  "of before its curve": { runs: [{ captured: 11 * day }], told: "compute-verdict" },
  "of an older curve": { runs: seen({ n: 0, curve: 1 }), told: "compute-verdict" },
  "of a curve that is stale": { runs: seen({ n: 10, curve: 1 }), told: "compute-verdict" },
  "that changed after its run": {
    runs: [{}],
    compared: { "cash-target": {}, "hold-value": { asked: 30 * minute } },
    then: [
      {
        eventType: "pricing.repricing-policy.revised",
        payload: { ...usual, name: words, authoringIntent: null, revisedAt: ago(hour) },
      },
    ],
    told: "compute-verdict",
  },
  "that waits for goals": {
    compared: {
      "cash-target": waiting("queued"),
      "fixed-percentile": waiting("running"),
      "hold-value": waiting("running", "failed"),
      // Older than the run it would be compared with.
      "profit-per-day": { asked: 5 * hour },
      "target-horizon": { traces: [{ n: 99 }] },
    },
    told: "compare-goals",
  },
  "that waits for a run": { runs: [{}, waiting("queued")], told: "compare-goals" },
  "that waited for a run in vain": { runs: [waiting("queued", "failed")], told: "compute-verdict" },
  "with two runs": {
    runs: [{ profit: { USD: 3 }, asked: 4 * hour }, { profit: { USD: 4 } }],
    compared: { "cash-target": { profit: { USD: 3.5 } } },
    told: "compare-goals",
  },
  "that has a goal": {
    of: { rules: priced(goal("hold-value"), goals["fixed-percentile"], { source: "last-sold" }) },
    compared: { "hold-value": { profit: { USD: 2 } } },
    told: "switch",
  },
  // Its run is the one of that goal as well.
  "that has a goal alone": {
    of: { rules: priced(goals["hold-value"]) },
    runs: [{ profit: { USD: 2 } }],
    told: "compare-goals",
  },
  "of some listings": { of: only(listing(9), listing(1)), told: "compute-verdict" },
  "of some cards": {
    of: { scope: { kind: "catalog-filter", categoryIds: [id("cat", 799)] }, excludedListingIds: [listing(1)] },
    told: "compute-verdict",
  },
  "of stock nobody counts": { of: only(listing(3)), told: "compute-verdict" },
  "of a listing without a currency": { of: only(listing(6)), told: "compute-verdict" },
  "of nothing": { of: only(listing(99)), told: "compute-verdict" },
  "of many rules": { of: { rules: everyRule }, runs: [{}, waiting("running")], told: "advanced-editor" },
  "of a rule for some": { of: { rules: [everyRule[0]!] }, told: "advanced-editor" },
  "of no rule": { of: { rules: [] }, told: "create-editor" },
  "that is paused": {
    then: [{ eventType: "pricing.repricing-policy.paused", payload: { pausedAt: ago(hour) } }],
    told: "nothing",
  },
} as const satisfies Readonly<Record<string, Policy>>;
export type Name = keyof typeof cases;
export const names = Object.keys(cases) as Name[];
export const idOf = (name: Name) => id("rpp", 700 + names.indexOf(name));
/** A policy of a seller who has halted all repricing. */
export const halted = id("rpp", 20);

type Services = Readonly<{
  repricingEngine: Readonly<{
    enqueueDryRun: (input: Json, by: EventStoreContext) => Promise<Readonly<{ dryRunId: string }> | null>;
  }>;
  economics: Readonly<{
    overrides: Readonly<{
      execute: (input: Readonly<{ key: Json; command: Json; context: EventStoreContext }>) => Promise<unknown>;
    }>;
  }>;
}>;

/** What a run says of a currency, as far as Pricing Health looks at it, and some words more. */
const summed = (profit: number | null, turn: number | null, wait: number | null): Json => ({
  listedValueAmount: "61.00",
  modeledValueAmount: "58.20",
  coverage: { listingCount: 2, unitCount: 3, unitRatio: 0.75, boundStatusCount: 1, missingReasons: { [words]: 1 } },
  expectedWait: { medianDays: wait, p90Days: wait === null ? null : wait * 2.5 },
  profitPerDay: { value: profit, cycleDays: null },
  capitalTurn: { value: turn, unavailableReason: null },
});

/** A run a seller asked for, as if it had been made since. */
async function seedRun(
  db: PgQueryable,
  { repricingEngine }: Services,
  account: string,
  policy: string,
  of: Body,
  run: Run,
  usually: number,
) {
  const taken = await repricingEngine.enqueueDryRun(
    { sellerAccountId: account, replacingPolicyId: policy, body: of },
    context,
  );
  if (!taken) throw new Error(`the run of ${policy} was not taken`);
  const { profit = { USD: 1 }, turn = 0.1, wait = 5, asked = usually, captured = asked } = run;
  const made = run.traces ?? traces;
  const change = async (table: string, key: string, values: Json) => {
    const sets = Object.keys(values).map((name, n) => `${name} = $${n + 2}`);
    const written = Object.values(values).map((value) =>
      value !== null && typeof value === "object" ? JSON.stringify(value) : value,
    );
    await db.query(`UPDATE ${table} SET ${sets.join(", ")} WHERE ${key} = $1`, [taken.dryRunId, ...written]);
  };
  await change("pricing_repricing_dry_runs", "dry_run_id", {
    status: "completed",
    requested_at: ago(asked),
    completed_at: ago(asked - minute),
    updated_at: ago(asked - minute),
    summary: {
      listingsEvaluated: made.length,
      outcomes: { skipped: 1, "notify-only": 2 },
      skipReasons: { "within-tolerance": 1, "no-anchor": 3 },
      flags: { "floor-binding": 1 },
      deltaBuckets: {},
      withinTolerance: 1,
    },
    health: {
      capturedAt: ago(captured).replace("456Z", "Z"),
      population: { listingCount: made.length, note: words },
      currencies: Object.fromEntries(Object.entries(profit).map(([code, value]) => [code, summed(value, turn, wait)])),
    },
    ...run.row,
  });
  // Nothing takes its job.
  await change("pricing_repricing_dry_run_jobs", "job_id", {
    status: "completed",
    next_eligible_at: ago(-365 * day),
    ...run.job,
  });
  if (run.row) return;
  for (const { n, known = true, curve = 2, flags = "{}", delta = 0, health } of made)
    await insert(db, "pricing_repricing_dry_run_traces", {
      dry_run_id: taken.dryRunId,
      seller_account_id: account,
      listing_id: listing(n),
      outcome: delta ? "changed" : "skipped",
      flags,
      delta_cents: delta,
      trace: {},
      health: {
        listingId: listing(n),
        quantity: shelf[n]?.count ?? 1,
        currentPriceAmount: shelf[n]?.price ?? "1.00",
        currencyCode: "USD",
        modeled: curve === null ? null : { medianDays: 5, curveVersion: curve },
        modeledReason: curve === null ? "no-curve" : null,
        economics: known ? { resolution: "resolved" } : null,
        risk: "none",
        ...health,
      },
    });
}

type Point = readonly [percentile: number, price: string, interval: number | null, median: number | null, more?: Json];
const ladder: readonly Point[] = [
  [10, "6.00", 0.5, 0.35],
  [40, "8.00", 2, 2.1],
  [65, "10.50", 6.5, 9.25],
  [90, "13.00", 40, 61.125],
];
/** The versions of the curve of each card. The last is in force, unless it says otherwise. */
const curves: Readonly<Record<number, readonly Readonly<{ points: readonly Point[]; more?: Json }>[]>> = {
  1: [{ points: ladder.slice(1, 2), more: { superseded_at: ago(9 * day) } }, { points: ladder }],
  2: [
    {
      points: [
        [50, "24.00", 3, 3.5],
        [75, "31.00", 900, 1_200, { hopeless: true }],
      ],
    },
  ],
  3: [{ points: ladder, more: { currency_code: "EUR" } }],
  5: [{ points: ladder, more: { currency_code: "EUR" } }],
  6: [{ points: ladder, more: { currency_code: null } }],
  7: [{ points: ladder.slice(0, 3) }, { points: ladder.slice(0, 1), more: { built_at: ago(-day) } }],
  8: [{ points: ladder.slice(0, 2), more: { fresh_until: ago(day) } }],
  9: [{ points: [[50, "140.00", null, null, { supply_status: "unavailable", competing_seller_count: null }]] }],
};
/** The product line of each card but the fourth, which Pricing has never heard of. */
const lines = [
  ["ref_b", "Zweite Reihe"],
  ["ref_a", null],
  [null, null],
  null,
  ["ref_b", "Zweite Reihe"],
  ["Ref_a", words],
  ["ref_a", null],
  ["ref_a", null],
  [null, words],
] as const;

async function seedShelf(db: PgQueryable) {
  for (const [n, line] of lines.entries())
    if (line)
      await insert(db, "pricing_catalog_item_inputs", {
        catalog_item_id: card(n + 1),
        title: words,
        status: "active",
        category_ids: n === 1 || n === 2 ? `{${id("cat", 799)}}` : "{}",
        product_line_reference_id: line[0],
        product_line_name: line[1],
        product_line_version: line[0] === null ? null : 1,
        updated_at: ago(day),
      });
  for (const [n, { card: of, price, currency = "USD", count = 1, more }] of shelf.entries()) {
    await insert(db, "pricing_market_listing_inputs", {
      listing_id: listing(n),
      seller_account_id: accounts.recovery,
      inventory_item_id: stock(n),
      catalog_catalog_item_id: card(of),
      product_id: near,
      price_amount: price,
      price_currency_code: currency,
      quantity_cap: count,
      status: "active",
      updated_at: ago(day),
      ...more,
    });
    // Nobody knows what every third one cost, one is sold out, and one was bought in another currency.
    const isUnknown = n % 3 === 1;
    await insert(db, "pricing_inventory_item_inputs", {
      item_id: stock(n),
      seller_account_id: accounts.recovery,
      catalog_catalog_item_id: card(of),
      product_id: near,
      total_quantity: n === 4 ? 0 : count,
      acquisition_cost_amount: isUnknown ? null : (Number(price) * 0.6).toFixed(2),
      acquisition_cost_currency_code: isUnknown ? null : n === 2 ? "CAD" : "USD",
      updated_at: ago(day),
      last_stream_version: 1,
    });
  }
  for (const [of, versions] of Object.entries(curves))
    for (const [index, { points, more }] of versions.entries()) {
      const key = { catalog_item_id: card(Number(of)), product_id: near, version: index + 1 };
      await insert(db, "pricing_demand_curve_versions", {
        ...key,
        provider_condition: "Near Mint",
        provider_variant: "Normal",
        provider_language: "English",
        fingerprint: "parity",
        model_version: "parity",
        policy_revision_id: "parity",
        ladder_method: "parity",
        exposure_start_reason: "history-window",
        sales_coverage: "parity",
        supply_status: "observed",
        built_at: ago((12 - 2 * index) * day),
        currency_code: "USD",
        fresh_until: ago(-10 * day),
        ...more,
      });
      for (const [percentile, price, interval, median, own] of points)
        await insert(db, "pricing_demand_curve_points", {
          ...key,
          percentile,
          price_amount: price,
          buyer_arrival_interval_days: interval,
          competing_seller_count: 2,
          store_win_share: "0.3333333333",
          median_sell_days: median,
          qualifying_sale_count: 30,
          history_capped: false,
          hopeless: false,
          supply_status: "observed",
          ...own,
        });
    }
  // Enough was bought and sold to tell for how long stock is held.
  for (let n = 0; n < 7; n += 1) {
    await insert(db, "pricing_inventory_acquisition_lots", {
      account_id: accounts.recovery,
      inventory_item_id: stock(n),
      event_stream_version: 1,
      quantity: 2,
      occurrence_kind: "occurred",
      acquired_at: ago((40 + n) * day),
      occurrence_source: "seller-supplied",
      last_source_event_id: id("evt", 7_000 + n),
      last_source_event_recorded_at: ago(20 * day),
    });
    await insert(db, "pricing_market_trades", {
      order_id: id("ord", 7_000 + n),
      line_id: id("oln", 1),
      inventory_item_id: stock(n),
      seller_account_id: accounts.recovery,
      buyer_account_id: accounts.stranger,
      catalog_catalog_item_id: card(shelf[n]!.card),
      product_id: near,
      unit_price_amount: shelf[n]!.price,
      currency_code: "USD",
      quantity: 1,
      sale_channel: "listing",
      order_created_at: ago(21 * day),
      sold_at: ago((20 - 2 * n) * day),
      updated_at: ago(day),
    });
  }
  // What Economics say they were last told, which is before what any read waits for.
  for (const [projection, source] of [
    ["pricing-inventory-input-projection", "inventory"],
    ["pricing-market-trades-projection", "ordering"],
  ] as const)
    await insert(db, "event_subscription_checkpoints", {
      checkpoint_key: `${projection}:${source}:v3`,
      projection_name: projection,
      source_context_name: source,
      subscription_version: 3,
      last_global_position: 1,
      updated_at: ago(hour),
    });
}

/** The rules forecasts are graded by, as a grade names them. */
const gradedBy = (grace: number, ...horizons: readonly number[]) =>
  `grading-v1;grace=${grace};horizons=${horizons.join(",")}`;
async function seedGrades(db: PgQueryable) {
  const grade = { count: 30, soldShare: 0.6, expectedShare: 0.7, brier: 0.2, baseRateBrier: 0.24, deciles: [words] };
  const other = gradedBy(0, 7, 21);
  const rows: readonly Json[] = [
    {},
    { closed_on: ago(9 * day).slice(0, 10), grade: { ...grade, soldShare: 0.1 } },
    { closed_on: ago(-day).slice(0, 10) },
    { horizon_days: 14, grade: { ...grade, count: 29 } },
    { horizon_days: 7 },
    { model: "second", grade: { ...grade, brier: null } },
    { model: "third", grade: { count: 31.5, soldShare: 1 } },
    { model: "fourth", role: "shadow" },
    { model: "fifth", rules_version: gradedBy(1, 14, 21, 28) },
    { model: "sixth", goal_version: 2 },
    { forecast_kind: "buyer-choice" },
    { goal_id: "hold-value", grade: { count: 400, soldShare: 1e-7, expectedShare: 0 } },
    { goal_id: "cash-target" },
    { model: "seventh", rules_version: other, horizon_days: 7, grade: { ...grade, count: 10 } },
    { model: "seventh", rules_version: other, grade: { ...grade, count: 9 } },
  ];
  for (const change of rows)
    await insert(db, "pricing_forecast_grades", {
      goal_id: "fixed-percentile",
      goal_version: 1,
      role: "incumbent",
      forecast_kind: "curve",
      model: "first",
      horizon_days: 21,
      closed_on: ago(2 * day).slice(0, 10),
      rules_version: gradedBy(2, 14, 21, 28),
      input_version: "parity",
      grade,
      graded_at: ago(day),
      ...change,
    });
}

/** Policies with what they came to, the stock they are of, and what their seller is charged. */
export async function seedHealth(db: PgTransactionalPool, terms: PgQueryable, own: unknown) {
  const services = own as Services;
  const store = createPostgresEventStore({ pool: db });
  await seedShelf(db);
  await seedGrades(db);
  const make = async (policyId: string, accountId: string, of: Body, then: Policy["then"] = []) => {
    const createdAt = ago(30 * day).replace("456Z", "Z");
    const payload = { policyId, accountId, name: words, ...of, createdAt };
    await store.appendToStream({
      streamId: `pricing.repricing-policy-${policyId}`,
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: "pricing.repricing-policy.created", payload }, ...then],
    });
    await insert(db, "pricing_repricing_policies", {
      policy_id: policyId,
      seller_account_id: accountId,
      name: words,
      status: "active",
      scope_kind: "all-listings",
      rules: "[]",
      max_changes_per_day: 5,
      created_at: createdAt,
      updated_at: ago(Number(policyId.slice(-3)) * minute),
    });
  };
  const by = (seller: string, policy: string, of: Body, run: Run, asked: number) =>
    seedRun(db, services, seller, policy, of, run, asked);
  const seller = accounts.recovery;
  for (const [name, { of: change, runs, compared, then }] of Object.entries(cases) as [Name, Policy][]) {
    const [policy, of] = [idOf(name), { ...usual, ...change }];
    await make(policy, seller, of, then);
    for (const [n, run] of (runs ?? (compared ? [{}] : [])).entries())
      await by(seller, policy, of, run, 3 * hour - n * minute);
    for (const [to, run] of Object.entries(compared ?? {}) as [Goal, Run][])
      await by(seller, policy, aimed(of, goals[to]), run, 2 * hour);
  }
  const longer = aimed(usual, goal("target-horizon", { horizonDays: 60 }));
  await by(seller, idOf("with a few goals"), longer, { profit: { USD: 7.125 } }, hour);
  // One of the policies that are there without it.
  await by(accounts.owner, halted, usual, { traces: [] }, hour);

  // The fees that are published, in force since before anything here.
  await insert(terms, "platform_policy_documents", {
    document_id: "published",
    policy_key: "commercial-terms.marketplace-sales-fee-schedule",
    context_name: "commercial-terms",
    schema_summary: "",
    status: "active",
    value: {
      label: "Standard seller terms",
      marketplaceSalesFeePercentageBps: 500,
      marketplaceSalesFeeFixedAmount: "0.00",
      marketplaceSalesFeeCapAmount: "25.00",
      shippingAllowancePercentageBps: 500,
    },
    effective_from: ago(90 * day),
    created_at: ago(90 * day),
    updated_at: ago(90 * day),
  });

  await insert(terms, "commercial_terms_account_pages", {
    account_id: seller,
    name: "Recovery (legal)",
    display_name: "Recovery",
    account_type: "business",
    status: "active",
    updated_at: ago(day),
  });
  const overridden: readonly (readonly [factName: string, value: JsonValue])[] = [
    ["turnaroundDays", 12],
    ["dailyReturnHurdle", 0.002],
  ];
  for (const [expectedVersion, [factName, value]] of overridden.entries())
    await services.economics.overrides.execute({
      key: { accountId: seller, scopeKey: "native-marketplace", currency: "usd" },
      command: {
        type: "SetEconomicsFactOverride",
        expectedVersion,
        factName,
        value,
        setAt: ago(day - expectedVersion * hour).replace("456Z", "Z"),
      },
      context,
    });
}

/** A policy that aims for a goal instead. */
function aimed(of: Body, anchor: Json): Body {
  const rule = of.rules[0]!;
  return { ...of, rules: [{ ...rule, directive: { ...(rule.directive as Json), anchorChain: [anchor] } }] };
}
