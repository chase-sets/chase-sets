import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { sameKept, throwAway } from "./agent-call-logs";
import { expected, same, say, wrong } from "./agent-calls";
import * as agents from "./agent-reads";
import {
  content,
  freed,
  internal,
  invalid,
  is,
  nobody,
  statusOf,
  underSettings,
  without,
  type Row,
} from "./agent-reads";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Caught } from "./collections-failures";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { numbered } from "./fulfillment-fixtures";
import { addressWords, did, ofStream, type Data, type Stored } from "./fulfillment-histories";
import { dispute, everywhere, isWon, labelled, looked, ready, says, sold } from "./fulfillment-labels";
import { sent } from "./fulfillment-reads";
import * as held from "./identity-attempts";
import { ago, day } from "./times";
import { context as by } from "./user-history";
import { crowded, writesIn } from "./writes";

const context = "fulfillment";
const { align, stored: count, dies, leaves, gaps } = writesIn(context);
const advance = "fulfillment.advance-shipment";
const buy = "fulfillment.purchase-label";
const giveBack = "fulfillment.void-label";
const callOff = "fulfillment.cancel-shipment";
const send = "fulfillment.dispatch-shipment";
const report = "fulfillment.raise-shipment-exception";

/** What somebody agrees to, in the words of each. */
const sentences = {
  [advance]: "Advance Shipment.",
  [buy]: "Purchase Label.",
  [giveBack]: "Void Label.",
  [callOff]: "Cancel Shipment.",
  [send]: "Dispatch Shipment.",
  [report]: "Raise Shipment Exception.",
} as const;
type Change = keyof typeof sentences;
const changes = Object.keys(sentences) as readonly Change[];

const doors = ["front", "back"] as const satisfies readonly Door[];
const notFound = "Shipment not found.";
const keyUsed = "This idempotency key was already used for another request. Use a new key.";
const noCount = "packageCount must be a positive integer.";
const another = "MCP tool accountId must match the authenticated actor account.";
const disputed =
  "Don't pack or ship this order yet. The buyer's bank disputed its payment, and we'll tell you when that has ended.";
const lost = "Don't ship this order. The buyer's bank took its payment back.";
const all = ["rate", "buy"];

let last = 0;
const next = () => `7b3f0c52-6d1e-4f8a-9b48-${String((last += 1)).padStart(12, "0")}`;
const accountOf = (name: CallerName) => (name === "stranger" ? accounts.stranger : accounts.owner);

/** A call with a key of its own, unless it is given one. */
function ask(
  { fixture }: Bench,
  tool: Change,
  shipment: number | string,
  given: Row = {},
  caller: CallerName = "owner",
) {
  const args = {
    accountId: accountOf(caller),
    shipmentId: typeof shipment === "number" ? id("shp", shipment) : shipment,
    ...(tool === report ? { exceptionType: "other" } : {}),
    reason: "Asked for",
    idempotencyKey: next(),
    confirmed: true,
    confirmationText: sentences[tool],
    ...given,
  };
  return say("tools/call", { name: tool, arguments: args }, fixture.callers[caller].headers);
}

/** What the carrier here calls the first parcel of a shipment. */
const trackingOf = (n: number) => `9400${n}_1`;
/** What is told of a label that was asked for and not sold. */
const ended = "The carrier sold no label for this purchase. Start a new one.";

let asked = 0;
/**
 * Asks both. `wanted` is what is told, the words of a refusal, or null where only both have to say the same. Whether
 * something is stored is looked at unless nobody knows.
 */
async function tells(bench: Bench, name: string, what: Ask, wanted: Row | string | null, stores?: boolean) {
  const earlier = await count(bench);
  const answers = await same(bench.compare, name, 200, what, { door: doors[(asked += 1) % 2]! });
  if (wanted !== null) expected(bench, name, answers, typeof wanted === "string" ? wanted : null);
  if (wanted !== null && typeof wanted !== "string") {
    const told = content(answers) ?? {};
    for (const [part, its] of Object.entries(wanted)) is(bench, `${name}: its ${part}`, told[part], its);
  }
  const more = (await count(bench)) - earlier;
  if (stores !== undefined) bench.compare.note(name, more > 0 === stores ? null : `stored ${more} events`);
  // What was not stored took a place all the same.
  await align(bench);
  return answers;
}

/** Each side's carrier was asked the same, and just these acts where they are given. */
function askedFor(bench: Bench, name: string, acts?: readonly string[]) {
  const { typescript, native } = looked(bench);
  const [one, other] = [JSON.stringify(typescript), JSON.stringify(native)];
  bench.compare.note(name, one === other ? null : `asked the carrier for ${one} and ${other}`);
  const list = JSON.stringify(native.map(({ act }) => act));
  if (acts) bench.compare.note(name, list === JSON.stringify(acts) ? null : `asked the carrier for ${list}`);
  return native.length;
}

const started = did("packing-started", { startedAt: ago(8 * day) });
const confirmed = did("packing-line-confirmed", { lineId: id("spl", 1), confirmedAt: ago(8 * day) });
const prepared = did("package-prepared", { packageCount: 1, preparedAt: ago(7 * day) });
const dispatched = did("dispatched", { dispatchedAt: ago(5 * day) });
/** Every status, by how a shipment came to it. */
const histories = {
  "awaiting-package": () => [],
  packing: () => [started, confirmed],
  "awaiting-label": () => [started, confirmed, prepared],
  "label-attached": labelled,
  dispatched: (n) => [...labelled(n), dispatched],
  delivered: (n) => [...labelled(n), dispatched, did("delivered", { deliveredAt: ago(day) })],
  returned: (n) => [...labelled(n), dispatched, did("returned", { returnedAt: ago(day) })],
  exception: () => [started, did("exception-raised", { exceptionType: "other", raisedAt: ago(day) })],
  cancelled: () => [started, did("cancelled", { cancelledAt: ago(day) })],
} as const satisfies Readonly<Record<string, (n: number) => readonly Stored[]>>;
type Status = keyof typeof histories;
const statuses = Object.keys(histories) as readonly Status[];
const withLabel: ReadonlySet<Status> = new Set<Status>(["label-attached", "dispatched", "delivered", "returned"]);

type Kind = Readonly<{ isCalledOff?: boolean; hold?: "open" | "lost"; page?: Data; events?: readonly Stored[] }>;
/** A shipment of the owner whose page says what happened to it. */
async function shipment(bench: Bench, status: Status, { isCalledOff = false, hold, page = {}, events }: Kind = {}) {
  const calledOff = (n: number) =>
    did("cancellation-conflict-recorded", {
      shipmentId: id("shp", n),
      orderId: id("ord", n),
      origin: "order-cancelled",
      reason: "asked-for",
      shipmentStatus: status,
    });
  const history = (n: number) => [...(events ?? histories[status](n)), ...(isCalledOff ? [calledOff(n)] : [])];
  const its = { status, ...page };
  const n = withLabel.has(status)
    ? await sold(bench, { events: history }, { label_status: "purchased", ...its })
    : await ready(bench, { events: history, page: its });
  if (isCalledOff)
    for (const side of sides)
      await insert(bench.databases.on(side, context), "fulfillment_shipment_conflict_pages", {
        shipment_id: id("shp", n),
        order_id: id("ord", n),
        conflict_kind: "cancellation",
        origin: "order-cancelled",
        reason: "asked-for",
        shipment_status: status,
        detected_at: ago(day),
      });
  if (hold) await dispute(bench, n, hold);
  return n;
}
/** The page of a shipment follows what happened to it. */
const follows = (bench: Bench, n: number, status: Status) =>
  everywhere(bench, "UPDATE fulfillment_shipment_pages SET status = $2 WHERE shipment_id = $1", [id("shp", n), status]);

/** Who may not is told so before anything is looked for, and nothing is there for who may. */
export async function everybody(bench: Bench) {
  const earlier = await count(bench);
  for (const name of Object.keys(bench.fixture.callers) as CallerName[])
    for (const tool of changes) {
      const its = `${tool} for ${name}`;
      const status = statusOf(bench, name, "fulfillment.manage", "fulfillment:write");
      const answers = await same(bench.compare, its, status, ask(bench, tool, 9_999, {}, name));
      if (bench.fixture.callers[name].may === null) expected(bench, its, answers, nobody);
      else if (name === "owner" || name === "stranger") expected(bench, its, answers, notFound);
      else if (wrong(answers) === null || wrong(answers)?.startsWith(internal))
        bench.compare.note(its, `says ${wrong(answers)}`);
    }
  is(bench, "the events of all of them", await count(bench), earlier);
  await align(bench);
  await sameKept(bench, "what was kept of every caller", 50);
}

const size = { lengthInches: 7, widthInches: 5, heightInches: 1.5, weightOunces: 6.25 };
const shop = (n: number, more: Row = {}): Row => ({
  name: `${addressWords} ${n}`,
  street1: "9 Side St",
  city: "Salem",
  state: "OR",
  postalCode: "97301",
  country: "US",
  ...more,
});

/** What does not fit a schema, what is not agreed to, what somebody only tries, and shipments nobody can change. */
export async function misfits(bench: Bench) {
  const refusals = async (tool: Change, name: string, given: Row, words: string | null) => {
    const its = `${tool} given ${name}`;
    const answers = await tells(bench, its, ask(bench, tool, 9_999, given), words, false);
    if (words === null && !wrong(answers)?.startsWith(invalid)) bench.compare.note(its, `says ${wrong(answers)}`);
  };
  for (const tool of changes) {
    for (const name of ["accountId", "shipmentId", "reason", "idempotencyKey", "confirmationText"]) {
      await refusals(tool, `no ${name}`, { [name]: undefined }, null);
      await refusals(tool, `another kind of ${name}`, { [name]: 5 }, null);
      await refusals(tool, `null for its ${name}`, { [name]: null }, null);
    }
    await refusals(tool, "more than it takes", { more: 1 }, null);
    await refusals(tool, "another's account", { accountId: accounts.stranger }, another);
    await refusals(tool, "no kind of id", { shipmentId: "9999" }, "shipmentId must start with shp_.");
    await refusals(tool, "nothing for its id", { shipmentId: " " }, "shipmentId must start with shp_.");
    await refusals(tool, "an id with spaces", { shipmentId: ` ${id("shp", 9_999)} ` }, notFound);
    await refusals(tool, "an id nobody can read", { shipmentId: "shp_\0" }, internal);
    const noTry = "dryRun is not supported for fulfillment shipment MCP writes yet.";
    await refusals(tool, "a try", { dryRun: true }, noTry);
    await refusals(tool, "a try that is none", { dryRun: false }, notFound);
    for (const [name, given] of [
      ["other words", { confirmationText: "Yes." }],
      ["no yes", { confirmed: false }],
      ["a key that is none", { idempotencyKey: "ship-1" }],
      ["a key in capitals", { idempotencyKey: next().toUpperCase() }],
    ] as const) {
      const answers = await tells(bench, `${tool} with ${name}`, ask(bench, tool, 9_999, given), null, false);
      if (wrong(answers) === null) bench.compare.note(`${tool} with ${name}`, "is done");
    }
  }
  for (const [tool, name, given, words] of [
    [advance, "no package", { packageCount: 0 }, noCount],
    [advance, "fewer than none", { packageCount: -1, shipmentId: "x" }, "shipmentId must start with shp_."],
    [advance, "half a package", { packageCount: 1.5 }, null],
    [advance, "nothing for its packages", { packageCount: null }, null],
    [advance, "packages in words", { packageCount: "2" }, null],
    [advance, "a great many packages", { packageCount: 1e300 }, notFound],
    [advance, "a kind of problem", { exceptionType: "other" }, null],
    [buy, "packages", { packageCount: 1 }, null],
    [buy, "no sender", { sender: null }, null],
    [buy, "a sender without a city", { sender: shop(1, { city: undefined }) }, null],
    [buy, "a sender who says more", { sender: shop(1, { more: 1 }) }, null],
    [buy, "half a size", { package: { ...size, weightOunces: undefined } }, null],
    [buy, "a size in words", { package: { ...size, weightOunces: "6" } }, null],
    [report, "no kind", { exceptionType: undefined }, null],
    [report, "notes that are none", { notes: 5 }, null],
  ] as const satisfies readonly (readonly [Change, string, Row, string | null])[])
    await refusals(tool, name, given, words);

  const unread = "Shipment mutation recovery is unavailable.";
  const noHistory = 9_998;
  const its = numbered(noHistory, { seller_account_id: accounts.owner });
  for (const side of sides) await insert(bench.databases.on(side, context), "fulfillment_shipment_pages", its);
  const withoutPage = await ready(bench, { page: null });
  // Its page says it is the owner's, and its history that another sold it first.
  const before = 116;
  for (const tool of changes) {
    await tells(bench, `${tool} without a page`, ask(bench, tool, withoutPage), notFound, false);
    await tells(bench, `${tool} without a history`, ask(bench, tool, noHistory), unread, false);
    await tells(bench, `${tool} of what another sold first`, ask(bench, tool, before), null, false);
    await tells(bench, `${tool} of another's`, ask(bench, tool, withoutPage, {}, "stranger"), notFound, false);
  }
  await sameKept(bench, "what was kept of misfits", 100);
}

/** Every change of a shipment in every status, as its page tells it. */
export async function everyStatus(bench: Bench) {
  let done = 0;
  const makes = async (name: string, tool: Change, n: number) => {
    const what = ask(bench, tool, n);
    const first = await tells(bench, name, what, null);
    askedFor(bench, name);
    const words = wrong(first);
    if (words?.startsWith(internal)) bench.compare.note(name, `says ${words}`);
    if (words === null) done += 1;
    // The page does not say yet what was done, and the key tells it.
    await tells(bench, `${name}, again`, what, words ?? content(first) ?? {}, false);
    askedFor(bench, `${name}, again`, []);
  };
  for (const status of statuses)
    for (const [how, kind] of [
      ["", {}],
      [" that is called off", { isCalledOff: true }],
      [" whose payment is disputed", { hold: "open" }],
      [" whose payment was lost", { hold: "lost" }],
      [" that is called off and disputed", { isCalledOff: true, hold: "open" }],
    ] as const satisfies readonly (readonly [string, Kind])[])
      for (const tool of changes)
        await makes(`${tool} of a shipment ${status}${how}`, tool, await shipment(bench, status, kind));
  for (const label_status of ["not-purchased", "void-requested", "voided", "void-rejected", "purchase-error"])
    for (const tool of [advance, giveBack, buy] as const) {
      const n = await shipment(bench, "label-attached", { page: { label_status } });
      await makes(`${tool} with a label ${label_status}`, tool, n);
    }
  bench.compare.note("all that was done", done > 40 ? null : `only ${done}`);
  await sameKept(bench, "what was kept of every status", 500);
}

/** A step of a shipment by its route, with this key. */
const step = ({ at }: Bench, n: number, to: string, idempotencyKey: string, body: unknown = {}) =>
  at(`${sent(n)}/${to}`, "owner", { method: "POST", body, headers: { "idempotency-key": idempotencyKey } });

/** From the first step to the last one, each by the same tool, and what a key stands for. */
export async function steps(bench: Bench) {
  const { compare } = bench;
  const n = await shipment(bench, "awaiting-package");
  const its = { accountId: accounts.owner, id: id("shp", n), shipmentId: id("shp", n) };
  const first = { idempotencyKey: next() };
  const start = { ...its, action: "start-packing", status: "packing", version: 2 };
  await tells(bench, "the first step", ask(bench, advance, n, first), start, true);
  await tells(bench, "the first step, again", ask(bench, advance, n, first), start, false);
  await follows(bench, n, "packing");
  await tells(bench, "the first step, when its page shows it", ask(bench, advance, n, first), start, false);
  // One package is what it is without a number, and why it is done is between its sender and the host.
  for (const given of [{ packageCount: 1 }, { reason: "Other" }])
    await tells(bench, "the first step, said otherwise", ask(bench, advance, n, { ...first, ...given }), start, false);
  for (const [name, tool, given] of [
    ["another request", advance, { packageCount: 2 }],
    ["another service", advance, { serviceLevel: "Priority" }],
    ["a problem", report, {}],
    ["a label", buy, {}],
    ["an end", callOff, {}],
  ] as const)
    await tells(bench, `${name} by the first key`, ask(bench, tool, n, { ...first, ...given }), keyUsed, false);
  await compare.same("the first step by its route", 200, step(bench, n, "packing/start", first.idempotencyKey));

  const line = next();
  const confirms = step(bench, n, `packing/lines/${id("spl", 1)}`, line, { confirmed: true });
  await compare.same("a line", 200, confirms);
  await align(bench);
  for (const tool of changes)
    await tells(bench, `${tool} by the key of a line`, ask(bench, tool, n, { idempotencyKey: line }), keyUsed, false);

  const second = { idempotencyKey: next(), packageCount: 2 };
  const packs = { ...its, action: "complete-packing", status: "awaiting-label" };
  await tells(bench, "the second step", ask(bench, advance, n, second), packs, true);
  await follows(bench, n, "awaiting-label");
  await tells(bench, "the second step, again", ask(bench, advance, n, second), packs, false);
  const third = { idempotencyKey: next(), serviceLevel: " usps_priority ", package: size };
  const buys = { ...its, action: "buy-label", status: "label-attached", trackingIdentifier: trackingOf(n) };
  await tells(bench, "the third step", ask(bench, advance, n, third), buys, true);
  askedFor(bench, "the third step", all);
  await tells(bench, "the third step, again", ask(bench, advance, n, third), buys, false);
  await tells(bench, "the third step as a label", ask(bench, buy, n, third), buys, false);
  askedFor(bench, "the third step, again", []);
  await follows(bench, n, "label-attached");
  const fourth = { idempotencyKey: next() };
  const sends = { ...its, action: "dispatch", status: "dispatched" };
  await tells(bench, "the last step", ask(bench, advance, n, fourth), sends, true);
  await tells(bench, "the last step as what it is", ask(bench, send, n, fourth), sends, false);
  await follows(bench, n, "dispatched");
  await tells(bench, "the last step, again", ask(bench, advance, n, fourth), sends, false);
  const nothing = "Shipment status dispatched has no seller next action.";
  await tells(bench, "a step after the last", ask(bench, advance, n), nothing, false);
  await tells(bench, "the first step, after all", ask(bench, advance, n, first), start, false);

  // A key keeps the step it chose, also when that was refused.
  const open = await shipment(bench, "packing", { events: [started] });
  const early = { idempotencyKey: next() };
  const refused = await tells(bench, "a step that comes too early", ask(bench, advance, open, early), null, true);
  compare.note("a step that comes too early", wrong(refused) ? null : "is made");
  await follows(bench, open, "awaiting-label");
  await tells(bench, "a step that came too early", ask(bench, advance, open, early), null);
  await tells(bench, "its key for a label", ask(bench, buy, open, early), keyUsed, false);
  await tells(bench, "its key for a problem", ask(bench, report, open, early), keyUsed, false);
  askedFor(bench, "a step that came too early", []);

  // What a route did with a key is told by it, whatever would be next.
  for (const [to, status, action] of [
    ["packing/start", "awaiting-package", "start-packing"],
    ["pack", "packing", "complete-packing"],
    ["dispatch", "label-attached", "dispatch"],
    ["deliver", "dispatched", "record-delivery"],
    ["return", "dispatched", "return"],
    ["exception", "packing", "raise-exception"],
    ["label/purchase", "awaiting-label", "buy-label"],
    ["label/void", "label-attached", "void-label"],
  ] as const) {
    const made = await shipment(bench, status);
    const used = { idempotencyKey: next() };
    await compare.same(`${to} by its route`, 200, step(bench, made, to, used.idempotencyKey));
    looked(bench);
    await align(bench);
    const its = `the next step by the key of ${to}`;
    await tells(bench, its, ask(bench, advance, made, used), { action }, true);
    await tells(bench, `${its}, again`, ask(bench, advance, made, used), { action }, false);
    const other = await shipment(bench, status);
    const elsewhere = await tells(bench, `${its}, elsewhere`, ask(bench, advance, other, used), null, false);
    compare.note(`${its}, elsewhere`, wrong(elsewhere) ? null : "does something");
    askedFor(bench, its, []);
  }
  const ends = await shipment(bench, "packing", { isCalledOff: true });
  const end = { idempotencyKey: next() };
  const called = { action: "cancel-shipment", status: "cancelled" };
  await tells(bench, "an end", ask(bench, callOff, ends, end), called, true);
  await tells(bench, "an end as the next step", ask(bench, advance, ends, end), called, true);

  const notes = { exceptionType: " Carrier-Delay ", notes: " late " };
  const problem = ask(bench, report, await shipment(bench, "awaiting-label"), notes);
  await tells(bench, "a problem", problem, { status: "exception" }, true);
  for (const [name, given] of [
    ["a problem nobody knows", { exceptionType: "gone" }],
    ["a problem without a kind", { exceptionType: " " }],
  ] as const)
    await tells(bench, name, ask(bench, report, await shipment(bench, "packing"), given), null);
  const nul = ask(bench, report, await shipment(bench, "packing"), { notes: "a\0b" });
  await tells(bench, "notes no database takes", nul, internal, false);
  await sameKept(bench, "what was kept of steps", 50);
}

/** Labels by what is asked for, and what the carrier says. */
export async function labels(bench: Bench) {
  const overrideReason = " It moved ";
  const refused = { status: 422, body: { error: { message: "2 Market St is no address" } } };
  const places = {
    from: (n: number) => shop(n, { company: " Shop ", street2: "", phone: "5551234567", email: " " }),
    to: (n: number) => shop(n, { company: " ", street2: " Apt 2 ", line2: "left out" }),
    old: (n: number) => shop(n, { street1: undefined, line1: "8 Side St", line2: "Apt 3" }),
    nowhere: (n: number) => shop(n, { street1: " " }),
  } as const;
  type Asks = Readonly<{ sender?: keyof typeof places; recipient?: keyof typeof places; more?: Row }>;
  type Case = readonly [name: string, asks: Asks, isSold: boolean, later?: string];
  for (const [name, { sender, recipient, more }, isSold, later] of [
    ["another service", { more: { serviceLevel: "Priority" } }, true],
    ["a service nobody has", { more: { serviceLevel: "Overnight" } }, false, ended],
    ["its own size", { more: { package: size } }, true],
    ["no weight", { more: { package: { ...size, weightOunces: 0 } } }, false, ended],
    ["a size below none", { more: { package: { ...size, lengthInches: -7 } } }, false, ended],
    ["another sender", { sender: "from", more: { overrideReason } }, true],
    ["another sender without a reason", { sender: "from" }, false],
    ["another sender with a reason of spaces", { sender: "from", more: { overrideReason: " " } }, false],
    ["another recipient", { recipient: "to", more: { overrideReason } }, true],
    ["a recipient by the old names", { recipient: "old", more: { overrideReason } }, true],
    ["a recipient without a street", { recipient: "nowhere", more: { overrideReason } }, false],
    ["both and a size", { sender: "from", recipient: "to", more: { overrideReason, package: size } }, true],
  ] as const satisfies readonly Case[] as readonly Case[])
    for (const tool of [buy, advance] as const) {
      const n = await shipment(bench, "awaiting-label");
      const what = ask(bench, tool, n, {
        ...more,
        ...(sender ? { sender: places[sender](n) } : {}),
        ...(recipient ? { recipient: places[recipient](n) } : {}),
      });
      const how = `${tool} with ${name}`;
      const answers = await tells(bench, how, what, null);
      bench.compare.note(how, (wrong(answers) === null) === isSold ? null : `says ${wrong(answers)}`);
      askedFor(bench, how);
      await tells(
        bench,
        `${how}, again`,
        what,
        later ?? wrong(answers) ?? { trackingIdentifier: trackingOf(n) },
        false,
      );
      askedFor(bench, `${how}, again`, []);
    }
  for (const [name, status, tool, script] of [
    ["a label nobody sells", "awaiting-label", buy, { rate: refused }],
    ["a next step nobody sells", "awaiting-label", advance, { rate: refused }],
    ["a label whose answer is lost", "awaiting-label", buy, { buy: { hangsUp: true } }],
    ["a next step whose answer is lost", "awaiting-label", advance, { buy: { hangsUp: true } }],
    ["a void that is refused", "label-attached", giveBack, { refund: refused }],
    ["a void whose answer is lost", "label-attached", giveBack, { refund: { hangsUp: true } }],
    ["a void that is not granted", "label-attached", giveBack, { refund: { more: { refund_status: "rejected" } } }],
  ] as const) {
    const n = await shipment(bench, status);
    const given = { idempotencyKey: next() };
    says(bench, script);
    await tells(bench, name, ask(bench, tool, n, given), null);
    if (!askedFor(bench, name)) bench.compare.note(name, "asked nobody");
    says(bench);
    await tells(bench, `${name}, again`, ask(bench, tool, n, given), null, false);
    await tells(bench, `${name}, as a problem`, ask(bench, report, n, given), keyUsed, false);
    await tells(bench, `${name}, as the next step`, ask(bench, advance, n, given), null);
    await tells(bench, `${name}, by another key`, ask(bench, tool, n), null);
    askedFor(bench, `${name}, again`);
  }
  const n = await shipment(bench, "label-attached");
  const given = { idempotencyKey: next() };
  const voids = { action: "void-label", status: "awaiting-label" };
  await tells(bench, "a void", ask(bench, giveBack, n, given), voids, true);
  askedFor(bench, "a void", ["refund"]);
  await follows(bench, n, "awaiting-label");
  await tells(bench, "a void, again", ask(bench, giveBack, n, given), voids, false);
  await tells(bench, "a void as the next step", ask(bench, advance, n, given), voids, true);
  askedFor(bench, "a void, again", []);
  await bothWays(bench);
  await sameKept(bench, "what was kept of labels", 54);
}

/** One key buys one label of this size and sender, by the tool and by its route, whichever comes first. */
async function bothWays(bench: Bench) {
  const words = { lengthInches: "packageLengthInches", widthInches: "packageWidthInches" } as const;
  const more = { heightInches: "packageHeightInches", weightOunces: "packageWeightOunces" } as const;
  const names = Object.entries({ ...words, ...more }) as readonly (readonly [keyof typeof size, string])[];
  const sizes = Object.fromEntries(names.map(([name, field]) => [field, size[name]]));
  for (const first of ["tool", "route"]) {
    const n = await shipment(bench, "awaiting-label");
    const sender = shop(n, { street2: "Apt 2", phone: "5551234567" });
    const from = Object.entries(sender).map(([name, value]) => [
      `sender${name[0]!.toUpperCase()}${name.slice(1)}`,
      value,
    ]);
    const idempotencyKey = next();
    const given = { idempotencyKey, sender, package: size, overrideReason: " It moved " };
    const body = { ...Object.fromEntries(from), ...sizes, overrideReason: "It moved" };
    const label = { trackingIdentifier: trackingOf(n) };
    const routed = async (name: string) => {
      await bench.compare.same(name, 200, step(bench, n, "label/purchase", idempotencyKey, body));
      await align(bench);
    };
    if (first === "route") await routed("a label by its route");
    await tells(bench, `a label by the ${first} first`, ask(bench, buy, n, given), label, first === "tool");
    if (first === "tool") await routed("the same label by its route");
    askedFor(bench, `a label by the ${first} first`, all);
    const other = { ...given, package: { ...size, lengthInches: 8 } };
    await tells(bench, `another size by the key of the ${first}`, ask(bench, buy, n, other), null, false);
    askedFor(bench, `another size by the key of the ${first}`, []);
  }
}

/** The buyer's bank disputes the payment before a step, or after it. */
export async function disputes(bench: Bench) {
  for (const [hold, words] of [
    ["open", disputed],
    ["lost", lost],
  ] as const)
    for (const [status, tool] of [
      ["awaiting-package", advance],
      ["packing", advance],
      ["awaiting-label", buy],
      ["label-attached", send],
    ] as const) {
      const name = `${tool} of a shipment ${status} while it is ${hold}`;
      const n = await shipment(bench, status, { hold });
      const what = ask(bench, tool, n);
      await tells(bench, name, what, words, false);
      await isWon(bench, n);
      const answers = await tells(bench, `${name}, after it was won`, what, null, true);
      bench.compare.note(`${name}, after it was won`, wrong(answers));
      const later = await shipment(bench, status);
      const done = ask(bench, tool, later);
      const told = content(await tells(bench, `${name}, before`, done, null, true)) ?? {};
      await dispute(bench, later, hold);
      await tells(bench, `${name}, told after`, done, told, false);
      askedFor(bench, name);
    }
  await sameKept(bench, "what was kept of disputes", 30);
}

/** Somebody else changes a shipment first. */
export async function heldUp(bench: Bench) {
  const beside =
    (n: number, version: number, [eventType, payload]: Stored) =>
    (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: bench.databases.on(side, context) }).appendToStreamsInTransaction(client, [
        {
          streamId: ofStream(n),
          expectedVersion: version,
          context: by(id("usr", 9)),
          events: [{ eventType, payload: payload as never }],
        },
      ]);
  for (const [name, status, tool, event] of [
    ["the same step", "awaiting-package", advance, started],
    ["a problem", "awaiting-package", advance, did("exception-raised", { exceptionType: "other" })],
    ["an end", "packing", report, did("cancelled")],
  ] as const) {
    const n = await shipment(bench, status);
    const what = ask(bench, tool, n);
    const its = `${tool} behind ${name}`;
    await held.blocking(
      bench,
      beside(n, histories[status]().length + 1, event),
      async (release) => {
        const answer = same(bench.compare, its, 200, what);
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await align(bench);
    await tells(bench, `${its}, again`, what, null);
  }
  await sameKept(bench, "what was kept of who was not first", 6);
}

/** Where something cannot be read or stored, the caller is told no more than that, and nobody is asked for a label. */
export async function failures(bench: Bench) {
  const fresh = await shipment(bench, "awaiting-package");
  const packed = await shipment(bench, "awaiting-label");
  const full = await shipment(bench, "label-attached");
  for (const table of [
    "event_store_events",
    "fulfillment_shipment_pages",
    "fulfillment_shipment_conflict_pages",
    "fulfillment_postage_label_operations",
    "fulfillment_payment_dispute_holds",
  ])
    await without(bench, context, table, async () => {
      for (const [tool, n] of [
        [advance, fresh],
        [buy, packed],
        [giveBack, full],
        [send, full],
        [report, fresh],
      ] as const) {
        const name = `${tool} without ${table}`;
        expected(bench, name, await same(bench.compare, name, 200, ask(bench, tool, n)), internal);
      }
    });
  await align(bench);
  askedFor(bench, "what nobody can read", []);
  await sameKept(bench, "what was kept of failures", 25);
}

const chosen = "fulfillment.shipment-next-step-chosen.v1";
const receipt = "fulfillment.mutation-attempt-closed.v1";

/** The host dies at each point of a next step. The same key goes on with the step it chose. */
export async function deaths(bench: Bench) {
  const start = { action: "start-packing", version: 2 };
  for (const [name, write, isStored] of [
    ["the choice", held.inserted(chosen), false],
    ["the step", held.inserted("fulfillment.shipment.packing-started"), false],
    ["the receipt", held.inserted(receipt), false],
    ["the commit", held.committing(receipt), true],
  ] as const satisfies readonly (readonly [string, Caught, boolean])[]) {
    const what = ask(bench, advance, await shipment(bench, "awaiting-package"));
    await dies(bench, [name, write, isStored], what, 200);
    await freed(bench);
    await tells(bench, `the next step after a death at ${name}`, what, start, !isStored);
    await tells(bench, `the next step after a death at ${name}, again`, what, start, false);
  }
  // Here the step was chosen and not yet done.
  const at = ask(bench, advance, await shipment(bench, "awaiting-package"));
  await dies(bench, ["the commit of the choice", held.committing(chosen), true], at, 200);
  await freed(bench);
  await tells(bench, "the next step after a death at the commit of the choice", at, start, true);
  await tells(bench, "the next step after a death at the commit of the choice, again", at, start, false);
  const what = ask(bench, advance, await shipment(bench, "awaiting-package"));
  await leaves(bench, held.inserted(receipt), what, 3);
  await freed(bench);
  await align(bench);
  await tells(bench, "the next step of a caller who left", what, start, false);
  await throwAway(bench);
}

/** Both sides have stored the same. */
export async function stored({ compare, databases }: Bench) {
  const operations = "fulfillment_postage_label_operations";
  for (const [table, key, row] of [
    [
      `(SELECT * FROM ${operations} WHERE operation_kind <> 'orphan-label-void')`,
      "operation_key",
      "to_jsonb(row) - '{claim_token,claim_expires_at}'::text[] || jsonb_build_object('is_claimed', claim_token IS NOT NULL)",
    ],
    ["event_store_streams", "stream_id", "to_jsonb(row)"],
    ["event_store_events", "stream_id, stream_version", "to_jsonb(row) - 'global_position'"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT (${row})::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
}

/** Many at once, half of them at either host. A key makes one step, and the carrier sells one label. */
export async function crowds(bench: Bench) {
  const { compare, carriers, databases } = bench;
  const isRefused = (text: string) => text.includes('"isError":true');
  const made = "SELECT count(*) FROM event_store_events WHERE stream_id = $1 AND event_type = $2";
  for (let round = 0; round < 3; round += 1)
    for (const [status, kind, act] of [
      ["awaiting-package", "fulfillment.shipment.packing-started", null],
      ["awaiting-label", "fulfillment.shipment.label-attached", "buy"],
    ] as const)
      for (const isOne of [true, false]) {
        const name = `${isOne ? "one key" : "many keys"} for a shipment ${status}`;
        const n = await shipment(bench, status);
        const what = ask(bench, advance, n);
        const asks = Array.from({ length: crowded }, () => (isOne ? what : ask(bench, advance, n)));
        await freed(bench);
        const answers = await atOnce(bench, name, [200], asks);
        const isDone = answers.some(({ text }) => !isRefused(text));
        compare.note(name, isDone ? null : answers.map(({ text }) => text).join(" | "));
        const native = databases.on("native", context);
        const { rows } = await native.query<{ count: string }>(made, [ofStream(n), kind]);
        compare.note(name, rows[0]!.count === "1" ? null : `${rows[0]!.count} steps`);
        const sales = carriers!.native.asked().filter((one) => one.act === act).length;
        compare.note(name, act === null || sales === 1 ? null : `${sales} labels`);
        await freed(bench);
        for (const door of isOne ? doors : []) {
          const { text } = await compare.alone(`${name}, after all`, "native", what, door);
          compare.note(`${name}, after all`, isRefused(text) ? text : null);
        }
      }
  await gaps(bench);
  await throwAway(bench);
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const shipments = "/api/marketplace/account/sales/shipments/{id}";
  const left = (route: string) => ({ PLATFORM_API_NATIVE_EXCEPT: route });
  const step = (to: string) => left(`POST ${shipments}/${to}`);
  const ofLabels = [advance, buy, giveBack];
  await underSettings(bench, Object.fromEntries(changes.map((tool) => [tool, ask(bench, tool, 9_999)])), [
    ["without Fulfillment", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, changes],
    ["with every change left", left("fulfillment:writes"), changes],
    ["with what was sold left", left(`GET ${shipments}`), changes],
    ["without an account at the carrier", { EASYPOST_API_KEY: "" }, ofLabels],
    ["with an account nobody can read", { EASYPOST_MODE: "live" }, ofLabels],
    ["with the start left", step("packing/start"), [advance]],
    ["with packing left", step("pack"), [advance]],
    ["with labels left", step("label/purchase"), [advance, buy]],
    ["with voids left", step("label/void"), [advance, giveBack]],
    ["with parcels that leave left", step("dispatch"), [advance, send]],
    ["with parcels that arrive left", step("deliver"), [advance]],
    ["with parcels that come back left", step("return"), [advance]],
    ["with problems left", step("exception"), [advance, report]],
    ["with ends left", step("cancel"), [advance, callOff]],
  ]);
  await throwAway(bench);
}

/** No log tells an address or a secret. */
export async function logs(bench: Bench) {
  await agents.logs(bench);
  const { compare, hosts } = bench;
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const word of [addressWords, "Side St", "Main St", "Market St"])
      compare.note(name, text.includes(word) ? "tells an address" : null);
}
