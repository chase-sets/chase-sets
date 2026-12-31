import { request as httpRequest } from "node:http";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import { numbered, states as pages } from "./fulfillment-fixtures";
import {
  addressWords,
  attempts,
  created,
  did,
  digest,
  key,
  notTheirs,
  ofStream,
  unreadable,
  type Data,
  type Stored,
} from "./fulfillment-histories";
import { bySide, commandCenter, received, sent } from "./fulfillment-reads";
import { recovery } from "./fulfillment-settings";
import { publicHost } from "./hosts";
import * as held from "./identity-attempts";
import { ago, day } from "./times";

const context = "fulfillment";
const align = (bench: Bench) => held.align(bench, context);
const stored = (bench: Bench) => held.events(bench, "native", context);
const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
} as unknown as EventStoreContext;

/** The lines of every shipment made here. The second was packed before the shipment was made. */
const [first, second] = [id("spl", 1), id("spl", 2)];
const line = (lineId: string, n: number, quantity: number, more: Data = {}) => ({
  lineId,
  orderLineId: id("oln", n),
  catalogItemId: id("cit", n),
  productId: `product_${n}`,
  itemTitle: "Charizard",
  itemSubtitle: null,
  productSummary: null,
  quantity,
  ...more,
});
const lines = [line(first, 1, 3), line(second, 2, 1, { packingConfirmedAt: ago(9 * day) })];

/** How many shipments were made and how many keys were used here. Each has a number of its own. */
let made = 3_000;
let asked = 3_000;
const nextKey = () => (asked += 1);

/** Stands for the order of whichever shipment an event is of. */
const ownOrder = "its own order";
/** An event that names an order names its shipment too, or a conflict could not be applied, nor anything after it. */
const eventsOf = (n: number, events: readonly Stored[]) =>
  events.map(([eventType, payload]) => ({
    eventType,
    payload: (payload.orderId === undefined
      ? payload
      : {
          shipmentId: id("shp", n),
          ...payload,
          orderId: payload.orderId === ownOrder ? id("ord", n) : payload.orderId,
        }) as never,
  }));

/** Stores these events of a shipment on both sides, after those it has. */
async function tell({ databases }: Bench, n: number, events: readonly Stored[], version = 0) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
      streamId: ofStream(n),
      expectedVersion: version || "no_stream",
      context: audit,
      events: eventsOf(n, events),
    });
}

/** The page a shipment has, without which it is neither sent nor cancelled. */
async function page({ databases }: Bench, n: number, change: Data = {}) {
  const row = numbered(n, { buyer_account_id: accounts.recovery, seller_account_id: accounts.owner, ...change });
  for (const side of sides) await insert(databases.on(side, context), "fulfillment_shipment_pages", row);
}

const making = (n: number) => created(id("shp", n), { orderId: id("ord", n), lines });

/** A new shipment of the owner that this happened to. */
async function begun(bench: Bench, events: readonly Stored[] = []) {
  made += 1;
  await tell(bench, made, [making(made), ...events]);
  await page(bench, made);
  return made;
}

type Change = Readonly<{ to: string; body?: unknown }>;
const start: Change = { to: "packing/start" };
const confirm: Change = { to: `packing/lines/${first}`, body: { confirmed: true } };
const clear: Change = { to: `packing/lines/${first}`, body: { confirmed: false } };
const count = (confirmedQuantity: unknown): Change => ({ to: `packing/lines/${first}`, body: { confirmedQuantity } });
const pack = (packageCount: unknown = 1): Change => ({ to: "pack", body: { packageCount } });
const dispatch: Change = { to: "dispatch" };
const deliver: Change = { to: "deliver" };
const except = (exceptionType: unknown = "other", notes: unknown = null): Change => ({
  to: "exception",
  body: { exceptionType, notes },
});
const cancel: Change = { to: "cancel" };
const giveBack = (reason: unknown = null): Change => ({ to: "return", body: { reason } });

/** A change of a shipment with a key of its own, unless another change had it. */
const ask = (
  { at }: Bench,
  shipment: number | string,
  { to, body }: Change,
  n = nextKey(),
  caller: CallerName = "owner",
) => at(`${sent(shipment)}/${to}`, caller, { method: "POST", body, headers: { "idempotency-key": key(n) } });

type Refused = Readonly<{ error: Readonly<{ code: string; message: string }> }>;

/** Looks at what the native side says of a refusal. */
async function refused(bench: Bench, name: string, change: Ask, right: string, door: "front" | "back" = "front") {
  const { native } = await bench.compare.same(name, 400, change, { door });
  if (native.status !== 400) return;
  const { code, message } = native.json<Refused>().error;
  bench.compare.note(name, code === "validation_failed" && message.includes(right) ? null : `says ${message}`);
}
const busy = "Shipment Group admission is busy";
const notFound = "not found";
const ours = "our side";
const reviewed = "while Stripe reviews";

const started = did("packing-started", { startedAt: ago(8 * day) });
const confirmed = did("packing-line-confirmed", { lineId: first, confirmedAt: ago(8 * day) });
const prepared = did("package-prepared", { packageCount: 1, preparedAt: ago(7 * day) });
const labelled = did("label-attached", {
  postageProviderLabelId: "label-1",
  trackingIdentifier: "9400",
  attachedAt: ago(6 * day),
});
const dispatched = did("dispatched", { dispatchedAt: ago(5 * day) });
const conflict = (origin: string, orderId: string = ownOrder) =>
  did("cancellation-conflict-recorded", { orderId, origin, reason: "asked-for", shipmentStatus: "packing" });
const calledOff = conflict("order-cancelled");
const voided = (refundStatus: string) => did("label-voided", { refundStatus, voidedAt: ago(day) });

/** What an order group asked of shipment `n`, up to each step. */
const grouped = (n: number, steps: number): readonly Stored[] => {
  const request = {
    contractVersion: "order-group-admission/v1",
    requestId: "request-1",
    sourceGeneration: 1,
    draftKey: "draft-1",
    anchorShipmentId: id("shp", n),
    anchorOrderId: id("ord", n),
    proposedMemberOrderId: id("ord", 1),
    groupId: "ogr_01ARYZ6S41TSV4RRFFQ69G5FAV",
    quoteFingerprint: "quote-1",
  };
  const admission = (step: string, own: Data): Stored => [
    `fulfillment.shipment-group.admission-${step}`,
    { ...request, ...own },
  ];
  const at = "2026-12-20T00:00:00.000Z";
  return [
    admission("reserved", { reservedAt: at, shipmentVersion: 1 }),
    admission("committed", { anchorOrderVersion: 1, committedAt: at, shipmentVersion: 2 }),
    admission("released", { reason: "group-dissolved", releasedAt: at, shipmentVersion: 3 }),
  ].slice(0, steps);
};

const changes = {
  start,
  confirm,
  clear,
  count: count(2),
  pack: pack(),
  dispatch,
  deliver,
  except: except(),
  cancel,
  return: giveBack("Asked for"),
} as const;
type Named = keyof typeof changes;
const all = Object.keys(changes) as Named[];

const packing: readonly Named[] = ["start", "confirm", "clear", "count", "except"];
const box = [prepared, labelled];
const away = [...box, dispatched];
/** Every state a shipment can be in, by how it came to it, and what may be done with it then. */
const states: readonly (readonly [name: string, events: readonly Stored[] | number, may: readonly Named[]])[] = [
  ["that is new", [], ["start", "except"]],
  ["that is called off before it is packed", [calledOff], ["start", "except"]],
  ["that is being packed", [started], packing],
  ["that is packed but for the box", [started, confirmed], [...packing, "pack"]],
  ["that is called off while it is packed", [started, calledOff], [...packing, "cancel"]],
  ["that has another conflict", [started, conflict("payment-fraud-warning")], packing],
  ["that is called off by another order", [started, conflict("order-cancelled", id("ord", 1))], packing],
  ["that needs a label", [started, confirmed, prepared], ["pack", "except"]],
  ["that needs a label and is called off", [prepared, calledOff], ["pack", "except", "cancel"]],
  ["that has a label", box, ["pack", "dispatch", "except"]],
  ["that has a label and is called off", [...box, calledOff], ["pack", "dispatch", "except"]],
  ["whose label is given back", [...box, voided("submitted")], ["pack", "except"]],
  ["whose label is not taken back", [...box, voided("rejected")], ["pack", "dispatch", "except"]],
  ["on its way", away, ["pack", "dispatch", "deliver", "except", "return"]],
  ["held up on its way", [...away, did("exception-raised")], ["pack", "deliver", "except", "return"]],
  ["held up before it was packed", [did("exception-raised")], ["deliver", "except", "return"]],
  ["that arrived", [...away, did("delivered")], ["pack", "deliver"]],
  ["that came back", [...away, did("returned")], ["pack", "return"]],
  ["that is cancelled", [started, calledOff, did("cancelled")], []],
  ["that a group is about to hold", 1, []],
  ["that a group holds", 2, []],
  ["that a group let go", 3, ["start", "except"]],
];

/** Every change of a shipment in every state, and the same request again at the other host. */
export async function everyState(bench: Bench) {
  const { compare } = bench;
  for (const [name, events, may] of states)
    for (const [n, change] of all.entries()) {
      const history = typeof events === "number" ? grouped(made + 1, events) : events;
      const request = ask(bench, await begun(bench, history), changes[change]);
      const does = may.includes(change);
      const [door, other] = n % 2 ? (["back", "front"] as const) : (["front", "back"] as const);
      await compare.same(`${change} of a shipment ${name}`, does ? 200 : 400, request, { door });
      const again = does ? 200 : 400;
      for (const next of [other, door])
        await compare.same(`${change} of a shipment ${name}, again ${next}`, again, request, { door: next });
    }
  for (const change of [start, pack(), except(), cancel]) {
    const shipment = await begun(bench, grouped(made + 1, 1));
    await refused(bench, `${change.to} of what a group is about to hold`, ask(bench, shipment, change), busy);
  }
}

const courseOf: Readonly<Record<string, readonly (Change | Stored)[]>> = {
  delivered: [
    ...[start, confirm, confirm, clear, clear, count(1), count("2"), pack(), count(3), pack(2), pack(7)],
    labelled,
    ...[dispatch, except("carrier-delay", " late "), deliver, deliver, except()],
  ],
  returned: [
    ...[start, confirm, pack()],
    labelled,
    ...[dispatch, except(" Damaged-Package "), except("other", ""), giveBack(" x "), giveBack()],
  ],
  cancelled: [start, calledOff, cancel, cancel, except(), start],
};
const isChange = (step: Change | Stored): step is Change => "to" in step;

/** A shipment from its first line to its end, each step at the other host than the last. */
export async function courses(bench: Bench) {
  const { compare, databases, at } = bench;
  const last = async () => {
    const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
    return Number((await databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
  };
  for (const [n, [end, steps]] of Object.entries(courseOf).entries()) {
    const shipment = await begun(bench);
    let version = 1;
    for (const [step, change] of steps.entries()) {
      if (!isChange(change)) {
        await tell(bench, shipment, [change], version);
        version += 1;
        continue;
      }
      const name = `${end}, step ${step}: ${change.to}`;
      const number = nextKey();
      const { typescript, native } = await compare.ask(
        ask(bench, shipment, change, number),
        (step + n) % 2 ? "back" : "front",
      );
      compare.note(name, typescript.status === native.status ? null : `is ${typescript.status} and ${native.status}`);
      compare.note(name, compare.twins.difference(typescript.text, native.text));
      const found = at(recovery(shipment), "owner", { headers: { "idempotency-key": key(number) } });
      await compare.same(`${name}, looked up`, 200, found);
      if (native.status !== 200) continue;
      version = native.json<Readonly<{ version: number }>>().version;
      const another = ask(bench, shipment, change === start ? except() : start, number);
      await compare.same(`${name}, its key for another change`, 400, another);
    }
    // Whoever reads the shipment after the change waits for it.
    const read = after(bench, sent(shipment), { [context]: await last() });
    await compare.same(`the ${end} shipment before it is applied`, 503, read);
    await bench.sync();
    const { native } = await compare.same(`the ${end} shipment`, 200, read);
    const { status } = native.json<Readonly<{ status: string }>>();
    compare.note(`the ${end} shipment`, status === end ? null : `is ${status}`);
  }
}

type Body = readonly [name: string, body: unknown, status: number | null];
/** Numbers and what JavaScript makes one of. What each is answered is for the TypeScript API to say. */
const odd = [[], ["1"], [1, 2], {}, true, "", " 2 ", "0x2", "two", -1, 0, 1.5, 4, 1e21];
const notJson = (status: number): readonly Body[] => [
  ["no JSON", "{", status],
  ["nothing", "", status],
];
const lineBodies: readonly Body[] = [
  ...notJson(200),
  ["null", "null", 500],
  ["a list", [], 200],
  ["a text", '"confirmed"', 200],
  ["an empty object", {}, 200],
  ["a text for yes", { confirmed: "true" }, 200],
  ["another text", { confirmed: "yes" }, 200],
  ["a number", { confirmed: 1 }, 200],
  ["a quantity that is null", { confirmed: true, confirmedQuantity: null }, 200],
  ["a byte order mark", '\ufeff{"confirmed":true}', 200],
  ["a name twice", '{"confirmed":true,"confirmed":false}', 200],
  ["a quantity below zero", '{"confirmedQuantity":-0.0}', 200],
  ...odd.map((value): Body => [`the quantity ${JSON.stringify(value)}`, { confirmedQuantity: value }, null]),
];
const packBodies: readonly Body[] = [
  ...notJson(500),
  ["null", "null", 400],
  ["a list", [], 200],
  ["an empty object", {}, 200],
  ["no count", { packageCount: null }, 200],
  ...odd.map((value): Body => [`the count ${JSON.stringify(value)}`, { packageCount: value }, null]),
];
const exceptionBodies: readonly Body[] = [
  ...notJson(500),
  ["null", "null", 400],
  ["an empty object", {}, 200],
  ["a kind nobody has", { exceptionType: "late" }, 400],
  ["an empty kind", { exceptionType: " " }, 400],
  ["a kind that is a list", { exceptionType: ["Lost-In-Transit"] }, 200],
  ["a kind in other spaces", { exceptionType: "\u00a0OTHER\ufeff" }, 200],
  ["notes that are none", { notes: 5 }, 200],
  ["odd notes", { notes: ` ${addressWords} é🐉\u2028"\\ ` }, 200],
  ["notes nobody can store", { notes: "a\u0000b" }, 400],
];
const returnBodies: readonly Body[] = [
  ...notJson(200),
  ["null", "null", 400],
  ["a list", [], 200],
  ["a reason that is none", { reason: 5 }, 200],
  ["a reason of spaces", { reason: " \t" }, 200],
  ["an odd reason", { reason: ` ${addressWords} é🐉 ` }, 200],
];

/** What a body may hold, and what is made of it. */
export async function bodies(bench: Bench) {
  const { compare } = bench;
  const to = `packing/lines/${first}`;
  for (const [what, events, path, asks] of [
    ["a line", [started], to, lineBodies],
    ["a line of another shipment", [started], `packing/lines/${id("spl", 9)}`, [["yes", { confirmed: true }, 400]]],
    ["a line by an odd name", [started], "packing/lines/%F0%9F%90%89%201", [["yes", { confirmed: true }, 400]]],
    [
      "a line that was packed before",
      [started],
      `packing/lines/${second}`,
      [
        ["yes", { confirmed: true }, 200],
        ["no", {}, 200],
      ],
    ],
    ["a box", [started, confirmed], "pack", packBodies],
    ["an exception", away, "exception", exceptionBodies],
    ["a return", away, "return", returnBodies],
    // Nobody looks at the body of these.
    ["a start", [], "packing/start", notJson(200)],
    ["a dispatch", box, "dispatch", notJson(200)],
    ["a delivery", away, "deliver", notJson(200)],
    ["a cancellation", [started, calledOff], "cancel", [["null", "null", 200]]],
  ] as const satisfies readonly (readonly [string, readonly Stored[], string, readonly Body[]])[])
    for (const [said, body, status] of asks as readonly Body[]) {
      const name = `${what} with ${said}`;
      const request = ask(bench, await begun(bench, events), { to: path, body });
      const { typescript } = status === null ? await compare.ask(request) : { typescript: { status } };
      await compare.same(name, typescript.status, request);
      // What cannot be stored takes a position of the TypeScript API alone.
      await align(bench);
    }
  // JavaScript reads these, and the native host does not. Neither is taken for an empty body.
  for (const [what, events, path] of [
    ["a line", [started], to],
    ["a box", [started, confirmed], "pack"],
    ["an exception", away, "exception"],
    ["a return", away, "return"],
  ] as const satisfies readonly (readonly [string, readonly Stored[], string])[])
    for (const [said, body] of [
      ["half of a character", '{"exceptionType":"other","note":"\\ud800"}'],
      ["a number past all others", '{"exceptionType":"other","note":1e999}'],
    ] as const) {
      const name = `${what} with ${said}`;
      const shipment = await begun(bench, events);
      const before = await stored(bench);
      const { text } = await compare.alone(name, "native", ask(bench, shipment, { to: path, body }), "front", 400);
      compare.note(name, text.includes(ours) ? null : text);
      compare.note(name, (await stored(bench)) === before ? null : "is stored");
    }
}

/** Those who act for another account than the owner's. */
const others: ReadonlySet<string> = new Set<CallerName>([
  "stranger",
  "recovery",
  "platform admin",
  "platform admin's agent of the catalog only",
]);

export async function callers(bench: Bench) {
  const { compare, fixture, at } = bench;
  const shipment = await begun(bench);
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const change of all) {
      const who = `${change} by ${name}`;
      const request = ask(bench, shipment, changes[change], nextKey(), name as CallerName);
      const status = refusal(caller, "fulfillment.manage");
      if (status === null && others.has(name)) await refused(bench, who, request, notFound);
      // An exception would end the packing the next caller goes on with.
      else if (status !== null || change !== "except")
        await compare.same(who, status ?? (packing.includes(change) ? 200 : 400), request);
    }
  for (const { to } of Object.values(changes))
    for (const bad of [null, "", "1", key(1).toUpperCase().replace("8000", "C000"), `${key(1)}, ${key(1)}`])
      for (const caller of ["owner", "nobody"] as const) {
        const headers: Record<string, string> = bad === null ? {} : { "idempotency-key": bad };
        const name = `${to} with the key ${JSON.stringify(bad)} by ${caller}`;
        const request = at(`${sent(shipment)}/${to}`, caller, { method: "POST", body: "{", headers });
        const { native } = await compare.same(name, 400, request);
        compare.note(name, native.json<Refused>().error.code === "invalid_idempotency_key" ? null : native.text);
      }
}

/** Shipments that are not the caller's or cannot be read, keys that were used, and payments under review. */
export async function histories(bench: Bench) {
  const { compare, databases } = bench;
  const everywhere = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, context).query(sql, [...values]);
  };
  const before = await stored(bench);
  for (const [name, shipment] of Object.entries({ ...notTheirs, "no such shipment": 9_999, "a name": "🐉" }))
    for (const change of all) {
      // Its own seller is told that something in it is another tenant's.
      const right = name === "tenants" ? "authority is unavailable" : notFound;
      await refused(bench, `${change} of what is not theirs: ${name}`, ask(bench, shipment, changes[change]), right);
    }
  for (const change of [start, dispatch, cancel]) {
    await refused(bench, `${change.to} of one with an unknown event`, ask(bench, unreadable.type, change), ours);
    await refused(bench, `${change.to} of another's that is odd`, ask(bench, unreadable.another, change), notFound);
    // The TypeScript API says of a shipment without lines that it must have one.
    const name = `${change.to} of one without lines`;
    const request = ask(bench, unreadable.lines, change);
    await compare.alone(name, "typescript", request, "front", 400);
    const { text } = await compare.alone(name, "native", request, "front", 400);
    compare.note(name, text.includes(ours) ? null : text);
  }
  for (const [n, { name }] of attempts.entries())
    for (const change of [start, except()])
      await compare.same(`${change.to} with the key of ${name}`, 400, ask(bench, 101, change, n + 1));
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");

  // What an agent's key was given to do binds the agent's own tools, and nobody who names the change.
  for (const [name, action, sameOne] of [
    ["this step", "dispatch", true],
    ["another step", "raise-exception", true],
    ["another shipment", "dispatch", false],
  ] as const) {
    const [shipment, number] = [await begun(bench, box), nextKey()];
    const chosen = {
      schemaVersion: 1,
      shipmentId: id("shp", sameOne ? shipment : 101),
      action,
      requestHash: "0".repeat(64),
    };
    for (const side of sides)
      await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
        streamId: `fulfillment.next-shipment-step-tnt_identity-${accounts.owner}-${digest(number, accounts.owner)}`,
        expectedVersion: "no_stream",
        context: audit,
        events: [{ eventType: "fulfillment.shipment-next-step-chosen.v1", payload: chosen }],
      });
    const request = ask(bench, shipment, dispatch, number);
    await compare.same(`one sent with a key an agent has for ${name}`, 200, request);
    await compare.same(`one sent with a key an agent has for ${name}, again`, 200, request);
    const found = bench.at(recovery(shipment), "owner", { headers: { "idempotency-key": key(number) } });
    await compare.same(`one sent with a key an agent has for ${name}, looked up`, 200, found);
  }

  // Without its page, or with one that names somebody else, a shipment is neither sent nor cancelled.
  for (const [name, seller] of [
    ["without a page", null],
    ["whose page names another", accounts.stranger],
  ] as const)
    for (const [change, events, status] of [
      [dispatch, box, 400],
      [cancel, [started, calledOff], 400],
      [start, [], 200],
    ] as const) {
      made += 1;
      await tell(bench, made, [making(made), ...events]);
      if (seller) await page(bench, made, { seller_account_id: seller });
      await compare.same(`${change.to} of a shipment ${name}`, status, ask(bench, made, change));
    }

  // What a shipment was made without is no reason to refuse it, but for what is null.
  for (const [name, missing] of [
    ["an order", "orderId"],
    ["a buyer", "buyerAccountId"],
    ["a destination", "shippingDestinationSnapshot"],
  ] as const)
    for (const nothing of [undefined, null])
      for (const [change, events] of [
        [start, []],
        [dispatch, box],
        [deliver, away],
        [cancel, [started, calledOff]],
      ] as const) {
        made += 1;
        const [type, data] = making(made);
        await tell(bench, made, [[type, { ...data, [missing]: nothing }], ...events]);
        await page(bench, made);
        const request = ask(bench, made, change);
        const { typescript, native } = await compare.ask(request);
        const who = `${change.to} of a shipment with ${nothing === null ? "null for" : "no"} ${name}`;
        compare.note(who, typescript.status === native.status ? null : `is ${typescript.status} and ${native.status}`);
        compare.note(who, compare.twins.difference(typescript.text, native.text));
      }

  let reviews = 0;
  const review = async (status: string, ...shipments: readonly number[]) => {
    reviews += 1;
    const row = {
      provider_review_id: `parity-review-${reviews}`,
      payment_id: id("pay", reviews),
      order_ids: [9_001, ...shipments].map((n) => id("ord", n)),
      buyer_account_id: accounts.recovery,
      status,
      opened_at: ago(day),
      updated_at: ago(day),
    };
    for (const side of sides) await insert(databases.on(side, context), "fulfillment_payment_fraud_review_holds", row);
  };
  const [one, off] = [await begun(bench, box), await begun(bench, [started, calledOff])];
  const request = ask(bench, one, dispatch);
  await review("closed", one, off);
  await review("opened", one, off);
  await refused(bench, "one whose payment is reviewed", request, reviewed);
  await compare.same("one that is called off while its payment is reviewed", 200, ask(bench, off, cancel));
  await everywhere("UPDATE fulfillment_payment_fraud_review_holds SET status = 'closed'");
  await compare.same("one whose review is over", 200, request);
  await compare.same("one whose review is over, again", 200, request);
  // What was done is told again while another review is open, and another request is refused.
  await review("opened", one);
  await compare.same("one on its way whose payment is reviewed, again", 200, request);
  await refused(bench, "one on its way whose payment is reviewed", ask(bench, one, dispatch), reviewed);

  await everywhere("ALTER TABLE fulfillment_payment_fraud_review_holds RENAME TO parity_holds");
  const unread = ask(bench, await begun(bench, box), dispatch);
  await refused(bench, "one nobody can tell is reviewed", unread, ours);
  await everywhere("ALTER TABLE parity_holds RENAME TO fulfillment_payment_fraud_review_holds");
  await compare.same("one that is not reviewed after all", 200, unread);

  const gap = await begun(bench, [started, confirmed]);
  const move = (from: number, to: number) =>
    everywhere("UPDATE event_store_events SET stream_version = $1 WHERE stream_id = $2 AND stream_version = $3", [
      to,
      ofStream(gap),
      from,
    ]);
  await move(2, 5);
  await refused(bench, "a box for a history with a gap", ask(bench, gap, pack()), ours);
  await move(5, 2);
  await compare.same("a box for a history without one", 200, ask(bench, gap, pack()));
}

/** What takes a shipment further, and the states in which a dispute of its payment holds it. */
const goesOn: readonly Named[] = ["start", "confirm", "count", "pack", "dispatch", "deliver"];
const [cancelledAs] = did("cancelled");
const isHere = (events: readonly Stored[]) => !events.some((event) => event === dispatched || event[0] === cancelledAs);

/** Shipments whose buyer's bank disputed the payment, while it decides and after it did. */
export async function disputed(bench: Bench) {
  const { compare, databases, at } = bench;
  const everywhere = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, context).query(sql, [...values]);
  };
  const table = "fulfillment_payment_dispute_holds";
  let disputes = 0;
  const dispute = async (state: "inquiry" | "open" | "won" | "lost", ...shipments: readonly number[]) => {
    disputes += 1;
    const row = {
      provider_dispute_id: `parity-dispute-${disputes}`,
      payment_id: id("pay", disputes),
      order_ids: `{${[9_001, ...shipments].map((n) => id("ord", n)).join(",")}}`,
      state,
      amount: "12.00",
      disputed_at: state === "inquiry" ? null : ago(day),
      reported_at: ago(day),
      ended_at: state === "won" || state === "lost" ? ago(day) : null,
    };
    for (const side of sides) await insert(databases.on(side, context), table, row);
    return row.provider_dispute_id;
  };
  const ends = (which: string, state: "won" | "lost") =>
    everywhere(`UPDATE ${table} SET state = $1, ended_at = $2 WHERE provider_dispute_id = $3`, [state, ago(0), which]);
  const held = async (name: string, request: Ask, words: string, door: "front" | "back" = "front") => {
    const { native } = await compare.same(name, 409, request, { door });
    if (native.status !== 409) return;
    const { code, message } = native.json<Refused>().error;
    compare.note(name, code === "payment_disputed" && message.includes(words) ? null : native.text);
  };
  const [open, lost] = ["disputed its payment", "took its payment back"];

  for (const [name, events, may] of states) {
    if (typeof events === "number") continue;
    for (const [n, change] of all.entries()) {
      const shipment = await begun(bench, events);
      const [state, words] = n % 2 ? (["open", open] as const) : (["lost", lost] as const);
      await dispute(state, shipment);
      const request = ask(bench, shipment, changes[change]);
      for (const door of ["front", "back"] as const) {
        const what = `${change} of a shipment ${name} whose payment is ${state}, ${door}`;
        if (goesOn.includes(change) && isHere(events)) await held(what, request, words, door);
        else await compare.same(what, may.includes(change) ? 200 : 400, request, { door });
      }
    }
  }

  // The bank asks first, then disputes, then gives the money back. What was refused goes on with its key.
  const one = await begun(bench, box);
  const request = ask(bench, one, dispatch);
  await dispute("won", one);
  await dispute("open", one - 1);
  const first = await dispute("open", one);
  await held("one that is disputed", request, open);
  const second = await dispute("lost", one);
  await held("one that is disputed and lost", request, open);
  await ends(first, "won");
  await held("one that won one dispute and lost another", request, lost);
  await compare.same("one that is lost, as it is read", 200, at(sent(one), "owner"));
  await ends(second, "won");
  await compare.same("one that won", 200, request);
  await dispute("open", one);
  // It has left, so it is told again and nothing holds it.
  await compare.same("one that won, again", 200, request);
  await compare.same("one that left, which arrives", 200, ask(bench, one, deliver));

  const asking = await begun(bench);
  await dispute("inquiry", asking);
  await compare.same("one the bank only asks about", 200, ask(bench, asking, start));
  // What was done before the dispute is told again.
  const packed = await begun(bench, [started, confirmed]);
  const before = ask(bench, packed, pack());
  await compare.same("a box before the dispute", 200, before);
  await dispute("open", packed);
  await compare.same("a box before the dispute, again", 200, before);
  await held("another box", ask(bench, packed, pack(2)), open);

  // Both a review and a dispute hold it: the dispute is told.
  const both = await begun(bench, box);
  await dispute("open", both);
  const review = {
    provider_review_id: "parity-review-disputed",
    payment_id: id("pay", 9_001),
    order_ids: [id("ord", both)],
    buyer_account_id: accounts.recovery,
    status: "opened",
    opened_at: ago(day),
    updated_at: ago(day),
  };
  for (const side of sides) await insert(databases.on(side, context), "fulfillment_payment_fraud_review_holds", review);
  await held("one that is reviewed and disputed", ask(bench, both, dispatch), open);

  await everywhere(`ALTER TABLE ${table} RENAME TO parity_disputes`);
  const unread = ask(bench, await begun(bench), start);
  await refused(bench, "one nobody can tell is disputed", unread, ours);
  await everywhere(`ALTER TABLE parity_disputes RENAME TO ${table}`);
  await compare.same("one that is not disputed after all", 200, unread);

  // What its seller reads of a shipment in every state, and what its buyer does not.
  const some = pages.filter(({ n }) => n % 10 < 2);
  await dispute("open", ...some.filter(({ n }) => n % 10 === 0).map(({ n }) => n));
  await dispute("lost", ...some.filter(({ n }) => n % 10 === 1).map(({ n }) => n));
  const word = /"payment_?[hH]old":"(open|lost)"/g;
  const counted = async (name: string, path: string, caller: CallerName) =>
    (await compare.same(name, 200, at(path, caller))).native.text.match(word)?.length ?? 0;
  for (const { n, status, label } of some) {
    const isHeld = !["cancelled", "dispatched", "delivered", "returned"].includes(status);
    const told = await counted(`a disputed sale that is ${status}, ${label}`, sent(n), "stranger");
    // Its page has no time it was sent at, so only its status tells that it left.
    if (status !== "dispatched")
      compare.note(`a disputed sale that is ${status}`, told === (isHeld ? 1 : 0) ? null : `is told ${told} times`);
    const bought = await counted(`a disputed purchase that is ${status}, ${label}`, received(n), "recovery");
    compare.note(`a disputed purchase that is ${status}`, bought === 0 ? null : "tells its buyer");
  }
  for (const path of [commandCenter, `${bySide.sold}?limit=250`, `${bySide.sold}?limit=250&offset=250`]) {
    const told = await counted(`${path} with disputes`, path, "stranger");
    if (path === commandCenter) compare.note(path, told > 0 ? null : "tells no dispute");
  }
  const bought = await counted("what was bought with disputes", `${bySide.bought}?limit=250`, "recovery");
  compare.note("what was bought with disputes", bought === 0 ? null : "tells its buyer");
}

/** Somebody else has what a change needs, for a moment. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  type Hold = (client: PgPoolClient, side: Side) => Promise<unknown>;
  const row =
    (n: number): Hold =>
    (client) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [ofStream(n)]);
  const beside =
    (version: number, event: Stored) =>
    (n: number): Hold =>
    (client, side) =>
      createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
        { streamId: ofStream(n), expectedVersion: version, context: audit, events: eventsOf(n, [event]) },
      ]);
  const other = did("packing-line-unconfirmed", { lineId: second, unconfirmedAt: ago(day) });
  for (const [name, events, change, hold, status] of [
    ["that waits for a moment", [], start, row, 200],
    ["that somebody else makes first", [], start, beside(1, started), 200],
    ["that another line goes before", [started], confirm, beside(2, other), 200],
    ["that a cancellation goes before", [started], confirm, beside(2, did("cancelled")), 400],
  ] as const satisfies readonly (readonly [string, readonly Stored[], Change, (n: number) => Hold, number])[]) {
    const shipment = await begun(bench, events);
    const request = ask(bench, shipment, change);
    await held.blocking(
      bench,
      hold(shipment),
      async (release) => {
        const answer = compare.same(`a change ${name}`, status, request);
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await align(bench);
    await compare.same(`a change ${name}, again`, status, request);
  }
}

const step = "fulfillment.shipment.packing-started";
const receipt = "fulfillment.mutation-attempt-closed.v1";

/** The host dies before or while a change is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  for (const [name, write, isStored] of [
    ["the step", held.inserted(step), false],
    ["the receipt", held.inserted(receipt), false],
    ["the commit", held.committing(receipt), true],
  ] as const satisfies readonly (readonly [string, Caught, boolean])[]) {
    const request = ask(bench, await begun(bench), start);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", context), true, write));
    await compare.alone(`the other side at ${name}`, "typescript", request, "front", isStored ? 200 : 400);
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, request).then(
        ({ status }) => `answered ${status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died at ${name}`, await answer);
    });
    await until("the end of the write", async () => {
      const busy = await native.query<{ busy: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
      );
      return busy.rows[0]?.busy === false;
    });
    for (const drop of undo) await drop();
    await bench.restart();
    await align(bench);
    for (const door of ["front", "back"] as const) {
      const again = `the same change after a death at ${name}, ${door}`;
      const answers = await compare.same(again, 200, request, { door });
      const { version } = answers.native.json<Readonly<{ version: number }>>();
      compare.note(again, version === 2 ? null : `is version ${version}`);
    }
  }

  const request = ask(bench, await begun(bench), start);
  const before = await stored(bench);
  const undo = await trap(native, false, held.inserted(receipt));
  await holding(native, async (caught) => {
    const { path, headers } = request;
    const left = httpRequest({
      host: "127.0.0.1",
      port: bench.native().port,
      agent: false,
      method: "POST",
      path,
      headers: { ...headers, host: publicHost, "content-length": 0 },
    });
    left.on("error", () => {});
    left.end();
    await caught();
    left.destroy();
    // Long enough for the host to see it.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  await until("the change of a caller who left", async () => (await stored(bench)) === before + 2);
  await undo();
  await compare.alone("the same change on the other side", "typescript", request, "front", 200);
  await compare.same("the change of a caller who left, again", 200, request);
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  const number = async (sql: string, values: readonly unknown[] = []) =>
    Number((await native.query<{ count: string }>(`SELECT count(*) ${sql}`, [...values])).rows[0]!.count);
  for (let round = 0; round < 3; round += 1) {
    const [once, often] = [await begun(bench), await begun(bench)];
    const same = ask(bench, once, start);
    for (const [name, shipment, asks] of [
      ["one key many times", once, Array.from({ length: crowded }, () => same)],
      ["many keys for one step", often, Array.from({ length: crowded }, () => ask(bench, often, start))],
    ] as const) {
      const answers = await atOnce(bench, name, [200, 400], asks);
      compare.note(name, answers.some(({ status }) => status === 200) ? null : "nobody was first");
      // One that lost three times is told that it failed, and may be sent again.
      const lost = answers.find(({ status, text }) => status === 400 && !text.includes(ours));
      compare.note(name, lost ? lost.text : null);
      for (const request of asks) await compare.alone(`${name}, after all`, "native", request, "front", 200);
      const steps = await number("FROM event_store_events WHERE stream_id = $1 AND event_type = $2", [
        ofStream(shipment),
        step,
      ]);
      compare.note(name, steps === 1 ? null : `${steps} steps`);
    }
  }
  const gaps = await number(
    `FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  compare.note("gaps in a stream", gaps === 0 ? null : String(gaps));
}
