import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, insert, refusal, type CallerName, type Needs } from "./callers";
import { readable, type Answer, type Ask, type AskOf, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as held from "./identity-attempts";
import { contextOf } from "./marketplace-histories";
import { everywhere } from "./marketplace-offer-changes";
import { most } from "./marketplace-offer-limits";
import { match, matches, submitted, submittedOne } from "./marketplace-offer-reads";
import { buyerPolicy, offer, offers, policies } from "./marketplace-offers";
import { availability } from "./marketplace-reads";
import { broken, put } from "./marketplace-review-states";
import {
  align,
  attempt,
  context,
  doors,
  idsOf,
  last,
  refused,
  says,
  storing,
  tell,
  unread,
  whyNot,
} from "./marketplace-review-told";
import { address, card, listing, odd, ownWords, product, words, type Row } from "./marketplace-words";
import * as strikes from "./marketplace-strikes";

const buyer = "stranger";
const bulk = `${submitted}/bulk`;
const priceOf = (one: string) => `${submitted}/${one}/price`;
const step = (one: string, name: string) => `${submitted}/${one}/${name}`;
const decline = (one: string) => `/account/offers/matches/${one}/decline`;
const steps = ["pause", "resume", "withdraw"] as const;

/** How many offers were made here. Each has an id of its own, the same on both sides. */
let made = 5_000;
const fresh = () => offer((made += 1));

/** Cards nobody has listed, by what is special about each. */
export const own = { plain: 70, chosen: 71, draft: 72, untold: 73 } as const;
const only = (dimensionId: string, ...optionIds: readonly string[]) => ({ appliesWhen: [{ dimensionId, optionIds }] });
const chosen = {
  canonicalDimensionOrder: ["form", "condition", "Grade", "note"].map((dimensionId) => ({ dimensionId })),
  dimensions: [
    {
      dimensionId: "form",
      dimensionName: "Form",
      required: true,
      allowedOptions: [{ optionId: "raw" }, { optionId: "slab" }],
    },
    {
      dimensionId: "condition",
      dimensionName: "Condition",
      required: true,
      ...only("form", "raw"),
      allowedOptions: [{ optionId: "nm" }, { optionId: "lp" }],
    },
    {
      dimensionId: "Grade",
      dimensionName: "Grade",
      required: true,
      ...only("form", "slab"),
      allowedOptions: [{ optionId: "10" }],
    },
    {
      dimensionId: "note",
      dimensionName: "Note",
      required: false,
      allowedOptions: [{ optionId: "signed", ...only("form", "slab") }, { optionId: "none" }],
    },
  ],
} as const;
const option = (dimensionId: unknown, optionId: unknown): Row => ({ dimensionId, optionId });
const ready = new WeakSet<Bench>();
/** Cards to offer for, and workers that read what becomes of an offer, unless nobody asks for them. */
export async function begin(bench: Bench, hasWorkers = true) {
  if (ready.has(bench)) return;
  ready.add(bench);
  for (const [n, change] of [
    [own.plain, {}],
    [own.chosen, { product_schema: chosen }],
    [own.draft, { status: "draft" }],
    [own.untold, { product_schema: "[]" }],
  ] as const satisfies readonly (readonly [number, Row])[])
    for (const side of sides)
      await insert(bench.databases.on(side, context), "marketplace_catalog_items", {
        catalog_item_id: card(n),
        title: `Card ${n}`,
        status: "active",
        ...change,
      });
  if (hasWorkers) await workers(bench, "1 hour", [able]);
}

const reading = [
  "marketplace.offer.submitted",
  "marketplace.offer.paused",
  "marketplace.offer.resumed",
  "marketplace.offer.withdrawn",
];
type Beat = Readonly<{ started: string; beat: string; reads: unknown; lease?: string }>;
const able: Beat = { started: "30 minutes", beat: "0 seconds", reads: reading };
/** What the platform knows of its workers, each time so long ago. */
async function workers(
  { databases }: Bench,
  quiesced: string | null,
  beats: readonly Beat[],
  kind = "platform-worker",
) {
  for (const side of sides) {
    const db = databases.on(side, "control");
    for (const table of ["platform_worker_quiesces", "platform_worker_heartbeats", "platform_control_leases"])
      await db.query(`DELETE FROM ${table}`);
    if (quiesced !== null)
      await db.query("INSERT INTO platform_worker_quiesces VALUES ('platform-worker', now() - $1::interval)", [
        quiesced,
      ]);
    for (const [n, { started, beat, reads, lease }] of beats.entries()) {
      await db.query(
        `INSERT INTO platform_worker_heartbeats (worker_id, worker_kind, metadata, started_at, heartbeat_at)
          VALUES ($1, $2, $3, now() - $4::interval, now() - $5::interval)`,
        [`worker-${n}`, kind, JSON.stringify(reads === undefined ? {} : { consumedEventTypes: reads }), started, beat],
      );
      if (lease !== undefined)
        await db.query(
          `INSERT INTO platform_control_leases (lease_name, owner_id, fencing_token, expires_at, acquired_at, renewed_at)
            VALUES ($1, $2, 1, now() + $3::interval, now(), now())`,
          [`lease-${n}`, `worker-${n}`, lease],
        );
    }
  }
}

const post = ({ at }: Bench, path: string, body?: unknown, caller: CallerName = buyer): Ask =>
  at(path, caller, { method: "POST", ...(body === undefined ? {} : { body }) });
const wants = (more: Row = {}): Row => ({
  attemptId: attempt(),
  offerId: fresh(),
  catalogItemId: card(own.plain),
  productId: product(own.plain),
  itemTitle: words,
  selectedOptions: [],
  shippingDestinationSnapshot: address,
  priceAmount: "10",
  priceCurrencyCode: "USD",
  quantityRequested: 1,
  ...more,
});
const submit = (bench: Bench, more: Row = {}, caller: CallerName = buyer) =>
  post(bench, submitted, wants(more), caller);
export const reprice = ({ at }: Bench, one: string, more: string | Row = {}, caller: CallerName = buyer): Ask =>
  at(priceOf(one), caller, {
    method: "PATCH",
    body:
      typeof more === "string"
        ? more
        : { attemptId: attempt(), priceAmount: "12.5", priceCurrencyCode: "USD", ...more },
  });
export const turn = (bench: Bench, one: string, name: string, caller: CallerName = buyer) =>
  post(bench, step(one, name), undefined, caller);
const refuse = (bench: Bench, one: string, body: unknown = { attemptId: attempt() }, caller: CallerName = "owner") =>
  post(bench, decline(one), body, caller);

const then = "2026-12-20T10:00:00.000Z";
/** An offer of its own with these events after its first. Its page is what the projection makes of them. */
export async function offered(bench: Bench, told: readonly (readonly [string, Row?])[] = [], origin: Row = {}) {
  const one = fresh();
  const whose = { offerId: one, buyerAccountId: accounts[buyer] };
  const first = {
    ...whose,
    catalogItemId: card(own.plain),
    productId: product(own.plain),
    itemTitle: "As it was",
    itemSubtitle: null,
    selectedOptions: [],
    productSummary: null,
    shippingDestinationSnapshot: {
      ...address,
      company: null,
      line2: null,
      phone: null,
      email: null,
      verification: null,
    },
    priceAmount: "10.00",
    priceCurrencyCode: "USD",
    quantityRequested: 1,
    ...origin,
  };
  await tell(bench, `marketplace.offer-${one}`, [
    ["marketplace.offer.submitted", first],
    ...told.map(([kind, more]) => [`marketplace.offer.${kind}`, { ...whose, ...more }] as const),
  ]);
  return one;
}
const paused = ["paused", { at: then }] as const;
/** Offers of today count toward what a buyer may make in a day. These are of another day then. */
export async function caughtUp(bench: Bench) {
  await bench.sync();
  await everywhere(
    bench,
    "UPDATE marketplace_offer_pages SET created_at = '2026-12-01T00:00:00Z' WHERE created_at > now() - interval '30 hours'",
  );
}

/** Owners from whom Auth withholds the changing of offers until their email is verified. */
export const unverified: ReadonlySet<CallerName> = new Set([
  "recovery",
  "member by Google",
  "member with a linked login",
  "member Auth's copy does not have",
]);

export async function offerCallers(bench: Bench) {
  const { compare, fixture, at } = bench;
  await begin(bench);
  const none = offer(offers.unknown);
  for (const [name, caller] of Object.entries(fixture.callers) as [
    CallerName,
    Bench["fixture"]["callers"][CallerName],
  ][]) {
    const may = (needs: Needs) => refusal(caller, needs);
    const changing = unverified.has(name) ? null : may("offers.manage");
    const making = name === "checkout guest" ? 403 : may(name.includes("agent") ? "offers.manage" : "a caller");
    const declining = may("offers.manage") ?? may("listings.view");
    for (const [method, path, refusal, status, body] of [
      ["POST", submitted, making, 400, {}],
      ["PATCH", priceOf(none), changing, 400, {}],
      ["POST", bulk, changing, 400, { action: "stop" }],
      ...steps.map((one) => ["POST", step(none, one), changing, 404, undefined] as const),
      ["POST", decline(none), declining, 400, {}],
    ] as const)
      await compare.same(
        `${method} ${path} by ${name}`,
        refusal ?? status,
        at(path, name, { method, ...(body === undefined ? {} : { body }) }),
      );
  }
}

const bodies = ["", "{}", "{", "null", "[]", "7", '"text"'] as const;
/** Names nothing can be stored under, and what is told of them. */
const unnamed = ["off_ 1", "off_🐉", "off_\0", `off_${"a".repeat(1_021)}`].map(
  (id) => [id, "That offer ID isn't valid. Check it and try again."] as const,
);
/** The host hands on an address with a zero in it. */
const inPath = (id: string) => ({ relayed: id.includes("\0") });

/** What cannot be offered stores nothing, and what is wrong first is told first. */
export async function submitRefusals(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const lacking = (name: string) => ({ shippingDestinationSnapshot: { ...address, [name]: " " } });
  const of = (...selectedOptions: readonly unknown[]): Row => ({ catalogItemId: card(own.chosen), selectedOptions });
  const raw = option("form", "raw");
  const nm = option("condition", "nm");
  await storing(bench, "offers that are refused", 0, async () => {
    for (const [name, more, status = 400] of [
      ["no name", { attemptId: undefined }],
      ["a short name", { attemptId: "a".repeat(21) }],
      ["a long name", { attemptId: "a".repeat(129) }],
      ["a name in a list", { attemptId: [null] }],
      ["a hash that is none", { requestHash: "x" }, 409],
      ["a hash of nothing", { requestHash: null }, 409],
      ["a hash of another", { requestHash: "0".repeat(64) }, 409],
      ["an id of nothing", { offerId: "one" }],
      ["an id of another kind", { offerId: listing(1) }],
      ["an id that is a number", { offerId: 7 }],
      ["a known id", { offerId: offer(offers.whole) }],
      ["a known id of another buyer", { offerId: offer(offers.ofOwner) }],
      ...["", " ", "US", "USDX", "U1D", 7, null].map(
        (priceCurrencyCode) =>
          [`the currency ${priceCurrencyCode}`, { priceCurrencyCode, catalogItemId: "none" }] as const,
      ),
      ["no card", { catalogItemId: undefined }],
      ["an unknown card", { catalogItemId: card(970) }],
      ["a card with space around it", { catalogItemId: ` ${card(own.plain)}` }],
      ["a card that is not active", { catalogItemId: card(own.draft), productId: "x" }],
      ["options of a card without any", { selectedOptions: [raw] }],
      ["an option without a dimension", of(raw, option(" ", "nm"))],
      ["an option without an option", of(raw, option("condition", null))],
      ["no options", of()],
      ["options that are no list", { ...of(), selectedOptions: "form" }],
      ["options that are none", of(null, 7, "text", { optionId: "raw" }, [])],
      ["an option too few", of(raw)],
      ["an unknown option", of(raw, option("condition", "mint"))],
      ["an unknown dimension", of(raw, nm, option("sun", "nm"))],
      ["a dimension twice", of(raw, raw, nm)],
      ["a dimension that does not apply", of(option("form", "slab"), option("Grade", "10"), nm)],
      ["an option that does not apply", of(raw, nm, option("note", "signed"))],
      ["another product", { productId: product(own.chosen) }],
      ["a product its buyer sells", { catalogItemId: card(6), productId: product(6) }],
      ...["name", "line1", "city", "state", "postalCode", "country"].map(
        (name) => [`an address without ${name}`, lacking(name)] as const,
      ),
      ["no address", { shippingDestinationSnapshot: undefined }],
      ["an address that is a text", { shippingDestinationSnapshot: "1 Main St" }],
      ...["x".repeat(1_025), "\u{1f409}".repeat(513)].flatMap((line) => [
        [`a title of ${line.length}`, { itemTitle: line, ...lacking("city") }] as const,
        ...["name", "company", "line1", "line2", "city", "state", "postalCode", "country", "phone", "email"].map(
          (field) =>
            [
              `${field} of ${line.length}`,
              { shippingDestinationSnapshot: { ...address, [field]: line }, priceAmount: "0" },
            ] as const,
        ),
      ]),
      ["no title, and nothing else that is right", { itemTitle: " ", priceAmount: "0", ...lacking("city") }],
      ["an address before a price", { priceAmount: "0", ...lacking("city") }],
      ["a price before a quantity", { priceAmount: "0", quantityRequested: 0 }],
      ...[
        "",
        " ",
        "0",
        "0.00",
        "-1",
        "+1",
        "1.234",
        "1e2",
        "ten",
        "1,000",
        ".5",
        "5.",
        "0x10",
        "9".repeat(20),
        null,
        {},
        true,
      ].map((priceAmount) => [`the price ${JSON.stringify(priceAmount)}`, { priceAmount }] as const),
      ...[0, -1, 1.5, "", "two", null, {}, [], [1, 2], false, "Infinity", 2_147_483_648].map(
        (quantityRequested) => [`the quantity ${JSON.stringify(quantityRequested)}`, { quantityRequested }] as const,
      ),
    ] as const satisfies readonly (readonly [string, Row, number?])[])
      await compare.same(`an offer with ${name}`, status, submit(bench, more));
    const noCard = "That item ID isn't valid. Check it and try again.";
    for (const body of bodies)
      await refused(bench, `an offer that is ${body}`, whyNot(body, noCard), post(bench, submitted, body));
    for (const [name, more] of [
      ["a zero in its title", { itemTitle: "a\0" }],
      ["a zero in its address", { shippingDestinationSnapshot: { ...address, line2: "\0" } }],
    ] as const)
      await unread(bench, `an offer with ${name}`, submit(bench, more), 500);
    for (const one of ["🐉", "", undefined, " ", "a b", "a\0", "a".repeat(1_025)])
      for (const [field, called] of [
        ["productId", "product"],
        ["catalogItemId", "item"],
      ] as const) {
        // What is wrong with its price comes later.
        const ask = submit(bench, { [field]: one, attemptId: "short", priceAmount: "0" });
        const words = `That ${called} ID isn't valid. Check it and try again.`;
        await refused(bench, `the ${called} ${JSON.stringify(one)?.slice(0, 9)}`, words, ask);
      }
    for (const [id, words] of unnamed)
      await refused(bench, `the offer ${id.slice(0, 9)}`, words, submit(bench, { offerId: id, productId: "" }));
    // A card nobody can read is no fault of the caller's.
    const untold = submit(bench, { catalogItemId: card(own.untold), productId: product(own.untold) });
    await compare.same("a card without a schema anybody writes", 500, untold);
  });
  await align(bench);
}

/** One change on one host, and the same one again on both. */
async function once(
  bench: Bench,
  name: string,
  status: number,
  count: number,
  ask: Ask,
  right: Row = {},
  door: Door = "front",
) {
  const { compare } = bench;
  const first = await storing(bench, name, count, () => compare.same(name, status, ask, { door }));
  says(bench, name, first, right);
  await storing(bench, `${name}, again`, 0, async () => {
    for (const door of ["front", "back"] as const) {
      const again = await compare.same(`${name}, again, ${door}`, status, ask, { door });
      compare.note(`${name}, again, ${door}`, again.native.text === first.native.text ? null : "is told otherwise");
    }
  });
  return first;
}

/** Offers of every form, made at one host and sent again to the other. */
export async function submissions(bench: Bench) {
  await begin(bench);
  const { compare, at } = bench;
  const everything = {
    name: ` ${ownWords} `,
    company: " ",
    line1: 1,
    line2: odd,
    city: "Austin",
    state: "tx",
    postalCode: 78701,
    country: " us ",
    phone: " 555 ",
    email: null,
    more: 1,
  };
  const { chosen, plain } = own;
  const raw = [option("note", " none "), option(" form", "raw"), { ...option("condition", "lp"), more: 1 }, null];
  const slab = [option("note", "signed"), option("Grade", 10), option("form", "slab")];
  for (const [here, there] of doors) {
    for (const [name, more] of [
      ["a plain one", { catalogItemId: card(plain) }],
      [
        "one with everything",
        { itemSubtitle: ` ${words} `, productSummary: 7, shippingDestinationSnapshot: everything },
      ],
      ["one with little", { itemSubtitle: " ", productSummary: null, itemTitle: 7 }],
      [
        "one of a raw card",
        {
          catalogItemId: card(chosen),
          productId: `${card(chosen)}::form:raw|condition:lp|Grade:-|note:none`,
          selectedOptions: raw,
        },
      ],
      [
        "one of a graded card",
        {
          catalogItemId: card(chosen),
          productId: `${card(chosen)}::form:slab|condition:-|Grade:10|note:signed`,
          selectedOptions: slab,
        },
      ],
      ["one for much", { priceAmount: " 9999999999.99 ", quantityRequested: " 2147483647 " }],
      ["one for a cent", { priceAmount: "0.01", quantityRequested: [2] }],
      ["one in euros", { priceAmount: 12.5, priceCurrencyCode: " eur " }],
      ["one of true", { quantityRequested: true }],
      [
        "one with long lines",
        {
          itemTitle: ` ${"\u{1f409}".repeat(512)} `,
          itemSubtitle: "x".repeat(1_100),
          shippingDestinationSnapshot: { ...address, line2: ` ${"x".repeat(1_024)} `, email: "x".repeat(1_024) },
        },
      ],
    ] as const satisfies readonly (readonly [string, Row])[])
      await once(bench, `${name}, ${here}`, 201, 2, submit(bench, more), { version: 1, status: "submitted" }, here);
    const known = made;

    // Whoever names none is given one.
    const nameless = submit(bench, { offerId: null });
    const ids = idsOf(await once(bench, `one without an id, ${here}`, 201, 2, nameless, {}, here));
    const other = { ...(nameless.body as Row), priceAmount: "11" };
    const again = post(bench, submitted, other);
    await refused(bench, `its name for another, ${there}`, "attempt_conflict", again, { status: 409, door: there });
    // The name is another's for another account.
    const theirs = post(bench, submitted, { ...other, offerId: fresh() }, "recovery");
    await once(bench, `its name for another account, ${there}`, 201, 2, theirs, {}, there);

    const read = after(bench, submittedOne(known), { [context]: await last(bench) }, buyer);
    await compare.same(`an offer before its page, ${here}`, 503, read);
    await caughtUp(bench);
    await compare.same(`an offer at last, ${here}`, 200, read);
    await compare.same(`the offers at last, ${here}`, 200, at(submitted, buyer));
    const one = (side: Side) => at(submittedOne(0).replace(offer(0), ids[side]), buyer);
    await compare.same(`the one without an id, ${here}`, 200, one);
  }
}

/** Prices of offers nobody manages, and of those a policy binds. */
export async function prices(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const { heldFromTheStart, asAllowed, ofPaused, outdated, ofOwner, boundUnseen, accepted, withdrawn } = offers;
  const bound = offer(heldFromTheStart);
  const [open, resting] = [await offered(bench), await offered(bench, [paused])];
  await storing(bench, "prices that are refused", 0, async () => {
    for (const [name, one, more, status = 400, caller] of [
      ["no name", open, { attemptId: undefined }],
      ["another hash", open, { requestHash: "0".repeat(64) }, 409],
      ["no such offer", offer(offers.unknown), {}],
      ["another buyer's offer", offer(ofOwner), {}],
      ["an offer by another", open, {}, 400, "owner"],
      ["an accepted offer", offer(accepted), {}],
      ["a withdrawn offer", offer(withdrawn), {}],
      ["an offer of no kind", "one", {}],
      ["a listing", listing(1), {}],
      ...["", "0", "-1", "1.234", "ten", null, {}].map(
        (priceAmount) => [`an offer at ${JSON.stringify(priceAmount)}`, open, { priceAmount }] as const,
      ),
      ...["", "US", "USDX", null].map(
        (priceCurrencyCode) => [`an offer in ${priceCurrencyCode}`, open, { priceCurrencyCode }] as const,
      ),
      ["an offer of a paused policy", offer(ofPaused), {}],
      ["an offer its policy does not name", offer(boundUnseen), {}],
      ["an offer of a policy nobody allowed", offer(ofOwner), {}, 400, "owner"],
      ["more than its policy allows", bound, { priceAmount: "20.01" }],
      ["another currency than its policy's", bound, { priceCurrencyCode: "EUR" }],
      ["nothing, within a policy", bound, { priceAmount: "0" }],
      ["a policy's offer by another", bound, {}, 400, "owner"],
    ] as const satisfies readonly (readonly [string, string, Row, number?, CallerName?])[])
      await compare.same(`the price of ${name}`, status, reprice(bench, one, more, caller));
    for (const body of bodies)
      await refused(bench, `a price that is ${body}`, whyNot(body, "invalid_attempt"), reprice(bench, open, body));
    for (const [id, words] of unnamed)
      await refused(
        bench,
        `the price of ${id.slice(0, 9)}`,
        words,
        reprice(bench, encodeURIComponent(id), {}),
        inPath(id),
      );
  });
  await align(bench);
  for (const [n, [here, there]] of doors.entries()) {
    const to = (name: string, one: string, count: number, more: Row, right: Row = {}, door: Door = here) =>
      once(bench, `${name}, ${here}`, 200, count, reprice(bench, one, more), right, door);
    const amount = (cents: number) => `1${n}.${cents}`;
    await to("a price", open, 2, { priceAmount: ` ${amount(10)} ` }, { status: "submitted" });
    await to("the same price", open, 1, { priceAmount: amount(10) }, { status: "submitted" }, there);
    await to("the price in euros", open, 2, { priceAmount: amount(10), priceCurrencyCode: "eur" }, {}, there);
    await to("the price in dollars", open, 2, { priceAmount: amount(10) });
    await to("the price of one that is paused", resting, 2, { priceAmount: amount(20) }, { status: "paused" });
    await to("a price within a policy", bound, 3, { priceAmount: ` ${amount(30)} ` }, { status: "submitted" });
    await to("the same within a policy", bound, 1, { priceAmount: amount(30) }, {}, there);
    await to("the most a policy allows", offer(asAllowed), n === 0 ? 3 : 1, { priceAmount: "20" }, {}, there);
    await to("a price within one that is seen anew", offer(outdated), 3, { priceAmount: amount(40) });

    const ask = reprice(bench, open, { priceAmount: amount(50) });
    await compare.same(`a price sent once, ${here}`, 200, ask, { door: here });
    const other = { ...ask, body: { ...(ask.body as Row), priceAmount: amount(60) } };
    await refused(bench, `its name for another price, ${there}`, "attempt_conflict", other, {
      status: 409,
      door: there,
    });
    await caughtUp(bench);
    await compare.same(`the offers with their prices, ${here}`, 200, bench.at(submitted, buyer));
  }
}

/** Offers that are paused, resumed and withdrawn, one by one and many at once. */
export async function lifecycles(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const { unknown, ofOwner, accepted, withdrawn, whole, asAllowed } = offers;
  const some = offer(unknown);
  const many = (action: string, offerIds: readonly unknown[]) => post(bench, bulk, { action, offerIds });
  await storing(bench, "steps that are refused", 0, async () => {
    for (const [name, one, action, status, caller] of [
      ["an unknown offer", some, "pause", 404],
      ["another's offer", offer(ofOwner), "withdraw", 404],
      ["an accepted offer", offer(accepted), "withdraw", 409],
      ["a withdrawn offer", offer(withdrawn), "resume", 409],
      ["an offer without an id", "one", "pause", 400],
      ["an offer of another kind", listing(1), "pause", 400],
      ["what is withdrawn", offer(withdrawn), "withdraw", 200],
      ["another's by a seller", offer(whole), "pause", 404, "owner"],
    ] as const satisfies readonly (readonly [string, string, string, number, CallerName?])[])
      for (const door of ["front", "back"] as const)
        await compare.same(`${action} of ${name}, ${door}`, status, turn(bench, one, action, caller), { door });
    for (const [n, body] of [
      undefined,
      "",
      "{",
      "null",
      "[]",
      {},
      { action: "pause" },
      { offerIds: [some] },
      { action: "Pause", offerIds: [some] },
      { action: ["pause"], offerIds: [some] },
      { action: "pause", offerIds: [] },
      { action: "pause", offerIds: some },
      { action: "pause", offerIds: Array.from({ length: 251 }, () => some) },
      { action: "pause", offerIds: [some, "one"] },
      { action: "pause", offerIds: [some, null] },
      { action: "pause", offerIds: [listing(1), "one"] },
      { action: "pause", offerIds: [[some]] },
    ].entries())
      await compare.same(`many that are none, ${n}`, 400, post(bench, bulk, body));
    for (const [id, words] of unnamed) {
      const pause = turn(bench, encodeURIComponent(id), "pause");
      await refused(bench, `a pause of ${id.slice(0, 9)}`, words, pause, inPath(id));
      await refused(bench, `many with ${id.slice(0, 9)}`, words, many("pause", [some, id]));
    }
    const crowd = Array.from({ length: 250 }, () => some);
    await compare.same("as many as there may be", 200, many("pause", crowd));
  });
  for (const [here, there] of doors) {
    const one = await offered(bench);
    for (const [n, [name, count, right]] of (
      [
        ["pause", 1, { outcome: "changed", status: "paused", version: 2 }],
        ["pause", 0, { outcome: "unchanged", status: "paused", version: 2 }],
        ["resume", 1, { outcome: "changed", status: "submitted" }],
        ["resume", 0, { outcome: "unchanged" }],
        ["pause", 1, {}],
        ["withdraw", 1, { outcome: "changed", status: "withdrawn", version: 5 }],
        ["withdraw", 0, { outcome: "unchanged", status: "withdrawn" }],
      ] as const
    ).entries()) {
      const door = n % 2 ? there : here;
      const what = `${n}. ${name}, ${door}`;
      const ask = turn(bench, one, name);
      says(bench, what, await storing(bench, what, count, () => compare.same(what, 200, ask, { door })), right);
    }
    for (const name of ["pause", "resume"])
      await compare.same(`${name} of what was withdrawn, ${here}`, 409, turn(bench, one, name), { door: here });

    const [first, second, third] = [await offered(bench), await offered(bench, [paused]), await offered(bench)];
    const ids = [first, some, second, one, first, offer(ofOwner), third] as const;
    for (const [action, count] of [
      ["pause", 2],
      ["resume", 3],
      ["withdraw", 3],
      ["withdraw", 0],
    ] as const) {
      const what = `${action} of many, ${count}, ${here}`;
      await storing(bench, what, count, () => compare.same(what, 200, many(action, ids), { door: here }));
    }
    // One that follows a policy is paused like any other, and then has no price within it.
    const bound = offer(asAllowed);
    await compare.same(`pause of one that follows, ${here}`, 200, turn(bench, bound, "pause"), { door: here });
    await compare.same(`the price of one that follows and is paused, ${here}`, 400, reprice(bench, bound));
    await compare.same(`resume of one that follows, ${here}`, 200, turn(bench, bound, "resume"), { door: there });
    await align(bench);
    await caughtUp(bench);
    await compare.same(`the offers after their steps, ${here}`, 200, bench.at(submitted, buyer));
  }
}

/** Whether the steps are open, by what the platform knows of its workers. */
export async function admissions(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const one = offer(offers.withdrawn);
  const both = async (name: string, status: 200 | 503) => {
    for (const door of ["front", "back"] as const) {
      await compare.same(`a step with ${name}, ${door}`, status, turn(bench, one, "withdraw"), { door });
      const many = post(bench, bulk, { action: "withdraw", offerIds: [one] });
      await compare.same(`many steps with ${name}, ${door}`, status, many, { door });
    }
  };
  const old: Beat = { started: "3 hours", beat: "2 hours", reads: undefined };
  const quiet: Beat = { ...able, beat: "5 minutes" };
  const beside = (reads: unknown): readonly Beat[] => [able, { ...able, reads }];
  for (const [name, status, quiesced, beats, kind] of [
    ["workers that were never stopped", 503, null, [able]],
    ["no worker", 503, "1 hour", []],
    ["workers of another kind", 503, "1 hour", [able], "another"],
    ["a worker that reads it all", 200, "1 hour", [able]],
    ["one that says nothing of what it reads", 503, "1 hour", beside(undefined)],
    ["one whose events are no list", 503, "1 hour", beside("all")],
    ["one that reads offers alone", 503, "1 hour", beside(reading.slice(0, 1))],
    ["one that reads no offers", 200, "1 hour", beside(["another", 7])],
    ["none that reads offers", 503, "1 hour", [{ ...able, reads: [] }]],
    ["one that has not been heard of", 503, "1 hour", [quiet]],
    ["one that has not been heard of beside one that has", 200, "1 hour", [able, quiet]],
    ["one from before the stop", 200, "1 hour", [able, old]],
    ["one from before the stop that still works", 503, "1 hour", [able, { ...old, lease: "1 minute" }]],
    ["one from before the stop whose work is over", 200, "1 hour", [able, { ...old, lease: "-1 minute" }]],
    ["one from before the stop that was heard of since", 503, "1 hour", [able, { ...old, beat: "1 minute" }]],
  ] as const satisfies readonly (readonly [string, 200 | 503, string | null, readonly Beat[], string?])[]) {
    await workers(bench, quiesced, beats, kind);
    await both(name, status);
  }
  await workers(bench, "1 hour", [able]);
  // What all of these say of themselves is far more than one request may hold.
  const all = [...reading, ...Array.from({ length: 400 }, (_, n) => `another-context.another-thing.changed-${n}`)];
  for (const [when, started, beat] of [
    ["before the stop", "3 days", "2 days"],
    ["since the stop", "50 minutes", "40 minutes"],
  ] as const) {
    for (const side of sides)
      await bench.databases.on(side, "control").query(
        `INSERT INTO platform_worker_heartbeats (worker_id, worker_kind, metadata, started_at, heartbeat_at)
          SELECT $1 || n, 'platform-worker', $2::jsonb, now() - $3::interval, now() - $4::interval
          FROM generate_series(1, 500) n`,
        [`many ${when} `, JSON.stringify({ consumedEventTypes: all }), started, beat],
      );
    await both(`hundreds of workers from ${when}`, 200);
  }
  await workers(bench, "1 hour", [able]);
  // What is asked for is judged first, and whether it may be done after that.
  await bench.restart({ CHASE_SETS_OFFER_LIFECYCLE_OPEN: "false" });
  for (const [name, ask, status] of [
    ["a step", turn(bench, one, "withdraw"), 503],
    ["many steps", post(bench, bulk, { action: "withdraw", offerIds: [one] }), 503],
    ["a step of nothing", turn(bench, "one", "withdraw"), 400],
    ["many steps of nothing", post(bench, bulk, {}), 400],
    ["a price", reprice(bench, offer(offers.unknown)), 400],
  ] as const)
    await compare.alone(`${name} while the switch is off`, "native", ask, "front", status);
  await bench.restart();
  await both("the switch on again", 200);
}

/** Matches a seller says no to. */
export async function declines(bench: Bench) {
  await begin(bench);
  const { compare, at } = bench;
  const { whole, dollar, more, dear, graded, stocked, declined, ofOwner, ofRecovery, unknown } = offers;
  await storing(bench, "matches that cannot be declined", 0, async () => {
    for (const [name, one, body, status = 400, caller] of [
      ["no name", offer(whole), {}],
      ["another hash", offer(whole), { attemptId: attempt(), requestHash: "0".repeat(64) }, 409],
      ["an unknown offer", offer(unknown), undefined],
      ["the seller's own", offer(ofOwner), undefined],
      ["one that was declined before", offer(declined), undefined],
      ["one of stock that is not listed", offer(stocked), undefined, 409],
      ["one without an id", "one", undefined],
      ["one that no other seller has", offer(whole), undefined, 400, "stranger"],
    ] as const satisfies readonly (readonly [string, string, Row | undefined, number?, CallerName?])[])
      await compare.same(`a no to ${name}`, status, refuse(bench, one, body, caller));
    for (const body of bodies)
      await refused(bench, `a no that is ${body}`, whyNot(body, "invalid_attempt"), refuse(bench, offer(whole), body));
    for (const [id, words] of unnamed)
      await refused(bench, `a no to ${id.slice(0, 9)}`, words, refuse(bench, encodeURIComponent(id)), inPath(id));
  });
  await align(bench);
  for (const [n, [name, one]] of (
    [
      ["one that asks for less", whole],
      ["one that asks for more", dear],
      ["one in dollars", dollar],
      ["another in dollars", more],
      ["one of a graded card", graded],
      ["one of another buyer", ofRecovery],
    ] as const
  ).entries()) {
    const [here, there] = doors[n % 2]!;
    await once(bench, `a no to ${name}`, 201, 2, refuse(bench, offer(one)), { status: "declined" }, here);
    // The page does not have it yet, and its events do.
    const twice = "Offer match has already been declined.";
    await refused(bench, `a second no to ${name}`, twice, refuse(bench, offer(one)), { door: there });
    await align(bench);
  }
  await caughtUp(bench);
  for (const n of [whole, dear, ofRecovery])
    await compare.same(`a no to ${n} after its page has it`, 400, refuse(bench, offer(n)));
  await compare.same("the matches that are left", 200, at(matches, "owner"));
  await compare.same("a match that was declined", 404, at(match(whole), "owner"));
}

/** A buyer who is away from offers, and one who made as many as a day takes. */
export async function unable(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const set = (path: string, body: Row = {}) =>
    post(bench, `${availability}/${path}`, { idempotencyKey: attempt(), ...body });
  const before = submit(bench);
  const { offerId } = before.body as Row;
  await compare.same("an offer before leaving", 201, before);
  await compare.same("listings alone are away", 200, set("disable"));
  await compare.same("an offer while the listings are away", 201, submit(bench));
  await compare.same("offers are away", 200, set("disable", { scope: "offers" }));
  for (const door of ["front", "back"] as const) {
    await refused(bench, `an offer while away, ${door}`, "offer_not_open", submit(bench), { status: 409, door });
    await compare.same(`the offer from before, ${door}`, 201, before, { door });
    const price = reprice(bench, String(offerId), { priceAmount: door === "front" ? "21" : "22" });
    await compare.same(`a price while away, ${door}`, 200, price, { door });
  }
  await compare.same("back", 200, set("enable"));
  await compare.same("an offer after coming back", 201, submit(bench));
  await caughtUp(bench);

  const dated = (when: string, count: number) =>
    everywhere(
      bench,
      `UPDATE marketplace_offer_pages SET created_at = ${when} WHERE offer_id IN
        (SELECT offer_id FROM marketplace_offer_pages WHERE buyer_account_id = $1 ORDER BY offer_id LIMIT ${count})`,
      [accounts.recovery],
    );
  const theirs = () => submit(bench, {}, "recovery");
  await dated("now() - interval '23 hours'", 24);
  const lastOne = theirs();
  await compare.same("the last offer of a day", 201, lastOne);
  await dated("now() - interval '23 hours'", 25);
  for (const door of ["front", "back"] as const) {
    const code = "offer_daily_submission_cap_reached";
    await refused(bench, `one too many for a day, ${door}`, code, theirs(), { door });
    await compare.same(`the last of the day again, ${door}`, 201, lastOne, { door });
  }
  await dated("now() - interval '25 hours'", 25);
  await compare.same("an offer of the next day", 201, theirs());
  await dated("'2026-12-01T00:00:00Z'", 25);
  await align(bench);
  await caughtUp(bench);
}

/** What an attempt and its offer say, changed so that no command wrote it. */
export async function offersDamaged(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const first = submit(bench);
  const one = String((first.body as Row).offerId);
  for (const [name, ask, status] of [
    ["an offer", first, 201],
    ["a price", reprice(bench, one), 200],
  ] as const) {
    await compare.same(`${name} before the damage`, status, ask);
    for (const [what, set, reason = "history_incomplete"] of [
      ["an attempt that says more", "payload = payload || '{\"more\": 1}'"],
      ["an attempt whose result says more", put("result,more", "1")],
      ["an attempt of another version", put("result,version", "7")],
      ["an attempt without a result", "payload = payload - 'result'"],
      ["an attempt of a status nobody knows", put("result,status", '"open"')],
      ["an attempt that is not done", put("recovery,ownerStatus", '"prepared"')],
      [
        "an attempt of another request",
        put("recovery,canonicalRequestHash", `"${"0".repeat(64)}"`),
        "attempt_conflict",
      ],
      ["an attempt of another account", `for_account_id = '${accounts.owner}'`],
      ["another event", "event_type = 'marketplace.mutation-attempt.begun'"],
    ] as const)
      await broken(bench, "marketplace.mutation-attempt.completed", set, async () => {
        for (const door of ["front", "back"] as const)
          await refused(bench, `${name} with ${what}, ${door}`, reason, ask, { status: 409, door });
      });
    await compare.same(`${name} with nothing wrong`, status, ask);
  }

  // The offer itself.
  for (const [name, set] of [
    ["an event nobody writes", "event_type = 'marketplace.offer.parked'"],
    ["a price that is a number", put("priceAmount", "7")],
    ["a price by nobody", put("buyerAccountId", '""')],
  ] as const)
    await broken(bench, "marketplace.offer.price-updated", set, async () => {
      for (const door of ["front", "back"] as const) {
        const what = `an offer with ${name}, ${door}`;
        await compare.same(`the price of ${what}`, 409, reprice(bench, one), { door });
        await compare.same(`a step of ${what}`, 409, turn(bench, one, "pause"), { door });
        await compare.same(`another in the place of ${what}`, 409, submit(bench, { offerId: one }), { door });
      }
      const other = await offered(bench);
      const many = post(bench, bulk, { action: "pause", offerIds: [one, other] });
      const { native } = await compare.same(`many steps with ${name}`, 200, many);
      const [bad, good] = native.json<{ items: readonly Row[] }>().items;
      const isRight = bad?.code === "history_incomplete" && good?.outcome === "changed";
      compare.note(`many steps with ${name}`, isRight ? null : `are told ${native.text}`);
    });
  await compare.same("the price of one with nothing wrong", 200, reprice(bench, one, { priceAmount: "31" }));
  await align(bench);
  await caughtUp(bench);
}

/**
 * An offer that is stored after its buyer changed something else. The TypeScript API takes a place for it
 * before it finds that out, so the offer has a later place there; the rows here are put there after it.
 */
async function besideListings(bench: Bench, hold: Parameters<typeof held.blocking>[1]) {
  const { compare, databases } = bench;
  const name = "an offer beside a change of the listings";
  const answers = await held.blocking(
    bench,
    hold,
    async (release) => {
      const asked = compare.ask(submit(bench));
      await held.waiting(bench, context);
      await release();
      return asked;
    },
    context,
  );
  for (const side of sides) compare.note(name, answers[side].status === 201 ? null : `is ${answers[side].text}`);
  compare.note(name, compare.twins.difference(readable(answers.typescript.text), readable(answers.native.text)));
  const places = async (side: Side) => {
    const sql = "SELECT global_position::text AS place FROM event_store_events ORDER BY global_position DESC LIMIT 2";
    return (await databases.on(side, context).query<{ place: string }>(sql)).rows.map(({ place }) => place);
  };
  const [there, here] = [await places("typescript"), await places("native")];
  // From the last one down, so that no place is ever taken twice.
  for (const [n, place] of there.entries())
    await databases
      .on("native", context)
      .query("UPDATE event_store_events SET global_position = $2 WHERE global_position = $1", [here[n], place]);
}

/** Somebody else changes what a change is decided from, between its read and its write. */
export async function offersHeldUp(bench: Bench) {
  await begin(bench);
  const { compare, databases } = bench;
  type Hold = (client: PgPoolClient, side: Side) => Promise<unknown>;
  type Events = readonly (readonly [string, Row])[];
  const append =
    (streamId: string, version: number, events: Events): Hold =>
    (client, side) => {
      const store = createPostgresEventStore({ pool: databases.on(side, context) });
      return store.appendToStreamsInTransaction(client, [
        {
          streamId,
          expectedVersion: version,
          context: contextOf(accounts[buyer]),
          events: events.map(([eventType, payload]) => ({ eventType, payload })),
        } as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1][number],
      ]);
    };
  const row =
    (streamId: string): Hold =>
    (client) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
  const behind = async (name: string, hold: Hold, ask: Ask, status: number, reason?: string) => {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer =
          reason === undefined ? compare.same(name, status, ask) : refused(bench, name, reason, ask, { status });
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await align(bench);
  };
  const versionOf = async (streamId: string) => {
    const sql = "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id = $1";
    const { rows } = await databases.on("native", context).query<{ version: number }>(sql, [streamId]);
    return rows[0]!.version;
  };

  const kind = "marketplace.seller-listing-availability";
  const away = `${kind}-${accounts[buyer]}`;
  for (const path of ["disable", "enable"]) {
    const set = post(bench, `${availability}/${path}`, { idempotencyKey: attempt() });
    await compare.same(`a stream to hold, ${path}`, 200, set);
  }
  const present = await versionOf(away);
  const leaves = {
    accountId: accounts[buyer],
    reasonCategory: "travel",
    availableAgainOn: null,
    availableAgainAt: null,
    disabledAt: then,
  };
  const back = { accountId: accounts[buyer], enabledAt: then };
  const listings = append(away, present, [[`${kind}.disabled`, leaves]]);
  await besideListings(bench, listings);
  await align(bench);
  const both = append(away, present + 1, [[`${kind}.offers-disabled`, leaves]]);
  await behind("an offer beside its buyer's leaving", both, submit(bench), 409, "offer_not_open");
  const enabled = [
    [`${kind}.enabled`, back],
    [`${kind}.offers-enabled`, back],
  ] as const;
  await tell(bench, away, enabled, present + 2);

  const stream = (one: string) => `marketplace.offer-${one}`;
  const change = (one: string, name: string, version = 1) =>
    append(stream(one), version, [
      [`marketplace.offer.${name}`, { offerId: one, buyerAccountId: accounts[buyer], at: then }],
    ]);
  const overtaken = "Expected stream version does not match current version.";
  const conflict = "offer_conflict";
  const first = await offered(bench);
  await behind("a price beside a pause", change(first, "paused"), reprice(bench, first), 409, overtaken);
  const second = await offered(bench);
  await behind("a withdrawal beside a pause", change(second, "paused"), turn(bench, second, "withdraw"), 409, conflict);
  const third = await offered(bench);
  await behind("a pause beside a pause", change(third, "paused"), turn(bench, third, "pause"), 409, conflict);
  const fourth = await offered(bench);
  const final = "offer_transition_rejected";
  await behind("a pause beside a withdrawal", change(fourth, "withdrawn"), turn(bench, fourth, "pause"), 409, final);
  const bound = offer(offers.asAllowed);
  const pause = change(bound, "paused", await versionOf(stream(bound)));
  await behind("a managed price beside a pause", pause, reprice(bench, bound), 409, "managed_offer_conflict");
  await compare.same("one that follows goes on", 200, turn(bench, bound, "resume"));

  const policy = `marketplace.offer-policy-${buyerPolicy(policies.active)}`;
  for (const [name, waited, ask, status] of [
    ["a managed price that waits for its policy", policy, reprice(bench, bound, { priceAmount: "13" }), 200],
    ["a price that waits", stream(second), reprice(bench, second), 200],
    ["a step that waits", stream(second), turn(bench, second, "resume"), 200],
    ["an offer that waits for its buyer", away, submit(bench), 201],
  ] as const)
    await behind(name, row(waited), ask, status);
  await caughtUp(bench);
}

/** The host dies while a change is stored, or when all of it is, and a caller leaves before the answer. */
export async function offersBroken(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const again = (name: string, status: number, ask: Ask, count: number) =>
    storing(bench, name, count, async () => {
      for (const door of ["front", "back"] as const) await compare.same(`${name}, ${door}`, status, ask, { door });
      await align(bench);
    });
  const [open, bound] = [await offered(bench), offer(offers.asAllowed)];
  let cents = 10;
  const amount = () => ({ priceAmount: `14.${(cents += 1)}` });
  for (const [name, kind, make, status, count] of [
    ["an offer", "submitted", async () => submit(bench), 201, 2],
    ["a price", "price-updated", async () => reprice(bench, open, amount()), 200, 2],
    ["a managed price", "managed-evaluated", async () => reprice(bench, bound, amount()), 200, 3],
    ["a pause", "paused", async () => turn(bench, await offered(bench), "pause"), 200, 1],
  ] as const)
    for (const [n, death] of strikes.deaths(`marketplace.offer.${kind}`).entries()) {
      const ask = await make();
      await strikes.dies(bench, death, ask, 500, status);
      // Without a name, what is stored already is told as unchanged on the side that lost its answer.
      if (kind === "paused" && n === 1) await compare.same("a pause that was stored", status, ask);
      else await again(`${name} after a death at ${death[0]}`, status, ask, n === 0 ? count : 0);
    }
  const [[, inserted]] = strikes.deaths("marketplace.offer.submitted");
  const left = submit(bench);
  await strikes.leaves(bench, inserted, left, 2, 201);
  await again("an offer of a caller who left", 201, left, 0);
  await caughtUp(bench);
}

/** How soon to come back differs by how long the sides took. */
const soon = ({ text }: Answer) => readable(text.replace(/(?<="retryAfterSeconds":)\d+/u, "0"));

/** What has a limit, and callers to find it with. The others take turns at one address. */
type Limited = Readonly<{
  send: (caller: CallerName) => Ask;
  most: Readonly<{ account: number; address: number }>;
  alone: CallerName;
  another: CallerName;
  others: readonly [CallerName, ...CallerName[]];
  mayNot: CallerName;
  /** How many of the account's own one side may have counted before. */
  before?: number;
}>;
/** An account, and an address, sends so many and no more to each host. */
export async function limited(
  { compare }: Bench,
  { send, most, alone, another, others, mayNot, before = 60 }: Limited,
) {
  const from = (address: string, caller: CallerName) => {
    const ask = send(caller);
    return { ...ask, headers: { ...ask.headers, "x-forwarded-for": `${address}, 10.0.0.1` } };
  };
  const full = async (name: string, asks: (n: number) => AskOf, allowed: number) => {
    const passed: Record<Side, number> = { typescript: 0, native: 0 };
    for (let sent = 0; sent <= allowed; sent += 20)
      for (const answers of await Promise.all(Array.from({ length: 20 }, (_, n) => compare.ask(asks(sent + n)))))
        for (const side of sides) passed[side] += answers[side].status === 429 ? 0 : 1;
    const isRight = sides.every((side) => passed[side] <= allowed && passed[side] > allowed - before);
    compare.note(name, isRight ? null : `is ${passed.typescript} and ${passed.native}`);
  };
  /** The sides began to count at different times: a native host counts anew when it starts. */
  const tooMany = async (name: string, ask: Ask, window: number) => {
    const answers = await compare.ask(ask);
    compare.note(name, compare.twins.difference(soon(answers.typescript), soon(answers.native)));
    for (const side of sides) {
      const { status, headers, text } = answers[side];
      const wait = Number(headers["retry-after"]);
      const isRight = status === 429 && wait > window - 600 && wait <= window;
      compare.note(name, isRight && text.includes(`"retryAfterSeconds":${wait}`) ? null : `${side} says ${text}`);
    }
  };
  // Each from an address of its own, so that only the account is counted.
  await full("how many an account may send", (n) => from(`198.51.100.${n % 250}`, alone), most.account);
  await tooMany("one too many of an account", from("198.51.100.251", alone), 86_400);
  await compare.same("one of another account", 400, from("198.51.100.251", another));
  await full("how many an address may send", (n) => from("203.0.113.9", others[n % others.length]!), most.address);
  const [other] = others;
  await tooMany("one too many of an address", from("203.0.113.9", other), 3_600);
  await compare.same("one of another address", 400, from("203.0.113.10", other));
  await compare.same("one who may not", 403, from("203.0.113.9", mayNot));
}

export async function offersLimited(bench: Bench) {
  await begin(bench);
  await limited(bench, {
    send: (caller) => post(bench, submitted, {}, caller),
    most,
    alone: "recovery",
    another: "member by Google",
    others: ["owner", "platform admin"],
    mayNot: "checkout guest",
  });
  await bench.compare.same("a price after that", 400, reprice(bench, offer(offers.unknown)));
}

/** Everything stored on both sides, and nothing private in what the native host tells others. */
export async function offersStored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  await caughtUp(bench);
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    // Offers whose id each side made for itself have a place of their own by when they were made.
    ["marketplace_offer_pages", "updated_at, offer_id"],
    ["marketplace_offer_seller_declines", "offer_id, seller_account_id"],
    ["marketplace_managed_offer_audit", "offer_id, policy_id"],
    ["marketplace_buyer_offer_policy_memberships", "offer_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // The seeds have a listing with one of its events gone.
  await strikes.gaps(bench, 1);
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/offers/submitted/{id}/price"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of fixture.secrets)
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function offerRaces(bench: Bench) {
  await begin(bench);
  const crowd = (name: string, allowed: readonly number[], ask: (n: number) => Ask, events: (done: number) => number) =>
    strikes.crowd(bench, name, allowed, strikes.times(ask), events);
  const bound = offer(offers.asAllowed);
  for (let round = 0; round < 3; round += 1) {
    const same = submit(bench);
    const answers = await crowd(
      "one offer many times",
      [201, 400, 409],
      () => same,
      (done) => (done > 0 ? 2 : 0),
    );
    // Every one the native host answers is told of the one offer.
    const own = new Set(answers.filter((_, n) => n % 2 === 0).map(({ status, text }) => `${status} ${text}`));
    const first = answers.find(({ status }) => status === 201)?.text;
    bench.compare.note("one offer", own.size === 1 && own.has(`201 ${first}`) ? null : [...own].join(" | "));
    const one = fresh();
    await crowd(
      "many in one place",
      [201, 400, 409],
      () => submit(bench, { offerId: one }),
      (done) => done * 2,
    );
    const price = reprice(bench, one, { priceAmount: `${20 + round}` });
    const told = await crowd(
      "one price many times",
      [200, 409],
      () => price,
      () => 2,
    );
    // The native host finds the change that is stored, and says so to all of them.
    const behind = told.filter(({ status }, n) => n % 2 === 0 && status !== 200);
    bench.compare.note("one price", behind.length === 0 ? null : behind.map(({ text }) => text).join(" | "));
    const priced = (n: number) => ({ priceAmount: `${3 + n}.${round}1` });
    await crowd(
      "many prices",
      [200, 409],
      (n) => reprice(bench, one, priced(n)),
      (done) => done * 2,
    );
    await crowd(
      "many managed prices",
      [200, 409],
      (n) => reprice(bench, bound, priced(n)),
      (done) => done * 3,
    );
    await crowd(
      "one pause many times",
      [200, 409],
      () => turn(bench, one, "pause"),
      () => 1,
    );
    await crowd(
      "one withdrawal many times",
      [200, 409],
      () => turn(bench, one, "withdraw"),
      () => 1,
    );
    await caughtUp(bench);
  }
  await strikes.gaps(bench, 1);
}
