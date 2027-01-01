import { atOnce, type Bench } from "./bench";
import { accounts, insert, refusal, type CallerName } from "./callers";
import type { Asked, Script } from "./carrier";
import { strike, type Caught } from "./collections-failures";
import type { Answers, Ask } from "./compare";
import { sides, type Side } from "./databases";
import { everywhere, noObject, refused } from "./fulfillment-choices";
import { parcel, shop, sold } from "./fulfillment-documents";
import { addressWords, seedStreams, type Data } from "./fulfillment-histories";
import { attemptOf, keyOf, purchaseOf, voidKeyOf } from "./fulfillment-parcels";
import { did, places, recordOf } from "./fulfillment-picked";
import { batchIn, batchOf, confirmed, pays, target, works } from "./fulfillment-postage";
import { basisOf, connected, fixed, market, reads, unaddressed } from "./fulfillment-ship-to";
import { walletOf } from "./settlement-wallets";
import { ago, day, hour, minute } from "./times";
import { crowded } from "./writes";

const context = "fulfillment";
/** Whose orders these are. */
const buyer: CallerName = "recovery";
const seller = accounts.recovery;
const tenant = "tnt_identity";
const view = "fulfillment.view";
const [invalid, gone, away] = ["validation_failed", "selection_unavailable", "sources_unavailable"] as const;
const path = "/account/sales/channel-postage/preview";
const corrections = "fulfillment_channel_ship_to_corrections";
const operations = "fulfillment_postage_label_operations";
const quoted = "fulfillment.channel-postage-review.quoted";
const reviewOf = (name: string) => `fulfillment.channel-postage-review-${batchOf(name)}`;

export type Review = Readonly<{
  attempt: string;
  digest: string;
  packages: readonly Readonly<{
    service: string;
    mailpiece: string;
    orders: readonly Data[];
    notes: readonly string[];
  }>[];
  excluded: readonly Readonly<{ recordId: string; code: string }>[];
  separate: readonly string[];
  combinedOrderCount: number;
  canBuy: boolean;
  blocker?: Readonly<{ code: string; reason: string }>;
  funding: Readonly<{ kind: string; availableCents?: number; coversCount?: number; shortfallCents?: number }>;
  quoting?: Readonly<{ quotedCount: number; packageCount: number }>;
  another?: Readonly<{ labelCount: number; notes: readonly string[] }>;
}>;

const post = ({ at }: Bench, body: unknown, caller: CallerName = buyer): Ask =>
  at(path, caller, { method: "POST", body });
const of = (...names: readonly string[]) => ({ recordIds: names.map(recordOf) });
export const expects = (bench: Bench, name: string, is: unknown, right: unknown) => {
  const [one, other] = [JSON.stringify(is), JSON.stringify(right)];
  bench.compare.note(name, one === other ? null : `is ${one}, not ${other}`);
};

/** JSON with the keys of each object in one order. */
export const ordered = (value: unknown) =>
  JSON.stringify(value, (_, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : 1)))
      : inner,
  );
export const says = ({ carriers }: Bench, script?: Script) => {
  for (const side of sides) carriers![side].says(script);
};
export const looked = ({ carriers }: Bench): Readonly<Record<Side, readonly Asked[]>> => ({
  typescript: carriers!.typescript.asked(),
  native: carriers!.native.asked(),
});
/** Both carriers were asked for the same prices, in whatever order, and for nothing else. */
function priced(bench: Bench, name: string, count: number | null) {
  const asked = looked(bench);
  const [one, other] = sides.map((side) => asked[side].map(({ act, body }) => `${act} ${ordered(body)}`).sort());
  bench.compare.note(`${name}, at the carriers`, ordered(one) === ordered(other) ? null : `${one![0]} is ${other![0]}`);
  for (const side of sides) {
    const acts = asked[side].map(({ act }) => act);
    const isRight = (count === null || acts.length === count) && acts.every((act) => act === "rate");
    bench.compare.note(`${name}, at the ${side} carrier`, isRight ? null : `${acts.length} times, not ${count}`);
  }
}

/** A review at either host. Whoever is asked first keeps the prices, so nobody asks the carrier again. */
async function reviewed(bench: Bench, name: string, body: Data, prices: number | null) {
  const ask = post(bench, { attempt: attemptOf(name), ...body });
  looked(bench);
  const { native } = await bench.compare.same(name, 200, ask);
  priced(bench, name, prices);
  for (const door of ["back", "front"] as const)
    await bench.compare.same(`${name}, at the ${door}`, 200, ask, { door });
  priced(bench, `${name}, again`, 0);
  const review = native.json<Review>();
  expects(bench, `the attempt of ${name}`, review.attempt, attemptOf(name));
  return review;
}

/** Deletes what a host kept under an attempt it made itself, which has another place on each side. */
async function forgets({ databases }: Bench, answers: Answers) {
  for (const side of sides)
    for (const table of ["event_store_events", "event_store_streams"])
      await databases
        .on(side, context)
        .query(`DELETE FROM ${table} WHERE stream_id = $1`, [
          `fulfillment.channel-postage-review-${batchIn(answers[side].json<Review>().attempt)}`,
        ]);
}

let houses = 100;
/** An order that goes to a house of its own, unless its record says another. */
async function sells(
  bench: Bench,
  name: string,
  record: Data = {},
  change: Omit<Parameters<typeof sold>[2], "record"> = {},
) {
  houses += 1;
  await sold(bench, name, { ...change, record: { shipTo: { ...market, line1: `${houses} Main St` }, ...record } });
}
const inventory = async ({ databases }: Bench, sql: string, ...values: readonly unknown[]) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql, [...values]);
};
/** The place that all these orders ship from has the address they were accepted with. */
export const placed = (bench: Bench) =>
  inventory(
    bench,
    "UPDATE inventory_storage_locations SET ship_from_address = $2 WHERE storage_location_id = $1",
    places.ten,
    JSON.stringify(shop),
  );
export async function opened(bench: Bench) {
  await connected(bench);
  await placed(bench);
  says(bench);
}

export const letter = { ...parcel, mailpieceClass: "letter", serviceLevel: "letter", weightOunces: 1.2 };
export const planned = (box: Data, policy?: Data) => ({
  packagePlan: { packageCount: 1, packages: [box], ...(policy ? { postagePolicySnapshot: policy } : {}) },
});
const services = ({ packages }: Review) => packages.map(({ service }) => service);
const codes = ({ excluded }: Review) => excluded.map(({ code }) => code);

/** Without a connection of TCGplayer the channel itself is asked for an address, which only the TypeScript API can. */
export async function unconnected(bench: Bench) {
  await placed(bench);
  await unaddressed(bench, "asked of its channel");
  await sells(bench, "beside one asked of its channel");
  const ask = post(bench, {
    attempt: attemptOf("asked of its channel"),
    ...of("beside one asked of its channel", "asked of its channel"),
  });
  await bench.compare.same("asked of its channel", 200, ask, { relayed: true });
  priced(bench, "asked of its channel", 1);
}

/** What orders are sent in and with, and what each package costs. */
export async function offered(bench: Bench) {
  await opened(bench);
  const strict = {
    parcelRequired: true,
    parcelReasons: ["shipping-option-requires-parcel"],
    signatureRequired: true,
    insuranceRequired: true,
    insuredValueAmount: "600.00",
  };
  const orders = {
    "a parcel": {},
    "a letter": planned(letter),
    "a letter of value": { ...planned(letter), productAmount: "50.00" },
    "a letter below that": { ...planned(letter), productAmount: "49.99" },
    "a letter in euros": { ...planned(letter), currencyCode: "EUR" },
    "a letter that is tracked": { ...planned({ ...letter, mailpieceClass: "parcel" }), label: "tracked" },
    "an insured one": planned(parcel, strict),
    "an expedited one": {
      ...planned({ ...parcel, serviceLevel: "expedited-parcel" }),
      shippingOption: "expedited",
    },
    "one by priority": { ...planned({ ...parcel, serviceLevel: "priority-parcel" }), shippingOption: "priority" },
  };
  const names = Object.keys(orders);
  for (const [name, record] of Object.entries(orders)) await sells(bench, name, record);
  const one = await reviewed(bench, "one", of("a parcel"), 1);
  expects(bench, "the funding of one", one.funding, { kind: "test" });
  bench.compare.note("one", one.canBuy && one.packages.length === 1 ? null : "cannot be bought");
  const all = await reviewed(bench, "all of them", of(...[...names].reverse()), names.length);
  expects(bench, "the packages of all", all.packages.length, names.length);
  const kinds = [...new Set(services(all))].sort().join();
  bench.compare.note("the services of all", kinds === "First,GroundAdvantage,Priority" ? null : kinds);

  // What the seller weighed, and the service they chose. Only what became another label is asked for.
  const weighed = {
    ...of(...names),
    weights: Object.fromEntries(
      Object.entries({ "a parcel": 9, "a letter": 3.5, "a letter below that": 3.6, "a letter of value": 0.1 }).map(
        ([name, ounces]) => [recordOf(name), ounces],
      ),
    ),
  };
  const heavy = await reviewed(bench, "all of them, weighed", weighed, names.length);
  await reviewed(bench, "all of them", weighed, 4);
  bench.compare.note(
    "a letter over its weight",
    services(heavy)[3] === "GroundAdvantage" ? null : services(heavy).join(),
  );
  for (const service of ["First", "GroundAdvantage", "Priority"]) {
    const chosen = Object.fromEntries(names.map((name) => [recordOf(name), service]));
    const seen = await reviewed(bench, `all by ${service}`, { ...of(...names), services: chosen }, names.length);
    const unused = seen.packages.flatMap(({ notes }) => notes).filter((note) => note.includes("service"));
    // Priority is the one service that any of them can be sent with.
    const isSaid = unused.length > 0;
    bench.compare.note(`what is not sent by ${service}`, isSaid === (service !== "Priority") ? null : `is ${isSaid}`);
  }
  await reviewed(
    bench,
    "weighed and chosen",
    { ...weighed, services: { [recordOf("a letter")]: "Priority", [recordOf("a parcel")]: "First" } },
    names.length,
  );
  await reviewed(bench, "of others", { ...of("a parcel"), weights: { [recordOf("a letter")]: 9 } }, 1);

  // Orders to one address share a package. The names of an address may be written in more than one way.
  const home = { ...market, line1: "1 Shared St" };
  const together = {
    first: {},
    second: { shipTo: { ...home, name: `  ${home.name.toUpperCase()} `, line1: "1  shared st" } },
    third: { productAmount: "3.50" },
    "without a value": { currencyCode: "EUR" },
    "from elsewhere": { origins: [{ storageLocationId: places.ten, shipFrom: { ...shop, line1: "9 Else St" } }] },
    "sent faster": { shippingOption: "expedited" },
  };
  for (const [name, record] of Object.entries(together)) await sells(bench, name, { shipTo: home, ...record });
  const some = ["third", "first", "second"];
  const shared = await reviewed(bench, "together", of(...some), 1);
  expects(bench, "the orders of one package", shared.combinedOrderCount, 3);
  // Two of them are the same package to the same address, which has one price.
  const apart = await reviewed(bench, "apart", { ...of(...some), separate: [recordOf("first")] }, 2);
  expects(bench, "those that ship on their own", [...apart.separate], some.map(recordOf));
  const mixed = await reviewed(bench, "all to one address", of(...Object.keys(together)), 2);
  bench.compare.note("all to one address", mixed.packages.length > 1 ? null : "are one package");
  await reviewed(
    bench,
    "together, weighed by another",
    {
      ...of(...some),
      weights: { [recordOf("first")]: 2, [recordOf("third")]: 30 },
      services: { [recordOf("second")]: "Priority", [recordOf("third")]: "Priority" },
      separate: [recordOf("a parcel")],
    },
    1,
  );
}

const test = { status: "effect-applied", provider_mode: "test" };
/** A purchase of a test label for an order. */
export const buys = (bench: Bench, name: string, order: string, change: Data = {}) =>
  works(bench, name, order, keyOf(`cpb_${name}`, order), { ...test, target_key: target(order, "test"), ...change });

/** Why an order gets no label, and what is left of a review then. */
export async function excluded(bench: Bench) {
  await opened(bench);
  const { databases } = bench;
  const basis = await basisOf(bench);
  const bought = {
    labeled: {},
    "paid for": { status: "provider-succeeded" },
    "perhaps bought": { status: "ambiguous" },
    "being bought": { status: "invoking" },
    recorded: { status: "reserved" },
    "not bought": { status: "failed-safe" },
    "bought for real": { provider_mode: "production", target_key: target("get bought for real") },
  };
  for (const [name, change] of Object.entries(bought)) {
    await sells(bench, `get ${name}`);
    await buys(bench, `get ${name}`, `get ${name}`, change);
  }
  await sells(bench, "get labelled there", {}, { then: [did("label-attached")] });
  const records = {
    "without a plan": { exceptions: ["missing-product-measures"], packagePlan: { packageCount: 0, packages: [] } },
    "in two packages": { packagePlan: { packageCount: 2, packages: [parcel, parcel] } },
    "from nowhere": { origins: [] },
    "from another place": { origins: [{ storageLocationId: places.nine, shipFrom: shop }] },
    "insured for nothing": planned(parcel, { insuranceRequired: true, insuredValueAmount: null }),
    "without an address": { shipTo: null, label: "tracked" },
    "with its channel's label": { label: "channel" },
  };
  for (const [name, record] of Object.entries(records)) await sells(bench, `get ${name}`, record);

  const usual = {
    tenant_id: tenant,
    seller_account_id: seller,
    revision: 1,
    basis,
    ship_to: { ...fixed, country: "US" },
    corrected_by_user_id: "usr_parity",
    corrected_at: ago(2 * day),
    original_received_at: ago(2 * day),
  };
  for (const [name, change] of [
    ["corrected", {}],
    ["changed since", { basis: "0".repeat(64) }],
    ["taken back", { ship_to: null }],
  ] as const) {
    await sold(bench, `get ${name}`);
    for (const side of sides)
      await insert(databases.on(side, context), corrections, {
        ...usual,
        record_id: recordOf(`get ${name}`),
        attempt: attemptOf(name),
        ...change,
      });
  }
  await sold(bench, "get lapsed");
  const lapsed = { channelFulfillmentRecordId: recordOf("get lapsed"), revision: 1, attempt: attemptOf("lapsed") };
  for (const side of sides)
    await seedStreams(databases.on(side, context), [
      {
        stream: `fulfillment.channel-ship-to-correction-${recordOf("get lapsed")}`,
        events: [["fulfillment.channel-ship-to-correction.corrected", lapsed]],
        tenant,
        account: seller,
      },
    ]);
  await unaddressed(bench, "get nobody read");
  await sells(bench, "get read", { shipTo: null });
  await reads(bench, "get read", 1);

  const all = [
    ...Object.keys(bought),
    "labelled there",
    ...Object.keys(records),
    ...["corrected", "changed since", "taken back", "lapsed", "nobody read"],
  ].map((name) => `get ${name}`);
  // Not bought, bought for real, corrected and taken back.
  const seen = await reviewed(bench, "some that get none", of(...all), 4);
  const missing = [
    "labeled",
    "busy",
    "package",
    "ship-from",
    "insurance",
    "address",
    "channel-label",
    "address-changed",
    "address-expired",
    "on-hold",
  ].filter((code) => !codes(seen).includes(code));
  // An order without an address is on hold where its channel could have told it.
  bench.compare.note("why they get none", missing.filter((code) => code !== "address").length ? missing.join() : null);
  await reviewed(bench, "read by the connector", { ...of("get read") }, 1);
  const none = await reviewed(bench, "nothing to buy", of("get labeled", "get from nowhere"), 0);
  expects(bench, "nothing to buy", none.blocker?.code, "nothing");
}

/** The carrier names no price for some, which are left out, and asked for again in the next review. */
export async function unpriced(bench: Bench) {
  await opened(bench);
  const rate = (change: Data) => ({
    more: {
      rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.63", currency: "USD", ...change }],
    },
  });
  const answers = {
    refused: { status: 422, body: { error: { code: "ADDRESS.VERIFY.FAILURE", message: `No ${addressWords}` } } },
    broken: { status: 500, body: "<html>" },
    "no JSON": { body: "{" },
    "another mode": { more: { mode: "production" } },
    "no mode": { more: { mode: null } },
    "no rates": { more: { rates: [] } },
    "no list": { more: { rates: "none" } },
    "another service": rate({ service: "Express" }),
    "another carrier": rate({ carrier: "UPS" }),
    "another currency": rate({ currency: "CAD" }),
    "no currency": rate({ currency: null }),
    "for nothing": rate({ rate: "0.00" }),
    "less than nothing": rate({ rate: "-1.00" }),
    "no number": rate({ rate: "free" }),
    "part of a cent": rate({ rate: "4.635" }),
    "a number": rate({ rate: 5 }),
    "hangs up": { hangsUp: true },
  } as const;
  const names = Object.keys(answers);
  const streets = new Map(names.map((name, n) => [`${n} Rate St`, answers[name as keyof typeof answers]]));
  for (const [n, name] of names.entries())
    await sells(bench, `price: ${name}`, { shipTo: { ...market, line1: `${n} Rate St` } });
  await sells(bench, "price: usual");
  const all = of(...names.map((name) => `price: ${name}`), "price: usual");
  says(bench, { rate: ({ shipment }) => streets.get(shipment?.to_address?.street1 ?? "") });
  const seen = await reviewed(bench, "without a price", all, names.length + 1);
  bench.compare.note("without a price", codes(seen).includes("rate") ? null : "nothing is left out");
  bench.compare.note("without a price", seen.canBuy ? null : "nothing can be bought");
  says(bench);

  // What was kept is asked for again once it is older than a quarter of an hour.
  const old = "without a price";
  for (const [age, prices] of [
    [14 * minute, 0],
    [16 * minute, names.length + 1],
  ] as const) {
    await everywhere(
      bench,
      `UPDATE event_store_events SET payload = jsonb_set(payload, '{quotedAt}', to_jsonb($2::text))
        WHERE stream_id = $1`,
      [reviewOf(old), new Date(Date.now() - age).toISOString()],
    );
    looked(bench);
    const { native } = await bench.compare.same(
      `${old}, ${age / minute} minutes later`,
      200,
      post(bench, { attempt: attemptOf(old), ...all }),
    );
    priced(bench, `${old}, ${age / minute} minutes later`, prices);
    const { length } = native.json<Review>().excluded;
    bench.compare.note(`${old}, later`, (length === 0) === prices > 0 ? null : `leaves ${length} out`);
  }
}

/** A review asks for 20 seconds and then says how far it is. The next one goes on from there. */
export async function slow(bench: Bench) {
  await opened(bench);
  const names = Array.from({ length: 25 }, (_, n) => `slow ${n}`);
  for (const name of names) await sells(bench, name);
  says(bench, { rate: { first: () => new Promise((resolve) => setTimeout(resolve, 7_000)) } });
  const ask = post(bench, { attempt: attemptOf("slow"), ...of(...names) });
  looked(bench);
  const { native } = await bench.compare.same("slow", 200, ask);
  const { quoting, canBuy } = native.json<Review>();
  expects(bench, "how far it is", [quoting, canBuy], [{ quotedCount: 24, packageCount: 25 }, false]);
  says(bench);
  looked(bench);
  await bench.compare.same("slow, again", 200, ask);
  priced(bench, "slow, again", 1);
}

/** One more label for an order that has one, or why it gets none. */
export async function another(bench: Bench) {
  await opened(bench);
  const { databases } = bench;
  const box = { operation_kind: "void-label", provider_mode: "test" };
  const cases = {
    "without a label": [null, []],
    "with one that is bought": [null, [{ status: "ambiguous" }]],
    "with a real one": [null, [{ provider_mode: "production", target_key: target("more with a real one") }]],
    "with one": ["both", [{}]],
    "with two": ["second-box", [{}, { target_key: `${target("more with two", "test")}:another:x` }]],
    "with one it shares": [null, [{ request_json: { orders: [1, 2] } }]],
    "with one of another package": [null, [{ request_json: { combinedInto: recordOf("more with one") } }]],
    "with one that is asked back": [null, [{}], { ...box, status: "invoking" }],
    "with one that was not taken back": ["both", [{}], { ...box, status: "failed-safe" }],
    // It gets its next label as any order does.
    "with one that was taken back": [null, [{}], { ...box, status: "effect-applied" }],
  } as const satisfies Readonly<Record<string, readonly [string | null, readonly Data[], Data?]>>;
  for (const [name, [, labels, voided]] of Object.entries(cases) as [
    string,
    readonly [unknown, readonly Data[], Data?],
  ][]) {
    const order = `more ${name}`;
    await sells(bench, order);
    for (const [n, change] of labels.entries()) await buys(bench, purchaseOf(`${order} ${n}`), order, change);
    if (voided)
      await works(bench, `void of ${order}`, order, voidKeyOf(purchaseOf(`${order} 0`)), {
        target_key: null,
        ...voided,
      });
  }
  const more = (order: string, reason: string) => ({ ...of(order), another: { reason } });
  for (const [name, [allowed]] of Object.entries(cases))
    for (const reason of ["replacement", "second-box"]) {
      const isOffered = allowed === "both" || allowed === reason;
      const what = `${reason} for one ${name}`;
      const seen = await reviewed(bench, what, more(`more ${name}`, reason), isOffered ? 1 : 0);
      const isBlocked = seen.blocker?.code === "another-unavailable";
      bench.compare.note(what, isBlocked === isOffered ? `is ${isOffered ? "not " : ""}offered` : null);
      if (isOffered) bench.compare.note(what, seen.another?.notes.length ? null : "is not explained");
    }

  await sells(bench, "more of eBay", {}, { on: "ebay" });
  await buys(bench, "a label of eBay", "more of eBay", {});
  for (const reason of ["replacement", "second-box"])
    await reviewed(bench, `${reason} on eBay`, more("more of eBay", reason), null);
  await sells(bench, "more, labelled there", {}, { then: [did("label-attached")] });
  await reviewed(bench, "another of one labelled there", more("more, labelled there", "replacement"), 0);

  // A second box is not insured, and a letter is told of otherwise.
  const strict = { insuranceRequired: true, insuredValueAmount: "600.00", parcelRequired: true, parcelReasons: [] };
  for (const [name, record] of [
    ["insured", planned(parcel, strict)],
    ["as a letter", planned(letter)],
    ["without a plan", { packagePlan: { packageCount: 0, packages: [] } }],
  ] as const) {
    await sells(bench, `more ${name}`, record);
    await buys(bench, `label ${name}`, `more ${name}`, {});
    for (const reason of ["replacement", "second-box"])
      await reviewed(
        bench,
        `${reason} ${name}`,
        { ...more(`more ${name}`, reason), weights: { [recordOf(`more ${name}`)]: 3 } },
        name === "without a plan" ? 0 : 1,
      );
  }
  // Its address cannot be chosen while it has a label.
  await sold(bench, "more, changed since");
  await buys(bench, "label of one changed since", "more, changed since", {});
  for (const side of sides)
    await insert(databases.on(side, context), corrections, {
      tenant_id: tenant,
      seller_account_id: seller,
      revision: 1,
      basis: "0".repeat(64),
      ship_to: { ...fixed, country: "US" },
      corrected_by_user_id: "usr_parity",
      corrected_at: ago(2 * day),
      original_received_at: ago(2 * day),
      record_id: recordOf("more, changed since"),
      attempt: attemptOf("more, changed since"),
    });
  const held = await reviewed(bench, "another of one changed since", more("more, changed since", "replacement"), 0);
  expects(bench, "another of one changed since", codes(held), ["address-changed"]);
}

/** What is no request, whose orders cannot be reviewed, and who may ask. */
export async function asked(bench: Bench) {
  const { compare, fixture } = bench;
  await opened(bench);
  await sells(bench, "asked for");
  await sells(bench, "asked for too");
  const [one, two] = [recordOf("asked for"), recordOf("asked for too")];
  const usual = { recordIds: [one] };
  for (const body of noObject) await refused(bench, `a review of ${body}`, 400, invalid, post(bench, body));
  for (const [what, body] of [
    ["nothing", {}],
    ["no orders", { recordIds: [] }],
    ["one that is no list", { recordIds: one }],
    ["one twice", { recordIds: [one, one] }],
    ["another name", { recordIds: [one.toUpperCase()] }],
    ["too many", { recordIds: Array.from({ length: 501 }, (_, n) => `cfr_${String(n).padStart(64, "0")}`) }],
    ["more", { ...usual, later: true }],
    ["a digest", { ...usual, digest: "0".repeat(64) }],
    ["no attempt", { ...usual, attempt: null }],
    ["another attempt", { ...usual, attempt: "1" }],
    ["only no attempt", { attempt: 1 }],
    ["null to separate", { ...usual, separate: null }],
    ["a text to separate", { ...usual, separate: ["x"] }],
    ["a list of weights", { ...usual, weights: [1] }],
    ["no weights", { ...usual, weights: null }],
    ["a weight of nothing", { ...usual, weights: { [one]: 0 } }],
    ["a weight below nothing", { ...usual, weights: { [one]: -1 } }],
    ["a weight too fine", { ...usual, weights: { [one]: 4.55 } }],
    ["a weight too high", { ...usual, weights: { [one]: 1120.1 } }],
    ["a weight as text", { ...usual, weights: { [one]: "4" } }],
    ["a weight of a text", { ...usual, weights: { x: 4 } }],
    ["another service", { ...usual, services: { [one]: "Express" } }],
    ["a list of services", { ...usual, services: ["First"] }],
    ["a service of a text", { ...usual, services: { x: "First" } }],
    ["another without a reason", { ...usual, another: {} }],
    ["null as another", { ...usual, another: null }],
    ["another reason", { ...usual, another: { reason: "lost" } }],
    ["more of another", { ...usual, another: { reason: "replacement", basis: "x" } }],
    ["another for two", { recordIds: [one, two], another: { reason: "replacement" } }],
    ["another on its own", { ...usual, separate: [one], another: { reason: "replacement" } }],
  ] as const)
    await refused(bench, `a review with ${what}`, 400, invalid, post(bench, body));
  await refused(bench, "nothing that was kept", 404, "not_found", post(bench, { attempt: attemptOf("never kept") }));

  await sells(bench, "asked for, sent", {}, { then: [did("label-attached"), did("dispatched")] });
  await sells(bench, "asked for, cancelled", { status: "cancelled" });
  await sells(bench, "asked for, shown as shipped", {}, { shown: "Shipped" });
  await sells(bench, "asked for, quarantined", {}, { row: { status: "quarantined" } });
  for (const name of [
    "asked for, sent",
    "asked for, cancelled",
    "asked for, shown as shipped",
    "asked for, quarantined",
    "no sale",
    "another quantity",
    "of a stranger",
    "that nobody has",
  ])
    await refused(bench, `a review of one ${name}`, 409, gone, post(bench, of("asked for", name)));
  looked(bench);

  // What JavaScript makes of a number, and of a name that comes twice.
  const names = ["4.50", "45e-1", "4.5000000000000001", "0.1", "1120.0"];
  for (const weight of names)
    await compare.same(
      `a weight written ${weight}`,
      200,
      post(
        bench,
        `{"attempt":"${attemptOf(weight)}","recordIds":["${one}"],"weights":{"${one}":9,"${one}":${weight}}}`,
      ),
    );
  priced(bench, "weights in other writings", names.length);
  await forgets(bench, await compare.same("without an attempt", 200, post(bench, usual)));
  priced(bench, "without an attempt", 1);

  for (const [who, caller] of Object.entries(fixture.callers)) {
    const no = refusal(caller, view);
    const ask = (body: unknown) => post(bench, body, who as CallerName);
    const body = { ...usual, attempt: attemptOf(`by ${who}`) };
    const status = no ?? (await compare.ask(ask(body))).typescript.status;
    await compare.same(`a review by ${who}`, status, ask(body));
    if (no) await compare.same(`a review of no JSON by ${who}`, no, ask("{"));
  }
  priced(bench, "reviews by everybody", null);
}

/** What a review does without what it cannot read, and what it is refused for. */
export async function unread(bench: Bench) {
  const { compare, databases } = bench;
  await opened(bench);
  await sells(bench, "read in part");
  await sells(bench, "read in part too");
  await sells(bench, "read in part by its connector", { shipTo: null });
  await reads(bench, "read in part by its connector", 1);
  const names = ["read in part", "read in part too", "read in part by its connector"];
  const attempt = attemptOf("read in part");
  const heavy = { weights: { [recordOf("read in part")]: 3 } };
  for (const [of_, from, status, more] of [
    ["inventory", "inventory_storage_locations", 503, {}],
    ["ordering", "ordering_postage_policy_pages", 200, {}],
    ["ordering", "ordering_postage_policy_pages", 503, heavy],
    ["catalog", "catalog_resolved_product_measures", 200, heavy],
    ["channels", "channel_connector_inbound_payloads", 200, {}],
    [context, corrections, 503, {}],
  ] as const) {
    const rename = async (left: string, right: string) => {
      for (const side of sides) await databases.on(side, of_).query(`ALTER TABLE ${left} RENAME TO ${right}`);
    };
    const what = `without ${from}, ${Object.keys(more).length}`;
    await rename(from, "parity_away");
    const ask = post(bench, { attempt, ...of(...names), ...more });
    if (status === 200) await compare.same(what, 200, ask);
    else await refused(bench, what, 503, away, ask);
    await rename("parity_away", from);
    await compare.same(`${what}, again`, 200, ask);
  }
  // A label that may be there already is never planned for.
  await everywhere(bench, `ALTER TABLE ${operations} RENAME TO parity_away`);
  for (const side of sides) await compare.alone("without the purchases", side, post(bench, of(...names)), "front", 500);
  await everywhere(bench, `ALTER TABLE parity_away RENAME TO ${operations}`);
  priced(bench, "without what cannot be read", null);

  const [order] = names;
  await bench.restart({ EASYPOST_API_KEY: "" });
  const ask = post(bench, { attempt: attemptOf("without an account"), ...of(order!) });
  await compare.same("without an account", 200, ask, { relayed: true });
  await bench.restart();
  await compare.same("with an account again", 200, ask);
  priced(bench, "without an account", 1);
}

/** The most orders a review may have. Their prices do not fit in one event. */
export async function largest(bench: Bench) {
  await opened(bench);
  const names = Array.from({ length: 500 }, (_, n) => `most ${n}`);
  for (const [n, name] of names.entries()) await sells(bench, name, n % 5 === 0 ? planned(letter) : {});
  const { packages } = await reviewed(bench, "the most", of(...names), names.length);
  expects(bench, "the packages of the most", packages.length, names.length);
}

/** Labels planned as the seller packs, and no label where their preferences cannot be applied. */
export async function preferred(bench: Bench) {
  await opened(bench);
  const all = ["a parcel", "a letter", "a letter of value", "an insured one", "an expedited one", "one by priority"];
  const some = ["first", "second", "third"];
  const preferences = {
    maxLetterCards: 1,
    envelopeWeightOunces: 0.5,
    parcelPackingWeightOunces: 3,
    expeditedService: "Priority",
  };
  for (const side of sides)
    await seedStreams(bench.databases.on(side, context), [
      {
        stream: `fulfillment.channel-shipping-preferences-${seller}`,
        events: [["fulfillment.channel-shipping-preferences.set", { preferences }]],
        tenant,
        account: seller,
      },
    ]);
  const seen = await reviewed(bench, "as the seller packs", of(...all, ...some), null);
  bench.compare.note("as the seller packs", seen.packages.length > 3 ? null : `is ${seen.packages.length} packages`);
  const weights = Object.fromEntries(all.map((name) => [recordOf(name), 2.5]));
  const chosen = Object.fromEntries([...all, ...some].map((name) => [recordOf(name), "First"]));
  await reviewed(bench, "as the seller packs, by letter", { ...of(...all, ...some), weights, services: chosen }, null);
  await reviewed(bench, "as the seller packs, apart", { ...of(...some), separate: some.map(recordOf) }, 2);
  for (const side of sides)
    await bench.databases.on(side, "ordering").query("ALTER TABLE ordering_postage_policy_pages RENAME TO parity_away");
  await refused(bench, "preferences nobody can apply", 503, away, post(bench, of(...all)));
  for (const side of sides)
    await bench.databases.on(side, "ordering").query("ALTER TABLE parity_away RENAME TO ordering_postage_policy_pages");
}

const kept: Caught = {
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.event_type = '${quoted}'`,
};
/** The host dies as it keeps the prices. The next request asks for those that were not kept. */
export async function cut(bench: Bench) {
  await opened(bench);
  for (const [name, write, isStored] of [
    ["cut before its prices are kept", kept, false],
    [
      "cut as its prices are kept",
      { ...kept, kind: "CONSTRAINT", on: "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED" },
      true,
    ],
  ] as const) {
    await sells(bench, name);
    const ask = post(bench, { attempt: attemptOf(name), ...of(name) });
    await strike(bench, context, name, ask, write, isStored);
    looked(bench);
    await bench.compare.same(`${name}, again`, 200, ask);
    const { typescript, native } = looked(bench);
    expects(bench, `${name}, at the carriers`, [typescript.length, native.length], [1, isStored ? 0 : 1]);
  }
}

/** One review many times at once, half of them at either host. Each keeps what it asked for. */
export async function crowd(bench: Bench) {
  await opened(bench);
  const names = ["one of a crowd", "two of a crowd"];
  for (const name of names) await sells(bench, name);
  const ask = post(bench, { attempt: attemptOf("a crowd"), ...of(...names) });
  const answers = await atOnce(
    bench,
    "a crowd",
    [200],
    Array.from({ length: crowded }, () => ask),
  );
  const digests = new Set(answers.map((answer) => answer.json<Review>().digest));
  bench.compare.note("the digests of a crowd", digests.size === 1 ? null : `are ${digests.size}`);
  looked(bench);
  // How often they asked is theirs alone.
  for (const table of ["event_store_events", "event_store_streams"])
    await everywhere(bench, `DELETE FROM ${table} WHERE stream_id = $1`, [reviewOf("a crowd")]);
}

const live = (name: string, order: string, change: Data = {}) =>
  [name, order, keyOf(`cpb_${name}`, order), { status: "effect-applied", ...change }] as const;
/** A wallet pays for the packages from the first on. What it does not cover is kept until it does. */
export async function paid(bench: Bench) {
  const { compare } = bench;
  await opened(bench);
  const { funded, posted, held } = walletOf(seller);
  const names = ["paid 1", "paid 2", "paid 3"];
  for (const name of names) await sells(bench, name);
  const [first, second, third] = names.map(recordOf);
  const short = "what a wallet pays for";
  const again = async (name: string, attempt = short) => {
    const ask = post(bench, { attempt: attemptOf(attempt) });
    const { native } = await compare.same(name, 200, ask);
    await compare.same(`${name}, at the back`, 200, ask, { door: "back" });
    return native.json<Review>();
  };
  const covers = (name: string, { funding, canBuy }: Review, count: number | undefined) =>
    expects(bench, name, [funding.kind, funding.coversCount, canBuy], ["wallet", count, count !== 0]);

  covers("an empty wallet", await reviewed(bench, short, of(...names), 3), 0);
  covers("an empty wallet, again", await again("an empty wallet, again"), 0);
  await pays(bench, [funded("wfp_waits", "60.00", ago(hour))]);
  covers("a wallet with added money that waits", await again("a wallet with added money that waits"), 0);
  await pays(bench, [posted("led_parity_1", "credit", "5.00")]);
  covers("a wallet for one", await again("a wallet for one"), 1);
  await reviewed(
    bench,
    short,
    {
      ...of(...names),
      weights: { [first!]: 9.5, [third!]: 4 },
      services: { [second!]: "Priority" },
      separate: [third!],
    },
    3,
  );
  priced(bench, "a wallet for one", 0);
  await again("a choice that was kept");
  await pays(bench, [posted("led_parity_2", "credit", "9.10")]);
  await again("a wallet for two");
  await pays(bench, [posted("led_parity_3", "credit", "0.32")]);
  await again("a wallet for a little more");
  await pays(bench, [funded("wfp_settled", "100.00")]);
  covers("a wallet for all", await again("a wallet for all"), undefined);
  const portions = [{ fundingId: "wfp_settled", amount: "100.00" }];
  await pays(bench, [held("hold_parity", "110.00", { prepaidPortions: portions })]);
  await again("a wallet with money held");
  priced(bench, "reviews of what was kept", 0);

  // An attempt that was confirmed is over. The review of what it kept gets one of its own.
  await confirmed(bench, short, { boxes: { one: { orders: ["paid 1"] } } });
  for (const [name, body] of [
    ["kept by one that was confirmed", { attempt: attemptOf(short) }],
    ["under one that was confirmed", { attempt: attemptOf(short), ...of("paid 2") }],
  ] as const) {
    const answers = await compare.same(name, 200, post(bench, body));
    const isSame = answers.native.json<Review>().attempt === attemptOf(short);
    compare.note(name, isSame ? "has the same attempt" : null);
    if (!isSame) await forgets(bench, answers);
  }
  priced(bench, "after a confirmation", null);

  await sells(bench, "paid, with a label");
  await works(bench, ...live("a real label", "paid, with a label"));
  const more = { ...of("paid, with a label"), another: { reason: "replacement" } };
  await pays(bench, [held("hold_parity_2", "4.00")]);
  await reviewed(bench, "a replacement nobody can pay", more, 1);
  const kept = await again("a replacement that was kept", "a replacement nobody can pay");
  expects(bench, "a replacement that was kept", kept.another?.labelCount, 1);
  await reviewed(bench, "with a label that is paid", of("paid, with a label"), 0);
  // What was kept and cannot be read is no review.
  await everywhere(bench, "UPDATE event_store_events SET for_account_id = $2 WHERE stream_id = $1", [
    reviewOf("a replacement nobody can pay"),
    accounts.stranger,
  ]);
  const others = post(bench, { attempt: attemptOf("a replacement nobody can pay") });
  await refused(bench, "what somebody else kept", 404, "not_found", others);
}

/** With a real account the carrier is not asked where labels are not sold, and the review says so. */
export async function unsold(bench: Bench) {
  await opened(bench);
  await sells(bench, "not sold here");
  const { blocker, canBuy, funding } = await reviewed(bench, "not sold here", of("not sold here"), 0);
  expects(bench, "not sold here", [blocker?.code, canBuy, funding.kind], ["test-only", false, "wallet"]);
}

/** Everything kept is the same on both sides, and no address is in it or in what the hosts tell others. */
export async function stored({ compare, databases, hosts, carriers, fixture }: Bench) {
  // Prices are kept in the order they came, and many of them in several events. So an event is told with how
  // many it has, and the prices of a review by themselves.
  const row = `to_jsonb(row) - 'global_position' || CASE WHEN event_type = '${quoted}' THEN jsonb_build_object('payload',
    payload || jsonb_build_object('quotes', jsonb_array_length(payload->'quotes')))
    ELSE '{}'::jsonb END`;
  const prices = `SELECT jsonb_build_object('review', stream_id, 'quote', quote)::text AS row
    FROM event_store_events, jsonb_array_elements(payload->'quotes') quote WHERE event_type = '${quoted}'
    ORDER BY stream_id, quote->>'key', stream_version`;
  await compare.rows("the prices that were kept", (side: Side) => databases.on(side, context), prices);
  for (const [in_, table, key, sql] of [
    [context, "event_store_events", "stream_id, stream_version", row],
    [context, "event_store_streams", "stream_id", "to_jsonb(row)"],
    [context, operations, "tenant_id, key_digest", "to_jsonb(row)"],
    [context, corrections, "record_id", "to_jsonb(row)"],
    ["settlement", "event_store_events", "stream_id, stream_version", "to_jsonb(row) - 'global_position'"],
  ] as const) {
    const text = `SELECT (${sql})::text AS row FROM ${table} row ORDER BY ${key}`;
    await compare.rows(`${in_}: ${table}`, (side: Side) => databases.on(side, in_), text);
  }
  for (const side of sides) {
    const { rows } = await databases.on(side, context).query<{ text: string }>(
      `SELECT string_agg(payload::text, ' ') AS text FROM event_store_events
        WHERE stream_id LIKE 'fulfillment.channel-postage-review-%'`,
    );
    const text = rows[0]?.text ?? "";
    compare.note(`the reviews of ${side}`, text.includes("quotedAt") ? null : "keep no price");
    for (const [n, word] of [addressWords, "Main St", "Side St", "Shared", "Austin"].entries())
      compare.note(`the reviews of ${side}`, text.includes(word) ? `hold address ${n}` : null);
    compare.note(`the ${side} carrier`, carriers![side].strangers.length ? "was asked without the key" : null);
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), `/api/marketplace${path}`],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const [n, secret] of [
      ...fixture.secrets,
      seller,
      addressWords,
      "Main St",
      "Side St",
      "Rate St",
      "Shared St",
      "512 555",
    ].entries())
      compare.note(name, text.includes(secret) ? `hold secret ${n}` : null);
  }
}
