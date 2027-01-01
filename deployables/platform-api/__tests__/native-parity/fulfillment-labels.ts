import { atOnce as allAtOnce, type Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import type { Asked, Script } from "./carrier";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { numbered } from "./fulfillment-fixtures";
import {
  addressWords,
  created,
  did,
  digest,
  key,
  known,
  ofStream,
  seedStreams,
  type Data,
  type Stored,
} from "./fulfillment-histories";
import { sent } from "./fulfillment-reads";
import * as held from "./identity-attempts";
import { ago, day } from "./times";
import { crowded, deaths, writesIn } from "./writes";

const context = "fulfillment";
const { align, stored: eventsOnNative, leaves, crowd, gaps } = writesIn(context);
const attached = "fulfillment.shipment.label-attached";
const givenUp = "fulfillment.shipment.label-voided";
const operations = "fulfillment_postage_label_operations";

/** How many shipments were made and how many keys were used here. */
let made = 7_000;
let used = 7_000;
const nextKey = () => (used += 1);

/** An address whose name ends with its shipment's number, by which the carrier calls the parcel. */
const place = (name: string, more: Data = {}) => ({
  name,
  company: null,
  line1: "1 Main St",
  line2: " Apt 2 ",
  city: "Springfield",
  state: "IL",
  postalCode: "62701",
  country: "US",
  phone: "5551234567",
  email: null,
  ...more,
});
const packages = {
  parcel: { mailpieceClass: "parcel", weightOunces: 4.5, lengthInches: 6, widthInches: 4, heightInches: 1.25 },
  letter: { mailpieceClass: "letter", weightOunces: 1, lengthInches: 6, widthInches: 4, heightInches: 0.1 },
  flat: { mailpieceClass: "flat", weightOunces: 2, lengthInches: 10, widthInches: 7, heightInches: 0.25 },
} as const;
const plan = (of: keyof typeof packages, policy?: Data) => ({
  packageCount: 1,
  packages: [packages[of]],
  ...(policy ? { postagePolicySnapshot: { policyVersion: "postage-policy.v1", ...policy } } : {}),
});

const started = did("packing-started", { startedAt: ago(8 * day) });
const prepared = did("package-prepared", { packageCount: 1, preparedAt: ago(7 * day) });
const packed = [started, prepared];
export const labelOf = (n: number) => ({
  postageProviderName: "easypost",
  postageProviderMode: "test",
  postageProviderShipmentId: `eps_old_${n}`,
  postageProviderLabelId: `pl_old_${n}`,
  trackingIdentifier: `9400${n}`,
  attachedAt: ago(6 * day),
});
export const labelled = (n: number) => [...packed, did("label-attached", labelOf(n))];

type Kept = Readonly<{
  events?: readonly Stored[] | ((n: number) => readonly Stored[]);
  /** What its page has besides, and whether it has one. */
  page?: Data | null;
  origin?: unknown;
  destination?: unknown;
  plan?: unknown;
  /** What is known of its tenant. */
  tenant?: Data | null;
}>;

export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};

/** A shipment of the owner that waits for a label, unless it is told otherwise. Its number. */
export async function ready({ databases }: Bench, kept: Kept = {}) {
  made += 1;
  const n = made;
  const { events = packed, page = {}, tenant = {} } = kept;
  const origin = kept.origin === undefined ? place(`${addressWords} from`) : kept.origin;
  const destination = kept.destination === undefined ? place(`${addressWords} ${n}`) : kept.destination;
  const own = {
    orderId: id("ord", n),
    shippingOriginSnapshot: origin,
    shippingDestinationSnapshot: destination,
    shippingPlanSnapshot: kept.plan === undefined ? plan("parcel") : kept.plan,
  };
  const history = [created(id("shp", n), own), ...(typeof events === "function" ? events(n) : events)];
  for (const side of sides) {
    const db = databases.on(side, context);
    await seedStreams(db, [{ stream: ofStream(n), events: history }]);
    if (page)
      await insert(
        db,
        "fulfillment_shipment_pages",
        numbered(n, {
          buyer_account_id: accounts.recovery,
          seller_account_id: accounts.owner,
          shipping_origin_snapshot: JSON.stringify(origin),
          shipping_destination_snapshot: JSON.stringify(destination),
          // A page always has a plan, if only an empty one.
          shipping_plan_snapshot: JSON.stringify(own.shippingPlanSnapshot ?? {}),
          ...page,
        }),
      );
    if (tenant) await insert(db, "fulfillment_shipment_tenant_resolutions", known(n, tenant));
  }
  return n;
}

/** What the page of a shipment with a label has of it. */
export const soldPage = (n: number, more: Data = {}) => ({
  postage_provider_name: "easypost",
  postage_provider_mode: "test",
  postage_provider_shipment_id: `eps_old_${n}`,
  postage_provider_label_id: `pl_old_${n}`,
  tracking_identifier: `9400${n}`,
  ...more,
});
/** A shipment that has a label. */
export const sold = (bench: Bench, kept: Kept = {}, page: Data = {}) =>
  ready(bench, { events: labelled, page: soldPage(made + 1, page), ...kept });

const buy = ({ at }: Bench, n: number, body: unknown = {}, by = nextKey(), caller: CallerName = "owner") =>
  at(`${sent(n)}/label/purchase`, caller, { method: "POST", body, headers: { "idempotency-key": key(by) } });
const giveBack = ({ at }: Bench, n: number, by = nextKey(), caller: CallerName = "owner") =>
  at(`${sent(n)}/label/void`, caller, { method: "POST", headers: { "idempotency-key": key(by) } });

export const says = ({ carriers }: Bench, script?: Script) => {
  for (const side of sides) carriers![side].says(script);
};
/** What each side's carrier was asked since the last look. */
export const looked = ({ carriers }: Bench): Readonly<Record<Side, readonly Asked[]>> => ({
  typescript: carriers!.typescript.asked(),
  native: carriers!.native.asked(),
});
/** Both carriers were asked the same, and these acts. Where only some are given, the TypeScript API may ask more. */
function askedFor(bench: Bench, name: string, acts: readonly string[], more: readonly string[] = []) {
  const { typescript, native } = looked(bench);
  const list = (asked: readonly Asked[]) => JSON.stringify(asked.map(({ act }) => act));
  bench.compare.note(name, list(native) === JSON.stringify(acts) ? null : `native asked for ${list(native)}`);
  const other = [...acts, ...more];
  bench.compare.note(
    name,
    list(typescript) === JSON.stringify(other) ? null : `TypeScript asked for ${list(typescript)}`,
  );
  for (const [index, one] of native.entries())
    bench.compare.note(
      name,
      JSON.stringify(typescript[index]) === JSON.stringify(one)
        ? null
        : `asked ${JSON.stringify(typescript[index])} and ${JSON.stringify(one)}`,
    );
}

const all = ["rate", "buy"];
const doors = ["back", "front"] as const;

/** The same request again, at either host. Nobody asks the carrier again. */
async function again(bench: Bench, name: string, status: number, request: Ask) {
  for (const door of doors) await bench.compare.same(`${name}, again at the ${door}`, status, request, { door });
  askedFor(bench, `${name}, again`, []);
}

const policy = { parcelRequired: false, signatureRequired: false, insuranceRequired: false };
const other = {
  Name: "Another",
  Company: " Shop ",
  Street1: "9 Side St",
  Street2: "",
  City: "Salem",
  State: "OR",
  PostalCode: "97301",
  Phone: 5,
};
const addressed = (side: "sender" | "recipient", of: Data = other) =>
  Object.fromEntries(Object.entries(of).map(([field, value]) => [side + field, value]));
/** The address the shipment has already, as a form sends it back. */
const own = (n: number) =>
  addressed("recipient", {
    Name: `${addressWords} ${n}`,
    Street1: "1 Main St",
    Street2: "Apt 2",
    City: "Springfield",
    State: "IL",
    PostalCode: "62701",
    Country: "US",
    Phone: "5551234567",
  });
const overrideReason = " It moved ";

/** Labels by what the shipment, its plan and the request say. */
export async function bought(bench: Bench) {
  const { compare } = bench;
  for (const [name, kept, body, status, asks] of [
    ["a parcel", {}, {}, 200, all],
    ["a letter", { plan: plan("letter") }, {}, 200, all],
    ["a flat", { plan: plan("flat") }, {}, 200, all],
    ["the parcel among others", { plan: { packages: [packages.letter, packages.parcel] } }, {}, 200, all],
    ["another service", {}, { serviceLevel: "Priority" }, 200, all],
    ["a service with spaces", {}, { serviceLevel: " usps_priority " }, 200, all],
    ["a service nobody has", {}, { serviceLevel: "Overnight" }, 400, ["rate"]],
    ["a service that is a number", {}, { serviceLevel: 5 }, 400, ["rate"]],
    ["no plan", { plan: null }, {}, 400, []],
    ["a plan without packages", { plan: { packages: [] } }, {}, 400, []],
    ["a policy that asks for nothing", { plan: plan("parcel", policy) }, {}, 200, all],
    ["a signature", { plan: plan("parcel", { ...policy, signatureRequired: true }) }, {}, 200, all],
    [
      "insurance",
      { plan: plan("parcel", { ...policy, insuranceRequired: true, insuredValueAmount: "120.50" }) },
      {},
      200,
      all,
    ],
    ["insurance without an amount", { plan: plan("parcel", { ...policy, insuranceRequired: true }) }, {}, 400, []],
    ["a letter that must be a parcel", { plan: plan("letter", { ...policy, parcelRequired: true }) }, {}, 400, []],
    [
      "letter mail for what must be a parcel",
      { plan: plan("parcel", { ...policy, parcelRequired: true }) },
      { serviceLevel: "usps_first" },
      400,
      [],
    ],
    ["its own address again", {}, "own", 200, all],
    ["another sender", {}, { ...addressed("sender"), overrideReason }, 200, all],
    ["another recipient", {}, { ...addressed("recipient"), overrideReason }, 200, all],
    ["both others", {}, { ...addressed("sender"), ...addressed("recipient"), overrideReason }, 200, all],
    ["another sender without a reason", {}, addressed("sender"), 400, []],
    ["another sender with a reason of spaces", {}, { ...addressed("sender"), overrideReason: " " }, 400, []],
    ["a sender without a city", {}, { ...addressed("sender"), senderCity: " ", overrideReason }, 400, []],
    ["a sender with a name alone", {}, { senderName: "Another", overrideReason }, 400, []],
    ["a shipment without an origin", { origin: {} }, {}, 400, []],
    ["a shipment without a destination", { destination: { name: addressWords } }, {}, 400, []],
    ["a shipment without a page", { page: null }, {}, 400, []],
    ["a shipment whose tenant is not known", { tenant: null }, {}, 400, []],
    ["a shipment whose tenant is in doubt", { tenant: { status: "quarantined" } }, {}, 400, []],
  ] as const satisfies readonly (readonly [string, Kept, unknown, number, readonly string[]])[]) {
    const n = await ready(bench, kept);
    const request = buy(bench, n, body === "own" ? own(n) : body);
    await compare.same(name, status, request);
    askedFor(bench, name, asks);
    await again(bench, name, status, request);
  }
}

const size = (packageLengthInches: unknown, more: Data = {}) => ({
  packageLengthInches,
  packageWidthInches: 5,
  packageHeightInches: "2",
  packageWeightOunces: 6.5,
  ...more,
});

export async function bodies(bench: Bench) {
  const { compare } = bench;
  for (const [name, body, status] of [
    ["null", "null", 400],
    ["no JSON", "{", 500],
    ["nothing", "", 500],
    ["a list", [], 200],
    ["a text", '"label"', 200],
    ["no service", { serviceLevel: "" }, 200],
    ["a service that is no text", { serviceLevel: { toString: 1 } }, 400],
    ["a reason that is none", { overrideReason: 5 }, 200],
    ["a size", size(8), 200],
    ["sizes in text", size(" 8 "), 200],
    ["a size that is no number", size("wide"), 400],
    ["a size of nothing", size(0), 400],
    ["a size below nothing", size(-1), 400],
    ["a size that is null", size(null), 400],
    ["one size of four", { packageWeightOunces: 3 }, 400],
    ["a size that throws", size({ toString: 1 }), 400],
    ["a country that is a list", { ...addressed("sender"), senderCountry: ["US"], overrideReason }, 200],
    ["a phone that is a number", { ...addressed("sender"), senderPhone: 1, overrideReason }, 200],
  ] as const satisfies readonly (readonly [string, unknown, number])[]) {
    const request = buy(bench, await ready(bench), body);
    await compare.same(`a body with ${name}`, status, request);
    const { typescript, native } = looked(bench);
    compare.note(
      `a body with ${name}`,
      JSON.stringify(typescript) === JSON.stringify(native) ? null : "asked otherwise",
    );
    // A name the store cannot keep takes a position on one side alone.
    await align(bench);
  }
  // JavaScript reads these and the native host does not, so the TypeScript API answers.
  for (const [name, body] of [
    ["half of a character", '{"note":"\\ud800"}'],
    ["a number past all others", '{"note":1e999}'],
  ] as const) {
    await compare.same(`a body with ${name}`, 200, buy(bench, await ready(bench), body), { relayed: true });
    askedFor(bench, `a body with ${name}`, all);
  }
}

const refused = (status: number) => ({ status, body: { error: { message: "2 Market St is no address" } } });

/** The carrier refuses, says nothing that can be read, or sells something else. */
export async function unsold(bench: Bench) {
  const { compare } = bench;
  const insured = { plan: plan("parcel", { ...policy, insuranceRequired: true, insuredValueAmount: "40.00" }) };
  for (const [name, script, asks, kept] of [
    ["rates that are refused", { rate: refused(422) }, ["rate"]],
    ["rates that fail", { rate: { status: 503, body: "" } }, ["rate"]],
    ["rates that never come", { rate: { hangsUp: true } }, ["rate"]],
    ["rates nobody can read", { rate: { body: "[" } }, ["rate"]],
    ["no rates", { rate: { more: { rates: [] } } }, ["rate"]],
    ["a purchase that is refused", { buy: refused(402) }, all],
    ["a purchase that fails", { buy: { status: 500, body: "" } }, all],
    ["a purchase whose answer is lost", { buy: { hangsUp: true } }, all],
    ["a purchase nobody can read", { buy: { body: "[" } }, all],
    ["a label without a number", { buy: { more: { tracking_code: null } } }, all],
    ["a label without a document", { buy: { more: { postage_label: { id: "pl_1" } } } }, all],
    ["a label without its insurance", { buy: { more: { insurance: null } } }, all, insured],
    ["a label with less insurance", { buy: { more: { insurance: "39.99" } } }, all, insured],
  ] as const satisfies readonly (readonly [string, Script, readonly string[], Kept?])[]) {
    const n = await ready(bench, kept);
    const request = buy(bench, n);
    says(bench, script);
    await compare.same(name, 400, request);
    // The TypeScript API asks for the money back at once, and the native host leaves that to the job that would.
    askedFor(bench, name, asks, kept ? ["look", "refund"] : []);
    says(bench);
    await again(bench, name, 400, request);
    // A new key buys a label unless the first may have.
    const isOver = asks.length === 1 || kept !== undefined;
    await compare.same(`${name}, with a new key`, isOver ? 200 : 400, buy(bench, n));
    askedFor(bench, `${name}, with a new key`, isOver ? all : []);
  }
}

export async function voided(bench: Bench) {
  const { compare } = bench;
  const both = ["refund", "look"];
  const unavailable = { error: { code: "SHIPMENT.UNAVAILABLE", message: "2 Market St" } };
  for (const [name, script, status, asks = ["refund"]] of [
    ["a label", {}, 200],
    ["a label that is refunded at once", { refund: { more: { refund_status: "refunded" } } }, 200],
    ["a label that is not taken back", { refund: { more: { refund_status: "rejected" } } }, 200],
    ["a label nothing is said of", { refund: { more: { refund_status: null } } }, 200],
    ["a label something odd is said of", { refund: { more: { refund_status: "on_hold" } } }, 400],
    ["a label nobody can take back", { refund: { more: { refund_status: "not_applicable" } } }, 200],
    ["a label of another shipment", { refund: { more: { id: "eps_other" } } }, 400],
    ["a void that is refused", { refund: refused(422) }, 200, both],
    [
      "a void that is refused because one stands",
      { refund: refused(422), look: { more: { refund_status: "submitted" } } },
      200,
      both,
    ],
    ["a void that fails", { refund: { status: 503, body: unavailable } }, 400, both],
    ["a void that is refused about nothing known", { refund: refused(422), look: { body: {} } }, 400, both],
    ["a void that is refused before a look that fails", { refund: refused(422), look: refused(500) }, 400, both],
    ["a void whose answer is lost", { refund: { hangsUp: true } }, 400],
    ["a void nobody can read", { refund: { body: "[" } }, 400],
  ] as readonly (readonly [string, Script, number, (readonly string[])?])[]) {
    const n = await sold(bench);
    const request = giveBack(bench, n);
    says(bench, script);
    await compare.same(name, status, request);
    askedFor(bench, name, asks);
    says(bench);
    await again(bench, name, status, request);
    await compare.same(`${name}, with a new key`, 400, giveBack(bench, n));
    askedFor(bench, `${name}, with a new key`, []);
  }
  for (const [name, page] of [
    ["no label on its page", { postage_provider_label_id: null }],
    ["an empty name on its page", { postage_provider_shipment_id: "" }],
    ["no number on its page", { tracking_identifier: null }],
    ["another label on its page", { postage_provider_label_id: "pl_other" }],
    ["a label of another account", { postage_provider_mode: "production" }],
    ["a label of another carrier", { postage_provider_name: "sandbox" }],
  ] as const) {
    await compare.same(`a void with ${name}`, 400, giveBack(bench, await sold(bench, {}, page)));
    askedFor(bench, `a void with ${name}`, []);
  }
  await compare.same(
    "a void of nobody's label",
    200,
    giveBack(bench, await sold(bench, {}, { postage_provider_name: null })),
  );
  await compare.same("a void of a shipment without a label", 400, giveBack(bench, await ready(bench)));
  await compare.same(
    "a void of a label of an unknown tenant",
    400,
    giveBack(bench, await sold(bench, { tenant: null })),
  );
  // Nobody looks at the body.
  const odd = { ...giveBack(bench, await sold(bench)), body: "{" };
  await compare.same("a void with a body", 200, odd);
  looked(bench);

  // The next label after a void is another one, by the time of the void.
  const events = (n: number) => [
    ...labelled(n),
    did("label-voided", { refundStatus: "submitted", voidedAt: "2026-12-05T06:07:08.910Z" }),
  ];
  const n = await ready(bench, { events, page: soldPage(made + 1, { label_voided_at: "2026-12-05T06:07:08.910Z" }) });
  const next = buy(bench, n);
  await compare.same("the next label after a void", 200, next);
  askedFor(bench, "the next label after a void", all);
  await again(bench, "the next label after a void", 200, next);
}

/** Every state a shipment can be in, by how it came to it. */
const states: Readonly<Record<string, (n: number) => readonly Stored[]>> = {
  new: () => [],
  "being packed": () => [started],
  packed: () => packed,
  "with a label": labelled,
  "whose label is given back": (n) => [
    ...labelled(n),
    did("label-voided", { refundStatus: "submitted", voidedAt: ago(day) }),
  ],
  "whose label is not taken back": (n) => [
    ...labelled(n),
    did("label-voided", { refundStatus: "rejected", voidedAt: ago(day) }),
  ],
  "whose purchase failed": () => [
    ...packed,
    did("label-purchase-failed", { errorCode: "x", errorMessage: "x", failedAt: ago(day) }),
  ],
  "on its way": (n) => [...labelled(n), did("dispatched", { dispatchedAt: ago(day) })],
  "that arrived": (n) => [...labelled(n), did("dispatched"), did("delivered", { deliveredAt: ago(day) })],
  "that came back": (n) => [...labelled(n), did("dispatched"), did("returned", { returnedAt: ago(day) })],
  "with a problem": () => [...packed, did("exception-raised", { exceptionType: "other", raisedAt: ago(day) })],
  "that is cancelled": () => [...packed, did("cancelled", { cancelledAt: ago(day) })],
  "that is called off": (n) => [
    ...packed,
    did("cancellation-conflict-recorded", {
      shipmentId: id("shp", n),
      orderId: id("ord", n),
      origin: "order-cancelled",
      reason: "asked-for",
      shipmentStatus: "awaiting-label",
    }),
  ],
};

export async function everyState(bench: Bench) {
  const { compare } = bench;
  const takes = new Set(["packed", "whose label is given back", "whose purchase failed", "that is called off"]);
  const gives = new Set(["with a label"]);
  for (const [state, events] of Object.entries(states)) {
    const n = await sold(bench, { events });
    await compare.same(`a label for a shipment ${state}`, takes.has(state) ? 200 : 400, buy(bench, n));
    askedFor(bench, `a label for a shipment ${state}`, takes.has(state) ? all : []);
    const other = await sold(bench, { events });
    // A label that is given back already is another void's.
    const { typescript } = await compare.ask(giveBack(bench, other, used + 1));
    await compare.same(`a void for a shipment ${state}`, typescript.status, giveBack(bench, other));
    const isGiven = typescript.status === 200;
    compare.note(`a void for a shipment ${state}`, gives.has(state) && !isGiven ? "was refused" : null);
    askedFor(
      bench,
      `a void for a shipment ${state}`,
      isGiven || state === "whose label is given back" ? ["refund"] : [],
    );
    // A policy that does not allow the label is recorded only where one is waited for.
    const strict = plan("letter", { ...policy, parcelRequired: true });
    await compare.same(
      `no letter for a shipment ${state}`,
      400,
      buy(bench, await sold(bench, { events, plan: strict })),
    );
  }
}

/** Keys that were used for something else, labels that somebody is buying, and requests without a key. */
export async function keys(bench: Bench) {
  const { compare, at } = bench;
  const n = await ready(bench);
  const [by, second] = [nextKey(), nextKey()];
  says(bench, { buy: { hangsUp: true } });
  await compare.same("a first purchase", 400, buy(bench, n, {}, by));
  says(bench);
  looked(bench);
  for (const [name, request] of [
    ["another service", buy(bench, n, { serviceLevel: "Priority" }, by)],
    ["another address", buy(bench, n, { ...addressed("recipient"), overrideReason }, by)],
    ["a void", giveBack(bench, n, by)],
    ["another shipment", buy(bench, await ready(bench), {}, by)],
    ["a second purchase", buy(bench, n, {}, second)],
    ["the second again", buy(bench, n, {}, second)],
    ["the second for another service", buy(bench, n, { serviceLevel: "Priority" }, second)],
    [
      "a step",
      at(`${sent(n)}/exception`, "owner", { method: "POST", body: {}, headers: { "idempotency-key": key(by) } }),
    ],
  ] as const)
    await compare.same(`${name} with a key that was used`, name === "a step" ? 200 : 400, request);
  askedFor(bench, "keys that were used", []);

  // The step that lets a shipment take a label was made with the same key.
  const confirmed = did("packing-line-confirmed", { lineId: id("spl", 1), confirmedAt: ago(7 * day) });
  const stepped = await ready(bench, { events: [started, confirmed] });
  const step = nextKey();
  const headers = { "idempotency-key": key(step) };
  await compare.same(
    "a shipment that is packed",
    200,
    at(`${sent(stepped)}/pack`, "owner", { method: "POST", body: {}, headers }),
  );
  await compare.same("a purchase with the key of the step", 400, buy(bench, stepped, {}, step));
  askedFor(bench, "a purchase with the key of the step", []);

  for (const what of ["purchase", "void"])
    for (const bad of [null, "", "1", `${key(1)}, ${key(1)}`])
      for (const caller of ["owner", "nobody"] as const) {
        const given: Record<string, string> = bad === null ? {} : { "idempotency-key": bad };
        const request = at(`${sent(n)}/label/${what}`, caller, { method: "POST", body: "{", headers: given });
        await compare.same(`a ${what} with the key ${JSON.stringify(bad)} by ${caller}`, 400, request);
      }

  // The time of an override is its attempt's, and does not make it another request.
  const moved = await ready(bench);
  const request = buy(bench, moved, { ...addressed("sender"), overrideReason });
  await compare.same("another sender", 200, request);
  await new Promise((resolve) => setTimeout(resolve, 5));
  looked(bench);
  await again(bench, "another sender", 200, request);
}

/** Purchases and voids that an earlier request, or the job behind it, left in each state. */
export async function unfinished(bench: Bench) {
  const { compare } = bench;
  const reasons = [
    "invocation-outcome-unknown",
    "postage-account-changed",
    "shipment-refuses-postage-operation",
    "label-voided",
    "label-uninsured",
    "refused-before-buying",
    "provider-not-purchased",
    "provider-refund-rejected",
    "payment-disputed",
    null,
  ];
  for (const what of ["purchase", "void"] as const) {
    const n = what === "purchase" ? await ready(bench) : await sold(bench);
    const request = what === "purchase" ? buy(bench, n) : giveBack(bench, n);
    await compare.same(`a ${what} that is finished`, 200, request);
    looked(bench);
    const which = "WHERE key_digest = $1";
    const own = digest(used, accounts.owner);
    for (const status of ["reserved", "invoking", "ambiguous", "failed-safe"])
      for (const reason of reasons)
        for (const invoked of [false, true]) {
          await everywhere(
            bench,
            `UPDATE ${operations} SET status = $2, closed_reason = $3, provider_invoked = $4 ${which}`,
            [own, status, reason, invoked],
          );
          await compare.same(`a ${what} that is ${status}, ${reason}, ${invoked}`, 400, request);
        }
    askedFor(bench, `a ${what} that was asked for`, []);
    // Recorded with the shipment, and its own end was not.
    await everywhere(bench, `UPDATE ${operations} SET status = 'provider-succeeded', closed_reason = NULL ${which}`, [
      own,
    ]);
    await again(bench, `a ${what} whose end is not stored`, 200, request);
    await everywhere(bench, `UPDATE ${operations} SET status = 'effect-applied', tracking_identifier = NULL ${which}`, [
      own,
    ]);
    await again(bench, `a ${what} without a number`, what === "purchase" ? 400 : 200, request);
    await everywhere(
      bench,
      `UPDATE ${operations} SET status = 'provider-succeeded', provider_result_json = NULL ${which}`,
      [own],
    );
    await again(bench, `a ${what} without its answer`, 400, request);
  }

  // The label was bought, and the shipment could not be told.
  for (const [what, event] of [
    ["purchase", attached],
    ["void", givenUp],
  ] as const) {
    const breaks = async () => {
      const drops = await Promise.all(
        sides.map((side) => trap(bench.databases.on(side, context), true, held.inserted(event))),
      );
      return () => Promise.all(drops.map((drop) => drop()));
    };
    const asks = async () => {
      const n = what === "purchase" ? await ready(bench) : await sold(bench);
      return [n, what === "purchase" ? buy(bench, n) : giveBack(bench, n)] as const;
    };
    const [[, one], [gone, other]] = [await asks(), await asks()];
    const mend = await breaks();
    await Promise.all([one, other].map((request) => compare.same(`a ${what} nobody can record`, 400, request)));
    await mend();
    await align(bench);
    looked(bench);
    await again(bench, `a ${what} that is recorded later`, 200, one);
    // Meanwhile the shipment went another way.
    const end =
      what === "purchase" ? did("cancelled", { cancelledAt: ago(day) }) : did("dispatched", { dispatchedAt: ago(day) });
    for (const side of sides) await after(bench, side, gone, end);
    await again(bench, `a ${what} the shipment no longer takes`, 400, other);
  }
}

const holds = "fulfillment_payment_dispute_holds";
/** The buyer's bank disputes the payment of a shipment's order. */
export async function dispute(
  { databases }: Bench,
  n: number,
  state: "inquiry" | "open" | "won" | "lost",
  on: readonly Side[] = sides,
) {
  for (const side of on)
    await insert(databases.on(side, context), holds, {
      provider_dispute_id: `parity-label-${n}`,
      payment_id: id("pay", n),
      order_ids: `{${id("ord", n)}}`,
      state,
      amount: "12.00",
      disputed_at: state === "inquiry" ? null : ago(day),
      reported_at: ago(day),
      ended_at: state === "won" || state === "lost" ? ago(0) : null,
    });
}
export const isWon = (bench: Bench, n: number) =>
  everywhere(bench, `UPDATE ${holds} SET state = 'won', ended_at = now() WHERE provider_dispute_id = $1`, [
    `parity-label-${n}`,
  ]);

/** Orders whose buyer's bank disputed the payment. No label is bought for one, and one it has may be given back. */
export async function disputed(bench: Bench) {
  const { compare } = bench;
  for (const state of ["open", "lost"] as const) {
    const n = await ready(bench);
    await dispute(bench, n, state);
    const request = buy(bench, n);
    for (const door of doors) {
      const { native } = await compare.same(`a label for an order that is ${state}`, 409, request, { door });
      compare.note(state, native.text.includes('"payment_disputed"') ? null : native.text);
    }
    askedFor(bench, `a label for an order that is ${state}`, []);
    // What is wrong with the request itself is told first.
    await compare.same(`another sender for an order that is ${state}`, 400, buy(bench, n, addressed("sender")));
    await isWon(bench, n);
    await compare.same(`a label for an order that was ${state} and won`, 200, request);
    askedFor(bench, `a label for an order that was ${state} and won`, all);
  }
  const asked = await ready(bench);
  await dispute(bench, asked, "inquiry");
  const early = buy(bench, asked);
  await compare.same("a label for an order the bank asks about", 200, early);
  askedFor(bench, "a label for an order the bank asks about", all);
  await everywhere(bench, `UPDATE ${holds} SET state = 'open', disputed_at = now() WHERE provider_dispute_id = $1`, [
    `parity-label-${asked}`,
  ]);
  await again(bench, "a label that was bought before the dispute", 200, early);
  const kept = await sold(bench);
  await dispute(bench, kept, "open");
  await compare.same("a label that is given back during a dispute", 200, giveBack(bench, kept));
  looked(bench);
}

/** Something else that happens to a shipment. */
async function after({ databases }: Bench, side: Side, n: number, event: Stored) {
  const db = databases.on(side, context);
  const { rows } = await db.query<{ version: string }>(
    "SELECT current_version::text AS version FROM event_store_streams WHERE stream_id = $1",
    [ofStream(n)],
  );
  await seedStreams(db, [{ stream: ofStream(n), events: [event], after: Number(rows[0]!.version) }]);
}

const others: ReadonlySet<string> = new Set<CallerName>([
  "stranger",
  "recovery",
  "platform admin",
  "platform admin's agent of the catalog only",
]);

export async function callers(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const what of ["purchase", "void"]) {
      const n = what === "purchase" ? await ready(bench) : await sold(bench);
      const by = nextKey();
      const request =
        what === "purchase" ? buy(bench, n, {}, by, name as CallerName) : giveBack(bench, n, by, name as CallerName);
      const status = refusal(caller, "fulfillment.manage") ?? (others.has(name) ? 400 : 200);
      await compare.same(`a ${what} by ${name}`, status, request);
      askedFor(bench, `a ${what} by ${name}`, status !== 200 ? [] : what === "purchase" ? all : ["refund"]);
    }
  for (const side of sides)
    compare.note(`the ${side} carrier`, bench.carriers![side].strangers.length ? "was asked without its key" : null);
}

/** Without an account of its own, or with one it cannot read, the host leaves labels to the TypeScript API. */
export async function withoutAccount(bench: Bench) {
  const { compare } = bench;
  for (const settings of [
    { EASYPOST_API_KEY: "" },
    { EASYPOST_MODE: "live" },
    { EASYPOST_API_BASE_URL: "http://carrier.example.test" },
  ] as readonly Readonly<Record<string, string>>[]) {
    await bench.restart(settings);
    const name = `a host with ${JSON.stringify(settings)}`;
    await compare.same(`${name} buys`, 200, buy(bench, await ready(bench)), { relayed: true });
    await compare.same(`${name} voids`, 200, giveBack(bench, await sold(bench)), { relayed: true });
    askedFor(bench, name, [...all, "refund"]);
  }
  await bench.restart();
}

/** Everything stored is the same on both sides, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  const on = (side: Side) => databases.on(side, context);
  for (const [table, order, row] of [
    ["fulfillment_shipment_pages", "shipment_id", "to_jsonb(row)"],
    ["fulfillment_shipment_tenant_resolutions", "shipment_id", "to_jsonb(row)"],
    [
      `(SELECT * FROM ${operations} WHERE operation_kind <> 'orphan-label-void')`,
      "operation_key",
      // Where no answer came, each runtime has its own name for that.
      `to_jsonb(row) - '{claim_token,claim_expires_at}'::text[] || jsonb_build_object('is_claimed', claim_token IS NOT NULL)
        #- CASE WHEN provider_result_json #>> '{failure,error}' IS NOT NULL
            AND provider_result_json #>> '{failure,httpStatus}' IS NULL
          THEN '{provider_result_json,failure,error}'::text[] ELSE '{}'::text[] END`,
    ],
    ["event_store_streams", "stream_id", "to_jsonb(row)"],
    ["event_store_events", "stream_id, stream_version", "to_jsonb(row) - 'global_position'"],
  ] as const) {
    const rows = await compare.rows(table, on, `SELECT (${row})::text AS row FROM ${table} row ORDER BY ${order}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // The void of a label nobody uses: the TypeScript API has asked for it already.
  await compare.rows(
    "labels nobody uses",
    on,
    `SELECT (to_jsonb(row) - '{status,lifecycle_generation,claim_token,claim_expires_at,provider_invoked,provider_result_json,
        completed_at}'::text[])::text AS row
      FROM ${operations} row WHERE operation_kind = 'orphan-label-void' ORDER BY operation_key`,
  );
  const { rows } = await on("native").query<{ status: string; count: string }>(
    `SELECT status, count(*)::text AS count FROM ${operations} WHERE operation_kind = 'orphan-label-void' GROUP BY 1`,
  );
  compare.note(
    "labels nobody uses",
    JSON.stringify(rows) === '[{"status":"reserved","count":"2"}]' ? null : JSON.stringify(rows),
  );
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/sales/shipments/{id}/label/purchase"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const [n, secret] of [...fixture.secrets, accounts.owner, "Market St", "Main St"].entries())
      compare.note(name, text.includes(secret) ? `hold secret ${n}` : null);
  }
}

const moved = (to: string): Caught => ({
  table: operations,
  on: `BEFORE UPDATE ON ${operations}`,
  when: `NEW.status = '${to}'`,
});

const ends = (bench: Bench) =>
  until("the end of the write", async () => {
    const { rows } = await bench.databases.on("native", context).query<{
      busy: boolean;
    }>("SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy");
    return rows[0]?.busy === false;
  });

/** The host dies at each point of a purchase and of a void. Whoever asks again is told, and the carrier is not asked twice. */
export async function cut(bench: Bench) {
  const { compare, databases, carriers } = bench;
  const native = databases.on("native", context);
  const status = async () => {
    const { rows } = await native.query<{ status: string }>(`SELECT status FROM ${operations} WHERE key_digest = $1`, [
      digest(used, accounts.owner),
    ]);
    return rows[0]?.status ?? null;
  };
  for (const what of ["purchase", "void"] as const) {
    const event = what === "purchase" ? attached : givenUp;
    const asks = what === "purchase" ? all : ["refund"];
    const [, committed] = deaths(event);
    for (const [at, write, left, more, told] of [
      ["the reservation", moved("invoking"), null, asks, 200],
      ["the answer", moved("provider-succeeded"), "invoking", [], 400],
      ["the event", held.inserted(event), "provider-succeeded", [], 200],
      ["the commit", committed[1], "effect-applied", [], 200],
    ] as const satisfies readonly (readonly [string, Caught, string | null, readonly string[], number])[]) {
      const name = `a ${what} cut at ${at}`;
      const n = what === "purchase" ? await ready(bench) : await sold(bench);
      const request = what === "purchase" ? buy(bench, n) : giveBack(bench, n);
      const drop = await trap(native, at !== "the commit", write);
      await holding(native, async (caught) => {
        const answer = send(bench.native().port, request).then(
          (answer) => `answered ${answer.status}`,
          () => null,
        );
        await caught();
        await bench.native().stop("SIGKILL");
        compare.note(`the caller of ${name}`, await answer);
      });
      await ends(bench);
      await drop();
      await bench.restart();
      const now = await status();
      compare.note(name, now === left ? null : `is ${now}`);
      const before = carriers!.native.asked().map(({ act }) => act);
      compare.note(
        name,
        JSON.stringify(before) === JSON.stringify(left === null ? [] : asks) ? null : `asked ${before}`,
      );
      for (const door of ["front", ...doors] as const)
        await compare.alone(`${name}, again`, "native", request, door, told);
      const later = carriers!.native.asked().map(({ act }) => act);
      compare.note(`${name}, again`, JSON.stringify(later) === JSON.stringify(more) ? null : `asked ${later}`);
    }

    // It dies while the carrier is selling.
    let sells: () => void = () => {};
    const waits = new Promise<void>((resolve) => (sells = resolve));
    carriers!.native.says({ [what === "purchase" ? "buy" : "refund"]: { first: () => waits } });
    const n = what === "purchase" ? await ready(bench) : await sold(bench);
    const request = what === "purchase" ? buy(bench, n) : giveBack(bench, n);
    const answer = send(bench.native().port, request).catch(() => null);
    let seen = 0;
    await until("the carrier's turn", async () => (seen += carriers!.native.asked().length) === asks.length);
    await bench.native().stop("SIGKILL");
    await answer;
    sells();
    carriers!.native.says();
    await bench.restart();
    compare.note(
      `a ${what} cut while the carrier sells`,
      (await status()) === "invoking" ? null : `is ${await status()}`,
    );
    for (const door of doors)
      await compare.alone(`a ${what} cut while the carrier sells`, "native", request, door, 400);
    compare.note(`a ${what} cut while the carrier sells`, carriers!.native.asked().length ? "asked again" : null);

    // Its caller leaves, and it goes on to the end.
    const other = what === "purchase" ? await ready(bench) : await sold(bench);
    const left = what === "purchase" ? buy(bench, other) : giveBack(bench, other);
    await leaves(bench, moved("provider-succeeded"), left, 1);
    looked(bench);
  }
}

/** A stored purchase that somebody goes on with. */
const claimed: Caught = {
  table: operations,
  on: `BEFORE UPDATE ON ${operations}`,
  when: "NEW.status = 'reserved' AND OLD.claim_token IS NULL AND NEW.claim_token IS NOT NULL",
};

/** An order is held, or cannot be looked at, once its purchase is stored. Then the carrier is not asked. */
export async function overtaken(bench: Bench) {
  const { compare, databases, carriers } = bench;
  for (const [what, begins, ends, status, reason, word, later] of [
    [
      "a dispute that came after the purchase was stored",
      (n: number, side: Side) => dispute(bench, n, "open", [side]),
      (n: number) => isWon(bench, n),
      409,
      "payment-disputed",
      "payment_disputed",
      "payment was disputed first",
    ],
    [
      "a dispute nobody could look for after the purchase was stored",
      (_: number, side: Side) => databases.on(side, context).query(`ALTER TABLE ${holds} RENAME TO parity_away`),
      (_: number, side: Side) => databases.on(side, context).query(`ALTER TABLE parity_away RENAME TO ${holds}`),
      400,
      "failed-before-carrier",
      "before it reached the carrier",
      "before it reached the carrier",
    ],
  ] as const) {
    const n = await ready(bench);
    const request = buy(bench, n);
    const own = digest(used, accounts.owner);
    const next = buy(bench, n);
    for (const side of sides) {
      const name = `${what}, ${side}`;
      const database = databases.on(side, context);
      const asks = () => JSON.stringify(carriers![side].asked().map(({ act }) => act));
      // The TypeScript API looks before it says that it asks the carrier, and the native host after that.
      const drop = await trap(database, false, side === "native" ? moved("invoking") : claimed);
      let answer: Promise<Readonly<{ text: string }>> | undefined;
      try {
        await holding(database, async (caught) => {
          answer = compare.alone(name, side, request, "front", status);
          await caught();
          await begins(n, side);
        });
        const { text } = await answer!;
        compare.note(name, text.includes(word) ? null : text);
      } finally {
        await drop();
        await ends(n, side);
      }
      const { rows } = await database.query(
        `SELECT status, closed_reason, provider_invoked, completed_at IS NOT NULL AS is_over,
           (SELECT current_version::integer FROM event_store_streams WHERE stream_id = $2) AS version
         FROM ${operations} WHERE key_digest = $1`,
        [own, ofStream(n)],
      );
      const left = { status: "failed-safe", closed_reason: reason, provider_invoked: false, is_over: true };
      const kept = JSON.stringify([{ ...left, version: packed.length + 1 }]);
      compare.note(name, JSON.stringify(rows) === kept ? null : JSON.stringify(rows));
      for (const door of doors) {
        const { text } = await compare.alone(`${name}, again`, side, request, door, 400);
        compare.note(`${name}, again`, text.includes(later) ? null : text);
      }
      const asked = asks();
      compare.note(name, asked === "[]" ? null : `asked ${asked}`);
      // The label is free for a new purchase.
      await compare.alone(`${name}, and a new purchase`, side, next, "front", 200);
      const now = asks();
      compare.note(`${name}, and a new purchase`, now === JSON.stringify(all) ? null : `asked ${now}`);
    }
  }
  // Where the commit fails nothing is stored, so the same request can be sent again.
  for (const [name, request, acts] of [
    ["a purchase whose commit fails", buy(bench, await ready(bench)), all],
    ["a void whose commit fails", giveBack(bench, await sold(bench)), ["refund"]],
  ] as const) {
    looked(bench);
    const drop = await trap(databases.on("native", context), true, {
      table: operations,
      kind: "CONSTRAINT",
      on: `AFTER INSERT ON ${operations} DEFERRABLE INITIALLY DEFERRED`,
      when: "NEW.status = 'reserved'",
    });
    const { text } = await compare.alone(name, "native", request, "front", 400);
    await drop();
    compare.note(name, text.includes("on our side") ? null : text);
    await compare.alone(`${name}, again`, "native", request, "front", 200);
    const asked = JSON.stringify(carriers!.native.asked().map(({ act }) => act));
    compare.note(name, asked === JSON.stringify(acts) ? null : `asked ${asked}`);
  }
}

/** The database fails for a moment after the carrier has sold. The answer is stored all the same. */
export async function away(bench: Bench) {
  const { compare, databases, carriers } = bench;
  const native = databases.on("native", context);
  for (const [name, write, script] of [
    ["the answer", moved("provider-succeeded")],
    ["the event", held.inserted(attached)],
    ["a refusal", moved("failed-safe"), { rate: refused(422) }],
    ["an answer nobody knows", moved("ambiguous"), { buy: { hangsUp: true } }],
  ] as const satisfies readonly (readonly [string, Caught, Script?])[]) {
    const request = buy(bench, await ready(bench));
    carriers!.native.says(script);
    const drop = await trap(native, true, write);
    const answer = compare.alone(
      `a label while ${name} cannot be stored`,
      "native",
      request,
      "front",
      script ? 400 : 200,
    );
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await drop();
    const { text } = await answer;
    compare.note(`a label while ${name} cannot be stored`, text.includes("on our side") ? text : null);
    carriers!.native.says();
    const { text: later } = await compare.alone(`${name}, again`, "native", request, "front", script ? 400 : 200);
    // A void's own words say more the second time.
    compare.note(`${name}, again`, !script && later !== text ? `${text} is ${later}` : null);
    const asks = carriers!.native.asked().map(({ act }) => act);
    compare.note(
      name,
      JSON.stringify(asks) === JSON.stringify(name === "a refusal" ? ["rate"] : all) ? null : `asked ${asks}`,
    );
  }
  await align(bench);
}

/** Many requests for one label, half of them at either host. */
export async function atOnce(bench: Bench) {
  const { compare, carriers } = bench;
  const count = (act: string) => carriers!.native.asked().filter((one) => one.act === act).length;
  for (let round = 0; round < 3; round += 1)
    for (const [what, act] of [
      ["purchase", "buy"],
      ["void", "refund"],
    ] as const) {
      const make = async () => (what === "purchase" ? ready(bench) : sold(bench));
      const request = (n: number, by?: number) =>
        what === "purchase" ? buy(bench, n, {}, by) : giveBack(bench, n, by);
      const [once, often] = [await make(), await make()];
      const by = nextKey();
      for (const [name, asks] of [
        [`one key for a ${what}`, Array.from({ length: crowded }, () => request(once, by))],
        [`many keys for a ${what}`, Array.from({ length: crowded }, () => request(often))],
      ] as const) {
        await crowd(bench, name, [200, 400], asks, () => 1);
        const times = count(act);
        compare.note(name, times === 1 ? null : `asked ${times} times`);
      }
    }
  await gaps(bench);
}
