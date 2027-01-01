import { createHash } from "node:crypto";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import {
  another,
  attempt,
  chosen,
  count,
  expected,
  items,
  lineOf,
  mint,
  odd,
  post,
  raw,
  refusedProducts,
  stock,
  times,
  type Told,
} from "./checkout-cart-changes";
import { append, inOrder, listingId, toAdd, type Fact } from "./checkout-cart-fixtures";
import { offerId } from "./checkout-fixtures";
import { confirmedList, guestCart, guestList, list, match } from "./checkout-reads";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { committing, inserted } from "./identity-attempts";
import { unread } from "./payments-reads";
import { strike } from "./collections-failures";
import { ago, day } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Cases = readonly (readonly [name: string, change: Row])[];

export const lineId = (n: number) => id("sll", n);
let addresses = 0;
/** A change of a guest's list, each time from an address of its own. */
export const guests = (
  bench: Bench,
  owner: string,
  path: string,
  body: unknown,
  caller: CallerName = "nobody",
  address = `parity-list-${(addresses += 1)}`,
): Ask =>
  post(bench, `${guestList}${path}`, body, caller, {
    "x-checkout-anonymous-sell-list-id": owner,
    "x-forwarded-for": address,
  });
export const ofList = (owner: string) => `stream_id = 'checkout.sell-list-${owner}'`;
const line = (change: Row = {}) => ({ ...toAdd, attemptId: another(), ...change });
export const seen = (owner: string) => ({ headers: { "x-checkout-anonymous-sell-list-id": owner } });

/** Every kind of caller on every change. */
export async function writers(bench: Bench) {
  await stock(bench);
  const { compare } = bench;
  const gone = lineId(999);
  const one = { ...toAdd, attemptId: attempt("callers") };
  // A guest changes no list of an account.
  const { "checkout guest": guest, ...callers } = bench.fixture.callers;
  const some = { ...bench, fixture: { ...bench.fixture, callers: callers as Bench["fixture"]["callers"] } };
  await everyCaller(some, "a caller", [
    ["POST", list, 400],
    // Each account's callers send the same, so all but the first are told what became of it.
    ["POST", list, 201, { body: one }],
    ["POST", `${list}/commands`, 400],
    ["POST", `${list}/${gone}/remove`, 400],
    ["POST", `${list}/${gone}/remove`, 200, { body: { attemptId: attempt("callers") } }],
    ["POST", `${list}/line/remove`, 400],
    ["POST", guestList, 400, { needs: "nothing" }],
    ["POST", `${guestList}/commands`, 401, { needs: "nothing" }],
    ["POST", `${guestList}/${gone}/remove`, 400, { needs: "nothing" }],
  ]);
  expected(bench, "a guest", guest.may?.join(), "guest-checkout.manage");
  for (const path of ["", "/commands", `/${gone}/remove`])
    await compare.same(`${path} of an account, by a guest`, 403, post(bench, `${list}${path}`, one, "checkout guest"));
  for (const caller of ["nobody", "owner", "stranger", "checkout guest", "expired session", "agent"] as const)
    await compare.same(`a guest's list, by ${caller}`, 201, guests(bench, "anon_by-callers", "", one, caller));
  for (const owner of ["", "acc_1", accounts.owner, "ANON_1", "line_1", "anon_", "anon_ 1"])
    await compare.same(`the list of ${owner}`, 400, guests(bench, owner, "", one));
  await compare.same("a list in spaces", 201, guests(bench, "\t anon_by-callers ", "", one));
}

/** Whose list nothing is ever added to. */
const refusing = "anon_refused-list";
const refusedAdds: Cases = [
  ...refusedProducts,
  ["an Offer without its id", { lineType: "selected-offer", listingId: listingId(301) }],
  ["an Offer without a Listing", { lineType: "selected-offer", offerId: offerId(301) }],
  ["an Offer of spaces", { lineType: "selected-offer", offerId: " ", listingId: listingId(301) }],
  ["an Offer to somebody without a Listing", { ...toOffer(), quantity: undefined }],
];
/** What fails, because it cannot become a text or a number. */
const failingAdds: Cases = [
  ["an attempt that is no text", { attemptId: odd }],
  ["an item that is no text", { catalogItemId: odd }],
  ["a product that is no text", { productId: odd }],
  ["an option that is no text", { selectedOptions: [{ dimensionId: "dim_form", optionId: odd }] }],
  ["a quantity that is no number", { quantity: odd }],
  ["an Offer that is no text", { offerId: odd }],
  ["a buyer that is no text", { buyerAccountId: odd }],
  ["a title that is no text", { itemTitle: odd }],
  ["a version that is no number", { offerStreamVersion: odd }],
  ["a least price that is no text", { minimumListingPriceAmount: odd }],
];
/** What can be added, each to a list of its own, and how many lines two of it are. */
export const goodAdds: readonly (readonly [name: string, change: Row, lines: number])[] = [
  ["a card", {}, 1],
  ["a card with its options", mint, 1],
  ["a card without the one that may be missing", raw, 1],
  ["a grade", chosen({ dim_grade: "nine", dim_form: "graded" }), 1],
  ["words nobody asked for", { itemTitle: "Not the Catalog's", productSummary: "x", lineId: lineId(1) }, 1],
  ["a kind nobody knows", { lineType: "bundle", fallbackMode: "other" }, 1],
  ["a line that is listed if nobody takes it", { fallbackMode: "create-listing", minimumListingPriceAmount: "4" }, 1],
  ["a least price that is a number", { minimumListingPriceAmount: 4.5 }, 1],
  // It is kept without its spaces, and looked for with them.
  ["a least price in spaces", { minimumListingPriceAmount: " 4 " }, 2],
  ["a least price of nothing", { minimumListingPriceAmount: "" }, 2],
  ["a product with the names of an Offer", { offerId: " ofr_é ", listingId: "x", buyerAccountId: "acc_1" }, 1],
  ["a product with prices", { offerPriceAmount: "1", listingPriceCurrencyCode: "x", offerStreamVersion: "x" }, 1],
  ["a quantity in a text", { quantity: " 0x10 " }, 1],
  ["a quantity that is true", { quantity: true }, 1],
];

/** Lines that are added, once by whoever asks once more. */
export async function added(bench: Bench) {
  const { compare } = bench;
  for (const [name, status, body] of [
    ["no body", 500, ""],
    ["no JSON", 500, "{"],
    ["null", 500, "null"],
    ["a list", 400, [line()]],
    ["a text", 400, '"x"'],
  ] as const)
    for (const [who, ask] of [
      ["an account", post(bench, list, body)],
      ["a guest", guests(bench, refusing, "", body)],
    ] as const)
      await compare.same(`a line of ${name}, by ${who}`, status, ask);
  for (const [name, attemptId] of [
    ["is not there", undefined],
    ["is null", null],
    ["is too short", "x".repeat(21)],
    ["is too long", "x".repeat(129)],
    ["has a letter of elsewhere", `${"x".repeat(30)}é`],
    ["is a number", 5],
  ] as const)
    await compare.same(`an attempt that ${name}`, 400, post(bench, list, line({ attemptId })));
  for (const [status, adds] of [
    [400, refusedAdds],
    [500, failingAdds],
  ] as const)
    for (const [name, change] of adds) {
      const body = line(change);
      for (const door of ["front", "back", "front"] as const)
        await compare.same(`${name} in a list, by ${door}`, status, guests(bench, refusing, "", body), { door });
    }
  await compare.same("an item nobody can read", 400, guests(bench, refusing, "", line({ catalogItemId: items.odd })));
  expected(bench, "refused lines", await count(bench, ofList(refusing)), 0);

  for (const [n, [name, change, lines]] of goodAdds.entries()) {
    const owner = `anon_good-list-${n}`;
    const body = line(change);
    // What one host stored is what the other answers from.
    const doors: readonly Door[] = n % 2 ? ["front", "back", "front"] : ["back", "front", "back"];
    for (const door of doors)
      await compare.same(`${name} in a list, by ${door}`, 201, guests(bench, owner, "", body), { door });
    const again = { ...body, attemptId: another() };
    const { native } = await compare.same(`${name} once more`, 201, guests(bench, owner, "", again));
    expected(bench, `${name}: its version`, native.json<Told>().version, 2);
    const kinds = `${ofList(owner)} AND event_type = 'checkout.sell-list.line-added'`;
    expected(bench, `${name}: its lines`, await count(bench, kinds), lines);
  }

  const own = line({ attemptId: attempt("known-list"), note: { b: [1.0, "é\u2028"], a: null } });
  const first = await compare.same("an attempt", 201, post(bench, list, own));
  const again = async (name: string, status: number, change: Row, caller?: CallerName) => {
    const { native } = await compare.same(name, status, post(bench, list, { ...own, ...change }, caller));
    if (status === 201) expected(bench, name, native.json<Told>().id, first.native.json<Told>().id);
  };
  await again("the attempt in another order", 201, { note: { a: null, b: [1, "é\u2028"] } });
  await again("the attempt by another member", 201, {}, "viewer");
  await again("the attempt with more in it", 409, { more: 1 });
  await compare.same("the attempt by a stranger", 201, post(bench, list, own, "stranger"));
  await compare.same("the attempt at a guest's", 201, guests(bench, "anon_known-list", "", own));
  // Another kind of change has ids of its own.
  const batch = { attemptId: own.attemptId, lineIds: [lineId(999)] };
  await compare.same("the attempt for many", 200, post(bench, `${list}/commands`, batch));
  const { requestHash } = first.native.json<Told>().attempt;
  const query = String(new URLSearchParams({ kind: "sell-list-line", target: "sell-list", requestHash }));
  await compare.same(
    "what became of the attempt",
    200,
    bench.at(`/account/command-attempts/${own.attemptId}?${query}`, "owner"),
  );
  await bench.sync();
  await compare.same("the list with these lines", 200, bench.at(list, "owner"));
  for (const n of goodAdds.keys()) {
    const owner = `anon_good-list-${n}`;
    await compare.same(`the guest's list ${n}`, 200, bench.at(guestList, "nobody", seen(owner)));
  }
}

/** What somebody sends who takes an Offer from its page. */
function toOffer(n = 301, change: Row = {}): Row {
  return {
    lineType: "selected-offer",
    offerId: offerId(n),
    listingId: listingId(n),
    catalogItemId: toAdd.catalogItemId,
    productId: toAdd.productId,
    ...change,
  };
}
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "checkout").query(sql, [...values]);
};
const buyer = id("acc", 71);

/** Offers that can be accepted, with the terms of the moment. */
export async function offered(bench: Bench) {
  const { compare, databases } = bench;
  for (const side of sides) {
    const db = databases.on(side, "checkout");
    for (const [n, product, currency] of [
      [301, toAdd, "USD"],
      [302, raw, "USD"],
      [303, mint, "EUR"],
    ] as const) {
      const of = { product_id: product.productId, catalog_catalog_item_id: product.catalogItemId };
      await insert(db, "checkout_sell_offer_pages", {
        ...of,
        offer_id: offerId(n),
        buyer_account_id: buyer,
        item_title: "Not the Catalog's",
        price_amount: "7.5",
        price_currency_code: currency,
        quantity_requested: 2,
        created_at: ago(day),
        updated_at: ago(day),
        last_stream_version: 3,
      });
      await insert(db, "checkout_marketplace_seller_options", {
        ...of,
        listing_id: listingId(n),
        seller_account_id: accounts.owner,
        price_amount: "10",
        price_currency_code: currency,
        listing_stream_version: 4,
        listing_quantity_cap: 4,
        status: "active",
        updated_at: ago(day),
      });
    }
  }
  const step = async (name: string, status: number, change: Row, caller?: CallerName) => {
    const body = { attemptId: another(), ...change };
    let last: Told | undefined;
    for (const door of ["front", "back"] as const)
      last = (
        await compare.same(`${name}, by ${door}`, status, post(bench, list, body, caller), { door })
      ).native.json();
    return last!;
  };
  type Terms = Readonly<Record<"price_amount" | "listing_price_amount", string>>;
  const page = await compare.same("the Offer's page", 200, bench.at(match(301), "owner"));
  const terms = page.native.json<Terms>();
  const all = {
    quantity: 2,
    offerPriceAmount: terms.price_amount,
    offerPriceCurrencyCode: "usd",
    offerStreamVersion: "3",
    listingPriceAmount: terms.listing_price_amount,
    listingPriceCurrencyCode: "Usd",
    listingStreamVersion: 4,
  };
  const before = await count(bench, ofList(accounts.owner));
  for (const [name, change] of [
    ["an Offer nobody made", { offerId: offerId(999) }],
    [
      "an Offer for another item",
      { catalogItemId: items.card, productId: raw.productId, selectedOptions: raw.selectedOptions },
    ],
    ["an Offer with another Listing", { listingId: listingId(302) }],
    ["an Offer for more than it is", { quantity: 3 }],
    ["an Offer for a quantity that is a word", { quantity: "two" }],
    ["an Offer at another price", { offerPriceAmount: "7.51" }],
    ["an Offer at the same price in other words", { offerPriceAmount: "7.500" }],
    ["an Offer in another currency", { offerPriceCurrencyCode: "EUR" }],
    ["an Offer as it was", { offerStreamVersion: 2 }],
    ["a Listing at another price", { listingPriceAmount: "9.99" }],
    ["a Listing in another currency", { listingPriceCurrencyCode: "" }],
    ["a Listing as it was", { listingStreamVersion: 3 }],
  ] as const)
    await step(name, 400, toOffer(301, { ...all, ...change }));
  await step("an Offer by who cannot sell it", 400, toOffer(301, all), "stranger");
  expected(bench, "refused Offers", await count(bench, ofList(accounts.owner)), before);

  const first = await step("an Offer with its terms", 201, toOffer(301, all));
  expected(bench, "an Offer adds one event", await count(bench, ofList(accounts.owner)), before + 1);
  const same = await step("an Offer again, named alone", 201, toOffer(301, { offerId: ` ${offerId(301)} ` }));
  expected(bench, "the same Offer", `${same.id} ${same.version}`, `${first.id} ${first.version}`);
  for (const [name, sql] of [
    ["the Offer", `UPDATE checkout_sell_offer_pages SET price_amount = 8, last_stream_version = 5 WHERE offer_id = $1`],
    [
      "the quantity",
      "UPDATE checkout_sell_offer_pages SET quantity_requested = 3, last_stream_version = 6 WHERE offer_id = $1",
    ],
  ] as const) {
    await everywhere(bench, sql, [offerId(301)]);
    await step(`${name} has changed since`, 400, toOffer(301, all));
    const now = await step(`${name} as it is now`, 201, toOffer());
    expected(bench, `${name} keeps its line`, now.id, first.id);
  }
  await everywhere(
    bench,
    "UPDATE checkout_marketplace_seller_options SET price_amount = 11, listing_stream_version = 9 WHERE listing_id = $1",
    [listingId(301)],
  );
  const last = await step("the Listing as it is now", 201, toOffer());
  expected(bench, "each new state is two events", last.version - first.version, 6);

  // A line for the product that names the Offer is counted up instead.
  const named = { ...raw, offerId: offerId(302), quantity: 1 };
  const product = await step("a product that names an Offer", 201, named);
  const counted = await step("that Offer itself", 201, toOffer(302, raw));
  expected(bench, "the line that names it", counted.id, product.id);
  await step("an Offer in euros", 201, toOffer(303, mint));
  // Whoever is away takes no Offers back, and the line stays.
  await everywhere(bench, "UPDATE checkout_seller_accounts SET status = 'suspended' WHERE account_id = $1", [buyer]);
  await step("an Offer of somebody who may not buy", 400, toOffer());
  await everywhere(bench, "UPDATE checkout_seller_accounts SET status = 'active' WHERE account_id = $1", [buyer]);
  await bench.sync();
  await compare.same("the list with Offers", 200, bench.at(list, "owner"));
}

/** Lines that are taken out, alone and together. */
export async function removed(bench: Bench) {
  const { compare, databases } = bench;
  const owner = "anon_removing";
  const lines: ((side: Side) => string)[] = [];
  for (const price of ["1", "2", "3"]) {
    const add = guests(bench, owner, "", line({ minimumListingPriceAmount: price }));
    lines.push(lineOf(await compare.same(`a line at ${price}`, 201, add)));
  }
  const [one, two, three] = lines as [(side: Side) => string, (side: Side) => string, (side: Side) => string];
  const step = async (name: string, status: number, ask: (side: Side) => Ask) => {
    for (const door of ["front", "back"] as const) await compare.same(`${name}, by ${door}`, status, ask, { door });
  };
  for (const [name, status, body] of [
    ["no body", 400, ""],
    ["no JSON", 400, "{"],
    ["null", 500, "null"],
    ["a list", 400, []],
    ["an attempt that is no text", 500, { attemptId: odd }],
  ] as const)
    await step(`taken out with ${name}`, status, (side) => guests(bench, owner, `/${one(side)}/remove`, body));
  await step("a line without its beginning", 400, () => guests(bench, owner, "/cli_1/remove", {}));
  await step("a line with a very long name", 400, () =>
    guests(bench, owner, `/sll_${"x".repeat(125)}/remove`, { attemptId: another() }),
  );
  const taken = { attemptId: another() };
  await step("a line taken out", 200, (side) => guests(bench, owner, `/${one(side)}/remove`, taken));
  await step("a line taken out with more", 409, (side) =>
    guests(bench, owner, `/${one(side)}/remove`, { ...taken, more: 1 }),
  );
  const again = { attemptId: another() };
  await step("a line taken out once more", 200, (side) => guests(bench, owner, `/${one(side)}/remove`, again));
  const elsewhere = { attemptId: another() };
  await step("a line of another's list", 200, (side) =>
    guests(bench, "anon_somebody", `/${two(side)}/remove`, elsewhere),
  );
  expected(bench, "a list nobody has", await count(bench, ofList("anon_somebody")), 0);

  for (const [name, status, body] of [
    ["no body", 500, ""],
    ["null", 500, "null"],
    ["no lines", 400, {}],
    ["none", 400, { lineIds: [] }],
    ["what is no list", 400, { lineIds: lineId(1) }],
    ["what is no line", 400, { lineIds: [lineId(1), 5] }],
    ["what is no text", 500, { lineIds: [lineId(1), odd] }],
    ["more than a request may", 400, { lineIds: Array.from({ length: 251 }, (_, n) => lineId(n)) }],
  ] as const) {
    const sent = typeof body === "string" ? body : { attemptId: another(), ...body };
    await step(`many taken out: ${name}`, status, () => guests(bench, owner, "/commands", sent));
  }
  const many = { attemptId: another() };
  const batch = (side: Side) => [` ${two(side)} `, lineId(999), three(side), two(side)];
  await step("many taken out", 200, (side) => guests(bench, owner, "/commands", { ...many, lineIds: batch(side) }));
  await step("many taken out for other lines", 409, () =>
    guests(bench, owner, "/commands", { ...many, lineIds: [lineId(999)] }),
  );
  const most = { attemptId: another(), lineIds: Array.from({ length: 250 }, (_, n) => lineId(500 + n)) };
  await step("as many as a request may", 200, () => guests(bench, owner, "/commands", most));
  expected(bench, "the events of the list", await count(bench, ofList(owner)), 6);

  // The page has these, and the list does not.
  const pages = async (side: Side) =>
    (
      await databases
        .on(side, "checkout")
        .query("SELECT 1 FROM checkout_sell_list_line_pages WHERE line_id = ANY ($1)", [[1, 2, 6].map(lineId)])
    ).rows.length;
  expected(bench, "lines on the page alone", await pages("native"), 3);
  const stale = { attemptId: another() };
  await step("a line only the page has", 200, () => post(bench, `${list}/${lineId(1)}/remove`, stale));
  await step("many only the page has", 200, () =>
    post(bench, `${list}/commands`, { attemptId: stale.attemptId, lineIds: [lineId(2)] }),
  );
  await step("a line only another's page has", 200, () => post(bench, `${list}/${lineId(6)}/remove`, stale));
  for (const side of sides) expected(bench, `lines left on the page of ${side}`, await pages(side), 2);
  await bench.sync();
  await compare.same("the list without them", 200, bench.at(list, "owner"));
  await compare.same("a guest's list without any", 200, bench.at(guestList, "nobody", seen(owner)));
}

/** A line as an event tells it. */
export const told = (owner: string, n: number, change: Row = {}): Fact => [
  "checkout.sell-list.line-added",
  {
    sellerAccountId: owner,
    lineId: lineId(n),
    lineType: "product",
    offerId: null,
    listingId: null,
    buyerAccountId: null,
    buyerDisplayName: null,
    offerPriceAmount: null,
    offerPriceCurrencyCode: null,
    offerStreamVersion: null,
    listingPriceAmount: null,
    listingPriceCurrencyCode: null,
    listingStreamVersion: null,
    catalogItemId: toAdd.catalogItemId,
    productId: toAdd.productId,
    itemTitle: "Card",
    itemSubtitle: null,
    selectedOptions: [],
    productSummary: null,
    quantity: 5,
    fallbackMode: "none",
    minimumListingPriceAmount: null,
    ...change,
  },
];
const confirmed = (owner: string, completed: readonly number[], left: Readonly<Record<number, number>>): Fact => [
  "checkout.sell-list.checkout-confirmed",
  {
    sellerAccountId: owner,
    confirmationId: `slc_${owner}`,
    confirmedAt: "2026-12-01T10:00:00.000Z",
    completedLineIds: completed.map(lineId),
    remainingLineQuantities: Object.entries(left).map(([n, quantity]) => ({ lineId: lineId(Number(n)), quantity })),
    readinessEvidence: { status: "ready" },
    sellerEvidence: {},
    handoffSummary: {},
  },
];

/** Lists that were sold from, and some nobody should have written. */
export async function remembered(bench: Bench) {
  const { compare, databases, sync } = bench;
  const histories: Readonly<Record<string, readonly Fact[]>> = {
    "anon_sold-from": [
      told("anon_sold-from", 701),
      told("anon_sold-from", 702, { minimumListingPriceAmount: "2" }),
      told("anon_sold-from", 703, { minimumListingPriceAmount: "3" }),
      ["checkout.sell-list.line-quantity-set", { sellerAccountId: "anon_sold-from", lineId: lineId(703), quantity: 9 }],
      confirmed("anon_sold-from", [701], { 702: 4, 703: 0 }),
    ],
    anon_older: [told("anon_older", 711, { minimumListingPriceAmount: undefined })],
    "anon_other-owner": [told("anon_another-owner", 721)],
    "anon_odd-list": [told("anon_odd-list", 731), ["checkout.sell-list.noted", {}]],
  };
  for (const side of sides)
    for (const [owner, history] of Object.entries(histories))
      await append(databases.on(side, "checkout"), `checkout.sell-list-${owner}`, history);
  const step = async (name: string, status: number, owner: string, path: string, own: Row) => {
    const body = { attemptId: another(), ...own };
    let last: Told | undefined;
    for (const door of ["front", "back"] as const)
      last = (
        await compare.same(`${name}, by ${door}`, status, guests(bench, owner, path, body), { door })
      ).native.json();
    return last!;
  };
  const quantity = async (owner: string) =>
    (
      await databases.on("native", "checkout").query<{ quantity: number }>(
        `SELECT (payload->>'quantity')::int AS quantity FROM event_store_events WHERE ${ofList(owner)}
          ORDER BY stream_version DESC LIMIT 1`,
      )
    ).rows[0]!.quantity;
  const sold = await step("a line that was sold", 201, "anon_sold-from", "", toAdd);
  expected(bench, "a line of its own", sold.id === lineId(701), false);
  const part = await step("a line that was sold in part", 201, "anon_sold-from", "", {
    ...toAdd,
    minimumListingPriceAmount: "2",
  });
  expected(bench, "what is left of it", `${part.id} ${await quantity("anon_sold-from")}`, `${lineId(702)} 5`);
  await step("a line nothing is left of", 201, "anon_sold-from", "", { ...toAdd, minimumListingPriceAmount: "3" });
  expected(bench, "it is as it was", await quantity("anon_sold-from"), 10);
  const older = await step("a line from before there was a least price", 201, "anon_older", "", toAdd);
  expected(bench, "its line", older.id, lineId(711));
  const [foreign, broken] = ["anon_other-owner", "anon_odd-list"];
  const before = [await count(bench, ofList(foreign)), await count(bench, ofList(broken))];
  const removal = `/${lineId(731)}/remove`;
  await step("added to another's", 400, foreign, "", toAdd);
  await step("taken from another's", 400, foreign, removal, {});
  await unread(bench, "added to one nobody can read", guests(bench, broken, "", { attemptId: another(), ...toAdd }));
  await unread(bench, "taken from one nobody can read", guests(bench, broken, removal, { attemptId: another() }));
  const after = [await count(bench, ofList(foreign)), await count(bench, ofList(broken))];
  expected(bench, "the events of both", after.join(), before.join());
  await sync();
  await compare.same("the list that was sold from", 200, bench.at(guestList, "nobody", seen("anon_sold-from")));
}

const hashOf = (data: Row) =>
  createHash("sha256")
    .update(`checkout-command-attempt-request/v1\n${JSON.stringify(inOrder(data))}`)
    .digest("hex");

/** What a seller confirmed, as far as the events of the list bear it out. */
export async function confirmations(bench: Bench) {
  const { compare, databases, at, sync } = bench;
  const evidence = {
    shipFrom: { status: "ready", addressId: null, country: "US", region: "TX", postalCode: "78701" },
    payout: { status: "ready", method: "saved-payout", readinessStatus: "ready", lastCheckedAt: null },
    label: { status: "ready", preference: "prepaid-label" },
    risk: { status: "clear" },
    provider: { status: "ready" },
    freshness: { status: "current" },
  };
  const slc = (n: number) => id("slc", n);
  const of = (owner: string, n: number, completed: readonly number[], change: Row = {}): Fact => {
    const [kind, data] = confirmed(owner, completed, {});
    const handoffSummary = {
      acceptedOfferCount: 1,
      publishedListingCount: 0.0,
      skippedLineCount: 0,
      skippedReasons: ["é\u2028"],
      sideEffects: { sale: "handoff-recorded", label: "pending-downstream" },
    };
    return [kind, { ...data, confirmationId: slc(n), sellerEvidence: evidence, handoffSummary, ...change }];
  };
  const hashed = (fact: Fact, change: Row = {}): Fact => {
    const data = { ...fact[1], requestHash: "0123456789abcdef".repeat(4) };
    return [fact[0], { ...data, resultHash: hashOf(data), ...change }];
  };
  const seller = accounts.recovery;
  const other = accounts.stranger;
  const lines = (owner: string, from: number) =>
    [0, 1, 2, 3].map((n) => told(owner, from + n, { minimumListingPriceAmount: `${from + n}` }));
  const histories = {
    [seller]: [
      ...lines(seller, 741),
      of(seller, 11, [741], { remainingLineQuantities: [{ lineId: lineId(742), quantity: 2 }] }),
      hashed(of(seller, 12, [742])),
      // The Offer was accepted, and its line had left the list.
      of(seller, 13, []),
      of(seller, 14, [743], { confirmedAt: "2026-12-01T24:00:00.000Z" }),
      hashed(of(seller, 15, []), { confirmedAt: "2026-12-02T10:00:00.000Z" }),
      of(seller, 16, [], { sellerEvidence: { ...evidence, risk: { status: "hold" } } }),
      of(seller, 17, [741]),
      of(seller, 18, [], { note: "more" }),
      of(seller, 19, [], { handoffSummary: { acceptedOfferCount: 0, publishedListingCount: 0, sideEffects: null } }),
      of(seller, 20, [], { remainingLineQuantities: [{ lineId: lineId(744), quantity: 6 }] }),
    ],
    [other]: [...lines(other, 751), of(other, 21, [751]), of(accounts.owner, 22, [752])],
  };
  for (const side of sides)
    for (const [owner, history] of Object.entries(histories))
      await append(
        databases.on(side, "checkout"),
        `checkout.sell-list-${owner}`,
        history,
        await count(bench, ofList(owner), side),
      );
  for (const [n, status] of [
    [11, 200],
    [12, 200],
    [13, 200],
    [21, 404],
    [99, 404],
  ] as const)
    await compare.same(`the confirmation ${n}`, status, at(confirmedList(slc(n)), "recovery"));
  for (const n of [14, 15, 16, 17, 18, 19, 20])
    await unread(bench, `the confirmation ${n}`, at(confirmedList(slc(n)), "recovery"));
  await compare.same("a confirmation of another", 404, at(confirmedList(slc(11)), "owner"));
  // The last event says the list is another's, and what came before is told all the same.
  await compare.same("a confirmation before an odd one", 200, at(confirmedList(slc(21)), "stranger"));
  await unread(bench, "a confirmation under another name", at(confirmedList(slc(22)), "stranger"));
  await compare.same("a confirmation, by a guest", 403, at(confirmedList(slc(11)), "checkout guest"));
  await compare.same("a confirmation, by nobody", 401, at(confirmedList(slc(11)), "nobody"));
  await sync();
  await compare.same("the list with its last confirmation", 200, at(list, "recovery"));
}

/** How much a guest may put in a list, and how often. */
export async function limited(bench: Bench) {
  const { compare } = bench;
  const add = (owner: string, price: number, address?: string) =>
    guests(bench, owner, "", line({ minimumListingPriceAmount: `${price}` }), "nobody", address);
  for (let n = 1; n <= 50; n += 1) await compare.same(`the line ${n}`, 201, add("anon_full-list", n));
  await compare.same("a line too many", 400, add("anon_full-list", 51));
  await compare.same("more of what is there", 201, add("anon_full-list", 1));

  // Each host counts what it is asked itself, also what it refuses.
  const address = "parity-list-in-a-hurry";
  for (let n = 1; n <= 30; n += 1) await compare.same(`the capture ${n}`, 201, add("anon_hurry-list", 1, address));
  await compare.same("a line too often", 429, add("anon_hurry-list", 1, address));
  const without = guests(bench, "anon_hurry-list", "/commands", { attemptId: another(), lineIds: [lineId(999)] });
  const headers = { ...without.headers, "x-forwarded-for": address };
  await compare.same("a line taken out all the same", 200, { ...without, headers });
  const other = { "x-checkout-anonymous-cart-id": "anon_hurry-cart", "x-forwarded-for": address };
  await compare.same("a cart is counted apart", 201, post(bench, guestCart, line(), "nobody", other));
  await compare.same("a guest at another address", 201, add("anon_hurry-list", 1));
  const account = line({ minimumListingPriceAmount: "1" });
  await compare.same("an account from there", 201, post(bench, list, account, "owner", { "x-forwarded-for": address }));
}

/** Everything stored on both sides. */
export async function kept(bench: Bench) {
  const { compare, databases, fixture, hosts, sync } = bench;
  await sync();
  const events = "SELECT to_jsonb(row)::text AS row FROM event_store_events row ORDER BY global_position";
  // The ids of lines are minted, so they are in no order. When each was first told of is.
  const lines = `SELECT to_jsonb(row)::text AS row FROM checkout_sell_list_line_pages row ORDER BY seller_account_id,
      (SELECT min(global_position) FROM event_store_events WHERE payload->>'lineId' = row.line_id), line_id`;
  for (const [name, sql] of [
    ["events", events],
    ["lines", lines],
  ] as const) {
    const rows = await compare.rows(name, (side) => databases.on(side, "checkout"), sql);
    compare.note(`${name} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...fixture.secrets, "anon_good", offerId(301), toAdd.catalogItemId, attempt("known-list")])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function crowds(bench: Bench) {
  const owner = "anon_crowd-list";
  const answered = async (name: string, allowed: readonly number[], asks: readonly Ask[]) => {
    const answers = await atOnce(bench, name, allowed, asks);
    return answers.filter(({ status }) => status < 300).map((answer) => answer.json<Told>());
  };
  const same = { ...toAdd, attemptId: attempt("crowd-list") };
  const once = await answered(
    "one attempt many times",
    [201],
    times(() => guests(bench, owner, "", same)),
  );
  expected(bench, "the lines of one attempt", new Set(once.map(({ id: line }) => line)).size, 1);
  expected(bench, "the events of one attempt", await count(bench, ofList(owner)), 1);

  // Whoever is overtaken too often is told so, and nothing of it is stored.
  const many = await answered(
    "many attempts at once",
    [201, 400],
    times(() => guests(bench, owner, "", line())),
  );
  expected(bench, "the events of many attempts", await count(bench, ofList(owner)), 1 + many.length);
  const gone = await answered(
    "one line taken out many times",
    [200, 400],
    times(() => guests(bench, owner, `/${once[0]!.id}/remove`, { attemptId: another() })),
  );
  expected(bench, "an answer to a removal", Math.min(gone.length, 1), 1);
  const removals = `${ofList(owner)} AND event_type = 'checkout.sell-list.line-removed'`;
  expected(bench, "removals", await count(bench, removals), 1);
}

/** The host dies before a change is committed, or as it is, and the caller asks again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const completed = "checkout.command-attempt.completed";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a line is listed`;
    const owner = `anon_struck-list-${isStored}`;
    const ask = guests(bench, owner, "", { ...toAdd, attemptId: attempt("struck-list") });
    const write = isStored ? committing(completed) : inserted(completed);
    await strike(bench, "checkout", name, ask, write, isStored);
    expected(bench, name, await count(bench, ofList(owner)), Number(isStored));
    const lines = new Set<string>();
    for (const door of ["front", "back"] as const) {
      const again = await compare.alone(`${name}, again`, "native", ask, door, 201);
      lines.add(again.json<Told>().id);
    }
    expected(bench, `${name}, again`, lines.size, 1);
    expected(bench, `${name}, afterwards`, await count(bench, ofList(owner)), 1);
  }
}
