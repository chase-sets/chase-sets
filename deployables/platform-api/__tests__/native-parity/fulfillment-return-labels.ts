import { createHash } from "node:crypto";
import { atOnce, type Bench } from "./bench";
import { accounts, insert, refusal, type CallerName } from "./callers";
import type { Script } from "./carrier";
import { strike, type Caught } from "./collections-failures";
import type { Answer, Ask } from "./compare";
import { sides, type Side } from "./databases";
import { everywhere, noObject, refused } from "./fulfillment-choices";
import { inputsOf, parcel, shop } from "./fulfillment-documents";
import { addressWords, type Data } from "./fulfillment-histories";
import { attemptOf } from "./fulfillment-parcels";
import { did, places, recordOf, unlinked } from "./fulfillment-picked";
import { pays } from "./fulfillment-postage";
import { buys, expects, looked, opened, planned, says } from "./fulfillment-previews";
import { fixed } from "./fulfillment-ship-to";
import {
  acted,
  acting,
  applied,
  charges,
  codeOf,
  committed,
  free,
  held,
  holds,
  invoking,
  keeps,
  lapsed,
  lapses,
  many,
  operations,
  rated,
  recorded,
  refusing,
  sale,
  sells,
  settled,
  shipped,
  statusOf,
  succeeded,
  tardy,
  type Acts,
  type Confirms,
} from "./fulfillment-purchases";
import { begun, ends, everyHoldEnds, expires, failed, finds, givesUp, lost, refunding } from "./fulfillment-voids";
import { walletOf } from "./settlement-wallets";
import { ago, hour, minute } from "./times";

const context = "fulfillment";
/** Whose orders these are. */
const buyer: CallerName = "recovery";
const seller = accounts.recovery;
const [view, manage] = ["fulfillment.view", "fulfillment.manage"] as const;
const [invalid, gone] = ["validation_failed", "selection_unavailable"] as const;
const doors = ["front", "back"] as const;
const nowhere = "0".repeat(64);
const sha = (parts: unknown) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

const steps = ["", "/find", "/review", "/buy", "/check", "/void"] as const;
type Step = (typeof steps)[number];
const post = ({ at }: Bench, step: Step, body: unknown, caller: CallerName = buyer): Ask =>
  at(`/account/sales/channel-postage/return-label${step}`, caller, { method: "POST", body });
const read = (bench: Bench, order: string) => post(bench, "", { recordId: recordOf(order) });

type Returns = Readonly<{
  labels: readonly Readonly<{ id: string; state: string; labelUrl?: string; canVoid?: true }>[];
  blocked?: Readonly<{ code: string }>;
  notBought?: Readonly<{ reason: string }>;
}>;
/** How the return labels of an order stand, whether one was not bought, and what is in the way of another. */
function standOf(answer: Answer) {
  if (answer.status !== 200) return `${answer.status} ${codeOf(answer)}`;
  const { labels, notBought, blocked } = answer.json<Returns>();
  const rest = [notBought && "not bought", blocked?.code].filter((word) => word !== undefined);
  return [...labels.map(({ state }) => state), ...rest].join();
}
const [bought, checking, notBought] = ["bought,exists", "checking,busy", "not bought"] as const;
const [waits, done] = ["voiding,voiding", "409 not_voidable"] as const;

/** Both sides tell the same, and each asked its carrier that often. Without `states` they only are the same. */
async function does(bench: Bench, name: string, ask: Ask | Confirms, states: string | null, acts: Acts = {}) {
  const status = Number(/^4\d\d/u.exec(states ?? "")?.[0] ?? 200);
  const answers = await bench.compare.same(name, status, ask);
  for (const side of sides) {
    const is = standOf(answers[side]);
    bench.compare.note(name, states === null || is === states ? null : `is ${is} at ${side}, not ${states}`);
  }
  acted(bench, name, acts);
  return answers;
}
/** A request that is sent again changes nothing, at either host. */
async function again(bench: Bench, name: string, ask: Ask | Confirms, order: string, states: string) {
  await does(bench, `${name}, again`, ask, states);
  for (const door of doors) await bench.compare.same(`${name}, again at the ${door}`, 200, ask, { door });
  for (const door of doors) await bench.compare.same(`${name}, as it is told`, 200, read(bench, order), { door });
  acted(bench, `${name}, again`, {});
}

let people = 7_000;
/** Somebody who sends a parcel back. The carrier calls it by the number of their name. */
function sender() {
  people += 1;
  return { ...fixed, name: `Ada ${addressWords} ${people}`, line1: `${people} Main St` };
}
type Sender = ReturnType<typeof sender>;
const then = [did("label-attached"), did("dispatched")];
/** An order that was sent, and whoever sends it back. */
async function sends(bench: Bench, name: string, record: Data = {}) {
  await sells(bench, name, record, { then });
  return sender();
}

/** What the usual parcel costs. */
const price = 463;
/**
 * Reviews a return and says what confirms it. Each side draws the ids of the labels an order had, and the digest of a
 * review is made of them, so it is worked out here for each.
 */
async function reviews(bench: Bench, name: string, order: string, from: Sender): Promise<Confirms> {
  const { compare } = bench;
  looked(bench);
  const recordId = recordOf(order);
  const stands = await compare.same(`${name}, before`, 200, read(bench, order));
  const inputs = inputsOf(shop, { ...from, country: "US" });
  const made = (side: Side) => {
    const ids = stands[side].json<Returns>().labels.map(({ id }) => id);
    const basis = sha(["channel-return-label-basis/v1", ids.sort()]);
    return { basis, digest: sha(["channel-return-label-review/v1", recordId, inputs, price, "USD", basis]) };
  };
  const right = { typescript: made("typescript"), native: made("native") };
  compare.twins.pair(right.typescript.basis, right.native.basis);
  compare.twins.pair(right.typescript.digest, right.native.digest);
  const answers = await compare.same(`${name}, reviewed`, 200, post(bench, "/review", { recordId, from }));
  for (const side of sides)
    expects(bench, `the review of ${name} by ${side}`, answers[side].json<Data>().digest, right[side].digest);
  acted(bench, `${name}, reviewed`, { rate: 1 });
  return (side) => {
    const { digest } = right[side];
    return post(bench, "/buy", { recordId, attempt: attemptOf(name), digest, amountCents: price, from });
  };
}
/** The same confirmation with another part. */
const but =
  (bench: Bench, ask: Confirms, change: Data): Confirms =>
  (side) =>
    post(bench, "/buy", { ...(ask(side).body as Data), ...change });

/** Asks about the last return label of an order, as each side named it. */
async function named(bench: Bench, order: string) {
  const answers = await bench.compare.same(`${order}, as it stands`, 200, read(bench, order));
  const id = (side: Side) => answers[side].json<Returns>().labels.at(-1)?.id;
  const ids = { typescript: id("typescript"), native: id("native") };
  return (step: Step): Confirms =>
    (side) =>
      post(bench, step, { recordId: recordOf(order), id: ids[side] });
}
/** An order whose return label is bought by a confirmation of the same name. */
async function labelled(bench: Bench, name: string) {
  const ask = await reviews(bench, name, name, await sends(bench, name));
  await does(bench, name, ask, bought, sale(1));
  return { ask, about: await named(bench, name) };
}
/** An order whose return label may have been bought. */
async function unknown(bench: Bench, name: string, buy: Script["buy"]) {
  const ask = await reviews(bench, name, name, await sends(bench, name));
  says(bench, { buy });
  await does(bench, name, ask, checking, sale(1));
  says(bench);
  return { ask, about: await named(bench, name) };
}

/** What is bought, as it was reviewed, once. */
export async function buying(bench: Bench) {
  await opened(bench);
  const name = "comes back";
  const from = await sends(bench, name);
  const ask = await reviews(bench, name, name, from);
  await does(bench, name, ask, bought, sale(1));
  await again(bench, name, ask, name, bought);

  // It has one, so there is no other, and none is reviewed.
  const recordId = recordOf(name);
  await refused(bench, "a second review", 409, "return_blocked", post(bench, "/review", { recordId, from }));
  await does(bench, "a second one", but(bench, ask, { attempt: attemptOf("another") }), "409 return_blocked");
  // An attempt names one confirmation. Whatever else it says buys nothing, and nor does it for another order.
  const others = [
    ["another price", { amountCents: price + 1 }],
    ["another digest", { digest: nowhere }],
    ["another sender", { from: sender() }],
  ] as const;
  for (const [what, change] of others) await does(bench, `the attempt with ${what}`, but(bench, ask, change), bought);
  await sends(bench, "comes back too");
  const other = but(bench, ask, { recordId: recordOf("comes back too") });
  await does(bench, "the attempt for another order", other, `409 ${gone}`);

  // What was not reviewed is not bought, and nothing of it is stored.
  const changed = "comes back changed";
  const back = await sends(bench, changed);
  const right = await reviews(bench, changed, changed, back);
  for (const [what, change] of others)
    await does(bench, `a confirmation with ${what}`, but(bench, right, change), "409 cannot_buy");
  await does(bench, `${changed}, before it is bought`, read(bench, changed), "");
  // An address is the same however it is typed.
  const typed = { ...back, state: back.state.toLowerCase(), city: ` ${back.city}  ` };
  await does(bench, changed, but(bench, right, { from: typed }), bought, sale(1));

  // A letter comes back as a parcel, and a box as it was.
  for (const [what, box] of Object.entries({
    "a letter": { ...parcel, mailpieceClass: "letter", weightOunces: 1.2, heightInches: 0.1, widthInches: 3.5 },
    "a box": { ...parcel, lengthInches: 12, widthInches: 9.5, heightInches: 4, weightOunces: 40 },
    "all that USPS takes": { ...parcel, weightOunces: 1_120 },
  })) {
    const review = { from: await sends(bench, what, planned(box)), recordId: recordOf(what) };
    const { native } = await bench.compare.same(`${what}, reviewed`, 200, post(bench, "/review", review));
    const { digest, amountCents } = native.json<Data>();
    acted(bench, `${what}, reviewed`, { rate: 1 });
    const confirms = post(bench, "/buy", { ...review, digest, amountCents, attempt: attemptOf(what) });
    await does(bench, what, confirms, bought, sale(1));
  }
}

/** Whether there is a return to buy a label for. */
export async function blocked(bench: Bench) {
  await opened(bench);
  const { compare, databases } = bench;
  const cannot = async (name: string, states: string, code = "return_blocked") => {
    await does(bench, `a return of ${name}`, read(bench, name), states);
    const [recordId, from] = [recordOf(name), sender()];
    await refused(bench, `a review of ${name}`, 409, code, post(bench, "/review", { recordId, from }));
    const whole = { recordId, attempt: attemptOf(name), digest: nowhere, amountCents: 1, from };
    await compare.same(`a purchase of ${name}`, 409, post(bench, "/buy", whole));
    acted(bench, name, {});
  };
  await sells(bench, "never sent");
  await cannot("never sent", "not-shipped");
  for (const [name, record] of Object.entries({
    "sent without a plan": { packagePlan: { packageCount: 0, packages: [] } },
    "sent in two packages": { packagePlan: { packageCount: 2, packages: [parcel, { ...parcel, packageId: "b" }] } },
  })) {
    await sends(bench, name, record);
    await cannot(name, "package");
  }
  // Only its review looks at what it weighs.
  await sends(bench, "too heavy", planned({ ...parcel, weightOunces: 1_120.5 }));
  await cannot("too heavy", "");
  let cards = 20_000;
  for (const [name, at] of [
    ["from nowhere known", ["nine"]],
    ["from a place without a name", ["nameless"]],
    ["from somebody else's place", ["foreign"]],
    ["from two places", ["ten", "nine"]],
  ] as const) {
    const lines = at.map((place) => unlinked((cards += 1), { at: place }));
    await sells(bench, name, {}, { then, lines });
    await cannot(name, "ship-from");
  }
  // Two places at one address are one, and an address that lacks a part is none.
  const moves = async (address: Data) => {
    for (const side of sides)
      await databases
        .on(side, "inventory")
        .query("UPDATE inventory_storage_locations SET ship_from_address = $2 WHERE storage_location_id = $1", [
          places.nine,
          JSON.stringify(address),
        ]);
  };
  await moves(shop);
  await does(bench, "from two places at one address", read(bench, "from two places"), "");
  await moves({ ...shop, line2: null });
  await cannot("from two places", "ship-from");
  await moves({ ...shop, city: " " });
  await cannot("from nowhere known", "ship-from");
  await moves({});

  // A label of the order itself is enough with a test account, and is no label of a return.
  await sells(bench, "with a test label");
  await buys(bench, "a test label", "with a test label");
  const ask = await reviews(bench, "with a test label", "with a test label", sender());
  await does(bench, "with a test label", ask, bought, sale(1));

  const missing = `409 ${gone}`;
  for (const name of ["of a stranger", "cancelled", "that nobody has"]) await cannot(name, missing, gone);
  for (const step of ["/check", "/void"] as const) {
    const id = `pop_${"0".repeat(36)}`;
    for (const name of ["of a stranger", "with a test label"])
      await does(bench, `${step} of ${name}`, post(bench, step, { recordId: recordOf(name), id }), missing);
  }
}

/** The seller's shipped orders with one number. */
export async function found(bench: Bench) {
  await opened(bench);
  const { compare, databases } = bench;
  const [first, two, later, hidden] = ["found", "found with another", "found later", "found, and hidden"] as const;
  for (const name of [first, two, later, hidden]) await sends(bench, name);
  const page = async (id: string, sentAt: string | null, change: Data, ...members: readonly Data[]) => {
    for (const side of sides)
      await insert(databases.on(side, context), "fulfillment_channel_package_pages", {
        package_id: id,
        batch_id: "a batch",
        purchase_record_id: members[0]!.recordId,
        tenant_id: "tnt_identity",
        seller_account_id: seller,
        package_version: 2,
        packing: "packed",
        dispatched_at: sentAt,
        members,
        updated_at: ago(minute),
        ...change,
      });
  };
  const member = (name: string, reference = name) => ({ recordId: recordOf(name), externalOrderReference: reference });
  await page("one", ago(2 * hour), {}, member(first));
  await page("one again", ago(hour), {}, member(first), member(two));
  await page("one more", ago(3 * hour), {}, member(later, first));
  await page("not sent", null, {}, member(hidden));
  await page("another's", ago(hour), { seller_account_id: accounts.stranger }, member(hidden));
  await page("of nobody", ago(hour), {}, member("that nobody has", hidden), member("of a stranger", hidden));
  for (const [typed, right] of [
    [first, [first, later]],
    [`\u00a0 ${first}\n`, [first, later]],
    [two, [two]],
    [hidden, []],
    ["Found", []],
    ["nobody's number", []],
  ] as const) {
    const name = `finds ${JSON.stringify(typed)}`;
    const { native } = await compare.same(name, 200, post(bench, "/find", { externalOrderReference: typed }));
    const { orders } = native.json<Readonly<{ orders: readonly Readonly<{ recordId: string }>[] }>>();
    const ids = orders.map(({ recordId }) => recordId);
    expects(bench, name, ids, right.map(recordOf));
  }
  acted(bench, "what is found", {});
}

/** Leaves the purchase of a confirmation as an earlier request may have. */
async function stands(bench: Bench, attempt: string, change: Data) {
  const all = Object.entries({ closed_reason: null, completed_at: null, provider_invoked: false, ...change });
  await everywhere(
    bench,
    `UPDATE ${operations} SET ${all.map(([column], n) => `${column} = $${n + 2}`).join(", ")} WHERE key_digest = $1`,
    [sha(["channel-return-label/v1", seller, attemptOf(attempt)]), ...all.map(([, value]) => value)],
  );
}

/** A purchase in every state, whoever has it: how it is told, and what becomes of it when it is asked for again. */
export async function standing(bench: Bench) {
  await opened(bench);
  const nothing = { provider_label_id: null, tracking_identifier: null, provider_result_json: null };
  const [busy, missing, look] = ["buying,busy", `409 ${gone}`, { look: 1 }] as const;
  const old = { created_at: ago(16 * minute) };
  // What it is, how it is told, and what a purchase and a check make of it.
  const all = [
    ["bought", { status: "effect-applied", ...free }, bought, [bought], [bought]],
    ["paid for", { status: "provider-succeeded", ...free }, checking, [bought], [bought]],
    ["paid for, by one that is gone", { status: "provider-succeeded", ...lapsed }, checking, [bought], [bought]],
    ["paid for, by another", { status: "provider-succeeded", ...held }, busy, [null], [busy]],
    ["being bought", { status: "invoking", ...held }, busy, [busy], [busy]],
    ["being bought for too long", { status: "invoking", ...lapsed }, checking, [checking], [bought, look]],
    ["perhaps bought", { status: "ambiguous", ...free }, checking, [checking], [bought, look]],
    ["perhaps, by one that is gone", { status: "ambiguous", ...lapsed }, checking, [checking], [bought, look]],
    ["perhaps bought, by another", { status: "ambiguous", ...held }, checking, [checking], [checking]],
    ["recorded, by another", { status: "reserved", ...nothing, ...held }, busy, [busy], [busy]],
    // Its shipment is there, and has the label already.
    ["recorded", { status: "reserved", ...nothing, ...free }, checking, [bought, look], [notBought]],
    [
      "recorded, by one that is gone",
      { status: "reserved", ...nothing, ...lapsed },
      checking,
      [bought, look],
      [notBought],
    ],
    [
      "closing",
      { status: "reserved", closed_reason: "rate-changed", ...nothing, ...free },
      checking,
      [notBought],
      [notBought],
    ],
    ["recorded too long ago", { status: "reserved", ...old, ...nothing, ...free }, checking, [notBought], [notBought]],
    [
      "closed",
      { status: "failed-safe", closed_reason: "rate-changed", ...nothing, ...free },
      "",
      [notBought],
      [missing],
    ],
  ] as const satisfies readonly (readonly [
    string,
    Data,
    string,
    readonly [string | null, Acts?],
    readonly [string | null, Acts?],
  ])[];
  for (const step of ["/buy", "/check"] as const) {
    const name = `stands for ${step}`;
    const { ask, about } = await labelled(bench, name);
    for (const [state, change, is, buy, check] of all) {
      const what = `${step} of one that is ${state}`;
      const [states, acts] = step === "/buy" ? buy : check;
      await stands(bench, name, change);
      await does(bench, `${what}, before`, read(bench, name), is);
      await does(bench, what, step === "/buy" ? ask : about(step), states, acts);
      await does(bench, `${what}, after`, read(bench, name), null);
    }
  }
}

/** What the carrier may say when it is asked for one, and what a check makes of it then. It never sells it twice. */
export async function answered(bench: Bench) {
  await opened(bench);
  const declined: Acts = { rate: 1, look: 1 };
  for (const [name, script, states, acts] of [
    ["a price that rose", { look: rated("4.64") }, notBought, declined],
    ["a price that rose for too long", tardy, notBought, declined],
    ["a price that fell", { look: rated("4.00") }, bought, sale(1)],
    ["a price in euros", { look: rated("4.63", "EUR") }, notBought, declined],
    ["no such service", { look: { more: { rates: [] } } }, notBought, declined],
    ["a look in another mode", { look: { more: { mode: "production" } } }, notBought, declined],
    ["a look that fails", { look: failed }, checking, declined],
    ["a look that is lost", { look: lost }, checking, declined],
    ["a shipment that is refused", { rate: refusing(422) }, notBought, { rate: 1 }],
    ["a shipment that is lost", { rate: lost }, notBought, { rate: 1 }],
    ["a shipment in another mode", { rate: { more: { mode: "production" } } }, notBought, { rate: 1 }],
    ["a shipment without rates", { rate: { more: { rates: [] } } }, notBought, { rate: 1 }],
    ["a sale that is refused", { buy: refusing(402) }, checking, sale(1)],
    ["a sale nobody can read", { buy: { body: "{" } }, checking, sale(1)],
    ["a sale of another shipment", { buy: { more: { id: "eps_other" } } }, checking, sale(1)],
    ["a label without a number", { buy: { more: { tracking_code: null } } }, bought, sale(1)],
    ["a label without a document", { buy: { more: { postage_label: { id: "pl_1" } } } }, bought, sale(1)],
  ] as const satisfies readonly (readonly [string, Script | typeof tardy, string, Acts])[]) {
    const order = `returns ${name}`;
    const ask = await reviews(bench, name, order, await sends(bench, order));
    for (const side of sides)
      bench.carriers![side].says(typeof script === "function" ? script(side, order, bench) : script);
    await does(bench, name, ask, states, acts);
    says(bench);
    await again(bench, name, ask, order, states);
  }

  const refund = (refund_status: string) => ({ more: { refund_status } });
  const [look, twice] = [{ look: 1 }, { look: 2, buy: 1 }] as const;
  // What is not known after a check can be found out by the next one.
  for (const [name, buy, script, states, acts, next] of [
    ["one that was sold", lost, {}, bought, look, {}],
    ["one that was not sold", failed, {}, bought, twice, {}],
    ["one that is not sold again", failed, { buy: failed }, checking, twice, twice],
    ["one that is lost again", failed, { buy: lost }, checking, twice, look],
    ["one whose price rose", failed, { look: rated("5.00") }, checking, { look: 2 }, twice],
    ["one whose look fails", lost, { look: failed }, checking, look, look],
    ["one of another shipment", lost, { look: { more: { id: "eps_other" } } }, checking, look, look],
    ["one whose refund was refused", lost, { look: refund("rejected") }, bought, look, {}],
    ["one whose refund waits", lost, { look: refund("submitted") }, checking, look, look],
    ["one that is refunded", lost, { look: refund("refunded") }, notBought, look, null],
  ] as const satisfies readonly (readonly [string, Script["buy"], Script, string, Acts, Acts | null])[]) {
    const { about } = await unknown(bench, `return: ${name}`, buy);
    says(bench, script);
    await does(bench, `check of ${name}`, about("/check"), states, acts);
    says(bench);
    const after = next === null ? `409 ${gone}` : bought;
    await does(bench, `check of ${name}, by now`, about("/check"), after, next ?? {});
  }
}

/** One that goes back to the carrier, with what the carrier says to it. Its order can have a new one from then on. */
export async function voided(bench: Bench) {
  await opened(bench);
  const refund = (refund_status: string) => ({ more: { refund_status } });
  const more = { look: 2, refund: 1 };
  for (const [name, script, states, acts, next] of [
    ["a return label", {}, "voided", refunding],
    ["a return label that is refunded at once", { refund: refund("refunded") }, "voided", refunding],
    ["a return label nobody refunds", { refund: refund("rejected") }, "voided", refunding],
    ["a return label that was refunded", { look: refund("refunded") }, "voided", { look: 1 }],
    ["a return label it takes no request for", { refund: { status: 422, body: {} } }, "voided", more],
    ["a return label whose refund fails", { refund: failed }, waits, more, refunding],
    // It was asked for, although nobody heard the answer. Whoever asks again looks first, and asks for no other.
    ["a return label whose refund is lost", { refund: lost }, waits, refunding, { look: 1 }],
    ["a return label whose look fails", { look: failed }, waits, { look: 1 }, refunding],
  ] as const satisfies readonly (readonly [string, Script, string, Acts, Acts?])[]) {
    const { ask, about } = await labelled(bench, name);
    says(bench, script);
    await does(bench, `void of ${name}`, about("/void"), states, acts);
    says(bench);
    if (next) {
      await does(bench, `check of ${name}, meanwhile`, about("/check"), waits);
      await does(bench, `void of ${name}, once more`, about("/void"), "voided", next);
    }
    await does(bench, `void of ${name}, again`, about("/void"), done);
    await does(bench, `check of ${name}`, about("/check"), "voided");
    // The confirmation that bought it is over.
    await does(bench, `${name}, confirmed again`, ask, "voided");
    const anew = `${name}, anew`;
    const newer = await reviews(bench, anew, name, sender());
    await does(bench, anew, newer, "voided,bought,exists", sale(1));
    await again(bench, anew, newer, name, "voided,bought,exists");
  }
}

/** What cannot go back. */
export async function unvoided(bench: Bench) {
  await opened(bench);
  const { about: unheard } = await unknown(bench, "return not known", lost);
  await does(bench, "void of a return that is not known", unheard("/void"), done);
  const { about } = await labelled(bench, "return stays");
  await labelled(bench, "return beside it");
  const missing = `409 ${gone}`;
  for (const step of ["/check", "/void"] as const) {
    const beside: Confirms = (side) =>
      post(bench, step, { ...(about(step)(side).body as Data), recordId: recordOf("return beside it") });
    await does(bench, `${step} of a label by another order`, beside, missing);
  }
  const mine = { status: "effect-applied", provider_mode: "test", ...free };
  for (const [state, change, states] of [
    ["recorded", { status: "reserved" }, done],
    ["being bought", { status: "invoking", ...held }, done],
    ["paid for", { status: "provider-succeeded", ...free }, done],
    ["closed", { status: "failed-safe", closed_reason: "rate-changed", ...free }, missing],
    ["bought with the other account", { ...mine, provider_mode: "production" }, missing],
    ["bought from somebody else", { ...mine, provider_name: "another" }, done],
    ["bought without a shipment", { ...mine, provider_name: "easypost", provider_shipment_id: null }, done],
  ] as const) {
    await stands(bench, "return stays", change);
    await does(bench, `void of a return that is ${state}`, about("/void"), states);
  }
}

/** What a request may say, and who may ask. */
export async function asked(bench: Bench) {
  const { compare, fixture } = bench;
  await opened(bench);
  const from = await sends(bench, "asked to return");
  const [recordId, attempt] = [recordOf("asked to return"), attemptOf("asked to return")];
  const id = "pop_0a1b2c3d-0a1b-4a1b-8a1b-0a1b2c3d4e5f";
  const usual = {
    "": { recordId },
    "/find": { externalOrderReference: "nobody asked for this" },
    "/review": { recordId, from },
    "/buy": { recordId, attempt, digest: nowhere, amountCents: price, from },
    "/check": { recordId, id },
    "/void": { recordId, id },
  } as const satisfies Readonly<Record<Step, Data>>;
  const no = (step: Step, what: string, body: unknown, code: string = invalid) =>
    refused(bench, `return${step} with ${what}`, 400, code, post(bench, step, body));
  for (const step of steps) {
    // Only JavaScript reads some of these, and tells which part of an address is wrong.
    const isTyped = step === "/review" || step === "/buy";
    for (const body of noObject) {
      const relayed = isTyped && !["null", "[]", '"x"', "7"].includes(body);
      await compare.same(`return${step} with ${body}`, 400, post(bench, step, body), { relayed });
    }
    await no(step, "nothing", {});
    await no(step, "more", { ...usual[step], later: true });
    if (step === "/find") continue;
    for (const wrong of [null, [recordId], "cfr_1", recordId.toUpperCase()])
      await no(step, `order ${JSON.stringify(wrong)}`, { ...usual[step], recordId: wrong });
  }
  for (const typed of [null, 7, "", " \n", "a\u0007b", "x".repeat(129), "\u{1f600}".repeat(65)])
    await no("/find", JSON.stringify(typed), { externalOrderReference: typed });
  await compare.same("finds a long one", 200, post(bench, "/find", { externalOrderReference: "x".repeat(128) }));
  for (const step of ["/check", "/void"] as const)
    for (const wrong of [null, "", id.slice(4), id.toUpperCase(), `${id}0`, `pop_${"g".repeat(36)}`])
      await no(step, `label ${wrong}`, { recordId, id: wrong });
  for (const change of [
    { attempt: "1" },
    { attempt: null },
    { digest: "A".repeat(64) },
    { digest: nowhere.slice(1) },
    { amountCents: -1 },
    { amountCents: 4.5 },
    { amountCents: "463" },
    { amountCents: 2 ** 53 },
  ])
    await no("/buy", JSON.stringify(change), { ...usual["/buy"], ...change });
  // An address that no label prints is told by its parts, and nothing of it is told again.
  const wrongs: Readonly<Record<string, unknown>> = {
    "no name": { ...from, name: " " },
    "no street and no city": { ...from, line1: "", city: null },
    "another state": { ...from, state: "XX" },
    "another code": { ...from, postalCode: "7870" },
    "a number as its name": { ...from, name: 7 },
    "a long name": { ...from, name: "x".repeat(200) },
    "a control character": { ...from, line2: "a\u0007b" },
    "null as its address": null,
    "a word as its address": "x",
    "a list as its address": [],
    "an empty address": {},
  };
  for (const [what, wrong] of Object.entries(wrongs))
    for (const step of ["/review", "/buy"] as const)
      await no(step, what, { ...usual[step], from: wrong }, "address_invalid");
  acted(bench, "what is no return", {});

  for (const step of steps)
    for (const [who, caller] of Object.entries(fixture.callers)) {
      const isChange = step === "/buy" || step === "/check" || step === "/void";
      const may = refusal(caller, view) ?? (isChange ? refusal(caller, manage) : null);
      const ask = post(bench, step, usual[step], who as CallerName);
      const status = may ?? (await compare.ask(ask)).typescript.status;
      await compare.same(`return${step} by ${who}`, status, ask);
      if (may) await compare.same(`return${step} of no JSON by ${who}`, may, post(bench, step, "{", who as CallerName));
    }

  await bench.restart({ EASYPOST_API_KEY: "" });
  for (const step of steps) {
    const ask = post(bench, step, usual[step]);
    const { status } = (await compare.ask(ask)).typescript;
    await compare.same(`return${step} without an account`, status, ask, { relayed: true });
  }
  await bench.restart();
  looked(bench);
}

/** The first request that comes later goes on from where it was, and those after it do nothing. */
async function goesOn(bench: Bench, name: string, ask: Ask, states: string, acts: Acts, rest = states) {
  for (const [n, door] of (["front", "back", "front"] as const).entries()) {
    const is = standOf(await bench.compare.alone(`${name}, again`, "native", ask, door));
    bench.compare.note(`${name}, again`, is === (n === 0 ? states : rest) ? null : `is ${is} the ${n + 1}. time`);
    acting(bench, `${name}, again`, "native", bench.carriers!.native.asked(), n === 0 ? acts : {});
  }
}
/** Leaves nothing where a host died or many came at once, and both sides cannot be the same. */
const forgets = (bench: Bench, order: string) =>
  everywhere(bench, `DELETE FROM ${operations} WHERE subject_id = $1`, [recordOf(order)]);

/** The host dies at each step. Whoever asks again goes on from there, and nothing is sold or refunded twice. */
export async function cut(bench: Bench) {
  const { compare, carriers } = bench;
  await opened(bench);
  for (const [at, write, isStored, left, before, after, states] of [
    ["the purchase", recorded, false, null, {}, sale(1), bought],
    ["the purchase's end", committed(recorded), true, "reserved", {}, sale(1), bought],
    ["the shipment", shipped, false, "reserved", { rate: 1 }, sale(1), bought],
    ["the shipment's end", committed(shipped), true, "reserved", { rate: 1 }, { look: 1, buy: 1 }, bought],
    ["the sale", invoking, false, "reserved", { rate: 1 }, { look: 1, buy: 1 }, bought],
    ["the sale's end", committed(invoking), true, "invoking", { rate: 1 }, {}, checking],
    ["the label", succeeded, false, "invoking", sale(1), {}, checking],
    ["the label's end", committed(succeeded), true, "provider-succeeded", sale(1), {}, bought],
    ["the last step", applied, false, "provider-succeeded", sale(1), {}, bought],
    ["the last step's end", committed(applied), true, "effect-applied", sale(1), {}, bought],
  ] as const satisfies readonly (readonly [string, Caught, boolean, string | null, Acts, Acts, string])[]) {
    const name = `return cut at ${at}`;
    const ask = (await reviews(bench, name, name, await sends(bench, name)))("native");
    await strike(bench, context, name, ask, write, isStored);
    acting(bench, name, "native", carriers!.native.asked(), before);
    const status = await statusOf(bench, name);
    compare.note(name, status === left ? null : `is ${status}`);
    await lapses(bench, name);
    await goesOn(bench, name, ask, states, after);
    await forgets(bench, name);
  }
  for (const [step, at, write, isStored, before, after, states, rest] of [
    ["/void", "its record", begun, false, {}, refunding, "voided", done],
    ["/void", "its record's end", committed(begun), true, {}, refunding, "voided", done],
    ["/void", "giving up", givesUp, false, refunding, { look: 1 }, "voided", done],
    // One that is given up is no label to give back any more. The reconciliation does what is left.
    ["/void", "giving up's end", committed(givesUp), true, refunding, {}, done, done],
    ["/void", "the last step", ends, false, refunding, {}, done, done],
    ["/void", "the last step's end", committed(ends), true, refunding, {}, done, done],
    ["/check", "the label", finds, false, { look: 1 }, { look: 1 }, bought, bought],
    ["/check", "the label's end", committed(finds), true, { look: 1 }, {}, bought, bought],
    ["/check", "the last step", applied, false, { look: 1 }, {}, bought, bought],
    ["/check", "a lapsed purchase", expires, false, {}, { look: 1 }, bought, bought],
    ["/check", "a lapsed purchase's end", committed(expires), true, {}, { look: 1 }, bought, bought],
  ] as const satisfies readonly (readonly [Step, string, Caught, boolean, Acts, Acts, string, string])[]) {
    const name = `return${step} cut at ${at}`;
    const { about } = step === "/void" ? await labelled(bench, name) : await unknown(bench, name, lost);
    if (at.startsWith("a lapsed")) await stands(bench, name, { status: "invoking", ...lapsed });
    const ask = about(step)("native");
    await strike(bench, context, name, ask, write, isStored);
    acting(bench, name, "native", carriers!.native.asked(), before);
    await lapses(bench, name);
    await goesOn(bench, name, ask, states, after, rest);
    await forgets(bench, name);
  }
}

/** Many confirm one review, or one order in two confirmations. Then many look for it, and give it back. */
export async function crowd(bench: Bench) {
  const { compare, carriers } = bench;
  await opened(bench);
  const all = async (name: string, allowed: readonly number[], ask: (n: number) => Ask, acts: Acts, isVoid = false) => {
    // Only the native host is asked for many voids at once. Elsewhere both are compared one request at a time.
    await atOnce(bench, name, allowed, many(ask), isVoid ? ["front"] : doors);
    acting(bench, name, "native", carriers!.native.asked(), acts);
  };
  for (const round of [1, 2, 3]) {
    const name = `a crowd of returns, ${round}`;
    const ask = (await reviews(bench, name, name, await sends(bench, name)))("native");
    await all(name, [200], () => ask, sale(1));
    await goesOn(bench, name, ask, bought, {});
    await forgets(bench, name);

    const both = `returned twice, ${round}`;
    const left = await reviews(bench, both, both, await sends(bench, both));
    const right = but(bench, left, { attempt: attemptOf(`${both}, the other`) });
    // Whoever comes when it has a label, or one is being bought, is told so.
    await all(both, [200, 409], (n) => (n % 4 < 2 ? left : right)("native"), sale(1));
    const is = standOf(await compare.alone(both, "native", read(bench, both)));
    compare.note(both, is === bought ? null : `is ${is}`);
    await forgets(bench, both);

    const doubt = `a return asked by many, ${round}`;
    const { about } = await unknown(bench, doubt, lost);
    const [check, giveUp] = [about("/check")("native"), about("/void")("native")];
    await all(`check of ${doubt}`, [200], () => check, { look: 1 });
    await goesOn(bench, `check of ${doubt}`, check, bought, {});
    await all(`void of ${doubt}`, [200, 409], () => giveUp, refunding, true);
    await goesOn(bench, `void of ${doubt}`, giveUp, done, {});
    await forgets(bench, doubt);
  }
}

const { funded, posted, held: spent } = walletOf(seller);
type Priced = Readonly<{ canBuy: boolean; blocker?: Readonly<{ code: string }>; funding: Readonly<{ kind: string }> }>;
/** The price of a return label is held before it is bought, charged once, and returned where nothing was bought. */
export async function paid(bench: Bench) {
  const { compare, databases } = bench;
  await opened(bench);
  // Its own label is not enough with a real account: it must have been sent.
  await sells(bench, "paid, and never sent", {}, { then: then.slice(0, 1) });
  await does(bench, "paid, and never sent", read(bench, "paid, and never sent"), "not-shipped");

  const short = "a return nobody can pay";
  const poor = await reviews(bench, short, short, await sends(bench, short));
  const { recordId, from } = poor("native").body as Data;
  const priced = async (name: string, code: string | null) => {
    const { native } = await compare.same(name, 200, post(bench, "/review", { recordId, from }));
    acted(bench, name, { rate: 1 });
    const { canBuy, blocker, funding } = native.json<Priced>();
    expects(bench, name, [canBuy, blocker?.code ?? null, funding.kind], [code === null, code, "wallet"]);
  };
  const insufficient = "funding-insufficient";
  await priced("a return with an empty wallet", insufficient);
  await does(bench, short, poor, notBought);
  await again(bench, short, poor, short, notBought);
  // Money that was added just now does not pay for it.
  await pays(bench, [posted("led_returns_1", "credit", "4.62"), funded("wfp_waits", "300.00", ago(hour))]);
  await priced("a return with a cent too little", insufficient);
  await pays(bench, [posted("led_returns_2", "credit", "200.00")]);
  await priced("a return somebody can pay", null);
  // That confirmation is over. Another one buys it.
  const rich = await reviews(bench, `${short}, by now`, short, sender());
  await does(bench, `${short}, by now`, rich, bought, sale(1));

  for (const [name, script, states, acts] of [
    ["money for a return whose price rose", { look: rated("4.64") }, notBought, { rate: 1, look: 1 }],
    ["money for a return whose price fell", { look: rated("4.00") }, bought, sale(1)],
    ["money for a return that is refused", { rate: refusing(422) }, notBought, { rate: 1 }],
  ] as const satisfies readonly (readonly [string, Script, string, Acts])[]) {
    const ask = await reviews(bench, name, name, await sends(bench, name));
    says(bench, script);
    await does(bench, name, ask, states, acts);
    says(bench);
    await again(bench, name, ask, name, states);
  }

  // What a check finds is paid by what was held for it, once.
  const back = { look: { more: { refund_status: "refunded" } } };
  for (const [name, buy, script, states, acts] of [
    ["money for a return that was sold", lost, {}, bought, { look: 1 }],
    ["money for a return that was not sold", failed, {}, bought, { look: 2, buy: 1 }],
    ["money for a return that is refunded", lost, back, notBought, { look: 1 }],
  ] as const satisfies readonly (readonly [string, Script["buy"], Script, string, Acts])[]) {
    const { ask, about } = await unknown(bench, name, buy);
    says(bench, script);
    await does(bench, `check of ${name}`, about("/check"), states, acts);
    says(bench);
    await again(bench, name, ask, name, states);
  }

  // The native host answers any request within 30 seconds, waits as long for a sale and then leaves the purchase
  // unknown. The TypeScript API waits for as long as it takes, so there the answer is lost. The label is sold either
  // way, and a check finds it.
  const tardy = "money for a return told too late";
  const slowly = await reviews(bench, tardy, tardy, await sends(bench, tardy));
  let ended = () => {};
  const saleOver = new Promise<void>((resolve) => (ended = resolve));
  bench.carriers!.typescript.says({ buy: lost });
  bench.carriers!.native.says({
    buy: { first: () => new Promise((resolve) => setTimeout(() => (resolve(), ended()), 32_000)) },
  });
  const [answer] = await Promise.all([
    bench.compare.alone(tardy, "typescript", slowly("typescript"), "front", 200),
    bench.compare.alone(tardy, "native", slowly("native"), "front", 503),
  ]);
  expects(bench, tardy, standOf(answer), checking);
  await saleOver;
  acted(bench, tardy, sale(1));
  await does(bench, `${tardy}, again`, slowly, checking);
  says(bench);
  await does(bench, `check of ${tardy}`, (await named(bench, tardy))("/check"), bought, { look: 1 });
  await again(bench, tardy, slowly, tardy, bought);

  // Nobody can read the wallet, so nothing is priced or bought. What was recorded ends once it can be read.
  const blind = "a return with a wallet nobody reads";
  const ask = await reviews(bench, blind, blind, await sends(bench, blind));
  const renames = async (one: string, other: string) => {
    for (const side of sides) await databases.on(side, "settlement").query(`ALTER TABLE ${one} RENAME TO ${other}`);
  };
  await renames("event_store_events", "parity_away");
  const review = post(bench, "/review", { recordId: recordOf(blind), from: sender() });
  const [one, other] = await Promise.all(sides.map((side) => compare.alone(blind, side, review, "front", 500)));
  compare.note(blind, one!.text === other!.text ? null : `${one!.text} is ${other!.text}`);
  looked(bench);
  await does(bench, blind, ask, null);
  await renames("parity_away", "event_store_events");
  await does(bench, "a return with a wallet somebody reads", ask, notBought);

  // The money went elsewhere after the review.
  const late = "a return without money by then";
  const afterwards = await reviews(bench, late, late, await sends(bench, late));
  await pays(bench, [spent("hold_returns", "5000.00")]);
  await does(bench, late, afterwards, notBought);
  await again(bench, late, afterwards, late, notBought);
  await pays(bench, [posted("led_returns_3", "credit", "5300.00")]);
}

/** The price of one that goes back is returned once, when the carrier returned it. */
export async function refunded(bench: Bench) {
  await opened(bench);
  await pays(bench, [posted("led_returned_1", "credit", "200.00")]);
  const tells = (refund_status: string) => ({ refund: { more: { refund_status } } });
  const refusedOne = "refused,exists";
  for (const [name, script, states, acts] of [
    ["a return whose money is back at once", tells("refunded"), "refunded", refunding],
    ["a return whose money comes later", tells("submitted"), "refunding", refunding],
    ["a return whose money does not come", tells("rejected"), refusedOne, refunding],
    ["a return whose refund fails", { refund: failed }, waits, { look: 2, refund: 1 }],
    ["a return whose refund is lost", { refund: lost }, waits, refunding],
  ] as const satisfies readonly (readonly [string, Script, string, Acts])[]) {
    const { about } = await labelled(bench, name);
    says(bench, script);
    const { native } = await does(bench, `void of ${name}`, about("/void"), states, acts);
    says(bench);
    const [label] = native.json<Returns>().labels;
    // Only one that the carrier does not refund can still be used, and it is not given back again.
    const is = [label?.labelUrl !== undefined, label?.canVoid === true];
    expects(bench, name, is, [states === refusedOne, states === waits]);
    if (states !== waits) await does(bench, `void of ${name}, again`, about("/void"), done);
    if (states !== "refunded" && states !== "refunding") continue;
    const anew = await reviews(bench, `${name}, anew`, name, sender());
    await does(bench, `${name}, anew`, anew, `${states},bought,exists`, sale(1));
  }
  // Whoever was not told looks at the shipment first. The refund is not asked for again, and is paid back once.
  const unheard = "a return whose refund is lost";
  const about = await named(bench, unheard);
  says(bench, { look: { more: { refund_status: "refunded" } } });
  await does(bench, `void of ${unheard}, once more`, about("/void"), "refunded", { look: 1 });
  says(bench);
  await does(bench, `void of ${unheard}, again`, about("/void"), done);
  // None is bought by a check whose money is gone.
  const poor = "a return whose money is gone by the check";
  const { about: asks } = await unknown(bench, poor, failed);
  await everyHoldEnds(bench);
  await does(bench, `check of ${poor}`, asks("/check"), checking, { look: 1 });
  await pays(bench, [posted("led_returned_2", "credit", "9000.00")]);
  await does(bench, `check of ${poor}, by now`, asks("/check"), bought, { look: 2, buy: 1 });
}

/** The host dies while the money is held or charged, and many come at once. It is held once and charged once. */
export async function paidOnce(bench: Bench) {
  const { compare, carriers } = bench;
  await opened(bench);
  await pays(bench, [posted("led_returned_once", "credit", "9000.00")]);
  const other = async (name: string, ask: Confirms) => {
    await compare.alone(`${name}, on the other side`, "typescript", ask("typescript"), "front", 200);
    looked(bench);
    await settled(bench, name);
  };
  for (const [at, write, isStored, left, before, after] of [
    ["the hold", holds, false, "reserved", {}, sale(1)],
    ["the hold's end", committed(holds), true, "reserved", {}, sale(1)],
    ["the charge", charges, false, "provider-succeeded", sale(1), {}],
    ["the charge's end", committed(charges), true, "provider-succeeded", sale(1), {}],
  ] as const satisfies readonly (readonly [string, Caught, boolean, string, Acts, Acts])[]) {
    const name = `money of a return cut at ${at}`;
    const ask = await reviews(bench, name, name, await sends(bench, name));
    await strike(bench, "settlement", name, ask("native"), write, isStored);
    acting(bench, name, "native", carriers!.native.asked(), before);
    const status = await statusOf(bench, name);
    compare.note(name, status === left ? null : `is ${status}`);
    await lapses(bench, name);
    await goesOn(bench, name, ask("native"), bought, after);
    await other(name, ask);
  }
  await pays(bench, [posted("led_returns_crowds", "credit", "1.00")]);
  for (const round of [1, 2, 3]) {
    const name = `money of a return at once, ${round}`;
    const ask = await reviews(bench, name, name, await sends(bench, name));
    await atOnce(
      bench,
      name,
      [200],
      many(() => ask("native")),
    );
    acting(bench, name, "native", carriers!.native.asked(), sale(1));
    await goesOn(bench, name, ask("native"), bought, {});
    await other(name, ask);
  }
}

/** With a real account none is priced or bought where labels are not sold. */
export async function unsold(bench: Bench) {
  const { compare } = bench;
  await opened(bench);
  await pays(bench, [posted("led_returns_unsold", "credit", "100.00")]);
  const name = "a return not sold here";
  const review = { recordId: recordOf(name), from: await sends(bench, name) };
  const { native } = await compare.same(name, 200, post(bench, "/review", review));
  const { canBuy, blocker, digest, amountCents } = native.json<Priced & Data>();
  expects(bench, name, [canBuy, blocker?.code, amountCents], [false, "test-only", 0]);
  // Its review can be confirmed all the same, and nothing is asked of the carrier for it.
  const confirms = post(bench, "/buy", { ...review, digest, amountCents, attempt: attemptOf(name) });
  await does(bench, `${name}, confirmed`, confirms, notBought);
}

/** Everything stored is the same on both sides, and no address is in it or in what the hosts tell others. */
export const stored = (bench: Bench) => keeps(bench, "return-label/buy");
