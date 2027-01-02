import { everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Answers } from "./compare";
import { alike, pikachu, preview, printings, suggest } from "./discovery-search";
import { diagnostics, feedRows, maintenance, syncJob } from "./discovery-shopping";
import {
  items as known,
  listings as listed,
  manyListings,
  namedItems,
  ownerListings,
  reviewed,
  sellers as shops,
} from "./discovery-fixtures";

type Lines = readonly Readonly<Record<string, unknown>>[];

export const item = (n: number) => `/items/${id("cit", n)}`;
export const overlay = (reference: string, selected?: string) =>
  `/items/${reference}/seller-overlay${selected === undefined ? "" : `?selectedListingId=${selected}`}`;
export const recent = "/account/saved-lists/recent";
export const alerts = "/account/product-alerts";

/** What was expected of an answer that is the same on both sides. */
function expected({ compare }: Bench, name: string, { native }: Answers, told: unknown, count: unknown) {
  if (native.status === 200) compare.note(name, told === count ? null : `has ${String(told)}, not ${String(count)}`);
}

export async function listings(bench: Bench) {
  const { compare, at } = bench;
  const open: readonly string[] = [
    "uncounted",
    "graded",
    "limited",
    "inCanada",
    "ofStranger",
    // One whose seller is away or has enough to do is shown, and cannot be bought.
    "ofAway",
    "ofFull",
    "ofBare",
    "unpriced",
    "unversioned",
    "mispriced",
    "elsewhere",
  ];
  for (const [name, n] of Object.entries(listed)) {
    const byId = name === "unnamed" || name === "namedAsAnother" || open.includes(name) ? 200 : 404;
    const bySlug = open.includes(name) ? 200 : 404;
    await compare.same(`a listing: ${name}, by its id`, byId, at(`/listings/${id("lst", n)}`, "nobody"));
    await compare.same(`a listing: ${name}, by its name`, bySlug, at(`/listings/listing-${n}`, "nobody"));
  }
  for (let n = 1; n <= 12; n += 1)
    await compare.same(`listing ${n} and what Google has of it`, 200, at(`/listings/listing-${n}`, "nobody"));
  for (const [reference, status, found] of [
    ["old-listing", 200, 1],
    ["older-listing", 200, 2],
    ["listing-3", 200, 3],
    [id("lst", 5), 200, listed.namedAsAnother],
    ["old-draft", 404, 0],
    ["Listing-1", 404, 0],
    ["listing-1%20", 404, 0],
    ["%E2%82%AC'--", 404, 0],
    ["nothing", 404, 0],
  ] as const) {
    const name = `a listing by ${reference}`;
    const answers = await compare.same(name, status, at(`/listings/${reference}`, "nobody"));
    if (status === 200)
      expected(bench, name, answers, answers.native.json<{ listing_id: string }>().listing_id, id("lst", found));
  }
  // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
  await compare.same("a listing by an odd path", 200, at("/listings/old%2Dlisting", "nobody"), { relayed: true });
}

type Seller = Readonly<{
  account_id: string;
  listings: Lines;
  next_listing_cursor: string | null;
  active_listing_count: number | null;
  reviews: Readonly<{ items: Lines; total: number }>;
}>;

export async function sellers(bench: Bench) {
  const { compare, at } = bench;
  for (const [reference, account] of [
    ["owner", accounts.owner],
    [accounts.owner, accounts.owner],
    ["old-owner", accounts.owner],
    ["older-owner", accounts.owner],
    ["stranger", accounts.stranger],
    ["away", shops.away],
    ["full", shops.full],
    ["closed", shops.closed],
    [shops.bare, shops.bare],
    ["idle", shops.idle],
    // It leads to a seller without a name, and there is one.
    ["lost-owner", shops.bare],
    ["Owner", null],
    ["nothing", null],
  ] as const) {
    const name = `the seller ${reference}`;
    const answers = await compare.same(name, account ? 200 : 404, at(`/accounts/${reference}`, "nobody"));
    if (account) expected(bench, name, answers, answers.native.json<Seller>().account_id, account);
  }
  await compare.same("a seller whose price is no number", 500, at("/accounts/mispriced", "nobody"));

  for (const [account, count] of [
    ["owner", ownerListings],
    ["many", manyListings],
  ] as const) {
    let cursor: string | null = null;
    const seen = new Set<unknown>();
    // The one with many is only read as far as three pages.
    for (let page = 1; page <= 3; page += 1) {
      const query: string = cursor === null ? "" : `?listingsAfter=${encodeURIComponent(cursor)}`;
      const name = `page ${page} of what ${account} sells`;
      const answers = await compare.same(name, 200, at(`/accounts/${account}${query}`, "nobody"));
      const told = answers.native.json<Seller>();
      for (const { listing_id } of told.listings) seen.add(listing_id);
      expected(bench, name, answers, seen.size, Math.min(24 * page, count));
      expected(bench, name, answers, told.active_listing_count, count);
      cursor = told.next_listing_cursor;
    }
    compare.note(`the end of what ${account} sells`, (cursor === null) === count <= 72 ? null : `is ${cursor}`);
  }
  for (const [account, count] of [
    ["owner", ownerListings],
    ["many", null],
    ["idle", 0],
    ["closed", 0],
  ] as const) {
    const answers = await compare.same(
      `a bounded count of ${account}`,
      200,
      at(`/accounts/${account}?listingCount=bounded`, "nobody"),
    );
    const told = answers.native.json<Seller>().active_listing_count;
    expected(bench, `a bounded count of ${account}`, answers, told, count);
  }
  const cursor = `1767225600000000~USD~10.5~${id("lst", 1)}`;
  for (const after of [
    cursor,
    cursor.replace("USD", "usd"),
    cursor.replace("USD", "ZZZ"),
    cursor.replace("10.5", "1e1"),
    cursor.replace("10.5", "123456789012.12345678"),
    cursor.replace("10.5", "1234567890123"),
    cursor.replace("1767225600000000", "9999999999999999"),
    cursor.replace("1767225600000000", "12345678901234567"),
    cursor.replace("1767225600000000", "0"),
    `${cursor}~more`,
    `${cursor}'`,
    `${cursor}\n`,
    "~~~",
    "nothing",
    "",
  ])
    await compare.same(
      `what is sold after ${JSON.stringify(after)}`,
      200,
      at(`/accounts/owner?listingsAfter=${encodeURIComponent(after)}`, "nobody"),
    );
  await compare.same("a count of another kind", 200, at("/accounts/many?listingCount=Bounded", "nobody"));
}

export async function reviews(bench: Bench) {
  const { compare, at } = bench;
  const { shown, bySellers } = reviewed;
  for (const [query, count, total] of [
    ["", 10, shown],
    ["limit=7", 7, shown],
    ["limit=100", 100, shown],
    ["limit=101", 100, shown],
    ["limit=Infinity", 100, shown],
    ["limit=0", 1, shown],
    ["limit=-3", 1, shown],
    ["limit=", 1, shown],
    ["limit=%20+7", 7, shown],
    ["limit=0x10", 16, shown],
    ["limit=1e1&limit=3", 10, shown],
    ["offset=5", 10, shown],
    ["offset=-5", 10, shown],
    ["offset=", 10, shown],
    [`offset=${shown - 2}`, 2, shown],
    [`offset=${shown}`, 0, shown],
    ["offset=9223372036854774784", 0, shown],
    ["role=seller&limit=100", shown - bySellers, shown - bySellers],
    ["role=buyer&limit=100", bySellers, bySellers],
    ["role=buyer&limit=5&offset=40", 3, bySellers],
    ["role=Seller&limit=2", 2, shown],
    ["role=&role=buyer&limit=2", 2, shown],
  ] as const) {
    const name = `reviews with ${query}`;
    const answers = await compare.same(name, 200, at(`/accounts/owner?${query}`, "nobody"));
    const told = answers.native.json<Seller>().reviews;
    expected(bench, name, answers, [told.items.length, told.total].join(), [count, total].join());
  }
  // Nothing is read of the reviews of a seller who is closed, whatever is asked for.
  await compare.same("no reviews to page", 200, at("/accounts/closed?limit=ten&offset=x", "nobody"));
  await compare.same("nobody's reviews to page", 404, at("/accounts/nothing?limit=ten", "nobody"));
}

export async function sitemap(bench: Bench) {
  const { compare, at } = bench;
  const counts = await compare.same("how many there are", 200, at("/sitemap-entity-counts", "nobody"));
  const told = counts.native.json<Record<string, number>>();
  for (const [kind, least] of [
    ["items", namedItems],
    ["categories", 3],
    ["sellers", 4],
    ["listings", manyListings + ownerListings - 1],
    ["sets", 2],
  ] as const) {
    compare.note(`how many ${kind}`, told[kind]! >= least ? null : `is ${told[kind]}`);
    for (const [page, count] of [
      ["1", Math.min(told[kind]!, 5_000)],
      ["2", Math.max(told[kind]! - 5_000, 0)],
      ["3", 0],
    ] as const) {
      const name = `page ${page} of ${kind}`;
      const answers = await compare.same(name, 200, at(`/sitemap-entities/${kind}/${page}`, "nobody"));
      expected(bench, name, answers, answers.native.json<{ items: Lines }>().items.length, count);
    }
  }
  for (const [path, status] of [
    ["sets/01", 200],
    ["sets/1.0", 200],
    ["sets/0x1", 200],
    ["sets/%201%20", 200],
    ["sets/1e3", 200],
    ["sets/0", 400],
    ["sets/-1", 400],
    ["sets/1.5", 400],
    ["sets/one", 400],
    ["sets/%20", 400],
    ["sets/Infinity", 400],
    ["sets/NaN", 400],
    ["Sets/1", 400],
    ["accounts/1", 400],
    ["toString/1", 400],
  ] as const)
    await compare.same(`the sitemap's ${path}`, status, at(`/sitemap-entities/${path}`, "nobody"));
}

export async function categories(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, count] of [
    ["", 5],
    ["?status=active", 5],
    ["?status=archived", 1],
    ["?status=", 5],
    ["?status=Active", 0],
    ["?parentCategoryId=cat_1", 2],
    ["?parentCategoryId=cat_1&status=archived", 0],
    ["?parentCategoryId=&status=archived&status=active", 1],
    ["?parentCategoryId=cat_99", 0],
    ["?status=%27", 0],
  ] as const) {
    const name = `categories${query}`;
    const answers = await compare.same(name, 200, at(`/categories${query}`, "nobody"));
    expected(bench, name, answers, answers.native.json<{ items: Lines }>().items.length, count);
  }
  for (const [reference, found] of [
    ["pokemon", "cat_1"],
    // A name comes before an id.
    ["cat_1", "cat_7"],
    ["cat_3", "cat_3"],
    ["cat_5", "cat_5"],
    ["archived", "cat_6"],
    ["old-pokemon", "cat_1"],
    ["older-pokemon", "cat_1"],
    ["empty", null],
    ["not-a-category", null],
    ["nothing", null],
  ] as const) {
    const name = `the category ${reference}`;
    const answers = await compare.same(name, found ? 200 : 404, at(`/categories/${reference}`, "nobody"));
    if (found) expected(bench, name, answers, answers.native.json<{ category_id: string }>().category_id, found);
  }
}

type Page = Readonly<{
  catalog_item_id: string;
  market_listings: Lines;
  offer_demand_matches: Lines;
  contents: Lines;
  included_in: Lines;
}>;

export async function items(bench: Bench) {
  const { compare, at } = bench;
  for (const [reference, found] of [
    ["charizard", known.rich],
    [id("cit", known.rich), known.rich],
    ["old-charizard", known.rich],
    ["older-charizard", known.rich],
    ["plain-item", known.plain],
    [id("cit", known.unnamed), known.unnamed],
    ["odd-item", known.odd],
    ["booster-box", known.boxed],
    ["retired-item", known.retired],
    ["lost-charizard", null],
    ["not-an-item", null],
    ["Charizard", null],
    ["%F0%9F%90%89", null],
    ["nothing", null],
  ] as const) {
    const name = `the item ${reference}`;
    const answers = await compare.same(name, found ? 200 : 404, at(`/items/${reference}`, "nobody"));
    if (found) expected(bench, name, answers, answers.native.json<Page>().catalog_item_id, id("cit", found));
  }
  const rich = await compare.same("a wanted item", 200, at("/items/charizard", "nobody"));
  const { market_listings, offer_demand_matches, contents, included_in } = rich.native.json<Page>();
  const told = [market_listings, offer_demand_matches, contents, included_in].map(({ length }) => length).join();
  expected(bench, "a wanted item", rich, told, "25,25,1,1");
  const box = await compare.same("a box", 200, at("/items/booster-box", "nobody"));
  expected(bench, "a box", box, box.native.json<Page>().contents.length, 5);
}

type Overlay = Readonly<{
  accountOfferMatches: Lines;
  sellerInventoryItems: Lines;
  hasListingStockLocation: boolean;
  selectedSellerListing: Readonly<{ listing_id: string }> | null;
}>;

export async function overlays(bench: Bench) {
  const { compare, at } = bench;
  for (const [caller, reference, matches, stock, place] of [
    ["owner", "charizard", 33, 3, true],
    ["manager", "old-charizard", 33, 3, true],
    ["owner", "plain-item", 0, 1, true],
    ["owner", "booster-box", 0, 0, true],
    // A seller's own offers are among them.
    ["stranger", "charizard", 7, 0, false],
    ["stranger", "plain-item", 0, 0, false],
    ["recovery", "charizard", 0, 0, false],
    // Their own stock is only for those who may sell.
    ["member by Google", "charizard", 33, 0, false],
    ["member with a linked login", "charizard", 33, 0, false],
    ["member Auth's copy does not have", "charizard", 33, 0, false],
    ["member without an email", "charizard", 33, 3, true],
    ["agent that sells", "charizard", 0, 3, true],
  ] as const) {
    const name = `${reference} beside ${caller}`;
    const answers = await compare.same(name, 200, at(overlay(reference), caller));
    const told = answers.native.json<Overlay>();
    const counts = [told.accountOfferMatches.length, told.sellerInventoryItems.length, told.hasListingStockLocation];
    expected(bench, name, answers, counts.join(), [matches, stock, place].join());
  }
  for (const [name, selected, found] of [
    ["one on sale", id("lst", 1), true],
    ["a draft", id("lst", listed.draft), true],
    ["a paused one", id("lst", listed.paused), true],
    ["one without a price", id("lst", listed.unpriced), true],
    ["one that is graded", id("lst", listed.graded), true],
    ["one of odd options", id("lst", listed.limited), true],
    ["a sold one", id("lst", listed.sold), false],
    ["another seller's", id("lst", listed.ofStranger), false],
    ["one by its name", "listing-1", false],
    ["none", "", false],
    ["nobody's", id("lst", 9_999), false],
  ] as const) {
    const answers = await compare.same(`selected: ${name}`, 200, at(overlay("charizard", selected), "owner"));
    const told = answers.native.json<Overlay>().selectedSellerListing;
    expected(bench, `selected: ${name}`, answers, told !== null, found);
  }
  const elsewhere = overlay("plain-item", id("lst", 1));
  await compare.same("selected: one of another item", 200, at(elsewhere, "owner"));
  await compare.same("selected twice", 200, at(`${overlay("charizard", "x")}&selectedListingId=y`, "owner"));
}

export async function lists(bench: Bench) {
  const { compare, at } = bench;
  for (const [path, caller, count] of [
    [recent, "owner", 8],
    [recent, "viewer", 8],
    [recent, "stranger", 1],
    [recent, "recovery", 0],
    [`${recent}?limit=20`, "owner", 8],
    [alerts, "owner", 6],
    [alerts, "stranger", 1],
    [alerts, "recovery", 0],
    [`${alerts}?status=deleted`, "owner", 6],
  ] as const) {
    const name = `${path} of ${caller}`;
    const answers = await compare.same(name, 200, at(path, caller));
    const { items: told, total } = answers.native.json<{ items: Lines; total: number }>();
    expected(bench, name, answers, [told.length, total].join(), [count, count].join());
  }
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "nothing", [
    ["GET", "/listings/listing-1", 200],
    ["GET", "/listings/nothing", 404],
    ["GET", "/accounts/stranger", 200],
    ["GET", "/sitemap-entity-counts", 200],
    ["GET", "/sitemap-entities/sets/1", 200],
    ["GET", "/categories", 200],
    ["GET", "/categories/pokemon", 200],
    ["GET", "/items/booster-box", 200],
    ["GET", suggest("q=pika"), 200],
    ["GET", preview("search=pikachu"), 200],
    ["GET", printings(pikachu), 200],
    ["GET", printings(), 400],
    ["GET", "/items/cards/sets?catalogItemIds=nothing", 200],
    ["GET", "/items/cards/sets", 400],
    ["GET", alike(pikachu), 200],
    ["GET", alike("nothing"), 404],
    ["GET", "/sets", 200],
    ["GET", "/sets/scarlet-violet", 200],
  ]);
  await everyCaller(bench, "accounts.view", [
    ["GET", recent, 200],
    ["GET", alerts, 200],
  ]);
  await everyCaller(bench, "google-shopping.manage", [
    // One row, which says nothing of a time that has passed.
    ["GET", diagnostics("limit=1"), 200],
    ["GET", syncJob("completed"), 200],
    ["GET", syncJob("nothing"), 404],
    ["GET", feedRows("refreshWindowDays=1e9"), 400],
    ["GET", maintenance("refreshWindowDays=1e9"), 400],
  ]);
  // The most a seller may see needs two permissions, and either second one is enough.
  const { compare, fixture, at } = bench;
  for (const [name, { may }] of Object.entries(fixture.callers)) {
    const caller = name as CallerName;
    const seller = may?.includes("listings.view") && (may.includes("offers.view") || may.includes("listings.manage"));
    const [there, missing] = may === null ? [401, 401] : [seller ? 200 : 403, 404];
    for (const method of ["GET", "HEAD"]) {
      const name = `${method} seller details by ${caller}`;
      await compare.same(name, there, at(overlay("charizard", id("lst", 1)), caller, { method }));
      await compare.same(`${name} of nothing`, missing, at(overlay("nothing"), caller, { method }));
    }
  }
}

/** A page that is no whole number, or past every row there can be. The two servers use different statuses for it. */
export async function refused({ compare, at }: Bench) {
  for (const [path, code] of [
    ["/accounts/owner?limit=ten", "invalid_query"],
    ["/accounts/owner?limit=2.5", "invalid_query"],
    ["/accounts/owner?offset=0.5", "invalid_query"],
    ["/accounts/owner?offset=x", "invalid_query"],
    ["/accounts/owner?offset=1e19", "invalid_query"],
    ["/accounts/owner?offset=Infinity", "invalid_query"],
    ["/sitemap-entities/sets/1e300", "invalid_request"],
    ["/sitemap-entities/items/1844674407370957", "invalid_request"],
  ] as const) {
    await compare.alone(path, "typescript", at(path, "nobody"), "front", 500);
    const answer = await compare.alone(path, "native", at(path, "nobody"), "front", 400);
    const told = answer.json<Readonly<{ error: Readonly<{ code: string }> }>>().error.code;
    compare.note(path, told === code ? null : `is ${told}`);
  }
}
