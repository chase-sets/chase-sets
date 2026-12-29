import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { ownWords, words } from "./pricing-words";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

export const recommendations = "/account/recommendations";
export const recommendation = (n: number) => `${recommendations}/${id("rec", n)}`;

/** What an owner is recommended, more than a page usually holds. */
const count = 60;
/** What is special about the first ones. */
const special: readonly Row[] = [
  // A listing of the owner's, with its card, stock, offers, orders and shipments.
  {
    listing_id: id("lst", 2_000),
    current_price_amount: "4.99",
    recommended_list_amount: "12345678.90",
    quantity_cap: 3,
  },
  // The currency of a listing that is gone is not known.
  { listing_id: id("lst", 9_999), current_price_amount: "0.10" },
  {
    action_type: "create-listing",
    inventory_item_id: id("inv", 2_001),
    recommendation_reason: words,
    last_error: words,
  },
  { status: "applied", applied_listing_id: id("lst", 2_000), recommendation_published_at: ago(minute) },
  { status: "dismissed", market_currency: "EUR", market_signal_type: "sale", market_price_amount: "100.00" },
  { catalog_catalog_item_id: id("cat", 999), market_price_amount: "0.00", market_currency: "JPY" },
];
/** The first one of a stranger's. */
const strangers = count + 1;

type Job = Readonly<{ action: "refresh" | "apply" | "dismiss"; of?: string; change?: Row }>;
/** Requests, by what is special about each. */
const jobs: Readonly<Record<string, Job>> = {
  waiting: { action: "refresh" },
  running: {
    action: "apply",
    change: { status: "running", started_at: ago(minute), progress: { phase: "applying", completed: 1, total: 2 } },
  },
  done: {
    action: "apply",
    change: {
      status: "completed",
      started_at: ago(hour),
      completed_at: ago(minute),
      result: { applied: [{ id: id("rec", 1), note: words }], failed: [], share: 0.1 },
    },
  },
  failed: { action: "dismiss", change: { status: "failed", completed_at: ago(minute), error_message: words } },
  "of a stranger": { action: "refresh", of: accounts.stranger },
};
export const jobPath = "/account/recommendation-jobs";
export const job = (name: keyof typeof jobs) => `${jobPath}/${id("job", 500 + Object.keys(jobs).indexOf(name))}`;

/** The cards and listings of what a policy can be made of are the ones that are told of here. */
export async function seedRecommendations(db: PgQueryable) {
  for (let n = 1; n <= count + 2; n += 1)
    await insert(db, "pricing_recommendation_pages", {
      recommendation_id: id("rec", n),
      catalog_catalog_item_id: id("cat", 50),
      seller_account_id: n >= strangers ? accounts.stranger : accounts.owner,
      market_price_amount: "5.25",
      market_currency: "USD",
      market_observed_at: ago(hour),
      // Several are as old as each other.
      updated_at: ago(hour + Math.floor(n / 4) * minute),
      ...special[n - 1],
    });
  for (const [n, change] of (
    [
      { status: "active", quantity: 1 },
      { status: "released", quantity: 7, released_at: ago(hour) },
    ] as const
  ).entries())
    await insert(db, "pricing_inventory_hold_inputs", {
      hold_id: id("hld", n),
      item_id: id("inv", 2_001 + n),
      seller_account_id: accounts.owner,
      updated_at: ago(hour),
      last_stream_version: 1,
      ...change,
    });
  for (const [n, change] of (
    [
      { price_amount: "4.10" },
      { price_amount: "4.75" },
      { price_amount: "9.00", price_currency_code: "EUR" },
      { price_amount: "9.10", last_stream_version: 0 },
      { price_amount: "9.20", status: "withdrawn" },
    ] as const satisfies readonly Row[]
  ).entries())
    await insert(db, "pricing_buyer_offer_inputs", {
      offer_id: id("ofr", n),
      buyer_account_id: accounts.recovery,
      catalog_catalog_item_id: id("cat", 50),
      product_id: "near-mint",
      price_currency_code: "USD",
      quantity_requested: 1,
      status: "submitted",
      updated_at: ago(hour),
      last_stream_version: 1,
      ...change,
    });
  // The listings beside them are of before a listing had a version, but for this one.
  await insert(db, "pricing_market_listing_inputs", {
    listing_id: id("lst", 2_100),
    seller_account_id: accounts.platform,
    catalog_catalog_item_id: id("cat", 50),
    product_id: "near-mint",
    price_amount: "4.80",
    price_currency_code: "USD",
    quantity_cap: 1,
    status: "active",
    updated_at: ago(day),
    last_stream_version: 2,
  });
  const line = { catalog_catalog_item_id: id("cat", 50), product_id: "near-mint", updated_at: ago(hour) };
  for (const [n, status, quantity, shipped] of [
    [1, "ready-for-fulfillment", 2, "delivered"],
    [2, "ready-for-fulfillment", 3, "returned"],
    [3, "cancelled", 9, null],
  ] as const) {
    const order = id("ord", 7_000 + n);
    await insert(db, "pricing_order_signal_lines", {
      ...line,
      order_id: order,
      line_id: id("oln", 7_000 + n),
      buyer_account_id: accounts.recovery,
      seller_account_id: accounts.owner,
      unit_price_amount: "4.99",
      quantity,
      status,
    });
    if (shipped !== null)
      await insert(db, "pricing_fulfillment_signal_lines", {
        ...line,
        shipment_id: id("shp", 7_000 + n),
        line_id: id("oln", 7_000 + n),
        order_id: order,
        quantity,
        status: shipped,
      });
  }
  for (const [n, { action, of = accounts.owner, change }] of Object.values(jobs).entries())
    await insert(db, "pricing_recommendation_jobs", {
      job_id: id("job", 500 + n),
      job_kind: `${action}-on-its-own-queue`,
      status: "queued",
      payload: { action, accountId: of, note: ownWords },
      event_context: { audit: ownWords },
      // Nothing takes it.
      next_eligible_at: ago(-365 * day),
      created_at: ago(2 * hour),
      updated_at: ago(minute),
      ...change,
    });
}

export async function recommended({ compare, at }: Bench) {
  type Page = Readonly<{ items: readonly Row[]; total: number; count: number }>;
  for (const [query, told] of [
    ["", 50],
    ["?limit=250", count],
    ["?limit=1000", count],
    ["?limit=0", 1],
    ["?limit=", 1],
    ["?limit=-3&offset=-3", 1],
    ["?limit=7&offset=0x10", 7],
    ["?limit=7&limit=ten", 7],
    ["?offset=55", 5],
    ["?offset=60", 0],
    ["?offset=1e6", 0],
    ["?status=dismissed", 50],
  ] as const) {
    const name = `what is recommended by ${query}`;
    const { native } = await compare.same(name, 200, at(`${recommendations}${query}`, "owner"));
    const page = native.json<Page>();
    const is = [page.items.length, page.count, page.total].join();
    compare.note(name, is === [told, told, count].join() ? null : `is ${is}`);
  }
  for (const query of ["?limit=2.5", "?limit=ten", "?offset=1.5", "?offset=ten"]) {
    const [name, ask] = [`what is recommended by ${query}`, at(`${recommendations}${query}`, "owner")];
    await compare.alone(name, "typescript", ask, "front", 500);
    await compare.alone(name, "native", ask, "front", 400);
  }
  for (const caller of ["viewer", "stranger", "recovery"] as const)
    await compare.same(`what a ${caller} is recommended`, 200, at(recommendations, caller));

  for (let n = 1; n <= special.length + 1; n += 1)
    await compare.same(`recommendation ${n}`, 200, at(recommendation(n), "owner"));
  const { native } = await compare.same("a recommendation about a listing", 200, at(recommendation(1), "owner"));
  const told = native.json<Row>();
  for (const [name, value] of Object.entries({
    current_price_currency_code: "USD",
    recommended_list_amount: 12345678.9,
    stock_on_hand_quantity: 2,
    stock_reserved_quantity: 1,
    lowest_listing_price_amount: 4.8,
    active_offer_count: 4,
    highest_offer_price_amount: 4.75,
    committed_order_quantity: 5,
    delivered_quantity: 2,
    returned_quantity: 3,
  }))
    compare.note(name, told[name] === value ? null : `is ${JSON.stringify(told[name])}`);
  for (const [name, path, caller, status] of [
    ["a stranger's own recommendation", recommendation(strangers), "stranger", 200],
    ["another's recommendation", recommendation(strangers), "owner", 404],
    ["no such recommendation", recommendation(999), "owner", 404],
    ["a recommendation in small letters", recommendation(1).replace("01H", "01h"), "owner", 404],
    ["a stranger's own request", job("of a stranger"), "stranger", 200],
    ["another's request", job("of a stranger"), "owner", 404],
    ["no such request", `${jobPath}/${id("job", 999)}`, "owner", 404],
  ] as const)
    await compare.same(name, status, at(path, caller));
  for (const [name, { action, of }] of Object.entries(jobs)) {
    if (of !== undefined) continue;
    const { native } = await compare.same(`the request ${name}`, 200, at(job(name), "owner"));
    const { jobKind } = native.json<Row>();
    compare.note(`the request ${name}`, jobKind === action ? null : `is ${String(jobKind)}`);
  }
}
