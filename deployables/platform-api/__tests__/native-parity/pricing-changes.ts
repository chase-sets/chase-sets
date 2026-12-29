import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import type { Subscribed } from "./freshness";
import { unread as unreadable } from "./payments-reads";
import {
  addPolicy,
  bulkKey,
  busy,
  engineKey,
  bulkPrices,
  managementKey,
  noted,
  sources,
  upload,
} from "./pricing-fixtures";
import { categories, prerequisites } from "./pricing-authoring";
import { chained } from "./pricing-configuration";
import { dryRun, dryRuns } from "./pricing-dry-runs";
import { health, otherwise } from "./pricing-health";
import { marketPolicies, pages, series, sold, stats } from "./pricing-markets";
import { dollars, halt, policies as kept, policy, requests } from "./pricing-policies";
import { job as recommendationJob, jobPath, recommendation, recommendations } from "./pricing-recommendations";
import { activityOf, budget, bulk, job, summary } from "./pricing-reads";
import { ago, day, hour, minute } from "./times";

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "pricing").query(sql, [...values]);
};

/** The TypeScript API keeps the policies it has read for a second. */
const forgotten = () => new Promise((resolve) => setTimeout(resolve, 1_200));

export async function policies(bench: Bench) {
  const { compare, at, databases } = bench;
  const add = async (name: string, key: string, value: unknown, change?: Readonly<Record<string, unknown>>) => {
    for (const side of sides) await addPolicy(databases.on(side, "pricing"), name, key, value, change);
  };
  const clear = (key: string) =>
    everywhere(bench, "DELETE FROM platform_policy_documents WHERE policy_key = $1", [key]);

  /** The TypeScript API says it in text, as of an address nobody has. */
  const isOff = async (when: string) => {
    await forgotten();
    for (const [path, caller] of [
      [bulk, "owner"],
      [bulk, "nobody"],
      [job("done"), "owner"],
      [job("done"), "nobody"],
      [job("done"), "viewer"],
      [`${bulk}/template.csv`, "nobody"],
      [`${job("done")}/results.csv`, "owner"],
      [`${job("done")}/results.csv`, "nobody"],
    ] as const satisfies readonly (readonly [string, CallerName])[]) {
      const name = `${path} of ${caller} ${when}`;
      const incumbent = await compare.alone(name, "typescript", at(path, caller), "front", 404);
      compare.note(name, incumbent.text === "404 Not Found" ? null : `is ${incumbent.text}`);
      const native = await compare.alone(name, "native", at(path, caller), "front", 404);
      compare.note(name, native.text === '{"error":{"code":"not_found"}}' ? null : `is ${native.text}`);
    }
  };
  const isOn = async (when: string) => {
    await forgotten();
    for (const [path, caller, status] of [
      [bulk, "owner", 200],
      [bulk, "nobody", 401],
      [job("done"), "owner", 200],
      [job("done"), "nobody", 401],
      [job("done"), "viewer", 403],
      [`${bulk}/template.csv`, "nobody", 200],
      [`${job("done")}/results.csv`, "owner", 200],
      [`${job("done")}/results.csv`, "nobody", 401],
    ] as const)
      await compare.same(`${path} of ${caller} ${when}`, status, at(path, caller));
  };
  await clear(bulkKey);
  await isOff("without a policy");
  await add("expired", bulkKey, bulkPrices, { effective_until: ago(hour) });
  await add("future", bulkKey, bulkPrices, { effective_from: ago(-hour) });
  await add("retired", bulkKey, bulkPrices, { status: "superseded" });
  await add("other", `${bulkKey}-2`, bulkPrices);
  await isOff("with policies that are not in force");
  await add("current", bulkKey, bulkPrices, { effective_until: ago(-hour) });
  await isOn("with a policy in force");
  await add("later", bulkKey, { ...bulkPrices, enabled: false }, { effective_from: ago(hour) });
  await isOff("by a later policy");
  await add("updated", bulkKey, bulkPrices, { effective_from: ago(hour), updated_at: ago(minute) });
  await isOn("by a policy that was written later");
  await add("unreadable", bulkKey, { ...bulkPrices, chunkSize: 501 }, { effective_from: ago(minute) });
  await forgotten();
  for (const path of [bulk, job("done")]) await unreadable(bench, `${path} by no policy`, at(path, "owner"), 500);
  await clear(bulkKey);
  await add("again", bulkKey, bulkPrices);
  await isOn("again");

  /** How many listings have been at their floor for so long. */
  const held = async (when: string, count: number) => {
    await forgotten();
    const { native } = await compare.same(when, 200, at(summary, "owner"));
    const { floorBinding } = native.json<Readonly<{ floorBinding: number }>>();
    compare.note(when, floorBinding === count ? null : `is ${floorBinding}`);
  };
  await held("the usual days at a floor", 2);
  await add("days", managementKey, { floorBindingAlertDays: 3 });
  await held("three days at a floor", 4);
  await add("no days", managementKey, { digestSettleMinutes: 5 }, { effective_from: ago(hour) });
  await held("a policy that names no days", 2);
  await add("odd days", managementKey, { floorBindingAlertDays: 0 }, { effective_from: ago(minute) });
  await forgotten();
  await unreadable(bench, "days nobody can read", at(summary, "owner"), 500);
  await clear(managementKey);
  await held("the usual days again", 2);

  /** What the terms of shipping of a policy say of a seller's orders in so many days. */
  const shipped = async (when: string, ...parts: readonly string[]) => {
    await forgotten();
    const { native } = await compare.same(when, 200, at(policy("rich"), "owner"));
    for (const part of parts) compare.note(when, native.text.includes(part) ? null : `has no ${part}`);
  };
  const engine = {
    productRoundCooldownMinutes: 30,
    pauseResumeStableHours: 12,
    repauseCooldownHours: 1,
    lastSoldFreshForDays: 30,
    hardAskOutlierPriceRatio: 10,
  };
  await shipped("orders of the usual days", `"eligibleOrders":${dollars}`);
  await add("ten days", engineKey, { ...engine, shippingBasketHistoryDays: 10 });
  await shipped("orders of ten days", `"eligibleOrders":${dollars / 5}`);
  await add("no days of orders", engineKey, engine, { effective_from: ago(hour) });
  await shipped("orders of days no policy names", `"eligibleOrders":${dollars}`);
  await add(
    "odd days of orders",
    engineKey,
    { ...engine, shippingBasketHistoryDays: 0 },
    { effective_from: ago(minute) },
  );
  await shipped("orders of days nobody can read", '"evidenceUnavailable":true');
  await clear(engineKey);
  await shipped("orders of the usual days again", `"eligibleOrders":${dollars}`);

  await marketPolicies(bench, add, (name, path) => unreadable(bench, name, at(path, "nobody"), 500));
  await otherwise(bench, forgotten);
}

/** Stored data nobody writes. */
export async function unread(bench: Bench) {
  const { compare, at, databases } = bench;
  const [name, ask] = ["an upload whose progress is no object", at(job("done"), "owner")];
  const progress = (value: string) =>
    everywhere(bench, "UPDATE pricing_bulk_reprice_jobs SET progress = $1 WHERE job_id = $2", [value, upload("done")]);
  await progress("[]");
  await compare.alone(name, "typescript", ask, "front", 200);
  await compare.alone(name, "native", ask, "front", 500);
  await progress('{ "phase": "completed", "completed": 6, "total": 6, "message": null }');
  await compare.same("an upload that can be read again", 200, ask);

  // Marketplace does not answer: the activity is told without names.
  const rename = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "marketplace").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  const activity = at(activityOf(busy), "owner");
  await rename("marketplace_listing_pages", "marketplace_listing_pages_away");
  const { native } = await compare.same("an activity without names", 200, activity);
  compare.note("an activity without names", native.text.includes('"status":"unavailable"') ? null : "has some");
  await rename("marketplace_listing_pages_away", "marketplace_listing_pages");
  await compare.same("an activity with names again", 200, activity);

  // Without the orders a policy is told all the same.
  const [there, away] = ["pricing_shipping_evidence", "pricing_shipping_evidence_away"];
  await everywhere(bench, `ALTER TABLE ${there} RENAME TO ${away}`);
  const rich = at(policy("rich"), "owner");
  const { native: told } = await compare.same("a policy without its seller's orders", 200, rich);
  const isTold = told.text.includes('"evidenceUnavailable":true');
  compare.note("a policy without its seller's orders", isTold ? null : "has some");
  compare.note("the log", bench.hosts.logs().includes("pricing.shipping-evidence.read-failed") ? null : "says nothing");
  await everywhere(bench, `ALTER TABLE ${away} RENAME TO ${there}`);
  await compare.same("a policy with its seller's orders again", 200, rich);

  // What a request was, and what is in force, has to hold together.
  const [heads, asked] = ["pricing_repricing_configuration_heads", "pricing_repricing_configuration_requests"];
  const ofHalt = `key = 'pricing.repricing-halt:${accounts.owner}'`;
  for (const [name, spoil, mend] of [
    [
      "a request nobody kept",
      `UPDATE ${heads} SET requested_revision = requested_revision + 1`,
      `UPDATE ${heads} SET requested_revision = requested_revision - 1`,
    ],
    [
      "a request that says something else",
      `UPDATE ${asked} SET prepared = prepared || ' '`,
      `UPDATE ${asked} SET prepared = rtrim(prepared)`,
    ],
    [
      "a receipt of another request",
      `UPDATE ${asked} SET receipt = receipt || '{ "requestedRevision": 9 }'`,
      `UPDATE ${asked} SET receipt = receipt || '{ "requestedRevision": 1 }'`,
    ],
    [
      "a receipt of another state",
      `UPDATE ${asked} SET receipt = jsonb_set(receipt, '{state,engagedAt}', '"2026-12-01"')`,
      `UPDATE ${asked} SET receipt = jsonb_set(receipt, '{state}', prepared::jsonb->'state')`,
    ],
  ] as const) {
    await everywhere(bench, `${spoil} WHERE ${ofHalt}`);
    await unreadable(bench, name, at(halt, "owner"), 500);
    await everywhere(bench, `${mend} WHERE ${ofHalt}`);
    await compare.same(`${name}, mended`, 200, at(halt, "owner"));
  }
  const stream = `stream_id = 'pricing.repricing-policy-${id("rpp", 27)}' AND stream_version = 2`;
  await everywhere(
    bench,
    `UPDATE event_store_events SET event_type = 'pricing.repricing-policy.renamed' WHERE ${stream}`,
  );
  for (const path of [policy("of before requests"), kept])
    await unreadable(bench, `${path} with an event nobody knows`, at(path, "owner"), 500);
  await everywhere(
    bench,
    `UPDATE event_store_events SET event_type = 'pricing.repricing-policy.paused' WHERE ${stream}`,
  );
  await compare.same("a policy whose events are known again", 200, at(kept, "owner"));
}

/** What follows each source. */
const follows: Readonly<Record<(typeof sources)[number], readonly Subscribed[]>> = {
  pricing: [
    ["pricing-recommendation-projection", 1],
    ["pricing-market-price-estimate-projection", 1],
    ["pricing-repricing-policy-projection", 1],
    ["pricing-repricing-halt-projection", 1],
    ["pricing-repricing-evaluation-projection", 1],
    ["pricing-economics-overrides-projection", 1],
    ["platform-policy-document-projection", 1],
    ["pricing-forecast-ledger-projection", 1],
    ["pricing-repricing-evaluation-reaction", 1],
  ],
  catalog: [["pricing-catalog-input-projection", 8]],
  inventory: [["pricing-inventory-input-projection", 3]],
  marketplace: [
    ["pricing-market-input-projection", 2],
    ["pricing-repricing-evaluation-reaction", 1],
  ],
  ordering: [
    ["pricing-order-input-projection", 1],
    ["pricing-market-trades-projection", 3],
    ["pricing-shipping-evidence-projection", 1],
  ],
  fulfillment: [
    ["pricing-fulfillment-input-projection", 1],
    ["pricing-market-trades-projection", 1],
    ["pricing-shipping-evidence-projection", 1],
  ],
  payments: [
    ["pricing-market-trades-projection", 1],
    ["pricing-shipping-evidence-projection", 1],
  ],
  authenticity: [["pricing-market-trades-projection", 1]],
  settlement: [["pricing-market-trades-projection", 2]],
  channels: [["pricing-seller-market-evidence-projection", 1]],
  identity: [
    ["pricing-market-trades-projection", 1],
    ["pricing-seller-market-evidence-projection", 1],
  ],
};

/** What every address one step below the policies waits for. */
const below = "pricing-repricing-policy-projection";

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  /** Contexts share the prefix, and the apps name the one they read. */
  const after = (path: string, seen: Readonly<Record<string, number>>, reads = "pricing"): Ask => {
    const ask = fresh.after(bench, path, seen);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: reads } };
  };
  const every = [
    ...[bulk, job("done"), summary, budget, activityOf(busy), kept, policy("plain"), halt, requests],
    ...[categories, prerequisites, dryRuns, dryRun("done"), `${dryRun("done")}/traces`],
    ...[recommendations, recommendation(1), recommendationJob("done"), series, stats, pages, sold, health],
  ];
  // The answer names every projection that is behind, in one order.
  const all = Object.fromEntries(sources.map((source) => [source, noted]));
  for (const path of every) await compare.same(`${path} before anything was applied`, 503, after(path, all));
  for (const source of sources) {
    const step = async (when: string, behind: readonly Subscribed[]) => {
      for (const path of [job("done"), summary]) {
        const waits = path === summary ? behind.some(([projection]) => projection === below) : behind.length > 0;
        await compare.same(`${path} ${when}`, waits ? 503 : 200, after(path, { [source]: noted }));
      }
    };
    await step(`before ${source}`, follows[source]);
    for (const [index, one] of follows[source].entries()) {
      await fresh.applied(bench, "pricing", source, noted, [one]);
      await step(`with ${one[0]} of ${source}`, follows[source].slice(index + 1));
    }
  }
  for (const path of every) await compare.same(`${path} when all is there`, 200, after(path, all));
  await compare.same("a policy behind something newer", 503, after(budget, { pricing: noted + 1 }));
  // Pricing does not follow it.
  await compare.same("a policy does not wait for auth", 200, after(budget, { auth: 99 }));

  // The TypeScript API waits for whichever context is named. The native host waits for the one it reads.
  const another = after(budget, { pricing: noted + 1 }, "discovery");
  await compare.alone("a read that names another context", "typescript", another, "front", 200);
  await compare.alone("a read that names another context", "native", another, "front", 503);
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, status, ask] of [
    ["an upload that is watched", 404, at(`${bulk}/jobs/${id("job", 999)}/events`, "owner")],
    ["a dry run that is watched", 404, at(`${dryRuns}/${id("rdr", 999)}/events`, "owner")],
    ["what is no part of a dry run", 404, at(`${dryRun("done")}/listings`, "owner")],
    ["Economics that are worked out", 401, at("/account/economics/resolve", "nobody", post)],
    ["a request that is watched", 404, at(`${jobPath}/${id("job", 999)}/events`, "owner")],
    ["what is no part of a market", 404, at(stats.replace(/stats$/, "listings"), "nobody")],
    ["a path with a slash at its end", 404, at(`${budget}/`, "owner")],
    // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
    ["an odd path", 200, at("/account/repricing%2Dpolicies/budget", "owner")],
    ["a path nobody knows", 404, at("/account/nothing", "owner")],
    ["a method the path does not have", 404, at(budget, "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({
    PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/repricing-policies/budget",
  });
  await compare.same("handed back", 200, at(budget, "owner"), relay);
  await compare.same("not handed back", 200, at(summary, "owner"));
  await bench.restart();
}

/** A key that is of a run has the name each side gave that run. */
const byKey = `split_part(key, 'repricing-dry-run', 1),
  (SELECT requested_at FROM pricing_repricing_dry_runs run WHERE key LIKE '%:' || run.dry_run_id), key`;

/** Both sides have stored the same, and nothing private is in what the native host tells others. */
export async function stored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  for (const [table, key] of [
    ["pricing_bulk_reprice_jobs", "created_at, job_id"],
    ["pricing_bulk_reprice_job_events", "created_at, job_id, sequence"],
    ["pricing_bulk_reprice_job_inputs", "created_at, input_id"],
    ["pricing_bulk_reprice_create_rate_limit_buckets", "account_id"],
    [
      "pricing_bulk_reprice_rows",
      "(SELECT job.created_at FROM pricing_bulk_reprice_jobs job WHERE job.job_id = row.job_id), job_id, row_number",
    ],
    ["pricing_repricing_policies", "policy_id"],
    ["pricing_repricing_halts", "seller_account_id"],
    ["pricing_repricing_listing_outcomes", "listing_id"],
    ["pricing_repricing_policy_listing_pauses", "listing_id"],
    ["pricing_repricing_daily_change_budgets", "seller_account_id, budget_day"],
    ["pricing_market_listing_inputs", "listing_id"],
    ["pricing_market_trades", "order_id, line_id"],
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
    ["pricing_repricing_configuration_heads", byKey],
    ["pricing_repricing_standing", "key"],
    ["event_configuration_store_identity", "store_id"],
    ["event_owner_stream_invalidations", "owner_stream_id"],
    ["event_owner_stream_reservations", "reservation_id"],
    ["pricing_shipping_evidence", "subject_id, event_id"],
    ["pricing_catalog_category_inputs", "category_id"],
    ["pricing_catalog_item_inputs", "catalog_item_id"],
    ["pricing_inventory_item_inputs", "item_id"],
    ["pricing_repricing_dry_runs", "requested_at, dry_run_id"],
    ["pricing_repricing_dry_run_jobs", "created_at, job_id"],
    ["pricing_repricing_dry_run_job_events", "created_at, job_id, sequence"],
    ["pricing_repricing_dry_run_traces", "dry_run_id, listing_id"],
    ["pricing_recommendation_pages", "recommendation_id"],
    ["pricing_recommendation_jobs", "created_at, job_id"],
    ["pricing_recommendation_job_events", "created_at, job_id, sequence"],
    ["pricing_recommendation_work_units", "created_at, unit_id"],
    ["pricing_daily_product_rollups", "catalog_catalog_item_id, product_id, day, currency_code"],
    ["pricing_market_state_snapshots", "catalog_catalog_item_id, product_id, day"],
    ["pricing_product_market_aggregates", "catalog_catalog_item_id, product_id, currency_code"],
    ["pricing_inventory_hold_inputs", "hold_id"],
    [
      "pricing_forecast_grades",
      "goal_id, goal_version, forecast_kind, model, role, horizon_days, rules_version, closed_on",
    ],
    ["pricing_demand_curve_versions", "catalog_item_id, product_id, version"],
    ["pricing_demand_curve_points", "catalog_item_id, product_id, version, percentile"],
    ["pricing_inventory_acquisition_lots", "inventory_item_id, event_stream_version"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "pricing");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // What was prepared, and so its hash, holds times and a trace of its side. Some of it is no jsonb.
  const own = `SELECT (to_jsonb(row) - 'prepared_hash' || jsonb_build_object('prepared',
      replace(replace(prepared, '\\u0000', 'none'), '\\ud83d', 'half')::jsonb))::text AS row
    FROM pricing_repricing_configuration_requests row ORDER BY ${byKey}, requested_revision`;
  await compare.rows("the requests", (side) => databases.on(side, "pricing"), own);
  // A digest is of all before it. Whether each is right is asked for itself.
  for (const [context, order] of [
    ["pricing", byKey],
    ["marketplace", "key"],
  ] as const)
    await compare.rows(
      `the journals of ${context}`,
      (side) => databases.on(side, context),
      `SELECT concat_ws(' ', role, key, sequence, record::text) AS row
        FROM event_configuration_guard_history ORDER BY role, ${order}, sequence`,
    );
  await chained(bench);
  const terminals = "SELECT to_jsonb(row)::text AS row FROM event_request_terminals row ORDER BY request_id";
  await compare.rows("the prices that were decided on", (side) => databases.on(side, "marketplace"), terminals);
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/bulk-reprice/jobs/{jobId}"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, accounts.owner])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
