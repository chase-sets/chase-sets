import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { seedSearch } from "./discovery-search-fixtures";
import { seedShopping } from "./discovery-shopping-fixtures";
import { composeTypeScriptApi } from "./hosts";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

const words = "Glurak: “Rúnir” 🐉 <b>&amp;</b> \\ \"\t'";
/** What nobody but its account may see. No log holds it. */
export const ownWords = "parity-own-words";
const localized = (en: string) => ({ defaultLocale: "en", values: { en, ja: "リザードン" } });

/** Sellers besides the callers' accounts. */
export const sellers = {
  away: id("acc", 101),
  full: id("acc", 102),
  closed: id("acc", 103),
  bare: id("acc", 104),
  idle: id("acc", 105),
  many: id("acc", 106),
  mispriced: id("acc", 107),
  offersAway: id("acc", 108),
} as const;
const nobody = id("acc", 999);
/** How many listings the one with many has: more than a bounded count tells. */
export const manyListings = 1_005;

/** An account as Discovery has it, which sells. */
export const seller = (account: string, slug: string, change: Row = {}) => ({
  account_id: account,
  seller_slug: slug,
  seller_display_name: `Shop ${slug}`,
  status: "active",
  status_stream_version: 1,
  seller_listing_availability_status: "available",
  created_at: ago(400 * day),
  updated_at: ago(day),
  ...change,
});

const accountRows: readonly Row[] = [
  seller(accounts.owner, "owner", {
    seller_display_name: words,
    average_rating_as_seller: "4.80",
    review_count_as_seller: 130,
    rating_count_as_seller: 129,
    rating_1_count_as_seller: 1,
    rating_2_count_as_seller: 2,
    rating_3_count_as_seller: 3,
    rating_4_count_as_seller: 4,
    rating_5_count_as_seller: 119,
    average_rating_as_buyer: "5.00",
    review_count_as_buyer: 9,
    rating_count_as_buyer: 8,
    rating_1_count_as_buyer: 1,
    rating_2_count_as_buyer: 2,
    rating_3_count_as_buyer: 3,
    rating_4_count_as_buyer: 1,
    rating_5_count_as_buyer: 1,
    badges: ["founding-account", 5, null, "trusted-seller"],
    founder_number: 7,
  }),
  seller(accounts.stranger, "stranger", { average_rating_as_buyer: "3.33", rating_count_as_buyer: 3 }),
  seller(sellers.away, "away", {
    seller_listing_availability_status: "away",
    seller_listing_availability_reason_category: "vacation",
    seller_listing_available_again_on: "2027-02-28",
    seller_available_again_at: "2027-02-28T09:30:00.120Z",
  }),
  seller(sellers.full, "full", { seller_at_capacity: true, seller_at_capacity_changed_at: ago(hour) }),
  seller(sellers.closed, "closed", { status: "suspended", badges: { odd: true } }),
  seller(sellers.bare, "", { seller_display_name: null, created_at: null, badges: {}, updated_at: ago(2 * day) }),
  seller(sellers.idle, "idle"),
  seller(sellers.many, "many"),
  seller(sellers.mispriced, "mispriced"),
  seller(sellers.offersAway, "offers-away"),
];

/** How many events each context has that Discovery follows. */
export const noted = {
  catalog: 5,
  marketplace: 7,
  checkout: 1,
  identity: 1,
  inventory: 1,
  ordering: 1,
  collections: 3,
  discovery: 2,
} as const;

/** Items by what is known of them. */
export const items = { rich: 1, plain: 2, unnamed: 3, odd: 4, boxed: 5, retired: 6 } as const;
const item = (n: number) => id("cit", n);
/** How many items have pages of their own only for the sitemap: more than one of its pages names. */
export const namedItems = 5_003;

const options = [
  { dimensionId: "dim_condition", optionId: "opt_near_mint" },
  { dimensionId: "dim_finish", optionId: "opt_foil" },
];
const measure = { weightOunces: 0.07, lengthInches: 3.5 };
const graded = { grader: "PSA", grade: 9.5, certificateNumber: "12345678" };
/** Numbers as PostgreSQL keeps them, which is not how a server writes them. */
const numbers = '{"whole":1.0,"small":1e-7,"large":1e21,"exact":12345678901234567890,"minus":-0.0}';

const itemRows: readonly Row[] = [
  {
    catalog_item_id: item(items.rich),
    slug: "charizard",
    title: "Charizard",
    title_i18n: localized("Charizard"),
    subtitle: words,
    subtitle_i18n: localized("Base Set"),
    display_badges: [{ key: "holo", label: "Holo" }],
    description: words,
    description_i18n: localized("A dragon."),
    blueprint_id: id("blu", 1),
    blueprint: { blueprintId: id("blu", 1), key: "tcg-single", name: "Single", more: JSON.parse(numbers) },
    status: "active",
    field_values: [{ fieldId: "fld_1", key: "number", value: 4 }],
    categories: [
      { categoryId: "cat_1", slug: "pokemon", name: "Pokémon" },
      { categoryId: "cat_1", slug: "again", name: "Again" },
      { categoryId: "cat_2" },
    ],
    tags: ["fire", "fire", "holo"],
    image_urls: ["https://cdn.example/a.jpg", "https://cdn.example/b.jpg"],
    product_asset_sets: [{ selectedOptions: options, imageUrls: ["https://cdn.example/c.jpg"] }],
    image_fallback: { url: "https://cdn.example/f.jpg", alt: "", usage: "permanent", variants: {} },
    product_schema: {
      canonicalDimensionOrder: ["dim_condition", "dim_finish"],
      dimensions: [
        { dimensionId: "dim_condition", name: "Condition", options: [{ optionId: "opt_near_mint", name: "NM" }] },
      ],
    },
    updated_at: ago(3 * day),
  },
  { catalog_item_id: item(items.plain), slug: "plain-item", title: "Plain", status: "active", updated_at: ago(day) },
  { catalog_item_id: item(items.unnamed), title: "Unnamed", status: "draft", updated_at: ago(day) },
  {
    catalog_item_id: item(items.odd),
    slug: "odd-item",
    title: "",
    status: "archived",
    display_badges: {},
    field_values: {},
    categories: [{ name: "No id" }, null, 5, "text", { categoryId: 7 }, { categoryId: "cat_3", name: null }],
    tags: ["a", 5, null, "a", "b"],
    image_urls: '"none"',
    product_asset_sets: {},
    image_fallback: "[]",
    product_schema: "{}",
    updated_at: ago(day),
  },
  { catalog_item_id: item(items.boxed), slug: "booster-box", title: "Booster box", status: "active" },
  { catalog_item_id: item(items.retired), slug: "retired-item", title: "Retired", status: "deprecated" },
].map((row) => ({ updated_at: ago(5 * day), ...row }));

const contents: readonly Row[] = [
  {
    container_catalog_item_id: item(items.boxed),
    contained_catalog_item_id: item(items.rich),
    container_selected_options: options,
    contained_selected_options: options.slice(1),
    container_product_id: "product_box",
    contained_product_id: "product_1",
    quantity: 36,
    content_type_display_name: localized("Card"),
    inclusion_policy_id: "guaranteed",
    inclusion_policy_display_name: localized("Always"),
    target_lifecycle_status: "active",
  },
  {
    container_catalog_item_id: item(items.boxed),
    contained_catalog_item_id: null,
    resolution_status: "unresolved",
    content_type_display_name: { values: { ja: "おまけ" } },
    contained_selected_options: [],
  },
  // Neither the item without a slug nor the one without a title is shown beside the line.
  { container_catalog_item_id: item(items.boxed), contained_catalog_item_id: item(items.unnamed), quantity: 0 },
  { container_catalog_item_id: item(items.boxed), contained_catalog_item_id: item(items.odd) },
  { container_catalog_item_id: item(items.boxed), contained_catalog_item_id: item(99) },
  { container_catalog_item_id: item(items.rich), contained_catalog_item_id: item(items.plain), content_type_id: "a" },
];

const listing = (n: number, change: Row = {}) => ({
  listing_id: id("lst", n),
  listing_slug: `listing-${n}`,
  product_slug: "charizard-near-mint",
  account_id: accounts.owner,
  inventory_item_id: id("inv", n),
  catalog_catalog_item_id: item(items.rich),
  product_id: `product_${n % 4}`,
  item_title: "Charizard",
  item_subtitle: "Base Set",
  selected_options: options,
  product_summary: "Near Mint, Foil",
  product_measure_snapshot: measure,
  storage_location_name: ownWords,
  ship_from_code: "US-CO",
  price_amount: `${10 + (n % 7)}.50`,
  price_currency_code: "USD",
  listing_stream_version: 1,
  quantity_cap: 4,
  supply_total_quantity: 5,
  active_held_quantity: 2,
  status: "active",
  // Two at a time are of the same microsecond, and three were changed at once.
  created_at: ago((20 + Math.floor(n / 2)) * day),
  updated_at: ago(day + Math.floor(n / 3) * hour),
  ...change,
});

/** Listings a test names, by what is special about them. */
export const listings = {
  unpriced: 201,
  unversioned: 202,
  unmeasured: 203,
  capless: 204,
  held: 205,
  paused: 206,
  draft: 207,
  sold: 208,
  uncounted: 209,
  overheld: 210,
  graded: 211,
  limited: 212,
  inCanada: 213,
  unnamed: 214,
  ofStranger: 220,
  ofAway: 221,
  ofFull: 222,
  ofClosed: 223,
  ofBare: 224,
  ofNobody: 225,
  mispriced: 226,
  elsewhere: 227,
  namedAsAnother: 228,
} as const;
/** How many listings the owner has that anyone may buy: these, and five of those above. */
export const plainListings = 60;
export const ownerListings = plainListings + 5;

const listingRows: readonly Row[] = [
  ...Array.from({ length: plainListings }, (_, n) => listing(n + 1)),
  listing(listings.unpriced, { price_currency_code: null }),
  listing(listings.unversioned, { listing_stream_version: 0 }),
  listing(listings.unmeasured, { product_measure_snapshot: null }),
  listing(listings.capless, { quantity_cap: 0 }),
  listing(listings.held, { active_held_quantity: 5 }),
  listing(listings.paused, { status: "paused" }),
  listing(listings.draft, { status: "draft", listing_slug: "" }),
  listing(listings.sold, { status: "sold-out" }),
  listing(listings.uncounted, { supply_total_quantity: null, active_held_quantity: null }),
  listing(listings.overheld, { supply_total_quantity: null, active_held_quantity: 9 }),
  listing(listings.graded, { graded_card: graded, item_subtitle: null, product_summary: null, ship_from_code: null }),
  listing(listings.limited, {
    max_units_per_order: 1,
    max_units_per_day: 2,
    max_units_per_customer_account: 3,
    shipping_allowance_percentage_bps: 0,
    selected_options: { odd: true },
    product_id: "product_limited",
  }),
  listing(listings.inCanada, { price_currency_code: "CAD", price_amount: " 007.10 ", product_id: "product_1" }),
  listing(listings.unnamed, { listing_slug: "", item_title: null, price_amount: "9999999999.99" }),
  ...(
    [
      ["ofStranger", accounts.stranger],
      ["ofAway", sellers.away],
      ["ofFull", sellers.full],
      ["ofClosed", sellers.closed],
      ["ofBare", sellers.bare],
      ["ofNobody", nobody],
    ] as const
  ).map(([name, account]) => listing(listings[name], { account_id: account, price_amount: "3.00" })),
  listing(listings.mispriced, { account_id: sellers.mispriced, price_amount: "call me", product_id: "product_odd" }),
  listing(listings.elsewhere, { catalog_catalog_item_id: item(items.plain), account_id: accounts.stranger }),
  // Its name is the id of another one.
  listing(listings.namedAsAnother, { account_id: accounts.stranger, listing_slug: id("lst", 5) }),
];

/** What was sent to Google of a listing, by the listing's number. */
const feeds: readonly (readonly [n: number, payload: unknown, change?: Row])[] = [
  [1, { offer: { price: "10.50" }, name: words }],
  [2, numbers],
  [3, JSON.stringify(JSON.stringify({ inside: "a text" }))],
  [4, [{ an: "array" }]],
  [5, {}],
  [6, { not: "eligible" }, { eligibility_status: "excluded" }],
  [7, { was: "deleted" }, { tombstone_status: "pending-delete" }],
  [8, '""'],
  [9, '"null"'],
  [10, "null"],
];

const offer = (n: number, change: Row = {}) => ({
  offer_id: id("ofr", n),
  buyer_account_id: [accounts.stranger, sellers.idle, sellers.bare][n % 3],
  catalog_catalog_item_id: item(items.rich),
  product_id: `product_${n % 4}`,
  item_title: "Charizard",
  item_subtitle: "Base Set",
  selected_options: options,
  product_summary: "Near Mint, Foil",
  price_amount: `${5 + (n % 5)}.00`,
  price_currency_code: "USD",
  offer_stream_version: 1,
  quantity_requested: 1 + (n % 4),
  status: "submitted",
  created_at: ago((3 + Math.floor(n / 3)) * day),
  updated_at: ago(day),
  ...change,
});
const offerRows: readonly Row[] = [
  ...Array.from({ length: 30 }, (_, n) => offer(n + 1)),
  offer(101, { status: "accepted", accepted_seller_account_id: accounts.owner, accepted_at: ago(hour) }),
  offer(102, { price_currency_code: null }),
  offer(103, { offer_stream_version: 0 }),
  offer(104, { buyer_account_id: sellers.closed }),
  offer(105, { buyer_account_id: nobody }),
  offer(106, { buyer_account_id: sellers.offersAway }),
  offer(107, { price_amount: "a lot", product_id: "product_odd" }),
  offer(108, { price_currency_code: "CAD", price_amount: "6.5", product_id: "product_1", selected_options: {} }),
  offer(109, { product_id: "product_only_wanted", item_subtitle: null, product_summary: null }),
  // A time before 1970, whose milliseconds are rounded down.
  offer(110, { created_at: "1969-12-31T23:59:59.999900Z", product_id: "product_limited", quantity_requested: 3 }),
  offer(111, { created_at: "1969-12-31T23:59:59.999100Z", product_id: "product_limited", quantity_requested: 3 }),
  offer(112, { catalog_catalog_item_id: item(items.plain) }),
];

/** Reviews of the owner, the newest first. */
export const reviewed = { shown: 130, bySellers: 43 } as const;
const review = (n: number, change: Row = {}) => ({
  review_id: id("rev", n),
  order_id: id("ord", n),
  author_account_id: [accounts.stranger, sellers.bare, nobody][n % 3],
  subject_account_id: accounts.owner,
  author_role: n % 3 === 0 ? "seller" : "buyer",
  rating: 1 + (n % 5),
  feedback: n % 4 === 0 ? null : words,
  status: "active",
  submitted_at: n % 5 === 0 ? null : ago((2 + n) * day),
  revealed_at: ago(day),
  updated_at: ago((1 + Math.floor(n / 4)) * day),
  scoring_disposition: n % 6 === 0 ? "excluded" : "included",
  ...change,
});
const reviewRows: readonly Row[] = [
  ...Array.from({ length: reviewed.shown }, (_, n) =>
    review(
      n + 1,
      [
        {},
        { reply_id: id("rpl", n), reply_feedback: words, reply_status: "active", reply_submitted_at: ago(hour) },
        { reply_id: id("rpl", n), reply_feedback: ownWords, reply_status: "withdrawn", reply_submitted_at: ago(hour) },
      ][n % 3],
    ),
  ),
  review(201, { held: true, feedback: ownWords }),
  review(202, { revealed_at: null, feedback: ownWords }),
  review(203, { status: "removed", feedback: ownWords }),
  review(204, { subject_account_id: accounts.stranger }),
];

const category = (n: number, slug: string, change: Row = {}) => ({
  category_id: `cat_${n}`,
  key: `key-${n}`,
  slug,
  name: words,
  status: "active",
  display_order: 100 - n,
  item_count: n,
  updated_at: ago(n * day),
  ...change,
});
const categoryRows: readonly Row[] = [
  category(1, "pokemon", { description: words }),
  category(2, "base-set", { parent_category_id: "cat_1", parent_category: { categoryId: "cat_1", name: "Pokémon" } }),
  category(3, "jungle", { parent_category_id: "cat_1", parent_category: JSON.parse(numbers) }),
  category(4, "empty", { item_count: 0 }),
  category(5, "", { display_order: -5 }),
  category(6, "archived", { status: "archived" }),
  category(7, "cat_1"),
];

const redirects: readonly (readonly [kind: string, slug: string, entity: string, target: string])[] = [
  ["account", "old-owner", accounts.owner, ""],
  ["account", "older-owner", nobody, "owner"],
  ["account", "lost-owner", nobody, ""],
  ["account", "stranger", accounts.owner, "owner"],
  ["listing", "old-listing", id("lst", 1), ""],
  ["listing", "older-listing", id("lst", 9_999), "listing-2"],
  ["listing", "listing-3", id("lst", 4), "listing-4"],
  ["listing", "old-draft", id("lst", listings.draft), ""],
  ["item", "old-charizard", item(items.rich), ""],
  ["item", "older-charizard", item(99), "charizard"],
  ["item", "lost-charizard", item(99), ""],
  ["item", "plain-item", item(items.rich), "charizard"],
  ["category", "old-pokemon", "cat_1", ""],
  ["category", "older-pokemon", "cat_99", "pokemon"],
  // Each is of another kind than what it is asked for.
  ["category", "not-an-item", item(items.rich), "charizard"],
  ["item", "not-a-category", "cat_1", "pokemon"],
];

/** Supplies the owner has of the first item, and what hides the rest. */
const supply = (n: number, change: Row = {}) => ({
  item_id: id("inv", n),
  account_id: accounts.owner,
  catalog_catalog_item_id: item(items.rich),
  product_id: "product_1",
  selected_options: options,
  graded_card: graded,
  storage_location_id: id("loc", 1),
  total_quantity: 5,
  last_stream_version: 1,
  updated_at: ago(hour + n * minute),
  ...change,
});
const supplies: readonly Row[] = [
  supply(1),
  supply(2, { storage_location_id: id("loc", 2) }),
  supply(301, { selected_options: { odd: true } }),
  supply(302, { product_id: null }),
  supply(303, { total_quantity: 2 }),
  supply(304, { storage_location_id: id("loc", 3) }),
  supply(305, { storage_location_id: id("loc", 99) }),
  supply(306, { catalog_catalog_item_id: item(items.plain) }),
  supply(307, { account_id: accounts.stranger, storage_location_id: id("loc", 4) }),
];
const place = (n: number, name: string, change: Row = {}) => ({
  storage_location_id: id("loc", n),
  account_id: accounts.owner,
  name,
  ship_from_code: "US-CO",
  ship_from_address: { line1: ownWords },
  updated_at: ago(day),
  ...change,
});
const places: readonly Row[] = [
  place(1, "Shelf"),
  place(2, "Listing stock"),
  place(3, "Attic", { is_archived: true }),
  place(4, "Drawer", { account_id: accounts.stranger, ship_from_code: "LISTING-STOCK", is_archived: true }),
];
const holds: readonly (readonly [n: number, of: number, quantity: number, status: string])[] = [
  [1, 1, 2, "active"],
  [2, 1, 1, "active"],
  [3, 1, 1, "released"],
  [4, 303, 2, "active"],
];

const list = (n: number, change: Row = {}) => ({
  list_id: id("sls", n),
  owner_account_id: accounts.owner,
  title: `${ownWords} ${n}`,
  lifecycle: "active",
  line_count: n,
  tracked_unit_count: n * 2,
  line_quantities: { any: 1 },
  list_version: n,
  created_at: ago(9 * day),
  // Two at a time are of the same microsecond.
  changed_at: ago(Math.floor(n / 2) * day),
  ...change,
});
const alert = (n: number, change: Row = {}) => ({
  alert_id: id("alr", n),
  account_id: accounts.owner,
  market_side: n % 2 === 0 ? "offer" : "listing",
  catalog_catalog_item_id: item(items.rich),
  product_id: "product_1",
  selected_options: options,
  product_summary: ownWords,
  threshold_amount: "12.5",
  threshold_currency_code: "USD",
  status: "active",
  created_at: ago(9 * day),
  updated_at: ago(Math.floor(n / 2) * day),
  ...change,
});
const alerts: readonly Row[] = [
  alert(1),
  alert(2, { threshold_amount: null, threshold_currency_code: null, product_summary: null }),
  alert(3, { status: "paused", threshold_amount: "9999999999.99" }),
  alert(4, { status: "deleted" }),
  alert(5, { selected_options: [{ ...options[0], more: 1 }, { dimensionId: "dim_1" }, { optionId: "opt_1" }] }),
  alert(6, { selected_options: { odd: true } }),
  alert(7, { selected_options: [{ dimensionId: null, optionId: 5 }] }),
  alert(8, { account_id: accounts.stranger }),
];

export async function seedDiscovery(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    await seedTables(api.pools.discovery);
    await seedSearch(api.pools.discovery);
    await seedShopping(api.pools.discovery);
    for (const source of Object.keys(noted) as (keyof typeof noted)[])
      await noteEvents(api.pools[source], source, noted[source]);
    return { callers, secrets: [...tokens, ownWords, "Rúnir"] };
  } finally {
    await api.close();
  }
}

async function seedTables(db: PgTransactionalPool) {
  const numbered = (rows: readonly Row[], key: string, prefix: string) =>
    rows.map((row, n) => ({ [key]: id(prefix, n + 1), ...row }));
  for (const [table, rows] of [
    ["discovery_market_accounts", accountRows],
    ["discovery_item_detail_pages", itemRows],
    [
      // For the printing beside a listing. A draft, because a search would price it, and one of its
      // listings has a price that is no number.
      "discovery_search_items",
      [
        {
          catalog_item_id: item(items.rich),
          slug: "charizard",
          title: "Charizard",
          status: "draft",
          blueprint_id: "bpr_seed_pokemon_card_single",
          field_filter_values: [{ fieldId: "fld_seed_card_variant", valueLabel: "Parallel Set - Reverse Foil" }],
        },
      ],
    ],
    [
      "discovery_item_detail_product_contents",
      numbered(contents, "line_id", "lin").map((row) => ({
        content_type_id: "card",
        resolved_fact_hash: "parity",
        updated_at: ago(day),
        ...row,
      })),
    ],
    ["discovery_market_listings", listingRows],
    [
      "discovery_google_shopping_feed_rows",
      feeds.map(([n, payload, change]) => ({
        row_id: `row-${n}`,
        listing_id: id("lst", n),
        account_id: accounts.owner,
        catalog_catalog_item_id: item(items.rich),
        product_id: `product_${n % 4}`,
        merchant_offer_id: `offer-${n}`,
        external_seller_id: "parity",
        canonical_url: "https://shop.example",
        target_country: "US",
        content_language: "en",
        payload,
        eligibility_status: "eligible",
        ...change,
      })),
    ],
    ["discovery_offer_demand_matches", offerRows],
    [
      "discovery_buyer_offer_standing",
      [
        { account_id: sellers.offersAway, offers_away: true, away_stream_version: 1 },
        { account_id: sellers.idle, offers_away: false, away_stream_version: 2 },
      ],
    ],
    ["discovery_market_account_reviews", reviewRows],
    ["discovery_categories", categoryRows],
    [
      "discovery_slug_redirects",
      redirects.map(([kind, slug, entity, target]) => ({
        entity_kind: kind,
        slug,
        entity_id: entity,
        target_slug: target,
      })),
    ],
    ["discovery_market_supply_items", supplies],
    ["discovery_market_supply_locations", places],
    [
      "discovery_market_supply_holds",
      holds.map(([n, of, quantity, status]) => ({
        hold_id: id("hld", n),
        item_id: id("inv", of),
        quantity,
        status,
        last_stream_version: 1,
        updated_at: ago(hour),
      })),
    ],
    [
      "discovery_item_detail_sell_list_lines",
      [
        ["selected-offer", accounts.owner, 1],
        ["selected-offer", accounts.stranger, 2],
        ["listing", accounts.owner, 3],
      ].map(([type, account, n]) => ({
        seller_account_id: account,
        line_id: `line-${n}`,
        line_type: type,
        offer_id: id("ofr", n as number),
        updated_at: ago(hour),
      })),
    ],
    [
      "discovery_saved_list_picker",
      [
        ...Array.from({ length: 11 }, (_, n) => list(n + 1)),
        list(20, { lifecycle: "archived", changed_at: ago(0) }),
        list(21, { owner_account_id: accounts.stranger }),
      ],
    ],
    ["discovery_product_alert_pages", alerts],
    [
      "discovery_search_catalog_reference_records",
      (
        [
          ["base-set", "active"],
          ["Ünown", "active"],
          ["", "active"],
          ["draft-set", "draft"],
        ] as const
      ).map(([slug, status], n) => ({
        reference_record_id: `ref-${n}`,
        type_key: "set",
        key: `set-${n}`,
        name: "Set",
        slug,
        status,
        updated_at: ago(n * day),
      })),
    ],
  ] as const satisfies readonly (readonly [string, readonly Row[]])[])
    for (const row of rows) await insert(db, table, row);

  await db.query(
    `INSERT INTO discovery_item_detail_pages (catalog_item_id, slug, title, status, updated_at)
      SELECT 'named-' || n, 'named-' || lpad(n::text, 5, '0'), 'Named', 'active', $2::timestamptz + n * interval '1 second'
      FROM generate_series(1, $1::integer) AS n`,
    [namedItems, ago(90 * day)],
  );
  await db.query(
    `INSERT INTO discovery_market_listings
        (listing_id, listing_slug, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
          price_currency_code, listing_stream_version, quantity_cap, product_measure_snapshot, status, updated_at)
      SELECT 'many-' || n, 'many-' || lpad(n::text, 5, '0'), $2, 'many-' || n, 'named-1', 'product_many', '1.00', 'USD', 1, 1,
        '{}', 'active', $3::timestamptz + (n / 2) * interval '1 microsecond'
      FROM generate_series(1, $1::integer) AS n`,
    [manyListings, sellers.many, ago(90 * day)],
  );
}
