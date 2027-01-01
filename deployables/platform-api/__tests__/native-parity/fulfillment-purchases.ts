import { atOnce, type Bench } from "./bench";
import { accounts, insert, refusal, type CallerName } from "./callers";
import type { Act, Script } from "./carrier";
import { strike, trap, type Caught } from "./collections-failures";
import type { Answer, Ask } from "./compare";
import { sides, type Side } from "./databases";
import { everywhere, noObject, refused } from "./fulfillment-choices";
import { parcel, shop, sold } from "./fulfillment-documents";
import { addressWords, seedStreams, type Data, type Stored } from "./fulfillment-histories";
import { attemptOf, keyOf, voidKeyOf } from "./fulfillment-parcels";
import { did, places, recordOf } from "./fulfillment-picked";
import { batchOf, pays, target, works } from "./fulfillment-postage";
import {
  buys,
  expects,
  letter,
  looked,
  opened,
  ordered,
  placed,
  planned,
  says,
  type Review,
} from "./fulfillment-previews";
import { basisOf, fixed, market, unaddressed } from "./fulfillment-ship-to";
import { walletOf } from "./settlement-wallets";
import { ago, day, hour, minute } from "./times";
import { crowded } from "./writes";

const context = "fulfillment";
/** Whose orders these are. */
const buyer: CallerName = "recovery";
const seller = accounts.recovery;
const [view, manage] = ["fulfillment.view", "fulfillment.manage"] as const;
const [invalid, gone] = ["validation_failed", "selection_unavailable"] as const;
export const operations = "fulfillment_postage_label_operations";
const corrections = "fulfillment_channel_ship_to_corrections";
const doors = ["back", "front"] as const;
const streamOf = (name: string) => `fulfillment.channel-postage-batch-${batchOf(name)}`;

type Batch = Readonly<{ packages: readonly Readonly<{ state: string }>[] }>;
export type Acts = Readonly<Partial<Record<Act, number>>>;
/** What a label takes: a shipment, a look at it, and the sale. */
export const sale = (count: number): Acts => ({ rate: count, look: count, buy: count });

type Step = "preview" | "buy" | "batch" | "check" | "void";
export const post = ({ at }: Bench, step: Step, body: unknown, caller: CallerName = buyer): Ask =>
  at(`/account/sales/channel-postage/${step}`, caller, { method: "POST", body });
export const of = (...names: readonly string[]) => ({ recordIds: names.map(recordOf) });
export const codeOf = (answer: Answer) => answer.json<Readonly<{ error: Readonly<{ code: string }> }>>().error.code;
export const statesOf = (answer: Answer) =>
  answer.status === 200
    ? answer
        .json<Batch>()
        .packages.map(({ state }) => state)
        .join()
    : `${answer.status}`;

/** Both carriers made the same shipments and sold the same labels, this often. */
export function acted(bench: Bench, name: string, acts: Acts) {
  const asked = looked(bench);
  const [one, other] = sides.map((side) =>
    ordered(
      asked[side]
        .filter(({ act }) => act === "rate" || act === "buy")
        .map((one) => ordered(one))
        .sort(),
    ),
  );
  const differs = `${one!.slice(0, 700)} is ${other!.slice(0, 700)}`;
  bench.compare.note(`${name}, at the carriers`, one === other ? null : differs);
  for (const side of sides) acting(bench, name, side, asked[side], acts);
}
export function acting(
  bench: Bench,
  name: string,
  side: Side,
  asked: readonly Readonly<{ act: string }>[],
  acts: Acts,
) {
  for (const act of new Set<string>(["rate", "look", "buy", "refund", ...asked.map(({ act }) => act)])) {
    const right = acts[act as Act] ?? 0;
    const is = asked.filter((one) => one.act === act).length;
    bench.compare.note(`${name}, at the ${side} carrier`, is === right ? null : `${act} ${is} times, not ${right}`);
  }
}

let houses = 5_000;
/** An order that goes to a house and a person of its own, by whose number the carrier calls the parcel. */
export async function sells(
  bench: Bench,
  name: string,
  record: Data = {},
  change: Omit<NonNullable<Parameters<typeof sold>[2]>, "record"> = {},
) {
  houses += 1;
  const shipTo = { ...market, name: `Ada ${addressWords} ${houses}`, line1: `${houses} Main St` };
  await sold(bench, name, { ...change, record: { shipTo, ...record } });
}

export type Confirms = (side: Side) => Ask;
/** Reviews a selection and returns what confirms it, as each side named it. */
export async function reviews(bench: Bench, name: string, body: Data, prices: number): Promise<Confirms> {
  looked(bench);
  const ask = post(bench, "preview", { attempt: attemptOf(name), ...body });
  const answers = await bench.compare.same(`${name}, reviewed`, 200, ask);
  acted(bench, `${name}, reviewed`, { rate: prices });
  return (side) => {
    const { digest } = answers[side].json<Review>();
    return post(bench, "buy", { attempt: attemptOf(name), digest, ...body });
  };
}

/** Confirms a review at both sides, and says what each package is then. */
export async function confirms(bench: Bench, name: string, ask: Confirms, states: string, acts: Acts) {
  const { native, typescript } = await bench.compare.same(name, 200, ask);
  for (const answer of [typescript, native])
    bench.compare.note(name, statesOf(answer) === states ? null : `is ${statesOf(answer)}, not ${states}`);
  acted(bench, name, acts);
}

/** The same confirmation again, at either host, which buys nothing more. */
async function again(bench: Bench, name: string, ask: Confirms, states: string) {
  await confirms(bench, `${name}, again`, ask, states, {});
  for (const door of doors) {
    const { native } = await bench.compare.same(`${name}, again at the ${door}`, 200, ask, { door });
    bench.compare.note(name, statesOf(native) === states ? null : `is ${statesOf(native)} at the ${door}`);
  }
  await bench.compare.same(`${name}, as it is told`, 200, post(bench, "batch", { attempt: attemptOf(name) }));
  acted(bench, `${name}, again`, {});
}

/** A selection that is reviewed, bought and bought again. */
export async function buying(
  bench: Bench,
  name: string,
  body: Data,
  { prices, states, acts }: Readonly<{ prices: number; states: string; acts: Acts }>,
) {
  const ask = await reviews(bench, name, body, prices);
  await confirms(bench, name, ask, states, acts);
  await again(bench, name, ask, states);
  return ask;
}

/** While a write fails on both sides, a request does, and is asked for that often at the carrier until then. */
async function failing(bench: Bench, name: string, ask: Confirms, write: Caught, acts: Acts = {}) {
  const undo = await Promise.all(sides.map((side) => trap(bench.databases.on(side, context), true, write)));
  // They differ in one header: the 500 of the native host is that of every route.
  const answers = await Promise.all(sides.map((side) => bench.compare.alone(name, side, ask(side), "front", 500)));
  bench.compare.note(name, answers[0]!.text === answers[1]!.text ? null : answers[1]!.text);
  for (const drop of undo) await drop();
  acted(bench, name, acts);
}
export const recorded: Caught = { table: operations, on: `BEFORE INSERT ON ${operations}`, when: "true" };
/** Confirms a review while no purchase can be stored, so that it is confirmed and nothing is bought. */
async function confirmed(bench: Bench, name: string, body: Data, prices: number) {
  const ask = await reviews(bench, name, body, prices);
  await failing(bench, `${name}, while no purchase can be stored`, ask, recorded);
  return ask;
}

const recordStream = (order: string) => `fulfillment.channel-fulfillment-record-${recordOf(order)}`;
/** More of an order's own history. */
export async function happens({ databases }: Bench, order: string, events: readonly Stored[]) {
  const stream = recordStream(order);
  for (const side of sides) {
    const db = databases.on(side, context);
    const { rows } = await db.query<{ version: string; tenant: string }>(
      `SELECT current_version::text AS version, (SELECT tenant_id FROM event_store_events e
          WHERE e.stream_id = s.stream_id ORDER BY stream_version LIMIT 1) AS tenant
        FROM event_store_streams s WHERE stream_id = $1`,
      [stream],
    );
    const { version, tenant } = rows[0]!;
    await seedStreams(db, [{ stream, events, tenant, account: seller, after: Number(version) }]);
  }
}

const strict = {
  parcelRequired: true,
  parcelReasons: ["shipping-option-requires-parcel"],
  signatureRequired: true,
  insuranceRequired: true,
  insuredValueAmount: "600.00",
};
export const insured = planned(parcel, strict);

/** Only the TypeScript API asks a channel for an address, so it gets the whole request. */
export async function unconnected(bench: Bench) {
  await placed(bench);
  await sells(bench, "bought beside one of a channel");
  await unaddressed(bench, "bought by its channel");
  const body = {
    attempt: attemptOf("by its channel's address"),
    digest: "0".repeat(64),
    ...of("bought beside one of a channel", "bought by its channel"),
  };
  await bench.compare.same("by its channel's address", 409, post(bench, "buy", body), { relayed: true });
  looked(bench);
}

/** What is bought, as it was reviewed, once. */
export async function bought(bench: Bench) {
  await opened(bench);
  const orders = {
    "buy a parcel": {},
    "buy a letter": planned(letter),
    "buy an insured one": insured,
    "buy one by priority": {
      ...planned({ ...parcel, serviceLevel: "priority-parcel" }),
      shippingOption: "priority",
    },
  };
  for (const [name, record] of Object.entries(orders)) await sells(bench, name, record);
  await buying(bench, "one label", of("buy a parcel"), { prices: 1, states: "bought", acts: sale(1) });
  const three = Object.keys(orders).slice(1);
  const ask = await buying(
    bench,
    "three labels",
    { ...of(...three), weights: { [recordOf("buy a letter")]: 2 } },
    { prices: 3, states: "bought,bought,bought", acts: sale(3) },
  );

  // Orders to one address have one label, and each of them has it from then on.
  const shipTo = { ...market, name: `Ada ${addressWords} 4001`, line1: "1 Shared St" };
  const together = ["buy first", "buy second", "buy third"];
  for (const name of together) await sells(bench, name, { shipTo });
  await sells(bench, "buy apart");
  await buying(bench, "one label for three", of(...together, "buy apart"), {
    prices: 2,
    states: "bought,bought",
    acts: sale(2),
  });
  const seen = await bench.compare.same("orders with labels", 200, post(bench, "preview", of(...together, ...three)));
  const { excluded, packages } = seen.native.json<Review>();
  expects(bench, "orders with labels", [excluded.length, packages.length], [6, 0]);
  acted(bench, "orders with labels", {});

  // An attempt names one confirmation. Its weights do not matter any more.
  const rest = (side: Side) => {
    const { weights: _, ...body } = ask(side).body as Data;
    return body;
  };
  await bench.compare.same("the attempt without its weights", 200, (side) => post(bench, "buy", rest(side)));
  for (const [what, change] of [
    ["another digest", { digest: "1".repeat(64) }],
    ["other orders", of("buy a letter")],
    ["its orders in another order", of(...[...three].reverse())],
    ["another reason", { ...of("buy a letter"), another: { reason: "replacement" } }],
  ] as const)
    await refused(bench, `the attempt with ${what}`, 409, gone, post(bench, "buy", { ...rest("native"), ...change }));
  acted(bench, "an attempt that was confirmed", {});
}

/** What is not what the seller saw is shown to them, and nothing is stored or bought. */
export async function differing(bench: Bench) {
  await opened(bench);
  const { compare } = bench;
  for (const name of ["differs", "differs too"]) await sells(bench, name);
  const changed = async (name: string, code: string, ask: Confirms, acts: Acts) => {
    const { native } = await compare.same(name, 409, ask);
    const isShown = Boolean(native.json<Readonly<{ preview?: Review }>>().preview);
    compare.note(name, codeOf(native) === code && isShown ? null : `is ${codeOf(native)}, shown: ${isShown}`);
    acted(bench, name, acts);
  };
  const ask = await reviews(bench, "differing", of("differs"), 1);
  const but = (change: Data) => (side: Side) => post(bench, "buy", { ...(ask(side).body as Data), ...change });
  await changed("another digest", "rates_changed", but({ digest: "0".repeat(64) }), {});
  await changed("another weight", "rates_changed", but({ weights: { [recordOf("differs")]: 40 } }), { rate: 1 });
  await changed("other orders", "rates_changed", but(of("differs too")), { rate: 1 });
  // The prices grew too old, and the carrier has others by now.
  await everywhere(
    bench,
    `UPDATE event_store_events SET payload = jsonb_set(payload, '{quotedAt}', to_jsonb($2::text)) WHERE stream_id = $1`,
    [`fulfillment.channel-postage-review-${batchOf("differing")}`, ago(16 * minute)],
  );
  says(bench, { rate: rated("5.00") });
  await changed("another price", "rates_changed", ask, { rate: 1 });
  says(bench);

  // A review of nothing cannot be bought.
  await sells(bench, "differs, without a plan", { packagePlan: { packageCount: 0, packages: [] } });
  const nothing = await reviews(bench, "buys nothing", of("differs, without a plan"), 0);
  await changed("nothing", "cannot_buy", nothing, {});

  // An order that was sent since.
  await sells(bench, "differs, and is sent");
  const late = await reviews(bench, "sent since", of("differs, and is sent"), 1);
  await happens(bench, "differs, and is sent", [did("label-attached"), did("dispatched")]);
  const { native } = await compare.same("sent since", 409, late);
  expects(bench, "sent since", codeOf(native), gone);
  acted(bench, "sent since", {});
  const { rows } = await bench.databases
    .on("native", context)
    .query("SELECT FROM event_store_streams WHERE stream_id = ANY($1)", [
      ["differing", "buys nothing", "sent since"].map(streamOf),
    ]);
  compare.note("what was not confirmed", rows.length ? `is stored ${rows.length} times` : null);
}

export const refusing = (status: number, code = "ADDRESS.VERIFY.FAILURE") => ({
  status,
  body: { error: { code, message: `No ${addressWords}` } },
});
export const rated = (rate: string, currency = "USD") => ({
  more: { rates: [{ id: "rate_GroundAdvantage", carrier: "USPS", service: "GroundAdvantage", rate, currency }] },
});
const label = {
  tracking_code: "9400 of before",
  postage_label: { id: "pl_before", label_pdf_url: "https://labels.example.test/before.pdf" },
  selected_rate: { carrier: "USPS", service: "GroundAdvantage", rate: "4.63", currency: "USD" },
};
export const notBought = "not-bought";
const declined: Acts = { rate: 1, look: 1 };
/** A label that is not used, whose refund is asked for at once. */
const unused: Acts = { rate: 1, look: 2, buy: 1, refund: 1 };

/** What the carrier may say instead. It is never asked for a label twice, whatever it said. */
export async function answered(bench: Bench) {
  await opened(bench);
  /** Nothing before the sale, and a label from then on. */
  const later = (): Script => {
    let looks = 0;
    return {
      look: () => ((looks += 1) > 1 ? { more: label } : undefined),
      buy: refusing(422, "SHIPMENT.POSTAGE.EXISTS"),
    };
  };
  for (const [name, script, states, acts, record] of [
    ["a price that rose", { look: rated("4.64") }, notBought, declined],
    ["a price that rose for too long", tardy, notBought, declined],
    ["a price that fell", { look: rated("4.00") }, "bought", sale(1)],
    ["a price in euros", { look: rated("4.63", "EUR") }, notBought, declined],
    ["no such service", { look: { more: { rates: [] } } }, notBought, declined],
    ["a look in another mode", { look: { more: { mode: "production" } } }, notBought, declined],
    ["a look that fails", { look: { status: 500, body: "" } }, "checking", declined],
    ["a look that is lost", { look: { hangsUp: true } }, "checking", declined],
    ["a label it has already", { look: { more: label } }, "bought", declined],
    ["a label it has by then", later, "bought", { rate: 1, look: 2, buy: 1 }],
    ["a shipment that is refused", { rate: refusing(422) }, notBought, { rate: 1 }],
    ["a shipment that is lost", { rate: { hangsUp: true } }, notBought, { rate: 1 }],
    ["a shipment in another mode", { rate: { more: { mode: "production" } } }, notBought, { rate: 1 }],
    ["a shipment without rates", { rate: { more: { rates: [] } } }, notBought, { rate: 1 }],
    ["a sale that is refused", { buy: refusing(402) }, "checking", sale(1)],
    ["a sale that fails", { buy: { status: 500, body: "" } }, "checking", sale(1)],
    ["a sale that is lost", { buy: { hangsUp: true } }, "checking", sale(1)],
    ["a sale nobody can read", { buy: { body: "{" } }, "checking", sale(1)],
    ["a sale without a label", { buy: { more: { postage_label: null } } }, "checking", sale(1)],
    ["a sale of another shipment", { buy: { more: { id: "eps_other" } } }, "checking", sale(1)],
    ["a label without a number", { buy: { more: { tracking_code: null } } }, "bought", sale(1)],
    ["a label without a document", { buy: { more: { postage_label: { id: "pl_1" } } } }, "bought", sale(1)],
    ["no insurance", { buy: { more: { insurance: null } } }, notBought, unused, insured],
    ["less insurance", { buy: { more: { insurance: "599.99" } } }, notBought, unused, insured],
  ] as const satisfies readonly (readonly [
    string,
    Script | ((side: Side, order: string, bench: Bench) => Script),
    string,
    Acts,
    Data?,
  ])[]) {
    await sells(bench, `says ${name}`, record);
    const ask = await reviews(bench, name, of(`says ${name}`), 1);
    for (const side of sides)
      bench.carriers![side].says(typeof script === "function" ? script(side, `says ${name}`, bench) : script);
    await confirms(bench, name, ask, states, acts);
    says(bench);
    await again(bench, name, ask, states);
  }
}

/** What became of an order between its confirmation and the purchase of its label. */
export async function since(bench: Bench) {
  await opened(bench);
  const { databases } = bench;
  const basis = await basisOf(bench);
  const beside = (order: string) => ({ target_key: `${target(order, "test")}:another:x` });
  const corrects = async (order: string) => {
    for (const side of sides)
      await insert(databases.on(side, context), corrections, {
        tenant_id: "tnt_identity",
        seller_account_id: seller,
        revision: 1,
        basis,
        ship_to: { ...fixed, country: "US" },
        corrected_by_user_id: "usr_parity",
        corrected_at: ago(2 * day),
        original_received_at: ago(2 * day),
        record_id: recordOf(order),
        attempt: attemptOf(order),
      });
  };
  const moves = async () => {
    for (const side of sides)
      await databases
        .on(side, "inventory")
        .query("UPDATE inventory_storage_locations SET ship_from_address = $2 WHERE storage_location_id = $1", [
          places.ten,
          JSON.stringify({ ...shop, line1: "8 Side St" }),
        ]);
  };
  for (const [name, happened, states, acts] of [
    ["nothing", async () => {}, "bought", sale(1)],
    ["a label of its channel", (order) => happens(bench, order, [did("label-attached")]), notBought, {}],
    ["another label", (order) => buys(bench, "a label beside", order, beside(order)), notBought, {}],
    [
      "what may be another label",
      (order) => buys(bench, "perhaps a label beside", order, { status: "ambiguous", ...beside(order) }),
      notBought,
      {},
    ],
    // No purchase of its own can be recorded then, and what it is, is for the TypeScript API to say.
    ["a purchase in its place", (order) => buys(bench, "one in its place", order, { status: "reserved" }), null, {}],
    ["a corrected address", corrects, notBought, {}],
    ["another address of its place", moves, null, {}],
  ] as const satisfies readonly (readonly [string, (order: string) => Promise<void>, string | null, Acts])[]) {
    const order = `since then ${name}`;
    await sells(bench, order);
    const ask = await confirmed(bench, name, of(order), 1);
    await happened(order);
    const is = states ?? statesOf((await bench.compare.same(name, 200, ask)).typescript);
    bench.compare.note(name, states === null && is === "bought" ? "is bought" : null);
    if (states !== null) await confirms(bench, name, ask, states, acts);
    else acted(bench, name, acts);
    await again(bench, name, ask, is);
    await placed(bench);
  }

  // One of three that share a package has a label by now, so nobody gets this one.
  const shipTo = { ...market, name: `Ada ${addressWords} 4002`, line1: "2 Shared St" };
  const three = ["since 1", "since 2", "since 3"];
  for (const order of three) await sells(bench, order, { shipTo });
  const ask = await confirmed(bench, "one of three", of(...three), 1);
  await buys(bench, "a label for one of three", "since 2", beside("since 2"));
  await confirms(bench, "one of three", ask, notBought, {});
  await again(bench, "one of three", ask, notBought);
  // The other two are free again.
  await buying(bench, "two of three", of("since 1", "since 3"), { prices: 1, states: "bought", acts: sale(1) });
}

/** Leaves a purchase of a batch as an earlier request may have. */
export async function stands(bench: Bench, batch: string, order: string, change: Data) {
  const all = Object.entries({ closed_reason: null, completed_at: null, provider_invoked: false, ...change });
  await everywhere(
    bench,
    `UPDATE ${operations} SET ${all.map(([column], n) => `${column} = $${n + 2}`).join(", ")} WHERE key_digest = $1`,
    [keyOf(batchOf(batch), recordOf(order)), ...all.map(([, value]) => value)],
  );
}
export const free = { claim_token: null, claim_expires_at: null };
export const held = { claim_token: "held", claim_expires_at: ago(-hour) };
export const lapsed = { claim_token: "lapsed", claim_expires_at: ago(hour) };

/** Purchases that an earlier request left in each state. */
export async function unfinished(bench: Bench) {
  await opened(bench);
  const [name, order] = ["left", "left unfinished"];
  await sells(bench, order);
  const ask = await buying(bench, name, of(order), { prices: 1, states: "bought", acts: sale(1) });
  const nothing = { provider_label_id: null, tracking_identifier: null, provider_result_json: null };
  for (const [state, change, states, acts] of [
    ["paid for", { status: "provider-succeeded", ...free }, "bought", {}],
    ["paid for, by one that is gone", { status: "provider-succeeded", ...lapsed }, "bought", {}],
    ["paid for, by another", { status: "provider-succeeded", ...held }, null, {}],
    ["being bought", { status: "invoking", ...held }, null, {}],
    ["being bought for too long", { status: "invoking", ...lapsed }, "checking", {}],
    ["perhaps bought", { status: "ambiguous", ...free }, "checking", {}],
    // Its shipment is there, and has the label already.
    ["recorded", { status: "reserved", ...nothing, ...free }, "bought", { look: 1 }],
    ["recorded, by one that is gone", { status: "reserved", ...nothing, ...lapsed }, "bought", { look: 1 }],
    ["recorded, by another", { status: "reserved", ...nothing, ...held }, null, {}],
    ["closing", { status: "reserved", closed_reason: "rate-changed", ...nothing, ...free }, notBought, {}],
  ] as const satisfies readonly (readonly [string, Data, string | null, Acts])[]) {
    const what = `one that is ${state}`;
    await stands(bench, name, order, change);
    if (states !== null) await confirms(bench, what, ask, states, acts);
    else {
      await bench.compare.same(what, 200, ask);
      acted(bench, what, acts);
    }
    await bench.compare.same(`${what}, as it is told`, 200, post(bench, "batch", { attempt: attemptOf(name) }));
  }
}

/** One more label for an order that has one. */
export async function another(bench: Bench) {
  await opened(bench);
  const labelled = async (name: string, record: Data = {}) => {
    await sells(bench, name, record);
    await buys(bench, `label of ${name}`, name, {});
  };
  const more = (order: string, reason: string) => ({ ...of(order), another: { reason } });
  const one = { prices: 1, states: "bought", acts: sale(1) };
  for (const reason of ["replacement", "second-box"]) {
    await labelled(`a ${reason}`);
    await buying(bench, `bought as a ${reason}`, more(`a ${reason}`, reason), one);
    await labelled(`an insured ${reason}`, insured);
    await buying(bench, `bought as an insured ${reason}`, more(`an insured ${reason}`, reason), one);
  }
  // One that was confirmed too long ago is not begun, and one that was recorded ends.
  for (const isRecorded of [false, true]) {
    const name = `too late, ${isRecorded ? "recorded" : "never begun"}`;
    const order = `is ${name}`;
    await labelled(order);
    const ask = await confirmed(bench, name, more(order, "replacement"), 1);
    if (isRecorded) {
      await failing(bench, `${name}, while its shipment cannot be stored`, ask, shipped, { rate: 1 });
      // The TypeScript API keeps such a purchase for some minutes, and the native host lets go of it at once.
      await stands(bench, name, order, free);
    }
    await everywhere(bench, "UPDATE event_store_events SET occurred_at = $2 WHERE stream_id = $1", [
      streamOf(name),
      ago(16 * minute),
    ]);
    await confirms(bench, name, ask, notBought, {});
    await again(bench, name, ask, notBought);
  }
  // The label it replaces was given back since.
  await labelled("given back since");
  const ask = await confirmed(bench, "replaces nothing", more("given back since", "replacement"), 1);
  const first = "label of given back since";
  await works(bench, `void of ${first}`, "given back since", voidKeyOf(first), {
    operation_kind: "void-label",
    provider_mode: "test",
    status: "reserved",
    request_json: { purchaseOperationId: first },
    target_key: `void:${first}`,
  });
  await confirms(bench, "replaces nothing", ask, notBought, {});
  await again(bench, "replaces nothing", ask, notBought);
}

/** Nothing is begun after 8 seconds. The next request goes on with the rest. */
export async function slow(bench: Bench) {
  await opened(bench);
  const names = Array.from({ length: 11 }, (_, n) => `slowly ${n}`);
  for (const name of names) await sells(bench, name);
  const ask = await reviews(bench, "slowly", of(...names), names.length);
  says(bench, { buy: { first: () => new Promise((resolve) => setTimeout(resolve, 4_500)) } });
  const states = (count: number) => names.map((_, n) => (n < count ? "bought" : "waiting")).join();
  await confirms(bench, "slowly", ask, states(8), sale(8));
  says(bench);
  await confirms(bench, "slowly, the rest", ask, states(names.length), sale(3));
  await again(bench, "slowly", ask, states(names.length));
}

/** More orders than one event of a confirmation holds. Each side buys as fast as it can. */
export async function longest(bench: Bench) {
  await opened(bench);
  const names = Array.from({ length: 180 }, (_, n) => `long ${n}`);
  for (const name of names) await sells(bench, name);
  const all = names.map(() => "bought").join();
  const ask = await reviews(bench, "the longest", of(...names), names.length);
  for (const side of sides) {
    let states = "";
    for (let times = 0; times < 20 && states !== all; times += 1)
      states = statesOf(await bench.compare.alone(`the longest, ${times}`, side, ask(side), "front", 200));
    bench.compare.note(`the longest of ${side}`, states === all ? null : `is ${states.slice(0, 200)}`);
  }
  acted(bench, "the longest", sale(names.length));
  await again(bench, "the longest", ask, all);
  const { rows } = await bench.databases
    .on("native", context)
    .query("SELECT FROM event_store_events WHERE stream_id = $1", [streamOf("the longest")]);
  bench.compare.note("the longest", rows.length > 1 ? null : `is ${rows.length} events`);
}

/** What is no confirmation, and who may confirm. */
export async function asked(bench: Bench) {
  const { compare, fixture } = bench;
  await opened(bench);
  await sells(bench, "asked to buy");
  await sells(bench, "asked to buy too");
  const [one, two] = [recordOf("asked to buy"), recordOf("asked to buy too")];
  const usual = { recordIds: [one], attempt: attemptOf("asked to buy"), digest: "0".repeat(64) };
  const { recordIds, attempt, digest } = usual;
  for (const body of noObject) await refused(bench, `buying ${body}`, 400, invalid, post(bench, "buy", body));
  for (const [what, body] of [
    ["nothing", {}],
    ["no orders", { ...usual, recordIds: [] }],
    ["one twice", { ...usual, recordIds: [one, one] }],
    ["orders that are left out", { attempt, digest }],
    ["no attempt", { recordIds, digest }],
    ["null as its attempt", { ...usual, attempt: null }],
    ["another attempt", { ...usual, attempt: "1" }],
    ["no digest", { recordIds, attempt }],
    ["null as its digest", { ...usual, digest: null }],
    ["a short digest", { ...usual, digest: "0".repeat(63) }],
    ["a digest in capitals", { ...usual, digest: "A".repeat(64) }],
    ["more", { ...usual, later: true }],
    ["a page", { ...usual, cursor: "1" }],
    ["a weight of nothing", { ...usual, weights: { [one]: 0 } }],
    ["another service", { ...usual, services: { [one]: "Express" } }],
    ["null as another", { ...usual, another: null }],
    ["another for two", { ...usual, recordIds: [one, two], another: { reason: "replacement" } }],
  ] as const)
    await refused(bench, `buying with ${what}`, 400, invalid, post(bench, "buy", body));
  for (const name of ["no sale", "of a stranger", "that nobody has"])
    await refused(bench, `buying one ${name}`, 409, gone, post(bench, "buy", { ...usual, ...of(name) }));
  acted(bench, "what is no confirmation", {});

  for (const [who, caller] of Object.entries(fixture.callers)) {
    const no = refusal(caller, view) ?? refusal(caller, manage);
    const ask = post(bench, "buy", { ...usual, attempt: attemptOf(`bought by ${who}`) }, who as CallerName);
    const status = no ?? (await compare.ask(ask)).typescript.status;
    await compare.same(`buying by ${who}`, status, ask);
    if (no) await compare.same(`buying no JSON by ${who}`, no, post(bench, "buy", "{", who as CallerName));
  }

  await bench.restart({ EASYPOST_API_KEY: "" });
  await sells(bench, "bought without an account");
  const body = { ...usual, attempt: attemptOf("without an account"), ...of("bought without an account") };
  await compare.same("buying without an account", 409, post(bench, "buy", body), { relayed: true });
  await bench.restart();
  looked(bench);
}

/** Leaves nothing of a batch, where a host died or many came at once and both sides cannot be the same. */
export async function forgets(bench: Bench, names: readonly string[], orders: readonly string[]) {
  await everywhere(bench, `DELETE FROM ${operations} WHERE subject_id = ANY($1)`, [orders.map(recordOf)]);
  const streams = names.flatMap((name) => [streamOf(name), `fulfillment.channel-postage-review-${batchOf(name)}`]);
  for (const table of ["event_store_events", "event_store_streams"])
    await everywhere(bench, `DELETE FROM ${table} WHERE stream_id = ANY($1)`, [streams]);
}
const lapsesOn = async ({ databases }: Bench, side: Side, order: string) => {
  await databases
    .on(side, context)
    .query(`UPDATE ${operations} SET claim_expires_at = $2 WHERE subject_id = $1 AND claim_token IS NOT NULL`, [
      recordOf(order),
      ago(hour),
    ]);
};
/** A refusal that comes when its purchase is nobody's any more. */
export const tardy = (side: Side, order: string, bench: Bench): Script => ({
  look: { ...rated("4.64"), first: () => lapsesOn(bench, side, order) },
});
/** Whoever died had the purchase for a while. */
export const lapses = async (bench: Bench, order: string) => {
  for (const side of sides) await lapsesOn(bench, side, order);
};
export const statusOf = async (bench: Bench, order: string) => {
  const { rows } = await bench.databases
    .on("native", context)
    .query<{ status: string }>(`SELECT status FROM ${operations} WHERE subject_id = $1`, [recordOf(order)]);
  return rows.map(({ status }) => status).join() || null;
};

const inserted = (kind: string): Caught => ({
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.event_type = '${kind}'`,
});
export const updated = (when: string): Caught => ({ table: operations, on: `BEFORE UPDATE ON ${operations}`, when });
/** The same once everything of the transaction is there. */
export const committed = (write: Caught): Caught => ({
  ...write,
  kind: "CONSTRAINT",
  on: `${write.on.replace("BEFORE", "AFTER")} DEFERRABLE INITIALLY DEFERRED`,
});
export const shipped = updated("NEW.provider_shipment_id IS NOT NULL AND OLD.provider_shipment_id IS NULL");
export const invoking = updated("NEW.status = 'invoking' AND OLD.status = 'reserved'");
export const succeeded = updated("NEW.status = 'provider-succeeded' AND OLD.status = 'invoking'");
export const applied = updated("NEW.status = 'effect-applied' AND OLD.status = 'provider-succeeded'");
const kept = inserted("fulfillment.channel-postage-batch.confirmed");

/** The host dies at each step. Whoever asks again goes on from there, and no label is asked for twice. */
export async function cut(bench: Bench) {
  const { compare, carriers } = bench;
  await opened(bench);
  for (const [at, write, isStored, left, before, after, states] of [
    ["the confirmation", kept, false, null, {}, sale(1), "bought"],
    ["the confirmation's end", committed(kept), true, null, {}, sale(1), "bought"],
    ["the purchase", recorded, false, null, {}, sale(1), "bought"],
    ["the purchase's end", committed(recorded), true, "reserved", {}, sale(1), "bought"],
    ["the shipment", shipped, false, "reserved", { rate: 1 }, sale(1), "bought"],
    ["the shipment's end", committed(shipped), true, "reserved", { rate: 1 }, { look: 1, buy: 1 }, "bought"],
    ["the sale", invoking, false, "reserved", { rate: 1 }, { look: 1, buy: 1 }, "bought"],
    ["the sale's end", committed(invoking), true, "invoking", { rate: 1 }, {}, "checking"],
    ["the label", succeeded, false, "invoking", sale(1), {}, "checking"],
    ["the label's end", committed(succeeded), true, "provider-succeeded", sale(1), {}, "bought"],
    ["the last step", applied, false, "provider-succeeded", sale(1), {}, "bought"],
    ["the last step's end", committed(applied), true, "effect-applied", sale(1), {}, "bought"],
  ] as const satisfies readonly (readonly [string, Caught, boolean, string | null, Acts, Acts, string])[]) {
    const [name, order] = [`cut at ${at}`, `is cut at ${at}`];
    await sells(bench, order);
    const ask = (await reviews(bench, name, of(order), 1))("native");
    await strike(bench, context, name, ask, write, isStored);
    acting(bench, name, "native", carriers!.native.asked(), before);
    const status = await statusOf(bench, order);
    compare.note(name, status === left ? null : `is ${status}`);
    // Whoever died has it for a while, and nobody goes on until then. A purchase that was only recorded is free.
    if (left !== null && at !== "the purchase's end") {
      await compare.alone(`${name}, too early`, "native", ask, "front", 200);
      acting(bench, `${name}, too early`, "native", carriers!.native.asked(), {});
    }
    await lapses(bench, order);
    await goesOn(bench, name, ask, states, after);
    await forgets(bench, [name], [order]);
  }
}
/** The first request that comes later goes on from where it was, and those after it do nothing. */
export async function goesOn(bench: Bench, name: string, ask: Ask, states: string, acts: Acts) {
  for (const [n, door] of (["front", ...doors] as const).entries()) {
    const answer = await bench.compare.alone(`${name}, again`, "native", ask, door, 200);
    const is = statesOf(answer);
    bench.compare.note(`${name}, again`, is === states ? null : `is ${is} the ${n + 1}. time`);
    acting(bench, `${name}, again`, "native", bench.carriers!.native.asked(), n === 0 ? acts : {});
  }
}

export const many = (ask: (n: number) => Ask) => Array.from({ length: crowded }, (_, n) => ask(n));
/** Many confirm one review, or one order in two reviews, half of them at either host. One label is bought. */
export async function crowd(bench: Bench) {
  const { carriers } = bench;
  await opened(bench);
  for (const round of [1, 2, 3]) {
    const names = [1, 2, 3].map((n) => `crowd ${round}, ${n}`);
    for (const name of names) await sells(bench, name);
    const once = `a crowd, ${round}`;
    const ask = (await reviews(bench, once, of(...names), names.length))("native");
    await atOnce(
      bench,
      once,
      // One that is still reviewing them when another one buys them goes on with those purchases.
      [200],
      many(() => ask),
    );
    acting(bench, once, "native", carriers!.native.asked(), sale(names.length));
    await goesOn(bench, once, ask, "bought,bought,bought", {});
    await forgets(bench, [once], names);

    const order = `twice confirmed ${round}`;
    await sells(bench, order);
    const both = [`one of two, ${round}`, `the other of two, ${round}`] as const;
    const [left, right] = [await reviews(bench, both[0], of(order), 1), await reviews(bench, both[1], of(order), 1)];
    // Whoever comes later may find that its order gets no label any more.
    await atOnce(
      bench,
      order,
      [200, 409],
      many((n) => (n % 4 < 2 ? left : right)("native")),
    );
    acting(bench, order, "native", carriers!.native.asked(), sale(1));
    await forgets(bench, both, [order]);
  }
}

const { funded, posted, held: spent } = walletOf(seller);
/** The price of a label is held before it is bought, charged once, and returned where nothing was bought. */
export async function paid(bench: Bench) {
  const { compare, databases } = bench;
  await opened(bench);
  // Money that was added just now pays for none.
  await pays(bench, [posted("led_buys_1", "credit", "5.00"), funded("wfp_waits", "300.00", ago(hour))]);
  const one = async (name: string, record?: Data) => {
    await sells(bench, name, record);
    return of(name);
  };
  // The wallet pays for one of two, and the seller was told so.
  const [first, second] = ["paid for first", "paid for second"];
  for (const name of [first, second]) await sells(bench, name);
  const part = "a wallet for one of two";
  const ask = await reviews(bench, part, of(first, second), 2);
  const states = statesOf((await compare.same(part, 200, ask)).native);
  compare.note(part, states.split(",").filter((state) => state === "bought").length === 1 ? null : `is ${states}`);
  acted(bench, part, sale(1));
  await again(bench, part, ask, states);

  // What was added long enough ago pays first.
  await pays(bench, [posted("led_buys_2", "credit", "200.00"), funded("wfp_settled", "2.00")]);
  await buying(bench, "a wallet for all", await one("paid for alone"), {
    prices: 1,
    states: "bought",
    acts: sale(1),
  });
  for (const [name, script, states, acts, record] of [
    ["money for a price that rose", { look: rated("4.64") }, notBought, declined],
    ["money for a shipment that is refused", { rate: refusing(422) }, notBought, { rate: 1 }],
    ["money for a sale that is lost", { buy: { hangsUp: true } }, "checking", sale(1)],
    ["money for a price that fell", { look: rated("4.00") }, "bought", sale(1)],
    ["money without insurance", { buy: { more: { insurance: null } } }, notBought, unused, insured],
  ] as const satisfies readonly (readonly [string, Script, string, Acts, Data?])[]) {
    const ask = await reviews(bench, name, await one(`is ${name}`, record), 1);
    says(bench, script);
    await confirms(bench, name, ask, states, acts);
    says(bench);
    await again(bench, name, ask, states);
  }

  // The native host answers any request within 30 seconds, waits as long for a sale and then leaves the purchase
  // unknown. The TypeScript API waits for as long as it takes, so there the answer is lost. The label is sold either
  // way, and a check finds it. What was held for it pays for it, once.
  const tardy = "money for a sale told too late";
  const slowly = await reviews(bench, tardy, await one(`is ${tardy}`), 1);
  let ended = () => {};
  const saleOver = new Promise<void>((resolve) => (ended = resolve));
  bench.carriers!.typescript.says({ buy: { hangsUp: true } });
  bench.carriers!.native.says({
    buy: { first: () => new Promise((resolve) => setTimeout(() => (resolve(), ended()), 32_000)) },
  });
  const [lost] = await Promise.all([
    compare.alone(tardy, "typescript", slowly("typescript"), "front", 200),
    compare.alone(tardy, "native", slowly("native"), "front", 503),
  ]);
  compare.note(tardy, statesOf(lost) === "checking" ? null : `is ${statesOf(lost)}`);
  await saleOver;
  acted(bench, tardy, sale(1));
  await confirms(bench, `${tardy}, again`, slowly, "checking", {});
  says(bench);
  const check = post(bench, "check", { attempt: attemptOf(tardy), recordId: recordOf(`is ${tardy}`) });
  await confirms(bench, `check of ${tardy}`, () => check, "bought", { look: 1 });
  await again(bench, tardy, slowly, "bought");

  // Nobody can read the wallet, so its label is not bought, and the purchase ends once it can be read.
  const blind = await confirmed(bench, "a wallet nobody reads", await one("with a wallet nobody reads"), 1);
  const renames = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "settlement").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await renames("event_store_events", "parity_away");
  await compare.same("a wallet nobody reads", 200, blind);
  acted(bench, "a wallet nobody reads", {});
  await renames("parity_away", "event_store_events");
  await confirms(bench, "a wallet somebody reads", blind, notBought, {});

  // The money went elsewhere after the confirmation.
  const late = await confirmed(bench, "money that is gone", await one("without money by then"), 1);
  await pays(bench, [spent("hold_buys", "500.00")]);
  await confirms(bench, "money that is gone", late, notBought, {});
  await again(bench, "money that is gone", late, notBought);
  await pays(bench, [posted("led_buys_3", "credit", "900.00")]);
}

/** How often a purchase was taken up differs where a host died or many came at once. */
export const settled = (bench: Bench, order: string) =>
  everywhere(bench, `UPDATE ${operations} SET lifecycle_generation = 0 WHERE subject_id = $1`, [recordOf(order)]);
export const holds = inserted("settlement.wallet.spend-hold-placed");
export const charges = inserted("settlement.wallet.ledger-entry-posted");
/** The host dies while the money is held or charged. It is held once and charged once. */
export async function paidCut(bench: Bench) {
  const { compare, carriers } = bench;
  await opened(bench);
  await pays(bench, [posted("led_cuts", "credit", "100.00")]);
  for (const [at, write, isStored, left, before, after] of [
    ["the hold", holds, false, "reserved", {}, sale(1)],
    ["the hold's end", committed(holds), true, "reserved", {}, sale(1)],
    ["the charge", charges, false, "provider-succeeded", sale(1), {}],
    ["the charge's end", committed(charges), true, "provider-succeeded", sale(1), {}],
  ] as const satisfies readonly (readonly [string, Caught, boolean, string, Acts, Acts])[]) {
    const [name, order] = [`money cut at ${at}`, `is money cut at ${at}`];
    await sells(bench, order);
    const ask = await reviews(bench, name, of(order), 1);
    await strike(bench, "settlement", name, ask("native"), write, isStored);
    acting(bench, name, "native", carriers!.native.asked(), before);
    const status = await statusOf(bench, order);
    compare.note(name, status === left ? null : `is ${status}`);
    await lapses(bench, order);
    await goesOn(bench, name, ask("native"), "bought", after);
    await compare.alone(`${name}, on the other side`, "typescript", ask("typescript"), "front", 200);
    looked(bench);
    await settled(bench, order);
  }
}

/** One label many times at once, whose price is held and charged once. */
export async function paidAtOnce(bench: Bench) {
  const { compare, carriers } = bench;
  await opened(bench);
  await pays(bench, [posted("led_crowds", "credit", "100.00")]);
  for (const round of [1, 2, 3]) {
    const [name, order] = [`money at once, ${round}`, `paid at once, ${round}`];
    await sells(bench, order);
    const ask = await reviews(bench, name, of(order), 1);
    await atOnce(
      bench,
      name,
      [200],
      many(() => ask("native")),
    );
    acting(bench, name, "native", carriers!.native.asked(), sale(1));
    await goesOn(bench, name, ask("native"), "bought", {});
    await compare.alone(`${name}, on the other side`, "typescript", ask("typescript"), "front", 200);
    looked(bench);
    await settled(bench, order);
  }
}

/** With a real account nothing is bought where labels are not sold. */
export async function unsold(bench: Bench) {
  await opened(bench);
  await pays(bench, [posted("led_unsold", "credit", "100.00")]);
  const name = "not to be bought here";
  await sells(bench, name);
  const ask = await reviews(bench, name, of(name), 0);
  const { native } = await bench.compare.same(name, 409, ask);
  expects(bench, name, codeOf(native), "cannot_buy");
  acted(bench, name, {});
}

/** Everything stored is the same on both sides, no label was asked for twice, and no address is told to others. */
export const stored = (bench: Bench) => keeps(bench, "buy");
/** The same where this was the way to buy. */
export async function keeps({ compare, databases, hosts, carriers, fixture }: Bench, way: string) {
  const events = "to_jsonb(row) - 'global_position'";
  // The prices of an event are in the order they came.
  const quotes = `${events} || CASE WHEN event_type = 'fulfillment.channel-postage-review.quoted' THEN jsonb_build_object('payload',
    payload || jsonb_build_object('quotes', (SELECT jsonb_agg(one ORDER BY one->>'key') FROM jsonb_array_elements(payload->'quotes') one)))
    ELSE '{}'::jsonb END`;
  // Where a host died, or of many requests at once, one confirms the purchase and another may be the one that pays.
  const money = `${events} || CASE WHEN stream_version > (SELECT min(paid.stream_version) FROM event_store_events paid
      WHERE paid.stream_id = row.stream_id AND paid.payload::text ~ '"led_(cuts|crowds|returned_once)"')
    THEN '{"trace_id":null,"span_id":null,"parent_span_id":null}'::jsonb ELSE '{}'::jsonb END`;
  // The keys of a void are made of its purchase's id, which each side draws on its own.
  const voids = `encode(sha256(convert_to(E'channel-postage-void/v1\\n' || (request_json->>'purchaseOperationId'), 'UTF8')), 'hex')`;
  const sent = `'cs_ful_' || translate(rtrim(encode(sha256(convert_to(E'postage-provider/v1\\n' || key_digest, 'UTF8')), 'base64'), '='), '+/', '-_')`;
  const operation = `to_jsonb(row) - '{claim_token,claim_expires_at}'::text[] || jsonb_build_object('is_claimed', claim_token IS NOT NULL)
    || CASE WHEN operation_kind = 'void-label' THEN jsonb_build_object('key_digest', key_digest = ${voids},
      'request_hash', request_hash = ${voids}, 'operation_key', replace(operation_key, ${voids}, 'its key'),
      'idempotency_key', idempotency_key = ${sent}, 'provider_idempotency_key', provider_idempotency_key = ${sent})
    ELSE '{}'::jsonb END`;
  for (const [in_, table, key, row] of [
    [context, "event_store_events", "stream_id, stream_version", quotes],
    [context, "event_store_streams", "stream_id", "to_jsonb(row)"],
    // Many of one subject were stored in the same moment.
    [
      context,
      operations,
      "subject_id, operation_kind, CASE WHEN operation_kind = 'void-label' THEN NULL ELSE operation_key END, created_at",
      operation,
    ],
    ["settlement", "event_store_events", "stream_id, stream_version", money],
    ["settlement", "event_store_streams", "stream_id", "to_jsonb(row)"],
  ] as const) {
    const text = `SELECT (${row})::text AS row FROM ${table} row ORDER BY ${key}`;
    await compare.rows(`${in_}: ${table}`, (side: Side) => databases.on(side, in_), text);
  }
  for (const side of sides) {
    const { twice, strangers } = carriers![side];
    compare.note(`the ${side} carrier`, twice.length ? `was to sell again: ${twice.join()}` : null);
    compare.note(`the ${side} carrier`, strangers.length ? "was asked without the key" : null);
    const { rows } = await databases.on(side, context).query<{ text: string }>(
      `SELECT concat_ws(' ', (SELECT string_agg(payload::text, ' ') FROM event_store_events
          WHERE stream_id LIKE 'fulfillment.channel-postage-%'), (SELECT string_agg(request_json::text, ' ') FROM ${operations})) AS text`,
    );
    const text = rows[0]!.text;
    for (const [n, word] of [addressWords, "Main St", "Side St", "Shared St", "Austin", "Dallas"].entries())
      compare.note(`what ${side} keeps`, text.includes(word) ? `holds address ${n}` : null);
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), `/api/marketplace/account/sales/channel-postage/${way}`],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const [n, secret] of [...fixture.secrets, seller, addressWords, "Main St", "Side St", "Shared St"].entries())
      compare.note(name, text.includes(secret) ? `hold secret ${n}` : null);
  }
}
