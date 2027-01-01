import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { accountRows, document, keys, publishedValue } from "./commercial-terms-fixtures";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { items, policyKey } from "./marketplace-fixtures";
import { contextOf } from "./marketplace-histories";
import { elsewhere as forChannel, listed, onSale, pausedFor, seller, withdrawn } from "./marketplace-listing-changes";
import { inForce } from "./marketplace-offer-changes";
import { refused, says, storing, whyNot } from "./marketplace-review-told";
import { item, listing as named, listings, locks, type Row } from "./marketplace-words";
import { ago, day, hour } from "./times";

const terms = "commercial-terms";
const listing = "/account/listings/preview";
const readiness = "/account/listings/evidence-readiness/preview";
const standard = "/terms/public-standard/listing-preview";
const noPrice = "listing_command_rejected";
const belowFee = "listing_price_below_fee";

/** Each question of the standard terms comes from an address of its own, but for those that are counted. */
let asked = 0;
const elsewhere = () => `10.8.${Math.floor((asked += 1) / 250)}.${asked % 250}`;
const ask = ({ at }: Bench, path: string, body?: unknown, caller: CallerName = "owner"): Ask =>
  at(path, caller, { method: "POST", ...(body === undefined ? {} : { body }) });
const anyone = (bench: Bench, body?: unknown, address = elsewhere()): Ask => {
  const { headers, ...rest } = ask(bench, standard, body, "nobody");
  return { ...rest, headers: { ...headers, "x-forwarded-for": address } };
};
const priced = (priceAmount: unknown) => ({ priceAmount });

export const schedule = (n: number, value: Row = {}, change: Row = {}) =>
  document(
    id("pol", 100 + n),
    keys.published,
    { ...publishedValue, shippingAllowancePercentageBps: 400, ...value },
    change,
  );
const agreement = (n: number, account: string, value: Row = {}, change: Row = {}) =>
  document(
    id("cag", 100 + n),
    `commercial-terms.agreement.${account.toLowerCase().replaceAll("_", "-")}`,
    {
      label: "Agreement",
      accountId: account,
      marketplaceSalesFeePercentageBps: 200,
      marketplaceSalesFeeFixedAmount: "0.07",
      shippingAllowancePercentageBps: 600,
      ...value,
    },
    change,
  );
const free = { marketplaceSalesFeePercentageBps: 0, marketplaceSalesFeeFixedAmount: "0.00" };

/** Leaves these documents and accounts in Commercial Terms, on both sides, and no others. */
export async function held({ databases }: Bench, documents: readonly Row[], known: readonly Row[] = accountRows) {
  for (const side of sides) {
    const db = databases.on(side, terms);
    await db.query("DELETE FROM platform_policy_documents");
    await db.query("DELETE FROM commercial_terms_account_pages");
    for (const row of documents) await insert(db, "platform_policy_documents", row);
    for (const row of known) await insert(db, "commercial_terms_account_pages", row);
  }
}
const known = (change: Row): readonly Row[] =>
  accountRows.map((row) => (row.account_id === accounts.owner ? { ...row, ...change } : row));

export async function previewCallers(bench: Bench) {
  await held(bench, [schedule(1)]);
  await everyCaller(bench, "listings.manage", [
    ["POST", listing, 200, { body: priced("10.00") }],
    ["POST", readiness, 400],
    ["POST", standard, 200, { needs: "nothing", body: priced("10.00") }],
  ]);
}

/** What `String` makes of each, and whether that is a price that pays the fees. */
const prices = [
  ["0", false],
  ["0.05", false],
  [" 0.06 ", true],
  ["12.5", true],
  [12.5, true],
  [["12.50"], true],
  ["1234.56", true],
  ["9999999999.99", true],
  ["10000000000", false],
  ["1.005", false],
  ["-1", false],
  ["1e3", false],
  ["1,000", false],
  ["ten", false],
  ["", false],
  [null, false],
  [true, false],
  [1e21, false],
  [{}, false],
  [[1, 2], false],
] as const;
/** Bodies that say no price. */
const silent = [undefined, "{", "null", "[]", '""', "7", {}, { price_amount: "1.00" }];

export async function quotes(bench: Bench) {
  const { compare } = bench;
  await storing(bench, "questions", 0, async () => {
    const quote = async (name: string, right: Row, price: unknown = "100.00", caller: CallerName = "owner") => {
      const answers = await compare.same(name, 200, ask(bench, listing, priced(price), caller));
      says(bench, name, answers, right);
    };
    await held(bench, [schedule(1)]);
    for (const [price, is] of prices) {
      const [name, question] = [`a listing at ${JSON.stringify(price)}`, ask(bench, listing, priced(price))];
      if (is) await compare.same(name, 200, question);
      // The least the terms cost is more than a cent.
      else await refused(bench, name, price === "0.05" ? belowFee : noPrice, question);
    }
    for (const [n, body] of silent.entries())
      await refused(bench, `a listing at nothing ${n}`, whyNot(body, noPrice), ask(bench, listing, body));
    const by = { schedule_id: id("pol", 101), agreement_id: null };
    await quote("a listing by the schedule", { ...by, account_type: "personal", seller_net_unit_amount: "95.45" });
    await quote("a listing of a business", { ...by, account_type: "business" }, "100", "stranger");
    await quote("a listing up to the cap", { ...by, marketplace_sales_fee_unit_amount: "30.00" }, "5000");
    await quote("a listing of an agent's", by, "100", "agent that sells");

    await held(bench, [schedule(1, { marketplaceSalesFeeFixedAmount: "0.00" })]);
    await quote("a listing at the least price", { seller_net_unit_amount: "0.00" }, "0.01");
    await refused(bench, "a listing for nothing", noPrice, ask(bench, listing, priced("0")));

    const own = { schedule_id: id("pol", 101), agreement_id: id("cag", 101), marketplace_sales_fee_cap_amount: null };
    for (const [name, value, right] of [
      ["an agreement", {}, { marketplace_sales_fee_unit_amount: "2.07", shipping_allowance_percentage_bps: 600 }],
      ["an agreement that costs nothing", free, { seller_net_unit_amount: "100.00" }],
      [
        "an agreement of a share alone",
        { marketplaceSalesFeeFixedAmount: null, shippingAllowancePercentageBps: null },
        { marketplace_sales_fee_unit_amount: "2.05", shipping_allowance_percentage_bps: 400 },
      ],
    ] as const) {
      await held(bench, [schedule(1), agreement(1, accounts.owner, value)]);
      await quote(name, { ...own, ...right });
    }
    await quote("another's agreement", by, "100", "stranger");
    await held(bench, [agreement(1, accounts.owner, { shippingAllowancePercentageBps: null })]);
    await quote("an agreement alone", { schedule_id: null, shipping_allowance_percentage_bps: 500 });

    // Which of the documents holds now.
    const others = [
      schedule(2, {}, { effective_from: ago(20 * day), effective_until: ago(hour) }),
      schedule(3, {}, { effective_from: ago(-day) }),
      schedule(4, {}, { status: "draft" }),
      agreement(2, accounts.owner, {}, { effective_until: ago(hour) }),
      agreement(3, accounts.owner, {}, { effective_from: ago(-hour) }),
      agreement(4, accounts.owner, {}, { status: "inactive" }),
    ];
    await held(bench, [schedule(1, {}, { effective_until: ago(-day) }), ...others]);
    await quote("terms among others", by);

    // Whoever is in the founders window sells by an agreement that costs nothing, or not at all.
    const window = (from: number, until: number) =>
      known({ founders_window_started_at: ago(from), founders_window_ends_at: ago(until) });
    await held(bench, [schedule(1), agreement(1, accounts.owner, free)], window(day, -day));
    await quote("a founder", { seller_net_unit_amount: "100.00" });
    await held(bench, [schedule(1)], window(2 * day, day));
    await quote("a founder of old", by);
    await held(bench, [schedule(1)], known({ founders_window_started_at: ago(day) }));
    await quote("a founder without an end", by);
  });
}

export async function withoutTerms(bench: Bench) {
  const { compare } = bench;
  const window = { founders_window_started_at: ago(day), founders_window_ends_at: ago(-day) };
  for (const [name, documents, accountsKnown] of [
    ["no terms", [], accountRows],
    ["schedules at one time", [schedule(1), schedule(2)], accountRows],
    ["agreements at one time", [schedule(1), agreement(1, accounts.owner), agreement(2, accounts.owner)], accountRows],
    ["a suspended seller", [schedule(1)], known({ status: "suspended" })],
    ["a seller of no kind", [schedule(1)], known({ account_type: "guild" })],
    ["a founder without an agreement", [schedule(1)], known(window)],
    ["a founder whose agreement costs", [schedule(1), agreement(1, accounts.owner)], known(window)],
    ["a share over the whole", [schedule(1, { marketplaceSalesFeePercentageBps: 10_001 })], accountRows],
    ["a fee that is none", [schedule(1, { marketplaceSalesFeeFixedAmount: "free" })], accountRows],
    ["a share that is none", [schedule(1, { marketplaceSalesFeePercentageBps: "half" })], accountRows],
    ["a seller nobody knows", [schedule(1)], []],
  ] as const) {
    await held(bench, documents, accountsKnown);
    await compare.same(name, 500, ask(bench, listing, priced("10.00")));
    await refused(bench, `${name}, at no price`, noPrice, ask(bench, listing, priced("ten")));
  }
  // A fee may take all of a price, but no more than that. Whoever may not sell is not told of a fee.
  const costly = schedule(1, { marketplaceSalesFeePercentageBps: 0, marketplaceSalesFeeFixedAmount: "10.00" });
  await held(bench, [costly]);
  for (const [door, question] of [
    ["a listing", (price: string) => ask(bench, listing, priced(price))],
    ["the standard terms", (price: string) => anyone(bench, priced(price))],
  ] as const) {
    const name = `${door} that leaves nothing`;
    says(bench, name, await compare.same(name, 200, question("10.00")), { seller_net_unit_amount: "0.00" });
    await refused(bench, `${door} below its fee`, belowFee, question("9.99"));
  }
  await held(bench, [costly, agreement(1, accounts.owner, { marketplaceSalesFeeFixedAmount: "11.00" })]);
  await refused(bench, "a listing below the fee of an agreement", belowFee, ask(bench, listing, priced("10.00")));
  await held(bench, [costly], known({ status: "suspended" }));
  await compare.same("a suspended seller below the fee", 500, ask(bench, listing, priced("9.99")));
}

/** A price for a listing there is: its units keep the terms they were listed at, whatever they are now. */
export async function pricesOfListings(bench: Bench) {
  const { compare } = bench;
  const [first, second] = locks as readonly [Row, Row];
  const by = (lock: Row, more: Row): Row => ({ ...lock, terms: { ...(lock.terms as Row), ...more } });
  const fixed = (amount: string) =>
    locks.map((lock) => by(lock, { marketplaceSalesFeePercentageBps: 0, marketplaceSalesFeeFixedAmount: amount }));
  const soldOut = [onSale, pausedFor("quantity-sold", { reasonBeforeSold: "seller" })];
  const less = by(first, { marketplaceSalesFeePercentageBps: 200 });

  const plain = await listed(bench, [onSale]);
  const sold = await listed(bench, soldOut);
  const both = await listed(bench, [onSale], { feeLocks: [less, second] });
  const between = await listed(bench, [onSale], { feeLocks: [first, less, second], quantityCap: 8 });
  const draft = await listed(bench);
  const gone = await listed(bench, [onSale, withdrawn]);
  const capped = await listed(bench, [
    ["quantity-cap-updated", { quantityCap: 2, feeLocks: [{ ...less, unitCount: 2 }] }],
  ]);
  const dear = await listed(bench, [onSale], { feeLocks: fixed("20.00") });
  const dearAndSold = await listed(bench, soldOut, { feeLocks: fixed("20.00") });
  const endless = await listed(bench, [onSale], {
    feeLocks: [by(first, { marketplaceSalesFeeFixedAmount: "9999999999.99" }), second],
  });
  const channel = await listed(bench, [], forChannel);
  const foreign = await listed(bench, [], { accountId: accounts.owner });

  const of = (listingId: unknown, priceAmount: unknown = "100.00") =>
    ask(bench, listing, { priceAmount, listingId }, seller);
  const units = (...told: readonly (readonly [count: number, fee: string, net: string])[]) =>
    told.map(([unit_count, marketplace_sales_fee_unit_amount, seller_net_unit_amount]) => ({
      unit_count,
      marketplace_sales_fee_unit_amount,
      seller_net_unit_amount,
    }));
  const tells = async (name: string, question: Ask, right: readonly Row[] | undefined, members?: readonly string[]) => {
    const { native } = await compare.same(name, 200, question);
    const told = native.json<Row>();
    const is = JSON.stringify(told.listing_units) === JSON.stringify(right);
    compare.note(name, is ? null : `says ${JSON.stringify(told.listing_units)}`);
    if (members) compare.note(name, String(Object.keys(told)) === String(members) ? null : `has ${Object.keys(told)}`);
  };
  const unnamed = "listing_request_id_invalid";
  const missing = { status: 404 };

  await storing(bench, "prices of listings", 0, async () => {
    await held(bench, [schedule(1)]);
    for (const [name, one, right] of [
      ["units of one kind", plain, units([5, "10.00", "90.00"])],
      ["units of two kinds", both, units([3, "2.00", "98.00"], [2, "10.00", "90.00"])],
      ["units that pay the same, with others between", between, units([5, "10.00", "90.00"], [3, "2.00", "98.00"])],
      ["a draft", draft, units([5, "10.00", "90.00"])],
      ["one that was withdrawn", gone, units([5, "10.00", "90.00"])],
      ["one of fewer units since", capped, units([2, "2.00", "98.00"])],
      ["one that is sold out", sold, []],
      ["no listing", null, undefined],
    ] as const)
      await tells(`a price of ${name}`, of(one), right);
    await tells("a price in another form", of(plain, " 012.5 "), units([5, "1.25", "11.25"]));

    for (const [name, one] of [
      ["with a space", "lst 1"],
      ["of no letters", ""],
      ["that is a number", 7],
      ["that is a list", [plain]],
      ["that is too long", "x".repeat(1_025)],
      ["that is an object", {}],
      ["that is not", false],
    ] as const)
      for (const price of ["100.00", "ten"])
        await refused(bench, `an id ${name}, at ${price}`, unnamed, of(one, price));
    for (const [name, one] of [
      ["another's", foreign],
      ["one nobody has", named(999)],
    ] as const) {
      await refused(bench, `a price of ${name}`, "listing_not_found", of(one), missing);
      await refused(bench, `no price of ${name}`, noPrice, of(one, "ten"));
    }
    await refused(bench, "a price of one for a channel", noPrice, of(channel));
    await refused(bench, "no price of a listing", noPrice, of(plain, "0"));

    // The fee of the listing's own units is more than the price, and the one of now is not.
    for (const [name, one] of [
      ["on sale", dear],
      ["sold out", dearAndSold],
    ] as const) {
      await refused(bench, `below its own fee, ${name}`, belowFee, of(one, "19.99"));
      await tells(`at its own fee, ${name}`, of(one, "20.00"), one === dear ? units([5, "20.00", "0.00"]) : []);
    }
    await compare.same("a fee nothing can hold", 500, of(endless, "9999999999.99"));

    // The fee of now is more than the price, and the one of the listing's own units is not.
    const costly = { marketplaceSalesFeePercentageBps: 0, marketplaceSalesFeeFixedAmount: "50.00" };
    await held(bench, [schedule(1, { ...costly, marketplaceSalesFeeCapAmount: "60.00" })]);
    const alone = ["basis_amount", "listing_units"];
    await tells("below the fee of now", of(plain, "10"), units([5, "1.00", "9.00"]), alone);
    await refused(bench, "below the fee of now, sold out", belowFee, of(sold, "10"));
    await refused(bench, "below the fee of now, for no listing", belowFee, of(null, "10"));
    await refused(bench, "below both fees", belowFee, of(dear, "10"));

    await held(bench, []);
    await compare.same("a price of a listing without terms", 500, of(plain));
    await refused(bench, "another's without terms", "listing_not_found", of(foreign), missing);
  });
  await bench.sync();
}

/** Sellers Commercial Terms has not heard of yet, by their own events. */
export async function knownByIdentity(bench: Bench) {
  const { compare, databases } = bench;
  await held(bench, [schedule(1)], []);
  const tell = async (account: string, version: number, kind: string, payload: Row) => {
    for (const side of sides) {
      const store = createPostgresEventStore({ pool: databases.on(side, "identity") });
      await store.appendToStream({
        streamId: `identity.account-${account}`,
        expectedVersion: version === 0 ? "no_stream" : version,
        context: contextOf(account),
        events: [{ eventType: `identity.account.${kind}`, payload }],
      } as unknown as Parameters<typeof store.appendToStream>[0]);
    }
  };
  const created = (accountId: string, accountType: string): Row => ({
    accountId,
    name: "Paper Cards",
    displayName: "Paper Cards",
    accountType,
  });
  const quote = (name: string, status: number, caller: CallerName) =>
    compare.same(name, status, ask(bench, listing, priced("10.00"), caller));
  await quote("a seller nobody has told of", 500, "owner");
  await tell(accounts.owner, 0, "created", created(accounts.owner, "business"));
  says(bench, "a seller told of", await quote("a seller told of", 200, "owner"), { account_type: "business" });
  const window = {
    betaAccessStartedAt: ago(day).replace("456Z", "Z"),
    foundersWindowEndsAt: ago(-day).replace("456Z", "Z"),
  };
  await tell(accounts.owner, 1, "founders-window-opened", window);
  await quote("a founder told of without an agreement", 500, "owner");
  await held(bench, [schedule(1), agreement(1, accounts.owner, free)], []);
  await quote("a founder told of", 200, "owner");
  await tell(accounts.owner, 2, "suspended", {});
  await quote("a suspended seller told of", 500, "owner");
  await tell(accounts.stranger, 0, "created", created(accounts.stranger, ""));
  await quote("a seller told of without a kind", 500, "stranger");
  // What Commercial Terms knows comes first.
  await held(bench, [schedule(1)]);
  says(bench, "a seller both know", await quote("a seller both know", 200, "owner"), {
    account_type: "personal",
    schedule_id: id("pol", 101),
  });
}

export async function standardTerms(bench: Bench) {
  const { compare } = bench;
  await held(bench, [schedule(1), agreement(1, accounts.owner)], []);
  for (const [price, is] of prices) {
    const [name, question] = [`the standard terms at ${JSON.stringify(price)}`, anyone(bench, priced(price))];
    if (is) await compare.same(name, 200, question);
    else await refused(bench, name, price === "0.05" ? belowFee : noPrice, question);
  }
  for (const [n, body] of silent.entries())
    await refused(bench, `the standard terms at nothing ${n}`, whyNot(body, noPrice), anyone(bench, body));
  // Whoever asks, no agreement is looked at.
  const { headers, ...rest } = ask(bench, standard, priced("100"), "owner");
  const own = { ...rest, headers: { ...headers, "x-forwarded-for": elsewhere() } };
  const right = { account_type: "personal", marketplace_sales_fee_unit_amount: "4.55" };
  says(bench, "a seller's standard terms", await compare.same("a seller's standard terms", 200, own), right);

  for (const [name, documents, status] of [
    ["none", [], 500],
    ["two at one time", [schedule(1), schedule(2)], 500],
    ["one that has ended", [schedule(1, {}, { effective_until: ago(hour) })], 500],
    ["one without a cap", [schedule(1, { marketplaceSalesFeeCapAmount: null })], 500],
    ["one without a share", [schedule(1, { marketplaceSalesFeePercentageBps: null })], 500],
    ["one without a fixed part", [schedule(1, { marketplaceSalesFeeFixedAmount: null })], 500],
    ["one without a label", [schedule(1, { label: null })], 200],
    ["one without an allowance", [schedule(1, { shippingAllowancePercentageBps: null })], 200],
  ] as const) {
    await held(bench, documents);
    await compare.same(`standard terms: ${name}`, status, anyone(bench, priced("10.00")));
  }
}

export async function evidenceNeeded(bench: Bench) {
  const { compare } = bench;
  const of = (inventoryItemId: unknown, priceAmount?: unknown, caller: CallerName = "owner") =>
    ask(bench, readiness, { inventoryItemId, ...(priceAmount === undefined ? {} : { priceAmount }) }, caller);
  const unnamed = "listing_request_id_invalid";
  for (const [n, body] of [undefined, "{", "null", "[]", '"text"', "7", {}, { inventory_item_id: item(1) }].entries())
    await refused(bench, `evidence of nothing ${n}`, whyNot(body, unnamed), ask(bench, readiness, body));
  for (const given of ["", " ", "lst_1", "INV_1", 7, null, [item(1)], {}])
    await refused(bench, `evidence of ${JSON.stringify(given)}`, unnamed, of(given));
  const { misplaced, ...placed } = items;
  const missing = "inventory_item_not_found";
  for (const [name, one] of [
    ["another's item", item(listings.ofStranger)],
    ["an item nobody has", item(9_999)],
    ["an item kept nobody knows where", item(misplaced)],
    ["an item of odd letters", "inv_🐉' OR 1=1"],
  ] as const)
    await refused(bench, name, missing, of(one, "10.00"));

  const stock = {
    ...placed,
    full: listings.full,
    draft: listings.draft,
    graded: listings.graded,
    empty: listings.paused,
  };
  const all = async (when: string) => {
    for (const [name, n] of Object.entries(stock))
      for (const price of [undefined, "19.99", "20.00"])
        await compare.same(`evidence of ${name} at ${price}, ${when}`, 200, of(item(n), price));
    await compare.same(`evidence of a stranger's, ${when}`, 200, of(item(listings.ofStranger), "100", "stranger"));
    for (const price of ["", "ten", "-5", "1e3", " 25 ", 25, 1e21, ["25"], {}, null, true, "99999999999999999999"])
      await compare.same(`evidence at ${JSON.stringify(price)}, ${when}`, 200, of(` ${item(listings.full)} `, price));
  };
  // By the policy the databases began with, and by the one of the start.
  await storing(bench, "evidence", 0, async () => {
    await all("by a policy");
    await inForce(bench, policyKey, null);
    await all("without a policy");
    await inForce(bench, policyKey, { schemaVersion: 7 });
    await compare.same("evidence by a policy nobody can read", 500, of(item(listings.full), "10.00"));
    await inForce(bench, policyKey, null);
  });
}

/** A hundred and twenty from one address, whatever they ask. Each host counts for itself, so only one is asked. */
export async function questionsLimited(bench: Bench) {
  const { compare } = bench;
  await held(bench, [schedule(1)]);
  const address = "192.0.2.87";
  for (let n = 0; n < 120; n += 1)
    await compare.same(
      `question ${n} of an address`,
      n % 2 ? 200 : 400,
      anyone(bench, n % 2 ? priced("1") : {}, address),
    );
  const limited = { status: 429 };
  for (const body of [priced("1"), "null", undefined])
    await refused(
      bench,
      "a question too many",
      "anonymous_request_rate_limited",
      anyone(bench, body, address),
      limited,
    );
  await compare.same("a question from elsewhere", 200, anyone(bench, priced("1"), "192.0.2.88"));
}
