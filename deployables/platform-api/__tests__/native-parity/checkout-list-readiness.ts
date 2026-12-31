import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import { count, expected, times } from "./checkout-cart-changes";
import { anonymous } from "./checkout-fixtures";
import { seen } from "./checkout-list-changes";
import {
  ask,
  chosen,
  entered,
  fingerprint,
  forOffer,
  known,
  ofGuest,
  oneOffer,
  payouts,
  prepared,
  put,
  reviewed,
  sameTime,
  seller,
  setUpOnce,
  setups,
  ships,
  start,
  stored,
  type Readiness,
  type Told,
} from "./checkout-list-fixtures";
import { asks, evidence, front, inCheckout, keep, listing, offer } from "./checkout-review";
import { strike } from "./collections-failures";
import type { Answer } from "./compare";
import { sides } from "./databases";
import { asked, course, guest, kept, left, seller as ofAccount, setUp, streamOf } from "./fulfillment-histories";
import { committing, inserted } from "./identity-attempts";
import { card, cards, product, raw, type Row } from "./marketplace-words";
import { ago, day } from "./times";

const atPrice = (amount: string | null): Row => ({
  fallback_mode: "create-listing",
  minimum_listing_price_amount: amount,
});

export async function readyCallers(bench: Bench) {
  await start(bench);
  const { compare, fixture, at } = bench;
  for (const [name, caller] of Object.entries(fixture.callers) as [
    CallerName,
    Bench["fixture"]["callers"][CallerName],
  ][]) {
    const status = refusal(caller, "a caller") ?? (name === "checkout guest" ? 403 : 200);
    await compare.same(`the list of ${name}`, status, ask(bench, {}, name));
    await compare.same(`a guest's list by ${name}`, 200, ofGuest(bench, anonymous.one, {}, name));
  }
  for (const [name, headers, status] of [
    ["nobody named", {}, 400],
    ["an account", seen(accounts[seller]).headers, 400],
    ["nothing", seen("").headers, 400],
    ["spaces around a name", seen(` ${anonymous.one} `).headers, 200],
  ] as const)
    await compare.same(
      `the list of ${name}`,
      status,
      at("/guest/sell-list/readiness", "nobody", {
        method: "POST",
        body: {},
        headers: { ...headers, "x-forwarded-for": `parity-ready-${name.length}` },
      }),
    );
  for (const [name, body] of [
    ["none", undefined],
    ["no JSON", "{"],
    ["an empty text", ""],
    ["a list", []],
    ["a number", 1],
    ["a text", '"decided"'],
  ] as const) {
    await compare.same(`a body that is ${name}`, 200, ask(bench, body));
    await compare.same(`a guest's body that is ${name}`, 200, ofGuest(bench, anonymous.one, body));
  }
  await compare.same("a guest's body that is null", 200, ofGuest(bench, anonymous.one, "null"));
  await compare.alone("a body that is null", "native", ask(bench, "null"), "front", 500);
}

/** Each way to sell a line, what is decided of it, and how that is written. */
export async function readyDecided(bench: Bench) {
  const { compare } = bench;
  await start(bench);
  const there = await listing(bench);
  const photos = { ...asks, minimumPhotoCount: 2, requiredSlots: [front] };
  const bare = await listing(bench, { price_amount: "31.00", evidence_requirements: evidence(photos) });
  // A list has a line for an Offer once.
  const offers: string[] = [];
  for (let n = 0; n < 5; n += 1) offers.push(await offer(bench));
  await bench.sync("marketplace");
  const listOf = async (owner: string) => {
    const lines: string[] = [];
    for (const change of [
      forOffer(offers[0]!, there),
      forOffer(offers[1]!, bare),
      forOffer(offers[2]!, null),
      forOffer(null, there),
      forOffer(offers[3]!, there, { offer_price_amount: "0.00" }),
      forOffer(offers[4]!, id("lst", 999)),
      { quantity: 3, ...atPrice("4.50") },
      { quantity: 2, ...atPrice("0.00") },
      atPrice(null),
      {},
    ])
      lines.push(await put(bench, change, owner));
    return lines;
  };
  const own = await listOf(accounts[seller]);
  const guests = await listOf(anonymous.one);
  const both = async (name: string, body: (lines: readonly string[]) => unknown, right?: string) => {
    const account = await compare.same(name, 200, ask(bench, body(own)));
    const other = await compare.same(`${name}, a guest`, 200, ofGuest(bench, anonymous.one, body(guests)));
    for (const { native } of right ? [account, other] : [])
      expected(bench, name, native.json<Told>().readiness.status, right);
  };
  const outcome = (lineId: unknown, word: unknown = "removed") => ({ lineId, outcome: word });
  const action = (lineId: unknown, word: unknown = "smart-match") => ({ lineId, action: word });
  const ways = ["selected-offer", "smart-match", "fallback-listing"];
  await both("nothing decided", () => ({}), "needs-resolution");
  await both(
    "all of it kept",
    (all) => ({ lineOutcomes: all.map((line) => outcome(line, "keep-in-list")) }),
    "blocked",
  );
  await both("all of it but one", (all) => ({ lineOutcomes: all.slice(1).map((line) => outcome(line)) }), "ready");
  await both("all of it matched", (all) => ({ lineActions: all.map((line) => action(line)) }));
  await both("each in another way", (all) => ({ lineActions: all.map((line, n) => action(line, ways[n % 3])) }));
  await both("in other words", (all) => ({
    line_outcomes: [{ line_id: all[1], outcome: "removed" }],
    line_actions: [{ line_id: ` ${all[9]} `, action: " smart-match " }],
  }));
  await both("both words", (all) => ({
    lineOutcomes: null,
    line_outcomes: [outcome(all[0])],
    lineActions: [],
    line_actions: [action(all[9])],
  }));
  await both("twice", (all) => ({
    lineOutcomes: [outcome(all[0]), outcome(all[0], "keep-in-list"), outcome(all[1], "keep-in-list"), outcome(all[1])],
    lineActions: [action(all[9]), action(all[9], "fallback-listing")],
  }));
  await both("what is no decision", (all) => ({
    lineOutcomes: [null, 1, "removed", [], outcome(1), outcome(""), outcome(all[0], "sold"), outcome(all[1], 1), {}],
    lineActions: { lineId: all[0], action: "smart-match" },
  }));
  await both("a line nobody has", () => ({ lineOutcomes: [outcome("sll_none")], lineActions: [action("__proto__")] }));
  await inCheckout(bench, "DELETE FROM checkout_sell_list_line_pages");
  await both("an empty list", () => ({}), "blocked");
}

const address = (n: number, change: Row = {}): Row => ({
  shipping_address_id: id("adr", n),
  account_id: accounts[seller],
  label: "Desk",
  recipient_name: kept.origin.name,
  line1: kept.origin.line1,
  line2: null,
  city: kept.origin.city,
  state: kept.origin.state,
  postal_code: kept.origin.postalCode,
  country: "US",
  updated_at: ago(day),
  ...change,
});

/** Where a seller ships from, how, whether they can be paid and what is held against them. */
export async function readySellers(bench: Bench) {
  const { compare, databases } = bench;
  const { there } = await oneOffer(bench);
  const account = accounts[seller];
  const told = async (name: string, body: unknown, right?: string) => {
    const { native } = await compare.same(name, 200, ask(bench, body));
    const { outcomes } = native.json<Told>().readiness.sellerReadiness;
    const reasons = new Set(outcomes.map(({ reason }) => reason).filter((reason) => reason !== "ready"));
    if (right !== undefined) expected(bench, name, [...reasons].join(" "), right);
  };
  const unshipped = "ship-from-not-ready label-not-ready provider-not-ready seller-evidence-stale";
  await told("a seller who says nothing", {}, unshipped);
  await told("a seller without a setup", ships, unshipped);

  const stream = streamOf(ofAccount(account));
  await known(bench, account, "suspended");
  await setups(bench, [{ stream, events: [setUp(ofAccount(account), 1)] }]);
  await told("a setup that nobody turned on", ships, "label-not-ready provider-not-ready");
  await known(bench, account);
  // Shipping is turned on by whoever asks first, and each side names the time it did.
  const undated = ({ text }: Answer) =>
    text.replace(/slr_[0-9a-z]+/gu, "slr").replace(/sourceTimestamp(\\*)":\\*"[^"\\]+/gu, "sourceTimestamp");
  await compare.same("the first to ask", 200, ask(bench, ships), { told: undated });
  await sameTime(bench, [stream]);
  await compare.rows(
    "what turned shipping on",
    (side) => databases.on(side, "fulfillment"),
    `SELECT concat_ws(' ', event_type, stream_version, for_account_id, performed_by_user_id, payload -> 'state') AS row
      FROM event_store_events WHERE stream_id = '${stream}' ORDER BY stream_version`,
  );
  await told("a seller who is ready", ships, "");
  await told("the same as it was typed", { ...ships, shipFrom: asked.origin });

  const { country, ...without } = kept.origin;
  for (const [name, change] of [
    ["another place", { shipFrom: { ...kept.origin, city: "Dallas" } }],
    ["another label", { label: { preference: "prepaid-label" } }],
    ["no label", { label: undefined }],
    ["a label nobody has", { label: { preference: "none" } }],
    ["a label and more", { label: { preference: kept.labelPreference, more: 1 } }],
    ["a label that is a text", { label: kept.labelPreference }],
    ["no place", { shipFrom: undefined }],
    ["a place without a country", { shipFrom: without }],
    ["a place in no country", { shipFrom: { ...without, country: " " } }],
    ["a place and more", { shipFrom: { ...kept.origin, more: null } }],
    ["a place with a long name", { shipFrom: { ...kept.origin, name: "n".repeat(201) } }],
    ["a place with a second line", { shipFrom: { ...kept.origin, line2: "Unit 2" } }],
    ["a place whose second line is a number", { shipFrom: { ...kept.origin, line2: 2 } }],
    ["a place in lower case", { shipFrom: { ...without, country: country.toLowerCase() } }],
    ["a place that is a list", { shipFrom: [kept.origin] }],
  ] as const)
    await told(name, { ...ships, ...change });

  const saved: readonly Row[] = [
    {},
    { city: "Dallas" },
    { is_archived: true },
    { account_id: accounts.owner },
    { recipient_name: ` ${String(kept.origin.name)} ` },
  ];
  for (const [n, change] of saved.entries())
    await keep(bench, "checkout_ship_from_addresses", address(900 + n, change));
  const from = (addressId: unknown) => ({ ...ships, shipFrom: { addressId } });
  await told("the address of the setup", from(id("adr", 900)), "");
  for (const n of [1, 2, 3, 4, 5]) await told(`the address ${n}`, from(id("adr", 900 + n)));
  for (const addressId of [` ${id("adr", 900)} `, "", 900, null])
    await told(`an address by '${String(addressId)}'`, from(addressId));

  for (const status of ["restricted", "closed", "not-started"]) {
    await inCheckout(bench, `UPDATE ${payouts} SET status = $1`, [status]);
    await told(`a payout that is ${status}`, ships, "payout-not-ready");
  }
  await inCheckout(bench, `UPDATE ${payouts} SET status = 'ready', updated_at = '2026-12-01T10:00:00.123456Z'`);
  await told("a payout checked to the microsecond", ships, "");
  await inCheckout(bench, `DELETE FROM ${payouts}`);
  await told("a payout nobody told of", ships, "payout-not-ready");
  await keep(bench, payouts, { account_id: account, status: "ready", updated_at: ago(day) });

  for (const side of sides)
    await insert(databases.on(side, "settlement"), "settlement_account_risk_sources", {
      account_id: account,
      revision: 7,
      manual_payout_review: true,
      stripe_fraud_flag: true,
      updated_at: ago(day),
    });
  await told("a seller something is known of", ships, "");
  for (const side of sides)
    await databases
      .on(side, "settlement")
      .query("UPDATE settlement_account_risk_sources SET revision = 9007199254740992");
  await told("a revision that is too high", ships, "risk-not-clear");

  // A guest has no address and no payout, and Fulfillment knows them by the name of their list.
  const states = ["saved", "enabled", "revoked", "left"] as const;
  await setups(
    bench,
    states.map((name) => {
      const owner = guest(`ready-${name}`);
      const all = course(owner);
      const events = {
        saved: [setUp(owner, 1)],
        enabled: all.slice(0, 2),
        revoked: all,
        left: [...all, left(owner, 4)],
      };
      return { stream: streamOf(owner), events: events[name] };
    }),
  );
  for (const name of [...states, "none"]) {
    const owner = `anon_ready-${name}`;
    await put(bench, forOffer(await offer(bench), there), owner);
    await compare.same(`a guest whose setup is ${name}`, 200, ofGuest(bench, owner, ships));
    await compare.same(`a guest who names an address, ${name}`, 200, ofGuest(bench, owner, from(id("adr", 900))));
  }
}

type Selections = Readonly<Record<string, unknown>>;
const stale = 400;
const changed = 409;

export async function readyPlanned(bench: Bench) {
  const { compare } = bench;
  await start(bench);
  const there = await listing(bench);
  const good = await offer(bench);
  const other = await offer(bench);
  const second = await offer(bench, { priceAmount: "12.00" }, { price_amount: "12.00" });
  const large = await offer(bench, { quantityRequested: 9 }, { quantity_requested: 9 });
  const foreign = await offer(bench, {}, { product_id: product(cards.plain) });
  await bench.sync("marketplace");
  const item = id("inv", 800);
  await keep(bench, "checkout_supply_items", {
    item_id: item,
    account_id: accounts[seller],
    catalog_catalog_item_id: card(cards.whole),
    product_id: product(cards.whole),
    selected_options: raw,
    storage_location_id: id("loc", 1),
    total_quantity: 5,
    updated_at: ago(day),
  });
  const sold = await put(bench, forOffer(good, there));
  const lot = await put(bench, { quantity: 4, ...atPrice("4.50") });
  const loose = await put(bench, forOffer(other, null));

  const plan = async (name: string, selections: unknown, status = 200) => {
    const { native } = await compare.same(name, status, ask(bench, { selections }));
    return native.json<Told>().readiness;
  };
  const target = (offerId: unknown, feeQuoteFingerprint: unknown = fingerprint) => ({ offerId, feeQuoteFingerprint });
  const matched = (...productOffers: unknown[]) => ({ lineId: lot, productOffers });
  const forSale = { inventoryItemId: item, priceAmount: "4.50", priceCurrencyCode: "USD" };
  const listedAs = (change: Selections = {}) => ({ lineId: lot, fallbackListing: { ...forSale, ...change } });
  const first = await plan("one offer", { lines: [chosen(sold)] });
  expected(bench, "one offer", first.includedLineIds.join(), sold);
  const plans: readonly (readonly [string, Selections])[] = [
    ["the same again", { lines: [chosen(sold)] }],
    ["nothing", {}],
    ["no lines", { lines: [], more: 1 }],
    ["an offer without its terms", { lines: [chosen(sold, { selectedOfferFeeQuoteFingerprint: " " })] }],
    ["an offer without a listing", { lines: [chosen(sold), chosen(loose)] }],
    ["offers for many", { lines: [chosen(sold), matched(target(second), target(good))] }],
    ["an offer twice", { lines: [matched(target(second), target(` ${second} `, "other"))] }],
    ["an offer for too many", { lines: [matched(target(large))] }],
    ["an offer for another product", { lines: [matched(target(foreign))] }],
    ["an offer nobody made", { lines: [matched(target("off_none"), target(""))] }],
    ["a matched offer without terms", { lines: [matched(target(second, ""))] }],
    ["a listing", { lines: [listedAs()] }],
    ["a listing of some", { lines: [listedAs({ quantityCap: " 2 " })] }],
    ["a listing of too many", { lines: [listedAs({ quantityCap: "99" })] }],
    ["a listing of none", { lines: [listedAs({ quantityCap: "0" })] }],
    ["a listing of a part", { lines: [listedAs({ quantityCap: "1.5" })] }],
    ["a listing in other digits", { lines: [listedAs({ quantityCap: "0x2" })] }],
    ["a listing without a price", { lines: [listedAs({ priceAmount: "" })] }],
    ["a listing of other stock", { lines: [listedAs({ inventoryItemId: "x" })] }],
    ["an offer and a listing for the rest", { lines: [chosen(sold), { ...matched(target(second)), ...listedAs() }] }],
    ["some offers", { bulkOfferIds: [good, " "], lines: [chosen(sold), listedAs()] }],
    ["offers of no line", { bulkOfferIds: ["off_none"], lines: [chosen(sold)] }],
    ["a line twice", { lines: [chosen(sold, { selectedOfferFeeQuoteFingerprint: "" }), chosen(sold)] }],
  ];
  for (const [name, selections] of plans) await plan(name, selections);
  for (const [name, selections] of [
    ["null", null],
    ["a list", []],
    ["a text", "all"],
    ["lines that are none", { lines: {} }],
    ["a line that is a text", { lines: [sold] }],
    ["a line by a number", { lines: [{ lineId: 1 }] }],
    ["a line by null", { lines: [{ lineId: null }] }],
    ["offers that are none", { lines: [{ productOffers: null }] }],
    ["a listing that is a text", { lines: [{ fallbackListing: "all" }] }],
    ["bulk offers by numbers", { bulkOfferIds: [1] }],
  ] as const)
    await plan(`selections that are ${name}`, selections, 400);
  await stored(bench, "the reviews");

  // A review is read again as long as the list is as it was.
  const entry = { readinessSnapshotId: first.snapshotId, readinessSourceRevision: first.sourceRevision };
  const again = (name: string, body: Selections, status = 200) => compare.same(name, status, ask(bench, body));
  await again("the review", entry);
  await again("the review and a confirmation nobody prepared", { ...entry, confirmationId: "slc_none" });
  await again("a review by a list", { ...entry, readinessSnapshotId: [first.snapshotId] });
  await compare.alone("the review at the back", "native", ask(bench, entry), "back", 200);
  for (const [name, body] of [
    ["another revision", { ...entry, readinessSourceRevision: "slr_0" }],
    ["no revision", { readinessSnapshotId: first.snapshotId }],
    ["no review", { readinessSourceRevision: first.sourceRevision }],
    ["nulls", { readinessSnapshotId: null, readinessSourceRevision: null }],
    ["a review nobody made", { ...entry, readinessSnapshotId: "slrp_none" }],
  ] as const)
    await again(`a review by ${name}`, body, stale);
  await compare.same("a review of another", stale, ask(bench, entry, "owner"));
  await inCheckout(bench, "UPDATE checkout_sell_list_line_pages SET quantity = 2 WHERE line_id = $1", [lot]);
  await again("a review of a list that changed", entry, stale);
}

export async function readyPrepared(bench: Bench) {
  const { compare } = bench;
  await setUpOnce(bench);
  const { entry, lineId, selections } = await entered(bench);
  const judge = async (name: string, body: Selections, status = 200) => {
    const { native } = await compare.same(name, status, ask(bench, body));
    return native.json<Told>();
  };
  const whole = { ...entry, ...ships };
  for (const [name, confirmationId] of [
    ["with a space", "a b"],
    ["that is too long", "x".repeat(129)],
    ["in other letters", "\u00e9"],
    ["that is a list", ["slc 1"]],
  ] as const)
    await judge(`a confirmation ${name}`, { ...whole, confirmationId }, 400);
  const unready = async (name: string, body: Selections, right: string) => {
    const { error } = await judge(name, { ...body, confirmationId: "slc_unready" }, 400);
    expected(bench, name, `${error?.code} ${error?.reasons?.join(" ")}`, `checkout_seller_not_ready ${right}`);
  };
  const unshipped = "ship-from-not-ready label-not-ready provider-not-ready seller-evidence-stale";
  await unready("a seller who says nothing", entry, unshipped);
  await unready("a seller with another label", { ...whole, label: { preference: "prepaid-label" } }, unshipped);
  // Whether they can be paid is part of a review, so each has one of its own.
  const reviewedNow = async (name: string) => {
    const { readiness } = await judge(name, { selections });
    return {
      ...ships,
      entryReadinessSnapshotId: readiness.snapshotId,
      entryReadinessSourceRevision: readiness.sourceRevision,
    };
  };
  await inCheckout(bench, `UPDATE ${payouts} SET status = 'restricted'`);
  await judge("a payout that ended since", { ...whole, confirmationId: "slc_unready" }, stale);
  const restricted = await reviewedNow("a review by a seller who cannot be paid");
  await unready("a seller who cannot be paid", restricted, "payout-setup-required");
  await inCheckout(bench, `DELETE FROM ${payouts}`);
  const unpaid = await reviewedNow("a review by a seller who never set a payout up");
  await unready("a seller who never set a payout up", unpaid, "payout-setup-required");
  await keep(bench, payouts, { account_id: accounts[seller], status: "ready", updated_at: ago(day) });
  const mine = { ...whole, confirmationId: "slc_mine" };
  await judge("another revision", { ...mine, entryReadinessSourceRevision: "slr_0" }, stale);
  await judge("a review nobody made", { ...mine, entryReadinessSnapshotId: "slrp_none" }, stale);
  await judge("a confirmation without a review", { ...ships, confirmationId: "slc_alone" });
  await judge("a review without a confirmation", whole);
  const none = `event_type = '${prepared}'`;
  expected(bench, "what is prepared", await count(bench, none), 0);

  const { readiness } = await judge("what is confirmed", mine);
  expected(bench, "what is confirmed", readiness.sellerReadiness.status, "ready");
  await stored(bench, "what a confirmation is made of");
  await judge("the same again", mine);
  await compare.alone("the same at the back", "native", ask(bench, mine), "back", 200);
  await judge("what was entered with", { confirmationId: "slc_mine" });
  await judge("the same with another place", { ...mine, shipFrom: { ...kept.origin, city: "Dallas" } }, changed);
  await judge("the same without a label", { ...mine, label: undefined }, changed);
  const of = { readinessSnapshotId: entry.entryReadinessSnapshotId, confirmationId: "slc_mine" };
  await judge("the review it was entered with", { ...of, readinessSourceRevision: entry.entryReadinessSourceRevision });
  await judge("the review at another revision", { ...of, readinessSourceRevision: "slr_0" }, stale);
  expected(bench, "what is prepared once", await count(bench, none), 1);

  // The terms are kept, whatever becomes of the offer. The list is not.
  await inCheckout(bench, "UPDATE checkout_sell_offer_pages SET status = 'withdrawn'");
  await judge("an offer that is gone since", mine);
  await put(bench, atPrice("4.50"));
  await judge("a list with one line more", mine, changed);
  await judge("the review of a list with one line more", { ...of, readinessSourceRevision: "slr_0" }, stale);
  await judge("a list that is not the one reviewed", { ...whole, confirmationId: "slc_later" }, stale);

  // What the page of a list shows and its events do not say.
  const later = await entered(bench);
  expected(bench, "another line", later.lineId === lineId, false);
  await inCheckout(bench, "UPDATE checkout_sell_list_line_pages SET item_subtitle = 'Shown'");
  await judge("a list that shows what nobody said", { ...later.entry, ...ships, confirmationId: "slc_shown" }, changed);
}

/** Stored data nobody writes. */
export async function readyDamaged(bench: Bench) {
  await setUpOnce(bench);
  const { entry } = await entered(bench);
  const mine = { ...entry, ...ships, confirmationId: "slc_damaged" };
  await bench.compare.same("what is confirmed", 200, ask(bench, mine));
  const read = {
    readinessSnapshotId: entry.entryReadinessSnapshotId,
    readinessSourceRevision: entry.entryReadinessSourceRevision,
  };
  const damages = [
    ["of another kind", "event_type", "'checkout.sell-list.other'"],
    ["of another account", "for_account_id", `'${accounts.owner}'`],
    ["with more", "payload", "payload || '{\"more\": 1}'"],
    ["without a hash", "payload", "payload - 'integrityHash'"],
    ["with another hash", "payload", 'payload || \'{"integrityHash": "0"}\''],
  ] as const;
  for (const [what, kind, id, status, body] of [
    ["a review", reviewed, "payload -> 'readiness' ->> 'snapshotId'", stale, read],
    ["a preparation", prepared, "payload ->> 'confirmationId'", changed, mine],
  ] as const) {
    const named = kind === reviewed ? read.readinessSnapshotId : mine.confirmationId;
    await inCheckout(
      bench,
      `CREATE TABLE parity_kept AS SELECT * FROM event_store_events WHERE event_type = '${kind}' AND ${id} = '${named}'`,
    );
    for (const [name, column, value] of damages) {
      const set = (to: string) =>
        inCheckout(
          bench,
          `UPDATE event_store_events e SET ${column} = ${to} FROM parity_kept k WHERE k.event_id = e.event_id`,
        );
      await set(value.replace(/\bpayload\b/gu, "k.payload"));
      await bench.compare.same(`${what} ${name}`, status, ask(bench, body));
      await set(`k.${column}`);
    }
    await inCheckout(bench, "DROP TABLE parity_kept");
    await bench.compare.same(`${what} as it was`, 200, ask(bench, body));
  }
}

const reviews = (bench: Bench) => count(bench, `event_type = '${reviewed}'`);
const once = async (bench: Bench, name: string, answers: readonly Answer[], before: number) => {
  const named = new Set(answers.map((answer) => answer.json<{ readiness: Readiness }>().readiness.snapshotId));
  expected(bench, `${name}, the review`, named.size, 1);
  expected(bench, `${name}, what is stored`, (await reviews(bench)) - before, 1);
};

/** One selection many times is one review, whichever host is asked, and one confirmation is prepared once. */
export async function readyCrowds(bench: Bench) {
  await setUpOnce(bench);
  const { selections } = await oneOffer(bench);
  const before = await reviews(bench);
  const all = times(() => ask(bench, { selections }));
  const name = "one review many times";
  const answers = await atOnce(bench, name, [200], all);
  await once(bench, name, answers, before);
  const { snapshotId, sourceRevision } = answers[0]!.json<Told>().readiness;
  const entry = { entryReadinessSnapshotId: snapshotId, entryReadinessSourceRevision: sourceRevision };
  const mine = { ...entry, ...ships, confirmationId: "slc_crowd" };
  await atOnce(
    bench,
    "one confirmation many times",
    [200],
    times(() => ask(bench, mine)),
  );
  const named = `event_type = '${prepared}' AND payload ->> 'confirmationId' = 'slc_crowd'`;
  expected(bench, "what is prepared of many", await count(bench, named), 1);
}

/** The host dies before a review is stored, or as it is, and the caller asks again. */
export async function readyFailures(bench: Bench) {
  for (const isStored of [false, true]) {
    const { selections } = await oneOffer(bench);
    const name = `${isStored ? "as" : "before"} a review is stored`;
    const before = await reviews(bench);
    const mine = ask(bench, { selections });
    await strike(bench, "checkout", name, mine, isStored ? committing(reviewed) : inserted(reviewed), isStored);
    expected(bench, name, (await reviews(bench)) - before, Number(isStored));
    const answers: Answer[] = [];
    for (const door of ["front", "back"] as const)
      answers.push(await bench.compare.alone(`${name}, again`, "native", mine, door, 200));
    await once(bench, name, answers, before);
  }
}
