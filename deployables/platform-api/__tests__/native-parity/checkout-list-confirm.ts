import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { count, expected, post, times } from "./checkout-cart-changes";
import { ask, clear, forOffer, put, setUpOnce, ships, start, type Told } from "./checkout-list-fixtures";
import { inCheckout, keep, listing, offer } from "./checkout-review";
import { strike } from "./collections-failures";
import type { Answer, Ask, Door } from "./compare";
import { sides } from "./databases";
import { align, blocking, committing, events, inserted, waiting } from "./identity-attempts";
import { policy, policyKey, rules } from "./marketplace-fixtures";
import * as outside from "./marketplace-elsewhere";
import { itemOf } from "./marketplace-listing-stock";
import { begin as beginAccepts, inOrdering, limitTo } from "./marketplace-offer-accepts";
import { everywhere, inForce } from "./marketplace-offer-changes";
import { mostAccepted } from "./marketplace-offer-limits";
import { matches } from "./marketplace-offer-reads";
import { limited } from "./marketplace-offer-writes";
import { attempt } from "./marketplace-review-told";
import { address, card, cards, product, raw, type Row } from "./marketplace-words";
import { ago, day } from "./times";

const seller = "stranger";
const [accepted, created, published, confirmed] = [
  "marketplace.offer.accepted",
  "marketplace.listing.created",
  "marketplace.listing.published",
  "checkout.sell-list.checkout-confirmed",
] as const;
const claimed = "checkout.sell-list.sale-claimed";
const conflict = 409;
const interrupted = "checkout_handoff_interrupted";
/** A seller cannot sell from a version of a list that another confirmation of theirs is still selling from. */
const unfinished = "checkout_sell_list_sale_open";

type Line = Readonly<{ lineId: string; status: string }>;
type Confirmed = Readonly<{
  status: string;
  completedLineIds: readonly string[];
  sourceReceipts: readonly unknown[];
  error?: Readonly<{ code: string; message: string; lines?: readonly Line[]; recovery?: Readonly<{ kind: string }> }>;
}>;

const sell = (bench: Bench, body?: unknown, caller: CallerName = seller) =>
  post(bench, "/account/sell-list/confirm", body, caller);
const acceptPath = (one: string) => `${matches}/${one}/accept`;
const feeOf = async ({ compare, at }: Bench, one: string, where: string) => {
  const terms = at(`${matches}/${one}/terms-preview?listingId=${where}`, seller);
  const { native } = await compare.same("what an offer pays", 200, terms);
  return native.json<{ fee_quote_fingerprint: string }>().fee_quote_fingerprint;
};
const bothAlign = async (bench: Bench) => {
  await align(bench, "marketplace");
  await align(bench, "checkout");
};

/** An account that sells, with a listing, and nothing on its list. */
async function market(bench: Bench) {
  await start(bench);
  await beginAccepts(bench);
  await setUpOnce(bench);
  await limitTo(bench, null);
  const there = await listing(bench);
  await bench.sync("marketplace");
  await bothAlign(bench);
  return there;
}

let made = 9_000;
/** An item of the seller's that both know, and that can be listed. */
async function item(bench: Bench) {
  const [one, place] = [id("inv", (made += 1)), id("loc", made)];
  const measured = {
    ...{ catalogItemId: card(cards.whole), productId: product(cards.whole), selectedOptions: raw, measureVersion: "1" },
    ...{ unitLengthInches: 3.5, unitWidthInches: 2.5, unitHeightInches: 0.02, unitWeightOunces: 0.07 },
    ...{ physicalFlags: [], stackBehavior: "stackable-thickness", source: "profile", confidence: "measured" },
  };
  await everywhere(
    bench,
    "UPDATE marketplace_catalog_items SET product_measure_snapshots = $1::jsonb WHERE catalog_item_id = $2",
    [JSON.stringify([measured]), card(cards.whole)],
  );
  const shop = {
    storage_location_id: place,
    account_id: accounts[seller],
    name: "Shop",
    ship_from_code: "SF-9",
    ship_from_address: address,
  };
  for (const side of sides) {
    const db = bench.databases.on(side, "marketplace");
    await insert(db, "marketplace_supply_locations", shop);
    await insert(db, "marketplace_supply_items", {
      item_id: one,
      account_id: accounts[seller],
      catalog_catalog_item_id: card(cards.whole),
      product_id: product(cards.whole),
      selected_options: JSON.stringify(raw),
      storage_location_id: place,
      total_quantity: 9,
    });
  }
  await keep(bench, "checkout_supply_locations", shop);
  await keep(bench, "checkout_supply_items", {
    item_id: one,
    account_id: accounts[seller],
    catalog_catalog_item_id: card(cards.whole),
    product_id: product(cards.whole),
    selected_options: raw,
    storage_location_id: place,
    total_quantity: 9,
    updated_at: ago(day),
  });
  return one;
}

const forSale = (inventoryItemId: string, quantityCap: number, priceAmount = "25.00") => ({
  fallbackListing: { inventoryItemId, priceAmount, priceCurrencyCode: "USD", quantityCap: String(quantityCap) },
});
const lot = (quantity: number): Row => ({
  quantity,
  fallback_mode: "create-listing",
  minimum_listing_price_amount: "4.50",
});
/** Offers with what each pays. */
async function wanted(bench: Bench, there: string, many: number) {
  const all: string[] = [];
  for (let n = 0; n < many; n += 1) all.push(await offer(bench));
  await bench.sync("marketplace");
  const feeQuoteFingerprint = await feeOf(bench, all[0]!, there);
  return all.map((offerId) => ({ offerId, feeQuoteFingerprint }));
}
type Wanted = Awaited<ReturnType<typeof wanted>>[number];
const selected = (lineId: string, { feeQuoteFingerprint }: Wanted) => ({
  lineId,
  selectedOfferFeeQuoteFingerprint: feeQuoteFingerprint,
});

/** What is reviewed and prepared under a name, and the body that confirms it. */
async function prepare(bench: Bench, confirmationId: string, lines: readonly unknown[]) {
  const judge = async (name: string, body: Row) => {
    const { native } = await bench.compare.same(`${confirmationId}, ${name}`, 200, ask(bench, body));
    return native.json<Told & Readonly<{ decisions?: unknown }>>();
  };
  const { readiness: review, decisions } = await judge("the review", { selections: { lines } });
  const { readiness } = await judge("what is prepared", {
    ...ships,
    entryReadinessSnapshotId: review.snapshotId,
    entryReadinessSourceRevision: review.sourceRevision,
    confirmationId,
  });
  expected(bench, `${confirmationId}, prepared`, readiness.status, "ready");
  await bothAlign(bench);
  return {
    ...ships,
    confirmationId,
    readinessSnapshotId: readiness.snapshotId,
    readinessSourceRevision: readiness.sourceRevision,
    readinessDecisions: decisions,
  };
}
type Body = Awaited<ReturnType<typeof prepare>>;

/** No worker runs here that takes what is sold off the page of the list. */
const takenOff = (bench: Bench, { completedLineIds }: Confirmed) =>
  inCheckout(bench, "DELETE FROM checkout_sell_list_line_pages WHERE line_id = ANY($1)", [completedLineIds]);
/** What only the native host was asked for is sold once by the other, so that both have stored the same. */
const soldThere = async (bench: Bench, name: string, body: unknown) => {
  await bench.compare.alone(`${name}, there`, "typescript", sell(bench, body), "front", 200);
  await bothAlign(bench);
};
const sold = async (bench: Bench, name: string, body: unknown, door: Door = "front", isNew = true) => {
  const { native } = await bench.compare.same(name, 200, sell(bench, body), { door });
  const told = native.json<Confirmed>();
  expected(bench, `${name}, its status`, told.status, "confirmed");
  if (isNew) {
    expected(bench, `${name}, its receipts`, told.sourceReceipts.length, 1);
    await takenOff(bench, told);
  }
  await bothAlign(bench);
  return told;
};
const stopped = async (bench: Bench, name: string, body: unknown, right: string, door: Door = "front") => {
  const { native } = await bench.compare.same(name, conflict, sell(bench, body), { door });
  const { error } = native.json<Confirmed>();
  const lines = error?.lines?.map(({ status }) => status).join(" ");
  expected(bench, name, [error?.code, lines, error?.recovery?.kind].filter(Boolean).join(": "), right);
  await bothAlign(bench);
};

/** All that is stored of what was sold, there and here. The hash of a result covers the time it was confirmed. */
export async function sellStored(bench: Bench, names: string) {
  const { compare, databases } = bench;
  const rows = async (context: "marketplace" | "checkout", where: string) => {
    const sql = `SELECT concat_ws(' ', stream_id, stream_version, event_type, tenant_id, performed_by_user_id,
          for_account_id, payload - 'resultHash') AS row
        FROM event_store_events WHERE ${where} ORDER BY global_position`;
    const all = await compare.rows(`what ${context} stored`, (side) => databases.on(side, context), sql);
    expected(bench, `what ${context} stored`, all > 0, true);
  };
  await rows("checkout", `event_type = '${confirmed}' AND payload ? 'requestHash'`);
  const named = `payload ->> 'confirmationId' ~ '^slc_(${names})(-|$)'`;
  await rows("checkout", `event_type LIKE 'checkout.sell-list.sale-%' AND ${named}`);
  await rows("marketplace", `for_account_id = '${accounts[seller]}' AND event_type LIKE 'marketplace.%'`);
}

export async function sellCallers(bench: Bench) {
  const { compare, fixture } = bench;
  const there = await market(bench);
  const [one] = await wanted(bench, there, 1);
  const lineId = await put(bench, forOffer(one!.offerId, there));
  const mine = await prepare(bench, "slc_callers", [selected(lineId, one!)]);
  const none = { ...mine, confirmationId: "slc_nobody" };
  for (const name of Object.keys(fixture.callers) as CallerName[]) {
    const { typescript } = await compare.ask(sell(bench, none, name));
    await compare.same(`a confirmation by ${name}`, typescript.status, sell(bench, none, name));
    await compare.same(
      `nothing by ${name}`,
      typescript.status === 401 || typescript.status === 403 ? typescript.status : 400,
      sell(bench, {}, name),
    );
  }
  for (const [name, body] of [
    ["none", undefined],
    ["no JSON", "{"],
    ["a list", []],
    ["a number", 1],
    ["a text", '"sold"'],
    ["no name", { ...mine, confirmationId: undefined }],
    ["a blank name", { ...mine, confirmationId: "  " }],
    ["a name that is null", { ...mine, confirmationId: null }],
    ["no review", { ...mine, readinessSnapshotId: "" }],
    ["no revision", { ...mine, readinessSourceRevision: undefined }],
    ["another revision", { ...mine, readinessSourceRevision: "slr_0" }],
    ["another review", { ...mine, readinessSnapshotId: "slrp_none" }],
    ["another decision", { ...mine, readinessDecisions: { lineOutcomes: [{ lineId, outcome: "removed" }] } }],
    ["another place", { ...mine, shipFrom: { ...ships.shipFrom, city: "Dallas" } }],
    ["no place", { ...mine, shipFrom: undefined }],
    ["no label", { ...mine, label: undefined }],
    ["a name nobody prepared", none],
  ] as const) {
    const { typescript } = await compare.ask(sell(bench, body));
    await compare.same(`a body that is ${name}`, typescript.status, sell(bench, body));
  }
  expected(bench, "what is refused", await count(bench, `event_type = '${confirmed}' AND payload ? 'requestHash'`), 0);
  await sold(bench, "names in other letters", {
    ...ships,
    confirmation_id: ` ${mine.confirmationId} `,
    readiness_snapshot_id: mine.readinessSnapshotId,
    readiness_source_revision: mine.readinessSourceRevision,
    readiness_decisions: mine.readinessDecisions,
  });
}

/** Each way a line is sold, at one host, and then told again by both. */
export async function sellWays(bench: Bench) {
  const { compare } = bench;
  for (const [here, there] of [
    ["front", "back"],
    ["back", "front"],
  ] as const) {
    const at = await market(bench);
    const offers = await wanted(bench, at, 6);
    const own = [await item(bench), await item(bench), await item(bench)] as const;
    const [one, two, three, four, five, six] = offers as [Wanted, ...Wanted[]] as Wanted[];
    const lines = [
      selected(await put(bench, forOffer(one!.offerId, at)), one!),
      { lineId: await put(bench, lot(2)), productOffers: [two, three] },
      { lineId: await put(bench, lot(3)), ...forSale(own[0], 3) },
      { lineId: await put(bench, lot(4)), productOffers: [four], ...forSale(own[1], 3) },
    ];
    const whole = await prepare(bench, `slc_whole-${here}`, lines);
    const before = await events(bench, "native", "marketplace");
    const first = await sold(bench, `all ways, ${here}`, whole, here);
    expected(bench, `all ways, ${here}`, first.completedLineIds.length, lines.length);
    const after = await events(bench, "native", "marketplace");
    expected(bench, `all ways, ${here}, stored there`, after > before, true);
    for (const door of [here, there]) await sold(bench, `all ways again, ${door}`, whole, door, false);
    expected(bench, `all ways again, ${here}`, await events(bench, "native", "marketplace"), after);
    const other = { ...whole, label: { preference: "prepaid-label" } };
    await compare.same(`its name for another sale, ${here}`, conflict, sell(bench, other), { door: there });

    // The rest of a line stays on the list.
    const part = [
      { lineId: await put(bench, lot(5)), productOffers: [five] },
      { lineId: await put(bench, lot(5)), productOffers: [six], ...forSale(own[2], 2) },
    ];
    const some = await prepare(bench, `slc_part-${here}`, part);
    const told = await sold(bench, `a part of each, ${here}`, some, there);
    expected(bench, `a part of each, ${here}`, told.completedLineIds.length, 0);
    await sold(bench, `a part of each again, ${here}`, some, here, false);
  }
  await sellStored(bench, "whole|part");
}

/** What stops a sale: how each line stands, and what is stored. */
export async function sellStopped(bench: Bench) {
  const { compare, at } = bench;
  const there = await market(bench);
  const offers = await wanted(bench, there, 10);
  const [good, taken, gone, stale, full, later] = offers as [Wanted, ...Wanted[]] as Wanted[];
  const start = async (name: string, ...of: readonly (readonly [Wanted, string?])[]) => {
    await clear(bench);
    const lines: unknown[] = [];
    for (const [one, fee] of of) {
      const lineId = await put(bench, forOffer(one.offerId, there));
      lines.push(selected(lineId, { ...one, feeQuoteFingerprint: fee ?? one.feeQuoteFingerprint }));
    }
    return prepare(bench, `slc_${name}`, lines);
  };
  const again = "readiness-stale";
  /** A sale that stops as long as the item may sell elsewhere or nobody can say it, and then goes on. */
  const clearOf = async (one: string, body: Body, lent: string, unsure: string) => {
    await outside.added(bench, one);
    for (const door of ["front", "back"] as const)
      await stopped(bench, `${one} may sell elsewhere, ${door}`, body, `${interrupted}: ${lent}`, door);
    await outside.silent(bench, () => stopped(bench, `nobody can say it of ${one}`, body, `${interrupted}: ${unsure}`));
    await outside.confirmed(bench, one);
    await sold(bench, `${one} once it is confirmed`, body);
  };

  const old = await start("stale", [stale!, "f".repeat(64)], [later!]);
  for (const door of ["front", "back"] as const)
    await stopped(bench, `a fee that changed, ${door}`, old, `${interrupted}: ambiguous not-attempted: ${again}`, door);

  const both = await start("taken", [good!], [taken!]);
  const body = { listingId: there, feeQuoteFingerprint: taken!.feeQuoteFingerprint, sourceActionKey: attempt() };
  await compare.same("another takes an offer", 201, at(acceptPath(taken!.offerId), seller, { method: "POST", body }));
  await bothAlign(bench);
  const before = await events(bench, "native", "marketplace");
  for (const door of ["front", "back"] as const)
    await stopped(bench, `an offer that is taken, ${door}`, both, `${interrupted}: completed conflict`, door);
  expected(bench, "one sale before it", (await events(bench, "native", "marketplace")) > before, true);

  const without = await start("gone", [gone!]);
  const path = `/account/offers/submitted/${gone!.offerId}/withdraw`;
  const withdrawal = at(path, "owner", { method: "POST", body: { idempotencyKey: attempt() } });
  const left = await compare.ask(withdrawal);
  expected(bench, "a withdrawal", `${left.typescript.status} ${left.native.status}`, "200 200");
  await bothAlign(bench);
  await stopped(bench, "an offer that is withdrawn", without, `${interrupted}: ambiguous: ${again}`);

  const many = await start("full", [full!], [later!]);
  await limitTo(bench, 0);
  for (const door of ["front", "back"] as const)
    await stopped(
      bench,
      `a seller who takes no order, ${door}`,
      many,
      `${interrupted}: not-attempted not-attempted`,
      door,
    );
  await limitTo(bench, null);
  await sold(bench, "the same once there is room", many);

  // One that went as far as the first line, and goes on where it stopped at the other host.
  const [first, second] = offers.slice(6) as [Wanted, Wanted];
  const half = await start("half", [first], [second]);
  await limitTo(bench, 1);
  await stopped(bench, "a sale with room for one", half, `${interrupted}: completed not-attempted`, "back");
  await limitTo(bench, null);
  await sold(bench, "the rest of it", half);

  // Ordering does not answer, which is found out before the offer is accepted.
  const silent = await start("silent", [offers[8]!]);
  await inOrdering(bench, "ALTER TABLE ordering_listing_quantities RENAME TO ordering_listing_quantities_gone");
  for (const door of ["front", "back"] as const)
    await stopped(
      bench,
      `a sale that Ordering says nothing of, ${door}`,
      silent,
      `${interrupted}: not-attempted`,
      door,
    );
  await inOrdering(bench, "ALTER TABLE ordering_listing_quantities_gone RENAME TO ordering_listing_quantities");
  await sold(bench, "the same once it answers", silent);

  // An item that may sell in an eBay listing is not sold here, to who made an offer or in a listing of its own.
  const lent = await start("lent", [offers[9]!]);
  await clearOf(itemOf(there), lent, `ambiguous: ${again}`, "not-attempted");
  await clear(bench);
  const own = await item(bench);
  const lines = [{ lineId: await put(bench, lot(2)), ...forSale(own, 2) }];
  await clearOf(own, await prepare(bench, "slc_own", lines), "ambiguous", "ambiguous");
  await sellStored(bench, "stale|taken|gone|full|half|silent|lent|own");
}

/** One confirmation at a time sells from each version of a list, whichever host it asks. */
export async function sellOnce(bench: Bench) {
  const { compare } = bench;
  const there = await market(bench);
  const offers = await wanted(bench, there, 6);
  // No order is open of what was sold before.
  const settled = () => inOrdering(bench, "UPDATE ordering_offer_order_admissions SET expires_at = now()");
  const doors = ["front", "back"] as const;
  /** Two confirmations of one list with two offers. */
  const two = async (name: string, of: readonly Wanted[]) => {
    await clear(bench);
    const lines: unknown[] = [];
    for (const one of of) lines.push(selected(await put(bench, forOffer(one.offerId, there)), one));
    return [await prepare(bench, `slc_${name}-one`, lines), await prepare(bench, `slc_${name}-other`, lines)] as const;
  };
  const stoppedAt = async (name: string, body: unknown, most: number, right: string, door: Door) => {
    await settled();
    await limitTo(bench, most);
    await stopped(bench, name, body, `${interrupted}: ${right}`, door);
    await limitTo(bench, null);
  };

  for (const [n, [here, next]] of (
    [
      ["front", "back"],
      ["back", "front"],
    ] as const
  ).entries()) {
    const [one, other] = await two(`turns-${here}`, offers.slice(2 * n, 2 * n + 2));
    // Nothing was sold, also where it is asked twice, so the next confirmation has its turn.
    for (const door of doors)
      await stoppedAt(`no room for the other, ${here}, ${door}`, other, 0, "not-attempted not-attempted", door);
    await stoppedAt(`a line of the first, ${here}`, one, 1, "completed not-attempted", here);
    for (const door of doors) await stopped(bench, `the other meanwhile, ${here}, ${door}`, other, unfinished, door);
    await sold(bench, `the rest of the first, ${here}`, one, next);
    for (const door of doors)
      await stopped(bench, `the other afterwards, ${here}, ${door}`, other, "checkout_confirmation_changed", door);
  }

  const [one, other] = await two("odd", offers.slice(4));
  await stoppedAt("a line of an odd sale", one, 1, "completed not-attempted", "front");
  // A claim nobody can make sense of is no claim of anybody's.
  const rename = (from: string, to: string) =>
    inCheckout(
      bench,
      "UPDATE event_store_events SET event_type = $2 WHERE event_type = $1 AND payload ->> 'confirmationId' = $3",
      [from, to, one.confirmationId],
    );
  await rename(claimed, `${claimed}-oddly`);
  for (const door of doors)
    for (const [name, body] of [
      ["its own", one],
      ["another", other],
    ] as const)
      await stopped(bench, `${name} where a claim is odd, ${door}`, body, "checkout_confirmation_changed", door);
  await rename(`${claimed}-oddly`, claimed);
  // The offer is accepted, and not by what this confirmation has asked for.
  await everywhere(
    bench,
    `DELETE FROM event_store_events
      WHERE stream_id LIKE 'marketplace.offer-acceptance-attempt-%' AND strpos(payload::text, $1) > 0`,
    [offers[4]!.offerId],
  );
  await bothAlign(bench);
  for (const door of doors) {
    await stopped(bench, `an offer accepted elsewhere, ${door}`, one, `${interrupted}: conflict not-attempted`, door);
    await stopped(bench, `the other after that, ${door}`, other, unfinished, door);
  }
  await sellStored(bench, "turns-(front|back)|odd");

  // Two confirmations at once list it once.
  for (let round = 0; round < 3; round += 1) {
    await clear(bench);
    const own = await item(bench);
    const lines = [{ lineId: await put(bench, lot(2)), ...forSale(own, 2) }];
    const name = `slc_race-${round}`;
    const bodies = [await prepare(bench, `${name}-0`, lines), await prepare(bench, `${name}-1`, lines)] as const;
    const before = await countThere(bench, published);
    const answers = await atOnce(
      bench,
      name,
      [200, conflict],
      times((at) => sell(bench, bodies[(at >> 1) % 2])),
    );
    const sellers = answers.flatMap(({ status }, at) => (status === 200 ? [(at >> 1) % 2] : []));
    expected(bench, `${name}, those who sold`, new Set(sellers).size, 1);
    expected(bench, `${name}, the listings`, (await countThere(bench, published)) - before, 1);
    await soldThere(bench, name, bodies[sellers[0] ?? 0]);
  }
  await compare.same("nobody's list after that", 400, sell(bench, { ...one, confirmationId: "slc_none" }));
}

/** A listing without the photos its card needs is not sold from. */
export async function sellUnproven(bench: Bench) {
  const there = await market(bench);
  const [one] = await wanted(bench, there, 1);
  const lineId = await put(bench, forOffer(one!.offerId, there));
  const mine = await prepare(bench, "slc_photos", [selected(lineId, one!)]);
  await inForce(bench, policyKey, policy(rules));
  const { typescript } = await bench.compare.same("a listing without photos", conflict, sell(bench, mine));
  expected(bench, "a listing without photos", typescript.json<Confirmed>().error?.recovery?.kind, "readiness-stale");
  await inForce(bench, policyKey, null);
  await bothAlign(bench);
  await sold(bench, "the same once none are asked for", mine);
}

/** A list that is changed since it was prepared, and one that is changed while it is sold. */
export async function sellChanged(bench: Bench) {
  const { compare } = bench;
  const there = await market(bench);
  const offers = await wanted(bench, there, 4);
  const [one, two, three, four] = offers as [Wanted, Wanted, Wanted, Wanted];
  const lineId = await put(bench, forOffer(one.offerId, there));
  const mine = await prepare(bench, "slc_changed", [selected(lineId, one)]);
  await put(bench, forOffer(two.offerId, there));
  for (const door of ["front", "back"] as const)
    await compare.same(`a list with one line more, ${door}`, conflict, sell(bench, mine), { door });
  await compare.same("nobody's list", 400, sell(bench, { ...mine, confirmationId: "slc_other" }));

  // Marketplace waits for the Offer while the list is changed.
  for (const [name, offered, isTaken, typescript] of [
    ["one line more", three, false, conflict],
    ["the line taken out", four, true, 400],
  ] as const) {
    await clear(bench);
    const line = await put(bench, forOffer(offered.offerId, there));
    const body = await prepare(bench, `slc_while-${isTaken}`, [selected(line, offered)]);
    const before = await countThere(bench, accepted);
    const answers = await blocking(
      bench,
      (client) =>
        client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [
          `marketplace.offer-${offered.offerId}`,
        ]),
      async (release) => {
        const asked = compare.ask(sell(bench, body));
        await waiting(bench, "marketplace");
        if (isTaken) await clear(bench);
        else await put(bench, forOffer(two.offerId, there));
        await release();
        return asked;
      },
      "marketplace",
    );
    const { status, text } = answers.native;
    const code = answers.native.json<Confirmed>().error?.code;
    expected(bench, `${name} while it is sold, there`, answers.typescript.status, typescript);
    expected(bench, `${name} while it is sold: ${text.slice(0, 200)}`, `${status} ${code}`, `${conflict} conflict`);
    expected(bench, `${name} while it is sold, the offers`, (await countThere(bench, accepted)) - before, 1);
    const named = `payload ->> 'confirmationId' = 'slc_while-${isTaken}' AND event_type = '${confirmed}'`;
    expected(bench, `${name} while it is sold, what is stored`, await count(bench, named), 0);
    await bothAlign(bench);
  }
}

/** A long list, near the most that fits in what is prepared. What one step has read is no burden to the next. */
export async function sellMany(bench: Bench) {
  await market(bench);
  const lines: unknown[] = [];
  for (let n = 0; n < 40; n += 1) {
    const own = await item(bench);
    lines.push({ lineId: await put(bench, lot(1)), ...forSale(own, 1) });
  }
  const mine = await prepare(bench, "slc_many", lines);
  const told = await sold(bench, "a long list", mine);
  expected(bench, "a long list", told.completedLineIds.length, lines.length);
}

const seen = (answers: readonly Answer[]) =>
  new Set(answers.map((answer) => JSON.stringify(answer.json<Confirmed>().completedLineIds))).size;

/** One confirmation many times is one sale, whichever host is asked. */
export async function sellCrowds(bench: Bench) {
  for (let round = 0; round < 3; round += 1) {
    const there = await market(bench);
    const offers = await wanted(bench, there, 3);
    const own = await item(bench);
    const lines = [
      { lineId: await put(bench, lot(3)), productOffers: offers },
      { lineId: await put(bench, lot(2)), ...forSale(own, 2) },
    ];
    const name = `slc_crowd-${round}`;
    const mine = await prepare(bench, name, lines);
    const before = await countThere(bench, accepted);
    // Whoever meets the same step of another waits for it or is told to ask again.
    const answers = await atOnce(
      bench,
      name,
      [200, conflict],
      times(() => sell(bench, mine)),
    );
    const done = answers.filter(({ status }) => status === 200);
    expected(bench, `${name}, those who sold`, done.length > 0, true);
    expected(bench, `${name}, what they are told`, seen(done), 1);
    expected(bench, `${name}, the offers`, (await countThere(bench, accepted)) - before, offers.length);
    const named = `payload ->> 'confirmationId' = '${name}' AND event_type = '${confirmed}'`;
    expected(bench, `${name}, what is stored`, await count(bench, named), 1);
    await bench.compare.alone(`${name}, again`, "native", sell(bench, mine), "front", 200);
    await soldThere(bench, name, mine);
  }
}
const countThere = async ({ databases }: Bench, kind: string) => {
  const sql = "SELECT count(*)::int AS count FROM event_store_events WHERE event_type = $1";
  return (await databases.on("native", "marketplace").query<{ count: number }>(sql, [kind])).rows[0]!.count;
};

/** The host dies at a step, before or once it is stored, and the seller confirms again. */
export async function sellFailures(bench: Bench) {
  for (const [context, kind] of [
    ["marketplace", accepted],
    ["marketplace", created],
    ["marketplace", published],
    ["checkout", claimed],
    ["checkout", confirmed],
  ] as const)
    for (const isStored of [false, true]) {
      const there = await market(bench);
      const offers = await wanted(bench, there, 2);
      const own = await item(bench);
      const lines = [{ lineId: await put(bench, lot(4)), productOffers: offers, ...forSale(own, 2) }];
      const name = `slc_${kind.split(".").at(-1)}-${isStored}`;
      const mine: Body = await prepare(bench, name, lines);
      const counts = () => Promise.all([accepted, created, published].map((of) => countThere(bench, of)));
      const before = await counts();
      const asked: Ask = sell(bench, mine);
      await strike(bench, context, name, asked, isStored ? committing(kind) : inserted(kind), isStored);
      for (const door of isStored ? (["back", "front"] as const) : (["front", "back"] as const))
        await bench.compare.alone(`${name}, again, ${door}`, "native", asked, door, 200);
      const after = await counts();
      expected(bench, `${name}, each step`, after.map((all, n) => all - before[n]!).join(" "), "2 1 1");
      await soldThere(bench, name, mine);
    }
}

/** What an account may accept is counted together, whether it sells one offer or its whole list. */
export async function sellLimited(bench: Bench) {
  const there = await market(bench);
  const [one] = await wanted(bench, there, 1);
  const lineId = await put(bench, forOffer(one!.offerId, there));
  const mine = await prepare(bench, "slc_limited", [selected(lineId, one!)]);
  await limited(bench, {
    send: (caller) => bench.at(acceptPath(id("off", 999_999)), caller, { method: "POST", body: {} }),
    most: mostAccepted,
    alone: seller,
    another: "owner",
    others: ["owner"],
    mayNot: "viewer",
    // The host that was not started anew has counted the offers of the phases before.
    before: 200,
  });
  await stopped(bench, "a list of who accepts no more", mine, "checkout_handoff_interrupted: ambiguous");
}
