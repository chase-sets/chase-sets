import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { seedBatches } from "./marketplace-batches";
import { seedHistories } from "./marketplace-histories";
import { seedMetrics } from "./marketplace-metrics";
import { seedSelectors } from "./marketplace-policies";
import { seedUnlisted } from "./marketplace-unlisted";
import { seedAgents, seedOffers } from "./marketplace-offers";
import { seedReviews } from "./marketplace-reviews";
import {
  address,
  card,
  cards,
  crowd,
  item,
  listing,
  listings,
  locks,
  odd,
  oldPhoto,
  ownWords,
  photo,
  photoId,
  place,
  product,
  raw,
  unseenPhoto,
  words,
  type Row,
} from "./marketplace-words";
import { ago, day, hour } from "./times";

/** How many events each context has that Marketplace follows, before the ones that belong together. */
export const noted = {
  catalog: 3,
  identity: 2,
  inventory: 4,
  ordering: 2,
  fulfillment: 3,
  "platform-operations": 2,
  settlement: 1,
  pricing: 2,
  payments: 1,
  marketplace: 5,
} as const;

const page = (n: number, change: Row = {}): Row => ({
  listing_id: listing(n),
  account_id: accounts.owner,
  inventory_item_id: item(n),
  catalog_catalog_item_id: card(cards.whole),
  product_id: product(cards.whole),
  item_title: `Listing ${n}`,
  price_amount: "25",
  price_currency_code: "USD",
  listing_stream_version: n,
  quantity_cap: 5,
  status: "active",
  created_at: ago((n + 1) * day),
  updated_at: ago(n * hour),
  ...change,
});
const pageRows: readonly Row[] = [
  page(listings.full, {
    item_language_code: "de",
    item_title: words,
    item_subtitle: "Base Set",
    selected_options: JSON.stringify([...raw, { dimensionId: "dim_other" }, null, { ...raw[0], note: ownWords }]),
    product_summary: "Form: Raw",
    product_measure_snapshot: { productId: product(cards.whole), grams: 2.5, more: [1, null] },
    storage_location_name: "Main",
    ship_from_code: "SF-1",
    ship_from_address: address,
    marketplace_sales_fee_unit_amount: "2.5",
    seller_net_unit_amount: "22.5",
    terms_schedule_id: "sch_parity",
    terms_agreement_id: "agr_1",
    terms_resolved_at: ago(9 * day),
    fee_quote_fingerprint: "quote-1",
    fee_locks: JSON.stringify(locks),
    max_units_per_order: 1,
    max_units_per_day: 2,
    max_units_per_customer_account: 3,
    evidence_requirements: { policyId: "pol", requirements: { minimumPhotoCount: 1 } },
    evidence: JSON.stringify([
      photo(1, 2, { sortOrder: 7, slotId: null, viewKind: null, altText: null }),
      photo(1, 1),
      oldPhoto(1, 9),
      photo(1, 3, { status: "replaced" }),
      photo(1, 4, { status: "removed" }),
      unseenPhoto(1, 5),
      photo(1, 6, { sortOrder: 1 }),
    ]),
    follows_stock: true,
  }),
  page(listings.cheap, { price_amount: "9.50", quantity_cap: 1, evidence: JSON.stringify([unseenPhoto(2, 1)]) }),
  page(listings.draft, {
    status: "draft",
    price_amount: "3",
    catalog_catalog_item_id: card(cards.plain),
    product_id: product(cards.plain),
    item_title: "100%_sure \\ Pokémon",
  }),
  page(listings.paused, {
    status: "paused",
    pause_reason: "inventory-capacity",
    inventory_capacity_recovery_block: "inventory-insufficient",
  }),
  page(listings.withdrawn, { status: "withdrawn", updated_at: ago(4 * hour) }),
  // Marketplace does not know the item it is of.
  page(listings.unstocked, { price_amount: "1" }),
  page(listings.euro, { product_id: product(cards.mixed), price_currency_code: "EUR", price_amount: "7" }),
  page(listings.dollar, { product_id: product(cards.mixed), price_amount: "8" }),
  page(listings.graded, {
    catalog_catalog_item_id: card(cards.slab),
    product_id: product(cards.slab),
    graded_card: {
      gradingCompany: "PSA",
      grade: "10",
      certificationNumber: "12345678",
      population: { populationAtGrade: 3, populationHigher: "1", source: "PSA", asOf: null, note: ownWords },
      conditionDescriptors: ["Sharp", 1, "Bright"],
      note: ownWords,
    },
  }),
  page(listings.soldOut, { price_amount: "2" }),
  // Of another kind than any command stores, and without the version a buyer is sold at.
  page(listings.odd, {
    listing_stream_version: null,
    item_title: null,
    selected_options: "{}",
    product_measure_snapshot: '"text"',
    graded_card: "[]",
    ship_from_address: "null",
    fee_locks: "{}",
    evidence_requirements: "1",
    evidence: "{}",
  }),
  page(listings.onChannel, { price_currency_code: null, status: "draft" }),
  page(listings.pageAlone, { status: "draft", updated_at: ago(300 * hour) }),
  page(listings.ofStranger, {
    account_id: accounts.stranger,
    price_amount: "12.00",
    graded_card: { gradingCompany: "PSA", grade: 9 },
  }),
  page(listings.ofAway, { account_id: accounts.recovery, price_amount: "0.50" }),
  // Its item has more in stock than this one offered.
  page(listings.usedUp, {
    account_id: accounts.recovery,
    inventory_item_id: item(listings.ofAway),
    status: "paused",
    pause_reason: "quantity-sold",
    updated_at: ago(400 * hour),
  }),
  page(listings.ofUnnamed, { account_id: accounts.platform, price_amount: "25.00", price_currency_code: "CAD" }),
  ...crowd.map((n) =>
    page(n, {
      account_id: accounts.stranger,
      product_id: product(cards.popular),
      price_amount: String(n % 3),
      // Three at a time.
      updated_at: ago((n - (n % 3)) * hour),
    }),
  ),
];

const stock = (n: number, change: Row = {}): Row => ({
  item_id: item(n),
  account_id: accounts.owner,
  catalog_catalog_item_id: card(cards.whole),
  product_id: product(cards.whole),
  selected_options: JSON.stringify(raw),
  storage_location_id: place(1),
  total_quantity: 4,
  ...change,
});
/** Items no listing here is of, by what is special about each. */
export const items = { misplaced: 60, ofNoCard: 61, odd: 62, named: 63 } as const;
const stockRows: readonly Row[] = [
  stock(listings.full, { total_quantity: 10, acquisition_cost_amount: "12.5", acquisition_cost_currency_code: "USD" }),
  stock(listings.cheap, { storage_location_id: place(2) }),
  stock(listings.draft, {
    catalog_catalog_item_id: card(cards.plain),
    product_id: product(cards.plain),
    total_quantity: 3,
  }),
  stock(listings.paused, { total_quantity: 0 }),
  stock(listings.euro, { product_id: product(cards.mixed), catalog_catalog_item_id: card(cards.mixed) }),
  stock(listings.dollar, { product_id: product(cards.mixed), catalog_catalog_item_id: card(cards.mixed) }),
  stock(listings.graded, {
    catalog_catalog_item_id: card(cards.slab),
    product_id: product(cards.slab),
    graded_card: { gradingCompany: "PSA", note: words },
    total_quantity: 1,
  }),
  stock(listings.soldOut, { total_quantity: 2 }),
  stock(listings.odd),
  // Counted, and not told: where it is kept is not known.
  stock(items.misplaced, { storage_location_id: place(99) }),
  stock(items.ofNoCard, { catalog_catalog_item_id: card(cards.unknown), product_id: "none" }),
  stock(items.odd, {
    catalog_catalog_item_id: card(cards.unknown),
    product_id: "none",
    selected_options: "{}",
    graded_card: '"text"',
    storage_location_id: place(2),
  }),
  stock(items.named, {
    selected_options: JSON.stringify([
      ...raw,
      { dimensionId: "dim_other", optionId: "opt_other" },
      { optionId: "opt_nm" },
    ]),
  }),
  stock(listings.ofStranger, { account_id: accounts.stranger, storage_location_id: place(4) }),
  stock(listings.ofAway, { account_id: accounts.recovery }),
  stock(listings.ofUnnamed, { account_id: accounts.platform }),
  ...crowd.map((n) =>
    stock(n, { account_id: accounts.stranger, product_id: product(cards.popular), storage_location_id: place(4) }),
  ),
];
const hold = (n: number, of: number, quantity: number, status = "active"): Row => ({
  hold_id: id("hld", n),
  account_id: accounts.owner,
  item_id: item(of),
  quantity,
  status,
});

const dimension = (dimensionId: string, dimensionName: string | null, options: readonly Row[]) => ({
  dimensionId,
  ...(dimensionName === null ? {} : { dimensionName }),
  allowedOptions: options,
});
const schema = {
  dimensions: [
    dimension("dim_condition", null, [{ optionId: "opt_nm", code: "NM" }]),
    dimension("dim_form", "Form", [{ optionId: "opt_raw", code: "RAW", labels: [{ locale: "en", value: "Raw" }] }]),
  ],
};
const catalog = (n: number, change: Row = {}): Row => ({
  catalog_item_id: card(n),
  title: `Card ${n}`,
  status: "active",
  ...change,
});

/** What a listing's photos and its seller must be. */
export const policyKey = "marketplace.listing-evidence";
const slot = (slotId: string, change: Row = {}): Row => ({
  slotId,
  viewKind: slotId,
  minimumWidthPixels: null,
  minimumHeightPixels: null,
  maximumAgeHours: null,
  ...change,
});
/** In the form a policy is stored in: each list sorted, and nothing left out. */
const rule = (ruleId: string, priority: number, selector: Row, outcome: Row): Row => ({
  ruleId,
  explanationCode: `evidence.${ruleId}`,
  priority,
  selector: {
    catalogItemIds: [],
    productIds: [],
    blueprintIds: [],
    categoryIds: [],
    options: [],
    gradedItem: null,
    priceBand: null,
    seller: { minimumReviewCount: null, badgeKeys: [], riskLevels: [] },
    ...selector,
  },
  outcome: { minimumPhotoCount: 0, requiredSlots: [], sellerTrust: null, buyerAcknowledgment: "none", ...outcome },
});
export const policy = (rules: readonly Row[]): Row => ({
  schemaVersion: 1,
  policyName: words,
  lifecycle: "active",
  sourcePolicyDocumentId: null,
  validation: null,
  rules,
});
/** The rules in force, each before those that come after it. */
export const rules = [
  rule(
    "of-all",
    10,
    {},
    {
      minimumPhotoCount: 2,
      requiredSlots: [slot("front", { minimumWidthPixels: 600, minimumHeightPixels: 800 })],
      sellerTrust: { satisfaction: "any", minimumReviewCount: 5, acceptedBadgeKeys: ["new", "trusted"] },
    },
  ),
  rule("of-the-raw", 20, { options: [...raw].reverse() }, { requiredSlots: [slot("back", { maximumAgeHours: 48 })] }),
  rule(
    "of-the-dear",
    30,
    {
      priceBand: { minimumAmount: "20.00", maximumAmount: null },
      categoryIds: [id("ctg", 1)],
      blueprintIds: [id("bpr", 1)],
    },
    { minimumPhotoCount: 3, buyerAcknowledgment: "required" },
  ),
  rule("of-the-graded", 40, { gradedItem: true }, { requiredSlots: [slot("label")] }),
  rule(
    "of-the-old",
    50,
    { seller: { minimumReviewCount: 100, badgeKeys: [], riskLevels: [] } },
    { minimumPhotoCount: 99 },
  ),
] as const;
const document = (n: number, change: Row = {}): Row => ({
  document_id: id("pol", n),
  policy_key: policyKey,
  context_name: "marketplace",
  schema_summary: "parity",
  status: "active",
  value: policy([]),
  effective_from: ago(20 * day),
  created_at: ago(30 * day),
  updated_at: ago(day),
  ...change,
});
const documents: readonly Row[] = [
  document(1, { value: policy(rules), effective_from: ago(10 * day), effective_until: ago(-300 * day) }),
  document(2),
  document(3, { effective_from: ago(5 * day), effective_until: ago(day) }),
  document(4, { effective_from: ago(5 * day), status: "draft" }),
  document(5, { effective_from: ago(-day) }),
  document(6, { effective_from: ago(day), policy_key: "marketplace.another" }),
];

export async function seedTables(db: PgTransactionalPool) {
  const tables: readonly (readonly [string, readonly Row[]])[] = [
    ["marketplace_listing_pages", pageRows],
    ["marketplace_supply_items", stockRows],
    [
      "marketplace_supply_holds",
      [
        hold(1, listings.full, 2),
        hold(2, listings.full, 5),
        hold(3, listings.full, 3, "released"),
        hold(4, listings.soldOut, 5),
      ],
    ],
    [
      "marketplace_supply_locations",
      [
        {
          storage_location_id: place(1),
          account_id: accounts.owner,
          name: "Main",
          ship_from_code: "SF-1",
          ship_from_address: address,
        },
        {
          storage_location_id: place(2),
          account_id: accounts.owner,
          name: words,
          ship_from_code: "SF-2",
          ship_from_address: "null",
        },
        {
          storage_location_id: place(3),
          account_id: accounts.owner,
          name: "Attic",
          ship_from_code: "SF-3",
          is_archived: true,
        },
        { storage_location_id: place(4), account_id: accounts.stranger, name: "Loft", ship_from_code: "SF-4" },
      ],
    ],
    [
      "marketplace_catalog_items",
      [
        catalog(cards.whole, {
          title: words,
          subtitle: "Base Set",
          language_code: "de",
          blueprint_id: id("bpr", 1),
          category_ids: JSON.stringify([id("ctg", 2), id("ctg", 1)]),
          product_schema: schema,
          product_measure_snapshots: JSON.stringify([
            { productId: "another", grams: 1 },
            { productId: product(cards.whole), grams: 2.5 },
            { productId: product(cards.whole), grams: 3 },
          ]),
        }),
        catalog(cards.plain, { category_ids: "{}" }),
        catalog(cards.mixed, { product_schema: "{}" }),
        catalog(cards.slab, { product_schema: schema }),
        catalog(cards.popular),
      ],
    ],
    [
      "marketplace_catalog_item_pictures",
      [
        {
          catalog_item_id: card(cards.whole),
          first_image: { publicUrl: "https://pictures.example.test/1.webp", width: 200, height: 280 },
          fallback: { publicUrl: "https://pictures.example.test/2.webp" },
        },
        { catalog_item_id: card(cards.plain) },
      ],
    ],
    [
      "marketplace_account_pages",
      [
        {
          account_id: accounts.owner,
          display_name: words,
          status: "active",
          badges: '["trusted", 1]',
          rating_count_as_seller: 4,
        },
        {
          account_id: accounts.stranger,
          display_name: "Stranger",
          status: "active",
          badges: "{}",
          rating_count_as_seller: 5,
          average_rating_as_seller: "4.5",
          rating_count_as_buyer: 8,
          average_rating_as_buyer: "4.25",
        },
        { account_id: accounts.recovery, display_name: "Away", status: "active" },
      ],
    ],
    [
      "marketplace_seller_listing_availability_pages",
      [
        {
          account_id: accounts.owner,
          status: "available",
          enabled_at: ago(day),
          away_window_starts_at: ago(-day),
          away_window_ends_at: "2027-02-01T00:00:00Z",
          away_window_reason_category: "travel",
          away_window_scope: "both",
          offers_status: "unavailable",
          offers_available_again_at: "2027-01-01T00:00:00.5Z",
          offers_reason_category: "other",
          updated_at: ago(hour),
        },
        {
          account_id: accounts.recovery,
          status: "unavailable",
          disabled_reason_category: "travel",
          available_again_on: "2027-01-02",
          available_again_at: "2027-01-02T05:00:00Z",
          disabled_at: ago(day),
          updated_at: ago(day),
        },
      ],
    ],
    [
      "marketplace_seller_order_capacity_pages",
      [
        { account_id: accounts.owner, max_open_orders: 5, updated_at: ago(hour) },
        { account_id: accounts.recovery, updated_at: "2026-12-01T00:00:00Z" },
      ],
    ],
    ["platform_policy_documents", documents],
    [
      "platform_policy_document_history",
      [1, 1, 1, 2].map((of, n) => ({
        event_id: id("evt", 900 + n),
        document_id: id("pol", of),
        policy_key: policyKey,
        event_type: "platform.policy-document.published",
        actor_user_id: id("usr", 9),
        status: "active",
        value: {},
        effective_from: ago(10 * day),
        recorded_at: ago(day),
      })),
    ],
  ];
  for (const [table, rows] of tables) for (const row of rows) await insert(db, table, row);
}

export async function seedMarketplace(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    const db = api.pools.marketplace;
    await seedTables(db);
    for (const source of Object.keys(noted) as (keyof typeof noted)[])
      await noteEvents(api.pools[source], source, noted[source]);
    // After those a read is made to wait for.
    await seedHistories(db);
    await seedBatches(db);
    await seedOffers(db);
    await seedReviews(db);
    await seedMetrics(db);
    await seedUnlisted(db);
    await seedSelectors(db);
    const agents = await seedAgents(api.pools.identity);
    return { callers, secrets: [...tokens, ...agents, ownWords, odd, photoId(1)] };
  } finally {
    await api.close();
  }
}
