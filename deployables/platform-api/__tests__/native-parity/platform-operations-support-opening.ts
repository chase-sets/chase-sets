import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonValue } from "@chase-sets/primitives/json";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { expected } from "./payments-reads";
import { caseId, caseWords, flows } from "./platform-operations-case-fixtures";
import { crowd, dies, leaves, stored } from "./platform-operations-feedback";
import { operator, paths } from "./platform-operations-reads";
import {
  at,
  attempt,
  audit,
  begun,
  cancelled,
  closed,
  doors,
  during,
  each,
  members,
  nothing,
  opened,
  refused,
  signed,
  streamOf,
  tell,
  tries,
  type Door,
  type Line,
  type Of,
} from "./platform-operations-support-steps";
import { ago, day } from "./times";
import { deaths, times } from "./writes";

const context = "platform-operations";
const shipments = "support-shipment-source-projection";
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};

let ordered = 80_000;
/** An order of its own, which the owner bought from the stranger. */
export async function order({ databases }: Bench, change: Line = {}, lines = true) {
  const order_id = id("ord", (ordered += 1));
  const line = (lineId: string, more: Line) => ({
    lineId,
    listingId: id("lst", 1),
    itemTitle: ` ${caseWords} `,
    productSummary: " ",
    quantity: 2,
    gradedCard: null,
    ...more,
  });
  const gradedCard = { gradingCompany: " PSA ", grade: "10", certificationNumber: "" };
  for (const side of sides) {
    const db = databases.on(side, context);
    await insert(db, "support_order_sources", {
      order_id,
      buyer_account_id: accounts.owner,
      seller_account_id: accounts.stranger,
      status: "paid",
      total_amount: "62.5",
      created_at: ago(3 * day),
      updated_at: ago(day),
      return_context: JSON.stringify([line("line_b", {}), line("line_a", { quantity: 0, gradedCard })]),
      ...change,
    });
    for (const [line_id, amount] of [
      ["line_b", "12.50"],
      ["line_a", "50"],
    ] as const)
      if (lines)
        await insert(db, "support_order_affected_line_amounts", { order_id, line_id, amount, currency_code: "USD" });
  }
  return order_id;
}
let sent = 80_000;
const shipped = ({ databases }: Bench, order_id: string, delivered_at: string | null) => {
  const shipment_id = id("shp", (sent += 1));
  return Promise.all(
    sides.map((side) =>
      insert(databases.on(side, context), "support_shipment_sources", {
        shipment_id,
        order_id,
        buyer_account_id: accounts.owner,
        seller_account_id: accounts.stranger,
        status: delivered_at ? "delivered" : "label-purchased",
        delivered_at,
        created_at: ago(3 * day),
        updated_at: ago(day),
      }),
    ),
  ).then(() => shipment_id);
};
/** From here on the worker says that it has read every shipment, or that it reads them again. */
export const known = (bench: Bench, state = "active") =>
  everywhere(
    bench,
    `INSERT INTO event_projection_group_generations (target_context_name, projection_name, state, updated_at)
      VALUES ($1, $2, $3, now())
      ON CONFLICT (target_context_name, projection_name) DO UPDATE SET state = $3`,
    [context, shipments, state],
  );

const hashOf = ({ orderId, flowType, affectedLineIds = null }: Line) =>
  signed("open-support-request", { orderId, flowType, affectedLineIds });
/** A case that a buyer or a seller opens. */
const opens = (
  { at: ask }: Bench,
  body: Line,
  { key = attempt(), hash = hashOf(body), body: other, caller = "owner" }: Of = {},
): Ask =>
  ask(paths.cases, caller, {
    method: "POST",
    body: other ?? body,
    headers: { ...(key && { "Idempotency-Key": key }), ...(hash && { "X-Support-Request-Hash": hash }) },
  });
/** The kind that asks for no photos and no delivery. */
const plain = (orderId: string, more: Line = {}): Line => ({ orderId, flowType: "refund-status", ...more });
const already = "A support case is already open for this order.";
const claimed = "support.order-open-case.claimed";
const stores = [
  "support.support-request.opened",
  "support.support-request.affected-line-items-recorded",
  "support.support-request.participant-attempt-recorded",
  claimed,
] as const;

/** Every kind of case by either party, whose page then says the same. */
export async function everyKind(bench: Bench) {
  const { compare, at: ask } = bench;
  await known(bench);
  const { native } = await compare.same("the kinds of case", 200, ask(`${paths.cases}/flows`, "owner"));
  type Kind = Readonly<{
    flowType: string;
    openedBy: readonly string[];
    checklist: readonly Readonly<{ ownerRole: string; required: boolean; evidenceTypes: readonly string[] }>[];
  }>;
  const { items } = native.json<Readonly<{ items: readonly Kind[] }>>();
  const cases: string[] = [];
  for (const [n, flowType] of flows.entries())
    for (const [caller, role] of [
      ["owner", "buyer"],
      ["stranger", "seller"],
    ] as const) {
      const kind = items.find((item) => item.flowType === flowType)!;
      const needsPhotos = kind.checklist.some(
        (item) => item.required && item.ownerRole === role && item.evidenceTypes.includes("photo"),
      );
      const orderId = await order(bench);
      if (n % 2) await shipped(bench, orderId, ago(2 * day));
      const isTaken = kind.openedBy.includes(role) && !needsPhotos;
      const affectedLineIds = [null, ["line_a"], ["line_a", "line_b"]][n % 3];
      const { native: told } = await compare.same(
        `${flowType} by the ${role}`,
        isTaken ? 201 : 400,
        opens(bench, { orderId, flowType, affectedLineIds }, { caller }),
        { door: doors[n % 2]! },
      );
      if (isTaken) cases.push(String(told.json<Line>().id));
    }
  await bench.sync();
  for (const one of cases)
    for (const [path, caller] of [
      [paths.cases, "owner"],
      [paths.cases, "stranger"],
      [paths.queue, operator],
    ] as const)
      await compare.same(`the case ${one} for ${caller}`, 200, ask(`${path}/${one}`, caller));

  // An order without lines, and one that the same account bought and sold.
  for (const [name, orderId] of [
    ["without lines", await order(bench, { return_context: "[]" }, false)],
    ["with oneself", await order(bench, { seller_account_id: accounts.owner })],
  ] as const)
    await compare.same(`an order ${name}`, 201, opens(bench, plain(orderId)));
  const more = {
    photoRequired: true,
    openedByRole: "seller",
    role: 7,
    intakePhotoReferences: [],
    attachmentOperationId: "",
  };
  const body = plain(await order(bench));
  await compare.same("a case with words nobody reads", 201, opens(bench, body, { body: { ...body, ...more } }));
  await bench.sync();
}

/** What no case can be opened with. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const own = await order(bench);
  const body = plain(own);
  const [noText, noList] = ["invalid-participant-text", "invalid-participant-list"];
  const noLine = "Affected line item is not part of the order.";
  const noLines = "Affected line items must include one or more unique line ids.";
  const photos = "Add the required evidence photos before opening this case.";
  await nothing(bench, "a case nobody can open", async () => {
    for (const [name, message, change, more] of [
      ["without an order", noText, { orderId: undefined }, {}],
      ["of an order without a name", noText, { orderId: " " }, {}],
      ["of what is no order", "invalid-order-id", { orderId: "sup_1" }, {}],
      ["of an odd order", "invalid-order-id", { orderId: "ord_a.b" }, {}],
      ["of an order nobody knows", "Order not found for support.", { orderId: id("ord", 99_999) }, {}],
      ["of an order of others", "Support request is not available for this account.", {}, { caller: "recovery" }],
      ["without a kind", noText, { flowType: null }, {}],
      ["of a kind nobody knows", "Support flow type is not supported.", { flowType: "refund" }, {}],
      ["of a kind that asks for photos", photos, { flowType: "product-damaged" }, {}],
      [
        "of a kind of sellers",
        "This support flow cannot be opened by that role.",
        { flowType: "seller-cannot-fulfill" },
        {},
      ],
      ["about no line", noLines, { affectedLineIds: [] }, {}],
      ["about a line of another order", noLine, { affectedLineIds: ["line_a", "line_c"] }, {}],
      ["about a line twice", noList, { affectedLineIds: ["line_a", "line_a"] }, {}],
      ["about lines that are no list", noList, { affectedLineIds: "line_a" }, {}],
      ["with photos that are no list", noList, { intakePhotoReferences: "one" }, {}],
      ["with more", "unknown-participant-field", { more: 1 }, {}],
      ["with the hash of another", "participant-hash-mismatch", {}, { hash: "0".repeat(64) }],
      ["without a name", "invalid-participant-attempt", {}, { key: "" }],
    ] as const satisfies readonly (readonly [string, string, Line, Of])[])
      await refused(bench, `a case ${name}`, 400, message, opens(bench, { ...body, ...change }, more));
    const twice = { ...body, affectedLineIds: ["line_a", " line_a"] };
    const hash = hashOf({ ...body, affectedLineIds: ["line_a", "line_a"] });
    await refused(bench, "a case about a line twice, with a space", 400, noLines, opens(bench, twice, { hash }));
    // Each host has words of its own for a body that is none.
    await each(bench, "a case that is no JSON", 400, 400, opens(bench, body, { body: "{" }));
    for (const text of ["null", "[]", '"a"'])
      await refused(
        bench,
        `a case that is ${text}`,
        400,
        "invalid-participant-attempt",
        opens(bench, body, { body: text }),
      );
  });
  await everyCaller(bench, "support.manage", [["POST", paths.cases, 400]]);

  // Nobody can say whether it is too late while the shipments are not all read.
  const late = { orderId: own, flowType: "product-not-received" };
  const unknown = "order-delivery-unknown";
  await everywhere(bench, "DELETE FROM event_projection_group_generations WHERE projection_name = $1", [shipments]);
  await refused(bench, "a case before the shipments were read", 503, unknown, opens(bench, late));
  await known(bench, "failed");
  await refused(bench, "a case after reading them failed", 503, unknown, opens(bench, late));
  await known(bench);
  await shipped(bench, own, ago(31 * day));
  const over =
    "Order problems must be reported within 30 days of delivery. Authenticity concerns can still be reported at any time.";
  await refused(bench, "a case that is late", 400, over, opens(bench, late));
  const stopped = await shipped(bench, own, ago(29 * day));
  const blocked = [`${shipments}:fulfillment:v2`, `fulfillment.shipment-${stopped}`];
  await everywhere(
    bench,
    `INSERT INTO event_projection_blocked_streams (projection_key, stream_id, first_blocked_global_position,
        first_blocked_stream_version, last_seen_global_position, deferred_event_count, state, updated_at)
      VALUES ($1, $2, 1, 1, 1, 0, 'blocked', now())`,
    blocked,
  );
  await refused(bench, "a case beside a shipment that is stopped", 503, unknown, opens(bench, late));
  await everywhere(
    bench,
    "DELETE FROM event_projection_blocked_streams WHERE projection_key = $1 AND stream_id = $2",
    blocked,
  );
  await compare.same("a case in time", 201, opens(bench, late));
  await bench.sync();
}

/** What comes with photos is for the TypeScript API, which has their store. */
export async function photos(bench: Bench) {
  const { compare } = bench;
  const body = { ...plain(await order(bench)), flowType: "product-damaged" };
  for (const [name, more] of [
    ["photos", { intakePhotoReferences: ["support-attachment:v1:sea_a:0:jpg"] }],
    ["an upload", { attachmentOperationId: "parity" }],
  ] as const) {
    const ask = opens(bench, body, { body: { ...body, ...more } });
    await compare.same(`a case with ${name}`, 400, ask, { relayed: true });
  }
}

/** Stores a claim of an order on both sides. */
const claims = async ({ databases }: Bench, orderId: string, eventType: string, payload: Record<string, JsonValue>) => {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
      streamId: `support.order-open-case-${orderId}`,
      expectedVersion: "any",
      context: audit,
      events: [{ eventType, payload }],
    });
};

/** An order has one open case, whoever opens it and at whichever host. */
export async function oneOpen(bench: Bench) {
  const { compare } = bench;
  for (const [n, here] of doors.entries()) {
    const there: Door = doors[1 - n]!;
    const body = plain(await order(bench));
    const key = attempt();
    const ask = opens(bench, body, { key });
    const { native } = await compare.same(`a case, ${here}`, 201, ask, { door: here });
    const one = String(native.json<Line>().id);
    const before = await stored(bench);
    for (const door of [there, here]) {
      const { native: twice } = await compare.same(`a case, ${here}, again, ${door}`, 201, ask, { door });
      expected(bench, `a case, ${here}, again`, twice, () => members(twice), members(native));
      for (const caller of ["owner", "stranger"] as const)
        await refused(bench, `a second case of ${caller}, ${door}`, 400, already, opens(bench, body, { caller }), door);
    }
    const other = opens(bench, { ...body, affectedLineIds: ["line_a"] }, { key });
    await refused(bench, `the same name for another, ${there}`, 409, "participant-attempt-conflict", other, there);
    compare.note(`a case, ${here}`, (await stored(bench)) === before ? null : "is stored twice");
    await bench.sync();
    await refused(
      bench,
      `a second case once the page has the first, ${there}`,
      400,
      already,
      opens(bench, body),
      there,
    );
    const reason = { reason: caseWords };
    const cancels = tries(bench, one, {
      path: "cancel",
      caller: "owner",
      body: reason,
      hash: signed("cancel", reason),
    });
    await compare.same(`the end of a case, ${here}`, 200, cancels, { door: there });
    // Its page does not know yet, and its events do.
    await compare.same(`the next case, ${there}`, 201, opens(bench, body), { door: there });
    await bench.sync();
  }

  // Cases from before orders had a stream are known by their pages, and by their own events whether they are open.
  for (const [name, ...ends] of [["open"], ["over", cancelled], ["closed", closed]] as const) {
    const orderId = await order(bench);
    const body = plain(orderId);
    const one = await begun(bench, { orderId });
    if (ends.length) await tell(bench, one, [ends[0]!()], 1);
    const ask = opens(bench, body);
    if (name === "open") await refused(bench, "a case beside one that is open", 400, already, ask);
    else await compare.same(`a case after one that is ${name}`, 201, ask);
  }
  // The order names a case that is over, one without events, one of its own, and what nobody writes.
  const over = await begun(bench, {}, cancelled);
  for (const [name, status, kind, payload] of [
    ["that is over", 201, claimed, { supportRequestId: over }],
    ["without events", 400, claimed, { supportRequestId: caseId(999_998) }],
    ["without a name", 503, claimed, { orderId: "ord_1" }],
    ["in other words", 503, "support.order-open-case.parked", { supportRequestId: over }],
  ] as const) {
    const orderId = await order(bench);
    await claims(bench, orderId, kind, payload);
    await compare.same(`a case after one ${name}`, status, opens(bench, plain(orderId)));
  }
  await bench.sync();
}

/** Who may open one is asked for before anything is stored, and all of it is stored or nothing. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const orderId = await order(bench);
  const beside = { orderId, supportRequestId: caseId(999_997) };
  await during(
    bench,
    (client, side) =>
      createPostgresEventStore({ pool: bench.databases.on(side, context) }).appendToStreamsInTransaction(client, [
        {
          streamId: `support.order-open-case-${orderId}`,
          expectedVersion: "no_stream",
          context: audit,
          events: [{ eventType: claimed, payload: beside }],
        },
        {
          streamId: streamOf(beside.supportRequestId),
          expectedVersion: "no_stream",
          context: audit,
          events: [
            {
              eventType: "support.support-request.opened",
              payload: { ...opened({ orderId })[1], supportRequestId: beside.supportRequestId },
            },
          ],
        },
      ]),
    () => refused(bench, "a case behind another of its order", 400, already, opens(bench, plain(orderId))),
  );
  for (const [index, kind] of stores.entries())
    for (const death of deaths(kind)) {
      const [name, , isStored] = death;
      // The commit is the same for all of them.
      if (isStored && index > 0) continue;
      const body = plain(await order(bench));
      const ask = opens(bench, body);
      await dies(bench, death, ask, 503, 201);
      for (const door of doors) await compare.same(`a case after a death at ${name}, ${door}`, 201, ask, { door });
      await refused(bench, `another after a death at ${name}`, 400, already, opens(bench, body));
    }
  const left = opens(bench, plain(await order(bench)));
  await leaves(bench, deaths(claimed)[0][1], left, stores.length, 201);
  await compare.same("the case of one who left, again", 201, left);
  await bench.sync();
}

/** Many at once, half of them at either host: one of them is the case of the order. */
export async function races(bench: Bench) {
  const again = opens(bench, plain(await order(bench)));
  await crowd(
    bench,
    "a case many times",
    [201],
    times(() => again),
    () => stores.length,
  );
  const body = plain(await order(bench));
  const callers: readonly CallerName[] = ["owner", "stranger"];
  await crowd(
    bench,
    "many cases of an order",
    [201, 400],
    times((n) => opens(bench, body, { caller: callers[(n >> 1) % 2]! })),
    () => stores.length,
  );
  await bench.sync();
}
