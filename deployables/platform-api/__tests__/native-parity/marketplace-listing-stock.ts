import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as identity from "./identity-attempts";
import { policy, policyKey, rules } from "./marketplace-fixtures";
import { contextOf, type Told } from "./marketplace-histories";
import * as own from "./marketplace-listing-changes";
import {
  account,
  done,
  elsewhere,
  listed,
  named,
  onSale,
  pausedFor,
  post,
  seller,
  sha,
  slab,
} from "./marketplace-listing-changes";
import { catalogTold, everywhere, inForce, unheard, untold, whileUntold } from "./marketplace-offer-changes";
import { held, schedule } from "./marketplace-previews";
import { all, availability } from "./marketplace-reads";
import { broken } from "./marketplace-review-states";
import { align, attempt, context, doors, events, last, refused, storing, whyNot } from "./marketplace-review-told";
import { changed, prepare } from "./marketplace-seller-settings";
import { card, cards, listing, place, product, raw, type Row } from "./marketplace-words";
import * as outside from "./marketplace-elsewhere";
import * as strikes from "./marketplace-strikes";
import { slowly } from "./slow-commits";

const [quantity, publish] = ["quantity-cap", "publish"] as const;
const [set, published] = ["quantity-cap-updated", "published"] as const;
const [no, noStock, tooMany, stale, unnamed, taken] = [
  "listing_command_rejected",
  "inventory_item_not_found",
  "listing_quantity_exceeds_stock",
  "fee_quote_stale",
  "invalid_attempt",
  "attempt_conflict",
] as const;
const conflict = { status: 409 } as const;
/** What a listing needs to go on sale. */
const measured = {
  productMeasureSnapshot: {
    catalogItemId: card(cards.whole),
    productId: product(cards.whole),
    selectedOptions: raw,
    measureVersion: "1",
    ...{ unitLengthInches: 3.5, unitWidthInches: 2.5, unitHeightInches: 0.02, unitWeightOunces: 0.07 },
    physicalFlags: [],
    stackBehavior: "stackable-thickness",
    source: "profile",
    confidence: "measured",
  },
} as const;

export const itemOf = (one: string) => one.replace("lst_", "inv_");
let holds = 7_000;
/** A listing of five, of an item of its own with this many in stock, some of them held. */
export async function stocked(bench: Bench, total: number, told: readonly Told[] = [], change: Row = {}, taken = 0) {
  const one = await listed(bench, told, { ...measured, ...change });
  const hold = id("hld", (holds += 1));
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    await insert(db, "marketplace_supply_items", {
      item_id: itemOf(one),
      account_id: account,
      catalog_catalog_item_id: card(cards.whole),
      product_id: product(cards.whole),
      selected_options: JSON.stringify(raw),
      storage_location_id: place(4),
      total_quantity: total,
    });
    if (taken > 0)
      await insert(db, "marketplace_supply_holds", {
        hold_id: hold,
        account_id: account,
        item_id: itemOf(one),
        quantity: taken,
        status: "active",
      });
  }
  return one;
}

/** The standard terms are in force and nothing is asked of a listing's evidence. Tells the fee at the price of all. */
export async function begin(bench: Bench, evidence: unknown = null): Promise<string> {
  await held(bench, [schedule(1)]);
  await inForce(bench, policyKey, evidence);
  const ask = bench.at(`${all}/preview`, seller, { method: "POST", body: { priceAmount: "25.00" } });
  const { native } = await bench.compare.same("the fee of the price", 200, ask);
  return native.json<{ fee_quote_fingerprint: string }>().fee_quote_fingerprint;
}
const of = (quantityCap: unknown, feeQuoteFingerprint: string | null = null, more: Row = {}) =>
  named({ quantityCap, feeQuoteFingerprint, ...more });

export async function stockCallers(bench: Bench) {
  const one = await stocked(bench, 5);
  await everyCaller(
    bench,
    "listings.manage",
    [quantity, publish].map((step) => ["POST", `${all}/${one}/${step}`, 400] as const),
  );
}

/** Nothing is stored for what cannot be, and what is wrong first is told first. */
export async function stockRefusals(bench: Bench) {
  const { compare, at } = bench;
  const fee = await begin(bench);
  const one = await stocked(bench, 9, [onSale]);
  const draft = await stocked(bench, 9);
  const gone = await stocked(bench, 9, [own.withdrawn]);
  const paused = await stocked(bench, 6, [onSale, pausedFor("seller")]);
  const nowhere = await listed(bench, [onSale], measured);
  const single = await listed(bench, [], elsewhere);
  const unpriced = await stocked(bench, 9, [], { priceAmount: null, priceCurrencyCode: null, feeLocks: [] });
  const sold = await stocked(bench, 9, [onSale, pausedFor("quantity-sold")]);
  const unmeasured = await stocked(bench, 9, [], { productMeasureSnapshot: null });
  const unnumbered = await stocked(bench, 9, [], slab);
  const foreign = await listed(bench, [], { accountId: accounts.owner });
  const bodies = [undefined, "", "{", "[]", "7", '"text"', "null", '{"quantityCap":3'] as const;
  await storing(bench, "changes that are refused", 0, async () => {
    for (const step of [quantity, publish]) {
      const good = () => (step === quantity ? of(3) : named());
      for (const body of bodies)
        await refused(bench, `${step} of ${body}`, whyNot(body, unnamed), post(bench, one, step, body));
      const short = { ...good(), idempotencyKey: "short" };
      for (const other of ["lst%20x", "x".repeat(1_025), "%20", "lst%2Fx"]) {
        const ask = post(bench, other, step, short);
        await refused(bench, `${step} of ${other.slice(0, 20)}`, "listing_request_id_invalid", ask);
      }
      for (const other of [foreign, listing(999), `${one}x`])
        await refused(bench, `${step} of ${other}`, "listing_not_found", post(bench, other, step, good()), {
          status: 404,
        });
      await refused(bench, `${step} under a short name`, unnamed, post(bench, one, step, short));
      const hashed = { ...good(), requestHash: "0".repeat(64) };
      await refused(bench, `${step} with another hash`, taken, post(bench, one, step, hashed), conflict);
      await refused(bench, `${step} of one for a channel`, no, post(bench, single, step, good()));
      await refused(bench, `${step} of one without a price`, no, post(bench, unpriced, step, good()));
      await refused(bench, `${step} of one that is gone`, no, post(bench, gone, step, good()));
    }
    for (const where of [one, draft])
      for (const [n, body] of [
        ...[0, -1, 1.5, "ten", "", false, [], [1, 2], {}, "1e999", 5.5].map((cap) => of(cap, fee)),
        named({ feeQuoteFingerprint: fee }),
        ...[{ maxUnitsPerOrder: 4 }, { maxUnitsPerDay: 0 }, { maxUnitsPerOrder: 3, maxUnitsPerDay: 2 }].map(
          (purchaseLimits) => of(3, null, { purchaseLimits }),
        ),
      ].entries())
        await refused(bench, `a quantity that is none ${n}`, no, post(bench, where, quantity, body));
    const silent = { toString: 1, valueOf: 1 };
    await compare.same("a quantity that says nothing", 500, post(bench, one, quantity, of(silent)));
    // More than a page can hold, and the fee is looked at before that and before the stock.
    for (const where of [one, draft])
      await refused(bench, "more than can be offered", no, post(bench, where, quantity, of(2_147_483_648, fee)));
    const most = post(bench, one, quantity, of(2_147_483_648, "other"));
    await refused(bench, "more than can be offered at a fee nobody saw", stale, most, conflict);
    for (const [n, shown] of [undefined, null, "", "other", ` ${fee}`, 7].entries())
      for (const where of [one, draft, paused, sold]) {
        const ask = post(bench, where, quantity, named({ quantityCap: 99, feeQuoteFingerprint: shown }));
        await refused(bench, `units at a fee nobody saw ${n}`, stale, ask, conflict);
      }
    for (const where of [one, sold])
      await refused(bench, "more than there is", tooMany, post(bench, where, quantity, of(10, fee)));
    await refused(bench, "more than there is of one paused", tooMany, post(bench, paused, quantity, of(7, fee)));
    await refused(bench, "fewer of an item nobody has", noStock, post(bench, nowhere, quantity, of(3)));
    await refused(
      bench,
      "one that sold, on sale",
      "listing_quantity_sold",
      post(bench, sold, publish, named()),
      conflict,
    );
    await refused(bench, "one nobody measured, on sale", no, post(bench, unmeasured, publish, named()));
    const code = "listing_certification_number_required";
    await refused(
      bench,
      "a slab without its number, on sale",
      code,
      post(bench, unnumbered, publish, named()),
      conflict,
    );
  });
  await align(bench);
  // What is asked of its evidence stays with a listing that does not go on sale after all.
  await storing(bench, "listings that go on sale in vain", 2, async () => {
    await refused(bench, "one on sale, on sale", no, post(bench, one, publish, named()));
    await refused(bench, "one of an item nobody has, on sale", noStock, post(bench, nowhere, publish, named()));
  });
  await align(bench);
  await bench.sync();
  await compare.same("the seller's listings are as they were", 200, at(all, seller));
}

/** How many units a listing offers, set at one host and at the other. */
export async function quantitiesSet(bench: Bench) {
  const { compare } = bench;
  const fee = await begin(bench);
  for (const [here, there] of doors) {
    const by = (name: string) => `${name}, ${here}`;
    const put = (one: string, body: Row) => post(bench, one, quantity, body);
    // A draft may offer what is not there yet.
    const draft = await listed(bench, [], measured);
    const first = put(draft, of("9", fee));
    await changed(bench, by("four more"), 1, first, done(draft, 2, set), here);
    const other = put(draft, { ...(first.body as Row), quantityCap: 8 });
    await refused(bench, by("the name of four more for three"), taken, other, { status: 409, door: there });
    const fewer = of(4, null, { purchaseLimits: { max_units_per_order: "4" } });
    await changed(bench, by("five fewer"), 1, put(draft, fewer), done(draft, 3, set), there);
    await changed(bench, by("as many as there are"), 0, put(draft, of([4], fee)), done(draft, 3, set), here);
    const lifted = of(4, null, { purchaseLimits: {} });
    await changed(bench, by("as many without limits"), 1, put(draft, lifted), done(draft, 4, set), here);
    await changed(bench, by("all there is of nothing"), 1, put(draft, of(null)), done(draft, 5, set), there);
    await changed(bench, by("all there is once more"), 0, put(draft, of(null)), done(draft, 5, set), here);
    await changed(bench, by("no longer all"), 1, put(draft, of(4)), done(draft, 6, set), there);

    const one = await stocked(bench, 10, [onSale], {}, 2);
    await changed(bench, by("three more on sale"), 3, put(one, of(8, fee)), done(one, 3, set), here);
    await changed(bench, by("one fewer on sale"), 2, put(one, of(7)), done(one, 4, set), there);
    const beside = await listed(bench, [], { ...measured, inventoryItemId: itemOf(one) });
    await changed(bench, by("one beside it"), 1, put(beside, of(1)), done(beside, 2, set), there);
    await changed(
      bench,
      by("one beside it on sale"),
      4,
      post(bench, beside, publish, named()),
      done(beside, 4, published),
    );
    await storing(bench, by("more than the other leaves"), 0, async () => {
      for (const where of [one, beside])
        await refused(bench, by(`${where} takes too many`), tooMany, put(where, of(8, fee)), { door: there });
    });
    await align(bench);
    await changed(bench, by("all the other leaves"), 2, put(one, of(null)), done(one, 5, set), here);
    await changed(bench, by("two fewer"), 2, put(one, of(5)), done(one, 6, set), there);
    await changed(bench, by("the rest"), 2, put(beside, of(null, fee)), done(beside, 5, set), here);

    const page = `${all}/${beside}`;
    const read = after(bench, page, { [context]: await last(bench) }, seller);
    await compare.same(by("a quantity before its page"), 503, read);
    await bench.sync();
    await compare.same(by("a quantity at last"), 200, read);

    const paused = await stocked(bench, 6, [onSale, pausedFor("inventory-capacity")]);
    await changed(bench, by("one more of one paused"), 1, put(paused, of(6, fee)), done(paused, 4, set), here);
    // One that waits for photos is for sale on its seller's channels, so its units count as those on sale do.
    const waiting = await stocked(bench, 6, [onSale, pausedFor("photos-missing")]);
    await changed(
      bench,
      by("one more of one without photos"),
      3,
      put(waiting, of(6, fee)),
      done(waiting, 4, set),
      there,
    );
    const next = await listed(bench, [onSale], { ...measured, inventoryItemId: itemOf(waiting) });
    await storing(bench, by("more than one without photos leaves"), 0, async () => {
      for (const [one, body] of [
        [waiting, of(7, fee)],
        [next, of(null)],
      ] as const)
        await refused(bench, by(`${one} takes too many without photos`), tooMany, put(one, body), { door: here });
    });
    await align(bench);
    await changed(bench, by("five fewer of it"), 2, put(waiting, of(1)), done(waiting, 5, set), here);
    await changed(bench, by("all it leaves"), 3, put(next, of(null)), done(next, 3, set), there);
    // Fewer than were on sale need not all be there.
    const partly = await stocked(bench, 1, [onSale]);
    await changed(bench, by("fewer of one partly sold"), 3, put(partly, of(3)), done(partly, 3, set), there);
  }
  // The highest price, and one that is less than its fee.
  for (const [priceAmount, reason, status] of [
    ["9999999999.99", stale, 409],
    ["0.01", "listing_price_below_fee", 400],
  ] as const) {
    const one = await listed(bench, [], { priceAmount });
    await refused(bench, `more at ${priceAmount}`, reason, post(bench, one, quantity, of(6, fee)), { status });
  }
  await align(bench);
  await bench.sync();
}

/** Listings that sold all they offered. A new quantity puts them back on sale, or says what they wait for. */
export async function soldAndMore(bench: Bench) {
  const sold = (more: Row = {}): readonly Told[] => [onSale, pausedFor("quantity-sold", more)];
  const strict = policy(rules);
  const away = (step: "disable" | "enable") =>
    bench.at(`${availability}/${step}`, seller, {
      method: "POST",
      body: named(step === "disable" ? { reasonCategory: "travel" } : {}),
    });
  let fee = await begin(bench);
  for (const [n, [name, told, change, count, version]] of (
    [
      ["by orders alone", sold(), {}, 6, 7],
      ["and was paused by its seller", sold({ reasonBeforeSold: "seller" }), {}, 4, 5],
      ["and waited for photos", sold({ reasonBeforeSold: "photos-missing" }), {}, 4, 5],
      ["and has no currency", sold(), { priceCurrencyCode: null }, 5, 6],
      ["and was never measured", sold(), { productMeasureSnapshot: null }, 5, 6],
      ["and is a slab without its number", sold(), slab, 5, 6],
    ] as const satisfies readonly (readonly [string, readonly Told[], Row, number, number])[]
  ).entries()) {
    const one = await stocked(bench, 5, told, change);
    const ask = post(bench, one, quantity, of(5, fee));
    await changed(bench, `more of one that sold ${name}`, count, ask, done(one, version, set), doors[n % 2]![0]);
  }
  // It is off sale for another reason, so what is beside it is not counted.
  const beside = await stocked(bench, 5, [onSale]);
  const many = await listed(bench, sold({ reasonBeforeSold: "policy-input-missing" }), {
    ...measured,
    inventoryItemId: itemOf(beside),
  });
  await changed(bench, "more beside another", 4, post(bench, many, quantity, of(5, fee)), done(many, 5, set));
  const waits = await listed(bench, sold(), { ...measured, inventoryItemId: itemOf(beside) });
  const unseen = await listed(bench, sold({ reasonBeforeSold: "photos-missing" }), {
    ...measured,
    inventoryItemId: itemOf(beside),
  });
  await storing(bench, "one more beside another", 0, async () => {
    for (const one of [waits, unseen])
      await refused(bench, `one more beside another of ${one}`, tooMany, post(bench, one, quantity, of(1, fee)));
  });
  await align(bench);
  const rest = await stocked(bench, 3, sold(), {}, 1);
  await changed(
    bench,
    "all there is of one that sold",
    6,
    post(bench, rest, quantity, of(null, fee)),
    done(rest, 7, set),
  );

  await changed(bench, "a seller who leaves", 1, away("disable"));
  const left = await stocked(bench, 5, sold());
  await changed(bench, "more while away", 5, post(bench, left, quantity, of(2, fee)), done(left, 6, set), "back");
  await changed(bench, "a seller who is back", 1, away("enable"));
  fee = await begin(bench, strict);
  const bare = await stocked(bench, 5, sold());
  await changed(bench, "more without photos", 5, post(bench, bare, quantity, of(2, fee)), done(bare, 6, set), "front");
  await begin(bench);
  await bench.sync();
}

/** Listings that go on sale, for the first time and again. */
export async function putOnSale(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const go = (one: string, more: Row = {}) => post(bench, one, publish, named(more));
  for (const [here, there] of doors) {
    const by = (name: string) => `${name}, ${here}`;
    const draft = await stocked(bench, 7, [], {}, 2);
    const first = go(draft, { feeQuoteFingerprint: 7 });
    await changed(bench, by("a draft"), 4, first, done(draft, 3, published), here);
    await changed(bench, by("the end of one on sale"), 1, post(bench, draft, "pause", named()), {}, there);
    await changed(bench, by("the draft, as it was told"), 0, first, done(draft, 3, published), there);
    await changed(bench, by("one that was paused"), 3, go(draft), done(draft, 6, published), there);

    const short = await stocked(bench, 4);
    const follows = await stocked(bench, 1, [], { followsStock: true });
    const partly = await stocked(bench, 1, [onSale, pausedFor("policy-input-missing")]);
    const waited = await stocked(bench, 5, [onSale, pausedFor("photos-missing")]);
    const none = await stocked(bench, 1, [onSale, pausedFor("seller")], {}, 1);
    const beside = await listed(bench, [onSale, pausedFor("seller")], { ...measured, inventoryItemId: itemOf(draft) });
    const gone = await listed(bench, [], measured);
    await changed(bench, by("one that offers what there is"), 4, go(follows), done(follows, 3, published), here);
    await changed(bench, by("one that is partly sold"), 4, go(partly), done(partly, 5, published), there);
    await changed(bench, by("one that waited for photos"), 4, go(waited), done(waited, 5, published), here);
    await storing(bench, by("listings nobody has the stock for"), 4, async () => {
      for (const [one, reason] of [
        [short, tooMany],
        [none, tooMany],
        [beside, tooMany],
        [gone, noStock],
      ] as const)
        await refused(bench, by(`${reason} for ${one}`), reason, go(one), { door: there });
    });
    await align(bench);
    // It goes on sale once there are fewer of it, under the same name.
    const again = go(short);
    await refused(bench, by("one more than there is"), tooMany, again, { door: here });
    await align(bench);
    const fewer = post(bench, short, quantity, of(4));
    await changed(bench, by("one fewer"), 1, fewer, done(short, 4, set), there);
    await changed(bench, by("all of it"), 4, again, done(short, 6, published), here);
  }
  await begin(bench, policy(rules));
  for (const [n, change] of [{}, { evidence: null }, slab].entries()) {
    const number = { gradedCard: { ...slab.gradedCard, certificationNumber: "12345678" } };
    const one = await stocked(bench, 9, [], change === slab ? { ...slab, ...number } : change);
    const name = `one without its photos ${n}`;
    await storing(bench, name, 1, () => refused(bench, name, "listing_evidence_incomplete", go(one), conflict));
    await align(bench);
    await bench.sync();
    await compare.same(`${name}, afterwards`, 200, bench.at(`${all}/${one}`, seller));
  }
  await begin(bench);
  await bench.sync();
}

/** An item that may still sell in an eBay listing does not go on sale, and nothing is stored of the attempt. */
export async function stockElsewhere(bench: Bench) {
  const fee = await begin(bench);
  const go = (one: string) => post(bench, one, publish, named());
  const [lent, unsure] = ["listing_listed_elsewhere", "listing_outside_check_unavailable"] as const;
  for (const [here, there] of doors) {
    const by = (name: string) => `${name}, ${here}`;
    const mine = await stocked(bench, 5);
    await outside.added(bench, itemOf(mine));
    const unnumbered = await stocked(bench, 9, [], slab);
    const unpriced = await stocked(bench, 9, [], { priceAmount: null, priceCurrencyCode: null, feeLocks: [] });
    const unmeasured = await stocked(bench, 9, [], { productMeasureSnapshot: null });
    const absent = await listed(bench, [], measured);
    for (const one of [unnumbered, unpriced, unmeasured, absent]) await outside.added(bench, itemOf(one));
    const sold = await stocked(bench, 9, [onSale, pausedFor("quantity-sold")]);
    await outside.added(bench, itemOf(sold));
    const ask = go(mine);
    await storing(bench, by("items that may sell elsewhere"), 0, async () => {
      for (const door of [here, there])
        await refused(bench, by(`one that may sell elsewhere at the ${door}`), lent, ask, { ...conflict, door });
      for (const [name, one] of Object.entries({ unnumbered, unpriced, unmeasured, absent }))
        await refused(bench, by(`one that may sell elsewhere and is ${name}`), lent, go(one), {
          ...conflict,
          door: there,
        });
      const code = "listing_quantity_sold";
      await refused(bench, by("one that sold here and may elsewhere"), code, go(sold), { ...conflict, door: here });
      await outside.silent(bench, async () => {
        for (const door of [here, there])
          await refused(bench, by(`one nobody can say it of at the ${door}`), unsure, ask, { status: 503, door });
      });
    });
    await align(bench);
    // The same request goes on sale once the seller has said that the eBay listing is over.
    await outside.confirmed(bench, itemOf(mine));
    await changed(bench, by("the same once it is confirmed"), 4, ask, done(mine, 3, published), there);

    // An eBay listing that is managed here holds nothing back. One whose orders alone are counted does.
    const managed = await stocked(bench, 5);
    const counted = await stocked(bench, 5);
    const others = await stocked(bench, 5);
    const byAnother = await stocked(bench, 5);
    for (const one of [managed, counted, byAnother]) await outside.added(bench, itemOf(one));
    await outside.linked(bench, itemOf(managed));
    await outside.linked(bench, itemOf(counted), "added");
    await outside.linked(bench, itemOf(byAnother), "", { account_id: accounts.owner });
    await outside.added(bench, itemOf(others), { account_id: accounts.owner });
    for (const [name, one] of Object.entries({ managed, others }))
      await changed(bench, by(`an item, ${name}`), 4, go(one), done(one, 3, published), here);
    await storing(bench, by("items that are not managed"), 0, async () => {
      for (const [name, one] of Object.entries({ counted, byAnother }))
        await refused(bench, by(`an item, ${name}`), lent, go(one), { ...conflict, door: here });
    });
    await align(bench);
    // How many a listing on sale offers is not for Channels to say. A new quantity puts one that sold back on sale.
    const offered = await stocked(bench, 9, [onSale]);
    await outside.added(bench, itemOf(offered));
    const fewer = post(bench, offered, quantity, of(3));
    await changed(bench, by("fewer of one that may sell elsewhere"), 3, fewer, done(offered, 3, set), there);
    const before = (reasonBeforeSold: string) => [onSale, pausedFor("quantity-sold", { reasonBeforeSold })];
    const waiting = await stocked(bench, 9, before("policy-input-missing"));
    const parked = await stocked(bench, 9, before("seller"));
    for (const one of [waiting, parked]) await outside.added(bench, itemOf(one));
    const again = post(bench, sold, quantity, of(5, fee));
    await storing(bench, by("more of one that may sell elsewhere"), 0, async () => {
      for (const door of [here, there])
        await refused(bench, by(`more of it at the ${door}`), lent, again, { ...conflict, door });
      await refused(bench, by("more of one that waits"), lent, post(bench, waiting, quantity, of(5, fee)), {
        ...conflict,
        door: here,
      });
      await refused(bench, by("too many of it"), tooMany, post(bench, sold, quantity, of(10, fee)), { door: there });
      await outside.silent(bench, () =>
        refused(bench, by("more that nobody can say it of"), unsure, again, { status: 503, door: there }),
      );
    });
    await align(bench);
    const more = post(bench, parked, quantity, of(5, fee));
    await changed(bench, by("more of one its seller had paused"), 4, more, done(parked, 5, set), here);
    await outside.confirmed(bench, itemOf(sold));
    await changed(bench, by("more of it once it is confirmed"), 6, again, done(sold, 7, set), there);
  }
  await bench.sync();
}

/** What is asked of a listing may turn on what Catalog says of its card, which has to have arrived first. */
export async function stockUntold(bench: Bench) {
  const { compare } = bench;
  const [ofAll, , dear] = rules;
  const whole = card(cards.whole);
  const loading = "listing_item_details_loading";
  const go = (one: string) => post(bench, one, publish, named());
  const sold = () => stocked(bench, 5, [onSale, pausedFor("quantity-sold")]);
  await catalogTold(bench);
  let fee = await begin(bench, policy([dear]));
  const known = await stocked(bench, 5);
  // A rule that is met already asks for what it asks, whatever else may arrive.
  await whileUntold(bench, untold(whole)[0]!, () =>
    storing(bench, "a card a rule is for already", 1, () =>
      refused(bench, "a card a rule is for already", "listing_evidence_incomplete", go(known), conflict),
    ),
  );
  await align(bench);
  const [row] = (
    await bench.databases
      .on("native", context)
      .query<Row>(
        "SELECT blueprint_id, category_ids::text AS category_ids FROM marketplace_catalog_items WHERE catalog_item_id = $1",
        [whole],
      )
  ).rows;
  const said = (blueprint: unknown, categories: unknown) =>
    everywhere(
      bench,
      "UPDATE marketplace_catalog_items SET blueprint_id = $2, category_ids = $3::text::jsonb WHERE catalog_item_id = $1",
      [whole, blueprint, categories],
    );
  for (const [n, [blueprint, categories]] of [
    [null, row!.category_ids],
    [row!.blueprint_id, "[]"],
  ].entries()) {
    const [here, there] = doors[n]!;
    await said(blueprint, categories);
    for (const why of untold(whole)) {
      const by = (name: string) => `${name}, ${why[0]}, ${here}`;
      const one = await stocked(bench, 5);
      const [many, ask] = [await sold(), go(one)];
      await bench.sync();
      await whileUntold(bench, why, async () => {
        await storing(bench, by("one that goes on sale"), 0, async () => {
          for (const door of [here, there])
            await refused(bench, by(`one that goes on sale at the ${door}`), loading, ask, { ...conflict, door });
        });
        await align(bench);
        // One that is offered again says that it waits.
        await changed(
          bench,
          by("more of one that sold"),
          5,
          post(bench, many, quantity, of(2, fee)),
          done(many, 6, set),
          there,
        );
        await compare.same(by("what it lacks"), 200, bench.at(`${all}/${one}`, seller));
      });
      await changed(bench, by("the same once all is told"), 4, ask, done(one, 3, published), there);
    }
    await bench.sync();
    await catalogTold(bench);
  }
  const absent = await stocked(bench, 5);
  await whileUntold(bench, unheard(whole), () =>
    storing(bench, "a card nobody told of", 0, async () => {
      for (const door of doors[0]!)
        await refused(bench, `a card nobody told of, ${door}`, loading, go(absent), { ...conflict, door });
    }),
  );
  await align(bench);
  // What no rule for a Blueprint or a Category could change does not wait.
  const over = { ...(dear.selector as Row), priceBand: { minimumAmount: "30.00", maximumAmount: null } };
  for (const [name, asks, code] of [
    ["a rule for dearer cards", policy([{ ...dear, selector: over }]), null],
    ["a rule for all", policy([ofAll]), "listing_evidence_incomplete"],
  ] as const) {
    fee = await begin(bench, asks);
    const one = await stocked(bench, 5);
    await whileUntold(bench, untold(whole)[0]!, async () => {
      if (code === null) await changed(bench, name, 4, go(one), done(one, 3, published));
      else await storing(bench, name, 1, () => refused(bench, name, code, go(one), conflict));
    });
    await align(bench);
  }
  await said(row!.blueprint_id, row!.category_ids);
  await begin(bench);
  await bench.sync();
}

/** A name under which a form said what it would send is of that alone, at either host. */
export async function stockPrepared(bench: Bench) {
  await begin(bench);
  for (const [here, there] of doors)
    for (const [step, name, family, body, request, told, count] of [
      [
        quantity,
        "updateListingQuantityCap",
        "listing.update-quantity",
        { quantityCap: 3 },
        { purchaseLimits: null, quantityCap: 3 },
        [onSale],
        3,
      ],
      [publish, "publishListing", "listing.publish", {}, {}, [], 4],
    ] as const) {
      const by = (what: string) => `${step} ${what}, ${here}`;
      const [one, other] = [await stocked(bench, 9, told), await stocked(bench, 9, told)];
      const idempotencyKey = `${attempt()}_${name}`;
      const hash = sha({ listingId: one, ...request });
      await prepare(bench, idempotencyKey, "prepared", { hash, target: one, family, of: "listing" });
      const wrong = { status: 409, door: there };
      await storing(bench, by("that was not prepared"), 0, async () => {
        await refused(bench, by("of another"), taken, post(bench, other, step, { ...body, idempotencyKey }), wrong);
        for (const [at, as] of [
          [quantity, { quantityCap: 2 }],
          ["pause", {}],
        ] as const)
          await refused(bench, by(`taken for ${at}`), taken, post(bench, one, at, { ...as, idempotencyKey }), wrong);
      });
      const ask = post(bench, one, step, { ...body, idempotencyKey });
      await changed(bench, by("that was prepared"), count, ask, { id: one, version: 3 }, here);
    }
  await bench.sync();
}

/** Requests that rest on what a listing is are settled before that changes, and events nobody writes are not read. */
export async function stockDecidedOn(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const [typescript, native] = await Promise.all(sides.map((side) => own.storeOf(bench, side)));
  if (typescript!.incarnation !== native!.incarnation) compare.twins.pair(typescript!.incarnation, native!.incarnation);
  for (const [here] of doors)
    for (const [name, step, body, told, count] of [
      ["a quantity on sale", quantity, { quantityCap: 3 }, [onSale], 3],
      ["a quantity of a draft", quantity, { quantityCap: 3 }, [], 1],
      ["one that goes on sale", publish, {}, [], 4],
    ] as const) {
      const one = await stocked(bench, 9, told);
      const request = `a request before ${name}, ${here}`;
      const opening = await Promise.all(sides.map((side) => own.decide(bench, side, one, request)));
      const ask = post(bench, one, step, named(body));
      const lost = `${name} before anyone can say how a request ends, ${here}`;
      // What is asked of its evidence is kept whether or not a listing goes on sale.
      await storing(bench, lost, step === publish ? 1 : 0, () =>
        refused(bench, lost, "listing_changed", ask, { ...conflict, door: here }),
      );
      await align(bench);
      for (const open of opening) await open();
      await changed(bench, `${name} after a request, ${here}`, count, ask, {}, here);
      await own.settled(bench, request, "ABORTED");
    }
  const one = await stocked(bench, 9, [onSale]);
  await changed(bench, "a quantity before the damage", 3, post(bench, one, quantity, of(4)));
  const parked = "event_type = 'marketplace.listing.parked'";
  await broken(bench, "marketplace.listing.quantity-cap-updated", parked, async () => {
    for (const [step, body] of [
      [quantity, of(3)],
      [publish, named()],
    ] as const)
      await compare.same(`${step} after an event nobody writes`, 500, post(bench, one, step, body));
  });
  await align(bench);
  await bench.sync();
}

/** Somebody else changes a listing, or another of its item, between the read of a change and its write. */
export async function stockHeldUp(bench: Bench) {
  const { compare, databases } = bench;
  await begin(bench);
  type Hold = (client: PgPoolClient, side: Side) => Promise<unknown>;
  const append =
    (streamId: string, expectedVersion: number, eventType: string, payload: Row): Hold =>
    (client, side) => {
      const store = createPostgresEventStore({ pool: databases.on(side, context) });
      return store.appendToStreamsInTransaction(client, [
        { streamId, expectedVersion, context: contextOf(account), events: [{ eventType, payload }] },
      ] as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1]);
    };
  const behind = async (
    name: string,
    hold: Hold,
    count: number,
    ask: Ask,
    version: number,
    streams: readonly string[],
  ) => {
    await storing(bench, name, count, () =>
      identity.blocking(
        bench,
        hold,
        async (release) => {
          const asked = compare.ask(ask);
          await identity.waiting(bench, context);
          await release();
          const answers = await asked;
          for (const side of sides) {
            const { status, text } = answers[side];
            const is = status === 200 ? answers[side].json<Row>().version : text;
            compare.note(`${name}, ${side}`, is === version ? null : `is told ${status} and ${String(is)}`);
          }
          compare.note(name, compare.twins.difference(answers.typescript.text, answers.native.text));
        },
        context,
      ),
    );
    // A store that begins an append and gives it up leaves other places between its events.
    const told = `SELECT jsonb_build_object('stream', stream_id, 'version', stream_version, 'kind', event_type,
        'payload', payload)::text AS row FROM event_store_events WHERE stream_id IN (${streams.map((one) => `'${one}'`).join(", ")})
        ORDER BY stream_id, stream_version`;
    await compare.rows(name, (side) => databases.on(side, context), told);
    await align(bench);
  };
  const [refreshed, limited] = ["evidence-requirements-refreshed", "purchase-limits-updated"].map(
    (kind) => `marketplace.listing.${kind}`,
  );
  const purchaseLimits = { maxUnitsPerOrder: 1, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null };
  const item = "marketplace.inventory-listing-capacity";
  for (const [name, told, count] of [
    ["on sale", [onSale], 4],
    ["of a draft", [], 2],
  ] as const) {
    const one = await stocked(bench, 9, told);
    const stream = `marketplace.listing-${one}`;
    const both = [stream, `${item}-${itemOf(one)}`];
    const more = told.length + 1;
    const limits = append(stream, more, limited!, { purchaseLimits });
    const ask = post(bench, one, quantity, of(3));
    await behind(`a quantity ${name} behind limits`, limits, count, ask, more + 2, both);
    const none = append(stream, more + 2, refreshed!, { evidenceRequirements: null });
    const late = post(bench, one, quantity, of(2));
    const next = count - told.length;
    await behind(`a quantity ${name} behind another`, none, next, late, more + 4, both);
  }
  // The item's own stream is what listings of one item meet at.
  const one = await stocked(bench, 9, [onSale]);
  const beside = await listed(bench, [], { ...measured, inventoryItemId: itemOf(one) });
  const both = [`marketplace.listing-${one}`, `${item}-${itemOf(one)}`];
  const first = await compare.ask(post(bench, one, quantity, of(4)));
  for (const side of sides)
    compare.note(`the first of an item, ${side}`, first[side].status === 200 ? null : "is refused");
  const committed = { inventoryItemId: itemOf(one), listingId: beside, quantityCap: 5 };
  const other = append(both[1]!, 2, `${item}.committed`, committed);
  await behind("a quantity behind another listing", other, 3, post(bench, one, quantity, of(3)), 4, both);
  await bench.sync();
}

/** The host dies while a change is stored, or when all of it is, and a caller leaves before the answer. */
export async function stockBroken(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const made = 200;
  const make = async (step: typeof quantity | typeof publish) =>
    step === quantity
      ? post(bench, await stocked(bench, 9, [onSale]), step, of(3))
      : post(bench, await stocked(bench, 9), step, named());
  for (const [step, kind, count] of [
    [quantity, set, 3],
    [publish, published, 4],
  ] as const)
    for (const [n, death] of strikes.deaths(`marketplace.listing.${kind}`).entries()) {
      const ask = await make(step);
      await strikes.dies(bench, death, ask, 500, made);
      const before = await events(bench);
      const name = `${step} after a death at ${death[0]}`;
      for (const door of ["front", "back"] as const) await compare.same(`${name}, ${door}`, 200, ask, { door });
      const more = (await events(bench)) - before;
      compare.note(name, more === (n === 0 ? count : 0) ? null : `stored ${more} events`);
      await align(bench);
    }
  const [[, inserted]] = strikes.deaths(`marketplace.listing.${set}`);
  const left = await make(quantity);
  await strikes.leaves(bench, inserted, left, 3, made);
  await storing(bench, "the quantity of a caller who left", 0, () =>
    compare.same("the quantity of a caller who left", 200, left, { door: "back" }),
  );
  await bench.sync();
}

/** A COMMIT that answers too late: nobody knows then, and the same request tells it once it is stored. */
export async function stockUnanswered(bench: Bench) {
  await begin(bench);
  const put = post(bench, await stocked(bench, 9, [onSale]), quantity, of(3));
  const go = post(bench, await stocked(bench, 9), publish, named());
  for (const [step, kind, ask] of [
    [quantity, set, put],
    [publish, published, go],
  ] as const) {
    const name = `${step} without an answer`;
    await slowly(bench, context, `marketplace.listing.${kind}`, async () => {
      await bench.compare.same(name, 500, ask);
    });
    await align(bench);
    await storing(bench, `${name}, again`, 0, () => bench.compare.same(`${name}, again`, 200, ask, { door: "back" }));
  }
  await bench.sync();
}

/** Everything stored on both sides. */
export const stockStored = (bench: Bench) => own.listingsStored(bench, quantity);

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function stockRaces(bench: Bench) {
  const { compare, databases } = bench;
  const fee = await begin(bench);
  for (let round = 0; round < 3; round += 1) {
    const one = await stocked(bench, 50, [onSale]);
    const ask = post(bench, one, quantity, of(6, fee));
    const same = strikes.times(() => ask);
    const answers = await strikes.crowd(bench, "one quantity many times", [200, 409], same, () => 3);
    const told = answers.filter(({ status }) => status === 200).map(({ text }) => text);
    compare.note("one quantity", new Set(told).size === 1 ? null : "is told as many");
    const many = strikes.times((n) => post(bench, one, quantity, of(10 + n, fee)));
    await strikes.crowd(bench, "many quantities", [200, 409], many, (count) => 2 * count);

    // Two listings of an item there is enough of for one.
    const first = await stocked(bench, 7);
    const second = await listed(bench, [], { ...measured, inventoryItemId: itemOf(first) });
    const both = strikes.times((n) => post(bench, n % 4 < 2 ? first : second, publish, named()));
    await atOnce(bench, "two listings of one item", [200, 400, 409], both);
    const { rows } = await databases.on("native", context).query<{ count: string }>(
      `SELECT count(DISTINCT stream_id) FROM event_store_events
        WHERE event_type = 'marketplace.listing.published' AND stream_id = ANY($1)`,
      [[first, second].map((one) => `marketplace.listing-${one}`)],
    );
    compare.note("two listings of one item", rows[0]!.count === "1" ? null : `${rows[0]!.count} are on sale`);
  }
  await strikes.gaps(bench, 1);
  await bench.sync();
}
