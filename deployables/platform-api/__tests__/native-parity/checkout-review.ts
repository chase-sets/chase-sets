import type { Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import { anonymous } from "./checkout-fixtures";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { everywhere, inForce } from "./marketplace-offer-changes";
import { offered } from "./marketplace-offer-writes";
import { onSale, withdrawn } from "./marketplace-listing-changes";
import * as stock from "./marketplace-listing-stock";
import { policyKey } from "./marketplace-fixtures";
import { held, schedule } from "./marketplace-previews";
import { card, cards, photo, product, raw, type Row } from "./marketplace-words";
import { expected } from "./payments-reads";
import { ago, day, hour } from "./times";

const review = "/account/sell-list/composite-review";
const guestReview = "/guest/sell-list/composite-review";
const desk = "/account/desk/offers";
const seller = "stranger";
const buyer = "owner";
const checkout = "checkout";
const readinessPages = "checkout_sell_payout_readiness_pages";

type Line = Readonly<{ detailCode: string; message: string | null; setupHref: string; labelCode: string }>;
type Offered = Readonly<{
  lineId: string;
  status: string;
  message: string | null;
  comparison: Readonly<{ status: string; changedFields: readonly string[] }> | null;
  currentListingId?: string | null;
}>;
type Wanted = Readonly<{
  lineId: string;
  status: string;
  offers: readonly Readonly<{ offer: { offer_id: string } }>[];
}>;
type Told = Readonly<{
  offerReviews: readonly Offered[];
  productOfferReviews: readonly Wanted[];
  inventoryItems: readonly Readonly<{ item_id: string }>[];
  screen: Readonly<{ lines: Readonly<Record<string, Line>>; canContinue: boolean; recoveryCode: string }>;
}>;

export const inCheckout = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, checkout).query(sql, [...values]);
};
export const keep = async ({ databases }: Bench, table: string, row: Row) => {
  for (const side of sides) await insert(databases.on(side, checkout), table, row);
};

/** Nothing is left of the lists, offers and listings of an earlier phase. */
export async function begin(bench: Bench, terms: readonly Row[] = [schedule(1)]) {
  await held(bench, terms);
  await inForce(bench, policyKey, null);
  // Nobody is away.
  await everywhere(bench, "DELETE FROM marketplace_seller_listing_availability_pages");
  for (const account_id of [accounts[buyer], accounts[seller], accounts.recovery])
    for (const side of sides)
      await insert(bench.databases.on(side, "marketplace"), "marketplace_seller_listing_availability_pages", {
        account_id,
        status: "available",
        updated_at: ago(hour),
      });
  for (const table of [
    "checkout_sell_list_line_pages",
    "checkout_sell_offer_pages",
    "checkout_marketplace_seller_options",
    "checkout_seller_accounts",
    "checkout_supply_items",
    "checkout_supply_locations",
    "checkout_supply_holds",
    readinessPages,
  ])
    await inCheckout(bench, `DELETE FROM ${table}`);
  for (const [n, who] of [accounts[buyer], accounts[seller], accounts.recovery].entries())
    await keep(bench, "checkout_seller_accounts", {
      account_id: who,
      display_name: `Buyer ${n}`,
      slug: `b${n}`,
      average_rating: n === 0 ? null : "4.50",
      review_count: n * 10,
      rating_count: n * 10,
    });
  await keep(bench, readinessPages, { account_id: accounts[seller], status: "ready", updated_at: ago(day) });
  lines = 0;
}

/** `ResolvedListingEvidenceRequirements` of one photo from the front. */
export const front = {
  slotId: "front",
  viewKind: "front",
  minimumWidthPixels: null,
  minimumHeightPixels: null,
  maximumAgeHours: null,
};
export const asks = {
  minimumPhotoCount: 0,
  requiredSlots: [],
  sellerTrustRequirements: [],
  buyerAcknowledgment: "none",
};
/** What a listing was published with. */
export const evidence = (requirements: unknown = asks): Row => ({
  policyHash: "h".repeat(64),
  policyVersion: 3,
  requirements,
});
const onOffer = (one: string, change: Row = {}): Row => ({
  listing_id: one,
  seller_account_id: accounts[seller],
  product_id: product(cards.whole),
  catalog_catalog_item_id: card(cards.whole),
  price_amount: "25.00",
  price_currency_code: "USD",
  listing_stream_version: 2,
  listing_quantity_cap: 5,
  status: "active",
  evidence_requirements: evidence(),
  updated_at: ago(hour),
  ...change,
});
/** A listing at both, or what Checkout has heard of it alone. */
export async function listing(bench: Bench, change: Row = {}, isForSale = true) {
  const one = await stock.stocked(bench, 9, isForSale ? [onSale] : [onSale, withdrawn]);
  await keep(bench, "checkout_marketplace_seller_options", onOffer(one, change));
  return one;
}

const asOffered = (one: string, change: Row = {}): Row => ({
  offer_id: one,
  buyer_account_id: accounts[buyer],
  catalog_catalog_item_id: card(cards.whole),
  product_id: product(cards.whole),
  item_title: "Card",
  item_subtitle: null,
  selected_options: raw,
  product_summary: null,
  price_amount: "10.00",
  price_currency_code: "USD",
  quantity_requested: 1,
  created_at: ago(2 * day),
  updated_at: ago(day),
  last_stream_version: 1,
  ...change,
});
/** An offer in Marketplace and what Checkout has heard of it, which may be something else. */
export async function offer(bench: Bench, inMarketplace: Row = {}, heard: Row = {}) {
  const one = await offered(bench, [], {
    buyerAccountId: accounts[buyer],
    catalogItemId: card(cards.whole),
    productId: product(cards.whole),
    selectedOptions: raw,
    ...inMarketplace,
  });
  await keep(bench, "checkout_sell_offer_pages", asOffered(one, heard));
  return one;
}

let lines = 0;
async function line(bench: Bench, change: Row = {}, owner: string = accounts[seller]) {
  const line_id = id("sll", (lines += 1));
  await keep(bench, "checkout_sell_list_line_pages", {
    seller_account_id: owner,
    line_id,
    line_type: "product",
    catalog_catalog_item_id: card(cards.whole),
    product_id: product(cards.whole),
    item_title: "Card",
    selected_options: raw,
    quantity: 1,
    created_at: ago(day),
    updated_at: ago(hour + lines * 1_000),
    ...change,
  });
  return line_id;
}
const selected = (bench: Bench, one: string, listing_id: string | null, change: Row = {}, owner?: string) =>
  line(
    bench,
    {
      line_type: "selected-offer",
      offer_id: one,
      listing_id,
      buyer_account_id: accounts[buyer],
      offer_price_amount: "10.00",
      offer_price_currency_code: "USD",
      offer_stream_version: 1,
      ...change,
    },
    owner,
  );

const ask = ({ at }: Bench, query = "", caller: CallerName = seller): Ask => at(`${review}${query}`, caller);
const told = async (bench: Bench, name: string, query = "", caller: CallerName = seller) => {
  const { native } = await bench.compare.same(name, 200, ask(bench, query, caller));
  return { native, read: () => native.json<Told>() };
};

export async function reviewCallers(bench: Bench) {
  await begin(bench);
  const { compare, fixture, at } = bench;
  for (const [name, caller] of Object.entries(fixture.callers) as [
    CallerName,
    Bench["fixture"]["callers"][CallerName],
  ][])
    for (const method of ["GET", "HEAD"] as const) {
      const status = refusal(caller, "a caller") ?? (name === "checkout guest" ? 403 : 200);
      await compare.same(`${method} a review by ${name}`, status, at(review, name, { method }));
      await compare.same(`${method} a guest's review by ${name}`, 200, at(guestReview, name, { method }));
    }
}

/** Each line of its own, by what is special about the offer, the listing or the line. */
export async function reviewOffers(bench: Bench) {
  await begin(bench);
  const there = await listing(bench);
  const unproven = { minimumPhotoCount: 2, requiredSlots: [front] };
  const bare = await listing(bench, {
    price_amount: "11.00",
    evidence_requirements: evidence({ ...asks, ...unproven }),
    evidence: JSON.stringify([photo(1, 1)]),
  });
  const gone = await listing(bench, { status: "withdrawn" }, false);
  const rows: [string, string, string | null, string, string | null][] = [];
  const add = async (name: string, lineId: Promise<string>, detail: string, message: string | null = null) => {
    rows.push([name, await lineId, null, detail, message]);
  };
  const ready = "selected-offer-ready";
  const stale = "offer-terms-need-refresh";
  const good = await offer(bench);
  await add("one that is as it was", selected(bench, good, there), "evidence-incomplete");
  await add("one without a listing", selected(bench, await offer(bench), null), "evidence-incomplete");
  await add(
    "one whose offer changed",
    selected(bench, await offer(bench, {}, { last_stream_version: 2 }), there),
    stale,
    "This offer changed after you added it.",
  );
  await add(
    "one of another price",
    selected(bench, await offer(bench, { priceAmount: "12.00" }), there),
    stale,
    "Offer price changed. Refresh the Sell List review.",
  );
  await add(
    "one that is accepted",
    selected(bench, await offer(bench, {}, { status: "accepted" }), there),
    stale,
    "Offer has already been accepted.",
  );
  await add(
    "one that is withdrawn",
    selected(bench, await offer(bench, {}, { status: "withdrawn" }), there),
    stale,
    "Offer is no longer submitted (withdrawn).",
  );
  await add("one of no offer", selected(bench, id("off", 999), there), stale, "Offer is unavailable.");
  await add(
    "one whose listing is gone",
    selected(bench, await offer(bench), gone),
    stale,
    "The listing you added this offer with can't be used right now. You have another one on sale for this item.",
  );
  await add(
    "one that no listing has enough for",
    selected(bench, await offer(bench, {}, { quantity_requested: 40 }), gone),
    stale,
    "None of your listings on sale has enough available for this offer. Add stock to one, then accept the offer.",
  );
  await add(
    "one that Marketplace does not have",
    selected(bench, await unknown(bench), there),
    stale,
    "You have another one",
  );
  await add(
    "one that costs more than it brings",
    selected(bench, await offerAt(bench, "0.01"), there, cheap),
    stale,
    "",
  );
  await add("the same without a listing", selected(bench, await offerAt(bench, "0.01"), null, cheap), stale, "");
  await add("one with an odd listing", selected(bench, await offer(bench), "listing"), stale, "");
  await add("one in another currency", selected(bench, await offerIn(bench, "EUR"), there, euro), stale, "");
  await add("one of another product", selected(bench, await offer(bench), there, { product_id: "prd_1" }), stale, "");
  await add("one of no product", selected(bench, await offer(bench), there, { product_id: "" }), "evidence-incomplete");
  await bench.sync("marketplace");
  const first = await told(bench, "a list of offers");
  for (const [name, lineId, , detail, message] of rows) {
    const shown = () => {
      const { detailCode, message: said } = first.read().screen.lines[lineId]!;
      return [detailCode, message && !said?.includes(message) ? said : message];
    };
    expected(bench, name, first.native, shown, [detail, message]);
  }

  // The cheapest listing is gone, and the next asks for nothing.
  await inCheckout(bench, "UPDATE checkout_marketplace_seller_options SET status = 'paused' WHERE listing_id = $1", [
    bare,
  ]);
  const second = await told(bench, "the same with photos enough");
  const detail = () => second.read().screen.lines[rows[0]![1]]!.detailCode;
  expected(bench, "an offer that can be accepted", second.native, detail, ready);
  for (const [name, stored] of [
    ["no requirements", "null"],
    ["requirements that say nothing", "{}"],
    ["requirements that are a text", '"none"'],
  ] as const) {
    await inCheckout(bench, "UPDATE checkout_marketplace_seller_options SET evidence_requirements = $1::jsonb", [
      stored,
    ]);
    const { native, read } = await told(bench, `a listing with ${name}`);
    const seen = () => read().screen.lines[rows[0]![1]]!.detailCode;
    expected(bench, `a listing with ${name}`, native, seen, "evidence-unavailable");
  }
}
const cheap = { offer_price_amount: "0.01" } as const;
const euro = { offer_price_currency_code: "EUR" } as const;
const offerAt = (bench: Bench, amount: string) => offer(bench, { priceAmount: amount }, { price_amount: amount });
const offerIn = (bench: Bench, code: string) =>
  offer(bench, { priceCurrencyCode: code }, { price_currency_code: code });
let unknowns = 900;
/** An offer that only Checkout has. */
async function unknown(bench: Bench, change: Row = {}) {
  const one = id("off", (unknowns += 1));
  await keep(bench, "checkout_sell_offer_pages", asOffered(one, change));
  return one;
}

/** What the seller would be paid beside what anybody would. */
export async function reviewCompared(bench: Bench) {
  const compared = "?includeStandardComparison=true";
  await begin(bench);
  const there = await listing(bench);
  await selected(bench, await offer(bench), there);
  await selected(bench, await offer(bench), null);
  await selected(bench, await offer(bench), there, { offer_stream_version: 7 });
  await selected(bench, await offerAt(bench, "7.50"), there, { offer_price_amount: "7.50" });
  await selected(bench, await offer(bench), there, { offer_price_amount: null });
  await bench.sync("marketplace");
  const statuses = async (name: string, right: readonly (string | undefined)[]) => {
    const { native, read } = await told(bench, name, compared);
    expected(bench, name, native, () => read().offerReviews.map((one) => one.comparison?.status), right);
  };
  const final = "final-unavailable";
  await statuses("terms like everybody's", ["changed", "changed", final, "changed", final]);
  for (const other of ["=TRUE", "=1", "", "=true&includeStandardComparison=false"])
    await told(bench, `asked for with ${other}`, `?includeStandardComparison${other}`);
  for (const path of [desk, "/account/sell-list", "https://elsewhere.example.test", ""])
    await told(bench, `a review for ${path}`, `?sellListPath=${encodeURIComponent(path)}`);
  // Who sells for a person's account pays what anybody does.
  for (const side of sides)
    await bench.databases
      .on(side, "commercial-terms")
      .query("UPDATE commercial_terms_account_pages SET account_type = 'personal'");
  await statuses("terms of a person", ["same", "same", final, "same", final]);
  await held(bench, []);
  await statuses("without standard terms", [final, final, final, final, final]);
}

/** Products that offers take, and what is left of them. */
export async function reviewProducts(bench: Bench) {
  await begin(bench);
  const there = await listing(bench, { price_amount: "20.00" });
  await listing(bench, { price_amount: "30.00" });
  const at = (n: number) => ago(n * hour);
  const best = await offer(bench, { priceAmount: "12.00" }, { price_amount: "12.00", created_at: at(9) });
  const later = await offer(bench, { priceAmount: "12.00" }, { price_amount: "12.00", created_at: at(5) });
  const more = await offer(bench, { quantityRequested: 2 }, { quantity_requested: 2 });
  const known = await offer(
    bench,
    { buyerAccountId: accounts.recovery },
    { buyer_account_id: accounts.recovery, created_at: at(80) },
  );
  await offer(bench, { quantityRequested: 5 }, { quantity_requested: 5 });
  // Terms that nobody has do not stand in the way of the others.
  await unknown(bench, { price_amount: "19.00" });
  await offerIn(bench, "EUR");
  const taken = await offer(bench, { priceAmount: "18.00" }, { price_amount: "18.00" });
  await bench.sync("marketplace");

  for (const [n, change] of (
    [{}, { graded_card: { gradingCompany: "PSA", grade: "10" } }, { storage_location_id: id("loc", 2) }] as Row[]
  ).entries())
    await keep(bench, "checkout_supply_items", {
      item_id: id("inv", 800 + n),
      account_id: accounts[seller],
      catalog_catalog_item_id: card(cards.whole),
      product_id: product(cards.whole),
      selected_options: n === 0 ? raw : "{}",
      storage_location_id: id("loc", 1),
      total_quantity: 3 + n,
      updated_at: at(n + 1),
      ...change,
    });
  await keep(bench, "checkout_supply_holds", {
    hold_id: id("hld", 1),
    item_id: id("inv", 800),
    quantity: 1,
    status: "active",
  });
  await keep(bench, "checkout_supply_holds", {
    hold_id: id("hld", 2),
    item_id: id("inv", 801),
    quantity: 4,
    status: "active",
  });
  await keep(bench, "checkout_supply_holds", {
    hold_id: id("hld", 3),
    item_id: id("inv", 800),
    quantity: 2,
    status: "released",
  });
  for (const [n, change] of (
    [
      { ship_from_address: { name: "A Seller", line1: 7, city: null, country: "CA", phone: "", more: 1 } },
      { ship_from_address: "null" },
    ] as Row[]
  ).entries())
    await keep(bench, "checkout_supply_locations", {
      storage_location_id: id("loc", n + 1),
      account_id: accounts[seller],
      name: `Shelf ${n}`,
      ship_from_code: "AUS",
      ...change,
    });

  const listsRest = { fallback_mode: "create-listing", minimum_listing_price_amount: "4.50" };
  const lots = await line(bench, { quantity: 6, ...listsRest });
  const one = await line(bench);
  const none = await line(bench, { product_id: product(cards.plain), catalog_catalog_item_id: card(cards.plain) });
  await line(bench, { product_id: ` ${product(cards.whole)} `, quantity: 2 });
  await line(bench, { quantity: 2, fallback_mode: "create-listing", minimum_listing_price_amount: "0.00" });
  await selected(bench, taken, there, { offer_price_amount: "18.00" });
  const { native, read } = await told(bench, "a list of products");
  const offersOf = (lineId: string) => () =>
    read()
      .productOfferReviews.find((found) => found.lineId === lineId)!
      .offers.map(({ offer: { offer_id } }) => offer_id);
  expected(bench, "offers for many", native, offersOf(lots), [later, best, known, more]);
  expected(bench, "offers for one", native, offersOf(one), [best]);
  expected(bench, "offers for none", native, offersOf(none), []);
  expected(bench, "what is in stock", native, () => read().inventoryItems.map(({ item_id }) => item_id), [
    id("inv", 800),
    id("inv", 802),
  ]);

  // Without offers what is in stock is listed.
  await inCheckout(bench, "UPDATE checkout_sell_offer_pages SET status = 'withdrawn'");
  const listed = await told(bench, "products without offers");
  const detail = (lineId: string) => () => listed.read().screen.lines[lineId]!.detailCode;
  expected(bench, "what is listed at its price", listed.native, detail(lots), "fallback-listing-ready");
  expected(bench, "what is listed later", listed.native, detail(one), "fallback-listing-form-ready");
  expected(bench, "what is not there", listed.native, detail(none), "choose-sale-action");
}

/** Anybody may see what the standard terms make of the offers in a list. */
export async function reviewGuests(bench: Bench) {
  await begin(bench);
  const { compare, at } = bench;
  const named = (owner: string) => ({ headers: { "x-checkout-anonymous-sell-list-id": owner } });
  const there = await listing(bench);
  for (const [where, change] of [
    [there, {}],
    [null, { offer_price_amount: "10.50" }],
    [there, { offer_price_amount: null }],
    [there, { offer_price_currency_code: null }],
  ] as const)
    await selected(bench, await offer(bench), where, change, anonymous.one);
  await line(bench, { quantity: 3 }, anonymous.one);
  const statuses = async (name: string, owner: string, right: readonly string[], caller: CallerName = "nobody") => {
    const { native } = await compare.same(name, 200, at(guestReview, caller, named(owner)));
    expected(bench, name, native, () => native.json<Told>().offerReviews.map(({ status }) => status), right);
  };
  await statuses("a guest's list", anonymous.one, ["ready", "ready"]);
  await statuses("a guest's list beside spaces", ` ${anonymous.one} `, ["ready", "ready"], seller);
  await statuses("a guest's list that is empty", anonymous.other, []);
  await statuses("an account's list", accounts[seller], []);
  await compare.same("a list nobody names", 200, at(guestReview, "nobody"));
  await held(bench, []);
  await statuses("without standard terms", anonymous.one, ["unavailable", "unavailable"]);
}

export async function reviewPayouts(bench: Bench) {
  await begin(bench);
  const there = await listing(bench);
  await selected(bench, await offer(bench), there);
  await bench.sync("marketplace");
  const set = (status: string, missing: string) =>
    inCheckout(bench, `UPDATE ${readinessPages} SET status = $1, missing_requirements = $2::jsonb`, [status, missing]);
  const recovery = async (name: string, right: string) => {
    for (const path of ["", `?sellListPath=${encodeURIComponent(desk)}`]) {
      const { native, read } = await told(bench, `${name}${path}`, path);
      expected(bench, `${name}${path}`, native, () => read().screen.recoveryCode, right);
    }
  };
  await recovery("a seller who can be paid", "keep-selling");
  await set("restricted", '["provider-onboarding", 1]');
  await recovery("a seller who cannot", "set-up-payouts");
  await set("closed", "{}");
  await recovery("a seller in an odd state", "set-up-payouts");
  await inCheckout(bench, `DELETE FROM ${readinessPages}`);
  await recovery("a seller nobody told of", "set-up-payouts");
  await told(bench, "a seller without a list", "", "platform admin");
}

/** Stored data nobody writes. */
export async function reviewUnread(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const there = await listing(bench);
  const one = await offer(bench);
  const lineId = await selected(bench, one, there);
  await bench.sync("marketplace");
  await inCheckout(bench, "UPDATE checkout_sell_list_line_pages SET offer_price_amount = '10.005' WHERE line_id = $1", [
    lineId,
  ]);
  await told(bench, "a price in tenths of a cent");
  await inCheckout(bench, "UPDATE checkout_sell_offer_pages SET last_stream_version = 0");
  await compare.alone("an offer without a version", "typescript", ask(bench), "front", 400);
  await compare.alone("an offer without a version", "native", ask(bench), "front", 500);
}
