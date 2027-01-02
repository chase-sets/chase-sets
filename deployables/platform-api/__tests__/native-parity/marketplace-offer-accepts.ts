import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as held from "./identity-attempts";
import { policy, policyKey, rules } from "./marketplace-fixtures";
import { appendListing, contextOf, created, type Told } from "./marketplace-histories";
import { elsewhere, listed, onSale, pausedFor, withdrawn } from "./marketplace-listing-changes";
import * as stock from "./marketplace-listing-stock";
import { catalogTold, everywhere, inForce, untold, whileUntold } from "./marketplace-offer-changes";
import { mostAccepted } from "./marketplace-offer-limits";
import { begun, pairHashes, priced } from "./marketplace-offer-policy-writes";
import { matches, submitted } from "./marketplace-offer-reads";
import { begin as opened, caughtUp, limited, offered, own, reprice, turn } from "./marketplace-offer-writes";
import { offer, offers } from "./marketplace-offers";
import * as outside from "./marketplace-elsewhere";
import { all, availability } from "./marketplace-reads";
import { broken, put } from "./marketplace-review-states";
import { align, attempt, context, doors, last, refused, storing, tell, whyNot } from "./marketplace-review-told";
import { changed } from "./marketplace-seller-settings";
import * as strikes from "./marketplace-strikes";
import { address, card, cards, listing, photo, place, product, raw, type Row } from "./marketplace-words";
import { ago, day } from "./times";

const seller = "stranger";
const buyer = "owner";
const ordering = "ordering";
const then = "2026-12-20T10:00:00.000Z";
const [notOpen, notEligible, taken, stale, short, full] = [
  "offer_not_open",
  "listing_not_eligible",
  "offer_already_accepted",
  "fee_quote_stale",
  "listing_quantity_reached",
  "seller_order_capacity_reached",
] as const;
const conflict = { status: 409 } as const;
/** What an acceptance stores: the sale, two of its listing, that the seller sells, and its name. */
const whole = 5;

const match = (one: string) => `${matches}/${one}`;
const submittedOne = (one: string) => `${submitted}/${one}`;
const acceptOf = (one: string) => `${match(one)}/accept`;
const termsOf = (one: string, where: string) => `${match(one)}/terms-preview?listingId=${where}`;
const send = ({ at }: Bench, one: string, body: unknown, caller: CallerName = seller): Ask =>
  at(acceptOf(one), caller, { method: "POST", ...(body === undefined ? {} : { body }) });
const named = (listingId: string, fee: unknown, more: Row = {}): Row => ({
  listingId,
  feeQuoteFingerprint: fee,
  sourceActionKey: attempt(),
  ...more,
});
/** What the seller would be paid, as the seller is shown it. */
export async function feeOf({ compare, at }: Bench, one: string, where: string, caller: CallerName = seller) {
  const { native } = await compare.same(`what is paid for ${one}`, 200, at(termsOf(one, where), caller));
  return native.json<{ fee_quote_fingerprint: string }>().fee_quote_fingerprint;
}

/** An offer for the card that the seller's listings are of. */
export const wanted = (bench: Bench, more: Row = {}) =>
  offered(bench, [], {
    buyerAccountId: accounts[buyer],
    catalogItemId: card(cards.whole),
    productId: product(cards.whole),
    selectedOptions: raw,
    ...more,
  });
const sentTo = (city: string, name: string = address.name): Row => ({
  shippingDestinationSnapshot: {
    ...{ company: null, line2: null, phone: null, email: null, verification: null },
    ...address,
    city,
    name,
  },
});
export const forSale = (bench: Bench, total = 9, told: readonly Told[] = [onSale], change: Row = {}) =>
  stock.stocked(bench, total, told, change);
/** A listing and as many offers for it. */
async function market(bench: Bench, count = 1, more: Row = {}) {
  const there = await forSale(bench);
  const mine: string[] = [];
  for (let n = 0; n < count; n += 1) mine.push(await wanted(bench, more));
  await caughtUp(bench);
  return { there, mine, fee: await feeOf(bench, mine[0]!, there) };
}

/** What the buyer's page says. The seeds hold an event of the buyer's that says nothing, and no projection gets past it. */
const buyerSeen = (bench: Bench, status: "available" | "unavailable") =>
  everywhere(
    bench,
    `UPDATE marketplace_seller_listing_availability_pages SET offers_status = $1,
       offers_available_again_at = NULL, offers_reason_category = NULL WHERE account_id = $2`,
    [status, accounts[buyer]],
  );

/** Nothing is asked of a listing's photos, both accounts are there, and Ordering knows of no limit and of no listing. */
export async function begin(bench: Bench, hasWorkers = true) {
  await opened(bench, hasWorkers);
  await stock.begin(bench);
  await buyerSeen(bench, "available");
  for (const who of [seller, buyer] as const)
    await bench.compare.same(
      `${who} is there`,
      200,
      bench.at(`${availability}/enable`, who, { method: "POST", body: { idempotencyKey: attempt() } }),
    );
  await inOrdering(bench, "DELETE FROM ordering_seller_order_capacity_inputs");
  await inOrdering(bench, "UPDATE ordering_listing_quantity_start SET ready_at = now()");
}
export async function inOrdering({ databases }: Bench, sql: string, values: readonly unknown[] = []) {
  for (const side of sides) await databases.on(side, ordering).query(sql, [...values]);
}
export const limitTo = (bench: Bench, most: number | null) =>
  inOrdering(
    bench,
    `INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders) VALUES ($1, $2)
      ON CONFLICT (seller_account_id) DO UPDATE SET max_open_orders = EXCLUDED.max_open_orders`,
    [accounts[seller], most],
  );
/** What Ordering knows of a listing: how many units it offers, and where they are sent from. */
export async function known({ databases }: Bench, one: string, quantity: number, origin: Row = {}, follows = false) {
  for (const side of sides) {
    const db = databases.on(side, ordering);
    await insert(db, "ordering_listing_quantities", {
      listing_id: one,
      quantity,
      follows_stock: follows,
      stream_version: 2,
    });
    await insert(db, "ordering_market_listing_inputs", {
      listing_id: one,
      seller_account_id: accounts[seller],
      inventory_item_id: one.replace("lst_", "inv_"),
      catalog_catalog_item_id: card(cards.whole),
      product_id: product(cards.whole),
      ship_from_address: { ...address, ...origin },
      price_amount: "25.00",
      terms_resolved_at: then,
      quantity_cap: quantity,
      status: "active",
      updated_at: then,
    });
  }
}
/** The places and the units both sides took, whatever each calls the attempt. */
export async function placed({ compare, databases }: Bench, name: string) {
  for (const [table, key] of [
    ["ordering_offer_order_admissions", "source_id, order_key"],
    ["ordering_listing_quantity_claims", "source_id, claim_id, listing_id"],
  ] as const) {
    const sql = `SELECT ((to_jsonb(row) - 'attempt_id' - 'expires_at') || jsonb_build_object(
        'minutes', round(extract(epoch FROM row.expires_at - now()) / 60) BETWEEN 0 AND 15))::text AS row
      FROM ${table} row ORDER BY ${key}, attempt_id`;
    // Of one that was asked for twice each time has its own, and both say the same but for the attempt.
    const rows = await compare.rows(`${name}, ${table}`, (side) => databases.on(side, ordering), sql);
    compare.note(`${name}, ${table}`, rows >= 0 ? null : "none");
  }
}
const accepted = (one: string, listingId: string, version = 2): Row => ({
  id: one,
  listingId,
  version,
  status: "accepted",
});
/** Accepted at one host, and told the same at both when it is sent again. */
const takes = (bench: Bench, name: string, one: string, body: Row, door: Door = "front", version = 2, by = seller) =>
  changed(
    bench,
    name,
    whole,
    send(bench, one, body, by as CallerName),
    accepted(one, String(body.listingId), version),
    door,
    201,
  );

export async function acceptCallers(bench: Bench) {
  const { compare, fixture, at } = bench;
  const none = offer(offers.unknown);
  for (const [name, caller] of Object.entries(fixture.callers) as [
    CallerName,
    Bench["fixture"]["callers"][CallerName],
  ][]) {
    const seeing = refusal(caller, "listings.view");
    const accepts = refusal(caller, "offers.manage") ?? seeing ?? 400;
    await compare.same(`an acceptance by ${name}`, accepts, send(bench, none, {}, name));
    const asks = refusal(caller, "offers.view") ?? seeing ?? 400;
    await compare.same(`the terms for ${name}`, asks, at(termsOf(none, ""), name));
  }
}

const bodies = [undefined, "", "{}", "{", "null", "[]", "7", '"text"'] as const;
const noListing = "listingId must start with lst_.";
const noOffer = "offerId must start with off_.";
const oddListing = "That listing ID isn't valid. Check it and try again.";
const oddOffer = "That offer ID isn't valid. Check it and try again.";

/** What cannot be accepted stores nothing and takes no place, and what is wrong first is told first. */
export async function acceptRefusals(bench: Bench) {
  await begin(bench);
  const { compare, at } = bench;
  const there = await forSale(bench);
  const [one, resting, gone, many, euro, dear, cheap] = [
    await wanted(bench),
    await wanted(bench),
    await wanted(bench),
    await wanted(bench, { quantityRequested: 6 }),
    await wanted(bench, { priceCurrencyCode: "EUR" }),
    await wanted(bench, { quantityRequested: 3 }),
    await wanted(bench, { priceAmount: "0.01" }),
  ];
  const ownOffer = await wanted(bench, { buyerAccountId: accounts[seller] });
  const ofNobody = await wanted(bench, { buyerAccountId: accounts.suspended });
  const [draft, off, over, foreign, single, few] = [
    await forSale(bench, 9, []),
    await forSale(bench, 9, [onSale, pausedFor("seller")]),
    await forSale(bench, 9, [onSale, withdrawn]),
    await listed(bench, [onSale], { accountId: accounts[buyer] }),
    await listed(bench, [onSale], elsewhere),
    await forSale(bench, 2),
  ];
  const other = await forSale(bench, 9, [onSale], {
    catalogItemId: card(cards.plain),
    productId: product(cards.plain),
  });
  await compare.same("a pause", 200, turn(bench, resting, "pause", buyer));
  await compare.same("a withdrawal", 200, turn(bench, gone, "withdraw", buyer));
  await caughtUp(bench);
  const fee = await feeOf(bench, one, there);
  const good = (more: Row = {}) => named(there, fee, more);

  const undated = await forSale(bench, 9, [onSale], { evidence: [photo(1, 1, { capturedAt: "2026-12-01" })] });
  await caughtUp(bench);
  await storing(bench, "acceptances that are refused", 0, async () => {
    for (const body of bodies)
      await refused(bench, `an acceptance of ${body}`, whyNot(body, noListing), send(bench, one, body));
    for (const [where, words] of [
      ["one", noOffer],
      ["lst_1", noOffer],
      ["off_%20x", oddOffer],
      ["off_%F0%9F%90%89", oddOffer],
      [`off_${"a".repeat(1_021)}`, oddOffer],
    ] as const) {
      await refused(bench, `the offer ${where.slice(0, 9)}`, words, send(bench, where, good()));
      await refused(bench, `the terms of ${where.slice(0, 9)}`, words, at(termsOf(where, there), seller));
    }
    for (const [listingId, words] of [
      ...["", " ", "off_1", 7, null, ["x"]].map((listingId) => [listingId, noListing] as const),
      ...["lst_ 1", "lst_\u{1f409}", "lst_\0", `lst_${"a".repeat(1_021)}`].map((one) => [one, oddListing] as const),
    ]) {
      const name = `the listing ${JSON.stringify(listingId)?.slice(0, 9)}`;
      await refused(bench, name, words, send(bench, one, good({ listingId, sourceActionKey: "short" })));
      if (typeof listingId === "string" && !listingId.includes("\0"))
        await refused(bench, `${name}, its terms`, words, at(termsOf(one, encodeURIComponent(listingId)), seller));
    }
    for (const [name, acceptanceBatchOffers, words] of [
      ["nothing", [null], `acceptanceBatchOffers[0].${noOffer}`],
      ["one that is a number", [{ offerId: 7, listingId: there }], `acceptanceBatchOffers[0].${noOffer}`],
      ["one without a listing", [{ offerId: one }], `acceptanceBatchOffers[0].${noListing}`],
      [
        "a second of another kind",
        [
          { offerId: one, listingId: there },
          { offerId: there, listingId: there },
        ],
        `acceptanceBatchOffers[1].${noOffer}`,
      ],
    ] as const)
      await refused(bench, `a batch of ${name}`, words, send(bench, one, good({ acceptanceBatchOffers })));
    for (const [name, more, status = 400] of [
      ["no name", { sourceActionKey: undefined }],
      ["a short name", { sourceActionKey: "a".repeat(21) }],
      ["a long name", { sourceActionKey: "a".repeat(129) }],
      ["a hash that is none", { requestHash: "x" }, 409],
      ["a hash of nothing", { requestHash: null }, 409],
      ["a hash of another", { requestHash: "0".repeat(64) }, 409],
    ] as const satisfies readonly (readonly [string, Row, number?])[])
      await compare.same(`an acceptance with ${name}`, status, send(bench, one, good(more)));
    for (const [name, where] of [
      ["nobody made", offer(offers.unknown)],
      ["that rests", resting],
      ["that is withdrawn", gone],
      ["of an account that is not active", ofNobody],
    ] as const)
      for (const door of ["front", "back"] as const)
        await refused(bench, `an offer ${name}, ${door}`, notOpen, send(bench, where, good()), { ...conflict, door });
    await refused(bench, "one's own", "Accounts cannot accept their own offers.", send(bench, ownOffer, good()));
    for (const [name, listingId, where] of [
      ["nobody has", listing(999), one],
      ["of another seller", foreign, one],
      ["that is a draft", draft, one],
      ["that is paused", off, one],
      ["that is withdrawn", over, one],
      ["of a channel alone", single, one],
      ["of another card", other, one],
      ["in another currency", there, euro],
    ] as const) {
      const ask = send(bench, where, named(listingId, "other"));
      await refused(bench, `a listing ${name}`, notEligible, ask, conflict);
      await compare.same(`the terms for a listing ${name}`, 400, at(termsOf(where, listingId), seller));
    }
    const below = "The sales fee is more than this offer, so accepting it would cost you money.";
    await refused(bench, "an offer below its fee", below, send(bench, cheap, good()));
    await refused(bench, "the terms of an offer below its fee", below, at(termsOf(cheap, there), seller));
    const lacks = "Seller does not have enough active supply to accept this offer.";
    await refused(bench, "more than is listed", lacks, send(bench, many, good()));
    await refused(bench, "more than there is", lacks, send(bench, dear, named(few, "other")));
    for (const [n, shown] of [undefined, null, "", "other", ` ${fee}`, 7].entries())
      await refused(bench, `a fee nobody saw ${n}`, stale, send(bench, one, named(there, shown)), conflict);
    const noBatch =
      "That batch isn't valid. Give it a name of up to 512 characters, with no spaces around it, and a size from 1 to 100.";
    for (const [n, [acceptanceBatchId, acceptanceBatchSize]] of [
      ...[0, -1, 1.5, 101, "many", {}, false].flatMap((size) => [
        ["batch", size],
        [null, size],
      ]),
      ...["", " batch", "batch\ufeff", "a\tb", "a\u0085b", "b".repeat(513), "\u{1f409}".repeat(257)].map((name) => [
        name,
        1,
      ]),
    ].entries())
      await refused(
        bench,
        `a batch that is none ${n}`,
        noBatch,
        send(bench, n % 2 ? one : offer(offers.unknown), named(there, "x", { acceptanceBatchId, acceptanceBatchSize })),
      );
    await refused(
      bench,
      "a batch of nothing at a fee nobody saw",
      stale,
      send(bench, one, named(there, "x", { acceptanceBatchId: null, acceptanceBatchSize: null })),
      conflict,
    );
    const noTime =
      "A photo on this listing has a capture time we can't read. Correct or clear it, then accept the offer.";
    await refused(bench, "a photo of no time at a fee nobody saw", noTime, send(bench, one, named(undated, "x")));
  });
  await placed(bench, "what is refused");
  await align(bench);
  await caughtUp(bench);
}

/** A seller or a buyer who is away, and a listing without the photos it needs. */
export async function acceptUnable(bench: Bench) {
  await begin(bench);
  const { compare, at } = bench;
  const { there, mine, fee } = await market(bench, 2);
  const [one] = mine as [string];
  const set = (path: string, caller: CallerName, body: Row = {}) =>
    at(`${availability}/${path}`, caller, { method: "POST", body: { idempotencyKey: attempt(), ...body } });
  const go = () => send(bench, one, named(there, fee));
  await compare.same("a seller who leaves", 200, set("disable", seller, { reasonCategory: "travel" }));
  for (const isSeen of [false, true]) {
    if (isSeen) await caughtUp(bench);
    const words = "Seller listing availability is off.";
    for (const door of ["front", "back"] as const)
      await refused(bench, `an offer to one who is away, ${door} ${isSeen}`, words, go(), { door });
    await align(bench);
  }
  await compare.same("the terms for one who is away", 200, at(termsOf(one, there), seller));
  await compare.same("a seller who is back", 200, set("enable", seller));
  await compare.same("a buyer who leaves", 200, set("disable", buyer, { scope: "offers" }));
  for (const isSeen of [false, true]) {
    if (isSeen) await buyerSeen(bench, "unavailable");
    for (const door of ["front", "back"] as const)
      await refused(bench, `an offer of one who is away, ${door} ${isSeen}`, notOpen, go(), { ...conflict, door });
    await compare.same(`the terms of one who is away ${isSeen}`, isSeen ? 400 : 200, at(termsOf(one, there), seller));
    await align(bench);
  }
  await compare.same("a buyer who is back", 200, set("enable", buyer));
  await buyerSeen(bench, "available");
  await caughtUp(bench);

  await inForce(bench, policyKey, policy(rules));
  await storing(bench, "listings that lack something", 0, async () => {
    for (const door of ["front", "back"] as const)
      await compare.same(`an offer for one without its photos, ${door}`, 409, go(), { door });
  });
  const [ofAll] = rules;
  const { sellerTrust: _, ...noTrust } = ofAll.outcome as Row;
  await inForce(bench, policyKey, policy([{ ...ofAll, outcome: { ...noTrust, sellerTrust: null } }]));
  await storing(bench, "listings that lack photos alone", 0, () =>
    refused(bench, "photos alone", "listing_evidence_incomplete", go(), conflict),
  );
  const only = { ...(ofAll.selector as Row), categoryIds: [id("ctg", 9)] };
  await catalogTold(bench);
  await inForce(bench, policyKey, policy([{ ...ofAll, selector: only }]));
  for (const why of untold(card(cards.whole)))
    await whileUntold(bench, why, () =>
      storing(bench, `a listing of ${why[0]}`, 0, async () => {
        for (const door of ["front", "back"] as const)
          await refused(bench, `a listing of ${why[0]}, ${door}`, "listing_item_details_loading", go(), {
            ...conflict,
            door,
          });
      }),
    );
  const nothing = { minimumPhotoCount: 0, requiredSlots: [], sellerTrust: null, buyerAcknowledgment: "required" };
  await inForce(bench, policyKey, policy([{ ...ofAll, outcome: nothing }]));
  await align(bench);
  await takes(bench, "an offer for one that has all of nothing", one, named(there, fee));
  await placed(bench, "one that has all of nothing");
  await begin(bench);
  await caughtUp(bench);
}

/** Offers that are accepted, alone and in batches, each at one host and sent again to both. */
export async function accepts(bench: Bench) {
  await begin(bench);
  const { compare, at } = bench;
  for (const [here, there] of doors) {
    const by = (name: string) => `${name}, ${here}`;
    const { there: one, mine, fee } = await market(bench, 7);
    const [first, second, third, fourth, fifth, sixth, seventh] = mine as [string, ...string[]] as string[];
    const next = await forSale(bench);
    const bigger = await wanted(bench, {
      quantityRequested: 4,
      priceAmount: "24.99",
      itemSubtitle: "b",
      productSummary: "c",
    });
    await caughtUp(bench);
    const ask = named(one, fee);
    const took = await takes(bench, by("one alone"), first!, { ...ask, more: 1 }, here);
    const other = send(bench, first!, named(one, "any"));
    await storing(bench, by("the same under another name"), 0, async () => {
      for (const door of [here, there]) {
        const again = await compare.same(by(`under another name, ${door}`), 201, other, { door });
        compare.note(by("under another name"), again.native.text === took.native.text ? null : "is told otherwise");
        await refused(bench, by(`for another listing, ${door}`), taken, send(bench, first!, named(next, fee)), {
          ...conflict,
          door,
        });
        const late = turn(bench, first!, "withdraw", buyer);
        await compare.same(by(`taken back too late, ${door}`), 409, late, { door });
      }
    });
    await align(bench);
    // Its page does not know yet.
    const read = after(bench, submittedOne(first!), { [context]: await last(bench) }, buyer);
    await compare.same(by("what its buyer sees before its page has it"), 503, read);

    const used = send(bench, second!, named(one, fee, { sourceActionKey: ask.sourceActionKey }));
    await refused(bench, by("its name for another offer"), "attempt_conflict", used, { ...conflict, door: there });
    const its = named(one, fee);
    const name = its.sourceActionKey;
    await takes(bench, by("another offer"), second!, its, there);
    for (const [listingId, more] of [
      [next, {}],
      [one, { feeQuoteFingerprint: "other" }],
      [one, { acceptanceBatchId: "batch" }],
      [one, { acceptanceBatchSize: 1 }],
    ] as const) {
      const again = named(listingId, fee, { sourceActionKey: name, ...more });
      await refused(
        bench,
        by(`its name for ${JSON.stringify(more)}`),
        "attempt_conflict",
        send(bench, second!, again),
        {
          ...conflict,
          door: here,
        },
      );
    }

    const batch = `batch-${here}`;
    const together = (...ids: readonly (string | undefined)[]) => ids.map((offerId) => ({ offerId, listingId: one }));
    const rest = { acceptanceBatchId: batch, acceptanceBatchSize: 3 };
    const others = { acceptanceBatchOffers: together(third, fourth, fifth, first) };
    await takes(bench, by("the first of three"), third!, named(one, fee, { ...rest, ...others }), here);
    await takes(bench, by("the second of three"), fourth!, named(one, fee, { ...rest, ...others }), there);
    await takes(bench, by("the third, that names no other"), fifth!, named(one, fee, rest), here);
    const loose = { acceptanceBatchId: `${batch} loose`, acceptanceBatchSize: "1", acceptanceBatchOffers: "none" };
    await takes(bench, by("one of a batch that is sent otherwise"), sixth!, named(next, fee, loose), there);
    const sizeless = { acceptanceBatchId: `${batch}-sizeless`, acceptanceBatchOffers: together(first, seventh) };
    await takes(bench, by("one of a batch without a size"), seventh!, named(next, fee, sizeless), here);
    const dear = await feeOf(bench, bigger, next);
    await takes(bench, by("four units at another price"), bigger, named(next, dear), there);
    await placed(bench, by("all of them"));
    await caughtUp(bench);
    for (const [who, path, status] of [
      ["its buyer", submittedOne(first!), 200],
      ["its seller", match(first!), 404],
      ["its seller, of its terms", termsOf(first!, one), 400],
      ["its seller, of all", matches, 200],
      ["its seller, of the listing", `${all}/${one}`, 200],
    ] as const)
      await compare.same(by(`what ${who} sees`), status, at(path, who === "its buyer" ? buyer : seller));
  }
  await strikes.gaps(bench, 1);
}

/** Gives an offer the price its policy asks for, as Marketplace's own job does. */
async function followed(bench: Bench, policyId: string, one: string) {
  const amount = "19.50";
  await tell(
    bench,
    `marketplace.offer-${one}`,
    [
      [
        "marketplace.offer.price-updated",
        { offerId: one, buyerAccountId: accounts.stranger, priceAmount: amount, priceCurrencyCode: "USD" },
      ],
      [
        "marketplace.offer.managed-evaluated",
        {
          offerId: one,
          policyId,
          policyVersion: 3,
          operationId: `op-${one}`,
          status: "applied",
          reason: "market-price-target",
          evidence: { policyRevision: 1, marketPrice: { freshUntil: ago(-day), amount: "20.00" } },
        },
      ],
    ],
    2,
  );
}

/** Offers that follow a policy. They are accepted at the price the policy asks for, and at the versions that were shown. */
export async function acceptManaged(bench: Bench) {
  await begin(bench);
  const { compare, at } = bench;
  const by: CallerName = "owner";
  const door = { ...conflict, door: "back" } as const;
  /** A listing of the other seller's, of the card the policies are of. */
  const n = 9_000;
  const there = listing(n);
  const first = created(n, {
    accountId: accounts.owner,
    catalogItemId: card(own.plain),
    productId: product(own.plain),
    selectedOptions: [],
  });
  const sold: Told = ["published", { ...onSale[1], sellerAccountId: accounts.owner }];
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    await appendListing(db, n, [first, sold], accounts.owner);
    await insert(db, "marketplace_supply_items", {
      item_id: id("inv", n),
      account_id: accounts.owner,
      catalog_catalog_item_id: card(own.plain),
      product_id: product(own.plain),
      storage_location_id: place(4),
      total_quantity: 9,
    });
  }
  const market = (amount: string) => priced(bench, own.plain, { amount });
  // 2.5 percent less than it is worth.
  await market("20.00");
  const { one, mine } = await begun(bench, true);
  const { one: other, mine: second } = await begun(bench, true);
  await caughtUp(bench);
  const go = (which: string, fee: unknown, more: Row = {}) => send(bench, which, named(there, fee, more), by);
  await storing(bench, "a price the policy does not ask for", 0, () =>
    refused(bench, "a price the policy does not ask for", "managed_offer_refresh_required", go(mine, "any"), door),
  );
  // A price the buyer types is on record as the policy's only once the policy was asked again.
  const { mine: typed } = await begun(bench, true);
  await compare.same("the price it asks for", 200, reprice(bench, typed, { priceAmount: "19.50" }));
  await followed(bench, one, mine);
  await followed(bench, other, second);
  await caughtUp(bench);
  const fee = await feeOf(bench, mine, there, by);
  compare.note("the fee of a policy", fee.endsWith(`|${there}:2`) ? null : `is ${fee}`);
  const plain = fee.split("|").slice(0, -2).join("|");
  await storing(bench, "managed offers that are refused", 0, async () => {
    await refused(bench, "a price the buyer typed", "managed_offer_refresh_required", go(typed, fee), door);
    for (const [n, shown] of [plain, `${plain}|${mine}:1|${there}:2`, null].entries())
      await refused(bench, `a fee of other versions ${n}`, stale, go(mine, shown), door);
    await priced(bench, own.plain, null);
    await refused(bench, "a card without a price", "managed_offer_held", go(mine, fee), door);
    await market("18.00");
    await refused(bench, "a card with another price", "managed_offer_refresh_required", go(mine, fee), door);
    await market("20.00");
  });
  await align(bench);
  const limits = { method: "POST", body: { idempotencyKey: attempt(), maxUnitsPerDay: 3 } } as const;
  await compare.same("the listing is changed", 200, at(`${all}/${there}/purchase-limits`, by, limits));
  await storing(bench, "a listing that has changed", 0, () =>
    refused(bench, "a listing that has changed", stale, go(mine, fee), door),
  );
  await align(bench);
  await caughtUp(bench);
  const now = await feeOf(bench, mine, there, by);
  await takes(bench, "a managed offer", mine, named(there, now), "front", 5, by);
  await caughtUp(bench);
  await compare.same("its buyer's policy", 200, at(`/account/offer-policies/${one}`, "stranger"));

  const later = await feeOf(bench, second, there, by);
  await behind(
    bench,
    "a managed offer beside a pause of it",
    append(bench, `marketplace.offer-${second}`, 4, "marketplace.offer.paused", {
      offerId: second,
      buyerAccountId: accounts.stranger,
      at: then,
    }),
    go(second, later),
    409,
    notOpen,
  );
  const { one: third, mine: last } = await begun(bench, true);
  await followed(bench, third, last);
  await caughtUp(bench);
  const shown = await feeOf(bench, last, there, by);
  await behind(
    bench,
    "a managed offer beside the end of its policy",
    append(bench, `marketplace.offer-policy-${third}`, 3, "marketplace.offer-policy.stopped", {
      schemaVersion: 1,
      policyId: third,
      buyerAccountId: accounts.stranger,
      actorUserId: id("usr", 3),
      operationId: "op-between",
      requestHash: "c".repeat(64),
      recordedAt: then,
    }),
    go(last, shown),
    409,
    "managed_offer_conflict",
  );
  for (const door of ["front", "back"] as const)
    await refused(bench, `an offer whose policy is stopped, ${door}`, "managed_offer_held", go(last, shown), {
      ...conflict,
      door,
    });
  await placed(bench, "managed offers");
  await align(bench);
  await caughtUp(bench);
}

/** An item that may still sell in an eBay listing is not sold here, and its order takes no place. */
export async function acceptElsewhere(bench: Bench) {
  await begin(bench);
  const { there, mine, fee } = await market(bench, 2);
  const [one, last] = mine as [string, string];
  const few = await forSale(bench, 2);
  const many = await wanted(bench, { quantityRequested: 6 });
  await caughtUp(bench);
  for (const where of [there, few]) await outside.added(bench, stock.itemOf(where));
  const ask = send(bench, one, named(there, fee));
  await inForce(bench, policyKey, policy(rules));
  await storing(bench, "offers for what may sell elsewhere", 0, async () => {
    for (const door of ["front", "back"] as const)
      await refused(bench, `an item that may sell elsewhere, ${door}`, notEligible, ask, { ...conflict, door });
    await refused(
      bench,
      "more than there is of one that may sell elsewhere",
      "Seller does not have enough active supply to accept this offer.",
      send(bench, many, named(few, fee)),
    );
    await outside.silent(bench, async () => {
      for (const door of ["front", "back"] as const)
        await refused(bench, `Channels is silent, ${door}`, "offer_order_admission_unavailable", ask, {
          status: 503,
          door,
        });
    });
  });
  await placed(bench, "items that may sell elsewhere");
  await inForce(bench, policyKey, null);
  await align(bench);
  await outside.confirmed(bench, stock.itemOf(there));
  await takes(bench, "the same once it is confirmed", one, ask.body as Row);
  await outside.added(bench, stock.itemOf(there), { account_id: accounts[buyer] });
  await takes(bench, "what another may sell elsewhere", last, named(there, fee), "back");
  await placed(bench, "once it is confirmed");
  await begin(bench);
  await caughtUp(bench);
}

/** What Ordering has room for. A seller has a limit of open orders, and a listing has so many units. */
export async function acceptPlaces(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const { there, mine, fee } = await market(bench, 2);
  const [first, second] = mine as [string, string];
  const [north, south, east] = [
    await wanted(bench, sentTo("Dallas")),
    await wanted(bench, sentTo("Boston")),
    await wanted(bench, sentTo("Chicago")),
  ];
  const [beside, afar] = [await forSale(bench), await forSale(bench)];
  await known(bench, there, 5);
  await known(bench, beside, 5);
  await known(bench, afar, 5, { city: "Elsewhere" });
  await caughtUp(bench);
  const go = (one: string, more: Row = {}, where = there) => send(bench, one, named(where, fee, more));
  const batch = (name: string, size: number, ...others: readonly (readonly [string, string])[]): Row => ({
    acceptanceBatchId: name,
    acceptanceBatchSize: size,
    acceptanceBatchOffers: others.map(([offerId, listingId]) => ({ offerId, listingId })),
  });
  const refuses = (name: string, code: string, ask: Ask, right: Row) =>
    storing(bench, name, 0, async () => {
      for (const door of ["front", "back"] as const) {
        const answers = await compare.same(`${name}, ${door}`, 409, ask, { door });
        const { error } = answers.native.json<{ error: Readonly<{ code: string; details: Row }> }>();
        const is = JSON.stringify(error.details) === JSON.stringify(right) && error.code === code;
        compare.note(`${name}, ${door}`, is ? null : `is told ${answers.native.text}`);
      }
      await placed(bench, name);
    });

  await limitTo(bench, 0);
  const none = { limit: 0, openOrders: 0, needed: 1, fits: 0 };
  await refuses("a seller who takes no order", full, go(first), none);
  await limitTo(bench, 2);
  // Two addresses are two orders, and two places they are sent from are two more.
  const wide = batch("batch-wide", 4, [north, beside], [south, there], [east, afar]);
  await refuses("a batch of four orders", full, go(first, wide), { limit: 2, openOrders: 0, needed: 4, fits: 2 });
  const same = batch("batch-same", 2, [second, beside]);
  await align(bench);
  await takes(bench, "two offers of one order", first, named(there, fee, same));
  await placed(bench, "two offers of one order");
  await takes(bench, "the other of the two", second, named(beside, fee, same), "back");
  await placed(bench, "both offers of one order");
  await inOrdering(
    bench,
    "INSERT INTO ordering_seller_open_order_claims (order_id, seller_account_id, claimed_at) VALUES ('ord_open', $1, $2)",
    [accounts[seller], then],
  );
  await refuses("one order too many", full, go(north), { limit: 2, openOrders: 2, needed: 1, fits: 0 });
  await align(bench);
  // A place that has run out is free again.
  await inOrdering(bench, "UPDATE ordering_offer_order_admissions SET expires_at = now() - interval '1 second'");
  await takes(bench, "an offer after a place has run out", north, named(there, fee));
  await inOrdering(bench, "UPDATE ordering_offer_order_admissions SET status = 'used' WHERE source_id = $1", [north]);
  await takes(bench, "an order beside one that is open", south, named(there, fee));
  await limitTo(bench, null);

  // Units that others took of a listing.
  await inOrdering(bench, "DELETE FROM ordering_listing_quantity_claims");
  await inOrdering(
    bench,
    `INSERT INTO ordering_listing_quantity_claims
        (attempt_id, claim_id, listing_id, source_id, seller_account_id, units, expires_at)
      VALUES ('one', 'claim', $1, 'cart', $2, 3, now() + interval '5 minutes'),
             ('two', 'claim', $1, 'cart', $2, 4, now() + interval '5 minutes'),
             ('old', 'other', $1, 'cart', $2, 5, now() - interval '5 minutes')`,
    [afar, accounts[seller]],
  );
  const three = await wanted(bench, { quantityRequested: 2 });
  const [alone, along] = [await wanted(bench), await wanted(bench)];
  await caughtUp(bench);
  const left = { listingId: afar, needed: 2, left: 1 };
  await refuses("more units than are left", short, go(three, {}, afar), left);
  await refuses("a batch of more than are left", short, go(alone, batch("batch-units", 2, [along, afar]), afar), left);
  await align(bench);
  await inOrdering(bench, "UPDATE ordering_listing_quantity_start SET ready_at = NULL");
  await takes(bench, "units while listings are still read in", three, named(afar, fee));
  await inOrdering(bench, "UPDATE ordering_listing_quantity_start SET ready_at = now()");
  await inOrdering(
    bench,
    `INSERT INTO ordering_listing_quantity_claims
        (attempt_id, claim_id, listing_id, source_id, seller_account_id, units, expires_at)
      VALUES ('begun', 'sold', $1, 'batch-begun', $2, 1, now() - interval '1 hour')`,
    [afar, accounts[seller]],
  );
  await takes(bench, "the rest of a batch that has begun", alone, named(afar, fee, batch("batch-begun", 2)), "back");
  await inOrdering(bench, "UPDATE ordering_listing_quantities SET follows_stock = true WHERE listing_id = $1", [afar]);
  await takes(bench, "units of a listing that follows its stock", along, named(afar, fee));
  await placed(bench, "units");

  // Ordering does not answer.
  const last = await wanted(bench);
  await caughtUp(bench);
  await inOrdering(bench, "ALTER TABLE ordering_listing_quantities RENAME TO ordering_listing_quantities_gone");
  await storing(bench, "an offer that Ordering says nothing of", 0, async () => {
    const wrong = { status: 503 } as const;
    for (const door of ["front", "back"] as const)
      await refused(bench, `Ordering is silent, ${door}`, "offer_order_admission_unavailable", go(last), {
        ...wrong,
        door,
      });
  });
  await inOrdering(bench, "ALTER TABLE ordering_listing_quantities_gone RENAME TO ordering_listing_quantities");
  await align(bench);
  await takes(bench, "the same once it answers", last, named(there, fee));
  await inOrdering(bench, "DELETE FROM ordering_seller_open_order_claims");
  await caughtUp(bench);
}

/** What an acceptance and its offer say, changed so that no command wrote it. */
export async function acceptDamaged(bench: Bench) {
  await begin(bench);
  const { compare, at } = bench;
  const { there, mine, fee } = await market(bench, 2);
  const [one, next] = mine as [string, string];
  const ask = send(bench, one, named(there, fee));
  await compare.same("an acceptance before the damage", 201, ask);
  for (const [what, set] of [
    ["an attempt that says more", "payload = payload || '{\"more\": 1}'"],
    ["an attempt whose result says more", put("result,more", "1")],
    ["an attempt of another version", put("result,version", "7")],
    ["an attempt without a result", "payload = payload - 'result'"],
    ["an attempt of another listing", put("result,listingId", '"lst_other"')],
    ["an attempt with other photos", put("result,listingEvidenceSnapshot,snapshotHash", '"sha256:0"')],
    ["an attempt that is not done", put("recovery,ownerStatus", '"prepared"')],
    ["an attempt of another request", put("recovery,canonicalRequestHash", `"${"0".repeat(64)}"`)],
    ["another event", "event_type = 'marketplace.mutation-attempt.begun'"],
  ] as const)
    await broken(bench, "marketplace.mutation-attempt.completed", set, async () => {
      for (const door of ["front", "back"] as const)
        await refused(bench, `${what}, ${door}`, "history_incomplete", ask, { ...conflict, door });
    });
  await compare.same("an acceptance with nothing wrong", 201, ask);
  const again = () => send(bench, one, named(there, fee));
  for (const [what, set] of [
    ["an event nobody writes", "event_type = 'marketplace.offer.sold'"],
    ["a sale without photos", "payload = payload - 'listingEvidenceSnapshot'"],
  ] as const)
    await broken(bench, "marketplace.offer.accepted", set, async () => {
      for (const door of ["front", "back"] as const)
        await refused(bench, `an offer with ${what}, ${door}`, "history_incomplete", again(), { ...conflict, door });
    });
  // The last offer that was made.
  await broken(bench, "marketplace.offer.submitted", put("quantityRequested", "0"), async () => {
    for (const door of ["front", "back"] as const)
      await refused(
        bench,
        `an offer for nothing, ${door}`,
        "history_incomplete",
        send(bench, next, named(there, fee)),
        {
          ...conflict,
          door,
        },
      );
  });
  const terms = await compare.same("the terms once more", 200, at(termsOf(next, there), seller));
  compare.note("the terms once more", terms.native.text.includes(fee) ? null : terms.native.text);
  await align(bench);
  await caughtUp(bench);
}

type Hold = (client: PgPoolClient, side: Side) => Promise<unknown>;
const append =
  ({ databases }: Bench, streamId: string, version: number, eventType: string, payload: Row): Hold =>
  (client, side) => {
    const store = createPostgresEventStore({ pool: databases.on(side, context) });
    return store.appendToStreamsInTransaction(client, [
      {
        streamId,
        expectedVersion: version === 0 ? "no_stream" : version,
        context: contextOf(accounts[seller]),
        events: [{ eventType, payload }],
      } as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1][number],
    ]);
  };
/** Asked while somebody else holds what it is decided from, and answered once that is let go. */
async function behind(bench: Bench, name: string, hold: Hold, ask: Ask, status: number, reason?: string) {
  await held.blocking(
    bench,
    hold,
    async (release) => {
      const answer =
        reason === undefined ? bench.compare.same(name, status, ask) : refused(bench, name, reason, ask, { status });
      await held.waiting(bench, context);
      await release();
      await answer;
    },
    context,
  );
  await placed(bench, name);
  await align(bench);
}

/** Somebody else changes what an acceptance is decided from, between its read and its write. */
export async function acceptHeldUp(bench: Bench) {
  await begin(bench);
  const { databases } = bench;
  await limitTo(bench, 90);
  const versionOf = async (streamId: string) => {
    const sql = "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id = $1";
    const { rows } = await databases.on("native", context).query<{ version: number }>(sql, [streamId]);
    return rows[0]?.version ?? 0;
  };
  const { there, mine, fee } = await market(bench, 9);
  const go = (one: string, where = there) => send(bench, one, named(where, fee));
  const stream = (one: string) => `marketplace.offer-${one}`;
  const whose = (offerId: string) => ({ offerId, buyerAccountId: accounts[buyer], at: then });
  const kind = "marketplace.seller-listing-availability";
  const leaves = {
    ...{ reasonCategory: "travel", availableAgainOn: null, availableAgainAt: null },
    disabledAt: then,
  };
  const [first, second, third, fourth, fifth, sixth, seventh, eighth, ninth] = mine as [
    string,
    ...string[],
  ] as string[];

  await behind(
    bench,
    "an acceptance beside a withdrawal",
    append(bench, stream(first!), 1, "marketplace.offer.withdrawn", whose(first!)),
    go(first!),
    409,
    notOpen,
  );
  await behind(
    bench,
    "an acceptance beside another price",
    append(bench, stream(second!), 1, "marketplace.offer.price-updated", {
      offerId: second,
      buyerAccountId: accounts[buyer],
      priceAmount: "11.00",
      priceCurrencyCode: "USD",
    }),
    go(second!),
    409,
    notEligible,
  );
  const listingStream = `marketplace.listing-${there}`;
  await behind(
    bench,
    "an acceptance beside a change of the listing",
    append(bench, listingStream, await versionOf(listingStream), "marketplace.listing.paused", {
      listingId: there,
      reason: "seller",
    }),
    go(third!),
    409,
    notEligible,
  );
  const next = await forSale(bench);
  await caughtUp(bench);
  const [sellers, buyers] = [`${kind}-${accounts[seller]}`, `${kind}-${accounts[buyer]}`];
  await behind(
    bench,
    "an acceptance beside the seller's leaving",
    append(bench, sellers, await versionOf(sellers), `${kind}.disabled`, { accountId: accounts[seller], ...leaves }),
    go(fourth!, next),
    409,
    notEligible,
  );
  const back = { accountId: accounts[seller], enabledAt: then };
  await held.blocking(
    bench,
    append(bench, sellers, await versionOf(sellers), `${kind}.enabled`, back),
    (release) => release(),
    context,
  );
  const away = `${kind}.offers-disabled`;
  await behind(
    bench,
    "an acceptance beside the buyer's leaving",
    append(bench, buyers, await versionOf(buyers), away, { accountId: accounts[buyer], ...leaves }),
    go(fifth!, next),
    409,
    notOpen,
  );
  await held.blocking(
    bench,
    append(bench, buyers, await versionOf(buyers), `${kind}.offers-enabled`, { ...back, accountId: accounts[buyer] }),
    (release) => release(),
    context,
  );
  await align(bench);

  const row =
    (streamId: string): Hold =>
    (client) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
  for (const [name, one, waited] of [
    ["its offer", sixth!, stream(sixth!)],
    ["its listing", seventh!, `marketplace.listing-${next}`],
    ["its seller", eighth!, sellers],
    ["its buyer", ninth!, buyers],
  ] as const)
    await behind(bench, `an acceptance that waits for ${name}`, row(waited), go(one, next), 201);
  await limitTo(bench, null);
  await caughtUp(bench);
}

/** The host dies while an acceptance is stored, or when all of it is, and a caller leaves before the answer. */
export async function acceptBroken(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  await limitTo(bench, 90);
  const { there, mine, fee } = await market(bench, 3);
  const again = (name: string, ask: Ask, count: number) =>
    storing(bench, name, count, async () => {
      for (const door of ["front", "back"] as const) await compare.same(`${name}, ${door}`, 201, ask, { door });
      await align(bench);
    });
  const deaths = strikes.deaths("marketplace.offer.accepted");
  for (const [n, death] of deaths.entries()) {
    const ask = send(bench, mine[n]!, named(there, fee));
    await strikes.dies(bench, death, ask, 500, 201);
    await again(`an acceptance after a death at ${death[0]}`, ask, n === 0 ? whole : 0);
  }
  const [[, inserted]] = deaths;
  const left = send(bench, mine[2]!, named(there, fee));
  await strikes.leaves(bench, inserted, left, whole, 201);
  await again("an acceptance of a caller who left", left, 0);
  await limitTo(bench, null);
  await caughtUp(bench);
}

/** Everything stored on both sides, there and in Ordering, and nothing private in what the native host tells others. */
export async function acceptStored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  await caughtUp(bench);
  await pairHashes(bench);
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["marketplace_offer_pages", "offer_id"],
    ["marketplace_listing_pages", "listing_id"],
    ["marketplace_buyer_offer_policy_pages", "policy_id"],
  ] as const) {
    const sql = `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`;
    const rows = await compare.rows(table, (side) => databases.on(side, context), sql);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  await placed(bench, "everything");
  await strikes.gaps(bench, 1);
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/offers/matches/{id}/accept"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, "78701"])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function acceptRaces(bench: Bench) {
  await begin(bench);
  const { compare, databases } = bench;
  const crowd = (name: string, ask: (n: number) => Ask, events: (done: number) => number) =>
    strikes.crowd(bench, name, [201, 409], strikes.times(ask), events);
  for (let round = 0; round < 3; round += 1) {
    const { there, mine, fee } = await market(bench, 2 + strikes.crowded);
    const [one, two, ...many] = mine as [string, string, ...string[]];
    const same = send(bench, one, named(there, fee));
    await crowd(
      "one acceptance many times",
      () => same,
      () => whole,
    );
    const places = [there, await forSale(bench), await forSale(bench)];
    await caughtUp(bench);
    const names = (n: number) => send(bench, two, named(places[n % 3]!, fee));
    await crowd("one offer for three listings", names, () => whole);
    // As many units as Ordering lets it sell, whichever host asks.
    const few = await forSale(bench);
    await known(bench, few, 3);
    await caughtUp(bench);
    const sold = await crowd(
      "many offers for few units",
      (n) => send(bench, many[n]!, named(few, fee)),
      (done) => done * whole,
    );
    const done = sold.filter(({ status }) => status === 201).length;
    compare.note("many offers for few units", done <= 3 ? null : `sold ${done}`);
    const units =
      "SELECT count(DISTINCT claim_id)::int AS count FROM ordering_listing_quantity_claims WHERE listing_id = $1";
    const { rows } = await databases.on("native", ordering).query<{ count: number }>(units, [few]);
    // Whoever is not accepted has given its units back.
    compare.note("the units of few", rows[0]!.count === done ? null : `${rows[0]!.count} are taken for ${done}`);
    await caughtUp(bench);
  }
  await strikes.gaps(bench, 1);
}

/** An account, and an address, sends so many acceptances and no more to each host. */
export const acceptLimited = (bench: Bench) =>
  limited(bench, {
    send: (caller) => send(bench, offer(offers.unknown), {}, caller),
    most: mostAccepted,
    alone: "owner",
    another: "stranger",
    others: ["stranger"],
    mayNot: "viewer",
  });
