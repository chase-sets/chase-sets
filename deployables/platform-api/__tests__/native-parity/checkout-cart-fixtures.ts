import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { accounts, id, insert } from "./callers";
import { guest } from "./ordering-fixtures";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;

const words = "Glurak: “Rúnir” 🐉 <b>&amp;</b> \\ \"\t'";

/** Carts without an account, by what is special about each. */
export const carts = {
  /** Nobody has claimed it. */
  open: "anon_parity-cart-open",
  claimed: "anon_parity-cart-claimed",
  /** The table says the owner has it, and its events say another. */
  ofAnother: "anon_parity-cart-of-another",
  /** The owner has claimed it, and the table does not say so. */
  notNoted: "anon_parity-cart-not-noted",
  /** The table says the owner has it, and its events do not. */
  onlyNoted: "anon_parity-cart-only-noted",
  ofStranger: "anon_parity-cart-of-stranger",
  /** Its events are not all of a cart. */
  odd: "anon_parity-cart-odd",
  /** What it says of the Listing that was chosen is refused. */
  spoiled: "anon_parity-cart-spoiled",
  /** Claimed, and checked out afterwards. */
  emptied: "anon_parity-cart-emptied",
  /** All of it can be bought. */
  ready: "anon_parity-cart-ready",
} as const;

/** What a cart is of, by how it is sold. None is also what an Offer or a Sell List is of. */
const products = {
  sold: 101,
  soldByTwo: 102,
  gone: 103,
  soldByMany: 104,
  notToBeHad: 105,
  abroad: 106,
  cheaperElsewhere: 107,
  oddlySold: 108,
  mixed: 109,
  free: 110,
} as const;
type ProductName = keyof typeof products;
const product = (name: ProductName) => `prd_parity_cart_${products[name]}`;

/** What an item without options is sold as, which is what a cart can be sent. */
const plain = `${id("cat", products.sold)}::`;

const sellers = {
  one: id("acc", 81),
  other: id("acc", 82),
  suspended: id("acc", 83),
  /** Checkout has nothing of it but what its Listings say. */
  unknown: id("acc", 84),
} as const;
const sellerAccounts: readonly Row[] = [
  {
    account_id: sellers.one,
    display_name: words,
    slug: "one",
    average_rating: "4.50",
    rating_count: 3,
    review_count: 2,
  },
  { account_id: sellers.other, display_name: " Other ", slug: " " },
  { account_id: sellers.suspended, display_name: "Suspended", slug: "suspended", status: "suspended" },
];

export const listingId = (n: number) => id("lst", n);
const measure = { weightOunces: 1.5, widthInches: 2.0, dimensions: { b: 1, B: 2, a_b: 3, ab: 4 }, note: words };
const listing = (n: number, of: ProductName, change: Row = {}): Row => ({
  listing_id: listingId(n),
  seller_account_id: sellers.one,
  product_id: product(of),
  catalog_catalog_item_id: id("cat", products[of]),
  price_amount: "5.00",
  price_currency_code: "USD",
  listing_stream_version: 2,
  listing_quantity_cap: 4,
  product_measure_snapshot: measure,
  status: "active",
  updated_at: ago(n * hour),
  ...change,
});
const listings: readonly Row[] = [
  listing(101, "sold"),
  listing(102, "soldByTwo", { price_amount: "3.10", product_summary: ` ${words} ` }),
  listing(103, "soldByTwo", { price_amount: "2.50", seller_account_id: sellers.other, listing_quantity_cap: 1 }),
  listing(104, "soldByTwo", { price_amount: "2.00", product_measure_snapshot: null }),
  listing(105, "soldByTwo", { price_amount: "3.10", seller_account_id: sellers.other }),
  // More than are told, and many of one price.
  ...Array.from({ length: 28 }, (_, n) =>
    listing(120 + n, "soldByMany", {
      price_amount: ["7.00", "7.25", "10.00"][n % 3],
      seller_account_id: sellers.unknown,
      seller_slug: `slug-${n}`,
      seller_display_name: `Seller ${n}`,
      seller_average_rating: "4.9",
      seller_review_count: n,
    }),
  ),
  listing(150, "notToBeHad", { price_amount: "1.00", at_capacity: true }),
  listing(151, "notToBeHad", { price_amount: "1.00", seller_account_id: sellers.suspended }),
  listing(152, "notToBeHad", { price_amount: "1.00", price_currency_code: null }),
  listing(153, "notToBeHad", { price_amount: "1.00", listing_stream_version: 0 }),
  listing(154, "notToBeHad", { price_amount: "1.00", supply_total_quantity: 3, active_held_quantity: 3 }),
  listing(155, "notToBeHad", { price_amount: "1.00", status: "paused" }),
  listing(156, "notToBeHad", { price_amount: "1.00", product_measure_snapshot: "7", supply_total_quantity: 9 }),
  listing(160, "abroad", { price_currency_code: " eur ", price_amount: "6.00" }),
  listing(170, "cheaperElsewhere", { price_amount: "20.00", supply_total_quantity: 5, active_held_quantity: 2 }),
  listing(171, "cheaperElsewhere", { price_amount: "12.34", seller_account_id: sellers.unknown }),
  listing(180, "oddlySold", { price_currency_code: "euro", price_amount: "1.00" }),
  listing(181, "oddlySold", {
    seller_account_id: sellers.unknown,
    seller_slug: " ",
    seller_display_name: "\t",
    product_summary: "",
    price_amount: "9.99",
    product_measure_snapshot: "[]",
  }),
  listing(190, "mixed", { price_amount: "4.00" }),
  listing(191, "mixed", { price_amount: "4.00", price_currency_code: "CAD" }),
  listing(195, "free", { price_amount: "0" }),
  listing(200, "sold", { product_id: plain }),
];

/** An event of a cart, and what it says. */
export type Fact = readonly [kind: string, data: Row];

export const lineId = (n: number) => id("cli", n);
const line = (n: number, of: ProductName, cart: string, change: Row = {}): Row => ({
  buyer_account_id: cart,
  line_id: lineId(n),
  catalog_catalog_item_id: id("cat", products[of]),
  product_id: product(of),
  item_language_code: "en",
  item_title: `Card ${n} of ${of}`,
  item_image_url: `https://pictures.example.test/${n}.jpg`,
  item_image_srcset: `https://pictures.example.test/${n}-2.jpg 2x`,
  quantity: 2,
  selected_options: [
    { dimensionId: "dim_b", optionId: "opt_1", label: "Near Mint" },
    { dimensionId: "dim_a", optionId: "opt_2" },
    { dimensionId: "dim_B", optionId: "opt_3" },
    { dimensionId: "dim_a", optionId: "opt_1" },
  ],
  created_at: ago((10 + n) * day),
  updated_at: ago(n * hour),
  ...change,
});
/** A line locked to a Listing, as it was when it was chosen. */
const locked = (n: number, change: Row = {}): Row => ({
  fulfillment_mode: "locked-listing",
  locked_listing_id: listingId(n),
  selected_listing_id: listingId(n),
  selected_listing_seller_account_id: sellers.one,
  selected_listing_seller_display_name: ` ${words}`,
  selected_listing_seller_slug: " ",
  selected_listing_price_amount: "19.5",
  selected_listing_price_currency_code: "USD",
  selected_listing_stream_version: 1,
  selected_listing_snapshot_source: "checkout-cart-request",
  selected_listing_snapshot_captured_at: "2026-12-01T10:00:00.120Z",
  ...change,
});
/** The line for which another Listing costs less. */
export const cheaper = { line: 40, current: 170, proposed: 171 } as const;
const lines: readonly Row[] = [
  line(1, "sold", accounts.owner, { item_subtitle: words, product_summary: words }),
  line(2, "gone", accounts.owner),
  line(3, "gone", accounts.owner, locked(990)),
  line(4, "sold", accounts.owner, locked(991, { selected_listing_price_currency_code: "usd" })),
  line(5, "notToBeHad", accounts.owner),
  line(6, "sold", accounts.owner, { availability_state: "unavailable" }),
  line(7, "sold", accounts.owner, { availability_state: "waiting-for-supply" }),
  line(8, "sold", accounts.owner, { availability_state: "changed" }),
  line(9, "sold", accounts.owner, { availability_state: "other", fulfillment_mode: "other", quantity: 5 }),
  line(10, "soldByMany", accounts.owner, { seller_preference_id: "preferred", item_language_code: null }),
  // Of the same time as the one before it.
  line(11, "cheaperElsewhere", accounts.owner, { ...locked(170), updated_at: ago(10 * hour) }),
  line(12, "sold", accounts.owner, { ...locked(101), locked_listing_id: null }),

  // The owner's own is shown instead.
  line(1, "free", carts.open, { item_title: "Not shown" }),
  // The one of the claimed cart is.
  line(20, "sold", carts.open, { item_title: "Not shown", updated_at: ago(0) }),
  line(21, "soldByTwo", carts.open, { product_summary: words }),
  line(20, "soldByTwo", carts.claimed),
  // A cart that is claimed is told with the owner's.
  line(22, "sold", carts.claimed, { updated_at: ago(2 * hour) }),
  line(23, "sold", carts.ofAnother, { item_title: "Not shown" }),
  line(24, "sold", carts.notNoted),
  line(25, "sold", carts.onlyNoted),
  line(26, "sold", carts.ofStranger),
  line(27, "sold", carts.odd),
  line(28, "sold", carts.spoiled),
  line(29, "sold", carts.emptied),
  line(60, "sold", carts.ready, { quantity: 1 }),
  line(61, "cheaperElsewhere", carts.ready, locked(170)),

  line(30, "soldByTwo", accounts.stranger, { quantity: 1 }),
  line(31, "sold", accounts.stranger),
  line(32, "soldByTwo", accounts.stranger, { ...locked(102), quantity: 3 }),
  line(33, "oddlySold", accounts.stranger, { quantity: 1 }),
  line(34, "free", accounts.stranger),

  line(35, "abroad", accounts.recovery, { selected_options: "{}" }),
  line(36, "sold", accounts.recovery, { selected_options: '[{"optionId":"opt_1","more":1.0}, null, "x"]' }),
  line(37, "mixed", accounts.recovery),

  line(cheaper.line, "cheaperElsewhere", guest, locked(cheaper.current)),
  line(41, "sold", guest, { quantity: 4 }),
];

/** What the catalog shows of an item, instead of what the line was added with. */
const pictures: readonly Row[] = [
  { catalog_item_id: id("cat", products.sold) },
  {
    catalog_item_id: id("cat", products.soldByTwo),
    asset_url: "https://pictures.example.test/asset.jpg",
    asset_srcset: "https://pictures.example.test/asset-2.jpg 2x",
    first_image_url: "https://pictures.example.test/first.jpg",
    fallback_url: "https://pictures.example.test/fallback.jpg",
    fallback_alt: words,
    fallback_srcset: "https://pictures.example.test/fallback-2.jpg 2x",
  },
  {
    catalog_item_id: id("cat", products.cheaperElsewhere),
    fallback_url: "https://pictures.example.test/fallback.jpg",
    fallback_permanent: true,
  },
];

const claims: readonly Row[] = [carts.claimed, carts.ofAnother, carts.onlyNoted, carts.emptied].map((cart) => ({
  source_owner_key: cart,
  account_id: accounts.owner,
}));

export const added = (cart: string, n: number, of: ProductName, change: Row = {}): Fact => [
  "checkout.cart.line-added",
  {
    buyerAccountId: cart,
    lineId: lineId(n),
    catalogItemId: id("cat", products[of]),
    productId: product(of),
    itemLanguageCode: "en",
    itemTitle: `Card ${n} of ${of}`,
    itemSubtitle: null,
    itemImageUrl: null,
    selectedOptions: [],
    productSummary: null,
    quantity: 2,
    ...change,
  },
];
export const claimed = (cart: string, account: string): Fact => [
  "checkout.cart.claimed-by-account",
  { sourceOwnerKey: cart, accountId: account, claimedAt: "2026-12-01T10:00:00.000Z" },
];
const chosen = (change: Row) => ({
  fulfillmentMode: "locked-listing",
  lockedListingId: listingId(101),
  selectedListingSnapshot: { listingId: listingId(101), priceAmount: "5.00", priceCurrencyCode: "usd", ...change },
});
const histories: Readonly<Record<string, readonly Fact[]>> = {
  [carts.open]: [
    added(carts.open, 20, "sold", chosen({ listingStreamVersion: 2 })),
    ["checkout.cart.line-quantity-set", { lineId: lineId(20), quantity: 3 }],
    ["checkout.cart.line-fulfillment-set", { lineId: lineId(20), fulfillmentMode: "optimize", lockedListingId: null }],
    // Of a line that is not there, so nobody looks at what it says.
    ["checkout.cart.line-fulfillment-set", { lineId: lineId(999), ...chosen({}) }],
  ],
  [carts.claimed]: [added(carts.claimed, 20, "sold"), claimed(carts.claimed, accounts.owner)],
  [carts.ofAnother]: [claimed(carts.ofAnother, accounts.stranger)],
  [carts.notNoted]: [added(carts.notNoted, 24, "sold"), claimed(carts.notNoted, accounts.owner)],
  [carts.onlyNoted]: [added(carts.onlyNoted, 25, "sold")],
  [carts.ofStranger]: [claimed(carts.ofStranger, accounts.stranger)],
  [carts.odd]: [added(carts.odd, 27, "sold"), ["checkout.cart.noted", {}]],
  // A price without the version of its Listing.
  [carts.spoiled]: [added(carts.spoiled, 28, "sold", chosen({}))],
  [carts.emptied]: [
    claimed(carts.emptied, accounts.owner),
    added(carts.emptied, 29, "sold"),
    ["checkout.cart.line-removed", { lineId: lineId(29) }],
    ["checkout.cart.checked-out", { buyerAccountId: carts.emptied, checkedOutAt: "2026-12-01T10:00:00.000Z" }],
  ],
};

/** Stores events of a stream, after as many as it has. */
export async function append(db: PgTransactionalPool, streamId: string, history: readonly Fact[], version = 0) {
  await createPostgresEventStore({ pool: db }).appendToStream({
    streamId,
    expectedVersion: version || "no_stream",
    context: {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
    } as unknown as EventStoreContext,
    events: history.map(([eventType, payload]) => ({ eventType, payload: payload as Record<string, never> })),
  });
}

/** Stores what happened to a cart, after as many events as it has. */
export const noted = (db: PgTransactionalPool, cart: string, history: readonly Fact[], version = 0) =>
  append(db, `checkout.cart-${cart}`, history, version);
export async function seedCarts(db: PgTransactionalPool) {
  const tables: readonly (readonly [string, readonly Row[]])[] = [
    ["checkout_cart_line_pages", lines],
    ["checkout_cart_claims", claims],
    ["checkout_catalog_item_pictures", pictures],
    ["checkout_marketplace_seller_options", listings],
    ["checkout_seller_accounts", sellerAccounts],
  ];
  for (const [table, rows] of tables) for (const row of rows) await insert(db, table, row);
  for (const [cart, history] of Object.entries(histories)) await noted(db, cart, history);
  // What an item that can be added is called.
  await insert(db, "checkout_catalog_items", {
    catalog_item_id: id("cat", products.sold),
    title: "Card that is added",
    status: "active",
    updated_at: ago(day),
  });
}

/** What a caller sends to add the item that can be added to a cart. */
export const toAdd = { catalogItemId: id("cat", products.sold), productId: plain, quantity: 1 } as const;

/** Keys in their order, as the hash of a request has them. Every one here is plain. */
export const inOrder = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(inOrder);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1));
  return Object.fromEntries(entries.map(([key, entry]) => [key, inOrder(entry)]));
};
