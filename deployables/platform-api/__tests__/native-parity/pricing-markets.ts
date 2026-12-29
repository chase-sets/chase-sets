import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { sides } from "./databases";
import { words } from "./pricing-words";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** Cards that are sold, by what is special about each. */
const cards: Readonly<Record<string, Row>> = {
  sold: { slug: "glurak-base-set", subtitle: "Base Set" },
  listed: { slug: "only-listed", title: "Only listed" },
  quiet: { slug: "neither", title: "Neither sold nor listed" },
  retired: { slug: "retired", status: "archived" },
  "without an address": { slug: null },
  "with an empty address": { slug: "" },
};
export const card = (name: keyof typeof cards) => id("cat", 70 + Object.keys(cards).indexOf(name));
/** A product whose id has to be escaped in a path. */
const odd = "Form: Raw/„NM“ 100%";
const product = "near-mint";

export const rollups = (name: keyof typeof cards, of: string, part: "series" | "stats") =>
  `/market-rollups/${card(name)}/${encodeURIComponent(of)}/${part}`;
export const pages = "/public/market-pages";
export const page = (address: string) => `${pages}/${encodeURIComponent(address)}`;
/** The usual series of the card that is sold. */
export const series = `${rollups("sold", product, "series")}?currencyCode=USD&from=2026-01-01&to=2026-03-31`;
export const stats = rollups("sold", product, "stats");
export const sold = page("glurak-base-set");

type Sold = readonly [
  day: string,
  prices: readonly [first: string, last: string, least: string, most: string, median: string | null] | null,
  trades: number,
  change?: Row,
];
const days: readonly Sold[] = [
  ["2026-01-01", ["5.00", "6.00", "4.00", "7.00", "5.50"], 3],
  ["2026-01-02", ["6.10", "6.20", "6.10", "6.20", "6.15"], 2],
  ["2026-01-04", null, 0],
  ["2026-01-05", ["7.00", "7.50", "6.99", "7.51", "7.33"], 5, { verified_trade_count: 5 }],
  // Trades whose median is not known.
  ["2026-01-06", ["7.10", "7.20", "7.10", "7.20", null], 4],
  ["2026-01-31", ["8.00", "8.00", "8.00", "8.00", "8.00"], 1],
  ["2026-02-01", ["1234567890.12", "8.05", "8.05", "1234567890.12", "1000000000.01"], 7],
  ["2026-02-28", null, 0],
  ["2026-01-05", ["1.00", "2.00", "1.00", "2.00", "1.50"], 9, { currency_code: "EUR" }],
  ["2026-01-05", ["3.00", "3.00", "3.00", "3.00", "3.00"], 3, { product_id: odd }],
];
/** Days before today, for the pages, which go back 180 days until a policy says otherwise. */
const lately: readonly (readonly [days: number, currency: string])[] = [
  [0, "USD"],
  [3, "EUR"],
  [10, "USD"],
  [60, "USD"],
  [180, "USD"],
  [181, "USD"],
];

const stocks: readonly Readonly<{ price: string; listing?: Row; stock?: number | null; holds?: readonly Row[] }>[] = [
  { price: "9.99" },
  { price: "8.50", holds: [{}] },
  { price: "8.75", stock: 3, holds: [{}, { quantity: 9, status: "released" }, {}] },
  { price: "1.00", listing: { last_stream_version: 0 } },
  { price: "7.00", listing: { price_currency_code: "EUR" } },
  { price: "7.10", listing: { price_currency_code: null } },
  { price: "7.20", listing: { price_currency_code: null } },
  { price: "7.30", listing: { price_currency_code: null }, stock: 0 },
  { price: "2.00", listing: { status: "paused" } },
  { price: "3.00", listing: { quantity_cap: 0 } },
  { price: "2.50", stock: null },
  { price: "0.50", listing: { product_id: odd } },
  { price: "4.00", listing: { catalog_catalog_item_id: card("listed") } },
  { price: "4.10", listing: { catalog_catalog_item_id: card("listed"), product_id: odd } },
  { price: "4.20", listing: { catalog_catalog_item_id: card("listed"), product_id: odd } },
  { price: "4.30", listing: { catalog_catalog_item_id: card("listed"), status: "withdrawn" } },
  { price: "4.40", listing: { catalog_catalog_item_id: card("quiet"), status: "draft" } },
];

export async function seedMarkets(db: PgQueryable) {
  for (const [name, change] of Object.entries(cards))
    await insert(db, "pricing_catalog_item_inputs", {
      catalog_item_id: card(name),
      title: words,
      status: "active",
      updated_at: ago(day),
      ...change,
    });
  const rollup = (on: string, prices: Sold[1], trades: number, change: Row = {}) =>
    insert(db, "pricing_daily_product_rollups", {
      catalog_catalog_item_id: card("sold"),
      product_id: product,
      day: on,
      currency_code: "USD",
      first_price_amount: prices?.[0] ?? null,
      last_price_amount: prices?.[1] ?? null,
      min_price_amount: prices?.[2] ?? null,
      max_price_amount: prices?.[3] ?? null,
      median_price_amount: prices?.[4] ?? null,
      unit_volume: trades * 2,
      trade_count: trades,
      verified_trade_count: 0,
      updated_at: ago(minute),
      ...change,
    });
  for (const [on, prices, trades, change] of days) await rollup(on, prices, trades, change);
  const recent = ["9.00", "9.50", "8.90", "9.60", "9.10"] as const;
  for (const [n, currency] of lately)
    await rollup(ago(n * day).slice(0, 10), recent, 3 + (n % 7), { currency_code: currency });

  for (const [name, of, change] of [
    ["sold", product, { trade_count_30d: 12, trade_count_90d: 12, sell_through_rate: "0.1250" }],
    // Traded as often: its currency puts it first.
    ["sold", product, { currency_code: "EUR", trade_count_90d: 12, last_sold_at: ago(3 * day) }],
    [
      "sold",
      product,
      { currency_code: "CAD", trade_count_90d: 1, last_sold_at: null, last_sold_price_amount: null, volume_90d: 1 },
    ],
    ["sold", odd, { trade_count_90d: 3, updated_at: ago(minute) }],
    ["retired", product, {}],
    ["without an address", product, {}],
    ["with an empty address", product, { updated_at: ago(2 * hour) }],
  ] as const satisfies readonly (readonly [string, string, Row])[])
    await insert(db, "pricing_product_market_aggregates", {
      catalog_catalog_item_id: card(name),
      product_id: of,
      currency_code: "USD",
      last_sold_at: ago(day),
      last_sold_price_amount: "9.50",
      median_price_30d: "9.10",
      volume_30d: 20,
      median_price_90d: null,
      volume_90d: 24,
      updated_at: ago(hour),
      ...change,
    });
  for (const [on, change] of [
    [2, { active_listing_count: 9, min_ask_amount: "1.00" }],
    [
      1,
      {
        active_listing_count: 4,
        min_ask_amount: "7.00",
        open_offer_count: 2,
        max_bid_amount: "6.55",
        spread_amount: "0.45",
      },
    ],
  ] as const)
    await insert(db, "pricing_market_state_snapshots", {
      catalog_catalog_item_id: card("sold"),
      product_id: product,
      day: ago(on * day).slice(0, 10),
      updated_at: ago(minute),
      ...change,
    });

  // None of it is the owner's: their own prices are compared elsewhere.
  for (const [n, { price, listing = {}, stock = 1, holds = [] }] of stocks.entries()) {
    const item = id("inv", 3_000 + n);
    const row: Row = {
      listing_id: id("lst", 5_000 + n),
      seller_account_id: accounts.platform,
      inventory_item_id: item,
      catalog_catalog_item_id: card("sold"),
      product_id: product,
      price_amount: price,
      price_currency_code: "USD",
      quantity_cap: 2,
      status: "active",
      updated_at: ago(day),
      last_stream_version: 1,
      ...listing,
    };
    await insert(db, "pricing_market_listing_inputs", row);
    if (stock === null) continue;
    await insert(db, "pricing_inventory_item_inputs", {
      item_id: item,
      seller_account_id: accounts.platform,
      catalog_catalog_item_id: row.catalog_catalog_item_id,
      product_id: row.product_id,
      total_quantity: stock,
      updated_at: ago(day),
      last_stream_version: 1,
    });
    for (const [place, hold] of holds.entries())
      await insert(db, "pricing_inventory_hold_inputs", {
        hold_id: id("hld", 3_000 + 10 * n + place),
        item_id: item,
        seller_account_id: accounts.platform,
        quantity: 1,
        status: "active",
        updated_at: ago(day),
        last_stream_version: 1,
        ...hold,
      });
  }
}

type Point = Readonly<{ day: string; medianPriceAmount: string | null }>;

export async function sales({ compare, at }: Bench) {
  const of = async (query: string, count: number, path = rollups("sold", product, "series")) => {
    const { native } = await compare.same(`${path}?${query}`, 200, at(`${path}?${query}`, "nobody"));
    const { items } = native.json<Readonly<{ items: readonly Point[] }>>();
    compare.note(`${path}?${query}`, items.length === count ? null : `has ${items.length}`);
    const control = native.headers["cache-control"];
    compare.note(query, control === "public, max-age=60, stale-while-revalidate=300" ? null : `is kept ${control}`);
    return items;
  };
  const all = "currencyCode=USD&from=2026-01-01&to=2026-03-31";
  const daily = await of(all, 8);
  // Fewer trades than three tell no median, and so does a day whose median is not known.
  const medians = daily.filter(({ medianPriceAmount }) => medianPriceAmount !== null).map((point) => point.day);
  compare.note("the medians", medians.join() === "2026-01-01,2026-01-05,2026-02-01" ? null : `are of ${medians}`);
  await of(`${all}&granularity=daily`, 8);
  await of(`${all}&granularity=weekly`, 4);
  await of(`${all}&granularity=monthly`, 2);
  await of(`${all}&granularity=monthly&granularity=yearly&other=1`, 2);
  await of("currencyCode=EUR&from=2026-01-01&to=2026-03-31&granularity=weekly", 1);
  await of("currencyCode=JPY&from=2026-01-01&to=2026-03-31", 0);
  await of("currencyCode=USD&from=2026-01-05&to=2026-01-05", 1);
  await of("currencyCode=USD&from=2026-01-05&to=2026-01-05&granularity=monthly", 1);
  await of("currencyCode=USD&from=2026-03-31&to=2026-01-01", 0);
  await of("currencyCode=USD&from=0001-01-01&to=9999-12-31&granularity=monthly", months());
  await of(all, 1, rollups("sold", odd, "series"));
  await of(all, 0, rollups("quiet", product, "series"));
  await of(all, 0, "/market-rollups/nothing/nothing/series");

  const path = rollups("sold", product, "series");
  const dates = "from=2026-01-01&to=2026-01-31";
  for (const query of [
    "",
    dates,
    `currencyCode=&${dates}`,
    `currencyCode=usd&${dates}`,
    `currencyCode=USDT&${dates}`,
    `currencyCode=USD%0A&${dates}`,
    `currencyCode=usd&currencyCode=USD&${dates}`,
    "currencyCode=USD",
    "currencyCode=USD&from=2026-01-01",
    "currencyCode=USD&to=2026-01-01",
    "currencyCode=USD&from=2026-1-1&to=2026-01-31",
    "currencyCode=USD&from=2026-01-01T00:00:00Z&to=2026-01-31",
    "currencyCode=USD&from=2026-01-01&to=2026-01-31%0A",
    "currencyCode=USD&from=%D9%A2026-01-01&to=2026-01-31",
    `currencyCode=USD&${dates}&granularity=`,
    `currencyCode=USD&${dates}&granularity=yearly`,
    `currencyCode=USD&${dates}&granularity=Daily`,
    "granularity=yearly",
  ])
    await compare.same(`sales by ${query}`, 400, at(`${path}?${query}`, "nobody"));
  // A day no month has, and one no database has.
  for (const from of ["2026-02-30", "2026-13-01", "0000-01-01"])
    await compare.same(`sales from ${from}`, 500, at(`${path}?currencyCode=USD&from=${from}&to=2026-12-31`, "nobody"));

  for (const [name, asked] of [
    ["what is traded", stats],
    ["what is traded by a query", `${stats}?a=1`],
    ["what is traded in an odd form", rollups("sold", odd, "stats")],
    ["what is listed alone", rollups("listed", product, "stats")],
    ["what nobody has", "/market-rollups/nothing/nothing/stats"],
  ] as const) {
    const { native } = await compare.same(name, 200, at(asked, "nobody"));
    const control = native.headers["cache-control"];
    compare.note(name, control === "public, max-age=30, stale-while-revalidate=120" ? null : `is kept ${control}`);
  }
}

/** In how many months something was sold in USD. */
function months() {
  const recent = lately.flatMap(([n, currency]) => (currency === "USD" ? [ago(n * day).slice(0, 7)] : []));
  return new Set(["2026-01", "2026-02", ...recent]).size;
}

type Market = Readonly<{
  productId: string | null;
  series: readonly unknown[];
  aggregates: readonly Readonly<{ currencyCode: string }>[];
  liveAsks: readonly Readonly<{ currencyCode: string; minAskAmount: string; buyableListingCount: number }>[];
  unpricedBuyableListingCount: number;
}>;

export async function publicPages({ compare, at }: Bench) {
  const { native } = await compare.same("the page of a card", 200, at(sold, "nobody"));
  const market = native.json<Market>();
  const told = [
    market.productId,
    market.series.length,
    market.aggregates.map((one) => one.currencyCode).join(" "),
    market.liveAsks.map((ask) => `${ask.currencyCode} ${ask.minAskAmount} ${ask.buyableListingCount}`).join(" "),
    market.unpricedBuyableListingCount,
  ].join();
  compare.note("the page of a card", told === "near-mint,5,EUR USD CAD,EUR 7.00 1 USD 8.75 2,2" ? null : `is ${told}`);
  const control = native.headers["cache-control"];
  const usual = "public, max-age=60, s-maxage=86400, stale-while-revalidate=3600";
  compare.note("the page of a card", control === usual ? null : `is kept ${control}`);

  for (const [name, address, status] of [
    ["a card by its id", card("sold"), 200],
    ["a card by an address with spaces", " glurak-base-set\u00a0", 200],
    ["a card that is only listed", "only-listed", 200],
    ["a card nobody sells", "neither", 200],
    ["a card that was retired", "retired", 404],
    ["a card that was retired, by its id", card("retired"), 404],
    ["a card without an address", card("without an address"), 404],
    ["a card with an empty address", card("with an empty address"), 404],
    ["a card in capitals", "GLURAK-BASE-SET", 404],
    ["no such card", "nothing", 404],
    ["an address of spaces alone", " ", 404],
    ["an address with a slash", "glurak/base-set", 404],
    ["an address in other letters", "リザードン-🐉", 404],
  ] as const) {
    const { native: answer } = await compare.same(name, status, at(page(address), "nobody"));
    if (status === 200 && name.includes("only listed"))
      compare.note(name, answer.json<Market>().productId === odd ? null : `is of ${answer.text.slice(0, 200)}`);
  }

  type Listed = Readonly<{ items: readonly Readonly<{ slug: string }>[]; count: number }>;
  for (const [query, slugs] of [
    ["", "glurak-base-set,"],
    ["?limit=1", "glurak-base-set"],
    ["?limit=1&limit=2", "glurak-base-set"],
    ["?limit=0.5", "glurak-base-set"],
    ["?limit=0", "glurak-base-set,"],
    ["?limit=-1", "glurak-base-set,"],
    ["?limit=", "glurak-base-set,"],
    ["?limit=ten", "glurak-base-set,"],
    ["?limit=Infinity", "glurak-base-set,"],
    ["?limit=1e9", "glurak-base-set,"],
    ["?limit=0x1", "glurak-base-set"],
    ["?offset=1", "glurak-base-set,"],
  ] as const) {
    const answers = await compare.same(`the pages${query}`, 200, at(`${pages}${query}`, "nobody"));
    const { items, count } = answers.native.json<Listed>();
    const listed = items.map(({ slug }) => slug).join();
    compare.note(`the pages${query}`, listed === slugs && count === items.length ? null : `are ${count} of ${listed}`);
  }
  const part = at(`${pages}?limit=2.5`, "nobody");
  await compare.alone("a part of a page", "typescript", part, "front", 500);
  await compare.alone("a part of a page", "native", part, "front", 400);
}

/** The TypeScript API keeps the policies it has read for a second. */
const forgotten = () => new Promise((resolve) => setTimeout(resolve, 1_200));

export const hygieneKey = "pricing.market-stat-hygiene";
export const displayKey = "pricing.market-analytics-display";
const hygiene = {
  minimumTradeSample: 3,
  outlierTrimPercentile: 5,
  lookbackDays: { short: 30, long: 90 },
  rollupCloserTrailingWindowDays: 7,
};
const display = { showVerifiedMarkers: true, publicPageHistoryWindowDays: 180, publicPageCacheTtlSeconds: 86_400 };

/** What policies say of medians and of pages. `unread` is asked where the native host cannot read one. */
export async function marketPolicies(
  { compare, at, databases }: Bench,
  add: (name: string, key: string, value: unknown, change?: Row) => Promise<void>,
  unread: (name: string, path: string) => Promise<void>,
) {
  const every = [series, `${series}&granularity=monthly`, stats, sold] as const;
  const told = async (when: string, path: (typeof every)[number], ...parts: readonly string[]) => {
    await forgotten();
    for (const one of every) await compare.same(`${one} ${when}`, 200, at(one, "nobody"));
    const { native } = await compare.same(`${path} ${when}`, 200, at(path, "nobody"));
    const text = `${native.headers["cache-control"]} ${native.text}`;
    for (const part of parts) compare.note(when, text.includes(part) ? null : `has no ${part}`);
  };
  const clear = async (key: string) => {
    for (const side of sides)
      await databases.on(side, "pricing").query("DELETE FROM platform_policy_documents WHERE policy_key = $1", [key]);
  };
  await told("by no policy", stats, '"minimumTradeSample":3', '"showVerifiedMarkers":true');
  await add("one trade", hygieneKey, { ...hygiene, minimumTradeSample: 1 });
  await told("by a policy of one trade", series, '"medianPriceAmount":"6.15"', '"medianPriceAmount":"8.00"');
  await add("many trades", hygieneKey, { ...hygiene, minimumTradeSample: 50 }, { effective_from: ago(hour) });
  await told("by a policy of many trades", stats, '"minimumTradeSample":50');
  await add("no trades", hygieneKey, { ...hygiene, minimumTradeSample: 0 }, { effective_from: ago(minute) });
  await forgotten();
  for (const path of every) await unread(`${path} by a policy of no trade`, path);
  await clear(hygieneKey);

  await add("a month", displayKey, {
    showVerifiedMarkers: false,
    publicPageHistoryWindowDays: 30,
    publicPageCacheTtlSeconds: 60,
  });
  await told("by a policy of a month", stats, '"showVerifiedMarkers":false');
  await told("by a policy of a month", sold, "s-maxage=60,");
  await add("a week", displayKey, { ...display, publicPageHistoryWindowDays: 7 }, { effective_from: ago(hour) });
  await forgotten();
  for (const path of [stats, sold]) await unread(`${path} by a policy of a week`, path);
  // The sales of a product are not told by it.
  await compare.same("sales by a policy of a week", 200, at(series, "nobody"));
  await clear(displayKey);
  await told("by no policy again", sold, "s-maxage=86400,");
}
