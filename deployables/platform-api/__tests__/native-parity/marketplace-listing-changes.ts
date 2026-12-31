import { createHash } from "node:crypto";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import {
  createPostgresEventStore,
  openRequestTerminalInTransaction,
  ownerPredicateKey,
  reserveOwnerPredicateInTransaction,
  withConfigurationEpochTransaction,
} from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id } from "./callers";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as held from "./identity-attempts";
import { policy, policyKey, rules } from "./marketplace-fixtures";
import { appendListing, contextOf, created, published, type Told } from "./marketplace-histories";
import { catalogTold, inForce, untold, whileUntold } from "./marketplace-offer-changes";
import { all } from "./marketplace-reads";
import { broken } from "./marketplace-review-states";
import { align, attempt, context, doors, events, last, refused, storing, whyNot } from "./marketplace-review-told";
import { changed, prepare } from "./marketplace-seller-settings";
import { card, cards, listing, product, words, type Row } from "./marketplace-words";
import * as strikes from "./marketplace-strikes";

export const seller = "stranger";
export const account = accounts[seller];
export type Step =
  | "price"
  | "purchase-limits"
  | "certification-number"
  | "pause"
  | "withdraw"
  | "quantity-cap"
  | "publish";
type Named = Readonly<Record<string, string>>;

/** How many listings were made here. Each has a number of its own. */
let made = 4_000;
/** A listing of the seller's with these events after its first. */
export async function listed({ databases }: Bench, told: readonly Told[] = [], change: Row = {}) {
  const n = (made += 1);
  const first = created(n, { accountId: account, ...change });
  for (const side of sides) await appendListing(databases.on(side, context), n, [first, ...told], account);
  return listing(n);
}
export const onSale: Told = ["published", { ...published(1)[1], sellerAccountId: account }];
export const pausedFor = (reason: string, more: Row = {}): Told => ["paused", { reason, ...more }];
export const withdrawn: Told = ["withdrawn", {}];
/** A card in a slab, whose number nobody gave yet. */
export const slab = {
  catalogItemId: card(cards.slab),
  productId: product(cards.slab),
  gradedCard: { gradingCompany: "PSA", grade: "10", certificationNumber: null, note: words },
} as const;
/** A listing that was made for a channel and is on none. */
export const elsewhere = {
  schemaVersion: 2,
  publicationScope: "channel-only",
  nativeVisibility: "disabled",
  nativeFeeState: "not-enrolled",
  productMeasureSnapshot: null,
  shippingAllowancePercentageBps: 0,
  feeLocks: [],
  shipFromAddress: {
    ...Object.fromEntries(["company", "line2", "phone", "email"].map((name) => [name, null])),
    ...{ name: "A Seller", line1: "1 Main St", city: "Town", state: "CA", postalCode: "90001", country: "US" },
  },
  ...Object.fromEntries(
    [
      ...["itemLanguageCode", "itemTitle", "itemSubtitle", "productSummary", "storageLocationName", "shipFromCode"],
      ...["marketplaceSalesFeeUnitAmount", "sellerNetUnitAmount", "termsScheduleId"],
      ...["termsAgreementId", "termsResolvedAt", "feeQuoteFingerprint", "evidenceRequirements"],
    ].map((name) => [name, null]),
  ),
} as const;

export const post = ({ at }: Bench, one: string, step: Step, body?: unknown, headers: Named = {}): Ask => {
  const ask = at(`${all}/${one}/${step}`, seller, { method: "POST", ...(body === undefined ? {} : { body }) });
  return { ...ask, headers: { ...ask.headers, ...headers } };
};
export const named = (more: Row = {}): Row => ({ idempotencyKey: attempt(), ...more });
const costs = (priceAmount: unknown, more: Row = {}) => named({ priceAmount, priceCurrencyCode: "USD", ...more });
const numbered = (certificationNumber: unknown) => named({ certificationNumber });
const steps = ["price", "purchase-limits", "certification-number", "pause", "withdraw"] as const;
type Own = (typeof steps)[number];
/** A body each change is made with. */
const good: Readonly<Record<Own, () => Row>> = {
  price: () => costs("19.99"),
  "purchase-limits": () => named({ maxUnitsPerDay: 2 }),
  "certification-number": () => numbered("12345678"),
  pause: () => named(),
  withdraw: () => named(),
};
const [no, noField, noCurrency, noNumber, unnamed, taken] = [
  "listing_command_rejected",
  "listing_request_unknown_field",
  "listing_price_currency_invalid",
  "listing_certification_number_invalid",
  "invalid_attempt",
  "attempt_conflict",
] as const;

export async function listingCallers(bench: Bench) {
  const one = await listed(bench);
  await everyCaller(
    bench,
    "listings.manage",
    steps.map((step) => ["POST", `${all}/${one}/${step}`, 400] as const),
  );
}

/** Nothing is stored for what cannot be, and what is wrong first is told first. */
export async function listingRefusals(bench: Bench) {
  const { compare, at } = bench;
  await catalogTold(bench);
  const one = await listed(bench, [onSale]);
  const gone = await listed(bench, [withdrawn]);
  const draft = await listed(bench);
  const foreign = await listed(bench, [], { accountId: accounts.owner });
  const single = await listed(bench, [], elsewhere);
  const many = await listed(bench, [], slab);
  const bodies = [undefined, "", "{", "[]", "7", '"text"', "null", '{"priceAmount":"9"'] as const;
  const amounts = [
    "",
    " ",
    "ten",
    "0",
    "0.00",
    "-1",
    "+1",
    "1.005",
    "1e3",
    "10000000000",
    ".5",
    null,
    true,
    {},
    [],
    [1, 2],
  ];
  await storing(bench, "changes that are refused", 0, async () => {
    for (const body of bodies) {
      await refused(bench, `a price of ${body}`, whyNot(body, noCurrency), post(bench, one, "price", body));
      await refused(bench, `a number of ${body}`, noField, post(bench, one, "certification-number", body));
      for (const step of ["purchase-limits", "pause", "withdraw"] as const)
        await refused(bench, `${step} of ${body}`, whyNot(body, unnamed), post(bench, one, step, body));
    }
    for (const [step, reason, wrong] of [
      ["price", noField, [{ price: 1 }, costs("9", { expectedVersion: 1 }), costs("9", { listingId: one })]],
      ["certification-number", noField, [{ number: 7 }, { ...numbered("1"), more: null }]],
      [
        "price",
        noCurrency,
        [null, "", "US", "USDD", "U$D", 7, ["USD"], "\u00dcSD"].map((priceCurrencyCode) =>
          costs("x", { priceCurrencyCode }),
        ),
      ],
      ["price", no, amounts.map((amount) => costs(amount))],
      [
        "purchase-limits",
        no,
        [
          ...[0, -1, 1.5, 6, "0x6"].map((maxUnitsPerOrder) => named({ maxUnitsPerOrder })),
          named({ maxUnitsPerOrder: 3, maxUnitsPerDay: 2 }),
          named({ maxUnitsPerOrder: 3, maxUnitsPerCustomerAccount: 2 }),
          named({ purchaseLimits: { max_units_per_day: 5, max_units_per_customer_account: "4" } }),
        ],
      ],
      ["certification-number", no, [numbered("12345678"), numbered("")]],
    ] as const satisfies readonly (readonly [Step, string, readonly unknown[]])[])
      for (const [n, body] of wrong.entries())
        await refused(bench, `${step} ${reason} ${n}`, reason, post(bench, one, step, body));

    for (const step of steps) {
      const body = good[step]();
      const short = { ...body, idempotencyKey: "short" };
      for (const id of ["lst%20x", "%F0%9F%90%89", "x".repeat(1_025), "%20", "lst%2Fx"]) {
        const ask = post(bench, id, step, short);
        await refused(bench, `${step} of ${id.slice(0, 20)}`, "listing_request_id_invalid", ask);
      }
      for (const id of [foreign, listing(999), `${one}x`, one.toUpperCase()]) {
        const ask = post(bench, id, step, good[step]());
        await refused(bench, `${step} of ${id}`, "listing_not_found", ask, { status: 404 });
      }
      await refused(bench, `${step} of one that is gone`, no, post(bench, gone, step, good[step]()));
      await refused(bench, `${step} under a short name`, unnamed, post(bench, one, step, short));
      for (const requestHash of ["", "x", 7])
        await refused(bench, `${step} with ${requestHash}`, unnamed, post(bench, one, step, { ...body, requestHash }));
      const other = post(bench, one, step, { ...body, requestHash: "0".repeat(64) });
      await refused(bench, `${step} with another hash`, taken, other, { status: 409 });
    }
    // What has no text.
    const silent = { toString: 1, valueOf: 1 };
    for (const [step, body] of [
      ["price", costs(silent)],
      ["purchase-limits", named({ maxUnitsPerDay: silent })],
    ] as const)
      await compare.same(`${step} that says nothing`, 500, post(bench, one, step, body));
    for (const step of ["price", "purchase-limits"] as const)
      await refused(bench, `${step} of one for a channel`, no, post(bench, single, step, good[step]()));
    await refused(bench, "a draft that is paused", no, post(bench, draft, "pause", named()));
    for (const number of ["", " ", "a\u0007", "a".repeat(65), "\u{1f409}".repeat(65), null, 7]) {
      const ask = post(bench, many, "certification-number", numbered(number));
      await refused(bench, `a number of ${String(number).slice(0, 9)}`, noNumber, ask);
    }
  });
  await align(bench);
  await bench.sync();
  await compare.same("the seller's listings are as they were", 200, at(all, seller));
}

/** What is told of a change that is made. */
export const done = (id: string, version: number, status: string): Row => ({ id, version, status });

/** What a listing costs, asked for at one host and changed at the other. */
export async function pricesChanged(bench: Bench) {
  const { compare, at } = bench;
  const status = "price-updated";
  for (const [here, there] of doors) {
    const of = (name: string) => `${name}, ${here}`;
    const one = await listed(bench, [onSale]);
    const first = post(bench, one, "price", costs(" 012.50 "));
    await changed(bench, of("a price"), 1, first, done(one, 3, status), here);
    const same = post(bench, one, "price", { ...(first.body as Row), priceAmount: 12.5 });
    await storing(bench, of("the price in another form"), 0, () =>
      compare.same(of("the price in another form"), 200, same, { door: there }),
    );
    for (const more of [{ priceAmount: "12.51" }, { priceCurrencyCode: "EUR" }, { priceCurrencyCode: "usd" }]) {
      const other = post(bench, one, "price", { ...(first.body as Row), ...more });
      await refused(bench, of(`its name for ${JSON.stringify(more)}`), taken, other, { status: 409, door: there });
    }
    const pause = post(bench, one, "pause", { idempotencyKey: (first.body as Row).idempotencyKey });
    await changed(bench, of("another change under its name"), 1, pause, done(one, 4, "paused"), there);
    const again = post(bench, one, "price", costs("12.5", { feeQuoteFingerprint: "quote-1" }));
    await changed(bench, of("the price it has"), 0, again, done(one, 4, status), there);
    const body = { priceAmount: [13], priceCurrencyCode: " usd ", feeQuoteFingerprint: 7 };
    const beside = post(bench, one, "price", body, { "idempotency-key": attempt() });
    await changed(bench, of("a price beside its name"), 1, beside, done(one, 5, status), there);
    const euro = post(bench, one, "price", costs("9999999999.99", { priceCurrencyCode: "EUR" }));
    await changed(bench, of("the highest price"), 1, euro, done(one, 6, status), here);
    // The first is told as it was, whatever came after it.
    await changed(bench, of("the first again"), 0, first, done(one, 3, status), there);

    const page = `${all}/${one}`;
    const read = after(bench, page, { [context]: await last(bench) }, seller);
    await compare.same(of("a price before its page"), 503, read);
    await bench.sync();
    await compare.same(of("a price at last"), 200, read);
    await compare.same(of("what it cost"), 200, at(`${page}/fee-history`, seller));
  }
  // Each unit keeps the terms it was listed at.
  const terms = { marketplaceSalesFeeFixedAmount: "1.00", marketplaceSalesFeeCapAmount: "3.00" };
  const feeLocks = (created(1)[1].feeLocks as readonly Row[]).map((lock, n) =>
    n === 0 ? { ...lock, terms: { ...(lock.terms as Row), ...terms } } : lock,
  );
  const dear = await listed(bench, [], { feeLocks });
  for (const [n, amount] of ["1.99", "33.33", "1000"].entries())
    await changed(
      bench,
      `a price of ${amount}`,
      1,
      post(bench, dear, "price", costs(amount)),
      done(dear, n + 2, status),
    );
  await storing(bench, "prices below the fee", 0, async () => {
    for (const [where, amount] of [
      [dear, "0.99"],
      [await listed(bench, [onSale]), "0.01"],
    ] as const)
      for (const door of ["front", "back"] as const) {
        const name = `a price of ${amount}, ${door}`;
        await refused(bench, name, "listing_price_below_fee", post(bench, where, "price", costs(amount)), { door });
      }
  });
  await bench.sync();
}

/** How many of a listing a buyer can have. */
export async function limitsChanged(bench: Bench) {
  const status = "purchase-limits-updated";
  for (const [here, there] of doors) {
    const one = await listed(bench, [onSale]);
    let version = 2;
    for (const [n, [body, count]] of (
      [
        [{ maxUnitsPerOrder: 1, maxUnitsPerDay: " 0x2 ", max_units_per_customer_account: "5" }, 1],
        [{ purchaseLimits: { maxUnitsPerOrder: "1", max_units_per_day: 2, maxUnitsPerCustomerAccount: 5 } }, 0],
        [{ purchaseLimits: "x", maxUnitsPerOrder: "ten", maxUnitsPerDay: true, more: words }, 1],
        [{ purchaseLimits: [], maxUnitsPerOrder: 3 }, 1],
        [{}, 0],
        [{ maxUnitsPerOrder: "", max_units_per_order: 3 }, 0],
        [{ maxUnitsPerOrder: null, max_units_per_order: [3] }, 1],
      ] as const
    ).entries()) {
      version += count;
      const door: Door = n % 2 ? there : here;
      const ask = post(bench, one, "purchase-limits", named(body));
      await changed(bench, `limits ${n}, ${door}`, count, ask, done(one, version, status), door);
    }
  }
  // A listing keeps its limits when what there is of it changes.
  const limits = { maxUnitsPerOrder: 1, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null };
  const capped: Told = ["quantity-cap-updated", { quantityCap: 2, feeLocks: created(1)[1].feeLocks }];
  const kept = await listed(bench, [["purchase-limits-updated", { purchaseLimits: limits }], capped]);
  await changed(bench, "the limits it kept", 0, post(bench, kept, "purchase-limits", named({ maxUnitsPerOrder: 1 })));
  await refused(bench, "more than is left", no, post(bench, kept, "purchase-limits", named({ maxUnitsPerOrder: 3 })));
  await bench.sync();
}

/** The number of a card in a slab, which is its seller's to give until it is on sale. */
export async function numbersGiven(bench: Bench) {
  const { compare } = bench;
  const step = "certification-number";
  const status = `${step}-set`;
  const give = (one: string, number: unknown) => post(bench, one, step, numbered(number));
  const one = await listed(bench, [], slab);
  await changed(bench, "a number", 1, give(one, "\u00a0AB 12-3 "), done(one, 2, status), "back");
  await changed(bench, "the number it has", 1, give(one, "AB 12-3"), done(one, 3, status), "front");
  await changed(bench, "a long number", 1, give(one, "\u{1f409}".repeat(64)), done(one, 4, status), "back");
  await storing(bench, "half a dragon", 0, async () => {
    for (const side of sides) await compare.alone("half a dragon", side, give(one, "\ud800"), "front", 400);
  });

  const digits = { minimumDigits: 8, maximumDigits: 9 };
  const { outcome, ...rule } = rules[1] as Row & { outcome: Row };
  await inForce(bench, policyKey, policy([{ ...rule, outcome: { ...outcome, certificateNumber: digits } }]));
  for (const number of ["1234567", "1234567890", "1234567a", "\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668"])
    await refused(bench, `a number that is ${number}`, noNumber, give(one, number));
  await changed(bench, "a number in parts", 1, give(one, " 1234 5678\ufeff"), done(one, 5, status), "front");
  const other = await listed(bench, [], { ...slab, selectedOptions: [] });
  await changed(bench, "a number no rule is for", 1, give(other, "1234567a"), done(other, 2, status), "back");
  for (const [name, told, change] of [
    ["one that was on sale", [onSale, pausedFor("seller")], slab],
    ["one that is gone", [withdrawn], slab],
    ["one that is in no slab", [], {}],
  ] as const)
    await refused(bench, `the number of ${name}`, no, give(await listed(bench, told, change), "12345678"));
  // A rule for some cards alone, while nobody knows whether this is one of them.
  const only = { ...(rule.selector as Row), categoryIds: [id("ctg", 1)] };
  await catalogTold(bench);
  await inForce(
    bench,
    policyKey,
    policy([{ ...rule, selector: only, outcome: { ...outcome, certificateNumber: digits } }]),
  );
  const unsure = await listed(bench, [], slab);
  const ask = give(unsure, "1234567a");
  for (const why of untold(card(cards.slab)))
    await whileUntold(bench, why, () =>
      storing(bench, `a number, ${why[0]}`, 0, async () => {
        for (const door of ["front", "back"] as const)
          await refused(bench, `a number, ${why[0]}, ${door}`, "listing_item_details_loading", ask, {
            status: 409,
            door,
          });
      }),
    );
  await align(bench);
  await changed(bench, "a number once all is told", 1, ask, done(unsure, 2, status), "back");
  await inForce(bench, policyKey, null);
  await bench.sync();
}

/** Listings that are paused and taken back, whatever they were before. */
export async function offSale(bench: Bench) {
  const sold = (more: Row = {}) => pausedFor("quantity-sold", more);
  for (const [n, [name, told, count]] of (
    [
      ["on sale", [onSale], 1],
      ["paused by its seller", [onSale, pausedFor("seller")], 0],
      ["paused, and nobody said why", [onSale, ["paused", {}]], 0],
      ["paused for want of stock", [onSale, pausedFor("inventory-capacity")], 1],
      ["paused for want of a price", [onSale, pausedFor("policy-input-missing")], 1],
      ["sold out", [onSale, sold()], 1],
      ["sold out, and paused by its seller", [onSale, sold({ reasonBeforeSold: "seller" })], 0],
      ["sold out, and paused for another reason", [onSale, sold({ reasonBeforeSold: "policy-input-missing" })], 1],
    ] as const satisfies readonly (readonly [string, readonly Told[], number])[]
  ).entries()) {
    const [here, there] = doors[n % 2]!;
    const one = await listed(bench, told);
    const version = told.length + 1 + count;
    const paused = done(one, version, "paused");
    const why = post(bench, one, "pause", named({ reason: words }));
    await changed(bench, `a pause of one ${name}`, count, why, paused, here);
    await changed(bench, `another pause of one ${name}`, 0, post(bench, one, "pause", named()), paused, there);
    const end = post(bench, one, "withdraw", named());
    await changed(bench, `the end of one ${name}`, 1, end, done(one, version + 1, "withdrawn"), there);
    for (const step of ["pause", "withdraw"] as const)
      await refused(bench, `${step} of one that was ${name}`, no, post(bench, one, step, named()), { door: here });
  }
  for (const change of [{}, elsewhere]) {
    const one = await listed(bench, [], change);
    await changed(bench, "the end of a draft", 1, post(bench, one, "withdraw", named()), done(one, 2, "withdrawn"));
  }
  const one = await listed(bench);
  const hashed = post(bench, one, "withdraw", named(), { "chase-sets-request-hash": sha({ listingId: one }) });
  await changed(bench, "the end of one with its hash", 1, hashed, { version: 2 }, "back");
  await bench.sync();
}

/** `canonicalMarketplaceRequest`, hashed. The names of a request are in the order of the alphabet here. */
export const sha = (request: Row) => createHash("sha256").update(JSON.stringify(request)).digest("hex");
const unlimited = { maxUnitsPerCustomerAccount: null, maxUnitsPerDay: null, maxUnitsPerOrder: null };

/** A name under which a form said what it would send is of that alone, at either host. */
export async function listingsPrepared(bench: Bench) {
  for (const [here, there] of doors)
    for (const [step, name, family, body, request] of [
      ["pause", "pauseListing", "listing.pause", {}, { reason: "seller" }],
      ["withdraw", "withdrawListing", "listing.withdraw", {}, {}],
      [
        "price",
        "updateListingPrice",
        "listing.update-price",
        { priceAmount: "7.00", priceCurrencyCode: "USD" },
        { priceAmount: "7", priceCurrencyCode: "USD" },
      ],
      [
        "purchase-limits",
        "updateListingPurchaseLimits",
        "listing.update-purchase-limits",
        { maxUnitsPerDay: 2 },
        { purchaseLimits: { ...unlimited, maxUnitsPerDay: 2 } },
      ],
    ] as const) {
      const of = (what: string) => `${step} ${what}, ${here}`;
      const [one, other] = [await listed(bench, [onSale]), await listed(bench, [onSale])];
      const idempotencyKey = `${attempt()}_${name}`;
      const hash = sha({ listingId: one, ...request });
      await prepare(bench, idempotencyKey, "prepared", { hash, target: one, family, of: "listing" });
      const conflict = { status: 409, door: there };
      await storing(bench, of("that was not prepared"), 0, async () => {
        const another = post(bench, other, step, { ...body, idempotencyKey });
        await refused(bench, of("of another listing"), taken, another, conflict);
        for (const wrong of steps.filter((wrong) => wrong !== step)) {
          const ask = post(bench, one, wrong, { ...good[wrong](), idempotencyKey });
          await refused(bench, of(`taken for ${wrong}`), taken, ask, conflict);
        }
      });
      const ask = post(bench, one, step, { ...body, idempotencyKey });
      await changed(bench, of("that was prepared"), 1, ask, { id: one, version: 3 }, here);
    }
  await bench.sync();
}

/** What Marketplace calls its own store, which either side makes up for itself. */
export async function storeOf({ databases }: Bench, side: Side) {
  const db = databases.on(side, context);
  const { rows } = await db.query<{ incarnation: string }>(
    `INSERT INTO event_configuration_store_identity (singleton, store_id, incarnation) VALUES (true, $1, 'parity')
      ON CONFLICT (singleton) DO UPDATE SET store_id = EXCLUDED.store_id RETURNING incarnation`,
    [context],
  );
  return { storeId: context, incarnation: rows[0]!.incarnation };
}
/** Has a request rest on what a listing is. What it answers opens the request, which nobody can end until then. */
export async function decide(bench: Bench, side: Side, one: string, request: string) {
  const db = bench.databases.on(side, context);
  const predicate = ownerPredicateKey("repricing-listing", one);
  const consumer = await storeOf(bench, side);
  const { rows } = await db.query<{ generation: string }>(
    `SELECT COALESCE((SELECT generation FROM event_owner_stream_invalidations WHERE owner_stream_id = $1), 0)::text
      AS generation`,
    [predicate],
  );
  const target = { listingId: one };
  const reservation = {
    reservationId: request,
    operationId: request,
    ownerStreamId: predicate,
    purpose: "parity",
    resourceKey: predicate,
    consumer: { ...consumer, requestId: request },
    seal: { version: Number(rows[0]!.generation), storeIncarnation: consumer.incarnation },
    target,
    commandFingerprint: request,
  };
  await withConfigurationEpochTransaction(db, (client) => reserveOwnerPredicateInTransaction(client, reservation));
  return () =>
    withConfigurationEpochTransaction(db, (client) =>
      openRequestTerminalInTransaction(client, {
        consumerStoreId: consumer.storeId,
        consumerIncarnation: consumer.incarnation,
        requestId: request,
        commandFingerprint: request,
        target,
        reservations: [reservation],
        preparationDeadline: "2099-01-01T00:00:00.000Z",
      }),
    );
}

/** What became of a request that rests on a listing, the same on both sides. */
export async function settled({ compare, databases }: Bench, request: string, expected: string) {
  const [typescript, native] = await Promise.all(
    sides.map(async (side) => {
      const { rows } = await databases.on(side, context).query<Row>(
        `SELECT t.status, r.status AS reserved, r.release_status, r.released_at IS NOT NULL AS is_released,
            i.status AS closed, i.generation::text, cardinality(i.affected_reservation_ids) AS affected
          FROM event_owner_stream_reservations r
          LEFT JOIN event_request_terminals t ON t.request_id = r.request_id
          LEFT JOIN event_owner_stream_invalidations i ON i.owner_stream_id = r.owner_stream_id
          WHERE r.request_id = $1`,
        [request],
      );
      compare.note(`${request} of ${side}`, rows[0]?.status === expected ? null : `is ${rows[0]?.status}`);
      return JSON.stringify(rows);
    }),
  );
  compare.note(`what is kept of ${request}`, typescript === native ? null : `is ${typescript} and ${native}`);
}

/** Has requests of either side rest on a listing, and looks at what became of them. */
export async function requests(bench: Bench) {
  const { compare } = bench;
  const [typescript, native] = await Promise.all(sides.map((side) => storeOf(bench, side)));
  if (typescript!.incarnation !== native!.incarnation) compare.twins.pair(typescript!.incarnation, native!.incarnation);
  const both = (one: string, request: string) => Promise.all(sides.map((side) => decide(bench, side, one, request)));
  const outcome = (request: string, expected: string) => settled(bench, request, expected);
  return { both, outcome };
}

/** Requests that rest on what a listing is are settled before that changes. */
export async function listingsDecidedOn(bench: Bench) {
  const { compare } = bench;
  const { both, outcome } = await requests(bench);
  for (const [here, there] of doors) {
    for (const [step, expected] of [
      ["price", "ABORTED"],
      ["pause", "ABORTED"],
      ["withdraw", "ABORTED"],
      // Nobody decides on how many a buyer can have.
      ["purchase-limits", "OPEN"],
    ] as const) {
      const one = await listed(bench, [onSale]);
      const request = `a request before ${step}, ${here}`;
      for (const open of await both(one, request)) await open();
      await changed(bench, `${step} after a request, ${here}`, 1, post(bench, one, step, good[step]()), {}, here);
      await outcome(request, expected);
    }
    const one = await listed(bench, [onSale]);
    const lost = `a request nobody can say the end of, ${here}`;
    const opening = await both(one, lost);
    const ask = post(bench, one, "pause", named());
    await storing(bench, `a pause before ${lost}`, 0, async () => {
      await refused(bench, `a pause before ${lost}`, "listing_changed", ask, { status: 409, door: here });
      const price = post(bench, one, "price", costs("5"));
      await refused(bench, `a price before ${lost}`, "listing_changed", price, { status: 409, door: there });
    });
    await align(bench);
    for (const open of opening) await open();
    await changed(bench, `the pause after ${lost}`, 1, ask, done(one, 3, "paused"), there);
    await outcome(lost, "ABORTED");
  }
  await bench.sync();
}

/** Events changed so that no command wrote them. */
export async function listingsDamaged(bench: Bench) {
  const { compare } = bench;
  const one = await listed(bench, [onSale]);
  const ask = post(bench, one, "price", costs("18"));
  await compare.same("a price before the damage", 200, ask);
  const updated = "marketplace.listing.price-updated";
  const parked = "event_type = 'marketplace.listing.parked'";
  for (const [name, set, reason] of [
    ["another account", `for_account_id = '${accounts.owner}'`, taken],
    ["another kind", parked, "history_incomplete"],
  ] as const)
    await broken(bench, updated, set, async () => {
      for (const door of ["front", "back"] as const)
        await refused(bench, `a price with ${name}, ${door}`, reason, ask, { status: 409, door });
    });
  await broken(bench, updated, parked, async () => {
    for (const step of ["price", "purchase-limits", "pause", "withdraw"] as const)
      await compare.same(`${step} after an event nobody writes`, 500, post(bench, one, step, good[step]()));
  });
  await compare.same("a price with nothing wrong", 200, ask);
  await align(bench);
  await bench.sync();
}

type Hold = (client: PgPoolClient, side: Side) => Promise<unknown>;
/** Somebody else stores what happened to a listing after this version of it. */
export const appending =
  ({ databases }: Bench, one: string, version: number, [kind, payload]: Told): Hold =>
  (client, side) => {
    const store = createPostgresEventStore({ pool: databases.on(side, context) });
    return store.appendToStreamsInTransaction(client, [
      {
        streamId: `marketplace.listing-${one}`,
        expectedVersion: version,
        context: contextOf(account),
        events: [{ eventType: `marketplace.listing.${kind}`, payload }],
      } as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1][number],
    ]);
  };
/** Somebody else keeps a listing for a moment and changes nothing. */
export const locking =
  (one: string): Hold =>
  (client) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [`marketplace.listing-${one}`]);
/** A change that waits until somebody else is done. This many events are stored by both of them. */
export async function behind(bench: Bench, name: string, hold: Hold, status: number, count: number, ask: Ask) {
  await storing(bench, name, count, () =>
    held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = bench.compare.same(name, status, ask);
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    ),
  );
  await align(bench);
}
export const refreshed: Told = ["evidence-requirements-refreshed", { evidenceRequirements: null }];

/** Somebody else changes a listing, between the read of a change and its write. */
export async function listingsHeldUp(bench: Bench) {
  for (const step of steps) {
    // Only a number is decided again after somebody else was first.
    const isNumber = step === "certification-number";
    const [told, change] = isNumber ? [[], slab] : [[onSale], {}];
    const [one, other] = [await listed(bench, told, change), await listed(bench, told, change)];
    const [status, count] = isNumber ? [200, 2] : [409, 1];
    const ask = post(bench, one, step, good[step]());
    const beside = appending(bench, one, told.length + 1, refreshed);
    await behind(bench, `${step} behind somebody else`, beside, status, count, ask);
    await changed(bench, `${step} sent once more`, 2 - count, ask, { version: told.length + 3 }, "back");
    const wait = post(bench, other, step, good[step]());
    await behind(bench, `${step} that waits for a moment`, locking(other), 200, 1, wait);
  }
  const one = await listed(bench, [], slab);
  const late = post(bench, one, "certification-number", numbered("12345678"));
  await behind(bench, "a number of one that goes on sale", appending(bench, one, 1, onSale), 400, 1, late);
  await bench.sync();
}

/** The host dies while a change is stored, or when all of it is, and a caller leaves before the answer. */
export async function listingsBroken(bench: Bench) {
  const { compare } = bench;
  const of = 200;
  const make = async (step: Own) => post(bench, await listed(bench, [onSale]), step, good[step]());
  for (const [step, kind] of [
    ["price", "price-updated"],
    ["purchase-limits", "purchase-limits-updated"],
    ["withdraw", "withdrawn"],
  ] as const)
    for (const [n, death] of strikes.deaths(`marketplace.listing.${kind}`).entries()) {
      const ask = await make(step);
      await strikes.dies(bench, death, ask, 500, of);
      const before = await events(bench);
      const name = `${step} after a death at ${death[0]}`;
      for (const door of ["front", "back"] as const) await compare.same(`${name}, ${door}`, 200, ask, { door });
      compare.note(name, (await events(bench)) === before + (n === 0 ? 1 : 0) ? null : "is not stored once");
      await align(bench);
    }
  const [[, inserted]] = strikes.deaths("marketplace.listing.withdrawn");
  const left = await make("withdraw");
  await strikes.leaves(bench, inserted, left, 1, of);
  await storing(bench, "the end of a caller who left", 0, () =>
    compare.same("the end of a caller who left", 200, left, { door: "back" }),
  );
  await bench.sync();
}

/** Everything stored on both sides, and nothing private in what the native host tells others. */
export async function listingsStored(
  bench: Bench,
  step: Step | null = "purchase-limits",
  route = `${all}${step === null ? "" : `/{id}/${step}`}`,
  /** Whether any of the changes was of what a price waits for. */
  hasOwners = true,
) {
  const { compare, databases, fixture, hosts } = bench;
  await bench.sync();
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
    ["marketplace_listing_pages", "listing_id"],
    ["event_owner_stream_invalidations", "owner_stream_id"],
    ["event_owner_stream_reservations", "reservation_id"],
    ["event_request_terminals", "request_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    const isOwners = table.startsWith("event_owner") || table === "event_request_terminals";
    compare.note(`${table} at all`, rows > 0 === (hasOwners || !isOwners) ? null : `${rows} rows`);
  }
  // The seeds have a listing with one of its events gone.
  await strikes.gaps(bench, 1);
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), `/api/marketplace${route}`],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of fixture.secrets)
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function listingRaces(bench: Bench) {
  const crowd = (name: string, allowed: readonly number[], ask: (n: number) => Ask, count: (done: number) => number) =>
    strikes.crowd(bench, name, allowed, strikes.times(ask), count);
  for (let round = 0; round < 3; round += 1) {
    const one = await listed(bench, [onSale]);
    const price = post(bench, one, "price", costs(`${20 + round}`));
    const answers = await crowd(
      "one price many times",
      [200],
      () => price,
      () => 1,
    );
    bench.compare.note("one price", new Set(answers.map(({ text }) => text)).size === 1 ? null : "is told as many");
    const prices = (n: number) => post(bench, one, "price", costs(`${100 + n}`));
    await crowd("many prices", [200, 409], prices, (count) => count);
    const pauses = () => post(bench, one, "pause", named());
    await crowd("many pauses", [200, 409], pauses, () => 1);
    const ends = () => post(bench, one, "withdraw", named());
    await crowd("many ends", [200, 400, 409], ends, (count) => count);
    const mine = await listed(bench, [], slab);
    const numbers = (n: number) => post(bench, mine, "certification-number", numbered(`${n}`));
    await crowd("many numbers", [200, 409], numbers, (count) => count);
  }
  await strikes.gaps(bench, 1);
  await bench.sync();
}
